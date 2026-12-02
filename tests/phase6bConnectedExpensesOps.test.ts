import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  canCreateExpenses,
  canViewExpenses,
  createExpense,
  createExpenseCategory,
  decodeExpenseCategoryEnvelope,
  decodeExpenseCategoryListEnvelope,
  decodeExpenseDetailEnvelope,
  decodeExpenseList,
  fetchExpenseCategories,
  fetchExpenseDetail,
  fetchExpenses,
  hasAnyExpensesAccess,
  settleExpensePayment,
  updateExpenseCategory,
  voidExpense,
} from '../src/integration/expenses.ts';
import {
  canViewAuditLedger,
  canViewDaybook,
  decodeAuditLedger,
  decodeDashboardSummaryEnvelope,
  decodeDaybook,
  decodeGlobalSearchEnvelope,
  fetchAuditLedger,
  fetchDashboardSummary,
  fetchDaybook,
  fetchGlobalSearch,
  hasAnyGlobalSearchAccess,
  mapGlobalSearchToOptions,
} from '../src/integration/ops.ts';
import { resolveConnectedModule } from '../src/integration/moduleRegistry.ts';
import type { ApiRequest } from '../src/integration/http.ts';

const ULID_A = '01J1234567890ABCDEFGHJKMNP';
const ULID_B = '01J1234567890ABCDEFGHJKMNQ';
const ULID_C = '01J1234567890ABCDEFGHJKMNR';
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.phase6b.token';

