import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allowedTradingRolesFromPermissions,
  canManageTradingRole,
  canViewTradingRole,
  correctHistoricalPartyOpening,
  createCustomerGroup,
  createHistoricalPartyOpening,
  decodeCustomerGroupDeleteReceipt,
  decodeCustomerGroupList,
  decodePartyImportBatchReceipt,
  deleteCustomerGroup,
  editTradingPartyProfileV2,
  hasAnyPartiesAccess,
  importTradingPartiesBatch,
  listCustomerGroups,
  minorToTakaInput,
  parsePartiesCsv,
  renameCustomerGroup,
  takaInputToMinor,
} from '../src/integration/party-writes.ts';
import { resolveConnectedModule } from '../src/integration/moduleRegistry.ts';
import { CONNECTED_NAV_PERMISSION_MAP } from '../src/integration/usePermissions.ts';
import { ApiError } from '../src/integration/errors.ts';

const PARTY_ID = '01ARZ3NDEKTSV4RRFFQ69G5F11';
const GROUP_ID = '01ARZ3NDEKTSV4RRFFQ69G5F22';
const OP_ID = '01ARZ3NDEKTSV4RRFFQ69G5F33';
const OPEN_ID = '01ARZ3NDEKTSV4RRFFQ69G5F44';
const TOKEN = 'hdr.pay.sig';

test('takaInputToMinor & minorToTakaInput convert integer poisha (x100) accurately including Bangla digits', () => {
  assert.equal(takaInputToMinor(''), null);
  assert.equal(takaInputToMinor('   '), null);
  assert.equal(takaInputToMinor('0'), 0);
  assert.equal(takaInputToMinor('1500'), 150_000);
  assert.equal(takaInputToMinor('1,250.75'), 125_075);
  assert.equal(takaInputToMinor('19.99'), 1_999);
  assert.equal(takaInputToMinor('০.৫'), 50);
  assert.equal(takaInputToMinor('৫০০.২৫'), 50_025);
  assert.throws(() => takaInputToMinor('-10'));
  assert.throws(() => takaInputToMinor('12.345'));
  assert.throws(() => takaInputToMinor('abc'));
  assert.throws(() => takaInputToMinor('99999999999999'));

  assert.equal(minorToTakaInput(null), '');
  assert.equal(minorToTakaInput(0), '0');
  assert.equal(minorToTakaInput(150_000), '1500');
  assert.equal(minorToTakaInput(125_075), '1250.75');
  assert.equal(minorToTakaInput(50), '0.50');
});

test('RBAC role helpers enforce view/manage permissions and vendorsEnabled toggle', () => {
  const cashier = ['party.customer.view'];
  assert.deepEqual(allowedTradingRolesFromPermissions(cashier, true), ['CUSTOMER']);
  assert.equal(canViewTradingRole(cashier, 'CUSTOMER'), true);
  assert.equal(canManageTradingRole(cashier, 'CUSTOMER'), false);
  assert.equal(canViewTradingRole(cashier, 'SUPPLIER'), false);
  assert.equal(hasAnyPartiesAccess(cashier), true);

  const owner = [
    'party.customer.view', 'party.customer.manage',
    'party.supplier.view', 'party.supplier.manage',
    'party.vendor.view', 'party.vendor.manage',
  ];
  assert.deepEqual(allowedTradingRolesFromPermissions(owner, true), ['CUSTOMER', 'SUPPLIER', 'VENDOR']);
  assert.deepEqual(allowedTradingRolesFromPermissions(owner, false), ['CUSTOMER', 'SUPPLIER']);
  assert.equal(hasAnyPartiesAccess(['catalog.product.view']), false);

  // Manage-only custom role can still access parties nav & role tab
  const manageOnly = ['party.customer.manage'];
  assert.equal(hasAnyPartiesAccess(manageOnly), true);
  assert.deepEqual(allowedTradingRolesFromPermissions(manageOnly, true), ['CUSTOMER']);
  assert.ok(CONNECTED_NAV_PERMISSION_MAP.parties.includes('party.customer.manage'));
});

