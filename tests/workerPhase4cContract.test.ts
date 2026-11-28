import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeMoneyAccountList,
  decodeMoneyAccountStatement,
} from '../src/integration/accounts.ts';
import {
  fetchCashAccounts,
  fetchCashDay,
  fetchCashHistory,
  startCashDay,
  closeCashDay,
  reopenCashDay,
} from '../src/services/cashSessionApi.ts';
import { recordSingleAccountCounterSettlement } from '../src/integration/counter-single-account.ts';
import { recordVerifiedMoneyTransfer } from '../src/integration/money-transfer.ts';
import {
  validateCashCloseInput,
  validateCashReopenInput,
  validateCashStartInput,
  validateCustomerPaymentInput,
  validateMoneyAccountCreateInput,
  validateMoneyAccountListQuery,
  validateMoneyAccountPatchInput,
  validateMoneyAccountStatementQuery,
  validateMoneyMovementCreateInput,
  validatePaymentVoidInput,
  validateSupplierPaymentInput,
} from '../worker/src/domain/moneyValidation.ts';

const ACC_CASH_ID = '01ARZ3NDEKTSV4RRFFQ69G5F10';
const ACC_BANK_ID = '01ARZ3NDEKTSV4RRFFQ69G5F11';
const PARTY_CUST_ID = '01ARZ3NDEKTSV4RRFFQ69G5F20';
const PARTY_SUPP_ID = '01ARZ3NDEKTSV4RRFFQ69G5F21';
const SESSION_ID = '01ARZ3NDEKTSV4RRFFQ69G5F30';
const CLOSE_ID = '01ARZ3NDEKTSV4RRFFQ69G5F31';
const OP_ID = '01ARZ3NDEKTSV4RRFFQ69G5F40';
const MOVE_ID = '01ARZ3NDEKTSV4RRFFQ69G5F50';
const PAY_ID = '01ARZ3NDEKTSV4RRFFQ69G5F60';
const JL_ID = '01ARZ3NDEKTSV4RRFFQ69G5F70';
const TOKEN = 'hdr.pay.sig';

