import { Hono } from 'hono';
import type { WorkerEnv } from '../env.ts';
import { requireAuth, type AuthContextVariables } from '../http/authMiddleware.ts';
import { assertActiveControlSession, readJsonObject, unwrapRpc } from '../http/tenantGuard.ts';

export function createMoneyRoutes(): Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }> {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>();

  // --- Money Accounts & Statements ---

  router.get('/api/v1/money/accounts', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const url = new URL(c.req.url);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const result = unwrapRpc(await stub.listMoneyAccounts(auth.tid, auth.sub, url.searchParams.toString()));
    return c.json(result);
  });

  router.post('/api/v1/money/accounts', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.createMoneyAccount(auth.tid, auth.sub, operationId, body));
    return c.json({ data }, 201);
  });

  router.patch('/api/v1/money/accounts/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const accountId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.patchMoneyAccount(auth.tid, auth.sub, accountId, body));
    return c.json({ data });
  });

  router.get('/api/v1/money/accounts/:id/statement', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const accountId = c.req.param('id') ?? '';
    const url = new URL(c.req.url);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const result = unwrapRpc(
      await stub.readMoneyAccountStatement(auth.tid, auth.sub, accountId, url.searchParams.toString()),
    );
    return c.json(result);
  });

  // --- Cash Sessions (MOD-005 ON/OFF Lifecycle) ---

  router.get('/api/v1/money/day', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const result = unwrapRpc(await stub.getCashDayStatus(auth.tid, auth.sub));
    return c.json(result);
  });

  router.get('/api/v1/money/daily-cash', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const url = new URL(c.req.url);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const result = unwrapRpc(await stub.listDailyCashHistory(auth.tid, auth.sub, url.searchParams.toString()));
    return c.json(result);
  });

  router.post('/api/v1/money/day/start', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.startCashDay(auth.tid, auth.sub, operationId, body));
    return c.json({ data }, 201);
  });

  router.post('/api/v1/money/day/:sessionId/close', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const sessionId = c.req.param('sessionId') ?? '';
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.closeCashDay(auth.tid, auth.sub, sessionId, operationId, body));
    return c.json({ data });
  });

  router.post('/api/v1/money/day/:sessionId/reopen', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const sessionId = c.req.param('sessionId') ?? '';
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.reopenCashDay(auth.tid, auth.sub, sessionId, operationId, body));
    return c.json({ data });
  });

  // --- Contra Money Movements / Transfers ---

  router.get('/api/v1/money/movements', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const url = new URL(c.req.url);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const result = unwrapRpc(await stub.listMoneyMovements(auth.tid, auth.sub, url.searchParams.toString()));
    return c.json(result);
  });

  router.post('/api/v1/money/movements', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.createMoneyMovement(auth.tid, auth.sub, operationId, body));
    return c.json({ data }, 201);
  });

  // --- Counter Customer Receipts ---

  router.get('/api/v1/customer-payments', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const url = new URL(c.req.url);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const result = unwrapRpc(await stub.listCustomerPayments(auth.tid, auth.sub, url.searchParams.toString()));
    return c.json(result);
  });

  router.post('/api/v1/customer-payments', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.recordCustomerPayment(auth.tid, auth.sub, operationId, body));
    return c.json({ data }, 201);
  });

  router.post('/api/v1/customer-payments/:id/void', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const paymentId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.voidCustomerPayment(auth.tid, auth.sub, paymentId, body));
    return c.json({ data });
  });

  // --- Counter Supplier Payments ---

  router.get('/api/v1/suppliers/payments', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const url = new URL(c.req.url);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const result = unwrapRpc(await stub.listSupplierPayments(auth.tid, auth.sub, url.searchParams.toString()));
    return c.json(result);
  });

  router.post('/api/v1/suppliers/payments', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.recordSupplierPayment(auth.tid, auth.sub, operationId, body));
    return c.json({ data }, 201);
  });

  router.post('/api/v1/suppliers/payments/:id/void', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const paymentId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.voidSupplierPayment(auth.tid, auth.sub, paymentId, body));
    return c.json({ data });
  });

  return router;
}
