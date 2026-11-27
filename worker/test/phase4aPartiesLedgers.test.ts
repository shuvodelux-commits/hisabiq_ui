import { env, exports } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { generateUlid, isUlid } from '../src/domain/ulid.ts';
import type { WorkerEnv } from '../src/env.ts';
import type { TenantDO } from '../src/tenant/TenantDO.ts';
import {
  decodeHistoricalPartyOpening,
  decodePartySetup,
  decodePartyV2CreateReceipt,
  decodePartyV2EditReceipt,
  decodePartyV2StatusReceipt,
  decodePurchaseSupplier,
  decodePurchaseSupplierList,
  decodeTradingLedger,
  decodeTradingPartyDetail,
  decodeTradingPartyList,
} from './liveFrontendDecoders.mjs';

const workerEnv = env as unknown as WorkerEnv;
const workerExports = exports as unknown as {
  default: { fetch(input: string | Request, init?: RequestInit): Promise<Response> };
};

let phoneSeq = 40000000;
function nextPhone(): string {
  phoneSeq += 1;
  return `018${String(phoneSeq).padStart(8, '0')}`;
}

async function apiJson<T>(
  method: string,
  path: string,
  accessToken?: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; json: T; headers: Headers }> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...extraHeaders,
  };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await workerExports.default.fetch(`https://hisabiq.local${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const json = (text ? JSON.parse(text) : null) as T;
  return { status: res.status, json, headers: res.headers };
}

async function signupOwner(businessName: string): Promise<{
  tenantId: string;
  userId: string;
  accessToken: string;
  phone: string;
  password: string;
}> {
  const phone = nextPhone();
  const password = 'OwnerPass#2026';
  const res = await apiJson<{
    data: {
      accessToken: string;
      user: { id: string };
      tenant: { id: string };
    };
  }>('POST', '/api/v1/auth/signup', undefined, {
    fullName: 'Owner Rahman',
    phone,
    businessName,
    password,
  });
  expect(res.status).toBe(201);
  return {
    tenantId: res.json.data.tenant.id,
    userId: res.json.data.user.id,
    accessToken: res.json.data.accessToken,
    phone,
    password,
  };
}

async function createStaffWithRole(
  ownerToken: string,
  roleCodeOrId: string,
  displayName: string,
  isCustomRoleId = false,
): Promise<{ userId: string; accessToken: string }> {
  let roleId = roleCodeOrId;
  if (!isCustomRoleId) {
    const rolesRes = await apiJson<{ data: { roles: Array<{ id: string; code: string }> } }>(
      'GET',
      '/api/v1/roles',
      ownerToken,
    );
    expect(rolesRes.status).toBe(200);
    roleId = rolesRes.json.data.roles.find((r) => r.code === roleCodeOrId)!.id;
  }
  const phone = nextPhone();
  const password = 'StaffPass#2026';
  const created = await apiJson<{ data: { id: string } }>('POST', '/api/v1/users', ownerToken, {
    phone,
    displayName,
    roleId,
    password,
  });
  expect(created.status).toBe(201);
  const login = await apiJson<{ data: { accessToken: string } }>(
    'POST',
    '/api/v1/auth/login',
    undefined,
    { identifier: phone, password },
  );
  expect(login.status).toBe(200);
  return { userId: created.json.data.id, accessToken: login.json.data.accessToken };
}

describe('Phase 4A Cloudflare Worker: Parties V2, Customer Groups, Role-Isolated Ledgers, Non-Cash Openings & Batch Import', () => {
  it('1. GET /api/v1/party-setup & Customer Groups CRUD pass strict decodePartySetup verbatim', async () => {
    const owner = await signupOwner('Dhaka Party House');

    const setup0 = await apiJson<unknown>('GET', '/api/v1/party-setup', owner.accessToken);
    expect(setup0.status).toBe(200);
    const decoded0 = decodePartySetup(setup0.json);
    expect(decoded0.data.groups).toEqual([]);
    expect(decoded0.data.features).toEqual({ customerGroups: true, vendors: true });
    expect(decoded0.data.fields).toEqual({
      address: true,
      guardianName: true,
      nid: true,
      email: true,
      notes: true,
    });

    // Create Customer Group
    const g1 = await apiJson<{ data: { id: string; name: string; version: number } }>(
      'POST',
      '/api/v1/customer-groups',
      owner.accessToken,
      { name: 'Wholesale VIP' },
    );
    expect(g1.status).toBe(201);
    expect(isUlid(g1.json.data.id)).toBe(true);
    expect(g1.json.data.name).toBe('Wholesale VIP');

    // Duplicate group name rejected 409
    const dup = await apiJson('POST', '/api/v1/customer-groups', owner.accessToken, {
      name: '  wholesale   vip ',
    });
    expect(dup.status).toBe(409);

    // Rename with CAS version
    const renamed = await apiJson<{ data: { id: string; name: string; version: number } }>(
      'PATCH',
      `/api/v1/customer-groups/${g1.json.data.id}`,
      owner.accessToken,
      { name: 'Wholesale Gold', expectedVersion: 1 },
    );
    expect(renamed.status).toBe(200);
    expect(renamed.json.data.version).toBe(2);

    // Stale CAS rejected 409
    const stale = await apiJson(
      'PATCH',
      `/api/v1/customer-groups/${g1.json.data.id}`,
      owner.accessToken,
      { name: 'Stale', expectedVersion: 1 },
    );
    expect(stale.status).toBe(409);

    // Party setup reflects renamed group
    const setup1 = await apiJson<unknown>('GET', '/api/v1/party-setup', owner.accessToken);
    expect(setup1.status).toBe(200);
    const decoded1 = decodePartySetup(setup1.json);
    expect(decoded1.data.groups).toEqual([{ id: g1.json.data.id, name: 'Wholesale Gold' }]);

    // Unused group can be deleted
    const g2 = await apiJson<{ data: { id: string } }>('POST', '/api/v1/customer-groups', owner.accessToken, {
      name: 'Temp Group',
    });
    expect(g2.status).toBe(201);
    const del = await apiJson('DELETE', `/api/v1/customer-groups/${g2.json.data.id}`, owner.accessToken);
    expect(del.status).toBe(200);
  });

  it('2. POST /api/v2/parties (idempotent ULID), GET list/detail, strict decoders & Purchase Supplier projection', async () => {
    const owner = await signupOwner('Karim Trading Co');

    const groupRes = await apiJson<{ data: { id: string } }>('POST', '/api/v1/customer-groups', owner.accessToken, {
      name: 'Retail Credit',
    });
    const groupId = groupRes.json.data.id;

    // Missing Idempotency-Key rejected 400
    const noKey = await apiJson('POST', '/api/v2/parties', owner.accessToken, {
      selectedRole: 'CUSTOMER',
      name: 'No Key Customer',
      roles: ['CUSTOMER'],
      phone: '01711112222',
      address: null,
      guardianName: null,
      nid: null,
      email: null,
      notes: null,
      customerGroupId: null,
      creditLimitMinor: null,
    });
    expect(noKey.status).toBe(400);

    // Customer without phone rejected 400
    const noPhone = await apiJson(
      'POST',
      '/api/v2/parties',
      owner.accessToken,
      {
        selectedRole: 'CUSTOMER',
        name: 'Phone Missing',
        roles: ['CUSTOMER'],
        phone: null,
        address: null,
        guardianName: null,
        nid: null,
        email: null,
        notes: null,
        customerGroupId: null,
        creditLimitMinor: null,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(noPhone.status).toBe(400);

    // Supplier with customerGroupId rejected 400
    const badSupplier = await apiJson(
      'POST',
      '/api/v2/parties',
      owner.accessToken,
      {
        selectedRole: 'SUPPLIER',
        name: 'Bad Supplier',
        roles: ['SUPPLIER'],
        phone: null,
        address: null,
        guardianName: null,
        nid: null,
        email: null,
        notes: null,
        customerGroupId: groupId,
        creditLimitMinor: null,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(badSupplier.status).toBe(400);

    // Create multi-role Customer + Supplier with idempotent ULID
    const opId = generateUlid();
    const createPayload = {
      selectedRole: 'CUSTOMER' as const,
      name: 'Karim Electrical',
      roles: ['CUSTOMER', 'SUPPLIER'] as const,
      phone: '01712345678',
      address: 'Nawabpur Road, Dhaka',
      guardianName: 'Md. Abdul Karim',
      nid: '1988123456789',
      email: 'karim@example.com',
      notes: 'Long-term partner',
      customerGroupId: groupId,
      creditLimitMinor: 800_000,
    };

    const created = await apiJson<unknown>('POST', '/api/v2/parties', owner.accessToken, createPayload, {
      'Idempotency-Key': opId,
    });
    expect(created.status).toBe(201);
    const decodedCreate = decodePartyV2CreateReceipt(created.json, 'CUSTOMER');
    const partyId = decodedCreate.data.id;
    expect(decodedCreate.data.version).toBe(1);
    expect(decodedCreate.data.status).toBe('ACTIVE');

    // Exact replay returns identical receipt
    const replay = await apiJson<unknown>('POST', '/api/v2/parties', owner.accessToken, createPayload, {
      'Idempotency-Key': opId,
    });
    expect(replay.status).toBe(201);
    expect(decodePartyV2CreateReceipt(replay.json, 'CUSTOMER').data.id).toBe(partyId);

    // Mismatched payload with same key -> 409 IDEMPOTENCY_KEY_REUSED
    const mismatch = await apiJson(
      'POST',
      '/api/v2/parties',
      owner.accessToken,
      { ...createPayload, name: 'Different Name' },
      { 'Idempotency-Key': opId },
    );
    expect(mismatch.status).toBe(409);

    // Deleting a Customer Group referenced by a customer MUST fail 409
    const delInUse = await apiJson('DELETE', `/api/v1/customer-groups/${groupId}`, owner.accessToken);
    expect(delInUse.status).toBe(409);

    // Read as CUSTOMER -> passes decodeTradingPartyList & decodeTradingPartyDetail
    const custList = await apiJson<unknown>('GET', '/api/v2/parties?role=CUSTOMER', owner.accessToken);
    expect(custList.status).toBe(200);
    const decCustList = decodeTradingPartyList(custList.json, 'CUSTOMER');
    expect(decCustList.summary.total).toBe(1);
    expect(decCustList.summary.ungrouped).toBe(0);
    expect(decCustList.data[0].customerGroupId).toBe(groupId);
    expect(decCustList.data[0].customerGroupName).toBe('Retail Credit');
    expect(decCustList.data[0].creditLimitMinor).toBe(800_000);

    // Read SAME party as SUPPLIER -> Customer-only fields MUST be null, passes decodeTradingPartyList & decodePurchaseSupplierList!
    const supList = await apiJson<unknown>('GET', '/api/v2/parties?role=SUPPLIER', owner.accessToken);
    expect(supList.status).toBe(200);
    const decSupList = decodeTradingPartyList(supList.json, 'SUPPLIER');
    expect(decSupList.summary.ungrouped).toBe(null);
    expect(decSupList.data[0].customerGroupId).toBe(null);
    expect(decSupList.data[0].customerGroupName).toBe(null);
    expect(decSupList.data[0].creditLimitMinor).toBe(null);
    const decPurchaseSupList = decodePurchaseSupplierList(supList.json);
    expect(decPurchaseSupList.data[0].id).toBe(partyId);

    const supDetail = await apiJson<unknown>('GET', `/api/v2/parties/${partyId}?role=SUPPLIER`, owner.accessToken);
    expect(supDetail.status).toBe(200);
    decodeTradingPartyDetail(supDetail.json, 'SUPPLIER');
    expect(decodePurchaseSupplier(supDetail.json).data.id).toBe(partyId);

    // Supplier query with Customer-only groupId or sort=creditLimit MUST fail 400
    const badSupQuery1 = await apiJson(
      'GET',
      `/api/v2/parties?role=SUPPLIER&groupId=${groupId}`,
      owner.accessToken,
    );
    expect(badSupQuery1.status).toBe(400);
    const badSupQuery2 = await apiJson(
      'GET',
      '/api/v2/parties?role=SUPPLIER&sort=creditLimit',
      owner.accessToken,
    );
    expect(badSupQuery2.status).toBe(400);
  });

  it('3. Strict RBAC & PII privacy isolation: Cashier sees WITHHELD profile/globalHistory & no Supplier role disclosure', async () => {
    const owner = await signupOwner('Privacy Mart');
    const cashier = await createStaffWithRole(owner.accessToken, 'cashier', 'Kamal Cashier');
    const storekeeper = await createStaffWithRole(owner.accessToken, 'storekeeper', 'Rahim Storekeeper');

    const created = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v2/parties',
      owner.accessToken,
      {
        selectedRole: 'CUSTOMER',
        name: 'Dual Role Enterprise',
        roles: ['CUSTOMER', 'SUPPLIER'],
        phone: '01755556666',
        address: 'Secret Home Address',
        guardianName: 'Secret Guardian',
        nid: '9999999999',
        email: 'secret@example.com',
        notes: 'VIP notes',
        customerGroupId: null,
        creditLimitMinor: 100_000,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(created.status).toBe(201);
    const partyId = created.json.data.id;

    // Cashier (has party.customer.view ONLY):
    const cashierCust = await apiJson<unknown>(
      'GET',
      `/api/v2/parties/${partyId}?role=CUSTOMER`,
      cashier.accessToken,
    );
    expect(cashierCust.status).toBe(200);
    const decCashier = decodeTradingPartyDetail(cashierCust.json, 'CUSTOMER');
    // Must NOT disclose SUPPLIER role, PII profile, or globalHistory!
    expect(decCashier.data.roles).toEqual(['CUSTOMER']);
    expect(decCashier.data.profile).toEqual({ state: 'WITHHELD' });
    expect(decCashier.data.globalHistory).toEqual({ state: 'WITHHELD' });

    // Cashier DENIED Supplier & Vendor lists (403)
    expect((await apiJson('GET', '/api/v2/parties?role=SUPPLIER', cashier.accessToken)).status).toBe(403);
    expect((await apiJson('GET', '/api/v2/parties?role=VENDOR', cashier.accessToken)).status).toBe(403);

    // Cashier DENIED creating/editing/status/opening (403)
    expect(
      (
        await apiJson(
          'POST',
          '/api/v2/parties',
          cashier.accessToken,
          {
            selectedRole: 'CUSTOMER',
            name: 'Unauth',
            roles: ['CUSTOMER'],
            phone: '01700001111',
            address: null,
            guardianName: null,
            nid: null,
            email: null,
            notes: null,
            customerGroupId: null,
            creditLimitMinor: null,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(403);

    // Storekeeper (has party.supplier.view ONLY): sees ONLY ['SUPPLIER'] + WITHHELD profile/globalHistory
    const skSup = await apiJson<unknown>(
      'GET',
      `/api/v2/parties/${partyId}?role=SUPPLIER`,
      storekeeper.accessToken,
    );
    expect(skSup.status).toBe(200);
    const decSk = decodeTradingPartyDetail(skSup.json, 'SUPPLIER');
    expect(decSk.data.roles).toEqual(['SUPPLIER']);
    expect(decSk.data.profile).toEqual({ state: 'WITHHELD' });
    expect(decSk.data.globalHistory).toEqual({ state: 'WITHHELD' });
    expect((await apiJson('GET', '/api/v2/parties?role=CUSTOMER', storekeeper.accessToken)).status).toBe(403);

    // Owner sees BOTH roles + VISIBLE profile + VISIBLE globalHistory
    const ownerDetail = await apiJson<unknown>(
      'GET',
      `/api/v2/parties/${partyId}?role=CUSTOMER`,
      owner.accessToken,
    );
    const decOwner = decodeTradingPartyDetail(ownerDetail.json, 'CUSTOMER');
    expect(decOwner.data.roles).toEqual(['CUSTOMER', 'SUPPLIER']);
    expect(decOwner.data.profile).toEqual({
      state: 'VISIBLE',
      data: {
        address: 'Secret Home Address',
        guardianName: 'Secret Guardian',
        nid: '9999999999',
        email: 'secret@example.com',
        notes: 'VIP notes',
      },
    });
    expect(decOwner.data.globalHistory).toEqual({ state: 'VISIBLE', hasLedgerEntries: false });
  });

  it('4. PATCH /api/v2/parties/:id (CAS edit), POST /status (no-op vs increment + multi-role RBAC), & profile edit', async () => {
    const owner = await signupOwner('Edit Status Shop');

    const created = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v2/parties',
      owner.accessToken,
      {
        selectedRole: 'CUSTOMER',
        name: 'Hasan Traders',
        roles: ['CUSTOMER', 'SUPPLIER'],
        phone: '01733334444',
        address: null,
        guardianName: null,
        nid: null,
        email: null,
        notes: null,
        customerGroupId: null,
        creditLimitMinor: null,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    const partyId = created.json.data.id;

    // Create custom role with ONLY party.customer.manage + party.customer.view (NO party.supplier.manage)
    const custOnlyRole = await apiJson<{ data: { id: string } }>('POST', '/api/v1/roles', owner.accessToken, {
      name: 'Customer Manager Only',
      permissions: ['party.customer.view', 'party.customer.manage'],
      cashRefundPerReturnMinor: 0,
      cashRefundPerDayMinor: 0,
    });
    expect(custOnlyRole.status).toBe(201);
    const custManager = await createStaffWithRole(owner.accessToken, custOnlyRole.json.data.id, 'Cust Mgr', true);

    // Customer-only manager MUST BE DENIED identity-wide status change & edit on a Customer+Supplier party (403)!
    const deniedStatus = await apiJson('POST', `/api/v2/parties/${partyId}/status`, custManager.accessToken, {
      selectedRole: 'CUSTOMER',
      version: 1,
      status: 'INACTIVE',
    });
    expect(deniedStatus.status).toBe(403);

    const deniedEdit = await apiJson('PATCH', `/api/v2/parties/${partyId}`, custManager.accessToken, {
      selectedRole: 'CUSTOMER',
      version: 1,
      name: 'Hijacked',
      phone: '01733334444',
    });
    expect(deniedEdit.status).toBe(403);

    // Owner edits name & phone (v1 -> v2) -> passes decodePartyV2EditReceipt
    const edited = await apiJson<unknown>('PATCH', `/api/v2/parties/${partyId}`, owner.accessToken, {
      selectedRole: 'CUSTOMER',
      version: 1,
      name: 'Hasan & Sons Traders',
      phone: '01733339999',
    });
    expect(edited.status).toBe(200);
    const decEdit = decodePartyV2EditReceipt(edited.json, partyId, 'CUSTOMER', 1);
    expect(decEdit.data.version).toBe(2);

    // Stale edit (v1) -> 409 VERSION_CONFLICT
    const staleEdit = await apiJson('PATCH', `/api/v2/parties/${partyId}`, owner.accessToken, {
      selectedRole: 'CUSTOMER',
      version: 1,
      name: 'Stale',
      phone: '01733339999',
    });
    expect(staleEdit.status).toBe(409);

    // Same-state status no-op (ACTIVE -> ACTIVE): version stays 2, zero audit increment!
    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(owner.tenantId)) as unknown as TenantDO;
    const snapBeforeNoop = await stub.getSnapshot(owner.tenantId);
    if (!snapBeforeNoop.ok) throw new Error('snapshot failed');
    const noopStatus = await apiJson<unknown>('POST', `/api/v2/parties/${partyId}/status`, owner.accessToken, {
      selectedRole: 'CUSTOMER',
      version: 2,
      status: 'ACTIVE',
    });
    expect(noopStatus.status).toBe(200);
    expect(decodePartyV2StatusReceipt(noopStatus.json, partyId, 'CUSTOMER', 2, 'ACTIVE').data.version).toBe(2);
    const snapAfterNoop = await stub.getSnapshot(owner.tenantId);
    if (!snapAfterNoop.ok) throw new Error('snapshot failed');
    expect(snapAfterNoop.data.auditEventsCount).toBe(snapBeforeNoop.data.auditEventsCount);

    // Actual status change (ACTIVE -> INACTIVE): version increments 2 -> 3 + audit recorded
    const deact = await apiJson<unknown>('POST', `/api/v2/parties/${partyId}/status`, owner.accessToken, {
      selectedRole: 'SUPPLIER',
      version: 2,
      status: 'INACTIVE',
    });
    expect(deact.status).toBe(200);
    expect(decodePartyV2StatusReceipt(deact.json, partyId, 'SUPPLIER', 2, 'INACTIVE').data.version).toBe(3);
    const snapAfterDeact = await stub.getSnapshot(owner.tenantId);
    if (!snapAfterDeact.ok) throw new Error('snapshot failed');
    expect(snapAfterDeact.data.auditEventsCount).toBe(snapAfterNoop.data.auditEventsCount + 1);

    // Full profile edit (adds VENDOR role + updates address & notes) with CAS v3 -> v4
    const profRes = await apiJson<{ data: { version: number; roles: string[] } }>(
      'PATCH',
      `/api/v2/parties/${partyId}/profile`,
      owner.accessToken,
      {
        selectedRole: 'CUSTOMER',
        version: 3,
        name: 'Hasan & Sons Traders',
        roles: ['CUSTOMER', 'SUPPLIER', 'VENDOR'],
        phone: '01733339999',
        address: 'Motijheel, Dhaka',
        guardianName: null,
        nid: null,
        email: 'hasan@example.com',
        notes: 'Now also consignment vendor',
        customerGroupId: null,
        creditLimitMinor: 500_000,
      },
    );
    expect(profRes.status).toBe(200);
    expect(profRes.json.data.version).toBe(4);
    expect(profRes.json.data.roles).toEqual(['CUSTOMER', 'SUPPLIER', 'VENDOR']);
  });

  it('5. Non-cash historical openings (session-free even with cash_session_enabled=ON), cross-role balance isolation, CAS correction & role-isolated ledger', async () => {
    const owner = await signupOwner('Ledger Balance Mart');

    // Enable cash_session_enabled = ON (with NO open cash session!) — historical openings MUST STILL SUCCEED!
    const cashToggle = await apiJson('POST', '/api/v1/settings/value', owner.accessToken, {
      key: 'cash_session_enabled',
      value: 'on',
    });
    expect(cashToggle.status).toBe(200);

    const created = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v2/parties',
      owner.accessToken,
      {
        selectedRole: 'CUSTOMER',
        name: 'Mizan Hardware',
        roles: ['CUSTOMER', 'SUPPLIER', 'VENDOR'],
        phone: '01788889999',
        address: null,
        guardianName: null,
        nid: null,
        email: null,
        notes: null,
        customerGroupId: null,
        creditLimitMinor: 400_000, // ৳4,000 limit
      },
      { 'Idempotency-Key': generateUlid() },
    );
    const partyId = created.json.data.id;

    // Before any opening -> GET /opening returns { data: null }
    const emptyOpn = await apiJson<unknown>(
      'GET',
      `/api/v2/parties/${partyId}/opening?role=CUSTOMER`,
      owner.accessToken,
    );
    expect(emptyOpn.status).toBe(200);
    expect(decodeHistoricalPartyOpening(emptyOpn.json, 'CUSTOMER').data).toBe(null);

    // 1. Post Customer RECEIVABLE opening: ৳5,000 (500_000 poisha -> exceeds ৳4,000 credit limit!)
    const custOpnKey = generateUlid();
    const custOpn = await apiJson<unknown>(
      'POST',
      `/api/v2/parties/${partyId}/opening`,
      owner.accessToken,
      {
        role: 'CUSTOMER',
        direction: 'RECEIVABLE',
        amountMinor: 500_000,
        businessDate: '2026-01-05',
      },
      { 'Idempotency-Key': custOpnKey },
    );
    expect(custOpn.status).toBe(201);
    const decCustOpn = decodeHistoricalPartyOpening(custOpn.json, 'CUSTOMER');
    expect(decCustOpn.data?.number).toBe('OPN-000001');
    expect(decCustOpn.data?.amountMinor).toBe(500_000);
    expect(decCustOpn.data?.version).toBe(1);

    // Replay returns identical opening; new key for same (party, role) returns 409 ALREADY_EXISTS
    const replayOpn = await apiJson<unknown>(
      'POST',
      `/api/v2/parties/${partyId}/opening`,
      owner.accessToken,
      {
        role: 'CUSTOMER',
        direction: 'RECEIVABLE',
        amountMinor: 500_000,
        businessDate: '2026-01-05',
      },
      { 'Idempotency-Key': custOpnKey },
    );
    expect(replayOpn.status).toBe(201);
    expect(decodeHistoricalPartyOpening(replayOpn.json, 'CUSTOMER').data?.id).toBe(decCustOpn.data?.id);

    const dupOpn = await apiJson(
      'POST',
      `/api/v2/parties/${partyId}/opening`,
      owner.accessToken,
      {
        role: 'CUSTOMER',
        direction: 'RECEIVABLE',
        amountMinor: 100_000,
        businessDate: '2026-01-05',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(dupOpn.status).toBe(409);

    // 2. Post Supplier PAYABLE opening: ৳3,000 (300_000 poisha -> netMinor = -300_000)
    const supOpn = await apiJson<unknown>(
      'POST',
      `/api/v2/parties/${partyId}/opening`,
      owner.accessToken,
      {
        role: 'SUPPLIER',
        direction: 'PAYABLE',
        amountMinor: 300_000,
        businessDate: '2026-01-06',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(supOpn.status).toBe(201);
    expect(decodeHistoricalPartyOpening(supOpn.json, 'SUPPLIER').data?.number).toBe('OPN-000002');

    // 3. Post Vendor PAYABLE opening: ৳1,500 (150_000 poisha -> netMinor = -150_000)
    const venOpn = await apiJson<unknown>(
      'POST',
      `/api/v2/parties/${partyId}/opening`,
      owner.accessToken,
      {
        role: 'VENDOR',
        direction: 'PAYABLE',
        amountMinor: 150_000,
        businessDate: '2026-01-07',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(venOpn.status).toBe(201);
    expect(decodeHistoricalPartyOpening(venOpn.json, 'VENDOR').data?.number).toBe('OPN-000003');

    // Verify ZERO cross-role balance netting & exact credit limit counter
    const cList = decodeTradingPartyList(
      (await apiJson<unknown>('GET', '/api/v2/parties?role=CUSTOMER', owner.accessToken)).json,
      'CUSTOMER',
    );
    expect(cList.data[0].balance).toEqual({
      netMinor: 500_000,
      direction: 'RECEIVABLE',
      outstandingMinor: 500_000,
      advanceMinor: 0,
    });
    expect(cList.summary.overCreditLimit).toBe(1);
    expect(cList.summary.totalOutstandingMinor).toBe(500_000);
    expect(cList.summary.totalAdvanceMinor).toBe(0);

    const sDetail = decodeTradingPartyDetail(
      (await apiJson<unknown>('GET', `/api/v2/parties/${partyId}?role=SUPPLIER`, owner.accessToken)).json,
      'SUPPLIER',
    );
    expect(sDetail.data.balance).toEqual({
      netMinor: -300_000,
      direction: 'PAYABLE',
      outstandingMinor: 0,
      advanceMinor: 300_000,
    });
    expect(sDetail.data.globalHistory).toEqual({ state: 'VISIBLE', hasLedgerEntries: true });

    const vDetail = decodeTradingPartyDetail(
      (await apiJson<unknown>('GET', `/api/v2/parties/${partyId}?role=VENDOR`, owner.accessToken)).json,
      'VENDOR',
    );
    expect(vDetail.data.balance).toEqual({
      netMinor: -150_000,
      direction: 'PAYABLE',
      outstandingMinor: 0,
      advanceMinor: 150_000,
    });

    // Verify strict role-isolated ledgers (Customer sees ONLY AR, Supplier ONLY AP, Vendor ONLY VENDOR_PAYABLE)
    const cLedger = decodeTradingLedger(
      (await apiJson<unknown>('GET', `/api/v2/parties/${partyId}/ledger?role=CUSTOMER`, owner.accessToken)).json,
      'CUSTOMER',
      partyId,
    );
    expect(cLedger.rows.length).toBe(1);
    expect(cLedger.rows[0].account).toBe('AR');
    expect(cLedger.rows[0].debitMinor).toBe(500_000);
    expect(cLedger.rows[0].creditMinor).toBe(0);
    expect(cLedger.rows[0].runningBalanceMinor).toBe(500_000);
    expect(cLedger.closingBalance).toEqual({
      netMinor: 500_000,
      direction: 'RECEIVABLE',
      outstandingMinor: 500_000,
      advanceMinor: 0,
    });

    const sLedger = decodeTradingLedger(
      (await apiJson<unknown>('GET', `/api/v2/parties/${partyId}/ledger?role=SUPPLIER`, owner.accessToken)).json,
      'SUPPLIER',
      partyId,
    );
    expect(sLedger.rows.length).toBe(1);
    expect(sLedger.rows[0].account).toBe('AP');
    expect(sLedger.rows[0].debitMinor).toBe(0);
    expect(sLedger.rows[0].creditMinor).toBe(300_000);
    expect(sLedger.rows[0].runningBalanceMinor).toBe(-300_000);

    // 4. Source-linked CAS correction of Customer opening (৳5,000 RECEIVABLE -> ৳2,500 PAYABLE advance)
    // Posts immutable reversal + repost journals (NEVER deletes original posted journal!)
    const corrected = await apiJson<unknown>(
      'PATCH',
      `/api/v2/parties/${partyId}/opening`,
      owner.accessToken,
      {
        role: 'CUSTOMER',
        expectedVersion: 1,
        direction: 'PAYABLE',
        amountMinor: 250_000,
        businessDate: '2026-01-10',
        reason: 'Corrected historical opening after khata check',
      },
    );
    expect(corrected.status).toBe(200);
    const decCorr = decodeHistoricalPartyOpening(corrected.json, 'CUSTOMER');
    expect(decCorr.data?.version).toBe(2);
    expect(decCorr.data?.direction).toBe('PAYABLE');
    expect(decCorr.data?.amountMinor).toBe(250_000);

    // Customer ledger now has 3 immutable lines (original +500k AR, reversal -500k AR, new -250k CUSTOMER_ADVANCE)
    const cLedgerAfter = decodeTradingLedger(
      (await apiJson<unknown>('GET', `/api/v2/parties/${partyId}/ledger?role=CUSTOMER`, owner.accessToken)).json,
      'CUSTOMER',
      partyId,
    );
    expect(cLedgerAfter.rows.length).toBe(3);
    expect(cLedgerAfter.closingBalance).toEqual({
      netMinor: -250_000,
      direction: 'PAYABLE',
      outstandingMinor: 0,
      advanceMinor: 250_000,
    });

    // Date-windowed ledger (fromDate='2026-01-10'): Jan 5 original (+500k) and Jan 5 reversal (-500k) net to 0 (SETTLED)!
    // Window has 1 row on Jan 10 (-250k CUSTOMER_ADVANCE), closingBalance = -250k PAYABLE.
    const windowed = decodeTradingLedger(
      (
        await apiJson<unknown>(
          'GET',
          `/api/v2/parties/${partyId}/ledger?role=CUSTOMER&fromDate=2026-01-10&toDate=2026-01-31`,
          owner.accessToken,
        )
      ).json,
      'CUSTOMER',
      partyId,
    );
    expect(windowed.openingBalance).toEqual({
      netMinor: 0,
      direction: 'SETTLED',
      outstandingMinor: 0,
      advanceMinor: 0,
    });
    expect(windowed.rows.length).toBe(1);
    expect(windowed.rows[0].businessDate).toBe('2026-01-10');
    expect(windowed.closingBalance).toEqual({
      netMinor: -250_000,
      direction: 'PAYABLE',
      outstandingMinor: 0,
      advanceMinor: 250_000,
    });

    // Moving opening EARLIER (2026-01-10 -> 2026-01-01, RECEIVABLE 200k): reversal posts on 2026-01-10, new opening on 2026-01-01
    // Window 2026-01-01..2026-01-05 MUST show clean +200k RECEIVABLE (zero phantom payable)!
    const earlier = await apiJson<unknown>(
      'PATCH',
      `/api/v2/parties/${partyId}/opening`,
      owner.accessToken,
      {
        role: 'CUSTOMER',
        expectedVersion: 2,
        direction: 'RECEIVABLE',
        amountMinor: 200_000,
        businessDate: '2026-01-01',
        reason: 'Moved opening date earlier to fiscal start',
      },
    );
    expect(earlier.status).toBe(200);
    expect(decodeHistoricalPartyOpening(earlier.json, 'CUSTOMER').data?.version).toBe(3);
    const earlyWindow = decodeTradingLedger(
      (
        await apiJson<unknown>(
          'GET',
          `/api/v2/parties/${partyId}/ledger?role=CUSTOMER&fromDate=2026-01-01&toDate=2026-01-05`,
          owner.accessToken,
        )
      ).json,
      'CUSTOMER',
      partyId,
    );
    expect(earlyWindow.closingBalance).toEqual({
      netMinor: 200_000,
      direction: 'RECEIVABLE',
      outstandingMinor: 200_000,
      advanceMinor: 0,
    });

    // Double-entry trial balance MUST equal exact 0 across ALL journals in TenantDO!
    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(owner.tenantId)) as unknown as TenantDO;
    const snap = await stub.getSnapshot(owner.tenantId);
    if (!snap.ok) throw new Error('snapshot failed');
    expect(snap.data.trialBalanceSignedSum).toBe(0);
    expect(snap.data.journalEntriesCount).toBe(7); // 3 openings + 2 reversals + 2 reposts
  });

  it('6. Atomic party batch import (POST /api/v2/parties/import): real mid-tx SQL rollback on duplicate phone, idempotent replay & cross-tenant isolation', async () => {
    const tenantA = await signupOwner('Import Shop A');
    const tenantB = await signupOwner('Import Shop B');

    // Batch where row 1 writes group + party + role + opening + journals + opn_seq,
    // and row 2 collides mid-transaction on normalized phone (017-1000-2000 vs 01710002000) -> 409 FULL ROLLBACK!
    const midTxFail = await apiJson(
      'POST',
      '/api/v2/parties/import',
      tenantA.accessToken,
      {
        items: [
          {
            name: 'Valid Row 1',
            roles: ['CUSTOMER'],
            phone: '01710002000',
            customerGroupName: 'Auto Group',
            opening: { role: 'CUSTOMER', direction: 'RECEIVABLE', amountMinor: 100_000, businessDate: '2026-01-01' },
          },
          {
            name: 'Duplicate Normalized Phone Row 2',
            roles: ['CUSTOMER'],
            phone: '017-1000-2000',
          },
        ],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(midTxFail.status).toBe(409);

    // Zero parties, zero groups, zero journals committed!
    const afterRollback = decodeTradingPartyList(
      (await apiJson<unknown>('GET', '/api/v2/parties?role=CUSTOMER', tenantA.accessToken)).json,
      'CUSTOMER',
    );
    expect(afterRollback.data.length).toBe(0);
    expect(decodePartySetup((await apiJson<unknown>('GET', '/api/v1/party-setup', tenantA.accessToken)).json).data.groups.length).toBe(0);
    const stubA = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(tenantA.tenantId)) as unknown as TenantDO;
    const snapAfterRollback = await stubA.getSnapshot(tenantA.tenantId);
    if (!snapAfterRollback.ok) throw new Error('snapshot failed');
    expect(snapAfterRollback.data.journalEntriesCount).toBe(0);

    // Valid atomic batch import: 2 parties, 1 new group, 2 balanced openings (verifies opn_seq rolled back -> OPN-000001!)
    const importOpId = generateUlid();
    const goodBatch = {
      items: [
        {
          name: 'Sylhet Grocery Customer',
          roles: ['CUSTOMER'],
          phone: '01710002001',
          customerGroupName: 'Sylhet Regulars',
          creditLimitMinor: 300_000,
          opening: { role: 'CUSTOMER', direction: 'RECEIVABLE', amountMinor: 120_000, businessDate: '2026-01-02' },
        },
        {
          name: 'Chittagong Mill Supplier',
          roles: ['SUPPLIER'],
          phone: '01810002002',
          opening: { role: 'SUPPLIER', direction: 'PAYABLE', amountMinor: 450_000, businessDate: '2026-01-02' },
        },
      ],
    };

    const impRes = await apiJson<{
      data: { importedCount: number; createdGroups: number; openingsPosted: number; partyIds: string[] };
    }>('POST', '/api/v2/parties/import', tenantA.accessToken, goodBatch, {
      'Idempotency-Key': importOpId,
    });
    expect(impRes.status).toBe(201);
    expect(impRes.json.data.importedCount).toBe(2);
    expect(impRes.json.data.createdGroups).toBe(1);
    expect(impRes.json.data.openingsPosted).toBe(2);
    expect(impRes.json.data.partyIds.length).toBe(2);

    // Confirm opn_seq rolled back on the failed batch -> first committed opening is OPN-000001!
    const firstOpn = decodeHistoricalPartyOpening(
      (await apiJson<unknown>('GET', `/api/v2/parties/${impRes.json.data.partyIds[0]}/opening?role=CUSTOMER`, tenantA.accessToken)).json,
      'CUSTOMER',
    );
    expect(firstOpn.data?.number).toBe('OPN-000001');

    // Re-importing existing DB phone with a new Idempotency-Key -> 409 DUPLICATE_ENTRY & rollback!
    const existingPhoneDup = await apiJson(
      'POST',
      '/api/v2/parties/import',
      tenantA.accessToken,
      {
        items: [
          { name: 'Brand New Row', roles: ['CUSTOMER'], phone: '01799990000' },
          { name: 'Collides Existing DB', roles: ['CUSTOMER'], phone: '017-1000-2001' },
        ],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(existingPhoneDup.status).toBe(409);

    // Exact replay returns identical receipt; mismatch payload on same key returns 409
    const impReplay = await apiJson<{ data: { partyIds: string[] } }>(
      'POST',
      '/api/v2/parties/import',
      tenantA.accessToken,
      goodBatch,
      { 'Idempotency-Key': importOpId },
    );
    expect(impReplay.status).toBe(201);
    expect(impReplay.json.data.partyIds).toEqual(impRes.json.data.partyIds);

    const impMismatch = await apiJson(
      'POST',
      '/api/v2/parties/import',
      tenantA.accessToken,
      { items: [{ name: 'Different', roles: ['SUPPLIER'], phone: '01911112222' }] },
      { 'Idempotency-Key': importOpId },
    );
    expect(impMismatch.status).toBe(409);

    // Tenant A trial balance = 0
    const snapA = await stubA.getSnapshot(tenantA.tenantId);
    if (!snapA.ok) throw new Error('snapshot failed');
    expect(snapA.data.trialBalanceSignedSum).toBe(0);

    // Cross-tenant physical isolation: Tenant B sees 0 customers, 0 groups, and 404 on Tenant A's party ID!
    const bList = decodeTradingPartyList(
      (await apiJson<unknown>('GET', '/api/v2/parties?role=CUSTOMER', tenantB.accessToken)).json,
      'CUSTOMER',
    );
    expect(bList.data.length).toBe(0);
    const bCrossRead = await apiJson(
      'GET',
      `/api/v2/parties/${impRes.json.data.partyIds[0]}?role=CUSTOMER`,
      tenantB.accessToken,
    );
    expect(bCrossRead.status).toBe(404);
  });

  it('7. Adversarial D08 security: non-trading roles (LENDER/OWNER), non-disclosing 403s, manage-only profile edit, system-reserved & INACTIVE guards', async () => {
    const owner = await signupOwner('D08 Guard House');

    // Create a Customer party, then attach non-trading LENDER role + LENDER_LOAN_PAYABLE journal via DO SQL
    const created = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v2/parties',
      owner.accessToken,
      {
        selectedRole: 'CUSTOMER',
        name: 'Confidential Lender Customer',
        roles: ['CUSTOMER'],
        phone: '01722223333',
        address: null,
        guardianName: null,
        nid: null,
        email: null,
        notes: null,
        customerGroupId: null,
        creditLimitMinor: null,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    const lenderPartyId = created.json.data.id;

    // Create a second party to mark is_system_reserved = 1 (e.g., Walk-in Customer)
    const walkin = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v2/parties',
      owner.accessToken,
      {
        selectedRole: 'CUSTOMER',
        name: 'Walk-in Customer',
        roles: ['CUSTOMER'],
        phone: '01700000000',
        address: null,
        guardianName: null,
        nid: null,
        email: null,
        notes: null,
        customerGroupId: null,
        creditLimitMinor: null,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    const walkinId = walkin.json.data.id;

    // Create a multi-role Customer+Supplier party for non-disclosure check
    const multi = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v2/parties',
      owner.accessToken,
      {
        selectedRole: 'CUSTOMER',
        name: 'Dual Secret Party',
        roles: ['CUSTOMER', 'SUPPLIER'],
        phone: '01744445555',
        address: null,
        guardianName: null,
        nid: null,
        email: null,
        notes: null,
        customerGroupId: null,
        creditLimitMinor: null,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    const multiId = multi.json.data.id;

    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(owner.tenantId));
    await runInDurableObject(stub, async (_instance, state) => {
      const now = new Date().toISOString();
      state.storage.sql.exec(
        "INSERT INTO party_roles (party_id, role, created_at) VALUES (?, 'LENDER', ?)",
        lenderPartyId,
        now,
      );
      const jeId = generateUlid();
      state.storage.sql.exec(
        "INSERT INTO journal_entries (id, source_type, source_id, source_number, business_date, created_at) VALUES (?, 'LOAN_IN', ?, 'LN-001', '2026-01-02', ?)",
        jeId,
        generateUlid(),
        now,
      );
      state.storage.sql.exec(
        "INSERT INTO journal_lines (id, entry_id, account_code, amount_signed_minor, party_id, party_role) VALUES (?, ?, 'LENDER_LOAN_PAYABLE', -100000, ?, 'LENDER')",
        generateUlid(),
        jeId,
        lenderPartyId,
      );
      state.storage.sql.exec(
        "INSERT INTO journal_lines (id, entry_id, account_code, amount_signed_minor, party_id, party_role) VALUES (?, ?, 'CASH:MAIN', 100000, NULL, NULL)",
        generateUlid(),
        jeId,
      );
      state.storage.sql.exec('UPDATE parties SET is_system_reserved = 1 WHERE id = ?', walkinId);
    });

    // P0-1: Non-trading LENDER role MUST force globalHistory = WITHHELD even for Owner, and block identity-wide trading mutations with generic 403!
    const lenderDetail = decodeTradingPartyDetail(
      (await apiJson<unknown>('GET', `/api/v2/parties/${lenderPartyId}?role=CUSTOMER`, owner.accessToken)).json,
      'CUSTOMER',
    );
    expect(lenderDetail.data.globalHistory).toEqual({ state: 'WITHHELD' });
    // P2-A: identity-wide private profile PII also fails closed when a non-trading role exists.
    expect(lenderDetail.data.profile).toEqual({ state: 'WITHHELD' });
    expect(lenderDetail.data.roles).toEqual(['CUSTOMER']);

    const lenderList = decodeTradingPartyList(
      (await apiJson<unknown>('GET', '/api/v2/parties?role=CUSTOMER', owner.accessToken)).json,
      'CUSTOMER',
    );
    const lenderRow = lenderList.data.find((p) => p.id === lenderPartyId);
    expect(lenderRow?.globalHistory).toEqual({ state: 'WITHHELD' });

    const editLender = await apiJson<{ error: { message: string } }>(
      'PATCH',
      `/api/v2/parties/${lenderPartyId}`,
      owner.accessToken,
      { selectedRole: 'CUSTOMER', version: 1, name: 'Tampered', phone: '01722223333' },
    );
    expect(editLender.status).toBe(403);
    expect(editLender.json.error.message).not.toContain('LENDER');

    const statusLender = await apiJson<{ error: { message: string } }>(
      'POST',
      `/api/v2/parties/${lenderPartyId}/status`,
      owner.accessToken,
      { selectedRole: 'CUSTOMER', version: 1, status: 'INACTIVE' },
    );
    expect(statusLender.status).toBe(403);
    expect(statusLender.json.error.message).not.toContain('LENDER');

    // P1-2: Pre-auth 403 on unknown ULID profile edit + non-disclosing 403 message on Customer+Supplier party!
    const custManageOnlyRole = await apiJson<{ data: { id: string } }>('POST', '/api/v1/roles', owner.accessToken, {
      name: 'Customer Manage Only',
      permissions: ['party.customer.manage'], // Intentionally NO party.customer.view and NO supplier perms!
      cashRefundPerReturnMinor: 0,
      cashRefundPerDayMinor: 0,
    });
    const custMgr = await createStaffWithRole(owner.accessToken, custManageOnlyRole.json.data.id, 'MgrNoView', true);

    // Probing random ULID with SUPPLIER selectedRole MUST return 403 (pre-auth), NOT 404!
    const probeProfile = await apiJson('PATCH', `/api/v2/parties/${generateUlid()}/profile`, custMgr.accessToken, {
      selectedRole: 'SUPPLIER',
      version: 1,
      name: 'Probe',
      roles: ['SUPPLIER'],
      phone: null,
      address: null,
      guardianName: null,
      nid: null,
      email: null,
      notes: null,
      customerGroupId: null,
      creditLimitMinor: null,
    });
    expect(probeProfile.status).toBe(403);

    // Attempting identity-wide edit on Customer+Supplier party MUST return generic 403 WITHOUT naming SUPPLIER!
    const deniedMulti = await apiJson<{ error: { message: string } }>(
      'PATCH',
      `/api/v2/parties/${multiId}`,
      custMgr.accessToken,
      { selectedRole: 'CUSTOMER', version: 1, name: 'Try Edit', phone: '01744445555' },
    );
    expect(deniedMulti.status).toBe(403);
    expect(deniedMulti.json.error.message).not.toContain('SUPPLIER');
    expect(deniedMulti.json.error.message).not.toContain('party.supplier');

    // P1-3: Manage-only custom role (without party.customer.view) editing a pure-Customer profile MUST succeed 200 (never post-commit 403)!
    const pureCust = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v2/parties',
      custMgr.accessToken,
      {
        selectedRole: 'CUSTOMER',
        name: 'Pure Customer',
        roles: ['CUSTOMER'],
        phone: '01766667777',
        address: null,
        guardianName: null,
        nid: null,
        email: null,
        notes: null,
        customerGroupId: null,
        creditLimitMinor: null,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(pureCust.status).toBe(201);
    const manageOnlyEdit = await apiJson<unknown>(
      'PATCH',
      `/api/v2/parties/${pureCust.json.data.id}/profile`,
      custMgr.accessToken,
      {
        selectedRole: 'CUSTOMER',
        version: 1,
        name: 'Pure Customer Edited',
        roles: ['CUSTOMER'],
        phone: '01766667777',
        address: 'House 5\nRoad 2',
        guardianName: null,
        nid: null,
        email: null,
        notes: 'Line 1\tTab\nLine 2',
        customerGroupId: null,
        creditLimitMinor: 100_000,
      },
    );
    expect(manageOnlyEdit.status).toBe(200);
    const decManageOnly = decodeTradingPartyDetail(manageOnlyEdit.json, 'CUSTOMER');
    expect(decManageOnly.data.version).toBe(2);
    expect(decManageOnly.data.roles).toEqual(['CUSTOMER']);

    // P1-4: System-reserved party rejects edit, profile edit, deactivate, opening create!
    expect(
      (await apiJson('PATCH', `/api/v2/parties/${walkinId}`, owner.accessToken, {
        selectedRole: 'CUSTOMER',
        version: 1,
        name: 'Renamed Walkin',
        phone: '01700000000',
      })).status,
    ).toBe(409);
    expect(
      (await apiJson('POST', `/api/v2/parties/${walkinId}/status`, owner.accessToken, {
        selectedRole: 'CUSTOMER',
        version: 1,
        status: 'INACTIVE',
      })).status,
    ).toBe(409);
    expect(
      (await apiJson(
        'POST',
        `/api/v2/parties/${walkinId}/opening`,
        owner.accessToken,
        { role: 'CUSTOMER', direction: 'RECEIVABLE', amountMinor: 10_000, businessDate: '2026-01-01' },
        { 'Idempotency-Key': generateUlid() },
      )).status,
    ).toBe(409);

    // P1-4: INACTIVE party rejects opening create & opening correction!
    const opnBeforeDeact = await apiJson(
      'POST',
      `/api/v2/parties/${pureCust.json.data.id}/opening`,
      owner.accessToken,
      { role: 'CUSTOMER', direction: 'RECEIVABLE', amountMinor: 50_000, businessDate: '2026-01-01' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(opnBeforeDeact.status).toBe(201);
    const deactPure = await apiJson('POST', `/api/v2/parties/${pureCust.json.data.id}/status`, owner.accessToken, {
      selectedRole: 'CUSTOMER',
      version: 2,
      status: 'INACTIVE',
    });
    expect(deactPure.status).toBe(200);
    const corrWhileInactive = await apiJson('PATCH', `/api/v2/parties/${pureCust.json.data.id}/opening`, owner.accessToken, {
      role: 'CUSTOMER',
      expectedVersion: 1,
      direction: 'RECEIVABLE',
      amountMinor: 60_000,
      businessDate: '2026-01-02',
      reason: 'Should fail while inactive',
    });
    expect(corrWhileInactive.status).toBe(409);
  });

  it('8. SQL LIKE wildcard escaping, formatted phone search, multiline text, duplicate query rejection & fail-closed cursor pagination (list + ledger)', async () => {
    const owner = await signupOwner('Search & Cursor Co');

    const p1 = (
      await apiJson<{ data: { id: string } }>(
        'POST',
        '/api/v2/parties',
        owner.accessToken,
        {
          selectedRole: 'CUSTOMER',
          name: 'Alpha 100% Cotton',
          roles: ['CUSTOMER'],
          phone: '017-5555-6666',
          address: 'Line 1\nLine 2\tBlock B',
          guardianName: null,
          nid: null,
          email: null,
          notes: 'Multiline\nnote allowed',
          customerGroupId: null,
          creditLimitMinor: 100_000,
        },
        { 'Idempotency-Key': generateUlid() },
      )
    ).json.data.id;

    const p2 = (
      await apiJson<{ data: { id: string } }>(
        'POST',
        '/api/v2/parties',
        owner.accessToken,
        {
          selectedRole: 'CUSTOMER',
          name: 'Beta 1000 Fabrics',
          roles: ['CUSTOMER'],
          phone: '017-5555-7777',
          address: null,
          guardianName: null,
          nid: null,
          email: null,
          notes: null,
          customerGroupId: null,
          creditLimitMinor: 300_000,
        },
        { 'Idempotency-Key': generateUlid() },
      )
    ).json.data.id;

    const p3 = (
      await apiJson<{ data: { id: string } }>(
        'POST',
        '/api/v2/parties',
        owner.accessToken,
        {
          selectedRole: 'CUSTOMER',
          name: 'Gamma Textile',
          roles: ['CUSTOMER'],
          phone: '017-5555-8888',
          address: null,
          guardianName: null,
          nid: null,
          email: null,
          notes: null,
          customerGroupId: null,
          creditLimitMinor: 200_000,
        },
        { 'Idempotency-Key': generateUlid() },
      )
    ).json.data.id;

    // P2-1: NUL byte rejected 400 even in multiline address
    expect(
      (
        await apiJson(
          'POST',
          '/api/v2/parties',
          owner.accessToken,
          {
            selectedRole: 'CUSTOMER',
            name: 'Bad Ctrl',
            roles: ['CUSTOMER'],
            phone: '01711110000',
            address: 'Bad\x00Byte',
            guardianName: null,
            nid: null,
            email: null,
            notes: null,
            customerGroupId: null,
            creditLimitMinor: null,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);

    // P1-5: SQL LIKE escaping -> search=100% matches ONLY "Alpha 100% Cotton" (NOT "Beta 1000 Fabrics")!
    const pctSearch = decodeTradingPartyList(
      (await apiJson<unknown>('GET', `/api/v2/parties?role=CUSTOMER&search=${encodeURIComponent('100%')}`, owner.accessToken)).json,
      'CUSTOMER',
    );
    expect(pctSearch.data.map((p) => p.id)).toEqual([p1]);

    // search=___ matches 0 parties (literal underscores, not 3-char wildcard!)
    const underSearch = decodeTradingPartyList(
      (await apiJson<unknown>('GET', '/api/v2/parties?role=CUSTOMER&search=___', owner.accessToken)).json,
      'CUSTOMER',
    );
    expect(underSearch.data.length).toBe(0);

    // Normalized phone search 01755556666 finds 017-5555-6666!
    const phoneSearch = decodeTradingPartyList(
      (await apiJson<unknown>('GET', '/api/v2/parties?role=CUSTOMER&search=01755556666', owner.accessToken)).json,
      'CUSTOMER',
    );
    expect(phoneSearch.data.map((p) => p.id)).toEqual([p1]);

    // P2-3: Duplicate query parameters rejected 400!
    expect((await apiJson('GET', '/api/v2/parties?role=CUSTOMER&role=SUPPLIER', owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', '/api/v2/parties?role=CUSTOMER&limit=1&limit=2', owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', `/api/v2/parties/${p1}/ledger?role=CUSTOMER&limit=1&limit=2`, owner.accessToken)).status).toBe(400);

    // P1-6: Cursor pagination across sort=creditLimit&direction=DESC + fail-closed 400 INVALID_CURSOR
    const page1 = decodeTradingPartyList(
      (await apiJson<unknown>('GET', '/api/v2/parties?role=CUSTOMER&sort=creditLimit&direction=DESC&limit=2', owner.accessToken)).json,
      'CUSTOMER',
    );
    expect(page1.data.map((p) => p.id)).toEqual([p2, p3]); // 300k, 200k
    expect(page1.page.hasMore).toBe(true);
    expect(page1.page.nextCursor).toBe(p3);

    const page2 = decodeTradingPartyList(
      (
        await apiJson<unknown>(
          'GET',
          `/api/v2/parties?role=CUSTOMER&sort=creditLimit&direction=DESC&limit=2&cursor=${page1.page.nextCursor}`,
          owner.accessToken,
        )
      ).json,
      'CUSTOMER',
    );
    expect(page2.data.map((p) => p.id)).toEqual([p1]); // 100k
    expect(page2.page.hasMore).toBe(false);
    expect(page2.page.nextCursor).toBe(null);

    // Stale/unknown cursor MUST return 400 INVALID_CURSOR (never silently reset to page 1!)
    const badCursor = await apiJson('GET', `/api/v2/parties?role=CUSTOMER&cursor=${generateUlid()}`, owner.accessToken);
    expect(badCursor.status).toBe(400);

    // Ledger cursor pagination (3 lines from opening + correction) + fail-closed invalid cursor
    await apiJson(
      'POST',
      `/api/v2/parties/${p1}/opening`,
      owner.accessToken,
      { role: 'CUSTOMER', direction: 'RECEIVABLE', amountMinor: 80_000, businessDate: '2026-01-01' },
      { 'Idempotency-Key': generateUlid() },
    );
    await apiJson('PATCH', `/api/v2/parties/${p1}/opening`, owner.accessToken, {
      role: 'CUSTOMER',
      expectedVersion: 1,
      direction: 'RECEIVABLE',
      amountMinor: 95_000,
      businessDate: '2026-01-05',
      reason: 'Correction for pagination test',
    });

    const lPage1 = decodeTradingLedger(
      (await apiJson<unknown>('GET', `/api/v2/parties/${p1}/ledger?role=CUSTOMER&limit=2`, owner.accessToken)).json,
      'CUSTOMER',
      p1,
    );
    expect(lPage1.rows.length).toBe(2);
    expect(lPage1.page.hasMore).toBe(true);
    const lPage2 = decodeTradingLedger(
      (
        await apiJson<unknown>(
          'GET',
          `/api/v2/parties/${p1}/ledger?role=CUSTOMER&limit=2&cursor=${lPage1.page.nextCursor}`,
          owner.accessToken,
        )
      ).json,
      'CUSTOMER',
      p1,
    );
    expect(lPage2.rows.length).toBe(1);
    expect(lPage2.rows[0].runningBalanceMinor).toBe(95_000);
    expect(lPage2.page.hasMore).toBe(false);

    // Stale ledger cursor -> 400 INVALID_CURSOR
    expect(
      (await apiJson('GET', `/api/v2/parties/${p1}/ledger?role=CUSTOMER&cursor=${generateUlid()}`, owner.accessToken)).status,
    ).toBe(400);
  });

  it('9. Party settings toggles (customer_groups_enabled, vendors_enabled, party_field_*), ROLE_IN_USE, cross-endpoint Idempotency-Key collision & disabled staff', async () => {
    const owner = await signupOwner('Feature Gate Traders');

    // Create a group & Supplier-only staff to verify Supplier-only party-setup returns groups: []
    const grp = await apiJson<{ data: { id: string } }>('POST', '/api/v1/customer-groups', owner.accessToken, {
      name: 'Retail VIP',
    });
    expect(grp.status).toBe(201);

    const supRole = await apiJson<{ data: { id: string } }>('POST', '/api/v1/roles', owner.accessToken, {
      name: 'Supplier Viewer',
      permissions: ['party.supplier.view'],
      cashRefundPerReturnMinor: 0,
      cashRefundPerDayMinor: 0,
    });
    const supStaff = await createStaffWithRole(owner.accessToken, supRole.json.data.id, 'Sup View', true);
    const supSetup = decodePartySetup(
      (await apiJson<unknown>('GET', '/api/v1/party-setup', supStaff.accessToken)).json,
    );
    expect(supSetup.data.groups).toEqual([]);

    // Disable supStaff -> 401/403 denied on Phase 4A endpoints!
    const disableRes = await apiJson('POST', `/api/v1/users/${supStaff.userId}/disabled`, owner.accessToken, {
      disabled: true,
      confirmPassword: owner.password,
    });
    expect(disableRes.status).toBe(200);
    const disabledAttempt = await apiJson('GET', '/api/v1/party-setup', supStaff.accessToken);
    expect([401, 403]).toContain(disabledAttempt.status);

    // Toggle customer_groups_enabled = off, vendors_enabled = off, party_field_nid = off via real /api/v1/settings/value
    expect(
      (await apiJson('POST', '/api/v1/settings/value', owner.accessToken, { key: 'customer_groups_enabled', value: 'off' })).status,
    ).toBe(200);
    expect(
      (await apiJson('POST', '/api/v1/settings/value', owner.accessToken, { key: 'vendors_enabled', value: 'off' })).status,
    ).toBe(200);
    expect(
      (await apiJson('POST', '/api/v1/settings/value', owner.accessToken, { key: 'party_field_nid', value: 'off' })).status,
    ).toBe(200);

    const setupDisabled = decodePartySetup(
      (await apiJson<unknown>('GET', '/api/v1/party-setup', owner.accessToken)).json,
    );
    expect(setupDisabled.data.features).toEqual({ customerGroups: false, vendors: false });
    expect(setupDisabled.data.groups).toEqual([]);
    expect(setupDisabled.data.fields.nid).toBe(false);

    // Creating group / party with group / party with VENDOR role / batch import with VENDOR or group -> 409 FEATURE_DISABLED!
    expect((await apiJson('POST', '/api/v1/customer-groups', owner.accessToken, { name: 'Blocked' })).status).toBe(409);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v2/parties',
          owner.accessToken,
          {
            selectedRole: 'VENDOR',
            name: 'Blocked Vendor',
            roles: ['VENDOR'],
            phone: null,
            address: null,
            guardianName: null,
            nid: null,
            email: null,
            notes: null,
            customerGroupId: null,
            creditLimitMinor: null,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v2/parties/import',
          owner.accessToken,
          { items: [{ name: 'Blocked Group Imp', roles: ['CUSTOMER'], phone: '01712121212', customerGroupName: 'New' }] },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(409);

    // ROLE_IN_USE + Cross-endpoint Idempotency-Key collision
    const sharedKey = generateUlid();
    const dualParty = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v2/parties',
      owner.accessToken,
      {
        selectedRole: 'CUSTOMER',
        name: 'Dual Party Role Guard',
        roles: ['CUSTOMER', 'SUPPLIER'],
        phone: '01734343434',
        address: null,
        guardianName: null,
        nid: null,
        email: null,
        notes: null,
        customerGroupId: null,
        creditLimitMinor: null,
      },
      { 'Idempotency-Key': sharedKey },
    );
    expect(dualParty.status).toBe(201);
    const dualId = dualParty.json.data.id;

    // Reusing POST /api/v2/parties Idempotency-Key on POST /api/v2/parties/:id/opening -> 409 IDEMPOTENCY_KEY_REUSED!
    const crossKeyCollision = await apiJson(
      'POST',
      `/api/v2/parties/${dualId}/opening`,
      owner.accessToken,
      { role: 'SUPPLIER', direction: 'PAYABLE', amountMinor: 40_000, businessDate: '2026-01-03' },
      { 'Idempotency-Key': sharedKey },
    );
    expect(crossKeyCollision.status).toBe(409);

    // Post Supplier opening with fresh key, then try to remove SUPPLIER role -> 409 ROLE_IN_USE!
    const supOpn = await apiJson(
      'POST',
      `/api/v2/parties/${dualId}/opening`,
      owner.accessToken,
      { role: 'SUPPLIER', direction: 'PAYABLE', amountMinor: 40_000, businessDate: '2026-01-03' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(supOpn.status).toBe(201);

    const removeUsedRole = await apiJson('PATCH', `/api/v2/parties/${dualId}/profile`, owner.accessToken, {
      selectedRole: 'CUSTOMER',
      version: 1,
      name: 'Dual Party Role Guard',
      roles: ['CUSTOMER'],
      phone: '01734343434',
      address: null,
      guardianName: null,
      nid: null,
      email: null,
      notes: null,
      customerGroupId: null,
      creditLimitMinor: null,
    });
    expect(removeUsedRole.status).toBe(409);
  });
});
