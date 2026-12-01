import { Hono } from 'hono';
import type { WorkerEnv } from '../env.ts';
import { assertExactQueryParams } from '../domain/salesValidation.ts';
import { requireAuth, type AuthContextVariables } from '../http/authMiddleware.ts';
import { assertActiveControlSession, unwrapRpc } from '../http/tenantGuard.ts';

const DAYBOOK_QUERY_KEYS = ['fromDate', 'toDate', 'sourceType', 'search', 'cursor', 'limit'] as const;
const AUDIT_LEDGER_QUERY_KEYS = [
  'eventType',
  'actorId',
  'fromDate',
  'toDate',
  'search',
  'cursor',
  'limit',
] as const;
const GLOBAL_SEARCH_QUERY_KEYS = ['q', 'limit'] as const;

export function createOpsRoutes(): Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }> {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>();

  // --- Operational Dashboard Summary (MOD-015) ---
  router.get('/api/v1/dashboard/summary', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    assertExactQueryParams(new URL(c.req.url), []);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.readDashboardSummary(auth.tid, auth.sub));
    return c.json({ data });
  });

  // --- Daybook (MOD-016) ---
  router.get('/api/v1/daybook', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const query = assertExactQueryParams(new URL(c.req.url), DAYBOOK_QUERY_KEYS);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const result = unwrapRpc(await stub.listDaybook(auth.tid, auth.sub, query));
    return c.json(result);
  });

  // --- Audit Ledger (MOD-016) ---
  router.get('/api/v1/audit-ledger', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const query = assertExactQueryParams(new URL(c.req.url), AUDIT_LEDGER_QUERY_KEYS);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const result = unwrapRpc(await stub.listAuditLedger(auth.tid, auth.sub, query));
    return c.json(result);
  });

  // --- Global Search (MOD-016) ---
  router.get('/api/v1/search', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const query = assertExactQueryParams(new URL(c.req.url), GLOBAL_SEARCH_QUERY_KEYS);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.runGlobalSearch(auth.tid, auth.sub, query));
    return c.json({ data });
  });

  return router;
}
