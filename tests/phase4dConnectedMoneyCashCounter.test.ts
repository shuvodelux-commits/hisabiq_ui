import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { resolveConnectedModule } from '../src/integration/moduleRegistry.ts';
import {
  canCreateMoneyMovement,
  canManageMoneyAccounts,
  canRecordCustomerPayment,
  canRecordSupplierPayment,
  canViewAnyMoneyAccount,
  canViewBankAccounts,
  canViewCashAccounts,
  canViewCashDay,
  canViewCustomerPayments,
  canViewSupplierPayments,
  createMoneyAccount,
  decodeCustomerPaymentEnvelope,
  decodeCustomerPaymentList,
  decodeMoneyAccountEnvelope,
  decodeMoneyMovementList,
  decodeSupplierPaymentEnvelope,
  decodeSupplierPaymentList,
  formatMinorBdt,
  hasAnyMoneyAccess,
  readCustomerPayments,
  readMoneyMovements,
  readSupplierPayments,
  updateMoneyAccount,
  voidCustomerPayment,
  voidSupplierPayment,
} from '../src/integration/money-writes.ts';

const ULID_1 = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const ULID_2 = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const ULID_3 = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const ULID_OP = '01ARZ3NDEKTSV4RRFFQ69G5FAY';

function withStubbedFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  fn: () => Promise<void>,
): Promise<void> {
  const prevFetch = globalThis.fetch;
  const prevLocation = (globalThis as { location?: unknown }).location;
  (globalThis as { location?: unknown }).location = { origin: 'https://hisabiq.local' };
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return Promise.resolve(handler(url, init));
  };
  return fn().finally(() => {
    globalThis.fetch = prevFetch;
    if (prevLocation === undefined) delete (globalThis as { location?: unknown }).location;
    else (globalThis as { location?: unknown }).location = prevLocation;
  });
}

test('Phase 4D moduleRegistry marks /app/finance, /app/counter, and /app/accounts as live', () => {
  assert.equal(resolveConnectedModule('/app/finance').status, 'live');
  assert.equal(resolveConnectedModule('/app/counter').status, 'live');
  assert.equal(resolveConnectedModule('/app/accounts').status, 'live');
  assert.equal(resolveConnectedModule('/app/pos').status, 'live');
  assert.equal(resolveConnectedModule('/app/sales').status, 'live');
  assert.equal(resolveConnectedModule('/app/purchases').status, 'live');
  assert.equal(resolveConnectedModule('/app/expenses').status, 'live');
  assert.equal(resolveConnectedModule('/app/quotations').status, 'live');
  assert.equal(resolveConnectedModule('/app/vendors').status, 'pending');
});

test('Phase 4D permission helpers enforce strict RBAC visibility and action gating', () => {
  assert.equal(hasAnyMoneyAccess([]), false);
  assert.equal(hasAnyMoneyAccess(['catalog.product.view']), false);
  assert.equal(hasAnyMoneyAccess(['cash.daily.view']), true);
  assert.equal(hasAnyMoneyAccess(['cash.account.view']), true);

  assert.equal(canViewCashAccounts(['cash.account.view']), true);
  assert.equal(canViewBankAccounts(['cash.account.view']), false);
  assert.equal(canViewCashAccounts(['money.account.manage']), true);
  assert.equal(canViewBankAccounts(['money.account.manage']), true);
  assert.equal(canViewAnyMoneyAccount(['bank.account.view']), true);
  assert.equal(canManageMoneyAccounts(['bank.account.view']), false);
  assert.equal(canViewCashDay(['cash.daily.view']), true);

  assert.equal(canCreateMoneyMovement(['money.movement.create']), false);
  assert.equal(canCreateMoneyMovement(['money.movement.create', 'cash.account.view']), true);

  assert.equal(canRecordCustomerPayment(['sale.payment.record', 'party.customer.view']), false);
  assert.equal(
    canRecordCustomerPayment(['sale.payment.record', 'party.customer.view', 'cash.account.view']),
    true,
  );
  assert.equal(
    canRecordSupplierPayment(['purchase.payment.record', 'party.supplier.view', 'bank.account.view']),
    true,
  );
  assert.equal(canViewCustomerPayments(['sale.invoice.view', 'cash.account.view']), true);
  assert.equal(canViewSupplierPayments(['purchase.bill.view', 'bank.account.view']), true);
});

test('formatMinorBdt formats exact integer poisha using South Asian grouping', () => {
  assert.equal(formatMinorBdt(0), '৳0');
  assert.equal(formatMinorBdt(500_000), '৳5,000');
  assert.equal(formatMinorBdt(12_345_678), '৳1,23,456.78');
  assert.equal(formatMinorBdt(-250_050), '−৳2,500.50');
  assert.equal(formatMinorBdt(Number.NaN), '৳0');
});

