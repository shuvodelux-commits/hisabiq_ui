import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { WorkerEnv } from '../env.ts';
import { requireAuth, type AuthContextVariables } from '../http/authMiddleware.ts';
import { buildErrorEnvelope, type RpcResult } from '../http/envelope.ts';
import { assertActiveControlSession, readJsonObject } from '../http/tenantGuard.ts';
import { assertExactKeys, optionalString, parseLimit, requireNonEmptyString } from '../domain/saasValidation.ts';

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

export function createRecoveryRoutes(): Hono<{
  Bindings: WorkerEnv;
  Variables: AuthContextVariables;
}> {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>();

  router.get('/api/v1/recycle-bin', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const limit = parseLimit(c.req.query('limit'), 50, 100);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.listRecycleBin(auth.tid, auth.sub, {
      state: c.req.query('state'),
      entityKind: c.req.query('entityKind'),
      module: c.req.query('module'),
      search: c.req.query('search'),
      cursor: c.req.query('cursor'),
      limit,
    });
    return toHttp(c, res);
  });

  router.get('/api/v1/recycle-bin/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.getRecycleBinItem(auth.tid, auth.sub, c.req.param('id') ?? '');
    return toHttp(c, res);
  });

  router.post('/api/v1/recycle-bin/archive', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['entityKind', 'sourceId', 'reason']));
    const entityKind = requireNonEmptyString(body.entityKind, 'entityKind', 40, 2);
    const sourceId = requireNonEmptyString(body.sourceId, 'sourceId', 64, 1);
    const reason = optionalString(body.reason, 'reason', 300);

    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.archiveToRecycleBin(auth.tid, auth.sub, { entityKind, sourceId, reason });
    return toHttp(c, res, 201);
  });

  router.post('/api/v1/recycle-bin/:id/restore', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.restoreRecycleBinItem(auth.tid, auth.sub, c.req.param('id') ?? '');
    return toHttp(c, res);
  });

  router.delete('/api/v1/recycle-bin/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.purgeRecycleBinItem(auth.tid, auth.sub, c.req.param('id') ?? '');
    return toHttp(c, res);
  });

  router.post('/api/v1/recycle-bin/purge-expired', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.purgeExpiredRecycleBin(auth.tid, auth.sub);
    return toHttp(c, res);
  });

  return router;
}
