import { Hono } from 'hono';
import type { WorkerEnv } from '../env.ts';
import { assertExactQueryParams } from '../domain/salesValidation.ts';
import { requireAuth, type AuthContextVariables } from '../http/authMiddleware.ts';
import { assertActiveControlSession, readJsonObject, unwrapRpc } from '../http/tenantGuard.ts';

const MAX_EXPENSE_PAYLOAD_BYTES = 64 * 1024;

const EXPENSE_CATEGORY_QUERY_KEYS = ['includeArchived'] as const;
const EXPENSE_LIST_QUERY_KEYS = [
  'search',
  'categoryId',
  'settlement',
  'status',
  'fromDate',
  'toDate',
  'cursor',
  'limit',
] as const;

export function createExpensesRoutes(): Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }> {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>();

  // --- Expense Categories (MOD-012) ---

  router.get('/api/v1/expenses/categories', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const query = assertExactQueryParams(new URL(c.req.url), EXPENSE_CATEGORY_QUERY_KEYS);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.listExpenseCategories(auth.tid, auth.sub, query));
    return c.json({ data });
  });

  router.post('/api/v1/expenses/categories', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const body = await readJsonObject(c.req.raw, MAX_EXPENSE_PAYLOAD_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.createExpenseCategory(auth.tid, auth.sub, body));
    return c.json({ data }, 201);
  });

  router.patch('/api/v1/expenses/categories/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const categoryId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw, MAX_EXPENSE_PAYLOAD_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.updateExpenseCategory(auth.tid, auth.sub, categoryId, body));
    return c.json({ data });
  });

  // --- Expenses CRUD, Settle Due & Void (MOD-012 / D07) ---

  router.get('/api/v1/expenses', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const query = assertExactQueryParams(new URL(c.req.url), EXPENSE_LIST_QUERY_KEYS);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const result = unwrapRpc(await stub.listExpenses(auth.tid, auth.sub, query));
    return c.json(result);
  });

  router.post('/api/v1/expenses', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw, MAX_EXPENSE_PAYLOAD_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.createExpense(auth.tid, auth.sub, operationId, body));
    return c.json({ data }, 201);
  });

  router.get('/api/v1/expenses/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    assertExactQueryParams(new URL(c.req.url), []);
    const expenseId = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.readExpenseDetail(auth.tid, auth.sub, expenseId));
    return c.json({ data });
  });

  router.post('/api/v1/expenses/:id/payments', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const expenseId = c.req.param('id') ?? '';
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw, MAX_EXPENSE_PAYLOAD_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.settleExpensePayment(auth.tid, auth.sub, expenseId, operationId, body));
    return c.json({ data }, 201);
  });

  router.post('/api/v1/expenses/:id/void', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const expenseId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw, MAX_EXPENSE_PAYLOAD_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.voidExpense(auth.tid, auth.sub, expenseId, body));
    return c.json({ data });
  });

  return router;
}
