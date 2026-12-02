import { env, exports } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  validateAuditLedgerQuery,
  validateDaybookQuery,
  validateExpenseCategoryCreateInput,
  validateExpenseCategoryUpdateInput,
  validateExpenseCreateInput,
  validateExpenseListQuery,
  validateExpenseSettleInput,
  validateExpenseVoidInput,
  validateGlobalSearchQuery,
} from '../src/domain/expenseOpsValidation.ts';
import { MAX_MONEY_MINOR } from '../src/domain/moneyValidation.ts';
import { generateUlid } from '../src/domain/ulid.ts';
import type { WorkerEnv } from '../src/env.ts';
import { TENANT_MIGRATIONS } from '../src/tenant/migrations.ts';
import type { TenantDO } from '../src/tenant/TenantDO.ts';
import {
  decodeAuditLedger,
  decodeDashboardSummaryEnvelope,
  decodeDaybook,
  decodeExpenseCategoryEnvelope,
  decodeExpenseCategoryListEnvelope,
  decodeExpenseDetailEnvelope,
  decodeExpenseList,
  decodeGlobalSearchEnvelope,
} from './liveFrontendDecoders.mjs';

const workerEnv = env as unknown as WorkerEnv;
const workerExports = exports as unknown as {
  default: { fetch(input: string | Request, init?: RequestInit): Promise<Response> };
};

let phoneSeq = 90000000;
function nextPhone(): string {
  phoneSeq += 1;
  return `019${String(phoneSeq).padStart(8, '0')}`;
}

async function apiJson<T>(
  method: string,
  path: string,
  accessToken?: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; json: T }> {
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
  return { status: res.status, json };
}

async function signupOwner(businessName: string): Promise<{
  tenantId: string;
  userId: string;
  accessToken: string;
  phone: string;
}> {
  const phone = nextPhone();
  const res = await apiJson<{
    data: { accessToken: string; tenant: { id: string }; user: { id: string } };
  }>('POST', '/api/v1/auth/signup', undefined, {
    fullName: `${businessName} Owner`,
    phone,
    businessName,
    password: 'OwnerPassword#2026!',
  });
  expect(res.status).toBe(201);
  return {
    tenantId: res.json.data.tenant.id,
    userId: res.json.data.user.id,
    accessToken: res.json.data.accessToken,
    phone,
  };
}

async function createCustomStaff(
  ownerToken: string,
  roleName: string,
  permissions: string[],
  displayName: string,
): Promise<{ userId: string; accessToken: string; phone: string }> {
  const roleRes = await apiJson<{ data: { id: string } }>('POST', '/api/v1/roles', ownerToken, {
    name: roleName,
    permissions,
  });
  expect(roleRes.status).toBe(201);
  const phone = nextPhone();
  const userRes = await apiJson<{ data: { id: string } }>('POST', '/api/v1/users', ownerToken, {
    displayName,
    phone,
    password: 'StaffPassword#2026!',
    roleId: roleRes.json.data.id,
  });
  expect(userRes.status).toBe(201);
  const loginRes = await apiJson<{ data: { accessToken: string } }>(
    'POST',
    '/api/v1/auth/login',
    undefined,
    {
      identifier: phone,
      password: 'StaffPassword#2026!',
    },
  );
  expect(loginRes.status).toBe(200);
  return {
    userId: userRes.json.data.id,
    accessToken: loginRes.json.data.accessToken,
    phone,
  };
}

async function setCashSessionEnabled(ownerToken: string, enabled: boolean): Promise<void> {
  const res = await apiJson<{ data: unknown }>('POST', '/api/v1/settings/value', ownerToken, {
    key: 'cash_session_enabled',
    value: enabled ? 'on' : 'off',
  });
  expect(res.status).toBe(200);
}

async function assertTrialBalanceZero(tenantId: string): Promise<void> {
  const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(tenantId));
  const sum = await runInDurableObject(stub, async (instance) => {
    const tdo = instance as unknown as TenantDO & {
      ctx: { storage: { sql: SqlStorage } };
    };
    const row = tdo.ctx.storage.sql
      .exec<{ s: number }>('SELECT COALESCE(SUM(amount_signed_minor), 0) AS s FROM journal_lines')
      .one();
    return row.s;
  });
  expect(sum).toBe(0);
}

async function readGlAccountBalance(tenantId: string, accountCode: string): Promise<number> {
  const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(tenantId));
  return runInDurableObject(stub, async (instance) => {
    const tdo = instance as unknown as TenantDO & {
      ctx: { storage: { sql: SqlStorage } };
    };
    return tdo.ctx.storage.sql
      .exec<{ bal: number }>(
        'SELECT COALESCE(SUM(amount_signed_minor), 0) AS bal FROM journal_lines WHERE account_code = ?',
        accountCode,
      )
      .one().bal;
  });
}

