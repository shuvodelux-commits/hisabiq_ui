import { Hono } from 'hono';
import type { WorkerEnv } from '../env.ts';
import { assertExactQueryParams } from '../domain/salesValidation.ts';
import { requireAuth, type AuthContextVariables } from '../http/authMiddleware.ts';
import { assertActiveControlSession, readJsonObject, unwrapRpc } from '../http/tenantGuard.ts';

const MAX_WARRANTY_PAYLOAD_BYTES = 160 * 1024;

const AVAILABLE_SERIALS_QUERY_KEYS = ['search', 'limit'] as const;
const WARRANTY_LOOKUP_QUERY_KEYS = ['serial', 'phone', 'invoiceNumber'] as const;
const WARRANTY_LIST_QUERY_KEYS = [
  'status',
  'openOnly',
  'search',
  'fromDate',
  'toDate',
  'cursor',
  'limit',
] as const;

export function createWarrantyRoutes(): Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }> {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>();

  // --- Full Serial Lifecycle (W4) ---

  router.post('/api/v1/serials', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw, MAX_WARRANTY_PAYLOAD_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.recordPurchaseSerials(auth.tid, auth.sub, operationId, body));
    return c.json({ data }, 201);
  });

  router.get('/api/v1/serials/progress/:purchaseId', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    assertExactQueryParams(new URL(c.req.url), []);
    const purchaseId = c.req.param('purchaseId') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.readPurchaseSerialProgress(auth.tid, auth.sub, purchaseId));
    return c.json({ data });
  });

  router.get('/api/v1/serials/available/:productId', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const query = assertExactQueryParams(new URL(c.req.url), AVAILABLE_SERIALS_QUERY_KEYS);
    const productId = c.req.param('productId') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.listAvailableProductSerials(auth.tid, auth.sub, productId, query));
    return c.json({ data });
  });

  // --- Warranty Claims (W2 + W3) ---
  // Note: /lookup MUST be registered BEFORE /:id so Hono never captures 'lookup' as an id.

  router.get('/api/v1/warranty-claims/lookup', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const query = assertExactQueryParams(new URL(c.req.url), WARRANTY_LOOKUP_QUERY_KEYS);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.lookupWarrantyClaims(auth.tid, auth.sub, query));
    return c.json({ data });
  });

  router.get('/api/v1/warranty-claims', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const query = assertExactQueryParams(new URL(c.req.url), WARRANTY_LIST_QUERY_KEYS);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const result = unwrapRpc(await stub.listWarrantyClaims(auth.tid, auth.sub, query));
    return c.json(result);
  });

  router.post('/api/v1/warranty-claims', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw, MAX_WARRANTY_PAYLOAD_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.createWarrantyClaim(auth.tid, auth.sub, operationId, body));
    return c.json({ data }, 201);
  });

  router.get('/api/v1/warranty-claims/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    assertExactQueryParams(new URL(c.req.url), []);
    const claimId = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.readWarrantyClaimDetail(auth.tid, auth.sub, claimId));
    return c.json({ data });
  });

  router.post('/api/v1/warranty-claims/:id/move', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const claimId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw, MAX_WARRANTY_PAYLOAD_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.moveWarrantyClaim(auth.tid, auth.sub, claimId, operationId, body));
    return c.json({ data });
  });

  return router;
}
