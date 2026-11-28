import { Hono } from 'hono';
import type { WorkerEnv } from '../env.ts';
import { assertExactQueryParams } from '../domain/salesValidation.ts';
import { requireAuth, type AuthContextVariables } from '../http/authMiddleware.ts';
import { assertActiveControlSession, readJsonObject, unwrapRpc } from '../http/tenantGuard.ts';

const MAX_SALE_PAYLOAD_BYTES = 160 * 1024;

const POS_PRODUCT_QUERY_KEYS = [
  'search',
  'barcode',
  'categoryId',
  'brandId',
  'stockStatus',
  'customerPartyId',
  'rankingMode',
  'cursor',
  'limit',
] as const;

const SALES_LIST_QUERY_KEYS = [
  'search',
  'partyId',
  'fromDate',
  'toDate',
  'unpaidOnly',
  'origin',
  'cursor',
  'limit',
] as const;

const SALES_RETURNS_LIST_QUERY_KEYS = ['cursor', 'limit'] as const;

export function createSalesRoutes(): Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }> {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>();

  // --- POS Products & Customer Standing ---

  router.get('/api/v1/sales/pos-products', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const query = assertExactQueryParams(new URL(c.req.url), POS_PRODUCT_QUERY_KEYS);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const result = unwrapRpc(await stub.readPosProducts(auth.tid, auth.sub, query));
    return c.json(result);
  });

  router.get('/api/v1/customers/:id/standing', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const partyId = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.readCustomerStanding(auth.tid, auth.sub, partyId));
    return c.json({ data });
  });

  // --- Non-Posting Sale Drafts ---

  router.get('/api/v1/sales/drafts', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    assertExactQueryParams(new URL(c.req.url), []);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.listSaleDrafts(auth.tid, auth.sub));
    return c.json({ data });
  });

  router.post('/api/v1/sales/drafts', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw, MAX_SALE_PAYLOAD_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.createSaleDraft(auth.tid, auth.sub, operationId, body));
    return c.json({ data }, 201);
  });

  router.get('/api/v1/sales/drafts/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const draftId = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.readSaleDraftDetail(auth.tid, auth.sub, draftId));
    return c.json({ data });
  });

  router.put('/api/v1/sales/drafts/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const draftId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw, MAX_SALE_PAYLOAD_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.updateSaleDraft(auth.tid, auth.sub, draftId, body));
    return c.json({ data });
  });

  router.delete('/api/v1/sales/drafts/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const draftId = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.deleteSaleDraft(auth.tid, auth.sub, draftId));
    return c.json({ data });
  });

  // --- Atomic Posted Sales & Void ---

  router.get('/api/v1/sales', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const query = assertExactQueryParams(new URL(c.req.url), SALES_LIST_QUERY_KEYS);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    // Unwrapped { items, nextCursor, totals } contract per src/integration/sales-invoices.ts
    const result = unwrapRpc(await stub.listSalesInvoices(auth.tid, auth.sub, query));
    return c.json(result);
  });

  router.post('/api/v1/sales', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw, MAX_SALE_PAYLOAD_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.postSale(auth.tid, auth.sub, operationId, body));
    return c.json({ data }, 201);
  });

  router.get('/api/v1/sales/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const saleId = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.readSaleInvoiceDetail(auth.tid, auth.sub, saleId));
    return c.json({ data });
  });

  router.post('/api/v1/sales/:id/void', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const saleId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.voidSale(auth.tid, auth.sub, saleId, body));
    return c.json({ data });
  });

  // --- Sales Returns (MOD-009) ---

  router.get('/api/v1/sales-returns/returnable/:saleId', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const saleId = c.req.param('saleId') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.readReturnableSale(auth.tid, auth.sub, saleId));
    return c.json({ data });
  });

  router.get('/api/v1/sales-returns', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const query = assertExactQueryParams(new URL(c.req.url), SALES_RETURNS_LIST_QUERY_KEYS);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    // Unwrapped { returns, nextCursor, totalValueMinor, totalRefundMinor } per src/integration/sales-return-history.ts
    const result = unwrapRpc(await stub.listSalesReturns(auth.tid, auth.sub, query));
    return c.json(result);
  });

  router.post('/api/v1/sales-returns', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.postSalesReturn(auth.tid, auth.sub, operationId, body));
    return c.json({ data }, 201);
  });

  router.get('/api/v1/sales-returns/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const returnId = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.readSalesReturnDetail(auth.tid, auth.sub, returnId));
    return c.json({ data });
  });

  return router;
}
