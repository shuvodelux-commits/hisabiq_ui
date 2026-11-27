import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import type { WorkerEnv } from '../src/env.ts';
import { generateUlid } from '../src/domain/ulid.ts';
import {
  assertCustomerGroupName,
  assertPositiveVersion,
  assertTradingRole,
  isValidCalendarDate,
  resolveOpeningControlAccount,
  validatePartyImportBatch,
  validatePartyLedgerQuery,
  validatePartyListQuery,
  validatePartyOpeningCorrectionInput,
  validatePartyOpeningCreateInput,
  validatePartyV2CreateInput,
  validatePartyV2EditInput,
  validatePartyV2ProfileEditInput,
  validatePartyV2StatusInput,
} from '../src/domain/partyValidation.ts';

const workerEnv = env as unknown as WorkerEnv;
const workerExports = exports as unknown as {
  default: { fetch(input: string | Request, init?: RequestInit): Promise<Response> };
};

interface ApiErr {
  error: { code: string; message: string; details: Record<string, string>; traceId: string };
}

let seq = 84000000;
function nextPhone(): string {
  seq += 1;
  return `016${String(seq).padStart(8, '0')}`;
}

async function api<T>(
  method: string,
  path: string,
  token?: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; json: T }> {
  const headers: Record<string, string> = { Accept: 'application/json', ...(extraHeaders ?? {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await workerExports.default.fetch(`https://hisabiq.local${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return { status: 204, json: null as unknown as T };
  return { status: res.status, json: (await res.json()) as T };
}

async function signupOwner(label: string) {
  const phone = nextPhone();
  const password = `OwnerPass#${seq}`;
  const res = await api<{
    data: { accessToken: string; user: { id: string }; tenant: { id: string } };
  }>('POST', '/api/v1/auth/signup', undefined, {
    fullName: `${label} Owner`,
    phone,
    password,
    businessName: `${label} Traders`,
    timezone: 'Asia/Dhaka',
  });
  expect(res.status).toBe(201);
  return {
    phone,
    password,
    accessToken: res.json.data.accessToken,
    userId: res.json.data.user.id,
    tenantId: res.json.data.tenant.id,
  };
}

function makePartyCreate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    selectedRole: 'CUSTOMER',
    name: 'Test Customer',
    roles: ['CUSTOMER'],
    phone: '01710000001',
    address: null,
    guardianName: null,
    nid: null,
    email: null,
    notes: null,
    customerGroupId: null,
    creditLimitMinor: null,
    ...overrides,
  };
}

function makePartyProfileEdit(version: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    selectedRole: 'CUSTOMER',
    version,
    name: 'Test Customer',
    roles: ['CUSTOMER'],
    phone: '01710000001',
    address: null,
    guardianName: null,
    nid: null,
    email: null,
    notes: null,
    customerGroupId: null,
    creditLimitMinor: null,
    ...overrides,
  };
}

describe('D20 Exhaustive Backend Tests — Parties V2, Customer Groups, Ledgers, Openings & Batch Import', () => {
  it('1. GET /api/v1/party-setup RBAC, GET /api/v1/customer-groups & Customer Groups CRUD edge/error matrix', async () => {
    const owner = await signupOwner('PartyGrpExh');

    // Create role with ZERO party permissions -> /party-setup 403, /customer-groups 403
    const noPartyRole = await api<{ data: { id: string } }>('POST', '/api/v1/roles', owner.accessToken, {
      name: 'No Party Access',
      permissions: ['catalog.product.view'],
    });
    const npPhone = nextPhone();
    await api('POST', '/api/v1/users', owner.accessToken, {
      displayName: 'No Party Staff',
      phone: npPhone,
      password: 'NoPartyPass#1',
      roleId: noPartyRole.json.data.id,
    });
    const npLogin = await api<{ data: { accessToken: string } }>('POST', '/api/v1/auth/login', undefined, {
      identifier: npPhone,
      password: 'NoPartyPass#1',
    });
    const npToken = npLogin.json.data.accessToken;

    expect((await api<ApiErr>('GET', '/api/v1/party-setup', npToken)).status).toBe(403);
    expect((await api<ApiErr>('GET', '/api/v1/customer-groups', npToken)).status).toBe(403);

    // Owner GET /api/v1/customer-groups (previously untested endpoint!)
    const listEmpty = await api<{ data: Array<{ id: string; name: string }> }>('GET', '/api/v1/customer-groups', owner.accessToken);
    expect(listEmpty.status).toBe(200);
    expect(Array.isArray(listEmpty.json.data)).toBe(true);

    // Strict key check on create & rename
    expect((await api<ApiErr>('POST', '/api/v1/customer-groups', owner.accessToken, { name: 'VIP', extra: 1 })).status).toBe(400);
    const g1 = await api<{ data: { id: string; version: number } }>('POST', '/api/v1/customer-groups', owner.accessToken, { name: 'Wholesale' });
    expect(g1.status).toBe(201);
    const g2 = await api<{ data: { id: string; version: number } }>('POST', '/api/v1/customer-groups', owner.accessToken, { name: 'Retail' });
    expect(g2.status).toBe(201);

    const listPop = await api<{ data: Array<{ id: string; name: string }> }>('GET', '/api/v1/customer-groups', owner.accessToken);
    expect(listPop.status).toBe(200);
    expect(listPop.json.data.map((g) => g.name)).toContain('Wholesale');

    // Rename error matrix: invalid ULID, nonexistent, extra keys, duplicate name 409
    expect((await api<ApiErr>('PATCH', '/api/v1/customer-groups/bad-id', owner.accessToken, { name: 'X', expectedVersion: 1 })).status).toBe(400);
    expect((await api<ApiErr>('PATCH', `/api/v1/customer-groups/${generateUlid()}`, owner.accessToken, { name: 'X', expectedVersion: 1 })).status).toBe(404);
    expect((await api<ApiErr>('PATCH', `/api/v1/customer-groups/${g1.json.data.id}`, owner.accessToken, { name: 'X', expectedVersion: 1, badKey: 1 })).status).toBe(400);
    const dupRen = await api<ApiErr>('PATCH', `/api/v1/customer-groups/${g1.json.data.id}`, owner.accessToken, {
      name: 'Retail',
      expectedVersion: g1.json.data.version,
    });
    expect(dupRen.status).toBe(409);
    expect(dupRen.json.error.code).toBe('DUPLICATE_ENTRY');

    // Delete error matrix: invalid ULID, nonexistent
    expect((await api<ApiErr>('DELETE', '/api/v1/customer-groups/bad-id', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('DELETE', `/api/v1/customer-groups/${generateUlid()}`, owner.accessToken)).status).toBe(404);
  });

  it('2. Parties V2 list filters (status, groupId), all 6 sort columns ASC/DESC & assertSingleRoleParam guards', async () => {
    const owner = await signupOwner('PartyListExh');
    const grp = await api<{ data: { id: string } }>('POST', '/api/v1/customer-groups', owner.accessToken, { name: 'Gold Tier' });
    const groupId = grp.json.data.id;

    // Create 3 customers (1 with group + credit limit + opening, 1 plain, 1 inactive)
    const p1 = await api<{ data: { id: string; version: number } }>(
      'POST',
      '/api/v2/parties',
      owner.accessToken,
      makePartyCreate({ name: 'Alpha Customer', phone: '01710000001', customerGroupId: groupId, creditLimitMinor: 500000 }),
      { 'Idempotency-Key': generateUlid() },
    );
    expect(p1.status).toBe(201);
    const p2 = await api<{ data: { id: string; version: number } }>(
      'POST',
      '/api/v2/parties',
      owner.accessToken,
      makePartyCreate({ name: 'Beta Customer', phone: '01720000002', creditLimitMinor: 100000 }),
      { 'Idempotency-Key': generateUlid() },
    );
    expect(p2.status).toBe(201);
    const p3 = await api<{ data: { id: string; version: number } }>(
      'POST',
      '/api/v2/parties',
      owner.accessToken,
      makePartyCreate({ name: 'Gamma Inactive', phone: '01730000003' }),
      { 'Idempotency-Key': generateUlid() },
    );
    expect(p3.status).toBe(201);

    // Give p1 an opening balance & deactivate p3
    const opRes = await api(
      'POST',
      `/api/v2/parties/${p1.json.data.id}/opening`,
      owner.accessToken,
      { role: 'CUSTOMER', direction: 'RECEIVABLE', amountMinor: 250000, businessDate: '2026-10-01' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(opRes.status).toBe(201);
    await api('POST', `/api/v2/parties/${p3.json.data.id}/status`, owner.accessToken, {
      selectedRole: 'CUSTOMER',
      version: p3.json.data.version,
      status: 'INACTIVE',
    });

    // Filter by status=ACTIVE & groupId
    const activeOnly = await api<{ data: Array<{ id: string }> }>(
      'GET',
      '/api/v2/parties?role=CUSTOMER&status=ACTIVE',
      owner.accessToken,
    );
    expect(activeOnly.status).toBe(200);
    expect(activeOnly.json.data.map((p) => p.id)).not.toContain(p3.json.data.id);

    const byGroup = await api<{ data: Array<{ id: string }> }>(
      'GET',
      `/api/v2/parties?role=CUSTOMER&groupId=${groupId}`,
      owner.accessToken,
    );
    expect(byGroup.status).toBe(200);
    expect(byGroup.json.data.map((p) => p.id)).toEqual([p1.json.data.id]);

    // Exercise ALL 6 sort columns (name, phone, groupName, creditLimit, status, balance) in both ASC and DESC
    for (const sort of ['name', 'phone', 'groupName', 'creditLimit', 'status', 'balance']) {
      for (const direction of ['ASC', 'DESC']) {
        const res = await api<{ data: Array<{ id: string }> }>(
          'GET',
          `/api/v2/parties?role=CUSTOMER&sort=${sort}&direction=${direction}`,
          owner.accessToken,
        );
        expect(res.status).toBe(200);
        expect(res.json.data.length).toBeGreaterThanOrEqual(3);
      }
    }

    // assertSingleRoleParam guards on detail & opening GET: unsupported query param, missing role, duplicate role
    expect((await api<ApiErr>('GET', `/api/v2/parties/${p1.json.data.id}?role=CUSTOMER&extra=1`, owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', `/api/v2/parties/${p1.json.data.id}`, owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', `/api/v2/parties/${p1.json.data.id}?role=CUSTOMER&role=SUPPLIER`, owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', `/api/v2/parties/${p1.json.data.id}/opening?extra=1`, owner.accessToken)).status).toBe(400);
  });

  it('3. Parties V2 mutations, openings & batch import error matrix (invalid ULIDs, wrong role 404, CAS 409, CUSTOMER phone guard, missing Idempotency-Key)', async () => {
    const owner = await signupOwner('PartyMutExh');

    // Create a CUSTOMER-only party
    const cust = await api<{ data: { id: string; version: number } }>(
      'POST',
      '/api/v2/parties',
      owner.accessToken,
      makePartyCreate({ name: 'Solo Customer', phone: '01744445555' }),
      { 'Idempotency-Key': generateUlid() },
    );
    expect(cust.status).toBe(201);
    const custId = cust.json.data.id;

    // Nonexistent customerGroupId on create -> 404
    const badGrpCreate = await api<ApiErr>(
      'POST',
      '/api/v2/parties',
      owner.accessToken,
      makePartyCreate({ name: 'Bad Grp', phone: '01744446666', customerGroupId: generateUlid() }),
      { 'Idempotency-Key': generateUlid() },
    );
    expect(badGrpCreate.status).toBe(404);

    // Invalid ULID across detail, edit, profile, status, ledger, opening get/create/correct
    expect((await api<ApiErr>('GET', '/api/v2/parties/bad-ulid?role=CUSTOMER', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('PATCH', '/api/v2/parties/bad-ulid', owner.accessToken, { selectedRole: 'CUSTOMER', version: 1, name: 'X', phone: '01711111111' })).status).toBe(400);
    expect((await api<ApiErr>('PATCH', '/api/v2/parties/bad-ulid/profile', owner.accessToken, makePartyProfileEdit(1))).status).toBe(400);
    expect((await api<ApiErr>('POST', '/api/v2/parties/bad-ulid/status', owner.accessToken, { selectedRole: 'CUSTOMER', version: 1, status: 'INACTIVE' })).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v2/parties/bad-ulid/ledger?role=CUSTOMER', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v2/parties/bad-ulid/opening?role=CUSTOMER', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('POST', '/api/v2/parties/bad-ulid/opening', owner.accessToken, { role: 'CUSTOMER', direction: 'RECEIVABLE', amountMinor: 100, businessDate: '2026-10-01' }, { 'Idempotency-Key': generateUlid() })).status).toBe(400);
    expect((await api<ApiErr>('PATCH', '/api/v2/parties/bad-ulid/opening', owner.accessToken, { role: 'CUSTOMER', direction: 'RECEIVABLE', amountMinor: 100, businessDate: '2026-10-01', expectedVersion: 1, reason: 'Fix' })).status).toBe(400);

    // Nonexistent ULID & wrong-role 404 across endpoints
    const ghostId = generateUlid();
    expect((await api<ApiErr>('PATCH', `/api/v2/parties/${ghostId}`, owner.accessToken, { selectedRole: 'CUSTOMER', version: 1, name: 'X', phone: '01711111111' })).status).toBe(404);
    expect((await api<ApiErr>('PATCH', `/api/v2/parties/${custId}`, owner.accessToken, { selectedRole: 'SUPPLIER', version: 1, name: 'X', phone: '01711111111' })).status).toBe(404);
    expect((await api<ApiErr>('PATCH', `/api/v2/parties/${ghostId}/profile`, owner.accessToken, makePartyProfileEdit(1))).status).toBe(404);
    expect((await api<ApiErr>('PATCH', `/api/v2/parties/${custId}/profile`, owner.accessToken, makePartyProfileEdit(1, { selectedRole: 'SUPPLIER', roles: ['SUPPLIER'] }))).status).toBe(404);
    expect((await api<ApiErr>('POST', `/api/v2/parties/${ghostId}/status`, owner.accessToken, { selectedRole: 'CUSTOMER', version: 1, status: 'INACTIVE' })).status).toBe(404);
    expect((await api<ApiErr>('POST', `/api/v2/parties/${custId}/status`, owner.accessToken, { selectedRole: 'SUPPLIER', version: 1, status: 'INACTIVE' })).status).toBe(404);
    expect((await api<ApiErr>('GET', `/api/v2/parties/${custId}/opening?role=SUPPLIER`, owner.accessToken)).status).toBe(404);
    expect((await api<ApiErr>('GET', `/api/v2/parties/${custId}/ledger?role=SUPPLIER`, owner.accessToken)).status).toBe(404);
    expect((await api<ApiErr>('POST', `/api/v2/parties/${ghostId}/opening`, owner.accessToken, { role: 'CUSTOMER', direction: 'RECEIVABLE', amountMinor: 100, businessDate: '2026-10-01' }, { 'Idempotency-Key': generateUlid() })).status).toBe(404);
    expect((await api<ApiErr>('PATCH', `/api/v2/parties/${ghostId}/opening`, owner.accessToken, { role: 'CUSTOMER', direction: 'RECEIVABLE', amountMinor: 100, businessDate: '2026-10-01', expectedVersion: 1, reason: 'Fix' })).status).toBe(404);

    // Clearing phone on party with CUSTOMER role -> 400
    expect((await api<ApiErr>('PATCH', `/api/v2/parties/${custId}`, owner.accessToken, { selectedRole: 'CUSTOMER', version: 1, name: 'Solo Customer', phone: null })).status).toBe(400);

    // CAS VERSION_CONFLICT on profile edit and status change
    expect((await api<ApiErr>('PATCH', `/api/v2/parties/${custId}/profile`, owner.accessToken, makePartyProfileEdit(99, { name: 'Solo', phone: '01744445555' }))).status).toBe(409);
    expect((await api<ApiErr>('POST', `/api/v2/parties/${custId}/status`, owner.accessToken, { selectedRole: 'CUSTOMER', version: 99, status: 'INACTIVE' })).status).toBe(409);

    // Opening create without Idempotency-Key -> 400 INVALID_OPERATION_ID
    const noOpKey = await api<ApiErr>('POST', `/api/v2/parties/${custId}/opening`, owner.accessToken, {
      role: 'CUSTOMER',
      direction: 'RECEIVABLE',
      amountMinor: 10000,
      businessDate: '2026-10-01',
    });
    expect(noOpKey.status).toBe(400);
    expect(noOpKey.json.error.code).toBe('INVALID_OPERATION_ID');

    // Correcting opening when NONE exists -> 404
    const noExistingOp = await api<ApiErr>('PATCH', `/api/v2/parties/${custId}/opening`, owner.accessToken, {
      role: 'CUSTOMER',
      direction: 'RECEIVABLE',
      amountMinor: 10000,
      businessDate: '2026-10-01',
      expectedVersion: 1,
      reason: 'Nothing to correct',
    });
    expect(noExistingOp.status).toBe(404);

    // Create opening, then test stale expectedVersion -> 409 VERSION_CONFLICT
    const createdOp = await api<{ data: { version: number } }>(
      'POST',
      `/api/v2/parties/${custId}/opening`,
      owner.accessToken,
      { role: 'CUSTOMER', direction: 'RECEIVABLE', amountMinor: 50000, businessDate: '2026-10-01' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(createdOp.status).toBe(201);
    const staleOp = await api<ApiErr>('PATCH', `/api/v2/parties/${custId}/opening`, owner.accessToken, {
      role: 'CUSTOMER',
      direction: 'RECEIVABLE',
      amountMinor: 60000,
      businessDate: '2026-10-01',
      expectedVersion: 99,
      reason: 'Stale',
    });
    expect(staleOp.status).toBe(409);
    expect(staleOp.json.error.code).toBe('VERSION_CONFLICT');

    // Batch import without Idempotency-Key -> 400 INVALID_OPERATION_ID
    const impNoKey = await api<ApiErr>('POST', '/api/v2/parties/import', owner.accessToken, {
      items: [{ name: 'Bulk Sup', roles: ['SUPPLIER'] }],
    });
    expect(impNoKey.status).toBe(400);
    expect(impNoKey.json.error.code).toBe('INVALID_OPERATION_ID');

    // Batch import reusing an existing customer group & importing VENDOR when vendors_enabled=on vs off
    await api('POST', '/api/v1/customer-groups', owner.accessToken, { name: 'Shared Group' });
    const impReuse = await api<{ data: { importedCount: number } }>(
      'POST',
      '/api/v2/parties/import',
      owner.accessToken,
      {
        items: [
          { name: 'Grouped Customer', phone: '01755551111', roles: ['CUSTOMER'], customerGroupName: 'Shared Group' },
          { name: 'Vendor Import', phone: '01755552222', roles: ['VENDOR'] },
        ],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(impReuse.status).toBe(201);
    expect(impReuse.json.data.importedCount).toBe(2);

    // Disable vendors_enabled -> VENDOR batch import rejected with 409 FEATURE_DISABLED
    await api('POST', '/api/v1/settings/value', owner.accessToken, { key: 'vendors_enabled', value: 'off' });
    const impVendorOff = await api<ApiErr>(
      'POST',
      '/api/v2/parties/import',
      owner.accessToken,
      { items: [{ name: 'Blocked Vendor', phone: '01755553333', roles: ['VENDOR'] }] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(impVendorOff.status).toBe(409);

    // Verify double-entry trial balance invariant across the tenant DO = 0
    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(owner.tenantId));
    const snap = await stub.getSnapshot(owner.tenantId);
    expect(snap.ok).toBe(true);
    expect((snap as { ok: true; data: { trialBalanceSignedSum: number } }).data.trialBalanceSignedSum).toBe(0);
  });

  it('4. Party domain validators exhaustive boundary matrix (partyValidation.ts)', () => {
    expect(() => assertTradingRole('LENDER')).toThrow();
    expect(() => assertCustomerGroupName('   ')).toThrow();
    expect(() => assertCustomerGroupName('A'.repeat(121))).toThrow();
    expect(() => assertPositiveVersion(0)).toThrow();
    expect(isValidCalendarDate('2026-02-29')).toBe(false);
    expect(isValidCalendarDate('2026-11-26')).toBe(true);

    // Opening control accounts across all 3 trading roles & both directions
    expect(resolveOpeningControlAccount('CUSTOMER', 'RECEIVABLE')).toEqual({ accountCode: 'AR', signedSign: 1 });
    expect(resolveOpeningControlAccount('CUSTOMER', 'PAYABLE')).toEqual({ accountCode: 'CUSTOMER_ADVANCE', signedSign: -1 });
    expect(resolveOpeningControlAccount('SUPPLIER', 'PAYABLE')).toEqual({ accountCode: 'AP', signedSign: -1 });
    expect(resolveOpeningControlAccount('SUPPLIER', 'RECEIVABLE')).toEqual({ accountCode: 'SUPPLIER_ADVANCE', signedSign: 1 });
    expect(resolveOpeningControlAccount('VENDOR', 'PAYABLE')).toEqual({ accountCode: 'VENDOR_PAYABLE', signedSign: -1 });
    expect(resolveOpeningControlAccount('VENDOR', 'RECEIVABLE')).toEqual({ accountCode: 'VENDOR_ADVANCE', signedSign: 1 });

    // List & ledger query validation boundaries
    expect(() => validatePartyListQuery(new URLSearchParams('role=CUSTOMER&unknown=1'))).toThrow();
    expect(() => validatePartyListQuery(new URLSearchParams('role=CUSTOMER&status=BOGUS'))).toThrow();
    expect(() => validatePartyListQuery(new URLSearchParams('role=CUSTOMER&groupId=not-ulid'))).toThrow();
    expect(() => validatePartyListQuery(new URLSearchParams('role=CUSTOMER&sort=bogus'))).toThrow();
    expect(() => validatePartyListQuery(new URLSearchParams('role=CUSTOMER&direction=LEFT'))).toThrow();
    expect(() => validatePartyListQuery(new URLSearchParams('role=CUSTOMER&limit=999'))).toThrow();
    expect(() => validatePartyListQuery(new URLSearchParams('role=CUSTOMER&cursor=not-ulid'))).toThrow();

    expect(() => validatePartyLedgerQuery(new URLSearchParams('role=CUSTOMER&bad=1'))).toThrow();
    expect(() => validatePartyLedgerQuery(new URLSearchParams('role=CUSTOMER&fromDate=2026-02-30'))).toThrow();
    expect(() => validatePartyLedgerQuery(new URLSearchParams('role=CUSTOMER&toDate=bad'))).toThrow();
    expect(() => validatePartyLedgerQuery(new URLSearchParams('role=CUSTOMER&fromDate=2026-12-10&toDate=2026-12-01'))).toThrow();
    expect(() => validatePartyLedgerQuery(new URLSearchParams('role=CUSTOMER&limit=0'))).toThrow();
    expect(() => validatePartyLedgerQuery(new URLSearchParams('role=CUSTOMER&cursor=bad'))).toThrow();

    // Create / edit / profile / status / opening / import validation errors
    expect(() => validatePartyV2CreateInput(makePartyCreate({ roles: [] }))).toThrow();
    expect(() => validatePartyV2CreateInput(makePartyCreate({ roles: ['CUSTOMER'], selectedRole: 'SUPPLIER' }))).toThrow();
    expect(() => validatePartyV2CreateInput(makePartyCreate({ phone: null }))).toThrow();
    expect(() => validatePartyV2CreateInput(makePartyCreate({ creditLimitMinor: -1 }))).toThrow();
    expect(() => validatePartyV2CreateInput(makePartyCreate({ customerGroupId: 'bad' }))).toThrow();
    expect(() => validatePartyV2CreateInput(makePartyCreate({ email: 'e'.repeat(201) }))).toThrow();
    expect(() => validatePartyV2CreateInput(makePartyCreate({ extra: 1 }))).toThrow();

    expect(() => validatePartyV2EditInput({ selectedRole: 'CUSTOMER', version: 1, name: 'X', phone: '01711111111', extra: 1 })).toThrow();
    expect(() => validatePartyV2ProfileEditInput(makePartyProfileEdit(1, { extra: 1 }))).toThrow();
    expect(() => validatePartyV2StatusInput({ selectedRole: 'CUSTOMER', version: 1, status: 'DELETED' })).toThrow();

    expect(() => validatePartyOpeningCreateInput({ role: 'CUSTOMER', direction: 'SIDEWAYS', amountMinor: 100, businessDate: '2026-11-26' })).toThrow();
    expect(() => validatePartyOpeningCreateInput({ role: 'CUSTOMER', direction: 'RECEIVABLE', amountMinor: 0, businessDate: '2026-11-26' })).toThrow();
    expect(() => validatePartyOpeningCreateInput({ role: 'CUSTOMER', direction: 'RECEIVABLE', amountMinor: 100, businessDate: '2026-02-30' })).toThrow();

    expect(() => validatePartyOpeningCorrectionInput({ role: 'CUSTOMER', direction: 'RECEIVABLE', amountMinor: 100, businessDate: '2026-11-26', expectedVersion: 1, reason: '  ' })).toThrow();
    expect(() => validatePartyOpeningCorrectionInput({ role: 'CUSTOMER', direction: 'RECEIVABLE', amountMinor: -5, businessDate: '2026-11-26', expectedVersion: 1, reason: 'Bad' })).toThrow();

    expect(() => validatePartyImportBatch({ items: [] })).toThrow();
    expect(() => validatePartyImportBatch({ items: [{ name: 'A', phone: '01711111111', roles: ['CUSTOMER'], opening: 'bad' }] })).toThrow();
    expect(() =>
      validatePartyImportBatch({
        items: [
          {
            name: 'A',
            phone: '01711111111',
            roles: ['CUSTOMER'],
            opening: { role: 'SUPPLIER', direction: 'PAYABLE', amountMinor: 100, businessDate: '2026-11-26' },
          },
        ],
      }),
    ).toThrow();
  });
});