test('parsePartiesCsv parses multi-role rows, Bangla digits, quoted notes & openings, and rejects invalid rows', () => {
  const csv = [
    'name,roles,phone,customerGroup,creditLimit,address,openingAmount,openingDirection,openingDate,notes',
    '"Rahim Enterprise",CUSTOMER|SUPPLIER,০১৭১১০০০০০১,Wholesale,50000,"12 Motijheel, Dhaka",12500.50,RECEIVABLE,2026-10-01,"Line 1"',
    'Karim Agro,SUPPLIER,, , ,Bogura,8000,PAYABLE,2026-10-05,Supplier only',
  ].join('\n');

  const ok = parsePartiesCsv(csv, 'CUSTOMER', '2026-11-26');
  assert.equal(ok.errors.length, 0);
  assert.equal(ok.items.length, 2);
  assert.equal(ok.items[0].name, 'Rahim Enterprise');
  assert.deepEqual(ok.items[0].roles, ['CUSTOMER', 'SUPPLIER']);
  assert.equal(ok.items[0].phone, '01711000001');
  assert.equal(ok.items[0].customerGroupName, 'Wholesale');
  assert.equal(ok.items[0].creditLimitMinor, 5_000_000);
  assert.equal(ok.items[0].address, '12 Motijheel, Dhaka');
  assert.deepEqual(ok.items[0].opening, {
    role: 'CUSTOMER',
    direction: 'RECEIVABLE',
    amountMinor: 1_250_050,
    businessDate: '2026-10-01',
  });
  assert.equal(ok.items[1].phone, null);
  assert.deepEqual(ok.items[1].opening, {
    role: 'SUPPLIER',
    direction: 'PAYABLE',
    amountMinor: 800_000,
    businessDate: '2026-10-05',
  });

  // Validation error reporting (including invalid non-empty openingRole — never silently coerce to parsedRoles[0])
  const bad = parsePartiesCsv(
    [
      'name,roles,phone,customerGroup,openingAmount,openingDirection,openingDate,openingRole',
      'Missing Phone Cust,CUSTOMER,,,,,,',
      'Bad Role,LENDER,01711000002,,,,,',
      'Supplier With Group,SUPPLIER,,VIP,,,,',
      'Bad Date,SUPPLIER,,,500,PAYABLE,2026-02-30,',
      'Typo Opening Role,CUSTOMER|SUPPLIER,01711000003,,500,PAYABLE,2026-10-01,SUPLIER',
    ].join('\n'),
    'CUSTOMER',
    '2026-11-26',
  );
  assert.equal(bad.items.length, 0);
  assert.equal(bad.errors.length, 5);
  assert.ok(bad.errors[4].includes('invalid openingRole'));
});

