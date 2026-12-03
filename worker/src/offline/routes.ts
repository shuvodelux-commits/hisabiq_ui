import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { WorkerEnv } from '../env.ts';
import { requireAuth, type AuthContextVariables } from '../http/authMiddleware.ts';
import { buildErrorEnvelope, DomainError, type RpcResult } from '../http/envelope.ts';
import {
  assertActiveControlSession,
  readJsonObject,
  requireRawSecretString,
  verifyCallerStepUpPassword,
} from '../http/tenantGuard.ts';
import { assertExactKeys, parseLimit } from '../domain/saasValidation.ts';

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

function readHeaderDeviceKey(c: {
  req: { header: (name: string) => string | undefined; query: (name: string) => string | undefined };
}): string | null {
  const fromHeader = c.req.header('X-Device-Key')?.trim();
  if (fromHeader) return fromHeader;
  const fromQuery = c.req.query('deviceKey')?.trim();
  return fromQuery || null;
}

async function assertOwnerOrSuperAdminStepUp(
  env: WorkerEnv,
  auth: AuthContextVariables['auth'],
  passwordRaw: unknown,
): Promise<void> {
  const isSuperOverride = Boolean(auth.sup?.override && auth.sup?.mode === 'READ_WRITE');
  const isOwner = auth.role.toLowerCase() === 'owner';
  if (!isOwner && !isSuperOverride) {
    throw new DomainError(
      'FORBIDDEN',
      'Only the Business Owner or SUPER_ADMIN override can perform force device revocation',
      403,
    );
  }
  if (isSuperOverride) return;
  const password = requireRawSecretString(passwordRaw, 'password', 1, 200);
  await verifyCallerStepUpPassword(env, auth.sub, password, {
    field: 'password',
    mismatchStatus: 401,
    mismatchCode: 'INVALID_CREDENTIALS',
  });
}