describe('Phase 6B: Connected Expenses, Operational Dashboard, Daybook, Audit Ledger & Global Search Adapters', () => {
  it('verifies RBAC predicates for expenses, daybook, audit ledger, and global search', () => {
    assert.equal(canViewExpenses(['expense.record.view']), true);
    assert.equal(canViewExpenses(['expense.record.create']), false);
    assert.equal(canCreateExpenses(['expense.record.create']), true);
    assert.equal(hasAnyExpensesAccess(['expense.record.create']), true);
    assert.equal(hasAnyExpensesAccess(['catalog.product.view']), false);

    assert.equal(canViewDaybook(['cash.daily.view']), true);
    assert.equal(canViewDaybook(['audit.event.view']), true);
    assert.equal(canViewDaybook(['sale.invoice.view']), false);

    assert.equal(canViewAuditLedger(['audit.event.view']), true);
    assert.equal(canViewAuditLedger(['cash.daily.view']), false);

    assert.equal(hasAnyGlobalSearchAccess(['catalog.product.view']), true);
    assert.equal(hasAnyGlobalSearchAccess(['expense.record.view']), true);
    assert.equal(hasAnyGlobalSearchAccess(['settings.setting.view']), false);
  });

  it('strictly decodes and sends Expense Categories & Expense CRUD/Settle/Void requests', async () => {
    const calls: Array<{ path: string; method: string; operationId?: string; body?: unknown }> = [];

    const sampleCategory = {
      id: ULID_A,
      name: 'Shop Rent',
      nameBn: 'দোকান ভাড়া',
      isSystem: true,
      status: 'ACTIVE',
      version: 1,
      expenseCount: 2,
    };

    const sampleExpense = {
      id: ULID_B,
      number: 'EXP-000001',
      categoryId: ULID_A,
      categoryName: 'Shop Rent',
      title: 'November Rent',
      payeeName: 'Landlord Karim',
      payeePartyId: null,
      referenceNo: 'RENT-NOV',
      businessDate: '2026-11-29',
      dueDate: '2026-12-05',
      totalMinor: 100_000,
      paidMinor: 40_000,
      dueMinor: 60_000,
      settlementStatus: 'PARTIAL',
      status: 'POSTED',
      overdue: false,
      version: 1,
      notes: 'Paid partial via bKash',
      voidReason: null,
      voidedAt: null,
      createdByName: 'Shop Owner',
      createdAt: '2026-11-29T10:00:00.000Z',
      payments: [
        {
          id: ULID_C,
          number: 'EPV-000001',
          businessDate: '2026-11-29',
          accountCode: `BANK:${ULID_A}`,
          accountName: 'bKash',
          amountMinor: 40_000,
          note: null,
          isInitial: true,
          createdAt: '2026-11-29T10:00:00.000Z',
        },
      ],
    };

    const mockTransport = async <T,>(input: ApiRequest, decode: (raw: unknown) => T): Promise<T> => {
      calls.push({ path: input.path, method: input.method, operationId: input.operationId, body: input.body });
      if (input.path.startsWith('/api/v1/expenses/categories') && input.method === 'GET') {
        return decode({ data: [sampleCategory] });
      }
      if (input.path.startsWith('/api/v1/expenses/categories')) {
        return decode({ data: sampleCategory });
      }
      if (input.path.startsWith('/api/v1/expenses?') || input.path === '/api/v1/expenses') {
        if (input.method === 'POST') return decode({ data: sampleExpense });
        return decode({
          data: [sampleExpense],
          page: { nextCursor: null, hasMore: false },
          summary: {
            expenseCount: 1,
            periodTotalMinor: 100_000,
            paidTotalMinor: 40_000,
            unpaidTotalMinor: 60_000,
            overdueTotalMinor: 0,
          },
        });
      }
      return decode({ data: sampleExpense });
    };

    const cats = await fetchExpenseCategories(TOKEN, { includeArchived: true, transport: mockTransport });
    assert.equal(cats.length, 1);
    assert.equal(calls[0].path, '/api/v1/expenses/categories?includeArchived=true');

    await createExpenseCategory(TOKEN, { name: 'Generator Fuel', nameBn: 'জেনারেটর তেল' }, { transport: mockTransport });
    await updateExpenseCategory(TOKEN, { categoryId: ULID_A, expectedVersion: 1, status: 'ARCHIVED' }, { transport: mockTransport });

    const list = await fetchExpenses(TOKEN, { search: 'Rent', settlement: 'PARTIAL', limit: 20 }, { transport: mockTransport });
    assert.equal(list.data.length, 1);
    assert.equal(list.summary.unpaidTotalMinor, 60_000);

    const detail = await fetchExpenseDetail(TOKEN, ULID_B, { transport: mockTransport });
    assert.equal(detail.payments.length, 1);

    await createExpense(
      TOKEN,
      {
        operationId: ULID_C,
        categoryId: ULID_A,
        title: 'November Rent',
        totalMinor: 100_000,
        payments: [{ accountCode: `BANK:${ULID_A}`, amountMinor: 40_000 }],
      },
      { transport: mockTransport },
    );
    const createCall = calls.find((c) => c.path === '/api/v1/expenses' && c.method === 'POST');
    assert.equal(createCall?.operationId, ULID_C);

    await settleExpensePayment(
      TOKEN,
      {
        operationId: ULID_C,
        expenseId: ULID_B,
        payments: [{ accountCode: `CASH:${ULID_A}`, amountMinor: 60_000 }],
        note: 'Full settle',
      },
      { transport: mockTransport },
    );
    const settleCall = calls.find((c) => c.path.endsWith('/payments'));
    assert.equal(settleCall?.operationId, ULID_C);

    await voidExpense(TOKEN, { expenseId: ULID_B, expectedVersion: 2, reason: 'Duplicate' }, { transport: mockTransport });

    // Strict fail-closed decoder rejections
    assert.throws(() => decodeExpenseCategoryEnvelope({ data: { id: ULID_A } }), { code: 'CONTRACT_MISMATCH' });
    assert.throws(() => decodeExpenseCategoryListEnvelope({ data: 'bad' }), { code: 'CONTRACT_MISMATCH' });
    assert.throws(() => decodeExpenseList({ data: [], page: {}, summary: {} }), { code: 'CONTRACT_MISMATCH' });
    assert.throws(() => decodeExpenseDetailEnvelope({ data: { ...sampleExpense, payments: 'nope' } }), { code: 'CONTRACT_MISMATCH' });
    await assert.rejects(() => fetchExpenseDetail(TOKEN, 'not-a-ulid', { transport: mockTransport }), { code: 'VALIDATION_ERROR' });
  });

  it('strictly decodes Operational Dashboard, Daybook, Audit Ledger, and Global Search & maps navigation options', async () => {
    const dashboardPayload = {
      data: {
        businessDate: '2026-11-29',
        salesToday: { invoiceCount: 3, salesTotalMinor: 900_000, collectedMinor: 600_000, dueMinor: 300_000, grossProfitMinor: 180_000 },
        purchasesToday: { billCount: 1 }, // cost-redacted staff omits totalMinor & dueMinor
        expensesToday: { expenseCount: 2, totalMinor: 50_000, paidMinor: 20_000, unpaidTotalMinor: 30_000 },
        moneyBalances: { cashTotalMinor: 150_000, bankTotalMinor: null, mfsTotalMinor: null, cashSessionEnabled: true, cashSessionOpen: true },
        partyStanding: { customerReceivableMinor: 300_000, supplierPayableMinor: null, expensePayableMinor: 30_000 },
        inventoryAlerts: {
          lowStockCount: 1,
          zeroStockCount: 0,
          expiringSoonCount: 1,
          expiredLotsCount: 0,
          lowStockItems: [{ productId: ULID_A, name: 'Miniket Rice', sku: 'RICE-1', stockQty: 2000, minStockQty: 5000, unitName: 'Kg' }],
        },
        recentActivity: [
          { kind: 'SALE', id: ULID_A, number: 'INV-000001', label: 'Rahim', businessDate: '2026-11-29', status: 'POSTED', amountMinor: 300_000, createdAt: '2026-11-29T10:00:00Z' },
          { kind: 'PURCHASE', id: ULID_B, number: 'PUR-000001', label: 'Dhaka Mills', businessDate: '2026-11-29', status: 'POSTED', createdAt: '2026-11-29T09:00:00Z' },
        ],
      },
    };

    const daybookPayload = {
      data: [
        {
          id: ULID_A,
          sourceType: 'EXPENSE',
          sourceId: ULID_B,
          businessDate: '2026-11-29',
          createdAt: '2026-11-29T10:00:00Z',
          totalDebitMinor: 50_000,
          totalCreditMinor: 50_000,
          lines: [
            { id: ULID_A, accountCode: 'EXPENSE:GENERAL', accountName: 'General Expense', amountSignedMinor: 50_000 },
            { id: ULID_B, accountCode: 'EXPENSE_PAYABLE', accountName: 'Expense Payable', amountSignedMinor: -50_000 },
          ],
        },
      ],
      page: { nextCursor: null, hasMore: false },
      summary: { entryCount: 1, totalDebitMinor: 50_000, totalCreditMinor: 50_000 },
    };

    const auditPayload = {
      data: [
        {
          id: ULID_A,
          eventType: 'EXPENSE_POSTED',
          sourceId: ULID_B,
          actorId: ULID_C,
          actorName: 'Owner',
          payload: { number: 'EXP-000001', totalMinor: 50_000 },
          createdAt: '2026-11-29T10:00:00Z',
        },
      ],
      page: { nextCursor: null, hasMore: false },
      summary: { totalMatching: 1 },
    };

    const searchPayload = {
      data: {
        query: 'Miniket',
        products: [{ id: ULID_A, name: 'Miniket Rice', sku: 'RICE-1', barcode: null, sellingPriceMinor: 8_000, stockQty: 5_000 }],
        parties: [{ id: ULID_B, name: 'Miniket Traders', phone: '01711112222', roles: ['CUSTOMER'], status: 'ACTIVE' }],
        sales: [{ id: ULID_C, number: 'INV-000001', customerName: 'Miniket Traders', businessDate: '2026-11-29', grandTotalMinor: 16_000, status: 'POSTED' }],
        purchases: [{ id: ULID_A, number: 'PUR-000001', supplierName: 'Miniket Mills', businessDate: '2026-11-29', status: 'POSTED' }],
        expenses: [{ id: ULID_B, number: 'EXP-000001', title: 'Miniket Delivery', categoryName: 'Transport', businessDate: '2026-11-29', totalMinor: 2_500, status: 'POSTED' }],
      },
    };

    const mockTransport = async <T,>(input: ApiRequest, decode: (raw: unknown) => T): Promise<T> => {
      if (input.path === '/api/v1/dashboard/summary') return decode(dashboardPayload);
      if (input.path.startsWith('/api/v1/daybook')) return decode(daybookPayload);
      if (input.path.startsWith('/api/v1/audit-ledger')) return decode(auditPayload);
      if (input.path.startsWith('/api/v1/search')) return decode(searchPayload);
      throw new Error(`Unexpected path ${input.path}`);
    };

    const dash = await fetchDashboardSummary(TOKEN, { transport: mockTransport });
    assert.equal(dash.salesToday?.grossProfitMinor, 180_000);
    assert.equal(dash.purchasesToday?.totalMinor, undefined);
    assert.equal(dash.recentActivity[1].amountMinor, undefined);

    const db = await fetchDaybook(TOKEN, { sourceType: 'EXPENSE' }, { transport: mockTransport });
    assert.equal(db.summary.totalDebitMinor, db.summary.totalCreditMinor);

    const audit = await fetchAuditLedger(TOKEN, { eventType: 'EXPENSE_POSTED' }, { transport: mockTransport });
    assert.equal(audit.summary.totalMatching, 1);

    const srch = await fetchGlobalSearch(TOKEN, 'Miniket', { limit: 6, transport: mockTransport });
    const opts = mapGlobalSearchToOptions(srch);
    assert.equal(opts.length, 5);
    assert.equal(opts[0].path, '/app/products?q=Miniket%20Rice');
    assert.equal(opts[2].path, `/app/sales?invoice=${ULID_C}`);
    assert.equal(opts[3].path, `/app/purchases?purchase=${ULID_A}`);
    assert.equal(opts[3].helper, '2026-11-29 · POSTED'); // redacted purchase cost never renders undefined/NaN
    assert.equal(opts[4].path, '/app/expenses?q=EXP-000001');

    // Fail-closed decoder checks
    assert.throws(() => decodeDashboardSummaryEnvelope({ data: { businessDate: 'bad' } }), { code: 'CONTRACT_MISMATCH' });
    assert.throws(
      () => decodeDaybook({ data: [], page: { nextCursor: null, hasMore: false }, summary: { entryCount: -1 } }),
      { code: 'CONTRACT_MISMATCH' },
    );
    assert.throws(
      () => decodeAuditLedger({ data: [{ id: ULID_A, payload: [] }], page: { nextCursor: null, hasMore: false }, summary: { totalMatching: 1 } }),
      { code: 'CONTRACT_MISMATCH' },
    );
    assert.throws(() => decodeGlobalSearchEnvelope({ data: { query: 'x', products: 'bad' } }), { code: 'CONTRACT_MISMATCH' });
  });

  it('marks expenses, daybook, audit-ledger, and search as live in moduleRegistry', () => {
    assert.equal(resolveConnectedModule('/app/expenses').status, 'live');
    assert.equal(resolveConnectedModule('/app/daybook').status, 'live');
    assert.equal(resolveConnectedModule('/app/audit-ledger').status, 'live');
    assert.equal(resolveConnectedModule('/app/search').status, 'live');
  });
});
