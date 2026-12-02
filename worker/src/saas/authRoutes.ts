import { Hono } from 'hono';
import type { WorkerEnv } from '../env.ts';
import {
  generateRefreshToken,
  sha256Hex,
  signOperatorToken,
} from '../auth/jwt.ts';
import { FREE_SAFE_ITERATIONS, hashSecret, verifySecret } from '../auth/pbkdf2.ts';
import { generateUlid } from '../domain/ulid.ts';
import {
  assertExactKeys,
  requireEmail,
  requireNonEmptyString,
} from '../domain/saasValidation.ts';
import { DomainError } from '../http/envelope.ts';
import { requireJwtSecret } from '../http/authMiddleware.ts';
import { readJsonObject } from '../http/tenantGuard.ts';
import {
  loadActiveOperator,
  requireOperatorAuth,
  type SaasContextVariables,
} from '../http/saasMiddleware.ts';
import { writeSaasAudit } from './auditHelper.ts';

const LOGIN_MAX_FAILED = 5;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;

function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i += 1) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

function resolveAccessTtl(env: WorkerEnv): number {
  const parsed = Number(env.ACCESS_TOKEN_TTL_SECONDS);
  if (Number.isSafeInteger(parsed) && parsed >= 60 && parsed <= 86_400) return parsed;
  return 900;
}

function resolveRefreshTtlMs(env: WorkerEnv): number {
  const days = Number(env.REFRESH_TOKEN_TTL_DAYS);
  if (Number.isSafeInteger(days) && days >= 1 && days <= 90) return days * 86_400_000;
  return 14 * 86_400_000;
}

async function issueOperatorSession(
  env: WorkerEnv,
  staff: { id: string; email: string; staffCode: string },
  existingFamilyId?: string,
): Promise<{ accessToken: string; refreshToken: string; expiresIn: number }> {
  const secret = requireJwtSecret(env);
  const familyId = existingFamilyId ?? generateUlid();
  const refreshToken = generateRefreshToken();
  const tokenHash = await sha256Hex(refreshToken);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + resolveRefreshTtlMs(env)).toISOString();

  await env.CONTROL_DB.prepare(
    `INSERT INTO platform_refresh_tokens (id, family_id, staff_id, token_hash, expires_at, used_at, revoked_at, created_at)
     VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)`,
  )
    .bind(generateUlid(), familyId, staff.id, tokenHash, expiresAt, nowIso)
    .run();

  await env.CONTROL_DB.prepare(
    'UPDATE platform_staff SET last_active_at = ?, updated_at = ? WHERE id = ?',
  )
    .bind(nowIso, nowIso, staff.id)
    .run();

  const expiresIn = resolveAccessTtl(env);
  const accessToken = await signOperatorToken(
    {
      sub: staff.id,
      sid: familyId,
      email: staff.email,
      code: staff.staffCode,
    },
    secret,
    expiresIn,
  );

  return { accessToken, refreshToken, expiresIn };
}

