import { env, exports } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { generateUlid, isUlid } from '../src/domain/ulid.ts';
import type { WorkerEnv } from '../src/env.ts';
import { TENANT_MIGRATIONS } from '../src/tenant/migrations.ts';
import type { TenantDO } from '../src/tenant/TenantDO.ts';
import {
  closeCashDay,
  decodeMoneyAccountList,
  decodeMoneyAccountStatement,
  decodeTradingLedger,
  fetchCashAccounts,
  fetchCashDay,
  fetchCashHistory,
  recordSingleAccountCounterSettlement,
  recordVerifiedMoneyTransfer,
  reopenCashDay,
  resolveConnectedCashSessionEligibility,
  startCashDay,
} from './liveFrontendDecoders.mjs';

const workerEnv = env as unknown as WorkerEnv;
const workerExports = exports as unknown as {
  default: { fetch(input: string | Request, init?: RequestInit): Promise<Response> };
};

let phoneSeq = 60000000;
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

async function withLiveWorkerFetch<T>(fn: () => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  const g = globalThis as unknown as { location?: { origin: string } };
  const originalLocation = g.location;
  g.location = { origin: 'https://hisabiq.local' };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = rawUrl.startsWith('/') ? `https://hisabiq.local${rawUrl}` : rawUrl;
    return workerExports.default.fetch(url, {
      method: init?.method,
      headers: init?.headers,
      body: init?.body,
      signal: init?.signal,
    });
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
    if (originalLocation === undefined) delete g.location;
    else g.location = originalLocation;
  }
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
    fullName: 'Owner Karim',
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