test('strict money-writes decoders accept valid Worker DTOs and reject malformed payloads', () => {
  const validAccount = {
    id: ULID_1,
    name: 'City Bank Main',
    type: 'BANK',
    holderName: 'Rahman Traders',
    reference: '11022033',
    isDrawer: false,
    status: 'ACTIVE',
    balanceMinor: 5_000_000,
    openingAmountMinor: 5_000_000,
    openingDate: '2026-10-01',
    version: 1,
  };
  assert.equal(decodeMoneyAccountEnvelope({ data: validAccount }).name, 'City Bank Main');
  assert.throws(() => decodeMoneyAccountEnvelope({ data: { ...validAccount, extra: true } }));
  assert.throws(() => decodeMoneyAccountEnvelope({ data: { ...validAccount, version: 0 } }));
  assert.throws(() => decodeMoneyAccountEnvelope({ data: { ...validAccount, openingDate: '2026-02-30' } }));

  const validMovement = {
    id: ULID_2,
    number: 'MM-000001',
    kind: 'TRANSFER',
    fromAccountCode: `BANK:${ULID_1}`,
    fromAccountName: 'City Bank Main',
    toAccountCode: `CASH:${ULID_3}`,
    toAccountName: 'Main Cash',
    amountMinor: 250_000,
    businessDate: '2026-10-15',
    reference: 'DEP-1',
    note: 'Float transfer',
    createdAt: '2026-10-15T10:00:00.000Z',
  };
  assert.equal(
    decodeMoneyMovementList({ data: [validMovement], page: { nextCursor: null, hasMore: false } }).data.length,
    1,
  );
  assert.throws(() =>
    decodeMoneyMovementList({ data: [validMovement], page: { nextCursor: null, hasMore: true } }),
  );
  assert.throws(() =>
    decodeMoneyMovementList({
      data: [{ ...validMovement, amountMinor: 0 }],
      page: { nextCursor: null, hasMore: false },
    }),
  );

  const validCustPay = {
    id: ULID_2,
    number: 'RCP-000001',
    customerPartyId: ULID_1,
    customerName: 'Karim Enterprise',
    accountCode: `CASH:${ULID_3}`,
    accountName: 'Main Cash',
    amountMinor: 120_000,
    settledMinor: 100_000,
    advanceMinor: 20_000,
    businessDate: '2026-10-15',
    note: null,
    allocations: [{ saleId: ULID_3, saleNumber: 'SL-000001', amountMinor: 100_000 }],
    status: 'POSTED',
    entryMode: 'SINGLE_ACCOUNT',
    voidReason: null,
    version: 1,
  };
  assert.equal(decodeCustomerPaymentEnvelope({ data: validCustPay }).number, 'RCP-000001');
  assert.equal(
    decodeCustomerPaymentList({ data: [validCustPay], page: { nextCursor: ULID_2, hasMore: true } }).page.nextCursor,
    ULID_2,
  );
  assert.throws(() =>
    decodeCustomerPaymentEnvelope({ data: { ...validCustPay, settledMinor: 50_000, advanceMinor: 20_000 } }),
  );

  const validSuppPay = {
    id: ULID_2,
    number: 'PAY-000001',
    supplierPartyId: ULID_1,
    supplierName: 'Padma Distributors',
    accountCode: `BANK:${ULID_3}`,
    accountName: 'Shop bKash',
    amountMinor: 150_000,
    businessDate: '2026-10-15',
    note: 'Partial payment',
    allocations: [],
    outstandingAfterMinor: 50_000,
    createdAt: '2026-10-15T11:00:00.000Z',
    status: 'POSTED',
    entryMode: 'SINGLE_ACCOUNT',
    voidReason: null,
    version: 1,
  };
  assert.equal(decodeSupplierPaymentEnvelope({ data: validSuppPay }).outstandingAfterMinor, 50_000);
  assert.equal(
    decodeSupplierPaymentList({ data: [validSuppPay], page: { nextCursor: null, hasMore: false } }).data.length,
    1,
  );
  assert.throws(() =>
    decodeSupplierPaymentEnvelope({ data: { ...validSuppPay, status: 'DRAFT' } }),
  );
});

