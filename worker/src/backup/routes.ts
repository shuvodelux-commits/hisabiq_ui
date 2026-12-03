import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { WorkerEnv } from '../env.ts';
import { requireAuth, type AuthContextVariables } from '../http/authMiddleware.ts';
import { buildErrorEnvelope, DomainError, type RpcResult } from '../http/envelope.ts';
import {
  assertActiveControlSession,
  assertAttemptNotLocked,
  clearAttemptLockout,
  readJsonObject,
  recordAttemptFailureOrLock,
  requireRawSecretString,
  verifyCallerStepUpPassword,
} from '../http/tenantGuard.ts';
import { assertExactKeys, optionalString, parseLimit, requireNonEmptyString } from '../domain/saasValidation.ts';
import { validateBackupPassphrase } from '../domain/backupCrypto.ts';
import { FREE_SAFE_ITERATIONS, hashSecret, verifySecret } from '../auth/pbkdf2.ts';

const MAX_BACKUP_BODY_BYTES = 5 * 1024 * 1024; // 5 MiB guard for inspect/restore
const SAFE_R2_TIERS = new Set(['daily', 'weekly', 'safety']);
const SAFE_R2_FILENAME = /^[A-Za-z0-9._-]{4,80}\.json$/;

function toHttp<T>(
  c: { json: (body: unknown, status?: ContentfulStatusCode) => Response },
  res: RpcResult<T>,
  okStatus: ContentfulStatusCode = 200,
): Response {
  if (!res.ok) {
    return c.json(
      buildErrorEnvelope(res.error.code, res.error.message, res.error.details),
      res.error.status as ContentfulStatusCode,
    );
  }
  return c.json({ data: res.data }, okStatus);
}

async function assertOwnerOrSuperAdminStepUp(
  env: WorkerEnv,
  auth: AuthContextVariables['auth'],
  currentPassword: unknown,
): Promise<void> {
  const isSuperOverride = Boolean(auth.sup?.override && auth.sup?.mode === 'READ_WRITE');
  const isOwner = auth.role.toLowerCase() === 'owner';
  if (!isOwner && !isSuperOverride) {
    throw new DomainError('FORBIDDEN', 'Only the Business Owner or SUPER_ADMIN override can perform this action', 403);
  }
  if (isSuperOverride) return;

  const password = requireRawSecretString(currentPassword, 'currentPassword', 1, 200);
  await verifyCallerStepUpPassword(env, auth.sub, password, {
    field: 'currentPassword',
    mismatchStatus: 401,
    mismatchCode: 'INVALID_CREDENTIALS',
  });
}

