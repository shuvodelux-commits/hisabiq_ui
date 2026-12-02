import { Hono } from 'hono';
import type { WorkerEnv } from '../env.ts';
import { requireAuth, type AuthContextVariables } from '../http/authMiddleware.ts';
import { DomainError } from '../http/envelope.ts';
import {
  assertActiveControlSession,
  assertAttemptNotLocked,
  clearAttemptLockout,
  readJsonObject,
  recordAttemptFailureOrLock,
  requireRawSecretString,
  verifyCallerStepUpPassword,
} from '../http/tenantGuard.ts';
import { assertExactKeys, requireUlid } from '../domain/saasValidation.ts';
import { FREE_SAFE_ITERATIONS, hashSecret, verifySecret } from '../auth/pbkdf2.ts';

const SIX_DIGIT_PIN = /^\d{6}$/;

function resolvePbkdf2Iterations(env: WorkerEnv): number {
  const parsed = Number(env.PBKDF2_ITERATIONS);
  return Number.isSafeInteger(parsed) && parsed >= 10_000 && parsed <= 100_000
    ? parsed
    : FREE_SAFE_ITERATIONS;
}

export function createSecurityRoutes(): Hono<{
  Bindings: WorkerEnv;
  Variables: AuthContextVariables;
}> {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>();

  router.get('/api/v1/settings/security', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const nowIso = new Date().toISOString();

    const [user, activeSessions] = await Promise.all([
      c.env.CONTROL_DB.prepare(
        'SELECT id, username, phone, display_name, pin_hash, status, created_at, updated_at FROM users WHERE id = ?',
      )
        .bind(auth.sub)
        .first<{
          id: string;
          username: string;
          phone: string;
          display_name: string;
          pin_hash: string | null;
          status: string;
          created_at: string;
          updated_at: string;
        }>(),
      c.env.CONTROL_DB.prepare(
        `SELECT COUNT(DISTINCT family_id) AS c
         FROM refresh_tokens
         WHERE user_id = ? AND tenant_id = ? AND revoked_at IS NULL AND used_at IS NULL AND expires_at > ?`,
      )
        .bind(auth.sub, auth.tid, nowIso)
        .first<{ c: number }>(),
    ]);

    if (!user || user.status !== 'ACTIVE') {
      throw new DomainError('ACCOUNT_DISABLED', 'User account is disabled', 403);
    }

    return c.json({
      data: {
        userId: user.id,
        username: user.username,
        phone: user.phone,
        displayName: user.display_name,
        hasPin: Boolean(user.pin_hash),
        activeSessionCount: activeSessions?.c ?? 0,
        currentSessionFamilyId: auth.sid,
        isSupportSession: Boolean(auth.sup),
        updatedAt: user.updated_at,
      },
    });
  });

  router.get('/api/v1/settings/security/sessions', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const nowIso = new Date().toISOString();

    const rows = await c.env.CONTROL_DB.prepare(
      `SELECT family_id,
              MIN(created_at) AS started_at,
              MAX(COALESCE(last_used_at, created_at)) AS last_active_at,
              MAX(expires_at) AS expires_at,
              MAX(device_label) AS device_label,
              MAX(user_agent) AS user_agent,
              SUM(CASE WHEN revoked_at IS NULL AND used_at IS NULL AND expires_at > ? THEN 1 ELSE 0 END) AS active_tokens
       FROM refresh_tokens
       WHERE user_id = ? AND tenant_id = ?
       GROUP BY family_id
       HAVING active_tokens > 0
       ORDER BY last_active_at DESC
       LIMIT 50`,
    )
      .bind(nowIso, auth.sub, auth.tid)
      .all<{
        family_id: string;
        started_at: string;
        last_active_at: string;
        expires_at: string;
        device_label: string | null;
        user_agent: string | null;
        active_tokens: number;
      }>();

    return c.json({
      data: rows.results.map((r) => ({
        familyId: r.family_id,
        isCurrent: r.family_id === auth.sid,
        deviceLabel: r.device_label ?? 'Web Browser',
        userAgent: r.user_agent ?? null,
        startedAt: r.started_at,
        lastActiveAt: r.last_active_at,
        expiresAt: r.expires_at,
      })),
    });
  });

  router.post('/api/v1/settings/security/sessions/:familyId/revoke', requireAuth, async (c) => {
    const auth = c.get('auth');
    if (auth.sup) {
      throw new DomainError('FORBIDDEN', 'Support sessions cannot revoke user sessions', 403);
    }
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const familyId = requireUlid(c.req.param('familyId'), 'familyId');
    const nowIso = new Date().toISOString();

    const activeRow = await c.env.CONTROL_DB.prepare(
      `SELECT 1 AS ok
       FROM refresh_tokens
       WHERE family_id = ? AND user_id = ? AND tenant_id = ?
         AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
       LIMIT 1`,
    )
      .bind(familyId, auth.sub, auth.tid, nowIso)
      .first<{ ok: number }>();

    if (!activeRow) {
      throw new DomainError('NOT_FOUND', 'Active session not found', 404);
    }

    await c.env.CONTROL_DB.prepare(
      `UPDATE refresh_tokens
       SET revoked_at = COALESCE(revoked_at, ?)
       WHERE family_id = ? AND user_id = ? AND tenant_id = ? AND revoked_at IS NULL`,
    )
      .bind(nowIso, familyId, auth.sub, auth.tid)
      .run();

    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    await stub.recordExternalAuditEvent(auth.tid, {
      eventType: 'SECURITY_SESSION_REVOKED',
      sourceId: familyId,
      actorId: auth.sub,
      payload: { familyId, revokedCurrent: familyId === auth.sid },
    });

    return c.json({ data: { familyId, revoked: true, revokedCurrent: familyId === auth.sid } });
  });

  router.post('/api/v1/settings/security/sessions/revoke-all', requireAuth, async (c) => {
    const auth = c.get('auth');
    if (auth.sup) {
      throw new DomainError('FORBIDDEN', 'Support sessions cannot revoke user sessions', 403);
    }
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['includeCurrent']));
    if (body.includeCurrent !== undefined && typeof body.includeCurrent !== 'boolean') {
      throw new DomainError('VALIDATION_ERROR', 'includeCurrent must be a boolean', 400, {
        field: 'includeCurrent',
      });
    }
    const includeCurrent = Boolean(body.includeCurrent);
    const nowIso = new Date().toISOString();

    const activeFamilies = includeCurrent
      ? await c.env.CONTROL_DB.prepare(
          `SELECT COUNT(DISTINCT family_id) AS c
           FROM refresh_tokens
           WHERE user_id = ? AND tenant_id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
        )
          .bind(auth.sub, auth.tid, nowIso)
          .first<{ c: number }>()
      : await c.env.CONTROL_DB.prepare(
          `SELECT COUNT(DISTINCT family_id) AS c
           FROM refresh_tokens
           WHERE user_id = ? AND tenant_id = ? AND family_id != ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
        )
          .bind(auth.sub, auth.tid, auth.sid, nowIso)
          .first<{ c: number }>();

    const revokedCount = activeFamilies?.c ?? 0;

    if (includeCurrent) {
      await c.env.CONTROL_DB.prepare(
        `UPDATE refresh_tokens
         SET revoked_at = COALESCE(revoked_at, ?)
         WHERE user_id = ? AND tenant_id = ? AND revoked_at IS NULL`,
      )
        .bind(nowIso, auth.sub, auth.tid)
        .run();
    } else {
      await c.env.CONTROL_DB.prepare(
        `UPDATE refresh_tokens
         SET revoked_at = COALESCE(revoked_at, ?)
         WHERE user_id = ? AND tenant_id = ? AND family_id != ? AND revoked_at IS NULL`,
      )
        .bind(nowIso, auth.sub, auth.tid, auth.sid)
        .run();
    }

    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    await stub.recordExternalAuditEvent(auth.tid, {
      eventType: 'SECURITY_SESSIONS_REVOKED_ALL',
      sourceId: auth.sub,
      actorId: auth.sub,
      payload: { includeCurrent, revokedCount },
    });

    return c.json({ data: { includeCurrent, revokedCount } });
  });

  router.post('/api/v1/settings/security/password', requireAuth, async (c) => {
    const auth = c.get('auth');
    if (auth.sup) {
      throw new DomainError('FORBIDDEN', 'Support sessions cannot change user passwords', 403);
    }
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['currentPassword', 'newPassword']));
    const currentPassword = requireRawSecretString(body.currentPassword, 'currentPassword', 1, 200);
    const newPassword = requireRawSecretString(body.newPassword, 'newPassword', 8, 200);

    if (currentPassword === newPassword) {
      throw new DomainError('VALIDATION_ERROR', 'New password must differ from current password', 400, {
        field: 'newPassword',
      });
    }

    await verifyCallerStepUpPassword(c.env, auth.sub, currentPassword, {
      field: 'currentPassword',
      mismatchStatus: 401,
      mismatchCode: 'INVALID_CREDENTIALS',
    });

    const nowIso = new Date().toISOString();
    const nextHash = await hashSecret(newPassword, { iterations: resolvePbkdf2Iterations(c.env) });
    await c.env.CONTROL_DB.batch([
      c.env.CONTROL_DB.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').bind(
        nextHash,
        nowIso,
        auth.sub,
      ),
      c.env.CONTROL_DB.prepare(
        `UPDATE refresh_tokens
         SET revoked_at = COALESCE(revoked_at, ?)
         WHERE user_id = ? AND family_id != ? AND revoked_at IS NULL`,
      ).bind(nowIso, auth.sub, auth.sid),
    ]);

    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    await stub.recordExternalAuditEvent(auth.tid, {
      eventType: 'SECURITY_PASSWORD_CHANGED',
      sourceId: auth.sub,
      actorId: auth.sub,
      payload: { otherSessionsRevoked: true },
    });

    return c.json({ data: { updated: true, otherSessionsRevoked: true } });
  });

  router.post('/api/v1/settings/security/pin', requireAuth, async (c) => {
    const auth = c.get('auth');
    if (auth.sup) {
      throw new DomainError('FORBIDDEN', 'Support sessions cannot modify Quick PIN credentials', 403);
    }
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['currentPin', 'currentPassword', 'newPin']));
    const newPin = typeof body.newPin === 'string' ? body.newPin : '';
    if (!SIX_DIGIT_PIN.test(newPin)) {
      throw new DomainError('VALIDATION_ERROR', 'newPin must be exactly 6 digits', 400, {
        field: 'newPin',
      });
    }

    const user = await c.env.CONTROL_DB.prepare(
      'SELECT id, password_hash, pin_hash, status FROM users WHERE id = ?',
    )
      .bind(auth.sub)
      .first<{ id: string; password_hash: string; pin_hash: string | null; status: string }>();
    if (!user || user.status !== 'ACTIVE') {
      throw new DomainError('ACCOUNT_DISABLED', 'User account is disabled', 403);
    }

    // Require currentPin (when PIN already exists, with D1 lockout) OR currentPassword step-up (mandatory on initial PIN setup)
    if (user.pin_hash) {
      if (typeof body.currentPin === 'string' && body.currentPin.length > 0) {
        const pinAttemptKey = `pin:${auth.sub}`;
        const pinLockMsg = 'Too many failed PIN verifications. Please wait 15 minutes.';
        await assertAttemptNotLocked(c.env, pinAttemptKey, pinLockMsg);
        const pinOk = await verifySecret(body.currentPin, user.pin_hash);
        if (!pinOk) {
          await recordAttemptFailureOrLock(c.env, pinAttemptKey, pinLockMsg);
          throw new DomainError('INVALID_CREDENTIALS', 'Current PIN is incorrect', 401, {
            field: 'currentPin',
          });
        }
        await clearAttemptLockout(c.env, pinAttemptKey);
      } else if (typeof body.currentPassword === 'string' && body.currentPassword.length > 0) {
        await verifyCallerStepUpPassword(c.env, auth.sub, body.currentPassword, {
          field: 'currentPassword',
          mismatchStatus: 401,
          mismatchCode: 'INVALID_CREDENTIALS',
        });
      } else {
        throw new DomainError('VALIDATION_ERROR', 'currentPin or currentPassword is required to change PIN', 400, {
          field: 'currentPin',
        });
      }
    } else {
      const currentPassword = requireRawSecretString(body.currentPassword, 'currentPassword', 1, 200);
      await verifyCallerStepUpPassword(c.env, auth.sub, currentPassword, {
        field: 'currentPassword',
        mismatchStatus: 401,
        mismatchCode: 'INVALID_CREDENTIALS',
      });
    }

    const nowIso = new Date().toISOString();
    const nextPinHash = await hashSecret(newPin, { iterations: resolvePbkdf2Iterations(c.env) });
    await c.env.CONTROL_DB.prepare('UPDATE users SET pin_hash = ?, updated_at = ? WHERE id = ?')
      .bind(nextPinHash, nowIso, auth.sub)
      .run();

    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    await stub.recordExternalAuditEvent(auth.tid, {
      eventType: 'SECURITY_PIN_UPDATED',
      sourceId: auth.sub,
      actorId: auth.sub,
      payload: { configured: true },
    });

    return c.json({ data: { hasPin: true } });
  });

  return router;
}
