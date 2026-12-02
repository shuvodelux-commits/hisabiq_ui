import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { WorkerEnv } from '../env.ts';
import { requireAuth, type AuthContextVariables } from '../http/authMiddleware.ts';
import { buildErrorEnvelope, type RpcResult } from '../http/envelope.ts';
import { assertActiveControlSession, readJsonObject } from '../http/tenantGuard.ts';
import { assertExactKeys } from '../domain/saasValidation.ts';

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

export function createPeriodRoutes(): Hono<{
  Bindings: WorkerEnv;
  Variables: AuthContextVariables;
}> {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>();

  router.get('/api/v1/periods', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.listPeriods(auth.tid, auth.sub);
    return toHttp(c, res);
  });

  router.post('/api/v1/periods/close', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['lockedThroughDate', 'note']));
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.closePeriod(auth.tid, auth.sub, {
      lockedThroughDate: body.lockedThroughDate,
      note: body.note,
    });
    return toHttp(c, res, 201);
  });

  router.post('/api/v1/periods/reopen', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['reason', 'newLockedThroughDate']));
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const res = await stub.reopenPeriod(auth.tid, auth.sub, {
      reason: body.reason,
      newLockedThroughDate: body.newLockedThroughDate,
    });
    return toHttp(c, res, 200);
  });

  return router;
}