export function createBackupRoutes(): Hono<{
  Bindings: WorkerEnv;
  Variables: AuthContextVariables;
}> {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>();

  router.get('/api/v1/backup/status', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.getBackupStatus(auth.tid, auth.sub);
    return toHttp(c, res);
  });

  router.get('/api/v1/backup/history', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const limit = parseLimit(c.req.query('limit'), 50, 100);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.listBackupHistory(auth.tid, auth.sub, limit);
    return toHttp(c, res);
  });

  router.post('/api/v1/backup/secret', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['currentPassword', 'currentSecret', 'newSecret']));
    await assertOwnerOrSuperAdminStepUp(c.env, auth, body.currentPassword);

    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const existing = await stub.getBackupSecretHash(auth.tid, auth.sub);
    if (!existing.ok) return toHttp(c, existing);

    if (existing.data.configured && existing.data.hash) {
      const secretAttemptKey = `backup_secret:${auth.tid}:${auth.sub}`;
      const lockMsg = 'Too many failed backup secret verifications. Please wait 15 minutes.';
      await assertAttemptNotLocked(c.env, secretAttemptKey, lockMsg);
      const currentSecret = requireRawSecretString(body.currentSecret, 'currentSecret', 1, 1024);
      const ok = await verifySecret(currentSecret, existing.data.hash);
      if (!ok) {
        await recordAttemptFailureOrLock(c.env, secretAttemptKey, lockMsg);
        throw new DomainError('INVALID_BACKUP_SECRET', 'Current backup secret is incorrect', 401, {
          field: 'currentSecret',
        });
      }
      await clearAttemptLockout(c.env, secretAttemptKey);
    }

    const newSecret = validateBackupPassphrase(body.newSecret, 'newSecret');
    const parsedIter = Number(c.env.PBKDF2_ITERATIONS);
    const iterations =
      Number.isSafeInteger(parsedIter) && parsedIter >= 10_000 && parsedIter <= 100_000
        ? parsedIter
        : FREE_SAFE_ITERATIONS;
    const hashed = await hashSecret(newSecret, { iterations });
    const res = await stub.setBackupSecretHash(auth.tid, auth.sub, hashed);
    return toHttp(c, res);
  });

  router.post('/api/v1/backup/export', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['passphrase', 'note']));
    const passphrase = body.passphrase !== undefined && body.passphrase !== null && body.passphrase !== ''
      ? validateBackupPassphrase(body.passphrase, 'passphrase')
      : null;
    const note = optionalString(body.note, 'note', 300);

    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.exportBackup(auth.tid, auth.sub, { passphrase, note });
    return toHttp(c, res);
  });

  router.post('/api/v1/backup/inspect', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const body = await readJsonObject(c.req.raw, MAX_BACKUP_BODY_BYTES);
    assertExactKeys(body, new Set(['archive', 'passphrase']));
    if (body.archive === undefined) {
      throw new DomainError('VALIDATION_ERROR', 'archive is required', 400, { field: 'archive' });
    }
    const passphrase =
      typeof body.passphrase === 'string' && body.passphrase.length > 0 ? body.passphrase : null;

    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.inspectBackup(auth.tid, auth.sub, {
      archive: body.archive,
      passphrase,
    });
    return toHttp(c, res);
  });

  router.post('/api/v1/backup/restore', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const body = await readJsonObject(c.req.raw, MAX_BACKUP_BODY_BYTES);
    assertExactKeys(body, new Set(['archive', 'passphrase', 'currentPassword', 'confirmationPhrase', 'note']));
    await assertOwnerOrSuperAdminStepUp(c.env, auth, body.currentPassword);

    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const bizRes = await stub.getBusinessName(auth.tid, auth.sub);
    if (!bizRes.ok) return toHttp(c, bizRes);

    const expectedPhrase = `RESTORE ${bizRes.data.businessName}`;
    const providedPhrase = requireNonEmptyString(body.confirmationPhrase, 'confirmationPhrase', 200, 1);
    if (providedPhrase !== expectedPhrase) {
      throw new DomainError(
        'CONFIRMATION_MISMATCH',
        `Confirmation phrase must exactly match "${expectedPhrase}"`,
        400,
        { field: 'confirmationPhrase' },
      );
    }

    const passphrase =
      typeof body.passphrase === 'string' && body.passphrase.length > 0 ? body.passphrase : null;
    const note = optionalString(body.note, 'note', 300);

    const res = await stub.restoreBackup(auth.tid, auth.sub, {
      archive: body.archive,
      passphrase,
      note,
    });
    return toHttp(c, res);
  });

  router.post('/api/v1/backup/reset', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['currentPassword', 'confirmationPhrase', 'note']));
    await assertOwnerOrSuperAdminStepUp(c.env, auth, body.currentPassword);

    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const bizRes = await stub.getBusinessName(auth.tid, auth.sub);
    if (!bizRes.ok) return toHttp(c, bizRes);

    const expectedPhrase = `RESET ${bizRes.data.businessName}`;
    const providedPhrase = requireNonEmptyString(body.confirmationPhrase, 'confirmationPhrase', 200, 1);
    if (providedPhrase !== expectedPhrase) {
      throw new DomainError(
        'CONFIRMATION_MISMATCH',
        `Confirmation phrase must exactly match "${expectedPhrase}"`,
        400,
        { field: 'confirmationPhrase' },
      );
    }

    const note = optionalString(body.note, 'note', 300);
    const res = await stub.resetBusiness(auth.tid, auth.sub, { note });
    return toHttp(c, res);
  });

  router.get('/api/v1/backup/r2/:tier/:name', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const tier = c.req.param('tier') ?? '';
    const name = c.req.param('name') ?? '';
    if (!tier || !name || !SAFE_R2_TIERS.has(tier) || !SAFE_R2_FILENAME.test(name) || name.includes('..')) {
      throw new DomainError('VALIDATION_ERROR', 'Invalid R2 backup path', 400);
    }
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const statusRes = await stub.getBackupStatus(auth.tid, auth.sub);
    if (!statusRes.ok) return toHttp(c, statusRes);

    if (!c.env.MEDIA) {
      throw new DomainError('NOT_FOUND', 'R2 backup storage is not configured', 404);
    }
    const key = `backups/${auth.tid}/${tier}/${name}`;
    const obj = await c.env.MEDIA.get(key);
    if (!obj || obj.size === 0 || obj.customMetadata?.tenantId !== auth.tid) {
      throw new DomainError('NOT_FOUND', 'Backup snapshot not found', 404);
    }
    return new Response(obj.body, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${name}"`,
        'Cache-Control': 'no-store',
      },
    });
  });

  router.post('/api/v1/backup/maintenance/run', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['force', 'nowIso']));
    if (body.force !== undefined && typeof body.force !== 'boolean') {
      throw new DomainError('VALIDATION_ERROR', 'force must be a boolean', 400, { field: 'force' });
    }
    const nowIso = optionalString(body.nowIso, 'nowIso', 40) ?? undefined;
    if (nowIso !== undefined) {
      if (!auth.sup?.override) {
        throw new DomainError('FORBIDDEN', 'Custom maintenance timestamp override is restricted to SUPER_ADMIN', 403, {
          field: 'nowIso',
        });
      }
      if (Number.isNaN(Date.parse(nowIso))) {
        throw new DomainError('VALIDATION_ERROR', 'nowIso must be a valid ISO timestamp', 400, { field: 'nowIso' });
      }
    }

    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const permCheck = await stub.assertCanManageBackup(auth.tid, auth.sub);
    if (!permCheck.ok) return toHttp(c, permCheck);

    const res = await stub.runScheduledMaintenance(auth.tid, {
      force: Boolean(body.force),
      nowIso,
    });
    return toHttp(c, res);
  });

  return router;
}