describe('Phase 6A: Expenses (MOD-012 / D07), Dashboard (MOD-015), Daybook, Audit Ledger & Global Search (MOD-016)', () => {
  it('verifies /api/v1/health phase 6 and migration 0009 schema', async () => {
    const health = await apiJson<{ data: { ok: boolean; runtime: string; phase: number } }>(
      'GET',
      '/api/v1/health',
    );
    expect(health.status).toBe(200);
    expect(health.json.data.ok).toBe(true);
    expect(health.json.data.runtime).toBe('cloudflare-workers');
    expect(health.json.data.phase).toBeGreaterThanOrEqual(6);
    expect(TENANT_MIGRATIONS.some((m) => m.version === 9 && m.name === '0009_expenses_and_ops')).toBe(true);
  });

  it('validates all expense & ops domain validators exhaustively (happy + boundary + error paths)', () => {
    const catId = generateUlid();
    const partyId = generateUlid();
    const bankId = generateUlid();

    // Category create
    expect(validateExpenseCategoryCreateInput({ name: '  Shop Rent ', nameBn: 'দোকান ভাড়া' })).toEqual({
      name: 'Shop Rent',
      nameBn: 'দোকান ভাড়া',
    });
    expect(() => validateExpenseCategoryCreateInput(null)).toThrow(/JSON object/i);
    expect(() => validateExpenseCategoryCreateInput({ name: 'X', extra: 1 })).toThrow(/Unknown field/i);
    expect(() => validateExpenseCategoryCreateInput({ name: '   ' })).toThrow(/1\.\.80/i);
    expect(() => validateExpenseCategoryCreateInput({ name: 'A'.repeat(81) })).toThrow(/1\.\.80/i);
    expect(() => validateExpenseCategoryCreateInput({ name: 'Ok', nameBn: 123 })).toThrow(/string/i);

    // Category update
    expect(validateExpenseCategoryUpdateInput({ expectedVersion: 1, name: 'Rent 2', status: 'ARCHIVED' })).toEqual({
      expectedVersion: 1,
      name: 'Rent 2',
      nameBn: undefined,
      status: 'ARCHIVED',
    });
    expect(() => validateExpenseCategoryUpdateInput({ expectedVersion: 0, name: 'X' })).toThrow(/expectedVersion/i);
    expect(() => validateExpenseCategoryUpdateInput({ expectedVersion: 1 })).toThrow(/At least one/i);
    expect(() => validateExpenseCategoryUpdateInput({ expectedVersion: 1, status: 'DELETED' })).toThrow(/ACTIVE or ARCHIVED/i);
    expect(() => validateExpenseCategoryUpdateInput({ expectedVersion: 1, name: 'X', bogus: true })).toThrow(/Unknown field/i);

    // Expense create
    const exp = validateExpenseCreateInput({
      categoryId: catId,
      title: 'Electricity Bill',
      totalMinor: 50_000,
      payeeName: 'DESCO',
      payeePartyId: partyId,
      referenceNo: 'BILL-01',
      businessDate: '2026-11-29',
      dueDate: '2026-12-05',
      notes: 'Nov bill',
      payments: [{ accountCode: `BANK:${bankId}`, amountMinor: 20_000 }],
    });
    expect(exp.totalMinor).toBe(50_000);
    expect(exp.payments).toHaveLength(1);

    expect(() => validateExpenseCreateInput({ categoryId: 'bad', title: 'T', totalMinor: 100 })).toThrow(/ULID/i);
    expect(() => validateExpenseCreateInput({ categoryId: catId, title: '', totalMinor: 100 })).toThrow(/1\.\.160/i);
    expect(() => validateExpenseCreateInput({ categoryId: catId, title: 'T', totalMinor: 0 })).toThrow(/safe integer/i);
    expect(() => validateExpenseCreateInput({ categoryId: catId, title: 'T', totalMinor: MAX_MONEY_MINOR + 1 })).toThrow(/safe integer/i);
    expect(() =>
      validateExpenseCreateInput({ categoryId: catId, title: 'T', totalMinor: 100, payeePartyId: 'not-ulid' }),
    ).toThrow(/ULID/i);
    expect(() =>
      validateExpenseCreateInput({ categoryId: catId, title: 'T', totalMinor: 100, businessDate: '2026-02-30' }),
    ).toThrow(/calendar date/i);
    expect(() =>
      validateExpenseCreateInput({
        categoryId: catId,
        title: 'T',
        totalMinor: 100,
        businessDate: '2026-11-29',
        dueDate: '2026-11-28',
      }),
    ).toThrow(/dueDate/i);
    expect(() =>
      validateExpenseCreateInput({
        categoryId: catId,
        title: 'T',
        totalMinor: 100,
        payments: [{ accountCode: `LOAN:${bankId}`, amountMinor: 50 }],
      }),
    ).toThrow(/Loan accounts cannot be used/i);
    expect(() =>
      validateExpenseCreateInput({
        categoryId: catId,
        title: 'T',
        totalMinor: 100,
        payments: [{ accountCode: `BANK:${bankId}`, amountMinor: 101 }],
      }),
    ).toThrow(/cannot exceed expense totalMinor/i);
    expect(() =>
      validateExpenseCreateInput({
        categoryId: catId,
        title: 'T',
        totalMinor: 100,
        payments: 'not-an-array',
      }),
    ).toThrow(/array/i);
    expect(() =>
      validateExpenseCreateInput({
        categoryId: catId,
        title: 'T',
        totalMinor: 100,
        payments: Array.from({ length: 11 }, () => ({ accountCode: `BANK:${bankId}`, amountMinor: 1 })),
      }),
    ).toThrow(/At most 10/i);

    // Expense list query
    expect(
      validateExpenseListQuery({
        search: 'rent',
        categoryId: catId,
        settlement: 'UNPAID',
        status: 'POSTED',
        fromDate: '2026-11-01',
        toDate: '2026-11-30',
        limit: '25',
      }),
    ).toMatchObject({ settlement: 'UNPAID', status: 'POSTED', limit: 25 });
    expect(() => validateExpenseListQuery({ fromDate: '2026-11-30', toDate: '2026-11-01' })).toThrow(/fromDate/i);
    expect(() => validateExpenseListQuery({ settlement: 'BOGUS' })).toThrow(/settlement/i);
    expect(() => validateExpenseListQuery({ status: 'BOGUS' })).toThrow(/status/i);
    expect(() => validateExpenseListQuery({ limit: '101' })).toThrow(/limit/i);
    expect(() => validateExpenseListQuery({ cursor: 'bad-cursor' })).toThrow(/cursor/i);

    // Expense settle
    expect(
      validateExpenseSettleInput({
        payments: [{ accountCode: `BANK:${bankId}`, amountMinor: 5000 }],
        note: 'settled',
      }).payments,
    ).toHaveLength(1);
    expect(() => validateExpenseSettleInput({ payments: [] })).toThrow(/1\.\.10/i);
    expect(() => validateExpenseSettleInput({ payments: [{ accountCode: `LOAN:${bankId}`, amountMinor: 50 }] })).toThrow(/Loan accounts cannot be used/i);

    // Expense void
    expect(validateExpenseVoidInput({ expectedVersion: 2, reason: 'Duplicate entry' })).toEqual({
      expectedVersion: 2,
      reason: 'Duplicate entry',
    });
    expect(() => validateExpenseVoidInput({ expectedVersion: 1, reason: '  ' })).toThrow(/reason/i);

    // Daybook, Audit Ledger & Global Search queries
    expect(validateDaybookQuery({ sourceType: 'expense', limit: '20' })).toMatchObject({
      sourceType: 'EXPENSE',
      limit: 20,
    });
    expect(() => validateDaybookQuery({ fromDate: '2026-12-01', toDate: '2026-11-01' })).toThrow(/fromDate/i);
    expect(validateAuditLedgerQuery({ eventType: 'EXPENSE_POSTED', actorId: partyId })).toMatchObject({
      eventType: 'EXPENSE_POSTED',
      actorId: partyId,
    });
    expect(() => validateAuditLedgerQuery({ actorId: 'not-ulid' })).toThrow(/actorId/i);
    expect(validateGlobalSearchQuery({ q: '  Rice ', limit: '5' })).toEqual({ q: 'Rice', limit: 5 });
    expect(() => validateGlobalSearchQuery({ q: '  ' })).toThrow(/q/i);
    expect(() => validateGlobalSearchQuery({ q: 'a', limit: '25' })).toThrow(/limit/i);
  });

  it('manages Expense Categories: 10 seeded EN/BN defaults, create, duplicate, rename, archive/unarchive, CAS conflict & system guard', async () => {
    const owner = await signupOwner('Cat Shop');

    const list1 = await apiJson<{
      data: Array<{ id: string; name: string; nameBn: string | null; isSystem: boolean; status: string; version: number }>;
    }>('GET', '/api/v1/expenses/categories', owner.accessToken);
    expect(list1.status).toBe(200);
    expect(list1.json.data).toHaveLength(10);
    expect(list1.json.data.every((c) => c.isSystem && c.status === 'ACTIVE')).toBe(true);

    const systemCat = list1.json.data[0];

    // System category cannot be archived
    const archiveSys = await apiJson<{ error: { code: string } }>(
      'PATCH',
      `/api/v1/expenses/categories/${systemCat.id}`,
      owner.accessToken,
      { expectedVersion: 1, status: 'ARCHIVED' },
    );
    expect(archiveSys.status).toBe(409);
    expect(archiveSys.json.error.code).toBe('SYSTEM_RESERVED');

    // Create custom category (with Bangla name)
    const created = await apiJson<{
      data: { id: string; name: string; nameBn: string | null; isSystem: boolean; status: string; version: number };
    }>('POST', '/api/v1/expenses/categories', owner.accessToken, {
      name: 'Generator Fuel',
      nameBn: 'জেনারেটর তেল',
    });
    expect(created.status).toBe(201);
    expect(created.json.data.isSystem).toBe(false);
    expect(created.json.data.nameBn).toBe('জেনারেটর তেল');

    // Case-insensitive duplicate rejected
    const dup = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/expenses/categories',
      owner.accessToken,
      { name: '  generator   fuel ' },
    );
    expect(dup.status).toBe(409);
    expect(dup.json.error.code).toBe('DUPLICATE_EXPENSE_CATEGORY');

    // Rename + CAS conflict
    const stale = await apiJson<{ error: { code: string } }>(
      'PATCH',
      `/api/v1/expenses/categories/${created.json.data.id}`,
      owner.accessToken,
      { expectedVersion: 99, name: 'Diesel Fuel' },
    );
    expect(stale.status).toBe(409);
    expect(stale.json.error.code).toBe('VERSION_CONFLICT');

    const renamed = await apiJson<{ data: { name: string; version: number; status: string } }>(
      'PATCH',
      `/api/v1/expenses/categories/${created.json.data.id}`,
      owner.accessToken,
      { expectedVersion: 1, name: 'Diesel Fuel', status: 'ARCHIVED' },
    );
    expect(renamed.status).toBe(200);
    expect(renamed.json.data.name).toBe('Diesel Fuel');
    expect(renamed.json.data.status).toBe('ARCHIVED');
    expect(renamed.json.data.version).toBe(2);

    // Default list hides archived; includeArchived=true shows it; invalid boolean returns 400
    const activeOnly = await apiJson<{ data: Array<{ id: string }> }>(
      'GET',
      '/api/v1/expenses/categories',
      owner.accessToken,
    );
    expect(activeOnly.json.data.some((c) => c.id === created.json.data.id)).toBe(false);

    const withArch = await apiJson<{ data: Array<{ id: string }> }>(
      'GET',
      '/api/v1/expenses/categories?includeArchived=true',
      owner.accessToken,
    );
    expect(withArch.json.data.some((c) => c.id === created.json.data.id)).toBe(true);

    const badBool = await apiJson<{ error: { code: string } }>(
      'GET',
      '/api/v1/expenses/categories?includeArchived=maybe',
      owner.accessToken,
    );
    expect(badBool.status).toBe(400);
    expect(badBool.json.error.code).toBe('VALIDATION_ERROR');

    // Archived category cannot be used for new expense
    const useArchived = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/expenses',
      owner.accessToken,
      { categoryId: created.json.data.id, title: 'Fuel', totalMinor: 10_000 },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(useArchived.status).toBe(409);
    expect(useArchived.json.error.code).toBe('EXPENSE_CATEGORY_ARCHIVED');
  });

  it('executes full MOD-012 / D07 Expense lifecycle: Paid, Unpaid (with Cash Session ON), Partial/Split, Settle Due, Void, Idempotency & Rollback', async () => {
    const owner = await signupOwner('Expense Ledger Traders');

    // Fetch default cash drawer + create a Bank and MFS account
    const acctList = await apiJson<{
      accounts: Array<{ id: string; type: string; isDrawer: boolean }>;
    }>('GET', '/api/v1/money/accounts', owner.accessToken);
    expect(acctList.status).toBe(200);
    const drawer = acctList.json.accounts.find((a) => a.type === 'CASH' && a.isDrawer)!;

    const bankRes = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/money/accounts',
      owner.accessToken,
      {
        name: 'DBBL Current',
        type: 'BANK',
        openingAmountMinor: 500_000,
        openingDate: '2026-10-01',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(bankRes.status).toBe(201);
    const bankId = bankRes.json.data.id;

    const mfsRes = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/money/accounts',
      owner.accessToken,
      {
        name: 'bKash Merchant',
        type: 'MFS',
        openingAmountMinor: 200_000,
        openingDate: '2026-10-01',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(mfsRes.status).toBe(201);
    const mfsId = mfsRes.json.data.id;

    const cats = await apiJson<{ data: Array<{ id: string; name: string }> }>(
      'GET',
      '/api/v1/expenses/categories',
      owner.accessToken,
    );
    const rentCat = cats.json.data.find((c) => c.name === 'Shop Rent')!;
    const utilCat = cats.json.data.find((c) => c.name === 'Electricity & Utilities')!;

    // Turn Cash Session ON without opening a session
    await setCashSessionEnabled(owner.accessToken, true);

    // 1. UNPAID expense (non-cash!) MUST succeed even with Cash Session ON and no open session
    const unpaidKey = generateUlid();
    const unpaidRes = await apiJson<{
      data: {
        id: string;
        number: string;
        settlementStatus: string;
        totalMinor: number;
        paidMinor: number;
        dueMinor: number;
        version: number;
        payments: unknown[];
      };
    }>(
      'POST',
      '/api/v1/expenses',
      owner.accessToken,
      {
        categoryId: rentCat.id,
        title: 'দোকান ভাড়া নভেম্বর',
        payeeName: 'Landlord Karim',
        totalMinor: 100_000,
        referenceNo: 'RENT-NOV',
        payments: [],
      },
      { 'Idempotency-Key': unpaidKey },
    );
    expect(unpaidRes.status).toBe(201);
    expect(unpaidRes.json.data.settlementStatus).toBe('UNPAID');
    expect(unpaidRes.json.data.paidMinor).toBe(0);
    expect(unpaidRes.json.data.dueMinor).toBe(100_000);
    expect(unpaidRes.json.data.payments).toHaveLength(0);
    expect(await readGlAccountBalance(owner.tenantId, 'EXPENSE_PAYABLE')).toBe(-100_000);
    await assertTrialBalanceZero(owner.tenantId);

    // Idempotency replay returns same expense without duplicating rows
    const replayRes = await apiJson<{ data: { id: string; number: string } }>(
      'POST',
      '/api/v1/expenses',
      owner.accessToken,
      {
        categoryId: rentCat.id,
        title: 'দোকান ভাড়া নভেম্বর',
        payeeName: 'Landlord Karim',
        totalMinor: 100_000,
        referenceNo: 'RENT-NOV',
        payments: [],
      },
      { 'Idempotency-Key': unpaidKey },
    );
    expect(replayRes.status).toBe(201);
    expect(replayRes.json.data.id).toBe(unpaidRes.json.data.id);

    // Same key + different payload -> 409 IDEMPOTENCY_CONFLICT
    const mismatchRes = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/expenses',
      owner.accessToken,
      {
        categoryId: rentCat.id,
        title: 'Different Rent',
        totalMinor: 90_000,
        payments: [],
      },
      { 'Idempotency-Key': unpaidKey },
    );
    expect(mismatchRes.status).toBe(409);
    expect(mismatchRes.json.error.code).toBe('IDEMPOTENCY_KEY_REUSED');

    // 2. Cash expense while Cash Session ON and closed -> blocked (409)
    const cashBlocked = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/expenses',
      owner.accessToken,
      {
        categoryId: utilCat.id,
        title: 'Water Bill',
        totalMinor: 15_000,
        payments: [{ accountCode: `CASH:${drawer.id}`, amountMinor: 15_000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(cashBlocked.status).toBe(409);

    // 3. Open Cash Session, then post Partial Split (Cash + Bank + MFS) expense
    const dayStatus = await apiJson<{ businessDate: string }>('GET', '/api/v1/money/day', owner.accessToken);
    expect(dayStatus.status).toBe(200);
    const openSession = await apiJson<{ data: unknown }>('POST', '/api/v1/money/day/start', owner.accessToken, {
      businessDate: dayStatus.json.businessDate,
      openingAmountMinor: 0,
      operationId: generateUlid(),
    });
    expect(openSession.status, JSON.stringify(openSession.json)).toBe(201);

    const splitRes = await apiJson<{
      data: {
        id: string;
        settlementStatus: string;
        totalMinor: number;
        paidMinor: number;
        dueMinor: number;
        version: number;
        payments: Array<{ accountCode: string; amountMinor: number; isInitial: boolean }>;
      };
    }>(
      'POST',
      '/api/v1/expenses',
      owner.accessToken,
      {
        categoryId: utilCat.id,
        title: 'WASA_100% Utility Bill',
        totalMinor: 60_000,
        payments: [
          { accountCode: `CASH:${drawer.id}`, amountMinor: 10_000 },
          { accountCode: `BANK:${bankId}`, amountMinor: 20_000 },
          { accountCode: `BANK:${mfsId}`, amountMinor: 10_000 },
        ],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(splitRes.status).toBe(201);
    expect(splitRes.json.data.settlementStatus).toBe('PARTIAL');
    expect(splitRes.json.data.paidMinor).toBe(40_000);
    expect(splitRes.json.data.dueMinor).toBe(20_000);
    expect(splitRes.json.data.payments).toHaveLength(3);
    expect(await readGlAccountBalance(owner.tenantId, 'EXPENSE_PAYABLE')).toBe(-120_000);
    await assertTrialBalanceZero(owner.tenantId);

    // 4. Settle remaining due on split expense (overpayment rejected, partial then full)
    const overpay = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/expenses/${splitRes.json.data.id}/payments`,
      owner.accessToken,
      { payments: [{ accountCode: `BANK:${bankId}`, amountMinor: 25_000 }] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(overpay.status).toBe(400);

    const settleKey = generateUlid();
    const settle1 = await apiJson<{
      data: { paidMinor: number; dueMinor: number; settlementStatus: string; version: number; payments: unknown[] };
    }>(
      'POST',
      `/api/v1/expenses/${splitRes.json.data.id}/payments`,
      owner.accessToken,
      {
        payments: [{ accountCode: `CASH:${drawer.id}`, amountMinor: 20_000 }],
        note: 'Final settlement',
      },
      { 'Idempotency-Key': settleKey },
    );
    expect(settle1.status).toBe(201);
    expect(settle1.json.data.paidMinor).toBe(60_000);
    expect(settle1.json.data.dueMinor).toBe(0);
    expect(settle1.json.data.settlementStatus).toBe('PAID');
    expect(settle1.json.data.version).toBe(2);
    expect(settle1.json.data.payments).toHaveLength(4);
    expect(await readGlAccountBalance(owner.tenantId, 'EXPENSE_PAYABLE')).toBe(-100_000);
    await assertTrialBalanceZero(owner.tenantId);

    // Replay settlement idempotency returns same result
    const settleReplay = await apiJson<{ data: { version: number; settlementStatus: string } }>(
      'POST',
      `/api/v1/expenses/${splitRes.json.data.id}/payments`,
      owner.accessToken,
      {
        payments: [{ accountCode: `CASH:${drawer.id}`, amountMinor: 20_000 }],
        note: 'Final settlement',
      },
      { 'Idempotency-Key': settleKey },
    );
    expect(settleReplay.status).toBe(201);
    expect(settleReplay.json.data.settlementStatus).toBe('PAID');

    // Settling an already-paid expense -> 409 EXPENSE_ALREADY_PAID
    const alreadyPaid = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/expenses/${splitRes.json.data.id}/payments`,
      owner.accessToken,
      { payments: [{ accountCode: `BANK:${bankId}`, amountMinor: 100 }] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(alreadyPaid.status).toBe(409);
    expect(alreadyPaid.json.error.code).toBe('EXPENSE_ALREADY_PAID');

    // 5. List filters + wildcard escaping (`WASA_100%`)
    const wildcardSearch = await apiJson<{
      data: Array<{ id: string }>;
      summary: { expenseCount: number; totalMinor: number; paidMinor: number; dueMinor: number };
    }>('GET', '/api/v1/expenses?search=WASA_100%25', owner.accessToken);
    expect(wildcardSearch.status).toBe(200);
    expect(wildcardSearch.json.data).toHaveLength(1);
    expect(wildcardSearch.json.data[0].id).toBe(splitRes.json.data.id);

    const unpaidList = await apiJson<{ data: Array<{ id: string }> }>(
      'GET',
      '/api/v1/expenses?settlement=UNPAID',
      owner.accessToken,
    );
    expect(unpaidList.json.data).toHaveLength(1);
    expect(unpaidList.json.data[0].id).toBe(unpaidRes.json.data.id);

    // 6. Void split expense (CAS conflict -> valid void -> already-voided -> settle-voided)
    const voidStale = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/expenses/${splitRes.json.data.id}/void`,
      owner.accessToken,
      { expectedVersion: 1, reason: 'Wrong entry' },
    );
    expect(voidStale.status).toBe(409);
    expect(voidStale.json.error.code).toBe('VERSION_CONFLICT');

    const voidOk = await apiJson<{ data: { status: string; voidReason: string; version: number } }>(
      'POST',
      `/api/v1/expenses/${splitRes.json.data.id}/void`,
      owner.accessToken,
      { expectedVersion: 2, reason: 'Duplicate utility entry' },
    );
    expect(voidOk.status).toBe(200);
    expect(voidOk.json.data.status).toBe('VOIDED');
    expect(voidOk.json.data.voidReason).toBe('Duplicate utility entry');
    expect(voidOk.json.data.version).toBe(3);

    // EXPENSE:GENERAL should now only hold the remaining 100_000 unpaid rent
    expect(await readGlAccountBalance(owner.tenantId, 'EXPENSE:GENERAL')).toBe(100_000);
    expect(await readGlAccountBalance(owner.tenantId, 'EXPENSE_PAYABLE')).toBe(-100_000);
    await assertTrialBalanceZero(owner.tenantId);

    const voidAgain = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/expenses/${splitRes.json.data.id}/void`,
      owner.accessToken,
      { expectedVersion: 3, reason: 'Again' },
    );
    expect(voidAgain.status).toBe(409);
    expect(voidAgain.json.error.code).toBe('EXPENSE_ALREADY_VOIDED');

    const settleVoided = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/expenses/${splitRes.json.data.id}/payments`,
      owner.accessToken,
      { payments: [{ accountCode: `BANK:${bankId}`, amountMinor: 100 }] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(settleVoided.status).toBe(409);
    expect(settleVoided.json.error.code).toBe('EXPENSE_VOIDED');

    // 7. Real mid-transaction rollback via failAfterJournal leaves zero partial rows or sequence drift
    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(owner.tenantId));
    const beforeCounts = await runInDurableObject(stub, async (instance) => {
      const tdo = instance as unknown as TenantDO & { ctx: { storage: { sql: SqlStorage } } };
      return {
        expenses: tdo.ctx.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM expenses').one().c,
        journals: tdo.ctx.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM journal_entries').one().c,
        audits: tdo.ctx.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM audit_events').one().c,
      };
    });

    const rolledBack = await stub.createExpense(
      owner.tenantId,
      owner.userId,
      generateUlid(),
      {
        categoryId: utilCat.id,
        title: 'Should Rollback',
        totalMinor: 5_000,
        payments: [],
      },
      { failAfterJournal: true },
    );
    expect(rolledBack.ok).toBe(false);

    const afterCounts = await runInDurableObject(stub, async (instance) => {
      const tdo = instance as unknown as TenantDO & { ctx: { storage: { sql: SqlStorage } } };
      return {
        expenses: tdo.ctx.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM expenses').one().c,
        journals: tdo.ctx.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM journal_entries').one().c,
        audits: tdo.ctx.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM audit_events').one().c,
      };
    });
    expect(afterCounts).toEqual(beforeCounts);
    await assertTrialBalanceZero(owner.tenantId);
  });

  it('serves RBAC-scoped Operational Dashboard, cost-redacted Daybook, Audit Ledger, Global Search & enforces multi-tenant isolation', async () => {
    const ownerA = await signupOwner('Alpha Ops Store');
    const ownerB = await signupOwner('Beta Isolated Store');

    // Seed product (with Bangla name + low stock), customer, supplier, purchase, sale, expense in Tenant A
    const metaRes = await apiJson<{ data: { units: Array<{ id: string; name: string }> } }>(
      'GET',
      '/api/v1/catalog/metadata-v1',
      ownerA.accessToken,
    );
    expect(metaRes.status).toBe(200);
    const pieceUnit = metaRes.json.data.units[0];

    const prodRes = await apiJson<{ data: { id: string } }>('POST', '/api/v1/products/rich', ownerA.accessToken, {
      name: 'Miniket Rice 50kg',
      nameBn: 'মিনিকেট চাল',
      productType: 'STANDARD',
      sku: 'RICE-50',
      barcode: '8901234567890',
      description: null,
      baseUnitId: pieceUnit.id,
      brandId: null,
      categoryId: null,
      sellingPriceMinor: 350_000,
      purchasePriceMinor: 300_000,
      minStockQty: 10_000,
      defaultDiscountType: null,
      defaultDiscountValue: null,
      offerEnabled: false,
      offerPriceMinor: null,
      offerStartDate: null,
      offerEndDate: null,
      tracksExpiry: false,
      tracksSerial: false,
      conversionUnitId: null,
      conversionFactorQty: null,
      usualSupplierId: null,
      minOrderQty: null,
      warrantyMonths: null,
      supplierWarrantyMonths: null,
    });
    expect(prodRes.status, JSON.stringify(prodRes.json)).toBe(201);
    const productId = prodRes.json.data.id;

    const custRes = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v2/parties',
      ownerA.accessToken,
      {
        selectedRole: 'CUSTOMER',
        name: 'Rahim Store',
        phone: nextPhone(),
        roles: ['CUSTOMER'],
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
    expect(custRes.status, JSON.stringify(custRes.json)).toBe(201);

    const suppRes = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v2/parties',
      ownerA.accessToken,
      {
        selectedRole: 'SUPPLIER',
        name: 'Dhaka Grain Mills',
        phone: nextPhone(),
        roles: ['SUPPLIER'],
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
    expect(suppRes.status, JSON.stringify(suppRes.json)).toBe(201);

    const acctList = await apiJson<{ accounts: Array<{ id: string; type: string; isDrawer: boolean }> }>(
      'GET',
      '/api/v1/money/accounts',
      ownerA.accessToken,
    );
    const drawerA = acctList.json.accounts.find((a) => a.type === 'CASH' && a.isDrawer)!;

    // Post a Purchase (on credit)
    const purchRes = await apiJson<{ data: { id: string; number: string } }>(
      'POST',
      '/api/v1/purchases',
      ownerA.accessToken,
      {
        supplierPartyId: suppRes.json.data.id,
        lines: [{ productId, qty: 5_000, purchaseUnitId: pieceUnit.id, unitPriceMinor: 300_000 }],
        payments: [],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(purchRes.status, JSON.stringify(purchRes.json)).toBe(201);

    // Post a Sale (partial cash + due)
    const saleRes = await apiJson<{ data: { id: string; invoiceNo: string } }>(
      'POST',
      '/api/v1/sales',
      ownerA.accessToken,
      {
        partyId: custRes.json.data.id,
        lines: [{ productId, qtyMilli: 2_000 }],
        payments: [{ accountCode: `CASH:${drawerA.id}`, amountMinor: 400_000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(saleRes.status, JSON.stringify(saleRes.json)).toBe(201);

    // Post an Unpaid Expense
    const catsA = await apiJson<{ data: Array<{ id: string; name: string }> }>(
      'GET',
      '/api/v1/expenses/categories',
      ownerA.accessToken,
    );
    const expRes = await apiJson<{ data: { id: string; number: string } }>(
      'POST',
      '/api/v1/expenses',
      ownerA.accessToken,
      {
        categoryId: catsA.json.data[0].id,
        title: 'Store Cleaning Service',
        totalMinor: 25_000,
        payments: [],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(expRes.status).toBe(201);
    await assertTrialBalanceZero(ownerA.tenantId);

    // 1. Operational Dashboard — Owner sees full operational metrics
    const dashOwner = await apiJson<{
      data: {
        salesToday: { invoiceCount: number; salesTotalMinor: number; collectedMinor: number; dueMinor: number; grossProfitMinor?: number };
        purchasesToday: { billCount: number; totalMinor?: number; dueMinor?: number };
        expensesToday: { expenseCount: number; totalMinor: number; unpaidTotalMinor: number };
        moneyBalances: { cashTotalMinor: number; cashSessionEnabled: boolean; cashSessionOpen: boolean };
        partyStanding: { customerReceivableMinor: number; supplierPayableMinor: number; expensePayableMinor: number };
        inventoryAlerts: { lowStockCount: number; lowStockItems: Array<{ productId: string }> };
        recentActivity: Array<{ kind: string; id: string }>;
      };
    }>('GET', '/api/v1/dashboard/summary', ownerA.accessToken);
    expect(dashOwner.status).toBe(200);
    expect(dashOwner.json.data.salesToday.invoiceCount).toBe(1);
    expect(dashOwner.json.data.salesToday.salesTotalMinor).toBe(700_000);
    expect(dashOwner.json.data.salesToday.collectedMinor).toBe(400_000);
    expect(dashOwner.json.data.salesToday.dueMinor).toBe(300_000);
    expect(dashOwner.json.data.salesToday.grossProfitMinor).toBe(100_000); // 700k - 2*300k
    expect(dashOwner.json.data.purchasesToday.billCount).toBe(1);
    expect(dashOwner.json.data.purchasesToday.totalMinor).toBe(1_500_000);
    expect(dashOwner.json.data.expensesToday.expenseCount).toBe(1);
    expect(dashOwner.json.data.expensesToday.unpaidTotalMinor).toBe(25_000);
    expect(dashOwner.json.data.partyStanding.customerReceivableMinor).toBe(300_000);
    expect(dashOwner.json.data.partyStanding.supplierPayableMinor).toBe(1_500_000);
    expect(dashOwner.json.data.partyStanding.expensePayableMinor).toBe(25_000);
    expect(dashOwner.json.data.inventoryAlerts.lowStockCount).toBe(1);
    expect(dashOwner.json.data.recentActivity.length).toBeGreaterThanOrEqual(3);

    // Unknown query param on dashboard -> 400
    const dashBadQ = await apiJson<{ error: { code: string } }>(
      'GET',
      '/api/v1/dashboard/summary?foo=1',
      ownerA.accessToken,
    );
    expect(dashBadQ.status).toBe(400);

    // 2. Create restricted staff:
    // (a) Cashier-like: sale.invoice.view + cash.daily.view + catalog.product.view (NO inventory.cost.view, NO audit.event.view)
    const cashier = await createCustomStaff(
      ownerA.accessToken,
      'Cashier Ops',
      ['sale.invoice.view', 'cash.daily.view', 'catalog.product.view'],
      'Cashier Hasan',
    );
    // (b) Catalog-only: catalog.product.view ONLY
    const catalogOnly = await createCustomStaff(
      ownerA.accessToken,
      'Catalog Only',
      ['catalog.product.view'],
      'Catalog Staff',
    );

    // Dashboard for cashier: grossProfitMinor redacted, purchases/expenses/inventoryAlerts null
    const dashCashier = await apiJson<{
      data: {
        salesToday: { invoiceCount: number; grossProfitMinor?: number };
        purchasesToday: null;
        expensesToday: null;
        inventoryAlerts: null;
      };
    }>('GET', '/api/v1/dashboard/summary', cashier.accessToken);
    expect(dashCashier.status).toBe(200);
    expect(dashCashier.json.data.salesToday.invoiceCount).toBe(1);
    expect(dashCashier.json.data.salesToday.grossProfitMinor).toBeUndefined();
    expect(dashCashier.json.data.purchasesToday).toBeNull();
    expect(dashCashier.json.data.expensesToday).toBeNull();
    expect(dashCashier.json.data.inventoryAlerts).toBeNull();

    // 3. Daybook — Owner sees PURCHASE + COGS/INVENTORY lines; Cashier sees ZERO cost/purchase leakage; Catalog-only gets 403
    const daybookOwner = await apiJson<{
      data: Array<{ id: string; sourceType: string; totalDebitMinor: number; totalCreditMinor: number; lines: Array<{ accountCode: string }> }>;
      page: { nextCursor: string | null; hasMore: boolean };
      summary: { entryCount: number; totalDebitMinor: number; totalCreditMinor: number };
    }>('GET', '/api/v1/daybook?limit=2', ownerA.accessToken);
    expect(daybookOwner.status).toBe(200);
    expect(daybookOwner.json.summary.totalDebitMinor).toBe(daybookOwner.json.summary.totalCreditMinor);
    expect(daybookOwner.json.data.every((e) => e.totalDebitMinor === e.totalCreditMinor)).toBe(true);
    expect(daybookOwner.json.page.hasMore).toBe(true);

    // Cursor page 2
    const daybookPage2 = await apiJson<{ data: Array<{ id: string }> }>(
      'GET',
      `/api/v1/daybook?limit=2&cursor=${daybookOwner.json.page.nextCursor}`,
      ownerA.accessToken,
    );
    expect(daybookPage2.status).toBe(200);
    expect(daybookPage2.json.data.length).toBeGreaterThan(0);

    // Cashier daybook: NO PURCHASE entries, NO COGS/INVENTORY lines, and still balanced!
    const daybookCashier = await apiJson<{
      data: Array<{ sourceType: string; totalDebitMinor: number; totalCreditMinor: number; lines: Array<{ accountCode: string }> }>;
      summary: { totalDebitMinor: number; totalCreditMinor: number };
    }>('GET', '/api/v1/daybook', cashier.accessToken);
    expect(daybookCashier.status).toBe(200);
    expect(daybookCashier.json.data.some((e) => e.sourceType === 'PURCHASE')).toBe(false);
    for (const e of daybookCashier.json.data) {
      expect(e.totalDebitMinor).toBe(e.totalCreditMinor);
      expect(e.lines.some((l) => l.accountCode === 'COGS' || l.accountCode === 'INVENTORY')).toBe(false);
    }
    expect(daybookCashier.json.summary.totalDebitMinor).toBe(daybookCashier.json.summary.totalCreditMinor);

    // Catalog-only denied on Daybook
    const daybookDenied = await apiJson<{ error: { code: string } }>('GET', '/api/v1/daybook', catalogOnly.accessToken);
    expect(daybookDenied.status).toBe(403);

    // 4. Audit Ledger — Owner allowed, Cashier denied (403)
    const auditOwner = await apiJson<{
      data: Array<{ id: string; eventType: string; actorName: string | null; payload: Record<string, unknown> }>;
      page: { nextCursor: string | null; hasMore: boolean };
      summary: { totalMatching: number };
    }>('GET', '/api/v1/audit-ledger?eventType=EXPENSE_POSTED', ownerA.accessToken);
    expect(auditOwner.status).toBe(200);
    expect(auditOwner.json.data).toHaveLength(1);
    expect(auditOwner.json.data[0].eventType).toBe('EXPENSE_POSTED');
    expect(auditOwner.json.data[0].actorName).toContain('Alpha Ops Store');

    const auditDenied = await apiJson<{ error: { code: string } }>('GET', '/api/v1/audit-ledger', cashier.accessToken);
    expect(auditDenied.status).toBe(403);

    // 5. Global Search — Owner matches EN + Bangla products, parties, sales, purchases, expenses; Cashier gets cost redaction & empty purchases/expenses
    const searchBangla = await apiJson<{
      data: {
        products: Array<{ id: string; purchasePriceMinor?: number }>;
        parties: unknown[];
        sales: unknown[];
        purchases: unknown[];
        expenses: unknown[];
      };
    }>('GET', `/api/v1/search?q=${encodeURIComponent('মিনিকেট')}`, ownerA.accessToken);
    expect(searchBangla.status).toBe(200);
    expect(searchBangla.json.data.products).toHaveLength(1);
    expect(searchBangla.json.data.products[0].purchasePriceMinor).toBe(300_000);

    const searchCashier = await apiJson<{
      data: {
        products: Array<{ id: string; purchasePriceMinor?: number }>;
        purchases: unknown[];
        expenses: unknown[];
      };
    }>('GET', '/api/v1/search?q=Miniket', cashier.accessToken);
    expect(searchCashier.status).toBe(200);
    expect(searchCashier.json.data.products).toHaveLength(1);
    expect(searchCashier.json.data.products[0].purchasePriceMinor).toBeUndefined();
    expect(searchCashier.json.data.purchases).toHaveLength(0);
    expect(searchCashier.json.data.expenses).toHaveLength(0);

    const searchExpense = await apiJson<{ data: { expenses: Array<{ id: string }> } }>(
      'GET',
      '/api/v1/search?q=Cleaning',
      ownerA.accessToken,
    );
    expect(searchExpense.status).toBe(200);
    expect(searchExpense.json.data.expenses[0].id).toBe(expRes.json.data.id);

    // 6. Multi-tenant physical isolation — Tenant B sees ZERO of Tenant A's data
    const expListB = await apiJson<{ data: unknown[] }>('GET', '/api/v1/expenses', ownerB.accessToken);
    expect(expListB.status).toBe(200);
    expect(expListB.json.data).toHaveLength(0);

    const crossDetail = await apiJson<{ error: { code: string } }>(
      'GET',
      `/api/v1/expenses/${expRes.json.data.id}`,
      ownerB.accessToken,
    );
    expect(crossDetail.status).toBe(404);

    const searchB = await apiJson<{ data: { products: unknown[]; expenses: unknown[] } }>(
      'GET',
      '/api/v1/search?q=Miniket',
      ownerB.accessToken,
    );
    expect(searchB.status).toBe(200);
    expect(searchB.json.data.products).toHaveLength(0);
    expect(searchB.json.data.expenses).toHaveLength(0);

    const dashB = await apiJson<{ data: { salesToday: { invoiceCount: number }; expensesToday: { expenseCount: number } } }>(
      'GET',
      '/api/v1/dashboard/summary',
      ownerB.accessToken,
    );
    expect(dashB.status).toBe(200);
    expect(dashB.json.data.salesToday.invoiceCount).toBe(0);
    expect(dashB.json.data.expensesToday.expenseCount).toBe(0);

    // 7. RBAC denials on Expenses endpoints for Catalog-Only staff + 413 oversized payload
    const expListDenied = await apiJson<{ error: { code: string } }>('GET', '/api/v1/expenses', catalogOnly.accessToken);
    expect(expListDenied.status).toBe(403);
    const expCatDenied = await apiJson<{ error: { code: string } }>(
      'GET',
      '/api/v1/expenses/categories',
      catalogOnly.accessToken,
    );
    expect(expCatDenied.status).toBe(403);

    const oversized = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/expenses',
      ownerA.accessToken,
      { categoryId: catsA.json.data[0].id, title: 'Big', totalMinor: 100, notes: 'x'.repeat(70 * 1024) },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(oversized.status).toBe(413);
  });

  it('covers exhaustive Expense edge cases: payeePartyId RBAC/status, Cash Session ON/OFF settle & void, original-date void, inactive account, overdue, pagination & RBAC', async () => {
    const owner = await signupOwner('Exhaustive Expense Mart');

    const acctList = await apiJson<{
      accounts: Array<{ id: string; type: string; isDrawer: boolean }>;
    }>('GET', '/api/v1/money/accounts', owner.accessToken);
    const drawer = acctList.json.accounts.find((a) => a.type === 'CASH' && a.isDrawer)!;

    const bankRes = await apiJson<{ data: { id: string; version: number } }>(
      'POST',
      '/api/v1/money/accounts',
      owner.accessToken,
      {
        name: 'City Bank',
        type: 'BANK',
        openingAmountMinor: 100_000,
        openingDate: '2026-10-01',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(bankRes.status).toBe(201);
    const bankId = bankRes.json.data.id;

    const cats = await apiJson<{ data: Array<{ id: string; name: string }> }>(
      'GET',
      '/api/v1/expenses/categories',
      owner.accessToken,
    );
    const cat1 = cats.json.data[0];
    const cat2 = cats.json.data[1];

    // Category update edge cases: invalid ULID, 404 not found, duplicate rename
    const badCatId = await apiJson<{ error: { code: string } }>(
      'PATCH',
      '/api/v1/expenses/categories/not-a-ulid',
      owner.accessToken,
      { expectedVersion: 1, name: 'X' },
    );
    expect(badCatId.status).toBe(400);

    const missingCat = await apiJson<{ error: { code: string } }>(
      'PATCH',
      `/api/v1/expenses/categories/${generateUlid()}`,
      owner.accessToken,
      { expectedVersion: 1, name: 'X' },
    );
    expect(missingCat.status).toBe(404);
    expect(missingCat.json.error.code).toBe('EXPENSE_CATEGORY_NOT_FOUND');

    const customCat = await apiJson<{ data: { id: string; version: number } }>(
      'POST',
      '/api/v1/expenses/categories',
      owner.accessToken,
      { name: 'Custom Courier' },
    );
    expect(customCat.status).toBe(201);

    const dupRename = await apiJson<{ error: { code: string } }>(
      'PATCH',
      `/api/v1/expenses/categories/${customCat.json.data.id}`,
      owner.accessToken,
      { expectedVersion: 1, name: cat1.name },
    );
    expect(dupRename.status).toBe(409);
    expect(dupRename.json.error.code).toBe('DUPLICATE_EXPENSE_CATEGORY');

    // Create active supplier party + inactive party
    const suppParty = await apiJson<{ data: { id: string; version: number } }>(
      'POST',
      '/api/v2/parties',
      owner.accessToken,
      {
        selectedRole: 'SUPPLIER',
        name: 'Bengal Utilities Ltd',
        phone: nextPhone(),
        roles: ['SUPPLIER'],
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
    expect(suppParty.status).toBe(201);

    const inactiveParty = await apiJson<{ data: { id: string; version: number } }>(
      'POST',
      '/api/v2/parties',
      owner.accessToken,
      {
        selectedRole: 'SUPPLIER',
        name: 'Closed Vendor',
        phone: nextPhone(),
        roles: ['SUPPLIER'],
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
    expect(inactiveParty.status).toBe(201);
    const deactivateRes = await apiJson<{ data: unknown }>(
      'POST',
      `/api/v2/parties/${inactiveParty.json.data.id}/status`,
      owner.accessToken,
      {
        selectedRole: 'SUPPLIER',
        version: inactiveParty.json.data.version,
        status: 'INACTIVE',
      },
    );
    expect(deactivateRes.status, JSON.stringify(deactivateRes.json)).toBe(200);

    // 1. payeePartyId: 404 not found, 409 inactive, 403 non-disclosing when staff lacks party view, 201 happy auto-fill
    const notFoundPartyExp = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/expenses',
      owner.accessToken,
      { categoryId: cat1.id, title: 'Missing payee', totalMinor: 5_000, payeePartyId: generateUlid(), payments: [] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(notFoundPartyExp.status).toBe(404);
    expect(notFoundPartyExp.json.error.code).toBe('PARTY_NOT_FOUND');

    const inactivePartyExp = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/expenses',
      owner.accessToken,
      {
        categoryId: cat1.id,
        title: 'Inactive payee',
        totalMinor: 5_000,
        payeePartyId: inactiveParty.json.data.id,
        payments: [],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(inactivePartyExp.status).toBe(409);
    expect(inactivePartyExp.json.error.code).toBe('PARTY_INACTIVE');

    // Staff with expense.record.create + cash.account.view ONLY (NO bank.account.view, NO party.*.view)
    const expCreatorNoBank = await createCustomStaff(
      owner.accessToken,
      'Expense Creator Limited',
      ['expense.record.view', 'expense.record.create', 'cash.account.view'],
      'Exp Staff',
    );
    // Staff with expense.record.view ONLY
    const expViewOnly = await createCustomStaff(
      owner.accessToken,
      'Expense Viewer Only',
      ['expense.record.view'],
      'Exp Viewer',
    );

    // Non-disclosing 403 when linking payeePartyId without any party.*.view permission (even for random ULID!)
    const probePartyDenied = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/expenses',
      expCreatorNoBank.accessToken,
      { categoryId: cat1.id, title: 'Probe', totalMinor: 1_000, payeePartyId: generateUlid(), payments: [] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(probePartyDenied.status).toBe(403);

    // View-only staff denied 403 on all mutations
    expect(
      (await apiJson('POST', '/api/v1/expenses/categories', expViewOnly.accessToken, { name: 'Nope' })).status,
    ).toBe(403);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/expenses',
          expViewOnly.accessToken,
          { categoryId: cat1.id, title: 'Nope', totalMinor: 1_000, payments: [] },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(403);

    // Happy payeePartyId auto-fills payeeName + dueDate < today (businessDate omitted) rejected 400
    const dueBeforeToday = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/expenses',
      owner.accessToken,
      { categoryId: cat1.id, title: 'Bad Due', totalMinor: 5_000, dueDate: '2020-01-01', payments: [] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(dueBeforeToday.status).toBe(400);

    // Backdated overdue unpaid expense (businessDate = 2026-10-01, dueDate = 2026-10-10)
    const bankOpKey = generateUlid();
    const overdueExp = await apiJson<{
      data: { id: string; payeeName: string | null; overdue: boolean; version: number; businessDate: string };
    }>(
      'POST',
      '/api/v1/expenses',
      owner.accessToken,
      {
        categoryId: cat1.id,
        title: 'October Electricity',
        payeePartyId: suppParty.json.data.id,
        businessDate: '2026-10-01',
        dueDate: '2026-10-10',
        totalMinor: 30_000,
        payments: [{ accountCode: `BANK:${bankId}`, amountMinor: 10_000 }],
      },
      { 'Idempotency-Key': bankOpKey },
    );
    expect(overdueExp.status).toBe(201);
    expect(overdueExp.json.data.payeeName).toBe('Bengal Utilities Ltd');
    expect(overdueExp.json.data.overdue).toBe(true);

    // P1 #4: Replaying same Idempotency-Key with BANK: leg as staff lacking bank.account.view MUST return 403 (not cached 201!)
    const bankReplayDenied = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/expenses',
      expCreatorNoBank.accessToken,
      {
        categoryId: cat1.id,
        title: 'October Electricity',
        payeePartyId: suppParty.json.data.id,
        businessDate: '2026-10-01',
        dueDate: '2026-10-10',
        totalMinor: 30_000,
        payments: [{ accountCode: `BANK:${bankId}`, amountMinor: 10_000 }],
      },
      { 'Idempotency-Key': bankOpKey },
    );
    expect(bankReplayDenied.status).toBe(403);

    // GET /api/v1/expenses/:id happy path + invalid ULID (400)
    const detailOk = await apiJson<{ data: { id: string; overdue: boolean; payments: unknown[] } }>(
      'GET',
      `/api/v1/expenses/${overdueExp.json.data.id}`,
      owner.accessToken,
    );
    expect(detailOk.status).toBe(200);
    expect(detailOk.json.data.overdue).toBe(true);
    expect(detailOk.json.data.payments).toHaveLength(1);

    const detailBadId = await apiJson<{ error: { code: string } }>(
      'GET',
      '/api/v1/expenses/invalid-ulid',
      owner.accessToken,
    );
    expect(detailBadId.status).toBe(400);

    // P2 #7: Settlement businessDate earlier than expense businessDate -> 400
    const settleEarly = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/expenses/${overdueExp.json.data.id}/payments`,
      owner.accessToken,
      {
        businessDate: '2026-09-30',
        payments: [{ accountCode: `BANK:${bankId}`, amountMinor: 5_000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(settleEarly.status).toBe(400);

    // Partial settlement (PARTIAL -> PARTIAL) + idempotency mismatch (409)
    const partSettleKey = generateUlid();
    const partSettle = await apiJson<{ data: { settlementStatus: string; dueMinor: number; version: number } }>(
      'POST',
      `/api/v1/expenses/${overdueExp.json.data.id}/payments`,
      owner.accessToken,
      {
        businessDate: '2026-10-05',
        payments: [{ accountCode: `BANK:${bankId}`, amountMinor: 5_000 }],
        note: 'Partial bank',
      },
      { 'Idempotency-Key': partSettleKey },
    );
    expect(partSettle.status).toBe(201);
    expect(partSettle.json.data.settlementStatus).toBe('PARTIAL');
    expect(partSettle.json.data.dueMinor).toBe(15_000);

    const settleMismatch = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/expenses/${overdueExp.json.data.id}/payments`,
      owner.accessToken,
      {
        businessDate: '2026-10-05',
        payments: [{ accountCode: `BANK:${bankId}`, amountMinor: 6_000 }],
      },
      { 'Idempotency-Key': partSettleKey },
    );
    expect(settleMismatch.status).toBe(409);
    expect(settleMismatch.json.error.code).toBe('IDEMPOTENCY_KEY_REUSED');

    // Settle / void on non-existent expense -> 404
    expect(
      (
        await apiJson(
          'POST',
          `/api/v1/expenses/${generateUlid()}/payments`,
          owner.accessToken,
          { payments: [{ accountCode: `BANK:${bankId}`, amountMinor: 100 }] },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await apiJson('POST', `/api/v1/expenses/${generateUlid()}/void`, owner.accessToken, {
          expectedVersion: 1,
          reason: 'Missing',
        })
      ).status,
    ).toBe(404);

    // 2. Cash Session OFF allows cash expense create, cash settle, and cash void without open session
    await setCashSessionEnabled(owner.accessToken, false);
    const cashOffExp = await apiJson<{ data: { id: string; version: number; businessDate: string } }>(
      'POST',
      '/api/v1/expenses',
      owner.accessToken,
      {
        categoryId: cat2.id,
        title: 'Tea & Snacks',
        businessDate: '2026-10-15',
        totalMinor: 2_000,
        payments: [{ accountCode: `CASH:${drawer.id}`, amountMinor: 1_000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(cashOffExp.status).toBe(201);

    const cashOffSettle = await apiJson<{ data: { version: number; settlementStatus: string } }>(
      'POST',
      `/api/v1/expenses/${cashOffExp.json.data.id}/payments`,
      owner.accessToken,
      {
        businessDate: '2026-10-15',
        payments: [{ accountCode: `CASH:${drawer.id}`, amountMinor: 1_000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(cashOffSettle.status).toBe(201);
    expect(cashOffSettle.json.data.settlementStatus).toBe('PAID');

    // Turn Cash Session ON (with NO open session) -> voiding cash expense blocked (409) & cash settle blocked (409)
    await setCashSessionEnabled(owner.accessToken, true);
    const cashVoidBlocked = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/expenses/${cashOffExp.json.data.id}/void`,
      owner.accessToken,
      { expectedVersion: cashOffSettle.json.data.version, reason: 'Try void without open session' },
    );
    expect(cashVoidBlocked.status).toBe(409);

    const cashSettleBlocked = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/expenses/${overdueExp.json.data.id}/payments`,
      owner.accessToken,
      { payments: [{ accountCode: `CASH:${drawer.id}`, amountMinor: 5_000 }] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(cashSettleBlocked.status).toBe(409);

    // Turn Cash Session OFF -> void cashOffExp and verify EXPENSE_VOID journal is posted on ORIGINAL business_date ('2026-10-15')!
    await setCashSessionEnabled(owner.accessToken, false);
    const voidedOrigDate = await apiJson<{ data: { status: string } }>(
      'POST',
      `/api/v1/expenses/${cashOffExp.json.data.id}/void`,
      owner.accessToken,
      { expectedVersion: cashOffSettle.json.data.version, reason: 'Mistaken tea bill' },
    );
    expect(voidedOrigDate.status).toBe(200);

    const voidDaybook = await apiJson<{
      data: Array<{ sourceType: string; sourceId: string; businessDate: string }>;
    }>('GET', '/api/v1/daybook?sourceType=EXPENSE_VOID', owner.accessToken);
    expect(voidDaybook.status).toBe(200);
    const voidEntry = voidDaybook.json.data.find((e) => e.sourceId === cashOffExp.json.data.id);
    expect(voidEntry).toBeDefined();
    expect(voidEntry!.businessDate).toBe('2026-10-15');

    // 3. List filters: categoryId, status=VOIDED, fromDate, toDate, cursor pagination, overdueTotalMinor > 0
    const listAll = await apiJson<{
      data: Array<{ id: string }>;
      page: { nextCursor: string | null; hasMore: boolean };
      summary: { overdueTotalMinor: number; expenseCount: number };
    }>('GET', '/api/v1/expenses?limit=1', owner.accessToken);
    expect(listAll.status).toBe(200);
    expect(listAll.json.summary.overdueTotalMinor).toBe(15_000);
    expect(listAll.json.page.hasMore).toBe(true);
    const listPage2 = await apiJson<{ data: Array<{ id: string }> }>(
      'GET',
      `/api/v1/expenses?limit=1&cursor=${listAll.json.page.nextCursor}`,
      owner.accessToken,
    );
    expect(listPage2.status).toBe(200);
    expect(listPage2.json.data).toHaveLength(1);

    const filtered = await apiJson<{ data: Array<{ id: string }> }>(
      'GET',
      `/api/v1/expenses?categoryId=${cat2.id}&status=VOIDED&fromDate=2026-10-01&toDate=2026-10-31`,
      owner.accessToken,
    );
    expect(filtered.status).toBe(200);
    expect(filtered.json.data).toHaveLength(1);
    expect(filtered.json.data[0].id).toBe(cashOffExp.json.data.id);

    // 4. Inactive money account -> 409 ACCOUNT_INACTIVE on create & settle
    const deactivateAcct = await apiJson<{ data: unknown }>(
      'PATCH',
      `/api/v1/money/accounts/${bankId}`,
      owner.accessToken,
      { expectedVersion: bankRes.json.data.version, status: 'INACTIVE' },
    );
    expect(deactivateAcct.status).toBe(200);

    const createWithInactive = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/expenses',
      owner.accessToken,
      {
        categoryId: cat1.id,
        title: 'Inactive Bank',
        totalMinor: 1_000,
        payments: [{ accountCode: `BANK:${bankId}`, amountMinor: 1_000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(createWithInactive.status).toBe(409);
    expect(createWithInactive.json.error.code).toBe('ACCOUNT_INACTIVE');

    const settleWithInactive = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/expenses/${overdueExp.json.data.id}/payments`,
      owner.accessToken,
      { payments: [{ accountCode: `BANK:${bankId}`, amountMinor: 1_000 }] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(settleWithInactive.status).toBe(409);
    expect(settleWithInactive.json.error.code).toBe('ACCOUNT_INACTIVE');

    await assertTrialBalanceZero(owner.tenantId);
  });

  it('enforces P0/P1/P2 Ops security: Daybook cross-module & OPENING_STOCK_IMPORT redaction, Dashboard purchase/cost redaction, Audit Ledger filters, and Global Search customer_phone gate', async () => {
    const owner = await signupOwner('Ops Security Mart');

    const metaRes = await apiJson<{ data: { units: Array<{ id: string }> } }>(
      'GET',
      '/api/v1/catalog/metadata-v1',
      owner.accessToken,
    );
    const unitId = metaRes.json.data.units[0].id;

    // Create product via batch import with opening stock (writes OPENING_STOCK_IMPORT journal!)
    const importRes = await apiJson<{ data: { created: number } }>(
      'POST',
      '/api/v1/products/import',
      owner.accessToken,
      {
        items: [
          {
            name: 'Sugar_50% Sack',
            nameBn: 'চিনি',
            sku: 'SUG-50',
            baseUnitId: unitId,
            sellingPriceMinor: 12_000,
            purchasePriceMinor: 9_000,
            openingStockQty: 10_000,
            openingUnitCostMinor: 9_000,
          },
        ],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(importRes.status, JSON.stringify(importRes.json)).toBe(201);

    // Create a BANK account with opening balance (MONEY_ACCOUNT_OPENING with BANK:*)
    const bankRes = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/money/accounts',
      owner.accessToken,
      { name: 'Secret Bank', type: 'BANK', openingAmountMinor: 750_000, openingDate: '2026-10-01' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(bankRes.status).toBe(201);

    // Create customer with distinct phone + supplier
    const custPhone = nextPhone();
    const cust = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v2/parties',
      owner.accessToken,
      {
        selectedRole: 'CUSTOMER',
        name: 'Phone Privacy Customer',
        phone: custPhone,
        roles: ['CUSTOMER'],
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
    expect(cust.status).toBe(201);

    const supp = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v2/parties',
      owner.accessToken,
      {
        selectedRole: 'SUPPLIER',
        name: 'Dual Role Partner',
        phone: nextPhone(),
        roles: ['SUPPLIER', 'CUSTOMER'],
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
    expect(supp.status).toBe(201);

    // Post an expense paid by BANK
    const cats = await apiJson<{ data: Array<{ id: string }> }>('GET', '/api/v1/expenses/categories', owner.accessToken);
    const bankExp = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/expenses',
      owner.accessToken,
      {
        categoryId: cats.json.data[0].id,
        title: 'Secret Bank Rent',
        totalMinor: 40_000,
        payments: [{ accountCode: `BANK:${bankRes.json.data.id}`, amountMinor: 40_000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(bankExp.status).toBe(201);

    // Post a sale to Phone Privacy Customer
    const prods = await apiJson<{ data: Array<{ id: string }> }>('GET', '/api/v1/products', owner.accessToken);
    const productId = prods.json.data[0].id;
    const saleRes = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/sales',
      owner.accessToken,
      {
        partyId: cust.json.data.id,
        lines: [{ productId, qtyMilli: 1_000 }],
        payments: [],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(saleRes.status).toBe(201);

    // Post a purchase from Dual Role Partner
    const purchRes = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/purchases',
      owner.accessToken,
      {
        supplierPartyId: supp.json.data.id,
        lines: [{ productId, qty: 2_000, purchaseUnitId: unitId, unitPriceMinor: 9_000 }],
        payments: [],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(purchRes.status).toBe(201);

    // 1. P0 #1 + P0 #2: cash.daily.view ONLY staff sees ZERO OPENING_STOCK_IMPORT, ZERO BANK:*, ZERO EXPENSE, ZERO SALE, ZERO PURCHASE
    const cashDailyOnly = await createCustomStaff(
      owner.accessToken,
      'Cash Daily Only',
      ['cash.daily.view'],
      'Daily Counter',
    );
    const dbCashOnly = await apiJson<{
      data: Array<{ sourceType: string; totalDebitMinor: number; totalCreditMinor: number; lines: Array<{ accountCode: string }> }>;
      summary: { totalDebitMinor: number; totalCreditMinor: number };
    }>('GET', '/api/v1/daybook', cashDailyOnly.accessToken);
    expect(dbCashOnly.status).toBe(200);
    expect(dbCashOnly.json.data).toHaveLength(0);
    expect(dbCashOnly.json.summary.totalDebitMinor).toBe(dbCashOnly.json.summary.totalCreditMinor);

    // 2. P1 #6: Accountant with audit.event.view WITHOUT inventory.cost.view still gets OPENING_STOCK_IMPORT, PURCHASE & COGS/INVENTORY redacted!
    const auditorNoCost = await createCustomStaff(
      owner.accessToken,
      'Auditor No Cost',
      ['audit.event.view'],
      'Audit Viewer',
    );
    const dbAuditor = await apiJson<{
      data: Array<{ sourceType: string; totalDebitMinor: number; totalCreditMinor: number; lines: Array<{ accountCode: string }> }>;
      summary: { totalDebitMinor: number; totalCreditMinor: number };
    }>('GET', '/api/v1/daybook', auditorNoCost.accessToken);
    expect(dbAuditor.status).toBe(200);
    expect(dbAuditor.json.data.some((e) => e.sourceType === 'OPENING_STOCK_IMPORT')).toBe(false);
    expect(dbAuditor.json.data.some((e) => e.sourceType === 'PURCHASE')).toBe(false);
    for (const entry of dbAuditor.json.data) {
      expect(entry.totalDebitMinor).toBe(entry.totalCreditMinor);
      expect(entry.lines.some((l) => l.accountCode === 'COGS' || l.accountCode === 'INVENTORY')).toBe(false);
    }
    // Search oracle for 'cogs' returns 0 entries for non-cost staff
    const cogsProbe = await apiJson<{ data: unknown[] }>('GET', '/api/v1/daybook?search=cogs', auditorNoCost.accessToken);
    expect(cogsProbe.status).toBe(200);
    expect(cogsProbe.json.data).toHaveLength(0);

    // 3. Dashboard & Search: purchase.bill.view WITHOUT inventory.cost.view + money.account.manage fallback
    const buyerNoCost = await createCustomStaff(
      owner.accessToken,
      'Buyer No Cost',
      ['purchase.bill.view', 'money.account.manage', 'party.customer.view', 'sale.invoice.view'],
      'Buyer Staff',
    );
    const dashBuyer = await apiJson<{
      data: {
        purchasesToday: { billCount: number; totalMinor?: number; dueMinor?: number };
        moneyBalances: { cashTotalMinor: number | null; bankTotalMinor: number | null; mfsTotalMinor: number | null };
        recentActivity: Array<{ kind: string; amountMinor?: number }>;
      };
    }>('GET', '/api/v1/dashboard/summary', buyerNoCost.accessToken);
    expect(dashBuyer.status).toBe(200);
    expect(dashBuyer.json.data.purchasesToday.billCount).toBe(1);
    expect(dashBuyer.json.data.purchasesToday.totalMinor).toBeUndefined();
    expect(dashBuyer.json.data.purchasesToday.dueMinor).toBeUndefined();
    expect(dashBuyer.json.data.moneyBalances.bankTotalMinor).toBe(710_000);
    const purchAct = dashBuyer.json.data.recentActivity.find((a) => a.kind === 'PURCHASE');
    expect(purchAct).toBeDefined();
    expect(purchAct!.amountMinor).toBeUndefined();

    // Global Search: purchase.grandTotalMinor redacted; Dual Role Partner shows only CUSTOMER role to customer-only viewer
    const searchBuyer = await apiJson<{
      data: {
        purchases: Array<{ id: string; grandTotalMinor?: number }>;
        parties: Array<{ id: string; roles: string[] }>;
      };
    }>('GET', '/api/v1/search?q=Dual', buyerNoCost.accessToken);
    expect(searchBuyer.status).toBe(200);
    expect(searchBuyer.json.data.purchases).toHaveLength(1);
    expect(searchBuyer.json.data.purchases[0].grandTotalMinor).toBeUndefined();
    expect(searchBuyer.json.data.parties).toHaveLength(1);
    expect(searchBuyer.json.data.parties[0].roles).toEqual(['CUSTOMER']);

    // 4. P2 #9: sale.invoice.view WITHOUT party.customer.view CANNOT search sales by customer_phone!
    const salesOnlyNoParty = await createCustomStaff(
      owner.accessToken,
      'Sales Only No Party',
      ['sale.invoice.view'],
      'Sales Clerk',
    );
    const phoneProbeDenied = await apiJson<{ data: { sales: unknown[] } }>(
      'GET',
      `/api/v1/search?q=${encodeURIComponent(custPhone)}`,
      salesOnlyNoParty.accessToken,
    );
    expect(phoneProbeDenied.status).toBe(200);
    expect(phoneProbeDenied.json.data.sales).toHaveLength(0);

    // Owner WITH party.customer.view CAN search sales by customer_phone
    const phoneSearchOwner = await apiJson<{ data: { sales: unknown[] } }>(
      'GET',
      `/api/v1/search?q=${encodeURIComponent(custPhone)}`,
      owner.accessToken,
    );
    expect(phoneSearchOwner.status).toBe(200);
    expect(phoneSearchOwner.json.data.sales).toHaveLength(1);

    // Global Search SQL LIKE wildcard escaping (`Sugar_50%`)
    const wildcardProd = await apiJson<{ data: { products: Array<{ name: string }> } }>(
      'GET',
      '/api/v1/search?q=Sugar_50%25',
      owner.accessToken,
    );
    expect(wildcardProd.status).toBe(200);
    expect(wildcardProd.json.data.products).toHaveLength(1);
    expect(wildcardProd.json.data.products[0].name).toBe('Sugar_50% Sack');

    // 5. Audit Ledger filters: actorId, fromDate, toDate (tenant timezone), search, cursor pagination
    const dayStatus = await apiJson<{ businessDate: string }>('GET', '/api/v1/money/day', owner.accessToken);
    const today = dayStatus.json.businessDate;
    const auditFiltered = await apiJson<{
      data: Array<{ id: string; actorId: string }>;
      page: { nextCursor: string | null; hasMore: boolean };
      summary: { totalMatching: number };
    }>(
      'GET',
      `/api/v1/audit-ledger?actorId=${owner.userId}&fromDate=${today}&toDate=${today}&search=EXPENSE&limit=1`,
      owner.accessToken,
    );
    expect(auditFiltered.status).toBe(200);
    expect(auditFiltered.json.data).toHaveLength(1);
    expect(auditFiltered.json.data[0].actorId).toBe(owner.userId);
    if (auditFiltered.json.page.hasMore && auditFiltered.json.page.nextCursor) {
      const auditPage2 = await apiJson<{ data: Array<{ id: string }> }>(
        'GET',
        `/api/v1/audit-ledger?actorId=${owner.userId}&fromDate=${today}&toDate=${today}&search=EXPENSE&limit=1&cursor=${auditFiltered.json.page.nextCursor}`,
        owner.accessToken,
      );
      expect(auditPage2.status).toBe(200);
      expect(auditPage2.json.data.length).toBeGreaterThanOrEqual(0);
    }

    // Daybook date range + search filters for Owner
    const dbFiltered = await apiJson<{ data: Array<{ sourceType: string }> }>(
      'GET',
      `/api/v1/daybook?fromDate=${today}&toDate=${today}&search=EXPENSE`,
      owner.accessToken,
    );
    expect(dbFiltered.status).toBe(200);
    expect(dbFiltered.json.data.length).toBeGreaterThanOrEqual(1);

    // 6. Live Frontend Contract Decoders (D20): verify real Worker HTTP payloads pass every Phase 6B decoder strictly
    const liveCats = await apiJson<unknown>('GET', '/api/v1/expenses/categories?includeArchived=true', owner.accessToken);
    expect(decodeExpenseCategoryListEnvelope(liveCats.json).data.length).toBeGreaterThanOrEqual(10);

    const liveCatCreate = await apiJson<unknown>('POST', '/api/v1/expenses/categories', owner.accessToken, {
      name: 'Decoder Check Cat',
    });
    expect(liveCatCreate.status).toBe(201);
    expect(decodeExpenseCategoryEnvelope(liveCatCreate.json).data.name).toBe('Decoder Check Cat');

    const liveExpList = await apiJson<unknown>('GET', '/api/v1/expenses', owner.accessToken);
    expect(decodeExpenseList(liveExpList.json).data.length).toBeGreaterThanOrEqual(1);

    const liveExpDetail = await apiJson<unknown>('GET', `/api/v1/expenses/${bankExp.json.data.id}`, owner.accessToken);
    expect(decodeExpenseDetailEnvelope(liveExpDetail.json).data.payments.length).toBe(1);

    const liveOwnerDash = await apiJson<unknown>('GET', '/api/v1/dashboard/summary', owner.accessToken);
    expect(liveOwnerDash.status).toBe(200);
    const decodedOwnerDash = decodeDashboardSummaryEnvelope(liveOwnerDash.json).data;
    expect(decodedOwnerDash.moneyBalances).toBeTruthy();
    expect(decodedOwnerDash.inventoryAlerts).toBeTruthy();
    expect(decodedOwnerDash.expensesToday).toBeTruthy();
    expect(decodeDashboardSummaryEnvelope(dashBuyer.json).data.purchasesToday).toBeTruthy();
    expect(decodeDaybook(dbFiltered.json).data.length).toBeGreaterThanOrEqual(1);
    expect(decodeAuditLedger(auditFiltered.json).summary.totalMatching).toBeGreaterThanOrEqual(1);
    expect(decodeGlobalSearchEnvelope(wildcardProd.json).data.query).toBe('Sugar_50%');
  });
});
