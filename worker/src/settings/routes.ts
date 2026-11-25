import { Hono } from 'hono';
import type { WorkerEnv } from '../env.ts';
import { requireAuth, type AuthContextVariables } from '../http/authMiddleware.ts';
import {
  assertActiveControlSession,
  readJsonObject,
  unwrapRpc,
} from '../http/tenantGuard.ts';
import { DomainError } from '../http/envelope.ts';

export function createSettingsRoutes(): Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }> {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>();

  router.get('/api/v1/settings', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.getSettings(auth.tid, auth.sub));
    return c.json({ data });
  });

  router.patch('/api/v1/settings/business', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const body = await readJsonObject(c.req.raw);
    const businessName = typeof body.businessName === 'string' ? body.businessName : '';
    const timezone = typeof body.timezone === 'string' ? body.timezone : '';

    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.updateBusinessProfile(auth.tid, auth.sub, businessName, timezone));

    await c.env.CONTROL_DB.prepare(
      'UPDATE tenants SET business_name = ? WHERE id = ?',
    )
      .bind(data.businessName, auth.tid)
      .run();

    return c.json({ data });
  });

  router.post('/api/v1/settings/value', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const body = await readJsonObject(c.req.raw);
    if (typeof body.key !== 'string' || typeof body.value !== 'string') {
      throw new DomainError('VALIDATION_ERROR', 'key and value must be strings', 400);
    }
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.setSettingValue(auth.tid, auth.sub, body.key, body.value));
    return c.json({ data });
  });

  return router;
}