test('Phase 4C Worker moneyValidation enforces strict shapes, bounds, dates & account code rules', () => {
  const createAcc = validateMoneyAccountCreateInput({
    name: 'DBBL Current',
    type: 'BANK',
    holderName: 'Dhaka Mart',
    reference: '110-120-3344',
    openingAmountMinor: 500_000,
    openingDate: '2026-10-01',
  });
  assert.equal(createAcc.type, 'BANK');
  assert.equal(createAcc.openingAmountMinor, 500_000);

  // Non-CASH account cannot set isDrawer = true
  assert.throws(() =>
    validateMoneyAccountCreateInput({ name: 'Bad Bank', type: 'BANK', isDrawer: true }),
  );
  // Opening amount > 0 requires openingDate
  assert.throws(() =>
    validateMoneyAccountCreateInput({ name: 'No Date', type: 'BANK', openingAmountMinor: 100 }),
  );
  // Invalid calendar date rejected
  assert.throws(() =>
    validateMoneyAccountCreateInput({ name: 'Bad Date', type: 'BANK', openingAmountMinor: 100, openingDate: '2026-02-30' }),
  );

  const patchAcc = validateMoneyAccountPatchInput({
    expectedVersion: 1,
    name: 'DBBL Main',
    status: 'ACTIVE',
  });
  assert.equal(patchAcc.expectedVersion, 1);
  assert.throws(() => validateMoneyAccountPatchInput({ expectedVersion: Number.MAX_SAFE_INTEGER, name: 'x' }));

  const listQ = validateMoneyAccountListQuery('includeInactive=true&asOf=2026-11-27');
  assert.equal(listQ.includeInactive, true);
  assert.equal(listQ.asOf, '2026-11-27');
  assert.throws(() => validateMoneyAccountListQuery('unknown=1'));

  const stmtQ = validateMoneyAccountStatementQuery('fromDate=2026-10-01&toDate=2026-10-31&kind=MOVEMENT&limit=25');
  assert.equal(stmtQ.kind, 'MOVEMENT');
  assert.equal(stmtQ.limit, 25);
  assert.throws(() => validateMoneyAccountStatementQuery('fromDate=2026-10-31&toDate=2026-10-01'));

  const startIn = validateCashStartInput({
    businessDate: '2026-11-27',
    openingAmountMinor: 100_000,
    counterpartAccountCode: 'OWNER_CAPITAL',
    note: 'Morning float',
    operationId: OP_ID,
  });
  assert.equal(startIn.openingAmountMinor, 100_000);

  const closeIn = validateCashCloseInput({
    countedClosingMinor: 95_000,
    reason: 'Shortage counted',
    operationId: OP_ID,
  });
  assert.equal(closeIn.countedClosingMinor, 95_000);

  const reopenIn = validateCashReopenInput({ reason: 'Late cash sale', operationId: OP_ID });
  assert.equal(reopenIn.reason, 'Late cash sale');
  assert.throws(() => validateCashReopenInput({ reason: '   ', operationId: OP_ID }));

  const transferIn = validateMoneyMovementCreateInput({
    kind: 'TRANSFER',
    fromAccountCode: `CASH:${ACC_CASH_ID}`,
    toAccountCode: `BANK:${ACC_BANK_ID}`,
    amountMinor: 250_000,
    businessDate: '2026-11-27',
    reference: 'DEP-01',
    note: 'Bank deposit',
    operationId: OP_ID,
  });
  assert.equal(transferIn.kind, 'TRANSFER');
  // Same account transfer rejected
  assert.throws(() =>
    validateMoneyMovementCreateInput({
      kind: 'TRANSFER',
      fromAccountCode: `CASH:${ACC_CASH_ID}`,
      toAccountCode: `CASH:${ACC_CASH_ID}`,
      amountMinor: 100,
      businessDate: '2026-11-27',
      reference: null,
      note: null,
      operationId: OP_ID,
    }),
  );

  const custPay = validateCustomerPaymentInput({
    customerPartyId: PARTY_CUST_ID,
    accountCode: `BANK:${ACC_BANK_ID}`,
    amountMinor: 150_000,
    saleIds: [],
    note: 'Partial due',
    businessDate: '2026-11-27',
  });
  assert.equal(custPay.amountMinor, 150_000);

  const suppPay = validateSupplierPaymentInput({
    supplierPartyId: PARTY_SUPP_ID,
    accountCode: `CASH:${ACC_CASH_ID}`,
    amountMinor: 80_000,
    purchaseId: null,
    note: null,
    businessDate: '2026-11-27',
  });
  assert.equal(suppPay.amountMinor, 80_000);

  const voidIn = validatePaymentVoidInput({ expectedVersion: 1, reason: 'Duplicate entry' });
  assert.equal(voidIn.expectedVersion, 1);
  assert.throws(() => validatePaymentVoidInput({ expectedVersion: 1, reason: '' }));
});