test('party-writes.ts HTTP clients send strict same-origin payloads & decode receipts fail-closed', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { location: { origin: 'https://app.hisabiq.test' } };
  const calls: Array<{ method: string; path: string; opId: string | null; body: unknown }> = [];
  let force204 = false;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const headers = new Headers(init?.headers);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method: init?.method ?? 'GET', path: url.pathname, opId: headers.get('Idempotency-Key'), body });

    if (force204) {
      return new Response(null, { status: 204 });
    }

    if (url.pathname === '/api/v1/customer-groups' && init?.method === 'GET') {
      return new Response(JSON.stringify({ data: [{ id: GROUP_ID, name: 'VIP', version: 1 }] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname === '/api/v1/customer-groups' && init?.method === 'POST') {
      return new Response(JSON.stringify({ data: { id: GROUP_ID, name: 'Wholesale', version: 1 } }), {
        status: 201, headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname === `/api/v1/customer-groups/${GROUP_ID}` && init?.method === 'PATCH') {
      return new Response(JSON.stringify({ data: { id: GROUP_ID, name: 'Wholesale Pro', version: 2 } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname === `/api/v1/customer-groups/${GROUP_ID}` && init?.method === 'DELETE') {
      return new Response(JSON.stringify({ data: { deleted: true, id: GROUP_ID } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname === `/api/v2/parties/${PARTY_ID}/profile` && init?.method === 'PATCH') {
      return new Response(JSON.stringify({
        data: {
          id: PARTY_ID,
          name: 'Updated Name',
          roles: ['CUSTOMER', 'SUPPLIER'],
          readRole: 'CUSTOMER',
          phone: '01711000001',
          customerGroupId: GROUP_ID,
          customerGroupName: 'Wholesale Pro',
          creditLimitMinor: 100_000,
          status: 'ACTIVE',
          isSystemReserved: false,
          version: 2,
          balance: { netMinor: 0, direction: 'SETTLED', outstandingMinor: 0, advanceMinor: 0 },
          profile: { state: 'VISIBLE', data: { address: 'Dhaka', guardianName: null, nid: null, email: null, notes: null } },
          globalHistory: { state: 'VISIBLE', hasLedgerEntries: false },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.pathname === `/api/v2/parties/${PARTY_ID}/opening` && init?.method === 'POST') {
      return new Response(JSON.stringify({
        data: { id: OPEN_ID, number: 'OPN-000001', role: 'CUSTOMER', direction: 'RECEIVABLE', amountMinor: 50_000, businessDate: '2026-10-01', version: 1 },
      }), { status: 201, headers: { 'content-type': 'application/json' } });
    }
    if (url.pathname === `/api/v2/parties/${PARTY_ID}/opening` && init?.method === 'PATCH') {
      return new Response(JSON.stringify({
        data: { id: OPEN_ID, number: 'OPN-000001', role: 'CUSTOMER', direction: 'RECEIVABLE', amountMinor: 75_000, businessDate: '2026-10-02', version: 2 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.pathname === '/api/v2/parties/import' && init?.method === 'POST') {
      return new Response(JSON.stringify({
        data: { importedCount: 1, createdGroups: 1, openingsPosted: 1, partyIds: [PARTY_ID] },
      }), { status: 201, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected ${init?.method} ${url.pathname}`);
  }) as typeof fetch;

  try {
    const groups = await listCustomerGroups(TOKEN);
    assert.equal(groups.length, 1);
    const createdGrp = await createCustomerGroup(TOKEN, 'Wholesale');
    assert.equal(createdGrp.name, 'Wholesale');
    const renamedGrp = await renameCustomerGroup(TOKEN, GROUP_ID, 'Wholesale Pro', 1);
    assert.equal(renamedGrp.version, 2);
    const delGrp = await deleteCustomerGroup(TOKEN, GROUP_ID);
    assert.equal(delGrp.deleted, true);

    const prof = await editTradingPartyProfileV2(TOKEN, PARTY_ID, {
      selectedRole: 'CUSTOMER',
      version: 1,
      name: 'Updated Name',
      roles: ['CUSTOMER', 'SUPPLIER'],
      phone: '01711000001',
      address: 'Dhaka',
      guardianName: null,
      nid: null,
      email: null,
      notes: null,
      customerGroupId: GROUP_ID,
      creditLimitMinor: 100_000,
    });
    assert.equal(prof.version, 2);

    const opened = await createHistoricalPartyOpening(TOKEN, PARTY_ID, OP_ID, {
      role: 'CUSTOMER',
      direction: 'RECEIVABLE',
      amountMinor: 50_000,
      businessDate: '2026-10-01',
    });
    assert.equal(opened.number, 'OPN-000001');
    assert.equal(calls.find((c) => c.path.endsWith('/opening') && c.method === 'POST')?.opId, OP_ID);

    const corrected = await correctHistoricalPartyOpening(TOKEN, PARTY_ID, {
      role: 'CUSTOMER',
      expectedVersion: 1,
      direction: 'RECEIVABLE',
      amountMinor: 75_000,
      businessDate: '2026-10-02',
      reason: 'Audit reconciliation',
    });
    assert.equal(corrected.version, 2);

    const imported = await importTradingPartiesBatch(TOKEN, OP_ID, [
      { name: 'Imported Co', roles: ['CUSTOMER'], phone: '01711000009' },
    ]);
    assert.equal(imported.importedCount, 1);
    assert.equal(calls.find((c) => c.path === '/api/v2/parties/import')?.opId, OP_ID);

    // HTTP 204 MUST fail closed with protocol ApiError on ALL Party V2 mutation paths
    force204 = true;
    await assert.rejects(
      () => editTradingPartyProfileV2(TOKEN, PARTY_ID, {
        selectedRole: 'CUSTOMER',
        version: 1,
        name: 'Updated Name',
        roles: ['CUSTOMER'],
        phone: '01711000001',
        address: null,
        guardianName: null,
        nid: null,
        email: null,
        notes: null,
        customerGroupId: null,
        creditLimitMinor: null,
      }),
      (e: unknown) => e instanceof ApiError && e.kind === 'protocol',
    );
    await assert.rejects(
      () => createHistoricalPartyOpening(TOKEN, PARTY_ID, OP_ID, {
        role: 'CUSTOMER',
        direction: 'RECEIVABLE',
        amountMinor: 50_000,
        businessDate: '2026-10-01',
      }),
      (e: unknown) => e instanceof ApiError && e.kind === 'protocol',
    );
    await assert.rejects(
      () => correctHistoricalPartyOpening(TOKEN, PARTY_ID, {
        role: 'CUSTOMER',
        expectedVersion: 1,
        direction: 'RECEIVABLE',
        amountMinor: 75_000,
        businessDate: '2026-10-02',
        reason: 'Audit',
      }),
      (e: unknown) => e instanceof ApiError && e.kind === 'protocol',
    );
    await assert.rejects(
      () => importTradingPartiesBatch(TOKEN, OP_ID, [
        { name: 'Imported Co', roles: ['CUSTOMER'], phone: '01711000009' },
      ]),
      (e: unknown) => e instanceof ApiError && e.kind === 'protocol',
    );
    force204 = false;

    // Client-side http.ts allowlist & boundary rejections (never hit network)
    const callsBeforeBad = calls.length;
    await assert.rejects(
      () => editTradingPartyProfileV2(TOKEN, PARTY_ID, {
        selectedRole: 'SUPPLIER',
        version: 1,
        name: 'Bad Supplier With Group',
        roles: ['SUPPLIER'],
        phone: null,
        address: null,
        guardianName: null,
        nid: null,
        email: null,
        notes: null,
        customerGroupId: GROUP_ID,
        creditLimitMinor: null,
      }),
      (e: unknown) => e instanceof ApiError && e.kind === 'protocol',
    );
    await assert.rejects(
      () => correctHistoricalPartyOpening(TOKEN, PARTY_ID, {
        role: 'CUSTOMER',
        expectedVersion: Number.MAX_SAFE_INTEGER,
        direction: 'RECEIVABLE',
        amountMinor: 50_000,
        businessDate: '2026-10-01',
        reason: 'Overflow version',
      }),
      (e: unknown) => e instanceof ApiError && e.kind === 'protocol',
    );
    assert.equal(calls.length, callsBeforeBad, 'Invalid V2 payloads must fail closed before fetch');

    // Money cap boundary aligned with backend MAX_PARTY_MONEY_MINOR (900_000_000_000)
    assert.equal(takaInputToMinor('9000000000'), 900_000_000_000);
    assert.throws(() => takaInputToMinor('9000000000.01'));

    // Malformed decoders fail closed with ApiError('protocol')
    assert.throws(() => decodeCustomerGroupList({ data: [{ id: 'bad', name: 'x', version: 1 }] }), ApiError);
    assert.throws(() => decodeCustomerGroupDeleteReceipt({ data: { deleted: false } }), ApiError);
    assert.throws(() => decodePartyImportBatchReceipt({ data: { importedCount: 2, createdGroups: 0, openingsPosted: 0, partyIds: [PARTY_ID] } }), ApiError);
  } finally {
    globalThis.fetch = originalFetch;
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

test('moduleRegistry marks /app/parties as live in Phase 4B', () => {
  const mod = resolveConnectedModule('/app/parties');
  assert.equal(mod.id, 'parties');
  assert.equal(mod.status, 'live');
});