export function createSaasAuthRoutes(): Hono<{
  Bindings: WorkerEnv;
  Variables: SaasContextVariables;
}> {
  const app = new Hono<{ Bindings: WorkerEnv; Variables: SaasContextVariables }>();

  /**
   * Secret-protected one-time bootstrap for the first platform SUPER_ADMIN.
   * Zero public self-signup: requires SAAS_BOOTSTRAP_SECRET and fails closed (409)
   * once any SUPER_ADMIN exists.
   */
  app.post('/api/v1/saas/auth/bootstrap', async (c) => {
    const configuredSecret = c.env.SAAS_BOOTSTRAP_SECRET;
    if (typeof configuredSecret !== 'string' || new TextEncoder().encode(configuredSecret).length < 32) {
      throw new DomainError('AUTH_CONFIG_ERROR', 'SaaS bootstrap secret is not configured', 500);
    }
    const provided = c.req.header('X-Bootstrap-Secret') ?? '';
    if (!provided || !constantTimeEqual(provided, configuredSecret)) {
      throw new DomainError('FORBIDDEN', 'Invalid bootstrap secret', 403);
    }

    const existingStaff = await c.env.CONTROL_DB.prepare(
      `SELECT 1 AS ok FROM platform_staff LIMIT 1`,
    ).first<{ ok: number }>();
    if (existingStaff) {
      throw new DomainError('ALREADY_BOOTSTRAPPED', 'Platform operator table is already initialized', 409);
    }

    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['displayName', 'email', 'phone', 'password', 'staffCode']));
    const displayName = requireNonEmptyString(body.displayName, 'displayName', 120, 2);
    const email = requireEmail(body.email, 'email');
    const phone = requireNonEmptyString(body.phone, 'phone', 24, 6);
    const password = requireNonEmptyString(body.password, 'password', 200, 10);
    const staffCode =
      body.staffCode === undefined
        ? 'HQ-001'
        : requireNonEmptyString(body.staffCode, 'staffCode', 32, 2);

    const parsedIter = Number(c.env.PBKDF2_ITERATIONS);
    const iterations =
      Number.isSafeInteger(parsedIter) && parsedIter >= 10_000 && parsedIter <= 100_000
        ? parsedIter
        : FREE_SAFE_ITERATIONS;
    const passwordHash = await hashSecret(password, { iterations });
    const staffId = generateUlid();
    const assignId = generateUlid();
    const nowIso = new Date().toISOString();

    await c.env.CONTROL_DB.batch([
      c.env.CONTROL_DB.prepare(
        `INSERT INTO platform_staff (id, staff_code, email, phone, display_name, password_hash, status, last_active_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`,
      ).bind(staffId, staffCode, email, phone, displayName, passwordHash, nowIso, nowIso, nowIso),
      c.env.CONTROL_DB.prepare(
        `INSERT INTO platform_staff_assignments (id, staff_id, role_id, scope_json, created_at)
         VALUES (?, ?, 'SUPER_ADMIN', 'ALL', ?)`,
      ).bind(assignId, staffId, nowIso),
    ]);

    await writeSaasAudit(c.env, {
      actorType: 'SYSTEM',
      actorId: staffId,
      actorName: displayName,
      action: 'PLATFORM_SUPER_ADMIN_BOOTSTRAPPED',
      targetType: 'PLATFORM_STAFF',
      targetId: staffId,
      details: { email, staffCode },
    });

    const session = await issueOperatorSession(c.env, { id: staffId, email, staffCode });
    const operator = await loadActiveOperator(c.env, staffId);

    return c.json(
      {
        data: {
          ...session,
          operator,
        },
      },
      201,
    );
  });

  app.post('/api/v1/saas/auth/login', async (c) => {
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['email', 'password']));
    const email = requireEmail(body.email, 'email');
    const password = requireNonEmptyString(body.password, 'password', 200, 1);

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const attemptKey = `op:${email}`;

    const lock = await c.env.CONTROL_DB.prepare(
      'SELECT failed_count, locked_until FROM platform_login_attempts WHERE attempt_key = ?',
    )
      .bind(attemptKey)
      .first<{ failed_count: number; locked_until: string | null }>();
    if (lock?.locked_until && Date.parse(lock.locked_until) > nowMs) {
      throw new DomainError('ACCOUNT_LOCKED', 'Too many failed operator login attempts. Try again later.', 429);
    }

    const row = await c.env.CONTROL_DB.prepare(
      `SELECT id, staff_code, email, phone, display_name, password_hash, status
       FROM platform_staff WHERE email = ?`,
    )
      .bind(email)
      .first<{
        id: string;
        staff_code: string;
        email: string;
        phone: string;
        display_name: string;
        password_hash: string;
        status: string;
      }>();

    const valid = row ? await verifySecret(password, row.password_hash) : false;
    if (!row || !valid) {
      const lockUntilIso = new Date(nowMs + LOGIN_LOCKOUT_MS).toISOString();
      const updated = await c.env.CONTROL_DB.prepare(
        `INSERT INTO platform_login_attempts (attempt_key, failed_count, locked_until, updated_at)
         VALUES (?, 1, NULL, ?)
         ON CONFLICT(attempt_key) DO UPDATE SET
           failed_count = CASE
             WHEN platform_login_attempts.locked_until IS NOT NULL AND platform_login_attempts.locked_until <= excluded.updated_at THEN 1
             ELSE platform_login_attempts.failed_count + 1
           END,
           locked_until = CASE
             WHEN (
               CASE
                 WHEN platform_login_attempts.locked_until IS NOT NULL AND platform_login_attempts.locked_until <= excluded.updated_at THEN 1
                 ELSE platform_login_attempts.failed_count + 1
               END
             ) >= ? THEN ?
             ELSE NULL
           END,
           updated_at = excluded.updated_at
         RETURNING failed_count`,
      )
        .bind(attemptKey, nowIso, LOGIN_MAX_FAILED, lockUntilIso)
        .first<{ failed_count: number }>();

      if ((updated?.failed_count ?? 0) >= LOGIN_MAX_FAILED) {
        throw new DomainError('ACCOUNT_LOCKED', 'Too many failed operator login attempts. Try again later.', 429);
      }
      throw new DomainError('INVALID_CREDENTIALS', 'Invalid email or password', 401);
    }

    if (row.status !== 'ACTIVE') {
      throw new DomainError('FORBIDDEN', 'Operator account is disabled', 403);
    }

    await c.env.CONTROL_DB.prepare('DELETE FROM platform_login_attempts WHERE attempt_key = ?')
      .bind(attemptKey)
      .run();

    const session = await issueOperatorSession(c.env, {
      id: row.id,
      email: row.email,
      staffCode: row.staff_code,
    });
    const operator = await loadActiveOperator(c.env, row.id);

    await writeSaasAudit(c.env, {
      actorType: 'STAFF',
      actorId: row.id,
      actorName: row.display_name,
      action: 'OPERATOR_LOGIN',
      targetType: 'PLATFORM_STAFF',
      targetId: row.id,
      details: { email: row.email },
    });

    return c.json({ data: { ...session, operator } });
  });

  app.post('/api/v1/saas/auth/refresh', async (c) => {
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['refreshToken']));
    const refreshToken = requireNonEmptyString(body.refreshToken, 'refreshToken', 256, 16);
    const tokenHash = await sha256Hex(refreshToken);
    const nowIso = new Date().toISOString();

    const row = await c.env.CONTROL_DB.prepare(
      `SELECT id, family_id, staff_id, expires_at, used_at, revoked_at
       FROM platform_refresh_tokens WHERE token_hash = ?`,
    )
      .bind(tokenHash)
      .first<{
        id: string;
        family_id: string;
        staff_id: string;
        expires_at: string;
        used_at: string | null;
        revoked_at: string | null;
      }>();

    if (!row) {
      throw new DomainError('UNAUTHORIZED', 'Invalid refresh token', 401);
    }

    // Reuse detection: wipe entire refresh family immediately
    if (row.used_at || row.revoked_at) {
      await c.env.CONTROL_DB.prepare(
        'UPDATE platform_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?',
      )
        .bind(nowIso, row.family_id)
        .run();
      throw new DomainError('TOKEN_REUSE_DETECTED', 'Refresh token has already been used or revoked', 401);
    }

    if (row.expires_at <= nowIso) {
      throw new DomainError('UNAUTHORIZED', 'Refresh token has expired', 401);
    }

    const operator = await loadActiveOperator(c.env, row.staff_id);
    if (!operator) {
      throw new DomainError('FORBIDDEN', 'Operator account is disabled', 403);
    }

    const consumed = await c.env.CONTROL_DB.prepare(
      'UPDATE platform_refresh_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL',
    )
      .bind(nowIso, row.id)
      .run();
    if (!consumed.meta.changes) {
      await c.env.CONTROL_DB.prepare(
        'UPDATE platform_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?',
      )
        .bind(nowIso, row.family_id)
        .run();
      throw new DomainError('TOKEN_REUSE_DETECTED', 'Refresh token has already been used or revoked', 401);
    }

    const session = await issueOperatorSession(
      c.env,
      { id: operator.id, email: operator.email, staffCode: operator.staffCode },
      row.family_id,
    );

    return c.json({ data: { ...session, operator } });
  });

  app.post('/api/v1/saas/auth/logout', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    const nowIso = new Date().toISOString();
    await c.env.CONTROL_DB.prepare(
      'UPDATE platform_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?',
    )
      .bind(nowIso, op.claims.sid)
      .run();
    return c.body(null, 204);
  });

  app.get('/api/v1/saas/auth/me', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    return c.json({
      data: {
        id: op.id,
        staffCode: op.staffCode,
        email: op.email,
        phone: op.phone,
        displayName: op.displayName,
        assignments: op.assignments,
        isSuperAdmin: op.isSuperAdmin,
      },
    });
  });

  return app;
}