export function createOfflineRoutes(): Hono<{
  Bindings: WorkerEnv;
  Variables: AuthContextVariables;
}> {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>();

  // ==================== Offline Devices & Snapshot ====================

  router.get('/api/v1/offline/status', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.getOfflineStatus(auth.tid, auth.sub, readHeaderDeviceKey(c));
    return toHttp(c, res);
  });

  router.get('/api/v1/offline/devices', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.listOfflineDevices(auth.tid, auth.sub, readHeaderDeviceKey(c));
    return toHttp(c, res);
  });

  router.post('/api/v1/offline/devices/register', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['publicKey', 'name', 'platform', 'deviceKey']));
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.registerOfflineDevice(auth.tid, auth.sub, {
      publicKey: body.publicKey,
      name: body.name,
      platform: body.platform,
      deviceKey: body.deviceKey ?? readHeaderDeviceKey(c),
    });
    return toHttp(c, res, 201);
  });

  router.post('/api/v1/offline/devices/request', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['deviceKey']));
    const deviceKey =
      (typeof body.deviceKey === 'string' && body.deviceKey.trim()) || readHeaderDeviceKey(c) || '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.requestOfflineDevice(auth.tid, auth.sub, deviceKey);
    return toHttp(c, res);
  });

  router.post('/api/v1/offline/devices/gate', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['deviceKey', 'installed', 'persisted', 'availableBytes']));
    const deviceKey =
      (typeof body.deviceKey === 'string' && body.deviceKey.trim()) || readHeaderDeviceKey(c) || '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.reportOfflineGate(auth.tid, auth.sub, deviceKey, {
      installed: body.installed,
      persisted: body.persisted,
      availableBytes: body.availableBytes ?? null,
    });
    return toHttp(c, res);
  });

  router.post('/api/v1/offline/devices/approve', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['deviceId', 'name']));
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.approveOfflineDevice(auth.tid, auth.sub, readHeaderDeviceKey(c), {
      deviceId: body.deviceId,
      name: body.name,
    });
    return toHttp(c, res);
  });

  router.post('/api/v1/offline/devices/rename', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['deviceId', 'name']));
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.renameOfflineDevice(auth.tid, auth.sub, readHeaderDeviceKey(c), {
      deviceId: body.deviceId,
      name: body.name,
    });
    return toHttp(c, res);
  });

  router.post('/api/v1/offline/devices/revoke', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['deviceId', 'drainFirst', 'reason']));
    if (body.drainFirst !== undefined && body.drainFirst !== null && typeof body.drainFirst !== 'boolean') {
      throw new DomainError('VALIDATION_ERROR', 'drainFirst must be a boolean', 400, { field: 'drainFirst' });
    }
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.revokeOfflineDevice(auth.tid, auth.sub, readHeaderDeviceKey(c), {
      deviceId: body.deviceId,
      drainFirst: body.drainFirst,
      reason: body.reason,
    });
    return toHttp(c, res);
  });

  router.post('/api/v1/offline/devices/force-revoke', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['deviceId', 'password', 'reason']));
    await assertOwnerOrSuperAdminStepUp(c.env, auth, body.password);

    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.forceRevokeOfflineDevice(auth.tid, auth.sub, readHeaderDeviceKey(c), {
      deviceId: body.deviceId,
      reason: body.reason,
    });
    return toHttp(c, res);
  });

  router.post('/api/v1/offline/devices/replace-writer', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['deviceId', 'name', 'forceOldDevice', 'password', 'reason']));
    if (
      body.forceOldDevice !== undefined &&
      body.forceOldDevice !== null &&
      typeof body.forceOldDevice !== 'boolean'
    ) {
      throw new DomainError('VALIDATION_ERROR', 'forceOldDevice must be a boolean', 400, {
        field: 'forceOldDevice',
      });
    }
    const forceOldDevice = body.forceOldDevice === true;
    if (forceOldDevice) {
      await assertOwnerOrSuperAdminStepUp(c.env, auth, body.password);
    }

    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.replaceOfflineWriter(auth.tid, auth.sub, readHeaderDeviceKey(c), {
      deviceId: body.deviceId,
      name: body.name,
      forceOldDevice,
      reason: body.reason,
    });
    return toHttp(c, res);
  });

  router.get('/api/v1/offline/snapshot', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const deviceKey = readHeaderDeviceKey(c) ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.getOfflineSnapshot(auth.tid, auth.sub, deviceKey);
    return toHttp(c, res);
  });

  router.post('/api/v1/offline/snapshot/report', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['deviceKey', 'storedBytes', 'usageBytes', 'quotaBytes', 'elapsedMs']));
    const deviceKey =
      (typeof body.deviceKey === 'string' && body.deviceKey.trim()) || readHeaderDeviceKey(c) || '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.reportOfflineSnapshot(auth.tid, auth.sub, deviceKey, {
      storedBytes: body.storedBytes,
      usageBytes: body.usageBytes ?? null,
      quotaBytes: body.quotaBytes ?? null,
      elapsedMs: body.elapsedMs,
    });
    return toHttp(c, res);
  });

  router.get('/api/v1/offline/:id/offline-users', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.getOfflineUsers(auth.tid, auth.sub, c.req.param('id') ?? '');
    return toHttp(c, res);
  });

  router.put('/api/v1/offline/:id/offline-users', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['userIds']));
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.setOfflineUsers(auth.tid, auth.sub, c.req.param('id') ?? '', body.userIds);
    return toHttp(c, res);
  });

  // ==================== Authoritative Sync Replay & Conflicts ====================

  router.post('/api/v1/sync/push', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const body = await readJsonObject(c.req.raw, 1_048_576);
    assertExactKeys(body, new Set(['wireVersion', 'deviceKey', 'operations', 'queueEmpty']));
    if (body.queueEmpty !== undefined && body.queueEmpty !== null && typeof body.queueEmpty !== 'boolean') {
      throw new DomainError('VALIDATION_ERROR', 'queueEmpty must be a boolean', 400, { field: 'queueEmpty' });
    }
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.syncPush(auth.tid, auth.sub, {
      wireVersion: body.wireVersion,
      deviceKey: body.deviceKey ?? readHeaderDeviceKey(c),
      operations: body.operations,
      queueEmpty: body.queueEmpty,
    });
    return toHttp(c, res);
  });

  router.get('/api/v1/sync/pull', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const deviceKey = readHeaderDeviceKey(c) ?? '';
    const limit = parseLimit(c.req.query('limit'), 200, 500);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.syncPull(auth.tid, auth.sub, deviceKey, {
      cursor: c.req.query('cursor'),
      limit,
    });
    return toHttp(c, res);
  });

  router.get('/api/v1/sync/status', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.syncStatus(auth.tid, auth.sub, readHeaderDeviceKey(c));
    return toHttp(c, res);
  });

  router.get('/api/v1/sync/conflicts', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const limit = parseLimit(c.req.query('limit'), 50, 100);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.listSyncConflicts(auth.tid, auth.sub, {
      status: c.req.query('status'),
      cursor: c.req.query('cursor'),
      limit,
    });
    return toHttp(c, res);
  });

  router.post('/api/v1/sync/conflicts/:id/resolve', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['resolution', 'reason', 'patch']));
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.resolveSyncConflict(auth.tid, auth.sub, c.req.param('id') ?? '', {
      resolution: body.resolution,
      reason: body.reason,
      patch: body.patch,
    });
    return toHttp(c, res);
  });

  return router;
}
