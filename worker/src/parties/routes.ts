import { Hono } from 'hono';
import type { WorkerEnv } from '../env.ts';
import { requireAuth, type AuthContextVariables } from '../http/authMiddleware.ts';
import { assertActiveControlSession, readJsonObject, unwrapRpc } from '../http/tenantGuard.ts';
import { DomainError } from '../http/envelope.ts';

const MAX_PARTY_IMPORT_JSON_BYTES = 1_048_576; // 1 MiB for up to 500 imported parties

function assertSingleRoleParam(url: URL): string {
  for (const key of url.searchParams.keys()) {
    if (key !== 'role') {
      throw new DomainError('VALIDATION_ERROR', `Unsupported query parameter: ${key}`, 400);
    }
  }
  const values = url.searchParams.getAll('role');
  if (values.length !== 1) {
    throw new DomainError('VALIDATION_ERROR', 'Exactly one role query parameter is required', 400);
  }
  return values[0];
}

export function createPartyRoutes(): Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }> {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>();

  // --- Party Setup & Customer Groups ---

  router.get('/api/v1/party-setup', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.getPartySetup(auth.tid, auth.sub));
    return c.json({ data });
  });

  router.get('/api/v1/customer-groups', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.listCustomerGroups(auth.tid, auth.sub));
    return c.json({ data });
  });

  router.post('/api/v1/customer-groups', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.createCustomerGroup(auth.tid, auth.sub, body));
    return c.json({ data }, 201);
  });

  router.patch('/api/v1/customer-groups/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const groupId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.renameCustomerGroup(auth.tid, auth.sub, groupId, body));
    return c.json({ data });
  });

  router.delete('/api/v1/customer-groups/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const groupId = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.deleteCustomerGroup(auth.tid, auth.sub, groupId));
    return c.json({ data });
  });

  // --- Parties V2: Atomic Batch Import (registered BEFORE /api/v2/parties/:id) ---

  router.post('/api/v2/parties/import', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw, MAX_PARTY_IMPORT_JSON_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.importTradingPartiesBatch(auth.tid, auth.sub, operationId, body));
    return c.json({ data }, 201);
  });

  // --- Parties V2: List & Create ---

  router.get('/api/v2/parties', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const url = new URL(c.req.url);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const result = unwrapRpc(await stub.listTradingParties(auth.tid, auth.sub, url.searchParams.toString()));
    return c.json(result);
  });

  router.post('/api/v2/parties', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.createTradingPartyV2(auth.tid, auth.sub, operationId, body));
    return c.json({ data }, 201);
  });

  // --- Parties V2: Detail, Edit, Profile, Status ---

  router.get('/api/v2/parties/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const partyId = c.req.param('id') ?? '';
    const role = assertSingleRoleParam(new URL(c.req.url));
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.getTradingPartyDetail(auth.tid, auth.sub, partyId, role));
    return c.json({ data });
  });

  router.patch('/api/v2/parties/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const partyId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.editTradingPartyNamePhoneV2(auth.tid, auth.sub, partyId, body));
    return c.json({ data });
  });

  router.patch('/api/v2/parties/:id/profile', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const partyId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.editTradingPartyProfileV2(auth.tid, auth.sub, partyId, body));
    return c.json({ data });
  });

  router.post('/api/v2/parties/:id/status', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const partyId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.setTradingPartyStatusV2(auth.tid, auth.sub, partyId, body));
    return c.json({ data });
  });

  // --- Parties V2: Non-Cash Historical Openings ---

  router.get('/api/v2/parties/:id/opening', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const partyId = c.req.param('id') ?? '';
    const role = assertSingleRoleParam(new URL(c.req.url));
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.readHistoricalPartyOpening(auth.tid, auth.sub, partyId, role));
    return c.json({ data });
  });

  router.post('/api/v2/parties/:id/opening', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const partyId = c.req.param('id') ?? '';
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(
      await stub.createHistoricalPartyOpening(auth.tid, auth.sub, partyId, operationId, body),
    );
    return c.json({ data }, 201);
  });

  router.patch('/api/v2/parties/:id/opening', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const partyId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.correctHistoricalPartyOpening(auth.tid, auth.sub, partyId, body));
    return c.json({ data });
  });

  // --- Parties V2: Role-Isolated Ledger ---

  router.get('/api/v2/parties/:id/ledger', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const partyId = c.req.param('id') ?? '';
    const url = new URL(c.req.url);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const ledger = unwrapRpc(
      await stub.readTradingPartyLedger(auth.tid, auth.sub, partyId, url.searchParams.toString()),
    );
    return c.json(ledger);
  });

  return router;
}