test('Phase 4C Worker DTO shapes pass ALL strict frontend Money, Cash Session, Transfer & Counter decoders verbatim', async () => {
  // Direct decoder checks
  const acctList = decodeMoneyAccountList({
    accounts: [
      {
        id: ACC_CASH_ID,
        name: 'Main Cash',
        type: 'CASH',
        holderName: null,
        reference: null,
        isDrawer: true,
        status: 'ACTIVE',
        balanceMinor: 120_000,
        openingAmountMinor: null,
        openingDate: null,
        version: 1,
      },
      {
        id: ACC_BANK_ID,
        name: 'DBBL',
        type: 'BANK',
        holderName: 'Dhaka Mart',
        reference: '110-220',
        isDrawer: false,
        status: 'ACTIVE',
        balanceMinor: 500_000,
        openingAmountMinor: 500_000,
        openingDate: '2026-10-01',
        version: 1,
      },
    ],
    totalCashMinor: 120_000,
    totalBankMinor: 500_000,
    totalMfsMinor: 0,
    totalLoanMinor: 0,
  });
  assert.equal(acctList.accounts.length, 2);

  const stmt = decodeMoneyAccountStatement({
    accountId: ACC_CASH_ID,
    accountName: 'Main Cash',
    type: 'CASH',
    openingBalanceMinor: 0,
    closingBalanceMinor: 120_000,
    totalInMinor: 120_000,
    totalOutMinor: 0,
    rows: [
      {
        journalLineId: JL_ID,
        businessDate: '2026-11-27',
        createdAt: '2026-11-27T06:00:00.000Z',
        sourceType: 'CUSTOMER_PAYMENT',
        sourceNumber: 'RCP-000001',
        sourceId: PAY_ID,
        description: 'Customer receipt',
        reference: 'RCP-000001',
        amountMinor: 120_000,
        debitMinor: 120_000,
        creditMinor: 0,
        runningBalanceMinor: 120_000,
      },
    ],
    page: { nextCursor: null, hasMore: false },
  });
  assert.equal(stmt.rows.length, 1);

  // Wire-level frontend client decoders
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { location: { origin: 'https://app.hisabiq.test' } };

  const sampleSession = {
    id: SESSION_ID,
    number: 'CS-000001',
    accountId: ACC_CASH_ID,
    accountName: 'Main Cash',
    businessDate: '2026-11-27',
    status: 'OPEN',
    openingAmountMinor: 100_000,
    previousClosingMinor: null,
    cashInMinor: 20_000,
    cashOutMinor: 0,
    expectedClosingMinor: 120_000,
    openedAt: '2026-11-27T04:00:00.000Z',
    openedByName: 'Owner',
    closes: [],
    version: 1,
  };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const json = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

    if (url.pathname === '/api/v1/money/day') {
      return json({
        enabled: true,
        drawerAccountId: ACC_CASH_ID,
        businessDate: '2026-11-27',
        todaySession: sampleSession,
        blockedByDate: null,
        blockedSession: null,
        previousClosingMinor: null,
        drawerBalanceMinor: 120_000,
        canReopenToday: false,
      });
    }
    if (url.pathname === '/api/v1/money/daily-cash') {
      return json({
        rows: [
          {
            sessionId: SESSION_ID,
            businessDate: '2026-11-27',
            status: 'CLOSED',
            openingAmountMinor: 100_000,
            cashInMinor: 20_000,
            cashOutMinor: 0,
            expectedClosingMinor: 120_000,
            countedClosingMinor: 120_000,
            differenceMinor: 0,
            differenceKind: 'MATCHED',
            differenceReason: null,
            wasReopened: false,
          },
        ],
        page: { nextCursor: null, hasMore: false },
      });
    }
    if (url.pathname === '/api/v1/money/accounts') {
      return json(acctList);
    }
    if (url.pathname === '/api/v1/money/day/start' && init?.method === 'POST') {
      return json({ data: sampleSession }, 201);
    }
    if (url.pathname === `/api/v1/money/day/${SESSION_ID}/close` && init?.method === 'POST') {
      return json({
        data: {
          ...sampleSession,
          status: 'CLOSED',
          version: 2,
          closes: [
            {
              id: CLOSE_ID,
              status: 'ACTIVE',
              openingAmountMinor: 100_000,
              cashInMinor: 20_000,
              cashOutMinor: 0,
              expectedClosingMinor: 120_000,
              countedClosingMinor: 120_000,
              differenceMinor: 0,
              differenceKind: 'MATCHED',
              differenceReason: null,
              reopenReason: null,
              closedAt: '2026-11-27T14:00:00.000Z',
              closedByName: 'Owner',
              supersededAt: null,
            },
          ],
        },
      });
    }
    if (url.pathname === `/api/v1/money/day/${SESSION_ID}/reopen` && init?.method === 'POST') {
      return json({ data: { ...sampleSession, status: 'OPEN', version: 3 } });
    }
    if (url.pathname === '/api/v1/money/movements' && init?.method === 'POST') {
      return json(
        {
          data: {
            id: MOVE_ID,
            number: 'MM-000001',
            kind: 'TRANSFER',
            fromAccountCode: `CASH:${ACC_CASH_ID}`,
            fromAccountName: 'Main Cash',
            toAccountCode: `BANK:${ACC_BANK_ID}`,
            toAccountName: 'DBBL',
            amountMinor: 50_000,
            businessDate: '2026-11-27',
            reference: 'DEP-1',
            note: 'Deposit',
            createdAt: '2026-11-27T08:00:00.000Z',
          },
        },
        201,
      );
    }
    if (url.pathname === '/api/v1/customer-payments' && init?.method === 'POST') {
      return json(
        {
          data: {
            id: PAY_ID,
            number: 'RCP-000001',
            customerPartyId: PARTY_CUST_ID,
            customerName: 'Rahim',
            accountCode: `BANK:${ACC_BANK_ID}`,
            accountName: 'DBBL',
            amountMinor: 100_000,
            settledMinor: 0,
            advanceMinor: 100_000,
            businessDate: '2026-11-27',
            note: 'Receipt',
            allocations: [],
            status: 'POSTED',
            entryMode: 'COUNTER_RECEIPT',
            voidReason: null,
            version: 1,
          },
        },
        201,
      );
    }
    if (url.pathname === '/api/v1/suppliers/payments' && init?.method === 'POST') {
      return json(
        {
          data: {
            id: PAY_ID,
            number: 'PAY-000001',
            supplierPartyId: PARTY_SUPP_ID,
            supplierName: 'Karim Mills',
            accountCode: `BANK:${ACC_BANK_ID}`,
            accountName: 'DBBL',
            amountMinor: 60_000,
            businessDate: '2026-11-27',
            note: null,
            allocations: [],
            outstandingAfterMinor: 40_000,
            createdAt: '2026-11-27T09:00:00.000Z',
            status: 'POSTED',
            entryMode: 'COUNTER_PAYMENT',
            voidReason: null,
            version: 1,
          },
        },
        201,
      );
    }
    throw new Error(`Unexpected ${init?.method} ${url.pathname}`);
  }) as typeof fetch;

  try {
    const day = await fetchCashDay(TOKEN);
    assert.equal(day.enabled, true);
    const hist = await fetchCashHistory(TOKEN);
    assert.equal(hist.rows.length, 1);
    const accts = await fetchCashAccounts(TOKEN);
    assert.equal(accts.length, 2);

    const started = await startCashDay(TOKEN, {
      businessDate: '2026-11-27',
      openingAmountMinor: 100_000,
      counterpartAccountCode: null,
      note: null,
      operationId: OP_ID,
    });
    assert.equal(started.number, 'CS-000001');

    const closed = await closeCashDay(TOKEN, SESSION_ID, {
      countedClosingMinor: 120_000,
      reason: null,
      operationId: OP_ID,
    });
    assert.equal(closed.status, 'CLOSED');

    const reopened = await reopenCashDay(TOKEN, SESSION_ID, {
      reason: 'Late sale',
      operationId: OP_ID,
    });
    assert.equal(reopened.status, 'OPEN');

    const transfer = await recordVerifiedMoneyTransfer(TOKEN, {
      kind: 'TRANSFER',
      from: acctList.accounts[0],
      to: acctList.accounts[1],
      amount: '500',
      businessDate: '2026-11-27',
      operationId: OP_ID,
      reference: 'DEP-1',
      note: 'Deposit',
    });
    assert.equal(transfer.number, 'MM-000001');

    const custRes = await recordSingleAccountCounterSettlement(TOKEN, {
      kind: 'CUSTOMER_RECEIPT',
      partyId: PARTY_CUST_ID,
      sources: [{ method: 'Bank', account: acctList.accounts[1], amount: '1000' }],
      operationId: OP_ID,
      businessDate: '2026-11-27',
      note: 'Receipt',
    });
    assert.equal(custRes.kind, 'CUSTOMER_RECEIPT');

    const suppRes = await recordSingleAccountCounterSettlement(TOKEN, {
      kind: 'SUPPLIER_PAYMENT',
      partyId: PARTY_SUPP_ID,
      sources: [{ method: 'Bank', account: acctList.accounts[1], amount: '600' }],
      operationId: OP_ID,
      businessDate: '2026-11-27',
    });
    assert.equal(suppRes.kind, 'SUPPLIER_PAYMENT');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
  }
});