async function createParty(
  ownerToken: string,
  role: 'CUSTOMER' | 'SUPPLIER',
  name: string,
  opening?: { direction: 'RECEIVABLE' | 'PAYABLE'; amountMinor: number; businessDate: string },
): Promise<{ id: string }> {
  const res = await apiJson<{ data: { id: string } }>(
    'POST',
    '/api/v2/parties',
    ownerToken,
    {
      selectedRole: role,
      name,
      roles: [role],
      phone: nextPhone(),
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
  expect(res.status).toBe(201);
  const partyId = res.json.data.id;

  if (opening) {
    const opnRes = await apiJson(
      'POST',
      `/api/v2/parties/${partyId}/opening`,
      ownerToken,
      {
        role,
        direction: opening.direction,
        amountMinor: opening.amountMinor,
        businessDate: opening.businessDate,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(opnRes.status).toBe(201);
  }
  return { id: partyId };
}

async function createMoneyAccount(
  ownerToken: string,
  body: Record<string, unknown>,
  opId = generateUlid(),
): Promise<{ status: number; json: { data: Record<string, unknown> & { id: string; balanceMinor: number; isDrawer: boolean; version: number }; error?: { code: string } } }> {
  return apiJson('POST', '/api/v1/money/accounts', ownerToken, body, { 'Idempotency-Key': opId });
}

async function createCustomRoleAndStaff(
  ownerToken: string,
  roleName: string,
  permissions: string[],
  displayName: string,
): Promise<{ roleId: string; userId: string; accessToken: string }> {
  const roleRes = await apiJson<{ data: { id: string } }>('POST', '/api/v1/roles', ownerToken, {
    name: roleName,
    permissions,
  });
  expect(roleRes.status).toBe(201);
  const roleId = roleRes.json.data.id;

  const staffPhone = nextPhone();
  const staffPass = 'StaffPass#2026';
  const userRes = await apiJson<{ data: { id: string } }>('POST', '/api/v1/users', ownerToken, {
    displayName,
    phone: staffPhone,
    password: staffPass,
    roleId,
  });
  expect(userRes.status).toBe(201);

  const loginRes = await apiJson<{ data: { accessToken: string } }>('POST', '/api/v1/auth/login', undefined, {
    identifier: staffPhone,
    password: staffPass,
  });
  expect(loginRes.status).toBe(200);
  return { roleId, userId: userRes.json.data.id, accessToken: loginRes.json.data.accessToken };
}

async function setSetting(ownerToken: string, key: string, value: string): Promise<{ status: number; json: unknown }> {
  const res = await apiJson<unknown>('POST', '/api/v1/settings/value', ownerToken, { key, value });
  return { status: res.status, json: res.json };
}

async function assertTrialBalanceZero(tenantId: string): Promise<{ lineCount: number; signedSum: number }> {
  const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(tenantId));
  const result = await runInDurableObject(stub, (instance: TenantDO) => {
    const sql = (instance as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
    const row = sql
      .exec<{ line_count: number; signed_sum: number }>(
        'SELECT COUNT(*) AS line_count, COALESCE(SUM(amount_signed_minor), 0) AS signed_sum FROM journal_lines',
      )
      .one();
    return { lineCount: row.line_count, signedSum: row.signed_sum };
  });
  expect(result.signedSum).toBe(0);
  return result;
}

function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

describe('Phase 4C (MOD-005 & MOD-006): Money Accounts, Statements, Cash Sessions & Counter Payments', () => {
  it('1. Money Accounts CRUD, non-cash opening balances, asOf/includeInactive, drawer switch, CAS & guards', async () => {
    const owner = await signupOwner('Dhaka Accounts Mart');

    // Initial list returns seeded CASH:MAIN drawer and passes live decodeMoneyAccountList
    const initList = await apiJson<unknown>('GET', '/api/v1/money/accounts', owner.accessToken);
    expect(initList.status).toBe(200);
    const decodedInit = decodeMoneyAccountList(initList.json);
    expect(decodedInit.accounts.length).toBe(1);
    const mainCash = decodedInit.accounts[0];
    expect(mainCash.type).toBe('CASH');
    expect(mainCash.isDrawer).toBe(true);
    expect(mainCash.status).toBe('ACTIVE');
    expect(mainCash.balanceMinor).toBe(0);
    expect(mainCash.version).toBe(1);
    expect(decodedInit.totalCashMinor).toBe(0);
    expect(decodedInit.totalBankMinor).toBe(0);
    expect(decodedInit.totalMfsMinor).toBe(0);
    expect(decodedInit.totalLoanMinor).toBe(0);

    // Enable cash sessions ON to prove non-cash opening balances do NOT require an open cash session
    const enableRes = await setSetting(owner.accessToken, 'cash_session_enabled', 'on');
    expect(enableRes.status).toBe(200);

    // Create BANK with opening balance on 2026-10-01 + idempotency replay & mismatch
    const bankOp = generateUlid();
    const bankPayload = {
      name: 'DBBL Current',
      type: 'BANK',
      holderName: 'Dhaka Accounts Mart',
      reference: '110-120-3344',
      openingAmountMinor: 500_000,
      openingDate: '2026-10-01',
    };
    const bankCreate = await apiJson<{ data: { id: string; balanceMinor: number; version: number } }>(
      'POST',
      '/api/v1/money/accounts',
      owner.accessToken,
      bankPayload,
      { 'Idempotency-Key': bankOp },
    );
    expect(bankCreate.status).toBe(201);
    expect(bankCreate.json.data.balanceMinor).toBe(500_000);
    expect(bankCreate.json.data.version).toBe(1);

    // Idempotent replay returns exact same ID and does not double-post opening balance
    const bankReplay = await apiJson<{ data: { id: string; balanceMinor: number } }>(
      'POST',
      '/api/v1/money/accounts',
      owner.accessToken,
      bankPayload,
      { 'Idempotency-Key': bankOp },
    );
    expect(bankReplay.status).toBe(201);
    expect(bankReplay.json.data.id).toBe(bankCreate.json.data.id);

    // Same idempotency key with different payload -> 409 IDEMPOTENCY_KEY_REUSED
    const bankMismatch = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/money/accounts',
      owner.accessToken,
      { ...bankPayload, name: 'Different Bank' },
      { 'Idempotency-Key': bankOp },
    );
    expect(bankMismatch.status).toBe(409);
    expect(bankMismatch.json.error.code).toBe('IDEMPOTENCY_KEY_REUSED');

    // Missing Idempotency-Key -> 400 VALIDATION_ERROR
    expect((await apiJson('POST', '/api/v1/money/accounts', owner.accessToken, bankPayload)).status).toBe(400);

    // Duplicate active account name (case-insensitive) -> 409 DUPLICATE_NAME
    const dupName = await createMoneyAccount(owner.accessToken, { name: '  dbbl   current ', type: 'BANK' });
    expect(dupName.status).toBe(409);
    expect(dupName.json.error?.code).toBe('DUPLICATE_NAME');

    // Create MFS (Bangla name) on 2026-10-05 & LOAN on 2026-10-10 & second CASH (non-drawer)
    const mfsCreate = await createMoneyAccount(owner.accessToken, {
      name: 'বিকাশ মার্চেন্ট',
      type: 'MFS',
      reference: '01711000001',
      openingAmountMinor: 200_000,
      openingDate: '2026-10-05',
    });
    expect(mfsCreate.status).toBe(201);

    const loanCreate = await createMoneyAccount(owner.accessToken, {
      name: 'City Bank CC Loan',
      type: 'LOAN',
      holderName: 'City Bank',
      reference: 'CC-9988',
      openingAmountMinor: 1_000_000,
      openingDate: '2026-10-10',
    });
    expect(loanCreate.status).toBe(201);

    const pettyCreate = await createMoneyAccount(owner.accessToken, {
      name: 'Petty Cash Box',
      type: 'CASH',
      isDrawer: false,
      openingAmountMinor: 50_000,
      openingDate: '2026-10-02',
    });
    expect(pettyCreate.status).toBe(201);
    expect(pettyCreate.json.data.isDrawer).toBe(false);

    // Check asOf=2026-10-03 -> includes DBBL (500k) and Petty Cash (50k), excludes bKash (10-05) & Loan (10-10)
    const asOfList = await apiJson<unknown>('GET', '/api/v1/money/accounts?asOf=2026-10-03', owner.accessToken);
    expect(asOfList.status).toBe(200);
    const decodedAsOf = decodeMoneyAccountList(asOfList.json);
    expect(decodedAsOf.totalCashMinor).toBe(50_000);
    expect(decodedAsOf.totalBankMinor).toBe(500_000);
    expect(decodedAsOf.totalMfsMinor).toBe(0);
    expect(decodedAsOf.totalLoanMinor).toBe(0);

    // Full current list: LOAN isolated in totalLoanMinor (never inflates totalBankMinor!)
    const fullList = await apiJson<unknown>('GET', '/api/v1/money/accounts', owner.accessToken);
    expect(fullList.status).toBe(200);
    const decodedFull = decodeMoneyAccountList(fullList.json);
    expect(decodedFull.totalCashMinor).toBe(50_000);
    expect(decodedFull.totalBankMinor).toBe(500_000);
    expect(decodedFull.totalMfsMinor).toBe(200_000);
    expect(decodedFull.totalLoanMinor).toBe(-1_000_000);

    // PATCH: reassign drawer to Petty Cash Box -> Main Cash loses drawer automatically
    const switchDrawer = await apiJson<{ data: { id: string; isDrawer: boolean; version: number } }>(
      'PATCH',
      `/api/v1/money/accounts/${pettyCreate.json.data.id}`,
      owner.accessToken,
      { expectedVersion: 1, isDrawer: true, name: 'Counter Cash Box', holderName: 'Front Desk' },
    );
    expect(switchDrawer.status).toBe(200);
    expect(switchDrawer.json.data.isDrawer).toBe(true);
    expect(switchDrawer.json.data.version).toBe(2);

    // Stale expectedVersion -> 409 VERSION_CONFLICT
    const stalePatch = await apiJson<{ error: { code: string } }>(
      'PATCH',
      `/api/v1/money/accounts/${pettyCreate.json.data.id}`,
      owner.accessToken,
      { expectedVersion: 1, name: 'Stale Rename' },
    );
    expect(stalePatch.status).toBe(409);
    expect(stalePatch.json.error.code).toBe('VERSION_CONFLICT');

    // Cannot unset isDrawer on the sole active drawer directly -> 409 SOLE_CASH_DRAWER
    const unsetSoleDrawer = await apiJson<{ error: { code: string } }>(
      'PATCH',
      `/api/v1/money/accounts/${pettyCreate.json.data.id}`,
      owner.accessToken,
      { expectedVersion: 2, isDrawer: false },
    );
    expect(unsetSoleDrawer.status).toBe(409);
    expect(unsetSoleDrawer.json.error.code).toBe('SOLE_CASH_DRAWER');

    // Cannot set isDrawer=true on a BANK account -> 400
    const bankDrawer = await apiJson<{ error: { code: string } }>(
      'PATCH',
      `/api/v1/money/accounts/${bankCreate.json.data.id}`,
      owner.accessToken,
      { expectedVersion: 1, isDrawer: true },
    );
    expect(bankDrawer.status).toBe(400);

    // Deactivate original mainCash (no longer drawer) -> succeeds & hidden unless includeInactive=true
    const afterSwitchList = decodeMoneyAccountList(
      (await apiJson<unknown>('GET', '/api/v1/money/accounts', owner.accessToken)).json,
    );
    const refreshedMainCash = afterSwitchList.accounts.find((a) => a.id === mainCash.id)!;
    expect(refreshedMainCash.isDrawer).toBe(false);

    const deactivateMain = await apiJson<{ data: { status: string; version: number } }>(
      'PATCH',
      `/api/v1/money/accounts/${mainCash.id}`,
      owner.accessToken,
      { expectedVersion: refreshedMainCash.version, status: 'INACTIVE' },
    );
    expect(deactivateMain.status).toBe(200);
    expect(deactivateMain.json.data.status).toBe('INACTIVE');

    const activeOnly = decodeMoneyAccountList(
      (await apiJson<unknown>('GET', '/api/v1/money/accounts', owner.accessToken)).json,
    );
    expect(activeOnly.accounts.some((a) => a.id === mainCash.id)).toBe(false);

    const withInactive = decodeMoneyAccountList(
      (await apiJson<unknown>('GET', '/api/v1/money/accounts?includeInactive=true', owner.accessToken)).json,
    );
    expect(withInactive.accounts.some((a) => a.id === mainCash.id && a.status === 'INACTIVE')).toBe(true);

    // Cannot deactivate the LAST remaining active CASH account -> 409 LAST_CASH_ACCOUNT
    const deactivateLastCash = await apiJson<{ error: { code: string } }>(
      'PATCH',
      `/api/v1/money/accounts/${pettyCreate.json.data.id}`,
      owner.accessToken,
      { expectedVersion: 2, status: 'INACTIVE' },
    );
    expect(deactivateLastCash.status).toBe(409);
    expect(deactivateLastCash.json.error.code).toBe('LAST_CASH_ACCOUNT');

    // Reactivate original mainCash and create a new cash account with isDrawer:true -> switches drawer cleanly
    const reactivateMain = await apiJson<{ data: { status: string; version: number } }>(
      'PATCH',
      `/api/v1/money/accounts/${mainCash.id}`,
      owner.accessToken,
      { expectedVersion: deactivateMain.json.data.version, status: 'ACTIVE' },
    );
    expect(reactivateMain.status).toBe(200);

    const newDrawer = await createMoneyAccount(owner.accessToken, {
      name: 'Register 2 Cash',
      type: 'CASH',
      isDrawer: true,
    });
    expect(newDrawer.status).toBe(201);
    expect(newDrawer.json.data.isDrawer).toBe(true);

    // Opening a cash session blocks switching drawer or deactivating drawer
    const dayStatus = await apiJson<{ businessDate: string }>('GET', '/api/v1/money/day', owner.accessToken);
    const startRes = await apiJson<{ data: { id: string } }>('POST', '/api/v1/money/day/start', owner.accessToken, {
      businessDate: dayStatus.json.businessDate,
      openingAmountMinor: 0,
      operationId: generateUlid(),
    });
    expect(startRes.status).toBe(201);

    const switchWhileOpen = await apiJson<{ error: { code: string } }>(
      'PATCH',
      `/api/v1/money/accounts/${mainCash.id}`,
      owner.accessToken,
      { expectedVersion: reactivateMain.json.data.version, isDrawer: true },
    );
    expect(switchWhileOpen.status).toBe(409);
    expect(switchWhileOpen.json.error.code).toBe('CASH_SESSION_OPEN');

    const createDrawerWhileOpen = await createMoneyAccount(owner.accessToken, {
      name: 'Register 3 Cash',
      type: 'CASH',
      isDrawer: true,
    });
    expect(createDrawerWhileOpen.status).toBe(409);
    expect(createDrawerWhileOpen.json.error?.code).toBe('CASH_SESSION_OPEN');

    const deactivateDrawerWhileOpen = await apiJson<{ error: { code: string } }>(
      'PATCH',
      `/api/v1/money/accounts/${newDrawer.json.data.id}`,
      owner.accessToken,
      { expectedVersion: 1, status: 'INACTIVE' },
    );
    expect(deactivateDrawerWhileOpen.status).toBe(409);
    expect(deactivateDrawerWhileOpen.json.error.code).toBe('CASH_SESSION_OPEN');

    // Patch unknown account -> 404; invalid ULID -> 400
    expect(
      (
        await apiJson('PATCH', `/api/v1/money/accounts/${generateUlid()}`, owner.accessToken, {
          expectedVersion: 1,
          name: 'Ghost',
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await apiJson('PATCH', '/api/v1/money/accounts/not-a-ulid', owner.accessToken, {
          expectedVersion: 1,
          name: 'Bad',
        })
      ).status,
    ).toBe(400);

    await assertTrialBalanceZero(owner.tenantId);
  });

  it('2. Account Statement running balances, date window carry-forward, kind/search LIKE-escape & ULID cursor pagination', async () => {
    const owner = await signupOwner('Statement Mart');

    const bank = (
      await createMoneyAccount(owner.accessToken, {
        name: 'BRAC Bank',
        type: 'BANK',
        openingAmountMinor: 100_000,
        openingDate: '2026-10-01',
      })
    ).json.data;
    const mfs = (
      await createMoneyAccount(owner.accessToken, {
        name: 'Nagad Merchant',
        type: 'MFS',
        openingAmountMinor: 50_000,
        openingDate: '2026-10-01',
      })
    ).json.data;

    const cust = await createParty(owner.accessToken, 'CUSTOMER', 'Hasan Traders');
    const supp = await createParty(owner.accessToken, 'SUPPLIER', 'Bengal Mills');

    // 2026-10-05: Transfer 25,000 BANK -> MFS (bank becomes 75,000)
    expect(
      (
        await apiJson('POST', '/api/v1/money/movements', owner.accessToken, {
          kind: 'TRANSFER',
          fromAccountCode: `BANK:${bank.id}`,
          toAccountCode: `BANK:${mfs.id}`,
          amountMinor: 25_000,
          businessDate: '2026-10-05',
          reference: 'TRF-OCT05',
          note: 'Top up Nagad',
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(201);

    // 2026-10-10: Customer receipt 40,000 into BANK with LIKE metacharacters in note (bank becomes 115,000)
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/customer-payments',
          owner.accessToken,
          {
            customerPartyId: cust.id,
            accountCode: `BANK:${bank.id}`,
            amountMinor: 40_000,
            businessDate: '2026-10-10',
            note: 'INV-100%_raw\\ref special wildcard test',
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(201);

    // 2026-10-12: Supplier payment 30,000 out of BANK (bank becomes 85,000)
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/suppliers/payments',
          owner.accessToken,
          {
            supplierPartyId: supp.id,
            accountCode: `BANK:${bank.id}`,
            amountMinor: 30_000,
            businessDate: '2026-10-12',
            note: 'SUP-OCT12 settlement',
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(201);

    // 2026-10-15: Transfer 10,000 MFS -> BANK (bank becomes 95,000)
    expect(
      (
        await apiJson('POST', '/api/v1/money/movements', owner.accessToken, {
          kind: 'TRANSFER',
          fromAccountCode: `BANK:${mfs.id}`,
          toAccountCode: `BANK:${bank.id}`,
          amountMinor: 10_000,
          businessDate: '2026-10-15',
          reference: 'TRF-OCT15',
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(201);

    // Full statement passes live decodeMoneyAccountStatement and matches exact running balances
    const fullStmtRes = await apiJson<unknown>(
      'GET',
      `/api/v1/money/accounts/${bank.id}/statement`,
      owner.accessToken,
    );
    expect(fullStmtRes.status).toBe(200);
    const fullStmt = decodeMoneyAccountStatement(fullStmtRes.json);
    expect(fullStmt.openingBalanceMinor).toBe(0);
    expect(fullStmt.closingBalanceMinor).toBe(95_000);
    expect(fullStmt.rows.length).toBe(5);
    expect(fullStmt.rows.map((r) => r.runningBalanceMinor)).toEqual([100_000, 75_000, 115_000, 85_000, 95_000]);
    expect(fullStmt.page.hasMore).toBe(false);
    expect(fullStmt.page.nextCursor).toBeNull();

    // Windowed statement (2026-10-06..2026-10-14): opening carries forward 75,000; closingBalanceMinor is current account balance (95,000)
    const winRes = await apiJson<unknown>(
      'GET',
      `/api/v1/money/accounts/${bank.id}/statement?fromDate=2026-10-06&toDate=2026-10-14`,
      owner.accessToken,
    );
    expect(winRes.status).toBe(200);
    const winStmt = decodeMoneyAccountStatement(winRes.json);
    expect(winStmt.openingBalanceMinor).toBe(75_000);
    expect(winStmt.closingBalanceMinor).toBe(95_000);
    expect(winStmt.rows.length).toBe(2);
    expect(winStmt.rows.map((r) => r.runningBalanceMinor)).toEqual([115_000, 85_000]);

    // Kind filters
    const mvOnly = decodeMoneyAccountStatement(
      (await apiJson<unknown>('GET', `/api/v1/money/accounts/${bank.id}/statement?kind=MOVEMENT`, owner.accessToken))
        .json,
    );
    expect(mvOnly.rows.length).toBe(2);
    const saleOnly = decodeMoneyAccountStatement(
      (await apiJson<unknown>('GET', `/api/v1/money/accounts/${bank.id}/statement?kind=SALE`, owner.accessToken)).json,
    );
    expect(saleOnly.rows.length).toBe(1);
    expect(saleOnly.rows[0].runningBalanceMinor).toBe(115_000);
    const purchOnly = decodeMoneyAccountStatement(
      (
        await apiJson<unknown>(
          'GET',
          `/api/v1/money/accounts/${bank.id}/statement?fromDate=2026-10-06&kind=PURCHASE`,
          owner.accessToken,
        )
      ).json,
    );
    expect(purchOnly.rows.length).toBe(1);
    expect(purchOnly.rows[0].runningBalanceMinor).toBe(85_000);
    const otherOnly = decodeMoneyAccountStatement(
      (await apiJson<unknown>('GET', `/api/v1/money/accounts/${bank.id}/statement?kind=OTHER`, owner.accessToken))
        .json,
    );
    expect(otherOnly.rows.length).toBe(1);
    const expOnly = decodeMoneyAccountStatement(
      (await apiJson<unknown>('GET', `/api/v1/money/accounts/${bank.id}/statement?kind=EXPENSE`, owner.accessToken))
        .json,
    );
    expect(expOnly.rows.length).toBe(0);

    // Search with SQL LIKE metacharacters (% _ \) must match ONLY the literal description, not wildcard-match everything!
    const likeSearch = decodeMoneyAccountStatement(
      (
        await apiJson<unknown>(
          'GET',
          `/api/v1/money/accounts/${bank.id}/statement?search=${encodeURIComponent('100%_raw\\ref')}`,
          owner.accessToken,
        )
      ).json,
    );
    expect(likeSearch.rows.length).toBe(1);
    expect(likeSearch.rows[0].description).toContain('INV-100%_raw\\ref');

    // Search with pure '%' must match ONLY the row literally containing '%'
    const pctSearch = decodeMoneyAccountStatement(
      (
        await apiJson<unknown>(
          'GET',
          `/api/v1/money/accounts/${bank.id}/statement?search=${encodeURIComponent('%')}`,
          owner.accessToken,
        )
      ).json,
    );
    expect(pctSearch.rows.length).toBe(1);

    // Cursor pagination with limit=2 walks all 5 rows without overlap or gap
    const collectedIds: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 4; i += 1) {
      const q = cursor ? `?limit=2&cursor=${encodeURIComponent(cursor)}` : '?limit=2';
      const pageRes = await apiJson<unknown>(
        'GET',
        `/api/v1/money/accounts/${bank.id}/statement${q}`,
        owner.accessToken,
      );
      expect(pageRes.status).toBe(200);
      const page = decodeMoneyAccountStatement(pageRes.json);
      for (const row of page.rows) {
        collectedIds.push(row.journalLineId);
      }
      if (!page.page.hasMore) {
        expect(page.page.nextCursor).toBeNull();
        break;
      }
      expect(isUlid(page.page.nextCursor!)).toBe(true);
      cursor = page.page.nextCursor;
    }
    expect(collectedIds.length).toBe(5);
    expect(new Set(collectedIds).size).toBe(5);

    // Error branches: 404 unknown account, 400 invalid ULID, reversed date range, bad kind, unknown param
    expect((await apiJson('GET', `/api/v1/money/accounts/${generateUlid()}/statement`, owner.accessToken)).status).toBe(
      404,
    );
    expect((await apiJson('GET', '/api/v1/money/accounts/bad-id/statement', owner.accessToken)).status).toBe(400);
    expect(
      (
        await apiJson(
          'GET',
          `/api/v1/money/accounts/${bank.id}/statement?fromDate=2026-10-20&toDate=2026-10-10`,
          owner.accessToken,
        )
      ).status,
    ).toBe(400);
    expect(
      (await apiJson('GET', `/api/v1/money/accounts/${bank.id}/statement?kind=INVALID`, owner.accessToken)).status,
    ).toBe(400);
    expect(
      (await apiJson('GET', `/api/v1/money/accounts/${bank.id}/statement?foo=bar`, owner.accessToken)).status,
    ).toBe(400);

    await assertTrialBalanceZero(owner.tenantId);
  });

  it('3. MOD-005 Cash Sessions OFF vs ON, opening adjustments, prior-day block, SHORT/OVER/MATCHED close, reopen reversal, V16 guard & history', async () => {
    const owner = await signupOwner('Cash Drawer Pharmacy');

    const initAccs = decodeMoneyAccountList(
      (await apiJson<unknown>('GET', '/api/v1/money/accounts', owner.accessToken)).json,
    );
    const drawer = initAccs.accounts[0];

    const bank = (
      await createMoneyAccount(owner.accessToken, {
        name: 'Islami Bank',
        type: 'BANK',
        openingAmountMinor: 500_000,
        openingDate: '2026-10-01',
      })
    ).json.data;
    const pettyCash = (
      await createMoneyAccount(owner.accessToken, {
        name: 'Petty Cash',
        type: 'CASH',
        isDrawer: false,
        openingAmountMinor: 100_000,
        openingDate: '2026-10-01',
      })
    ).json.data;
    const cust = await createParty(owner.accessToken, 'CUSTOMER', 'Walk Customer 2');
    const supp = await createParty(owner.accessToken, 'SUPPLIER', 'Pharma Distributor');

    // --- PHASE A: cash_session_enabled = OFF (default) ---
    const dayOff = await apiJson<{
      enabled: boolean;
      businessDate: string;
      drawerAccountId: string | null;
      todaySession: unknown;
      blockedByDate: unknown;
      blockedSession: unknown;
    }>('GET', '/api/v1/money/day', owner.accessToken);
    expect(dayOff.status).toBe(200);
    expect(dayOff.json.enabled).toBe(false);
    expect(dayOff.json.todaySession).toBeNull();
    expect(dayOff.json.blockedByDate).toBeNull();
    expect(dayOff.json.blockedSession).toBeNull();
    expect(dayOff.json.drawerAccountId).toBe(drawer.id);

    const today = dayOff.json.businessDate;
    const yesterday = shiftIsoDate(today, -1);

    // Starting cash day when OFF -> 409 CASH_SESSION_DISABLED
    const startWhileOff = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/money/day/start',
      owner.accessToken,
      { businessDate: today, openingAmountMinor: 0, operationId: generateUlid() },
    );
    expect(startWhileOff.status).toBe(409);
    expect(startWhileOff.json.error.code).toBe('CASH_SESSION_DISABLED');

    // Tracked drawer transactions SUCCEED when OFF (sessionless!)
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/customer-payments',
          owner.accessToken,
          {
            customerPartyId: cust.id,
            accountCode: `CASH:${drawer.id}`,
            amountMinor: 50_000,
            businessDate: yesterday,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await apiJson('POST', '/api/v1/money/movements', owner.accessToken, {
          kind: 'TRANSFER',
          fromAccountCode: `CASH:${drawer.id}`,
          toAccountCode: `BANK:${bank.id}`,
          amountMinor: 10_000,
          businessDate: yesterday,
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(201);
    // Drawer balance is now 40,000 (50k - 10k)

    // --- PHASE B: Turn cash_session_enabled = ON ---
    expect((await setSetting(owner.accessToken, 'cash_session_enabled', 'on')).status).toBe(200);

    const dayOn = await apiJson<{ enabled: boolean; todaySession: unknown; blockedByDate: unknown }>(
      'GET',
      '/api/v1/money/day',
      owner.accessToken,
    );
    expect(dayOn.status).toBe(200);
    expect(dayOn.json.enabled).toBe(true);
    expect(dayOn.json.todaySession).toBeNull();
    expect(dayOn.json.blockedByDate).toBeNull();

    // Tracked-drawer transfer, customer cash receipt, and supplier cash payment BLOCKED with 409 CASH_SESSION_REQUIRED
    const blockedTransfer = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/money/movements',
      owner.accessToken,
      {
        kind: 'TRANSFER',
        fromAccountCode: `CASH:${drawer.id}`,
        toAccountCode: `BANK:${bank.id}`,
        amountMinor: 5_000,
        businessDate: today,
        operationId: generateUlid(),
      },
    );
    expect(blockedTransfer.status).toBe(409);
    expect(blockedTransfer.json.error.code).toBe('CASH_SESSION_REQUIRED');

    const blockedReceipt = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/customer-payments',
      owner.accessToken,
      {
        customerPartyId: cust.id,
        accountCode: `CASH:${drawer.id}`,
        amountMinor: 5_000,
        businessDate: today,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(blockedReceipt.status).toBe(409);
    expect(blockedReceipt.json.error.code).toBe('CASH_SESSION_REQUIRED');

    const blockedSuppPay = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/suppliers/payments',
      owner.accessToken,
      {
        supplierPartyId: supp.id,
        accountCode: `CASH:${drawer.id}`,
        amountMinor: 5_000,
        businessDate: today,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(blockedSuppPay.status).toBe(409);
    expect(blockedSuppPay.json.error.code).toBe('CASH_SESSION_REQUIRED');

    // Non-drawer CASH (Petty Cash) & BANK transfers/payments STILL SUCCEED without a cash session!
    expect(
      (
        await apiJson('POST', '/api/v1/money/movements', owner.accessToken, {
          kind: 'TRANSFER',
          fromAccountCode: `CASH:${pettyCash.id}`,
          toAccountCode: `BANK:${bank.id}`,
          amountMinor: 10_000,
          businessDate: today,
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/customer-payments',
          owner.accessToken,
          {
            customerPartyId: cust.id,
            accountCode: `BANK:${bank.id}`,
            amountMinor: 15_000,
            businessDate: today,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(201);

    // --- PHASE C: Start Yesterday's Cash Day with Opening Float Top-Up ---
    const startNoCounterpart = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/money/day/start',
      owner.accessToken,
      { businessDate: yesterday, openingAmountMinor: 100_000, operationId: generateUlid() },
    );
    expect(startNoCounterpart.status).toBe(400);
    expect(startNoCounterpart.json.error.code).toBe('VALIDATION_ERROR');

    // Counterpart cannot be the drawer itself
    const startSelfCounterpart = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/money/day/start',
      owner.accessToken,
      {
        businessDate: yesterday,
        openingAmountMinor: 100_000,
        counterpartAccountCode: `CASH:${drawer.id}`,
        operationId: generateUlid(),
      },
    );
    expect(startSelfCounterpart.status).toBe(400);

    // Valid start on yesterday with OWNER_CAPITAL top-up (+60,000)
    const startYesterdayOp = generateUlid();
    const startYesterdayBody = {
      businessDate: yesterday,
      openingAmountMinor: 100_000,
      counterpartAccountCode: 'OWNER_CAPITAL',
      note: 'Morning float top-up',
      operationId: startYesterdayOp,
    };
    const startYesterday = await apiJson<{
      data: {
        id: string;
        number: string;
        businessDate: string;
        status: string;
        openingAmountMinor: number;
        cashInMinor: number;
        cashOutMinor: number;
        expectedClosingMinor: number;
      };
    }>('POST', '/api/v1/money/day/start', owner.accessToken, startYesterdayBody);
    expect(startYesterday.status).toBe(201);
    const ySession = startYesterday.json.data;
    expect(ySession.status).toBe('OPEN');
    expect(ySession.openingAmountMinor).toBe(100_000);
    // Pre-session yesterday cash and opening adjustment MUST NOT leak into cashIn/cashOut!
    expect(ySession.cashInMinor).toBe(0);
    expect(ySession.cashOutMinor).toBe(0);
    expect(ySession.expectedClosingMinor).toBe(100_000);

    // Idempotent replay returns exact same session
    const replayStart = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/money/day/start',
      owner.accessToken,
      startYesterdayBody,
    );
    expect(replayStart.status).toBe(201);
    expect(replayStart.json.data.id).toBe(ySession.id);

    // Idempotency payload mismatch -> 409
    expect(
      (
        await apiJson('POST', '/api/v1/money/day/start', owner.accessToken, {
          ...startYesterdayBody,
          openingAmountMinor: 120_000,
        })
      ).status,
    ).toBe(409);

    // Duplicate start on yesterday -> 409 SESSION_ALREADY_EXISTS
    const dupStart = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/money/day/start',
      owner.accessToken,
      {
        businessDate: yesterday,
        openingAmountMinor: 100_000,
        operationId: generateUlid(),
      },
    );
    expect(dupStart.status).toBe(409);
    expect(dupStart.json.error.code).toBe('SESSION_ALREADY_EXISTS');

    // V16 Guard: Cannot disable cash_session_enabled while session is OPEN!
    const disableWhileOpen = await setSetting(owner.accessToken, 'cash_session_enabled', 'off');
    expect(disableWhileOpen.status).toBe(409);
    expect((disableWhileOpen.json as { error: { code: string } }).error.code).toBe('CASH_SESSION_OPEN');

    // Prior-day blocking check on GET /api/v1/money/day
    const dayBlocked = await apiJson<{
      enabled: boolean;
      todaySession: unknown;
      blockedByDate: string | null;
      blockedSession: { id: string; status: string } | null;
    }>('GET', '/api/v1/money/day', owner.accessToken);
    expect(dayBlocked.status).toBe(200);
    expect(dayBlocked.json.todaySession).toBeNull();
    expect(dayBlocked.json.blockedByDate).toBe(yesterday);
    expect(dayBlocked.json.blockedSession?.id).toBe(ySession.id);
    expect(dayBlocked.json.blockedSession?.status).toBe('OPEN');

    // Starting today's session while yesterday is OPEN -> 409 PREVIOUS_SESSION_OPEN
    const startTodayBlocked = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/money/day/start',
      owner.accessToken,
      { businessDate: today, openingAmountMinor: 100_000, operationId: generateUlid() },
    );
    expect(startTodayBlocked.status).toBe(409);
    expect(startTodayBlocked.json.error.code).toBe('PREVIOUS_SESSION_OPEN');

    // Cash payment dated today blocked by prior open day -> 409 CASH_SESSION_BLOCKED_BY_PRIOR_DAY
    const payTodayBlocked = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/customer-payments',
      owner.accessToken,
      {
        customerPartyId: cust.id,
        accountCode: `CASH:${drawer.id}`,
        amountMinor: 10_000,
        businessDate: today,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(payTodayBlocked.status).toBe(409);
    expect(payTodayBlocked.json.error.code).toBe('CASH_SESSION_BLOCKED_BY_PRIOR_DAY');

    // Post cash inflow (+50,000) and cash outflow (-20,000) on yesterday's open session
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/customer-payments',
          owner.accessToken,
          {
            customerPartyId: cust.id,
            accountCode: `CASH:${drawer.id}`,
            amountMinor: 50_000,
            businessDate: yesterday,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/suppliers/payments',
          owner.accessToken,
          {
            supplierPartyId: supp.id,
            accountCode: `CASH:${drawer.id}`,
            amountMinor: 20_000,
            businessDate: yesterday,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(201);

    // Check live flows on GET /day: cashIn=50k, cashOut=20k, expected=130k
    const dayMid = await apiJson<{
      blockedSession: { cashInMinor: number; cashOutMinor: number; expectedClosingMinor: number };
    }>('GET', '/api/v1/money/day', owner.accessToken);
    expect(dayMid.json.blockedSession.cashInMinor).toBe(50_000);
    expect(dayMid.json.blockedSession.cashOutMinor).toBe(20_000);
    expect(dayMid.json.blockedSession.expectedClosingMinor).toBe(130_000);

    // --- PHASE D: Close with SHORT variance (missing reason -> 400; with reason -> 200) ---
    const closeNoReason = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/money/day/${ySession.id}/close`,
      owner.accessToken,
      { countedClosingMinor: 125_000, operationId: generateUlid() },
    );
    expect(closeNoReason.status).toBe(400);
    expect(closeNoReason.json.error.code).toBe('VALIDATION_ERROR');

    const closeShortOp = generateUlid();
    const closeShort = await apiJson<{
      data: {
        status: string;
        closes: Array<{
          status: string;
          differenceMinor: number;
          differenceKind: string;
          differenceReason: string | null;
        }>;
      };
    }>('POST', `/api/v1/money/day/${ySession.id}/close`, owner.accessToken, {
      countedClosingMinor: 125_000,
      reason: 'Short 50 BDT note',
      operationId: closeShortOp,
    });
    expect(closeShort.status).toBe(200);
    expect(closeShort.json.data.status).toBe('CLOSED');
    expect(closeShort.json.data.closes[0].status).toBe('ACTIVE');
    expect(closeShort.json.data.closes[0].differenceMinor).toBe(-5_000);
    expect(closeShort.json.data.closes[0].differenceKind).toBe('SHORT');
    expect(closeShort.json.data.closes[0].differenceReason).toBe('Short 50 BDT note');

    // Idempotent close replay
    const closeReplay = await apiJson<{ data: { status: string } }>(
      'POST',
      `/api/v1/money/day/${ySession.id}/close`,
      owner.accessToken,
      { countedClosingMinor: 125_000, reason: 'Short 50 BDT note', operationId: closeShortOp },
    );
    expect(closeReplay.status).toBe(200);

    // Double close -> 409 SESSION_NOT_OPEN
    const doubleClose = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/money/day/${ySession.id}/close`,
      owner.accessToken,
      { countedClosingMinor: 125_000, reason: 'Again', operationId: generateUlid() },
    );
    expect(doubleClose.status).toBe(409);
    expect(doubleClose.json.error.code).toBe('SESSION_NOT_OPEN');

    // Drawer balance after SHORT close is 125,000
    const accsAfterShort = decodeMoneyAccountList(
      (await apiJson<unknown>('GET', '/api/v1/money/accounts', owner.accessToken)).json,
    );
    expect(accsAfterShort.accounts.find((a) => a.id === drawer.id)!.balanceMinor).toBe(125_000);

    // Cash write on closed yesterday -> 409 CASH_SESSION_CLOSED
    const writeClosedDay = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/customer-payments',
      owner.accessToken,
      {
        customerPartyId: cust.id,
        accountCode: `CASH:${drawer.id}`,
        amountMinor: 1_000,
        businessDate: yesterday,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(writeClosedDay.status).toBe(409);
    expect(writeClosedDay.json.error.code).toBe('CASH_SESSION_CLOSED');

    // --- PHASE E: Reopen reverses SHORT variance journal, then close OVER, reopen, close MATCHED ---
    const reopenOp1 = generateUlid();
    const reopen1 = await apiJson<{
      data: {
        status: string;
        expectedClosingMinor: number;
        closes: Array<{ status: string; reopenReason: string | null }>;
      };
    }>('POST', `/api/v1/money/day/${ySession.id}/reopen`, owner.accessToken, {
      reason: 'Found 50 BDT under register',
      operationId: reopenOp1,
    });
    expect(reopen1.status).toBe(200);
    expect(reopen1.json.data.status).toBe('OPEN');
    expect(reopen1.json.data.expectedClosingMinor).toBe(130_000);
    expect(reopen1.json.data.closes[0].status).toBe('SUPERSEDED');
    expect(reopen1.json.data.closes[0].reopenReason).toBe('Found 50 BDT under register');

    // Idempotent reopen replay
    expect(
      (
        await apiJson('POST', `/api/v1/money/day/${ySession.id}/reopen`, owner.accessToken, {
          reason: 'Found 50 BDT under register',
          operationId: reopenOp1,
        })
      ).status,
    ).toBe(200);

    // Double reopen -> 409 SESSION_NOT_CLOSED
    const doubleReopen = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/money/day/${ySession.id}/reopen`,
      owner.accessToken,
      { reason: 'Again', operationId: generateUlid() },
    );
    expect(doubleReopen.status).toBe(409);
    expect(doubleReopen.json.error.code).toBe('SESSION_NOT_CLOSED');

    // Drawer balance restored to 130,000!
    const accsAfterReopen = decodeMoneyAccountList(
      (await apiJson<unknown>('GET', '/api/v1/money/accounts', owner.accessToken)).json,
    );
    expect(accsAfterReopen.accounts.find((a) => a.id === drawer.id)!.balanceMinor).toBe(130_000);

    // Close with OVER (+2,500) -> drawer becomes 132,500
    const closeOver = await apiJson<{
      data: { closes: Array<{ status: string; differenceKind: string; differenceMinor: number }> };
    }>('POST', `/api/v1/money/day/${ySession.id}/close`, owner.accessToken, {
      countedClosingMinor: 132_500,
      reason: 'Extra loose coins',
      operationId: generateUlid(),
    });
    expect(closeOver.status).toBe(200);
    const activeOverClose = closeOver.json.data.closes.find((c) => c.status === 'ACTIVE')!;
    expect(activeOverClose.differenceKind).toBe('OVER');
    expect(activeOverClose.differenceMinor).toBe(2_500);

    // Reopen again -> restores 130,000; then close MATCHED (no reason required)
    expect(
      (
        await apiJson('POST', `/api/v1/money/day/${ySession.id}/reopen`, owner.accessToken, {
          reason: 'Recounting exact cash',
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(200);

    const closeMatched = await apiJson<{
      data: {
        status: string;
        closes: Array<{
          status: string;
          differenceKind: string;
          differenceMinor: number;
          differenceReason: string | null;
        }>;
      };
    }>('POST', `/api/v1/money/day/${ySession.id}/close`, owner.accessToken, {
      countedClosingMinor: 130_000,
      operationId: generateUlid(),
    });
    expect(closeMatched.status).toBe(200);
    const activeMatchedClose = closeMatched.json.data.closes.find((c) => c.status === 'ACTIVE')!;
    expect(activeMatchedClose.differenceKind).toBe('MATCHED');
    expect(activeMatchedClose.differenceMinor).toBe(0);
    expect(activeMatchedClose.differenceReason).toBeNull();

    // --- PHASE F: Start Today's Session (withdrawal to OWNER_DRAWINGS) & Historical Reopen Guard ---
    const startToday = await apiJson<{
      data: { id: string; previousClosingMinor: number | null; openingAmountMinor: number };
    }>('POST', '/api/v1/money/day/start', owner.accessToken, {
      businessDate: today,
      openingAmountMinor: 80_000,
      counterpartAccountCode: 'OWNER_DRAWINGS',
      note: 'Owner drew 500 BDT before opening',
      operationId: generateUlid(),
    });
    expect(startToday.status).toBe(201);
    expect(startToday.json.data.previousClosingMinor).toBe(130_000);
    expect(startToday.json.data.openingAmountMinor).toBe(80_000);

    // Cannot reopen yesterday while today's session is OPEN -> 409 ANOTHER_SESSION_OPEN
    const reopenWhileAnotherOpen = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/money/day/${ySession.id}/reopen`,
      owner.accessToken,
      { reason: 'Late edit while today open', operationId: generateUlid() },
    );
    expect(reopenWhileAnotherOpen.status).toBe(409);
    expect(reopenWhileAnotherOpen.json.error.code).toBe('ANOTHER_SESSION_OPEN');

    // Close today's session -> now disabling cash_session_enabled succeeds, and reopening yesterday hits CANNOT_REOPEN_HISTORICAL_SESSION!
    expect(
      (
        await apiJson('POST', `/api/v1/money/day/${startToday.json.data.id}/close`, owner.accessToken, {
          countedClosingMinor: 80_000,
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(200);

    const reopenHistorical = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/money/day/${ySession.id}/reopen`,
      owner.accessToken,
      { reason: 'Late historical edit', operationId: generateUlid() },
    );
    expect(reopenHistorical.status).toBe(409);
    expect(reopenHistorical.json.error.code).toBe('CANNOT_REOPEN_HISTORICAL_SESSION');

    expect((await setSetting(owner.accessToken, 'cash_session_enabled', 'off')).status).toBe(200);

    // Daily cash history pagination (limit=1) returns today then yesterday with full closes history
    const hist1 = await apiJson<{
      rows: Array<{ sessionId: string; businessDate: string; wasReopened: boolean; closes: unknown[] }>;
      page: { hasMore: boolean; nextCursor: string | null };
    }>('GET', '/api/v1/money/daily-cash?limit=1', owner.accessToken);
    expect(hist1.status).toBe(200);
    expect(hist1.json.rows.length).toBe(1);
    expect(hist1.json.rows[0].sessionId).toBe(startToday.json.data.id);
    expect(hist1.json.page.hasMore).toBe(true);
    expect(isUlid(hist1.json.page.nextCursor!)).toBe(true);

    const hist2 = await apiJson<{
      rows: Array<{
        sessionId: string;
        businessDate: string;
        wasReopened: boolean;
        differenceKind: string | null;
        countedClosingMinor: number | null;
      }>;
      page: { hasMore: boolean; nextCursor: string | null };
    }>(
      'GET',
      `/api/v1/money/daily-cash?limit=1&cursor=${encodeURIComponent(hist1.json.page.nextCursor!)}`,
      owner.accessToken,
    );
    expect(hist2.status).toBe(200);
    expect(hist2.json.rows.length).toBe(1);
    expect(hist2.json.rows[0].sessionId).toBe(ySession.id);
    expect(hist2.json.rows[0].wasReopened).toBe(true);
    expect(hist2.json.rows[0].differenceKind).toBe('MATCHED');
    expect(hist2.json.rows[0].countedClosingMinor).toBe(130_000);
    expect(hist2.json.page.hasMore).toBe(false);
    expect(hist2.json.page.nextCursor).toBeNull();

    // Error paths: invalid sessionId ULID -> 400, unknown sessionId -> 404
    expect(
      (
        await apiJson('POST', '/api/v1/money/day/bad-ulid/close', owner.accessToken, {
          countedClosingMinor: 0,
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await apiJson('POST', `/api/v1/money/day/${generateUlid()}/close`, owner.accessToken, {
          countedClosingMinor: 0,
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await apiJson('POST', '/api/v1/money/day/bad-ulid/reopen', owner.accessToken, {
          reason: 'x',
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(400);
    // While cash_session_enabled is OFF, reopen returns 409 CASH_SESSION_DISABLED
    expect(
      (
        await apiJson('POST', `/api/v1/money/day/${generateUlid()}/reopen`, owner.accessToken, {
          reason: 'x',
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(409);
    // Turn back ON -> unknown sessionId returns 404 NOT_FOUND
    expect((await setSetting(owner.accessToken, 'cash_session_enabled', 'on')).status).toBe(200);
    expect(
      (
        await apiJson('POST', `/api/v1/money/day/${generateUlid()}/reopen`, owner.accessToken, {
          reason: 'x',
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(404);

    await assertTrialBalanceZero(owner.tenantId);
  });

  it('4. Contra Transfers via live recordVerifiedMoneyTransfer decoder, idempotency, rejections & cursor pagination', async () => {
    const owner = await signupOwner('Transfer Traders');

    const accList1 = decodeMoneyAccountList(
      (await apiJson<unknown>('GET', '/api/v1/money/accounts', owner.accessToken)).json,
    );
    const cashAcc = accList1.accounts[0];

    const bank = (
      await createMoneyAccount(owner.accessToken, {
        name: 'Eastern Bank',
        type: 'BANK',
        openingAmountMinor: 300_000,
        openingDate: '2026-10-01',
      })
    ).json.data;
    const mfs = (
      await createMoneyAccount(owner.accessToken, {
        name: 'bKash Agent',
        type: 'MFS',
        openingAmountMinor: 100_000,
        openingDate: '2026-10-01',
      })
    ).json.data;
    const loan = (
      await createMoneyAccount(owner.accessToken, {
        name: 'Term Loan',
        type: 'LOAN',
      })
    ).json.data;
    const inactiveBank = (
      await createMoneyAccount(owner.accessToken, {
        name: 'Old Closed Bank',
        type: 'BANK',
      })
    ).json.data;
    expect(
      (
        await apiJson('PATCH', `/api/v1/money/accounts/${inactiveBank.id}`, owner.accessToken, {
          expectedVersion: 1,
          status: 'INACTIVE',
        })
      ).status,
    ).toBe(200);

    // Live frontend transport recordVerifiedMoneyTransfer (executes real src/integration/http.ts + strict 12-key decoder!)
    const trf1Op = generateUlid();
    const posted1 = await withLiveWorkerFetch(() =>
      recordVerifiedMoneyTransfer(owner.accessToken, {
        kind: 'TRANSFER',
        from: bank,
        to: cashAcc,
        amount: '1250.50',
        businessDate: '2026-10-10',
        operationId: trf1Op,
        reference: 'WDL-101',
        note: 'Cash withdrawal for shop',
      }),
    );
    expect(posted1.kind).toBe('TRANSFER');
    expect(posted1.amountMinor).toBe(125_050);
    expect(posted1.fromAccountCode).toBe(`BANK:${bank.id}`);
    expect(posted1.toAccountCode).toBe(`CASH:${cashAcc.id}`);
    expect(posted1.businessDate).toBe('2026-10-10');

    // Live frontend transport: CASH -> MFS
    const posted2 = await withLiveWorkerFetch(() =>
      recordVerifiedMoneyTransfer(owner.accessToken, {
        kind: 'TRANSFER',
        from: cashAcc,
        to: mfs,
        amount: '500',
        businessDate: '2026-10-12',
        operationId: generateUlid(),
        reference: 'BK-202',
      }),
    );
    expect(posted2.amountMinor).toBe(50_000);
    expect(posted2.fromAccountCode).toBe(`CASH:${cashAcc.id}`);
    expect(posted2.toAccountCode).toBe(`BANK:${mfs.id}`);

    // Idempotent replay of trf1Op returns exact same transfer ID
    const replay = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/money/movements',
      owner.accessToken,
      {
        kind: 'TRANSFER',
        fromAccountCode: `BANK:${bank.id}`,
        toAccountCode: `CASH:${cashAcc.id}`,
        amountMinor: 125_050,
        businessDate: '2026-10-10',
        reference: 'WDL-101',
        note: 'Cash withdrawal for shop',
        operationId: trf1Op,
      },
      { 'Idempotency-Key': trf1Op },
    );
    expect(replay.status).toBe(201);
    expect(replay.json.data.id).toBe(posted1.id);

    // Payload mismatch on same idempotency key -> 409
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/money/movements',
          owner.accessToken,
          {
            kind: 'TRANSFER',
            fromAccountCode: `BANK:${bank.id}`,
            toAccountCode: `CASH:${cashAcc.id}`,
            amountMinor: 999_999,
            businessDate: '2026-10-10',
            operationId: trf1Op,
          },
          { 'Idempotency-Key': trf1Op },
        )
      ).status,
    ).toBe(409);

    // Rejections: LOAN account (409/400), inactive account (409), prefix mismatch (400), unknown account (404), same account (400)
    expect(
      (
        await apiJson('POST', '/api/v1/money/movements', owner.accessToken, {
          kind: 'TRANSFER',
          fromAccountCode: `BANK:${loan.id}`,
          toAccountCode: `BANK:${bank.id}`,
          amountMinor: 1_000,
          businessDate: '2026-10-12',
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await apiJson('POST', '/api/v1/money/movements', owner.accessToken, {
          kind: 'TRANSFER',
          fromAccountCode: `BANK:${inactiveBank.id}`,
          toAccountCode: `BANK:${bank.id}`,
          amountMinor: 1_000,
          businessDate: '2026-10-12',
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(409);

    expect(
      (
        await apiJson('POST', '/api/v1/money/movements', owner.accessToken, {
          kind: 'TRANSFER',
          fromAccountCode: `CASH:${bank.id}`,
          toAccountCode: `BANK:${mfs.id}`,
          amountMinor: 1_000,
          businessDate: '2026-10-12',
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await apiJson('POST', '/api/v1/money/movements', owner.accessToken, {
          kind: 'TRANSFER',
          fromAccountCode: `BANK:${generateUlid()}`,
          toAccountCode: `BANK:${mfs.id}`,
          amountMinor: 1_000,
          businessDate: '2026-10-12',
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(404);

    // List movements with date range, accountId filter & cursor pagination
    const mvPage1 = await apiJson<{
      data: Array<{ id: string }>;
      page: { hasMore: boolean; nextCursor: string | null };
    }>('GET', '/api/v1/money/movements?limit=1', owner.accessToken);
    expect(mvPage1.status).toBe(200);
    expect(mvPage1.json.data.length).toBe(1);
    expect(mvPage1.json.page.hasMore).toBe(true);

    const mvPage2 = await apiJson<{
      data: Array<{ id: string }>;
      page: { hasMore: boolean; nextCursor: string | null };
    }>(
      'GET',
      `/api/v1/money/movements?limit=1&cursor=${encodeURIComponent(mvPage1.json.page.nextCursor!)}`,
      owner.accessToken,
    );
    expect(mvPage2.status).toBe(200);
    expect(mvPage2.json.data.length).toBe(1);
    expect(mvPage2.json.page.hasMore).toBe(false);

    const mvByDate = await apiJson<{ data: Array<{ id: string }> }>(
      'GET',
      '/api/v1/money/movements?fromDate=2026-10-11&toDate=2026-10-15',
      owner.accessToken,
    );
    expect(mvByDate.status).toBe(200);
    expect(mvByDate.json.data.length).toBe(1);
    expect(mvByDate.json.data[0].id).toBe(posted2.id);

    // Unsupported query param on /movements rejected 400
    expect((await apiJson('GET', `/api/v1/money/movements?unknown=1`, owner.accessToken)).status).toBe(400);

    await assertTrialBalanceZero(owner.tenantId);
  });

  it('5. Counter Customer Receipts & Supplier Payments via live decoder, FIFO saleIds allocation, Party Ledger sync & Voids', async () => {
    const owner = await signupOwner('Counter Settlement Store');

    const bank = (
      await createMoneyAccount(owner.accessToken, {
        name: 'Prime Bank',
        type: 'BANK',
        openingAmountMinor: 500_000,
        openingDate: '2026-10-01',
      })
    ).json.data;
    const mfs = (
      await createMoneyAccount(owner.accessToken, {
        name: 'Rocket Merchant',
        type: 'MFS',
        openingAmountMinor: 400_000,
        openingDate: '2026-10-01',
      })
    ).json.data;

    // Create customer (opening receivable 200,000) and supplier (opening payable 150,000)
    const cust = await createParty(owner.accessToken, 'CUSTOMER', 'Rafi Enterprise', {
      direction: 'RECEIVABLE',
      amountMinor: 200_000,
      businessDate: '2026-10-01',
    });
    const supp = await createParty(owner.accessToken, 'SUPPLIER', 'Meghna Foods', {
      direction: 'PAYABLE',
      amountMinor: 150_000,
      businessDate: '2026-10-01',
    });

    // 5a. Customer Receipt via live recordSingleAccountCounterSettlement (unallocated -> advanceMinor === amountMinor)
    const custReceipt = await withLiveWorkerFetch(() =>
      recordSingleAccountCounterSettlement(owner.accessToken, {
        kind: 'CUSTOMER_RECEIPT',
        partyId: cust.id,
        sources: [{ method: 'Bank', account: bank, amount: '750.00' }],
        businessDate: '2026-10-08',
        operationId: generateUlid(),
        note: 'Partial payment on opening due',
      }),
    );
    expect(custReceipt.kind).toBe('CUSTOMER_RECEIPT');
    expect(custReceipt.data.amountMinor).toBe(75_000);
    expect(custReceipt.data.settledMinor).toBe(0);
    expect(custReceipt.data.advanceMinor).toBe(75_000);

    // Verify Party Ledger reflects the 75,000 credit (200,000 - 75,000 = 125,000 net receivable!)
    const custLedgerRes = await apiJson<unknown>(
      'GET',
      `/api/v2/parties/${cust.id}/ledger?role=CUSTOMER`,
      owner.accessToken,
    );
    expect(custLedgerRes.status).toBe(200);
    const custLedger = decodeTradingLedger(custLedgerRes.json, 'CUSTOMER', cust.id);
    expect(custLedger.closingBalance.netMinor).toBe(125_000);
    expect(custLedger.closingBalance.direction).toBe('RECEIVABLE');

    // 5b. Seed a posted sale with due_minor = 60,000 and test FIFO saleIds allocation + void restoration
    const saleId = generateUlid();
    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(owner.tenantId));
    await runInDurableObject(stub, (instance: TenantDO) => {
      const sql = (instance as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
      const now = new Date().toISOString();
      sql.exec(
        `INSERT INTO sales (id, invoice_no, business_date, customer_id, subtotal_minor, paid_minor, due_minor, status, created_at)
         VALUES (?, 'SL-000001', '2026-10-09', ?, 60000, 0, 60000, 'POSTED', ?)`,
        saleId,
        cust.id,
        now,
      );
    });

    const allocOp = generateUlid();
    const allocPay = await apiJson<{
      data: {
        id: string;
        amountMinor: number;
        settledMinor: number;
        advanceMinor: number;
        allocations: Array<{ saleId: string; invoiceNo?: string; saleNumber?: string; amountMinor: number }>;
        version: number;
      };
    }>(
      'POST',
      '/api/v1/customer-payments',
      owner.accessToken,
      {
        customerPartyId: cust.id,
        accountCode: `BANK:${bank.id}`,
        amountMinor: 100_000,
        businessDate: '2026-10-10',
        saleIds: [saleId],
        note: 'Allocated against SL-000001',
      },
      { 'Idempotency-Key': allocOp },
    );
    expect(allocPay.status).toBe(201);
    expect(allocPay.json.data.settledMinor).toBe(60_000);
    expect(allocPay.json.data.advanceMinor).toBe(40_000);
    expect(allocPay.json.data.allocations.length).toBe(1);
    expect(allocPay.json.data.allocations[0].saleId).toBe(saleId);
    expect(allocPay.json.data.allocations[0].amountMinor).toBe(60_000);

    // Check sale paid_minor / due_minor updated in DB
    const saleAfterPay = await runInDurableObject(stub, (instance: TenantDO) => {
      const sql = (instance as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
      return sql
        .exec<{ paid_minor: number; due_minor: number }>('SELECT paid_minor, due_minor FROM sales WHERE id = ?', saleId)
        .one();
    });
    expect(saleAfterPay).toEqual({ paid_minor: 60_000, due_minor: 0 });

    // Void customer payment: stale expectedVersion -> 409 VERSION_CONFLICT
    expect(
      (
        await apiJson('POST', `/api/v1/customer-payments/${allocPay.json.data.id}/void`, owner.accessToken, {
          expectedVersion: 99,
          reason: 'Wrong version',
        })
      ).status,
    ).toBe(409);

    // Valid void restores sale due_minor = 60,000 and posts reversing journal on 2026-10-10
    const voidCust = await apiJson<{ data: { status: string; version: number } }>(
      'POST',
      `/api/v1/customer-payments/${allocPay.json.data.id}/void`,
      owner.accessToken,
      { expectedVersion: 1, reason: 'Cheque bounced' },
    );
    expect(voidCust.status).toBe(200);
    expect(voidCust.json.data.status).toBe('VOIDED');
    expect(voidCust.json.data.version).toBe(2);

    const saleAfterVoid = await runInDurableObject(stub, (instance: TenantDO) => {
      const sql = (instance as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
      return sql
        .exec<{ paid_minor: number; due_minor: number }>('SELECT paid_minor, due_minor FROM sales WHERE id = ?', saleId)
        .one();
    });
    expect(saleAfterVoid).toEqual({ paid_minor: 0, due_minor: 60_000 });

    // Double void -> 409 ALREADY_VOIDED
    const doubleVoidCust = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/customer-payments/${allocPay.json.data.id}/void`,
      owner.accessToken,
      { expectedVersion: 2, reason: 'Again' },
    );
    expect(doubleVoidCust.status).toBe(409);
    expect(doubleVoidCust.json.error.code).toBe('ALREADY_VOIDED');

    // List customer payments filtered by partyId returns both posted and voided entries
    const custListAll = await apiJson<{ data: Array<{ id: string; status: string }> }>(
      'GET',
      `/api/v1/customer-payments?partyId=${cust.id}`,
      owner.accessToken,
    );
    expect(custListAll.status).toBe(200);
    expect(custListAll.json.data.length).toBe(2);
    expect(custListAll.json.data.filter((p) => p.status === 'VOIDED').length).toBe(1);

    // 5c. Supplier Payment via live recordSingleAccountCounterSettlement: 200,000 against 150,000 payable -> 150k AP + 50k SUPPLIER_ADVANCE
    const suppPay = await withLiveWorkerFetch(() =>
      recordSingleAccountCounterSettlement(owner.accessToken, {
        kind: 'SUPPLIER_PAYMENT',
        partyId: supp.id,
        sources: [{ method: 'Mobile Banking', account: mfs, amount: '2000.00' }],
        businessDate: '2026-10-11',
        operationId: generateUlid(),
        note: 'Full settlement plus advance',
      }),
    );
    expect(suppPay.kind).toBe('SUPPLIER_PAYMENT');
    expect(suppPay.data.amountMinor).toBe(200_000);
    expect(suppPay.data.outstandingAfterMinor).toBe(0);

    // Verify Supplier Ledger reflects +50,000 net receivable (overpayment advance to supplier)
    const suppLedger1 = decodeTradingLedger(
      (await apiJson<unknown>('GET', `/api/v2/parties/${supp.id}/ledger?role=SUPPLIER`, owner.accessToken)).json,
      'SUPPLIER',
      supp.id,
    );
    expect(suppLedger1.closingBalance.netMinor).toBe(50_000);
    expect(suppLedger1.closingBalance.direction).toBe('RECEIVABLE');
    expect(suppLedger1.closingBalance.outstandingMinor).toBe(50_000);

    // List supplier payments & void supplier payment
    const suppList1 = await apiJson<{ data: Array<{ id: string }> }>(
      'GET',
      `/api/v1/suppliers/payments?partyId=${supp.id}&fromDate=2026-10-01&toDate=2026-10-31`,
      owner.accessToken,
    );
    expect(suppList1.status).toBe(200);
    expect(suppList1.json.data.length).toBe(1);

    // Void supplier payment -> restores payable to -150,000 (PAYABLE)
    const voidSupp = await apiJson<{ data: { status: string; version: number } }>(
      'POST',
      `/api/v1/suppliers/payments/${suppPay.data.id}/void`,
      owner.accessToken,
      { expectedVersion: 1, reason: 'Entered wrong supplier' },
    );
    expect(voidSupp.status).toBe(200);
    expect(voidSupp.json.data.status).toBe('VOIDED');

    const suppLedgerAfterVoid = decodeTradingLedger(
      (await apiJson<unknown>('GET', `/api/v2/parties/${supp.id}/ledger?role=SUPPLIER`, owner.accessToken)).json,
      'SUPPLIER',
      supp.id,
    );
    expect(suppLedgerAfterVoid.closingBalance.netMinor).toBe(-150_000);
    expect(suppLedgerAfterVoid.closingBalance.direction).toBe('PAYABLE');

    // Double void supplier payment -> 409 ALREADY_VOIDED
    expect(
      (
        await apiJson('POST', `/api/v1/suppliers/payments/${suppPay.data.id}/void`, owner.accessToken, {
          expectedVersion: 2,
          reason: 'Again',
        })
      ).status,
    ).toBe(409);

    // Rejections: wrong party role (non-disclosing 404), inactive party (409)
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/customer-payments',
          owner.accessToken,
          {
            customerPartyId: supp.id,
            accountCode: `BANK:${bank.id}`,
            amountMinor: 1_000,
            businessDate: '2026-10-12',
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/suppliers/payments',
          owner.accessToken,
          {
            supplierPartyId: cust.id,
            accountCode: `BANK:${bank.id}`,
            amountMinor: 1_000,
            businessDate: '2026-10-12',
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(404);

    // Deactivate customer and verify customer payment rejected with 409
    expect(
      (
        await apiJson('POST', `/api/v2/parties/${cust.id}/status`, owner.accessToken, {
          selectedRole: 'CUSTOMER',
          version: 1,
          status: 'INACTIVE',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/customer-payments',
          owner.accessToken,
          {
            customerPartyId: cust.id,
            accountCode: `BANK:${bank.id}`,
            amountMinor: 1_000,
            businessDate: '2026-10-12',
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(409);

    await assertTrialBalanceZero(owner.tenantId);
  });

  it('6. RBAC Matrix: cash-only vs bank-only account/statement scoping, cash operator vs reopen, counter operator vs void, zero-perm 403', async () => {
    const owner = await signupOwner('RBAC Finance Shop');
    const accs = decodeMoneyAccountList(
      (await apiJson<unknown>('GET', '/api/v1/money/accounts', owner.accessToken)).json,
    );
    const cashId = accs.accounts[0].id;
    const bank = (
      await createMoneyAccount(owner.accessToken, {
        name: 'RBAC Bank',
        type: 'BANK',
        openingAmountMinor: 100_000,
        openingDate: '2026-10-01',
      })
    ).json.data;
    const cust = await createParty(owner.accessToken, 'CUSTOMER', 'RBAC Cust');
    const supp = await createParty(owner.accessToken, 'SUPPLIER', 'RBAC Supp');

    // 1. Cash viewer only
    const cashViewer = await createCustomRoleAndStaff(
      owner.accessToken,
      'Cash Viewer',
      ['cash.account.view'],
      'Cash Staff',
    );
    const cvList = decodeMoneyAccountList(
      (await apiJson<unknown>('GET', '/api/v1/money/accounts', cashViewer.accessToken)).json,
    );
    expect(cvList.accounts.every((a) => a.type === 'CASH')).toBe(true);
    expect(cvList.totalCashMinor).toBe(0);
    expect(cvList.totalBankMinor).toBe(0);
    expect(cvList.totalMfsMinor).toBe(0);
    expect(cvList.totalLoanMinor).toBe(0);
    expect((await apiJson('GET', `/api/v1/money/accounts/${cashId}/statement`, cashViewer.accessToken)).status).toBe(
      200,
    );
    expect((await apiJson('GET', `/api/v1/money/accounts/${bank.id}/statement`, cashViewer.accessToken)).status).toBe(
      403,
    );
    expect(
      (await apiJson('POST', '/api/v1/money/accounts', cashViewer.accessToken, { name: 'X', type: 'CASH' })).status,
    ).toBe(403);
    expect((await apiJson('GET', '/api/v1/money/day', cashViewer.accessToken)).status).toBe(403);

    // 2. Bank viewer only
    const bankViewer = await createCustomRoleAndStaff(
      owner.accessToken,
      'Bank Viewer',
      ['bank.account.view'],
      'Bank Staff',
    );
    const bvList = decodeMoneyAccountList(
      (await apiJson<unknown>('GET', '/api/v1/money/accounts', bankViewer.accessToken)).json,
    );
    expect(bvList.accounts.every((a) => a.type !== 'CASH')).toBe(true);
    expect(bvList.totalCashMinor).toBe(0);
    expect(bvList.totalBankMinor).toBe(100_000);
    expect((await apiJson('GET', `/api/v1/money/accounts/${bank.id}/statement`, bankViewer.accessToken)).status).toBe(
      200,
    );
    expect((await apiJson('GET', `/api/v1/money/accounts/${cashId}/statement`, bankViewer.accessToken)).status).toBe(
      403,
    );

    // 3. No money permissions -> 403 on ALL 17 Phase 4C routes
    const noPerm = await createCustomRoleAndStaff(
      owner.accessToken,
      'Settings Viewer',
      ['settings.setting.view'],
      'Settings Staff',
    );
    const fakeId = generateUlid();
    expect((await apiJson('GET', '/api/v1/money/accounts', noPerm.accessToken)).status).toBe(403);
    expect((await apiJson('POST', '/api/v1/money/accounts', noPerm.accessToken, { name: 'X', type: 'BANK' })).status).toBe(403);
    expect((await apiJson('PATCH', `/api/v1/money/accounts/${bank.id}`, noPerm.accessToken, { expectedVersion: 1, name: 'Y' })).status).toBe(403);
    expect((await apiJson('GET', `/api/v1/money/accounts/${bank.id}/statement`, noPerm.accessToken)).status).toBe(403);
    expect((await apiJson('GET', '/api/v1/money/day', noPerm.accessToken)).status).toBe(403);
    expect((await apiJson('GET', '/api/v1/money/daily-cash', noPerm.accessToken)).status).toBe(403);
    expect((await apiJson('POST', '/api/v1/money/day/start', noPerm.accessToken, { businessDate: '2026-10-10', openingAmountMinor: 0, operationId: generateUlid() })).status).toBe(403);
    expect((await apiJson('POST', `/api/v1/money/day/${fakeId}/close`, noPerm.accessToken, { countedClosingMinor: 0, operationId: generateUlid() })).status).toBe(403);
    expect((await apiJson('POST', `/api/v1/money/day/${fakeId}/reopen`, noPerm.accessToken, { reason: 'x', operationId: generateUlid() })).status).toBe(403);
    expect((await apiJson('GET', '/api/v1/money/movements', noPerm.accessToken)).status).toBe(403);
    expect((await apiJson('POST', '/api/v1/money/movements', noPerm.accessToken, { kind: 'TRANSFER', fromAccountCode: `BANK:${bank.id}`, toAccountCode: `CASH:${cashId}`, amountMinor: 100, businessDate: '2026-10-10', operationId: generateUlid() })).status).toBe(403);
    expect((await apiJson('GET', '/api/v1/customer-payments', noPerm.accessToken)).status).toBe(403);
    expect((await apiJson('POST', '/api/v1/customer-payments', noPerm.accessToken, { customerPartyId: cust.id, accountCode: `BANK:${bank.id}`, amountMinor: 100, businessDate: '2026-10-10' }, { 'Idempotency-Key': generateUlid() })).status).toBe(403);
    expect((await apiJson('POST', `/api/v1/customer-payments/${fakeId}/void`, noPerm.accessToken, { expectedVersion: 1, reason: 'x' })).status).toBe(403);
    expect((await apiJson('GET', '/api/v1/suppliers/payments', noPerm.accessToken)).status).toBe(403);
    expect((await apiJson('POST', '/api/v1/suppliers/payments', noPerm.accessToken, { supplierPartyId: supp.id, accountCode: `BANK:${bank.id}`, amountMinor: 100, businessDate: '2026-10-10' }, { 'Idempotency-Key': generateUlid() })).status).toBe(403);
    expect((await apiJson('POST', `/api/v1/suppliers/payments/${fakeId}/void`, noPerm.accessToken, { expectedVersion: 1, reason: 'x' })).status).toBe(403);

    // 4 & 5. Use a second tenant so Free-plan seat quota is respected while testing all custom role matrices
    const owner2 = await signupOwner('RBAC Cash & Counter Shop');
    const bank2 = (
      await createMoneyAccount(owner2.accessToken, {
        name: 'RBAC Bank 2',
        type: 'BANK',
        openingAmountMinor: 100_000,
        openingDate: '2026-10-01',
      })
    ).json.data;
    const cust2 = await createParty(owner2.accessToken, 'CUSTOMER', 'RBAC Cust 2');
    const supp2 = await createParty(owner2.accessToken, 'SUPPLIER', 'RBAC Supp 2');

    // 4. Cash operator: closer can close session, CANNOT start/reopen; starter can start/reopen, CANNOT close
    expect((await setSetting(owner2.accessToken, 'cash_session_enabled', 'on')).status).toBe(200);
    const cashStarter = await createCustomRoleAndStaff(
      owner2.accessToken,
      'Cash Starter',
      ['cash.daily.view', 'cash.session.start'],
      'Starter Staff',
    );
    const cashCloser = await createCustomRoleAndStaff(
      owner2.accessToken,
      'Cash Closer',
      ['cash.daily.view', 'cash.session.close'],
      'Closer Staff',
    );
    const dayInfo = await apiJson<{ businessDate: string }>('GET', '/api/v1/money/day', cashStarter.accessToken);
    expect(dayInfo.status).toBe(200);
    // Closer cannot start
    expect(
      (
        await apiJson('POST', '/api/v1/money/day/start', cashCloser.accessToken, {
          businessDate: dayInfo.json.businessDate,
          openingAmountMinor: 0,
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(403);
    const started = await apiJson<{ data: { id: string } }>('POST', '/api/v1/money/day/start', cashStarter.accessToken, {
      businessDate: dayInfo.json.businessDate,
      openingAmountMinor: 0,
      operationId: generateUlid(),
    });
    expect(started.status).toBe(201);
    // Starter cannot close
    expect(
      (
        await apiJson('POST', `/api/v1/money/day/${started.json.data.id}/close`, cashStarter.accessToken, {
          countedClosingMinor: 0,
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(403);
    // Closer CAN close, CANNOT reopen
    expect(
      (
        await apiJson('POST', `/api/v1/money/day/${started.json.data.id}/close`, cashCloser.accessToken, {
          countedClosingMinor: 0,
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await apiJson('POST', `/api/v1/money/day/${started.json.data.id}/reopen`, cashCloser.accessToken, {
          reason: 'Try reopen without start perm',
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(403);

    // 5. Counter operator: can post & list customer/supplier payments with matching party/account perms; viewer-only cannot post/void
    const counterOp = await createCustomRoleAndStaff(
      owner2.accessToken,
      'Counter Op',
      ['sale.payment.record', 'party.customer.view', 'purchase.payment.record', 'party.supplier.view', 'bank.account.view'],
      'Counter Staff',
    );
    const partyViewerOnly = await createCustomRoleAndStaff(
      owner2.accessToken,
      'Party Viewer',
      ['party.customer.view', 'party.supplier.view', 'bank.account.view'],
      'Viewer Staff',
    );
    const cp = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/customer-payments',
      counterOp.accessToken,
      {
        customerPartyId: cust2.id,
        accountCode: `BANK:${bank2.id}`,
        amountMinor: 5_000,
        businessDate: '2026-10-12',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(cp.status).toBe(201);
    expect((await apiJson('GET', '/api/v1/customer-payments', counterOp.accessToken)).status).toBe(200);
    expect(
      (
        await apiJson('POST', `/api/v1/customer-payments/${cp.json.data.id}/void`, partyViewerOnly.accessToken, {
          expectedVersion: 1,
          reason: 'No payment record perm',
        })
      ).status,
    ).toBe(403);

    const sp = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/suppliers/payments',
      counterOp.accessToken,
      {
        supplierPartyId: supp2.id,
        accountCode: `BANK:${bank2.id}`,
        amountMinor: 5_000,
        businessDate: '2026-10-12',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(sp.status).toBe(201);
    expect((await apiJson('GET', '/api/v1/suppliers/payments', counterOp.accessToken)).status).toBe(200);
    expect(
      (
        await apiJson('POST', `/api/v1/suppliers/payments/${sp.json.data.id}/void`, partyViewerOnly.accessToken, {
          expectedVersion: 1,
          reason: 'No payment record perm',
        })
      ).status,
    ).toBe(403);

    await assertTrialBalanceZero(owner.tenantId);
    await assertTrialBalanceZero(owner2.tenantId);
  });

  it('7. Multi-tenant isolation, mid-transaction transactionSync rollback, audit trail & unauthenticated/malformed guards', async () => {
    const tenantA = await signupOwner('Tenant A Finance');
    const tenantB = await signupOwner('Tenant B Finance');

    // Tenant A creates bank, starts cash session, posts customer payment
    const bankA = (
      await createMoneyAccount(tenantA.accessToken, {
        name: 'Tenant A Bank',
        type: 'BANK',
        openingAmountMinor: 250_000,
        openingDate: '2026-10-01',
      })
    ).json.data;
    const custA = await createParty(tenantA.accessToken, 'CUSTOMER', 'Tenant A Cust');
    const payA = (
      await apiJson<{ data: { id: string } }>(
        'POST',
        '/api/v1/customer-payments',
        tenantA.accessToken,
        {
          customerPartyId: custA.id,
          accountCode: `BANK:${bankA.id}`,
          amountMinor: 25_000,
          businessDate: '2026-10-05',
        },
        { 'Idempotency-Key': generateUlid() },
      )
    ).json.data;

    expect((await setSetting(tenantA.accessToken, 'cash_session_enabled', 'on')).status).toBe(200);
    const dayA = (await apiJson<{ businessDate: string }>('GET', '/api/v1/money/day', tenantA.accessToken)).json;
    const sessA = (
      await apiJson<{ data: { id: string } }>('POST', '/api/v1/money/day/start', tenantA.accessToken, {
        businessDate: dayA.businessDate,
        openingAmountMinor: 0,
        operationId: generateUlid(),
      })
    ).json.data;

    // Tenant B cannot view, patch, close, reopen, or void ANY of Tenant A's resources (strict 404 isolation)
    expect((await apiJson('GET', `/api/v1/money/accounts/${bankA.id}/statement`, tenantB.accessToken)).status).toBe(404);
    expect(
      (
        await apiJson('PATCH', `/api/v1/money/accounts/${bankA.id}`, tenantB.accessToken, {
          expectedVersion: 1,
          name: 'Hijack',
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await apiJson('POST', `/api/v1/money/day/${sessA.id}/close`, tenantB.accessToken, {
          countedClosingMinor: 0,
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await apiJson('POST', `/api/v1/customer-payments/${payA.id}/void`, tenantB.accessToken, {
          expectedVersion: 1,
          reason: 'Hijack',
        })
      ).status,
    ).toBe(404);

    // Tenant B account list has ONLY its own default drawer (never Tenant A's bank)
    const accsB = decodeMoneyAccountList(
      (await apiJson<unknown>('GET', '/api/v1/money/accounts', tenantB.accessToken)).json,
    );
    expect(accsB.accounts.length).toBe(1);
    expect(accsB.accounts.some((a) => a.id === bankA.id)).toBe(false);

    // Unauthenticated -> 401; malformed JSON -> 400
    expect((await apiJson('GET', '/api/v1/money/accounts')).status).toBe(401);
    const badJsonRes = await workerExports.default.fetch('https://hisabiq.local/api/v1/money/accounts', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tenantA.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: '{invalid-json',
    });
    expect(badJsonRes.status).toBe(400);

    // Real mid-transaction transactionSync rollback check inside Tenant B DO
    const stubB = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(tenantB.tenantId));
    const countsBefore = await runInDurableObject(stubB, (instance: TenantDO) => {
      const sql = (instance as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
      return {
        gl: sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM accounts_gl').one().c,
        accounts: sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM money_accounts').one().c,
        journals: sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM journal_entries').one().c,
        audits: sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM audit_events').one().c,
      };
    });

    await expect(
      runInDurableObject(stubB, (instance: TenantDO) => {
        const storage = (instance as unknown as { ctx: DurableObjectState }).ctx.storage;
        storage.transactionSync(() => {
          const id = generateUlid();
          const code = `BANK:${id}`;
          const now = new Date().toISOString();
          storage.sql.exec(
            `INSERT INTO accounts_gl (code, name, kind, normal_side) VALUES (?, 'Rollback Bank', 'ASSET', 'DEBIT')`,
            code,
          );
          storage.sql.exec(
            `INSERT INTO money_accounts (id, code, name, name_norm, type, gl_account_code, is_default, is_drawer, status, version, created_at, updated_at)
             VALUES (?, ?, 'Rollback Bank', 'rollback bank', 'BANK', ?, 0, 0, 'ACTIVE', 1, ?, ?)`,
            id,
            code,
            code,
            now,
            now,
          );
          throw new Error('SIMULATED_MID_TX_CRASH');
        });
      }),
    ).rejects.toThrow('SIMULATED_MID_TX_CRASH');

    const countsAfter = await runInDurableObject(stubB, (instance: TenantDO) => {
      const sql = (instance as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
      return {
        gl: sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM accounts_gl').one().c,
        accounts: sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM money_accounts').one().c,
        journals: sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM journal_entries').one().c,
        audits: sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM audit_events').one().c,
      };
    });
    expect(countsAfter).toEqual(countsBefore);

    // Verify audit trail recorded Phase 4C actions in Tenant A
    const stubA = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(tenantA.tenantId));
    const auditActions = await runInDurableObject(stubA, (instance: TenantDO) => {
      const sql = (instance as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
      return sql
        .exec<{ event_type: string }>('SELECT DISTINCT event_type FROM audit_events')
        .toArray()
        .map((r) => r.event_type);
    });
    expect(auditActions).toContain('money.account.created');
    expect(auditActions).toContain('cash.session.started');
    expect(auditActions).toContain('customer.payment.recorded');

    await assertTrialBalanceZero(tenantA.tenantId);
    await assertTrialBalanceZero(tenantB.tenantId);
  });

  it('8. Exhaustive D20 validation, query-param, CASH:MAIN shorthand, bank float counterpart, saleIds errors & payment idempotency/void edge branches', async () => {
    const owner = await signupOwner('Exhaustive Edge Shop');
    const initAccs = decodeMoneyAccountList(
      (await apiJson<unknown>('GET', '/api/v1/money/accounts', owner.accessToken)).json,
    );
    const drawer = initAccs.accounts[0];

    const bank = (
      await createMoneyAccount(owner.accessToken, {
        name: 'Edge Bank',
        type: 'BANK',
        holderName: 'Owner',
        reference: 'REF-1',
        openingAmountMinor: 200_000,
        openingDate: '2026-10-01',
      })
    ).json.data;
    const bank2 = (
      await createMoneyAccount(owner.accessToken, {
        name: 'Edge Bank 2',
        type: 'BANK',
        openingAmountMinor: 0,
        openingDate: '2026-10-01',
      })
    ).json.data;
    const loan = (
      await createMoneyAccount(owner.accessToken, {
        name: 'Edge Loan',
        type: 'LOAN',
      })
    ).json.data;
    const cust1 = await createParty(owner.accessToken, 'CUSTOMER', 'Edge Cust 1');
    const cust2 = await createParty(owner.accessToken, 'CUSTOMER', 'Edge Cust 2');
    const supp = await createParty(owner.accessToken, 'SUPPLIER', 'Edge Supp');

    // --- 8a. Money account create & patch validation boundaries ---
    expect((await apiJson('POST', '/api/v1/money/accounts', owner.accessToken, [], { 'Idempotency-Key': generateUlid() })).status).toBe(400);
    expect((await createMoneyAccount(owner.accessToken, { name: 'A', type: 'BANK', extra: 1 })).status).toBe(400);
    expect((await createMoneyAccount(owner.accessToken, { name: 123, type: 'BANK' })).status).toBe(400);
    expect((await createMoneyAccount(owner.accessToken, { name: 'bad\x00name', type: 'BANK' })).status).toBe(400);
    expect((await createMoneyAccount(owner.accessToken, { name: 'Bad Type', type: 'CRYPTO' })).status).toBe(400);
    expect((await createMoneyAccount(owner.accessToken, { name: 'Bad Holder', type: 'BANK', holderName: 42 })).status).toBe(400);
    expect((await createMoneyAccount(owner.accessToken, { name: 'Ctrl Ref', type: 'BANK', reference: 'ok\x07bad' })).status).toBe(400);
    expect((await createMoneyAccount(owner.accessToken, { name: 'Blank Ref', type: 'BANK', reference: '   ' })).status).toBe(201);
    expect((await createMoneyAccount(owner.accessToken, { name: 'Bad Drawer', type: 'CASH', isDrawer: 'yes' })).status).toBe(400);
    expect((await createMoneyAccount(owner.accessToken, { name: 'Bank Drawer', type: 'BANK', isDrawer: true })).status).toBe(400);
    expect((await createMoneyAccount(owner.accessToken, { name: 'Neg Open', type: 'BANK', openingAmountMinor: -1, openingDate: '2026-10-01' })).status).toBe(400);
    expect((await createMoneyAccount(owner.accessToken, { name: 'Big Open', type: 'BANK', openingAmountMinor: 900_000_000_001, openingDate: '2026-10-01' })).status).toBe(400);
    expect((await createMoneyAccount(owner.accessToken, { name: 'No Open Date', type: 'BANK', openingAmountMinor: 100 })).status).toBe(400);
    expect((await createMoneyAccount(owner.accessToken, { name: 'Bad Date', type: 'BANK', openingAmountMinor: 100, openingDate: '2026-02-30' })).status).toBe(400);

    // Patch boundaries: invalid version, no fields, bad status, bad isDrawer, duplicate name on rename, clear nullable fields
    expect((await apiJson('PATCH', `/api/v1/money/accounts/${bank2.id}`, owner.accessToken, { expectedVersion: 0, name: 'X' })).status).toBe(400);
    expect((await apiJson('PATCH', `/api/v1/money/accounts/${bank2.id}`, owner.accessToken, { expectedVersion: 1 })).status).toBe(400);
    expect((await apiJson('PATCH', `/api/v1/money/accounts/${bank2.id}`, owner.accessToken, { expectedVersion: 1, status: 'ARCHIVED' })).status).toBe(400);
    expect((await apiJson('PATCH', `/api/v1/money/accounts/${bank2.id}`, owner.accessToken, { expectedVersion: 1, isDrawer: 'no' })).status).toBe(400);
    expect((await apiJson('PATCH', `/api/v1/money/accounts/${bank2.id}`, owner.accessToken, { expectedVersion: 1, name: 'Edge Bank' })).status).toBe(409);
    expect(
      (
        await apiJson('PATCH', `/api/v1/money/accounts/${bank.id}`, owner.accessToken, {
          expectedVersion: 1,
          holderName: null,
          reference: null,
        })
      ).status,
    ).toBe(200);

    // --- 8b. Query param validation across accounts, statements, daily-cash & dated lists ---
    expect((await apiJson('GET', '/api/v1/money/accounts?foo=1', owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', '/api/v1/money/accounts?asOf=2026-10-01&asOf=2026-10-02', owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', '/api/v1/money/accounts?includeInactive=maybe', owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', '/api/v1/money/accounts?includeInactive=false', owner.accessToken)).status).toBe(200);

    expect((await apiJson('GET', `/api/v1/money/accounts/${bank.id}/statement?kind=ALL&kind=SALE`, owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', `/api/v1/money/accounts/${bank.id}/statement?search=${'x'.repeat(81)}`, owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', `/api/v1/money/accounts/${bank.id}/statement?search=%20%20`, owner.accessToken)).status).toBe(200);
    expect((await apiJson('GET', `/api/v1/money/accounts/${bank.id}/statement?limit=abc`, owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', `/api/v1/money/accounts/${bank.id}/statement?limit=0`, owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', `/api/v1/money/accounts/${bank.id}/statement?limit=201`, owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', `/api/v1/money/accounts/${bank.id}/statement?cursor=bad`, owner.accessToken)).status).toBe(400);

    expect((await apiJson('GET', '/api/v1/money/daily-cash?foo=1', owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', '/api/v1/money/daily-cash?limit=1&limit=2', owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', '/api/v1/money/daily-cash?limit=abc', owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', '/api/v1/money/daily-cash?limit=0', owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', '/api/v1/money/daily-cash?cursor=bad', owner.accessToken)).status).toBe(400);

    expect((await apiJson('GET', '/api/v1/money/movements?limit=1&limit=2', owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', '/api/v1/money/movements?fromDate=2026-10-20&toDate=2026-10-10', owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', '/api/v1/money/movements?limit=abc', owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', '/api/v1/money/movements?limit=201', owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', '/api/v1/customer-payments?partyId=bad', owner.accessToken)).status).toBe(400);

    // --- 8c. Transfer validation & CASH:MAIN shorthand resolution ---
    expect((await apiJson('POST', '/api/v1/money/movements', owner.accessToken, {
      kind: 'OTHER', fromAccountCode: `BANK:${bank.id}`, toAccountCode: 'CASH:MAIN', amountMinor: 100, businessDate: '2026-10-05', operationId: generateUlid(),
    })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/money/movements', owner.accessToken, {
      kind: 'TRANSFER', fromAccountCode: '', toAccountCode: 'CASH:MAIN', amountMinor: 100, businessDate: '2026-10-05', operationId: generateUlid(),
    })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/money/movements', owner.accessToken, {
      kind: 'TRANSFER', fromAccountCode: 'INVALID', toAccountCode: 'CASH:MAIN', amountMinor: 100, businessDate: '2026-10-05', operationId: generateUlid(),
    })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/money/movements', owner.accessToken, {
      kind: 'TRANSFER', fromAccountCode: 'BANK:MAIN', toAccountCode: 'CASH:MAIN', amountMinor: 100, businessDate: '2026-10-05', operationId: generateUlid(),
    })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/money/movements', owner.accessToken, {
      kind: 'TRANSFER', fromAccountCode: 'BANK:not-ulid', toAccountCode: 'CASH:MAIN', amountMinor: 100, businessDate: '2026-10-05', operationId: generateUlid(),
    })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/money/movements', owner.accessToken, {
      kind: 'TRANSFER', fromAccountCode: `LOAN:${loan.id}`, toAccountCode: 'CASH:MAIN', amountMinor: 100, businessDate: '2026-10-05', operationId: generateUlid(),
    })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/money/movements', owner.accessToken, {
      kind: 'TRANSFER', fromAccountCode: `BANK:${bank.id}`, toAccountCode: `BANK:${bank.id}`, amountMinor: 100, businessDate: '2026-10-05', operationId: generateUlid(),
    })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/money/movements', owner.accessToken, {
      kind: 'TRANSFER', fromAccountCode: `BANK:${bank.id}`, toAccountCode: 'CASH:MAIN', amountMinor: 0, businessDate: '2026-10-05', operationId: generateUlid(),
    })).status).toBe(400);

    // Valid CASH:MAIN shorthand transfer + header-vs-body operationId mismatch -> 400
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/money/movements',
          owner.accessToken,
          {
            kind: 'TRANSFER',
            fromAccountCode: `BANK:${bank.id}`,
            toAccountCode: 'CASH:MAIN',
            amountMinor: 10_000,
            businessDate: '2026-10-05',
            operationId: generateUlid(),
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await apiJson('POST', '/api/v1/money/movements', owner.accessToken, {
          kind: 'TRANSFER',
          fromAccountCode: `BANK:${bank.id}`,
          toAccountCode: 'CASH:MAIN',
          amountMinor: 10_000,
          businessDate: '2026-10-05',
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(201);

    // --- 8d. Cash day start with BANK counterpart + LOAN counterpart 400 + header-only Idempotency-Key ---
    expect((await setSetting(owner.accessToken, 'cash_session_enabled', 'on')).status).toBe(200);
    const day = (await apiJson<{ businessDate: string }>('GET', '/api/v1/money/day', owner.accessToken)).json;

    // Missing both Idempotency-Key header & operationId body -> 400
    expect(
      (
        await apiJson('POST', '/api/v1/money/day/start', owner.accessToken, {
          businessDate: day.businessDate,
          openingAmountMinor: 10_000,
        })
      ).status,
    ).toBe(400);
    // LOAN counterpart -> 400
    expect(
      (
        await apiJson('POST', '/api/v1/money/day/start', owner.accessToken, {
          businessDate: day.businessDate,
          openingAmountMinor: 20_000,
          counterpartAccountCode: `LOAN:${loan.id}`,
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(400);
    // BANK counterpart transfers 15,000 from bank into drawer on day start (using Idempotency-Key header only)
    const startWithBank = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/money/day/start',
      owner.accessToken,
      {
        businessDate: day.businessDate,
        openingAmountMinor: 25_000,
        counterpartAccountCode: `BANK:${bank.id}`,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(startWithBank.status).toBe(201);

    // Post cash customer receipt on open session, then close session and verify voiding cash receipt while closed -> 409 CASH_SESSION_CLOSED
    const cashPayOp = generateUlid();
    const cashPayBody = {
      customerPartyId: cust1.id,
      accountCode: `CASH:${drawer.id}`,
      amountMinor: 5_000,
    };
    const cashPay = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/customer-payments',
      owner.accessToken,
      cashPayBody,
      { 'Idempotency-Key': cashPayOp },
    );
    expect(cashPay.status).toBe(201);
    // Idempotent replay + payload mismatch on customer-payments
    const cashPayReplay = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/customer-payments',
      owner.accessToken,
      cashPayBody,
      { 'Idempotency-Key': cashPayOp },
    );
    expect(cashPayReplay.status).toBe(201);
    expect(cashPayReplay.json.data.id).toBe(cashPay.json.data.id);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/customer-payments',
          owner.accessToken,
          { ...cashPayBody, amountMinor: 9_999 },
          { 'Idempotency-Key': cashPayOp },
        )
      ).status,
    ).toBe(409);

    // Close day using Idempotency-Key header only
    expect(
      (
        await apiJson(
          'POST',
          `/api/v1/money/day/${startWithBank.json.data.id}/close`,
          owner.accessToken,
          { countedClosingMinor: 30_000 },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(200);

    // Voiding cash receipt dated on closed session -> 409 CASH_SESSION_CLOSED
    expect(
      (
        await apiJson('POST', `/api/v1/customer-payments/${cashPay.json.data.id}/void`, owner.accessToken, {
          expectedVersion: 1,
          reason: 'Cannot void on closed cash day',
        })
      ).status,
    ).toBe(409);

    // Reopen with empty reason -> 400
    expect(
      (
        await apiJson('POST', `/api/v1/money/day/${startWithBank.json.data.id}/reopen`, owner.accessToken, {
          reason: '   ',
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(400);

    // --- 8e. Counter payment validation & saleIds/supplier idempotency edge branches ---
    expect((await apiJson('POST', '/api/v1/customer-payments', owner.accessToken, {
      customerPartyId: cust1.id, accountCode: `LOAN:${loan.id}`, amountMinor: 100,
    }, { 'Idempotency-Key': generateUlid() })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/customer-payments', owner.accessToken, {
      customerPartyId: cust1.id, accountCode: `BANK:${bank.id}`, amountMinor: 100, saleIds: 'not-array',
    }, { 'Idempotency-Key': generateUlid() })).status).toBe(400);
    const dupSaleId = generateUlid();
    expect((await apiJson('POST', '/api/v1/customer-payments', owner.accessToken, {
      customerPartyId: cust1.id, accountCode: `BANK:${bank.id}`, amountMinor: 100, saleIds: [dupSaleId, dupSaleId],
    }, { 'Idempotency-Key': generateUlid() })).status).toBe(400);
    // Unknown saleId -> 404
    expect((await apiJson('POST', '/api/v1/customer-payments', owner.accessToken, {
      customerPartyId: cust1.id, accountCode: `BANK:${bank.id}`, amountMinor: 100, saleIds: [generateUlid()],
    }, { 'Idempotency-Key': generateUlid() })).status).toBe(404);

    // Sale belonging to cust2 cannot be settled by cust1 -> 409
    const otherSaleId = generateUlid();
    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(owner.tenantId));
    await runInDurableObject(stub, (instance: TenantDO) => {
      const sql = (instance as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
      sql.exec(
        `INSERT INTO sales (id, invoice_no, business_date, customer_id, subtotal_minor, paid_minor, due_minor, status, created_at)
         VALUES (?, 'SL-OTHER-1', '2026-10-05', ?, 5000, 0, 5000, 'POSTED', ?)`,
        otherSaleId,
        cust2.id,
        new Date().toISOString(),
      );
    });
    expect((await apiJson('POST', '/api/v1/customer-payments', owner.accessToken, {
      customerPartyId: cust1.id, accountCode: `BANK:${bank.id}`, amountMinor: 1000, saleIds: [otherSaleId],
    }, { 'Idempotency-Key': generateUlid() })).status).toBe(404);

    // Supplier payment LOAN 400, purchaseId ULID validation, default businessDate, idempotency replay/mismatch, void invalid/404/version conflict
    expect((await apiJson('POST', '/api/v1/suppliers/payments', owner.accessToken, {
      supplierPartyId: supp.id, accountCode: `LOAN:${loan.id}`, amountMinor: 100,
    }, { 'Idempotency-Key': generateUlid() })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/suppliers/payments', owner.accessToken, {
      supplierPartyId: supp.id, accountCode: `BANK:${bank.id}`, amountMinor: 100, purchaseId: 'bad-ulid',
    }, { 'Idempotency-Key': generateUlid() })).status).toBe(400);

    // Explicit non-null purchaseId fails closed 404 until Phase 5 purchases table exists (P1-6)
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/suppliers/payments',
          owner.accessToken,
          { supplierPartyId: supp.id, accountCode: `BANK:${bank.id}`, amountMinor: 10_000, purchaseId: generateUlid() },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(404);

    const spOp = generateUlid();
    const spBody = {
      supplierPartyId: supp.id,
      accountCode: `BANK:${bank.id}`,
      amountMinor: 10_000,
      purchaseId: null,
      note: 'Line 1\nLine 2 multiline note',
    };
    const sp1 = await apiJson<{ data: { id: string; note: string } }>(
      'POST',
      '/api/v1/suppliers/payments',
      owner.accessToken,
      spBody,
      { 'Idempotency-Key': spOp },
    );
    expect(sp1.status).toBe(201);
    expect(sp1.json.data.note).toBe('Line 1\nLine 2 multiline note');
    const spReplay = await apiJson<{ data: { id: string } }>('POST', '/api/v1/suppliers/payments', owner.accessToken, spBody, {
      'Idempotency-Key': spOp,
    });
    expect(spReplay.status).toBe(201);
    expect(spReplay.json.data.id).toBe(sp1.json.data.id);
    expect(
      (await apiJson('POST', '/api/v1/suppliers/payments', owner.accessToken, { ...spBody, amountMinor: 20_000 }, { 'Idempotency-Key': spOp })).status,
    ).toBe(409);

    // Invalid ULID / 404 / version conflict on void endpoints
    expect((await apiJson('POST', '/api/v1/customer-payments/bad-ulid/void', owner.accessToken, { expectedVersion: 1, reason: 'x' })).status).toBe(400);
    expect((await apiJson('POST', `/api/v1/customer-payments/${generateUlid()}/void`, owner.accessToken, { expectedVersion: 1, reason: 'x' })).status).toBe(404);
    expect((await apiJson('POST', '/api/v1/suppliers/payments/bad-ulid/void', owner.accessToken, { expectedVersion: 1, reason: 'x' })).status).toBe(400);
    expect((await apiJson('POST', `/api/v1/suppliers/payments/${generateUlid()}/void`, owner.accessToken, { expectedVersion: 1, reason: 'x' })).status).toBe(404);
    expect((await apiJson('POST', `/api/v1/suppliers/payments/${sp1.json.data.id}/void`, owner.accessToken, { expectedVersion: 99, reason: 'x' })).status).toBe(409);

    await assertTrialBalanceZero(owner.tenantId);
  });

  it('9. Adversarial hardening (P1-1..P1-6 & P2-1..P2-5): live cashSessionApi + OWNER_CURRENT_ACCOUNT, sole drawer, closed-history immutability, non-disclosing 403, saleIds, INVALID_CURSOR, 413 & v5->v6 migration', async () => {
    const owner = await signupOwner('Hardened Finance Co');
    expect((await setSetting(owner.accessToken, 'cash_session_enabled', 'on')).status).toBe(200);

    // 9a. Live frontend cashSessionApi + resolveConnectedCashSessionEligibility + OWNER_CURRENT_ACCOUNT (P1-1, P2-5)
    const liveAccounts = await withLiveWorkerFetch(() => fetchCashAccounts(owner.accessToken));
    expect(liveAccounts.length).toBe(1);
    const mainDrawer = liveAccounts[0];

    const liveDayBefore = await withLiveWorkerFetch(() => fetchCashDay(owner.accessToken));
    expect(liveDayBefore.enabled).toBe(true);
    expect(liveDayBefore.todaySession).toBeNull();

    const today = liveDayBefore.businessDate as string;
    const yesterday = shiftIsoDate(today, -1);
    const tomorrow = shiftIsoDate(today, 1);

    // Future-dated cash session start rejected 400 (P1-4)
    expect(
      (
        await apiJson('POST', '/api/v1/money/day/start', owner.accessToken, {
          businessDate: tomorrow,
          openingAmountMinor: 0,
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(400);

    const sessionSnapshot = {
      status: 'authenticated',
      locked: false,
      tenantId: owner.tenantId,
      userId: owner.userId,
      epoch: 1,
      accessToken: owner.accessToken,
      permissions: ['cash.account.view', 'cash.daily.view', 'cash.session.start', 'cash.session.close'],
    };
    const sessionReader = {
      getSnapshot: () => sessionSnapshot,
      subscribe: () => () => undefined,
      revalidateAccess: () => Promise.resolve(undefined),
    };

    // Connected counter eligibility refuses before today's cash session is started
    await expect(
      withLiveWorkerFetch(() => resolveConnectedCashSessionEligibility(sessionReader, mainDrawer.id as string)),
    ).rejects.toThrow(/Start an eligible Cash Day/i);

    // Start yesterday via live startCashDay with OWNER_CURRENT_ACCOUNT top-up (+75,000 -> OWNER_CAPITAL) (P1-1)
    const yStartLive = await withLiveWorkerFetch(() =>
      startCashDay(owner.accessToken, {
        businessDate: yesterday,
        openingAmountMinor: 75_000,
        counterpartAccountCode: 'OWNER_CURRENT_ACCOUNT',
        note: 'Owner injected float\nLine 2',
        operationId: generateUlid(),
      }),
    );
    expect(yStartLive.status).toBe('OPEN');
    expect(yStartLive.openingAmountMinor).toBe(75_000);

    // Close & reopen & re-close yesterday via live closeCashDay / reopenCashDay / fetchCashHistory
    const yCloseOp = generateUlid();
    const yClosedLive = await withLiveWorkerFetch(() =>
      closeCashDay(owner.accessToken, yStartLive.id as string, {
        countedClosingMinor: 75_000,
        reason: null,
        operationId: yCloseOp,
      }),
    );
    expect(yClosedLive.status).toBe('CLOSED');

    const yReopenOp = generateUlid();
    const yReopenedLive = await withLiveWorkerFetch(() =>
      reopenCashDay(owner.accessToken, yStartLive.id as string, {
        reason: 'Verify live reopen',
        operationId: yReopenOp,
      }),
    );
    expect(yReopenedLive.status).toBe('OPEN');

    await withLiveWorkerFetch(() =>
      closeCashDay(owner.accessToken, yStartLive.id as string, {
        countedClosingMinor: 75_000,
        reason: null,
        operationId: generateUlid(),
      }),
    );

    // Backdated start before yesterday (2 days ago) rejected 409 BACKDATED_SESSION_CONFLICT (P1-4)
    const backdated = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/money/day/start',
      owner.accessToken,
      {
        businessDate: shiftIsoDate(today, -2),
        openingAmountMinor: 75_000,
        operationId: generateUlid(),
      },
    );
    expect(backdated.status).toBe(409);
    expect(backdated.json.error.code).toBe('BACKDATED_SESSION_CONFLICT');

    // Start today via live startCashDay with OWNER_CURRENT_ACCOUNT withdrawal (-25,000 -> OWNER_DRAWINGS) (P1-1)
    const tStartLive = await withLiveWorkerFetch(() =>
      startCashDay(owner.accessToken, {
        businessDate: today,
        openingAmountMinor: 50_000,
        counterpartAccountCode: 'OWNER_CURRENT_ACCOUNT',
        note: 'Owner withdrew 250 BDT',
        operationId: generateUlid(),
      }),
    );
    expect(tStartLive.status).toBe('OPEN');
    expect(tStartLive.previousClosingMinor).toBe(75_000);

    // Connected counter eligibility returns mode='OPEN' with matching sessionId when today's session is OPEN!
    const eligOpen = await withLiveWorkerFetch(() =>
      resolveConnectedCashSessionEligibility(sessionReader, mainDrawer.id as string),
    );
    expect(eligOpen.mode).toBe('OPEN');
    expect(eligOpen.sessionId).toBe(tStartLive.id);

    // Cross-session Idempotency-Key reuse on close returns 409 IDEMPOTENCY_KEY_REUSED (P2-3)
    expect(
      (
        await apiJson('POST', `/api/v1/money/day/${tStartLive.id}/close`, owner.accessToken, {
          countedClosingMinor: 50_000,
          operationId: yCloseOp,
        })
      ).status,
    ).toBe(409);

    // Close today cleanly, then verify cross-session reopen Idempotency-Key reuse -> 409 (P2-3)
    await withLiveWorkerFetch(() =>
      closeCashDay(owner.accessToken, tStartLive.id as string, {
        countedClosingMinor: 50_000,
        reason: null,
        operationId: generateUlid(),
      }),
    );
    expect(
      (
        await apiJson('POST', `/api/v1/money/day/${tStartLive.id}/reopen`, owner.accessToken, {
          reason: 'Reused key across sessions',
          operationId: yReopenOp,
        })
      ).status,
    ).toBe(409);

    const liveHist = await withLiveWorkerFetch(() => fetchCashHistory(owner.accessToken));
    expect(liveHist.rows.length).toBe(2);

    // 9b. Sole cash drawer destruction prevented + closed-history immutability after drawer switch & OFF (P1-2, P1-4)
    const bank = (
      await createMoneyAccount(owner.accessToken, {
        name: 'Hardened Bank',
        type: 'BANK',
        openingAmountMinor: 100_000,
        openingDate: '2026-10-01',
      })
    ).json.data;
    const cash2 = (
      await createMoneyAccount(owner.accessToken, {
        name: 'Register B',
        type: 'CASH',
        isDrawer: false,
      })
    ).json.data;

    // Cannot deactivate current active drawer even when >=2 CASH accounts exist -> 409 SOLE_CASH_DRAWER (P1-2)
    const deactDrawer = await apiJson<{ error: { code: string } }>(
      'PATCH',
      `/api/v1/money/accounts/${mainDrawer.id}`,
      owner.accessToken,
      { expectedVersion: 1, status: 'INACTIVE' },
    );
    expect(deactDrawer.status).toBe(409);
    expect(deactDrawer.json.error.code).toBe('SOLE_CASH_DRAWER');

    // Cannot set isDrawer: true together with status: 'INACTIVE' -> 400 (P1-2)
    expect(
      (
        await apiJson('PATCH', `/api/v1/money/accounts/${cash2.id}`, owner.accessToken, {
          expectedVersion: 1,
          status: 'INACTIVE',
          isDrawer: true,
        })
      ).status,
    ).toBe(400);

    // Switch drawer to Register B, then verify old Main Cash closed session CANNOT be reopened (409 NOT_ACTIVE_DRAWER)
    // AND closed counted date on old Main Cash STILL blocks cash transfers even after switch & setting OFF! (P1-4)
    expect(
      (
        await apiJson('PATCH', `/api/v1/money/accounts/${cash2.id}`, owner.accessToken, {
          expectedVersion: 1,
          isDrawer: true,
        })
      ).status,
    ).toBe(200);

    const reopenOldDrawer = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/money/day/${tStartLive.id}/reopen`,
      owner.accessToken,
      { reason: 'Old drawer reopen attempt', operationId: generateUlid() },
    );
    expect(reopenOldDrawer.status).toBe(409);
    expect(reopenOldDrawer.json.error.code).toBe('NOT_ACTIVE_DRAWER');

    // Turn cash_session_enabled OFF and try posting to mainDrawer on closed date `today` -> STILL 409 CASH_SESSION_CLOSED!
    expect((await setSetting(owner.accessToken, 'cash_session_enabled', 'off')).status).toBe(200);
    const mutateClosedAfterOff = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/money/movements',
      owner.accessToken,
      {
        kind: 'TRANSFER',
        fromAccountCode: `CASH:${mainDrawer.id}`,
        toAccountCode: `BANK:${bank.id}`,
        amountMinor: 5_000,
        businessDate: today,
        operationId: generateUlid(),
      },
    );
    expect(mutateClosedAfterOff.status).toBe(409);
    expect(mutateClosedAfterOff.json.error.code).toBe('CASH_SESSION_CLOSED');

    // 9c. RBAC non-disclosing 403, canReopenToday perm check, list visibility filtering & counterpart RBAC (P1-5, P2-1, NEW-P1-1, NEW-P1-2, NEW-P2-1)
    expect((await setSetting(owner.accessToken, 'cash_session_enabled', 'on')).status).toBe(200);
    // Starting Register B on `today` using already-CLOSED `mainDrawer` as CASH counterpart MUST fail 409 CASH_SESSION_CLOSED (NEW-P1-2)
    const startWithClosedCashCp = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/money/day/start',
      owner.accessToken,
      {
        businessDate: today,
        openingAmountMinor: 5_000,
        counterpartAccountCode: `CASH:${mainDrawer.id}`,
        operationId: generateUlid(),
      },
    );
    expect(startWithClosedCashCp.status).toBe(409);
    expect(startWithClosedCashCp.json.error.code).toBe('CASH_SESSION_CLOSED');

    // Start & close today on Register B so we can test canReopenToday for cashCloser without cash.session.start
    const regBSess = (
      await apiJson<{ data: { id: string } }>('POST', '/api/v1/money/day/start', owner.accessToken, {
        businessDate: today,
        openingAmountMinor: 0,
        operationId: generateUlid(),
      })
    ).json.data;
    expect(
      (
        await apiJson('POST', `/api/v1/money/day/${regBSess.id}/close`, owner.accessToken, {
          countedClosingMinor: 0,
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(200);

    const ownerDay = (await apiJson<{ canReopenToday: boolean }>('GET', '/api/v1/money/day', owner.accessToken)).json;
    expect(ownerDay.canReopenToday).toBe(true);

    const closerNoStart = await createCustomRoleAndStaff(
      owner.accessToken,
      'Closer Only',
      ['cash.daily.view', 'cash.session.close'],
      'Closer Only Staff',
    );
    const closerDay = (await apiJson<{ canReopenToday: boolean }>('GET', '/api/v1/money/day', closerNoStart.accessToken))
      .json;
    expect(closerDay.canReopenToday).toBe(false);

    const cashOnlyOp = await createCustomRoleAndStaff(
      owner.accessToken,
      'Cash Counter Op',
      [
        'cash.account.view',
        'cash.daily.view',
        'cash.session.start',
        'money.movement.create',
        'sale.payment.record',
        'party.customer.view',
        'purchase.payment.record',
        'party.supplier.view',
      ],
      'Cash Only Staff',
    );

    const cust = await createParty(owner.accessToken, 'CUSTOMER', 'Hardened Cust');
    const supp = await createParty(owner.accessToken, 'SUPPLIER', 'Hardened Supp');

    // Create an INACTIVE confidential BANK account to prove cross-prefix CASH:<bankId> never leaks name/status/type (NEW-P1-1)
    const secretBank = (
      await createMoneyAccount(owner.accessToken, { name: 'Secret Vault Bank', type: 'BANK' })
    ).json.data;
    expect(
      (
        await apiJson('PATCH', `/api/v1/money/accounts/${secretBank.id}`, owner.accessToken, {
          expectedVersion: 1,
          status: 'INACTIVE',
        })
      ).status,
    ).toBe(200);

    // Owner creates a BANK customer payment, BANK supplier payment, and CASH->BANK transfer
    const bankCustPay = (
      await apiJson<{ data: { id: string } }>(
        'POST',
        '/api/v1/customer-payments',
        owner.accessToken,
        { customerPartyId: cust.id, accountCode: `BANK:${bank.id}`, amountMinor: 10_000, businessDate: '2026-10-05' },
        { 'Idempotency-Key': generateUlid() },
      )
    ).json.data;
    const bankSuppPay = (
      await apiJson<{ data: { id: string } }>(
        'POST',
        '/api/v1/suppliers/payments',
        owner.accessToken,
        { supplierPartyId: supp.id, accountCode: `BANK:${bank.id}`, amountMinor: 10_000, businessDate: '2026-10-05' },
        { 'Idempotency-Key': generateUlid() },
      )
    ).json.data;
    expect(
      (
        await apiJson('POST', '/api/v1/money/movements', owner.accessToken, {
          kind: 'TRANSFER',
          fromAccountCode: `BANK:${bank.id}`,
          toAccountCode: `CASH:${mainDrawer.id}`,
          amountMinor: 5_000,
          businessDate: '2026-10-05',
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(201);

    // Cash-only operator CANNOT see BANK payments or Cash<->Bank movements in list endpoints! (P1-5)
    expect((await apiJson<{ data: unknown[] }>('GET', '/api/v1/customer-payments', cashOnlyOp.accessToken)).json.data.length).toBe(0);
    expect((await apiJson<{ data: unknown[] }>('GET', '/api/v1/suppliers/payments', cashOnlyOp.accessToken)).json.data.length).toBe(0);
    expect((await apiJson<{ data: unknown[] }>('GET', '/api/v1/money/movements', cashOnlyOp.accessToken)).json.data.length).toBe(0);

    // Non-disclosing 403 (with IDENTICAL error.code & error.message) for cash-only operator probing real vs fake IDs (P1-5, NEW-P1-1, NEW-P2-1)
    const ghostId = generateUlid();
    const stmtReal = await apiJson<{ error: { code: string; message: string } }>(
      'GET',
      `/api/v1/money/accounts/${bank.id}/statement`,
      cashOnlyOp.accessToken,
    );
    const stmtGhost = await apiJson<{ error: { code: string; message: string } }>(
      'GET',
      `/api/v1/money/accounts/${ghostId}/statement`,
      cashOnlyOp.accessToken,
    );
    expect(stmtReal.status).toBe(403);
    expect(stmtGhost.status).toBe(403);
    expect({ code: stmtReal.json.error.code, message: stmtReal.json.error.message }).toEqual({
      code: stmtGhost.json.error.code,
      message: stmtGhost.json.error.message,
    });

    // Cross-prefix probing with permitted CASH: prefix targeting active BANK, inactive secret BANK, and ghost ULID -> identical 403 (NEW-P1-1)
    const probeTargets = [bank.id, secretBank.id, ghostId];
    for (const targetId of probeTargets) {
      const cpProbe = await apiJson<{ error: { code: string; message: string } }>(
        'POST',
        '/api/v1/customer-payments',
        cashOnlyOp.accessToken,
        { customerPartyId: cust.id, accountCode: `CASH:${targetId}`, amountMinor: 100, businessDate: '2026-10-05' },
        { 'Idempotency-Key': generateUlid() },
      );
      expect(cpProbe.status).toBe(403);
      expect(cpProbe.json.error).toMatchObject({ code: 'FORBIDDEN', message: 'Money account access denied' });

      const spProbe = await apiJson<{ error: { code: string; message: string } }>(
        'POST',
        '/api/v1/suppliers/payments',
        cashOnlyOp.accessToken,
        { supplierPartyId: supp.id, accountCode: `CASH:${targetId}`, amountMinor: 100, businessDate: '2026-10-05' },
        { 'Idempotency-Key': generateUlid() },
      );
      expect(spProbe.status).toBe(403);
      expect(spProbe.json.error).toMatchObject({ code: 'FORBIDDEN', message: 'Money account access denied' });

      const mvProbe = await apiJson<{ error: { code: string; message: string } }>(
        'POST',
        '/api/v1/money/movements',
        cashOnlyOp.accessToken,
        {
          kind: 'TRANSFER',
          fromAccountCode: `CASH:${targetId}`,
          toAccountCode: `CASH:${cash2.id}`,
          amountMinor: 100,
          businessDate: '2026-10-05',
          operationId: generateUlid(),
        },
      );
      expect(mvProbe.status).toBe(403);
      expect(mvProbe.json.error).toMatchObject({ code: 'FORBIDDEN', message: 'Money account access denied' });
    }

    expect(
      (
        await apiJson('POST', '/api/v1/money/day/start', cashOnlyOp.accessToken, {
          businessDate: today,
          openingAmountMinor: 5_000,
          counterpartAccountCode: `BANK:${bank.id}`,
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiJson('POST', '/api/v1/money/movements', cashOnlyOp.accessToken, {
          kind: 'TRANSFER',
          fromAccountCode: `BANK:${ghostId}`,
          toAccountCode: `CASH:${cash2.id}`,
          amountMinor: 100,
          businessDate: '2026-10-05',
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/customer-payments',
          cashOnlyOp.accessToken,
          { customerPartyId: cust.id, accountCode: `BANK:${ghostId}`, amountMinor: 100, businessDate: '2026-10-05' },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/suppliers/payments',
          cashOnlyOp.accessToken,
          { supplierPartyId: supp.id, accountCode: `BANK:${ghostId}`, amountMinor: 100, businessDate: '2026-10-05' },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(403);
    // Voiding BANK payment with WRONG version still returns identical 403 to missing ID (never 409 VERSION_CONFLICT or message oracle!)
    const voidCustReal = await apiJson<{ error: { code: string; message: string } }>(
      'POST',
      `/api/v1/customer-payments/${bankCustPay.id}/void`,
      cashOnlyOp.accessToken,
      { expectedVersion: 99, reason: 'Probe version' },
    );
    const voidCustGhost = await apiJson<{ error: { code: string; message: string } }>(
      'POST',
      `/api/v1/customer-payments/${ghostId}/void`,
      cashOnlyOp.accessToken,
      { expectedVersion: 1, reason: 'Probe missing' },
    );
    expect(voidCustReal.status).toBe(403);
    expect(voidCustGhost.status).toBe(403);
    expect({ code: voidCustReal.json.error.code, message: voidCustReal.json.error.message }).toEqual({
      code: voidCustGhost.json.error.code,
      message: voidCustGhost.json.error.message,
    });

    const voidSuppReal = await apiJson<{ error: { code: string; message: string } }>(
      'POST',
      `/api/v1/suppliers/payments/${bankSuppPay.id}/void`,
      cashOnlyOp.accessToken,
      { expectedVersion: 99, reason: 'Probe version' },
    );
    const voidSuppGhost = await apiJson<{ error: { code: string; message: string } }>(
      'POST',
      `/api/v1/suppliers/payments/${ghostId}/void`,
      cashOnlyOp.accessToken,
      { expectedVersion: 1, reason: 'Probe missing' },
    );
    expect(voidSuppReal.status).toBe(403);
    expect(voidSuppGhost.status).toBe(403);
    expect({ code: voidSuppReal.json.error.code, message: voidSuppReal.json.error.message }).toEqual({
      code: voidSuppGhost.json.error.code,
      message: voidSuppGhost.json.error.message,
    });

    // 9d. Upfront saleIds validation: trailing invalid saleId & already-paid saleId rejected (P1-6)
    const unpaidSaleId = generateUlid();
    const paidSaleId = generateUlid();
    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(owner.tenantId));
    await runInDurableObject(stub, (instance: TenantDO) => {
      const sql = (instance as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
      const now = new Date().toISOString();
      sql.exec(
        `INSERT INTO sales (id, invoice_no, business_date, customer_id, subtotal_minor, paid_minor, due_minor, status, created_at)
         VALUES (?, 'SL-UNPAID', '2026-10-05', ?, 5000, 0, 5000, 'POSTED', ?)`,
        unpaidSaleId,
        cust.id,
        now,
      );
      sql.exec(
        `INSERT INTO sales (id, invoice_no, business_date, customer_id, subtotal_minor, paid_minor, due_minor, status, created_at)
         VALUES (?, 'SL-PAID', '2026-10-05', ?, 5000, 5000, 0, 'POSTED', ?)`,
        paidSaleId,
        cust.id,
        now,
      );
    });
    // Trailing invalid saleId must fail even when first sale exhausts amountMinor!
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/customer-payments',
          owner.accessToken,
          {
            customerPartyId: cust.id,
            accountCode: `BANK:${bank.id}`,
            amountMinor: 5_000,
            saleIds: [unpaidSaleId, generateUlid()],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(404);
    // Already-paid sale must fail 409 SALE_ALREADY_PAID
    const paidSaleRes = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/customer-payments',
      owner.accessToken,
      {
        customerPartyId: cust.id,
        accountCode: `BANK:${bank.id}`,
        amountMinor: 5_000,
        saleIds: [paidSaleId],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(paidSaleRes.status).toBe(409);
    expect(paidSaleRes.json.error.code).toBe('SALE_ALREADY_PAID');

    // 9e. INVALID_CURSOR (400) across ALL 5 paginated endpoints (P2-2) + 413 PAYLOAD_TOO_LARGE + cross-endpoint key isolation
    const unknownCursor = generateUlid();
    expect((await apiJson('GET', `/api/v1/money/accounts/${bank.id}/statement?cursor=${unknownCursor}`, owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', `/api/v1/money/daily-cash?cursor=${unknownCursor}`, owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', `/api/v1/money/movements?cursor=${unknownCursor}`, owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', `/api/v1/customer-payments?cursor=${unknownCursor}`, owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', `/api/v1/suppliers/payments?cursor=${unknownCursor}`, owner.accessToken)).status).toBe(400);

    // Cross-endpoint Idempotency-Key isolation: reusing the same ULID on /customer-payments and /suppliers/payments succeeds independently!
    const sharedKey = generateUlid();
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/customer-payments',
          owner.accessToken,
          { customerPartyId: cust.id, accountCode: `BANK:${bank.id}`, amountMinor: 1_000, businessDate: '2026-10-06' },
          { 'Idempotency-Key': sharedKey },
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/suppliers/payments',
          owner.accessToken,
          { supplierPartyId: supp.id, accountCode: `BANK:${bank.id}`, amountMinor: 1_000, businessDate: '2026-10-06' },
          { 'Idempotency-Key': sharedKey },
        )
      ).status,
    ).toBe(201);

    // 413 PAYLOAD_TOO_LARGE guard on Phase 4C route
    const hugeRes = await workerExports.default.fetch('https://hisabiq.local/api/v1/money/accounts', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${owner.accessToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': generateUlid(),
      },
      body: JSON.stringify({ name: 'Big', type: 'BANK', reference: 'X'.repeat(1_200_000) }),
    });
    expect(hugeRes.status).toBe(413);

    // 9f. Real v5 -> v6 Migration upgrade on a populated TenantDO DB with PRAGMA foreign_keys = ON (P2-5)
    const legacyStub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(`legacy-v5-${generateUlid()}`));
    const migResult = await runInDurableObject(legacyStub, (instance: TenantDO) => {
      const storage = (instance as unknown as { ctx: DurableObjectState }).ctx.storage;
      const sql = storage.sql;
      // TenantDO's constructor auto-applies v1..v6 on wake; wipe this disposable DO's tables first to simulate an existing v5 tenant.
      sql.exec('PRAGMA foreign_keys = OFF');
      const existingTables = sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")
        .toArray();
      for (const t of existingTables) {
        sql.exec(`DROP TABLE IF EXISTS "${t.name}"`);
      }
      sql.exec('PRAGMA foreign_keys = ON');
      // Apply v1..v5 only, populate a v5 money_accounts row + journal entry, then apply v6!
      for (const m of TENANT_MIGRATIONS.filter((m) => m.version <= 5)) {
        storage.transactionSync(() => {
          for (const stmt of m.statements) sql.exec(stmt);
          sql.exec(
            'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
            m.version,
            m.name,
            new Date().toISOString(),
          );
        });
      }
      const now = new Date().toISOString();
      sql.exec(
        "INSERT OR IGNORE INTO accounts_gl (code, name, kind, normal_side) VALUES ('CASH:MAIN', 'Main Cash', 'ASSET', 'DEBIT')",
      );
      sql.exec(
        "INSERT OR IGNORE INTO accounts_gl (code, name, kind, normal_side) VALUES ('OWNER_CAPITAL', 'Owner Capital', 'EQUITY', 'CREDIT')",
      );
      sql.exec(
        "INSERT INTO money_accounts (id, code, name, type, gl_account_code, is_default, status, created_at) VALUES (?, 'CASH:MAIN', 'Main Cash', 'CASH', 'CASH:MAIN', 1, 'ACTIVE', ?)",
        generateUlid(),
        now,
      );
      const legacyJeId = generateUlid();
      sql.exec(
        "INSERT INTO journal_entries (id, source_type, source_id, business_date, created_at) VALUES (?, 'LEGACY_OPENING', ?, '2026-10-01', ?)",
        legacyJeId,
        legacyJeId,
        now,
      );
      sql.exec(
        "INSERT INTO journal_lines (id, entry_id, account_code, amount_signed_minor) VALUES (?, ?, 'CASH:MAIN', 10000), (?, ?, 'OWNER_CAPITAL', -10000)",
        generateUlid(),
        legacyJeId,
        generateUlid(),
        legacyJeId,
      );
      // Now run v6 migration under PRAGMA foreign_keys = ON
      const v6 = TENANT_MIGRATIONS.find((m) => m.version === 6)!;
      storage.transactionSync(() => {
        for (const stmt of v6.statements) sql.exec(stmt);
        sql.exec(
          'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
          v6.version,
          v6.name,
          now,
        );
      });
      const migratedRow = sql
        .exec<{ name_norm: string; is_drawer: number; version: number }>(
          "SELECT name_norm, is_drawer, version FROM money_accounts WHERE gl_account_code = 'CASH:MAIN'",
        )
        .one();
      const fkCheck = sql.exec('PRAGMA foreign_key_check').toArray();
      const cashOverShort = sql
        .exec<{ code: string }>("SELECT code FROM accounts_gl WHERE code = 'CASH_OVER_SHORT'")
        .toArray();
      return { migratedRow, fkErrors: fkCheck.length, hasCashOverShort: cashOverShort.length === 1 };
    });
    expect(migResult.migratedRow).toEqual({ name_norm: 'main cash', is_drawer: 1, version: 1 });
    expect(migResult.fkErrors).toBe(0);
    expect(migResult.hasCashOverShort).toBe(true);

    await assertTrialBalanceZero(owner.tenantId);
  });
});
