import { Hono } from 'hono';
import type { WorkerEnv } from '../env.ts';
import { requireAuth, type AuthContextVariables } from '../http/authMiddleware.ts';
import { assertActiveControlSession, readJsonObject, unwrapRpc } from '../http/tenantGuard.ts';

export function createCatalogRoutes(): Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }> {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>();

  // --- Metadata v1 (versioned bilingual + symbol) ---
  router.get('/api/v1/catalog/metadata-v1', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.getCatalogMetadataV1(auth.tid, auth.sub));
    return c.json({ data });
  });

  router.post('/api/v1/catalog/metadata-v1/:kind', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const body = await readJsonObject(c.req.raw);
    const kind = c.req.param('kind') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.createCatalogMetadataV1(auth.tid, auth.sub, kind, body));
    return c.json({ data }, 201);
  });

  router.patch('/api/v1/catalog/metadata-v1/:kind/:id/full-edit', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const body = await readJsonObject(c.req.raw);
    const kind = c.req.param('kind') ?? '';
    const id = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.fullEditCatalogMetadataV1(auth.tid, auth.sub, kind, id, body));
    return c.json({ data });
  });

  router.patch('/api/v1/catalog/metadata-v1/:kind/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const body = await readJsonObject(c.req.raw);
    const kind = c.req.param('kind') ?? '';
    const id = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.patchCatalogMetadataV1(auth.tid, auth.sub, kind, id, body));
    return c.json({ data });
  });

  // --- Lifecycle v1 (active + inactive + archived roster) ---
  router.get('/api/v1/catalog/lifecycle-v1/:kind', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const kind = c.req.param('kind') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.getCatalogLifecycleV1(auth.tid, auth.sub, kind));
    return c.json({ data });
  });

  // --- Settings usage v1 (distinct product reference census) ---
  router.get('/api/v1/catalog/settings-usage-v1', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.getCatalogSettingsUsageV1(auth.tid, auth.sub));
    return c.json({ data });
  });

  // --- Legacy catalog routes ---
  router.get('/api/v1/catalog', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.getCatalog(auth.tid, auth.sub));
    return c.json({ data });
  });

  router.post('/api/v1/catalog/:kind', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const body = await readJsonObject(c.req.raw);
    const kind = c.req.param('kind') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.createCatalogEntry(auth.tid, auth.sub, kind, body));
    return c.json({ data }, 201);
  });

  router.patch('/api/v1/catalog/:kind/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const body = await readJsonObject(c.req.raw);
    const kind = c.req.param('kind') ?? '';
    const id = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.renameCatalogEntry(auth.tid, auth.sub, kind, id, body));
    return c.json({ data });
  });

  router.post('/api/v1/catalog/:kind/:id/remove', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const kind = c.req.param('kind') ?? '';
    const id = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.removeCatalogEntry(auth.tid, auth.sub, kind, id));
    return c.json({ data });
  });

  return router;
}