test('money-writes transports send exact HTTP methods, headers, CAS versions and reject invalid client inputs', async () => {
  const calls: Array<{ url: string; method: string; idempotencyKey: string | null; body: unknown }> = [];

  await withStubbedFetch(
    (url, init) => {
      const headers = new Headers(init?.headers);
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({
        url,
        method: init?.method ?? 'GET',
        idempotencyKey: headers.get('Idempotency-Key'),
        body,
      });

      if (url.endsWith('/api/v1/money/accounts') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            data: {
              id: ULID_1,
              name: 'City Bank',
              type: 'BANK',
              holderName: 'Owner',
              reference: 'ACC-1',
              isDrawer: false,
              status: 'ACTIVE',
              balanceMinor: 500_000,
              openingAmountMinor: 500_000,
              openingDate: '2026-10-01',
              version: 1,
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes(`/api/v1/money/accounts/${ULID_1}`) && init?.method === 'PATCH') {
        return new Response(
          JSON.stringify({
            data: {
              id: ULID_1,
              name: 'City Bank Corporate',
              type: 'BANK',
              holderName: 'Owner',
              reference: 'ACC-1',
              isDrawer: false,
              status: 'ACTIVE',
              balanceMinor: 500_000,
              openingAmountMinor: 500_000,
              openingDate: '2026-10-01',
              version: 2,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/v1/money/movements')) {
        return new Response(JSON.stringify({ data: [], page: { nextCursor: null, hasMore: false } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes(`/api/v1/customer-payments/${ULID_2}/void`)) {
        return new Response(
          JSON.stringify({
            data: {
              id: ULID_2,
              number: 'RCP-000001',
              customerPartyId: ULID_1,
              customerName: 'Karim',
              accountCode: `CASH:${ULID_3}`,
              accountName: 'Main Cash',
              amountMinor: 50_000,
              settledMinor: 50_000,
              advanceMinor: 0,
              businessDate: '2026-10-15',
              note: null,
              allocations: [],
              status: 'VOIDED',
              entryMode: 'SINGLE_ACCOUNT',
              voidReason: 'Entered twice',
              version: 2,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes(`/api/v1/suppliers/payments/${ULID_2}/void`)) {
        return new Response(
          JSON.stringify({
            data: {
              id: ULID_2,
              number: 'PAY-000001',
              supplierPartyId: ULID_1,
              supplierName: 'Padma',
              accountCode: `BANK:${ULID_3}`,
              accountName: 'City Bank',
              amountMinor: 50_000,
              businessDate: '2026-10-15',
              note: null,
              allocations: [],
              outstandingAfterMinor: 50_000,
              createdAt: '2026-10-15T11:00:00.000Z',
              status: 'VOIDED',
              entryMode: 'SINGLE_ACCOUNT',
              voidReason: 'Wrong supplier',
              version: 2,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ data: [], page: { nextCursor: null, hasMore: false } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
    async () => {
      const created = await createMoneyAccount(
        'jwt-token-1',
        {
          name: 'City Bank',
          type: 'BANK',
          holderName: 'Owner',
          reference: 'ACC-1',
          openingAmountMinor: 500_000,
          openingDate: '2026-10-01',
        },
        ULID_OP,
      );
      assert.equal(created.id, ULID_1);
      assert.equal(calls[0]?.idempotencyKey, ULID_OP);

      const patched = await updateMoneyAccount('jwt-token-1', ULID_1, {
        expectedVersion: 1,
        name: 'City Bank Corporate',
      });
      assert.equal(patched.version, 2);
      assert.equal((calls[1]?.body as { expectedVersion: number }).expectedVersion, 1);

      await readMoneyMovements('jwt-token-1', { search: 'DEP', limit: 25 });
      assert.match(calls[2]?.url ?? '', /\/api\/v1\/money\/movements\?search=DEP&limit=25$/);

      await readCustomerPayments('jwt-token-1', { fromDate: '2026-10-01', toDate: '2026-10-31' });
      await readSupplierPayments('jwt-token-1', { limit: 10 });

      const voidedCust = await voidCustomerPayment('jwt-token-1', ULID_2, {
        expectedVersion: 1,
        reason: 'Entered twice',
      });
      assert.equal(voidedCust.status, 'VOIDED');

      const voidedSupp = await voidSupplierPayment('jwt-token-1', ULID_2, {
        expectedVersion: 1,
        reason: 'Wrong supplier',
      });
      assert.equal(voidedSupp.status, 'VOIDED');

      // Client-side validation fails closed before fetch
      await assert.rejects(() =>
        readMoneyMovements('jwt-token-1', { fromDate: '2026-10-20', toDate: '2026-10-01' }),
      );
      await assert.rejects(() =>
        voidCustomerPayment('jwt-token-1', ULID_2, { expectedVersion: 1, reason: '   ' }),
      );
    },
  );
});

test('Phase 4D connected workspace & shell contain zero legacy /api/bank/ or preview-store imports', () => {
  const files = [
    'src/integration/ConnectedAppShell.tsx',
    'src/integration/ConnectedFinanceWorkspace.tsx',
    'src/integration/ConnectedMoneyAccountFormDialog.tsx',
    'src/integration/ConnectedMoneyTransferDialog.tsx',
    'src/integration/money-writes.ts',
  ];
  for (const rel of files) {
    const content = readFileSync(path.resolve(process.cwd(), rel), 'utf8');
    assert.doesNotMatch(
      content,
      /from\s+['"][^'"]*(?:bankEntryApi|erpDemoStore|financePreviewStore)[^'"]*['"]|\/api\/bank\//,
      `${rel} must not import legacy bank API or preview stores`,
    );
  }
});
