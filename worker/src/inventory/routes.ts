import { Hono } from 'hono';
import type { WorkerEnv } from '../env.ts';
import { requireAuth, type AuthContextVariables } from '../http/authMiddleware.ts';
import { assertActiveControlSession, readJsonObject, unwrapRpc } from '../http/tenantGuard.ts';
import { DomainError } from '../http/envelope.ts';
import type { InventoryLotsQuery, InventoryReportQuery } from '../tenant/inventoryStore.ts';

const REPORT_QUERY_PARAMS = new Set(['fromDate', 'toDate', 'productId', 'limit']);
const LOTS_QUERY_PARAMS = new Set([
  'productId',
  'expiringOnly',
  'expiry',
  'status',
  'cursor',
  'limit',
  'sort',
  'direction',
]);

function parseReportQuery(url: URL): InventoryReportQuery {
  for (const key of url.searchParams.keys()) {
    if (!REPORT_QUERY_PARAMS.has(key)) {
      throw new DomainError('VALIDATION_ERROR', `Unsupported query parameter: ${key}`, 400);
    }
  }
  const query: InventoryReportQuery = {};
  const fromDate = url.searchParams.get('fromDate');
  if (fromDate !== null) query.fromDate = fromDate;
  const toDate = url.searchParams.get('toDate');
  if (toDate !== null) query.toDate = toDate;
  const productId = url.searchParams.get('productId');
  if (productId !== null) query.productId = productId;
  const limitRaw = url.searchParams.get('limit');
  if (limitRaw !== null) {
    if (!/^\d+$/.test(limitRaw)) throw new DomainError('VALIDATION_ERROR', 'limit must be an integer', 400);
    query.limit = Number(limitRaw);
  }
  return query;
}

function parseLotsQuery(url: URL): InventoryLotsQuery {
  for (const key of url.searchParams.keys()) {
    if (!LOTS_QUERY_PARAMS.has(key)) {
      throw new DomainError('VALIDATION_ERROR', `Unsupported query parameter: ${key}`, 400);
    }
  }
  const query: InventoryLotsQuery = {};
  const productId = url.searchParams.get('productId');
  if (productId !== null) query.productId = productId;
  const expiringOnly = url.searchParams.get('expiringOnly');
  if (expiringOnly !== null) {
    if (expiringOnly === 'true') query.expiringOnly = true;
    else if (expiringOnly === 'false') query.expiringOnly = false;
    else throw new DomainError('VALIDATION_ERROR', 'expiringOnly must be true or false', 400);
  }
  const expiry = url.searchParams.get('expiry');
  if (expiry !== null) {
    if (expiry !== 'EXPIRED' && expiry !== 'SOON' && expiry !== 'MISSING') {
      throw new DomainError('VALIDATION_ERROR', 'expiry must be EXPIRED, SOON, or MISSING', 400);
    }
    query.expiry = expiry;
  }
  const status = url.searchParams.get('status');
  if (status !== null) {
    if (status !== 'OPEN' && status !== 'CLOSED') {
      throw new DomainError('VALIDATION_ERROR', 'status must be OPEN or CLOSED', 400);
    }
    query.status = status;
  }
  const cursor = url.searchParams.get('cursor');
  if (cursor !== null) query.cursor = cursor;
  const limitRaw = url.searchParams.get('limit');
  if (limitRaw !== null) {
    if (!/^\d+$/.test(limitRaw)) throw new DomainError('VALIDATION_ERROR', 'limit must be an integer', 400);
    query.limit = Number(limitRaw);
  }
  const sort = url.searchParams.get('sort');
  if (sort !== null) {
    const allowed = new Set(['businessDate', 'expiryDate', 'qtyReceived', 'qtyRemaining', 'status']);
    if (!allowed.has(sort)) throw new DomainError('VALIDATION_ERROR', `Unsupported sort: ${sort}`, 400);
    query.sort = sort as InventoryLotsQuery['sort'];
  }
  const direction = url.searchParams.get('direction');
  if (direction !== null) {
    if (direction !== 'ASC' && direction !== 'DESC') {
      throw new DomainError('VALIDATION_ERROR', 'direction must be ASC or DESC', 400);
    }
    query.direction = direction;
  }
  return query;
}

export function createInventoryRoutes(): Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }> {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>();

  router.get('/api/v1/inventory', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const query = parseReportQuery(new URL(c.req.url));
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.getInventoryOverview(auth.tid, auth.sub, query));
    return c.json({ data });
  });

  router.get('/api/v1/inventory/lots', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const query = parseLotsQuery(new URL(c.req.url));
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.listInventoryLots(auth.tid, auth.sub, query));
    return c.json({ data });
  });

  router.get('/api/v1/inventory/adjustments', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const query = parseReportQuery(new URL(c.req.url));
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.listInventoryAdjustments(auth.tid, auth.sub, query));
    return c.json({ data });
  });

  router.post('/api/v1/inventory/adjustments', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const operationId = c.req.header('Idempotency-Key') ?? '';
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.createInventoryAdjustment(auth.tid, auth.sub, operationId, body));
    return c.json({ data }, 201);
  });

  return router;
}
