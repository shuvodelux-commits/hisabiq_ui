import { Hono } from 'hono';
import type { WorkerEnv } from '../env.ts';
import { assertExactQueryParams } from '../domain/salesValidation.ts';
import { requireAuth, type AuthContextVariables } from '../http/authMiddleware.ts';
import { assertActiveControlSession, readJsonObject, unwrapRpc } from '../http/tenantGuard.ts';

const MAX_PURCHASE_PAYLOAD_BYTES = 160 * 1024;

const PURCHASE_DRAFT_LIST_QUERY_KEYS = ['state'] as const;
const PURCHASE_LIST_QUERY_KEYS = [
  'search',
  'supplierPartyId',
  'fromDate',
  'toDate',
  'settlement',
  'cursor',
  'limit',
] as const;
const PURCHASE_RETURNS_LIST_QUERY_KEYS = ['cursor', 'limit'] as const;

export function createPurchasesRoutes(): Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }> {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>();

  // --- Non-Posting Purchase Drafts + 30-Day Recycle/Restore (MOD-008 DRAFT-P1) ---

  router.get('/api/v1/purchases/drafts', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const query = assertExactQueryParams(new URL(c.req.url), PURCHASE_DRAFT_LIST_QUERY_KEYS);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.listPurchaseDrafts(auth.tid, auth.sub, query));
    return c.json({ data });
  });

  router.post('/api/v1/purchases/drafts', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const idempotencyHeader = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw, MAX_PURCHASE_PAYLOAD_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.createPurchaseDraft(auth.tid, auth.sub, idempotencyHeader, body));
    return c.json({ data }, 201);
  });

  router.get('/api/v1/purchases/drafts/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const draftId = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.readPurchaseDraftDetail(auth.tid, auth.sub, draftId));
    return c.json({ data });
  });

  router.put('/api/v1/purchases/drafts/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const draftId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw, MAX_PURCHASE_PAYLOAD_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.updatePurchaseDraft(auth.tid, auth.sub, draftId, body));
    return c.json({ data });
  });

  router.delete('/api/v1/purchases/drafts/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const draftId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.recyclePurchaseDraft(auth.tid, auth.sub, draftId, body));
    return c.json({ data });
  });

  router.post('/api/v1/purchases/drafts/:id/restore', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const draftId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.restorePurchaseDraft(auth.tid, auth.sub, draftId, body));
    return c.json({ data });
  });

  // --- Atomic Posted Purchases, Landed Costs & Void (MOD-008) ---

  router.get('/api/v1/purchases', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const query = assertExactQueryParams(new URL(c.req.url), PURCHASE_LIST_QUERY_KEYS);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    // Unwrapped { data, page: { nextCursor }, summary } matching src/integration/purchases.ts
    const result = unwrapRpc(await stub.listPurchases(auth.tid, auth.sub, query));
    return c.json(result);
  });

  router.post('/api/v1/purchases', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw, MAX_PURCHASE_PAYLOAD_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.postPurchase(auth.tid, auth.sub, operationId, body));
    return c.json({ data }, 201);
  });

  router.get('/api/v1/purchases/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const purchaseId = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.readPurchaseDetail(auth.tid, auth.sub, purchaseId));
    return c.json({ data });
  });

  router.post('/api/v1/purchases/:id/landed-costs', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const purchaseId = c.req.param('id') ?? '';
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.addPurchaseLandedCost(auth.tid, auth.sub, purchaseId, operationId, body));
    return c.json({ data }, 201);
  });

  router.post('/api/v1/purchases/:id/void', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const purchaseId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.voidPurchase(auth.tid, auth.sub, purchaseId, body));
    return c.json({ data });
  });

  // --- Purchase Returns (MOD-009) ---

  router.get('/api/v1/purchase-returns/returnable/:purchaseId', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const purchaseId = c.req.param('purchaseId') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.readReturnablePurchase(auth.tid, auth.sub, purchaseId));
    return c.json({ data });
  });

  router.get('/api/v1/purchase-returns', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const query = assertExactQueryParams(new URL(c.req.url), PURCHASE_RETURNS_LIST_QUERY_KEYS);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    // Unwrapped { returns, nextCursor, totalValueMinor, totalReceivedMinor } per src/integration/purchase-return-history.ts
    const result = unwrapRpc(await stub.listPurchaseReturns(auth.tid, auth.sub, query));
    return c.json(result);
  });

  router.post('/api/v1/purchase-returns', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.postPurchaseReturn(auth.tid, auth.sub, operationId, body));
    return c.json({ data }, 201);
  });

  router.get('/api/v1/purchase-returns/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const returnId = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.readPurchaseReturnDetail(auth.tid, auth.sub, returnId));
    return c.json({ data });
  });

  return router;
}
