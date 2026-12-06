import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ApiError } from '../src/integration/errors.ts';
import { resolveConnectedModule } from '../src/integration/moduleRegistry.ts';
import {
  addConnectedPurchaseLandedCost,
  canAddPurchaseLandedCost,
  canCreatePurchase,
  canCreatePurchaseReturn,
  canManagePurchaseDrafts,
  canSavePurchaseDraft,
  canViewPurchaseCosts,
  canViewPurchaseDrafts,
  canViewPurchaseProducts,
  canViewPurchaseReturns,
  canViewPurchases,
  canViewPurchaseSuppliers,
  canVoidPurchase,
  computePurchaseLineTotalMinor,
  computePurchaseReturnLineValue,
  computePurchaseTotals,
  decodePurchaseReturnEnvelope,
  decodeReturnablePurchase,
  formatActualUnitCost,
  hasAnyPurchasesAccess,
  postConnectedPurchase,
  postConnectedPurchaseReturn,
  readReturnablePurchase,
  voidConnectedPurchase,
  wireMoneyAccountCode,
} from '../src/integration/purchase-writes.ts';

const ORIGIN = 'https://hisabiq.example';
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.phase5d.token';
const ULID_1 = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const ULID_2 = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const ULID_3 = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const ULID_4 = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const ULID_5 = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
const ULID_6 = '01ARZ3NDEKTSV4RRFFQ69G5FB0';

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function mockFetch(
  t: test.TestContext,
  handler: (call: RecordedCall) => { status: number; body: unknown },
): RecordedCall[] {
  const calls: RecordedCall[] = [];
  const prevFetch = globalThis.fetch;
  const prevLocation = (globalThis as { location?: unknown }).location;
  (globalThis as { location?: unknown }).location = { origin: ORIGIN };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    if (init?.headers) {
      new Headers(init.headers).forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
    }
    const rawBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const call: RecordedCall = { url, method: init?.method ?? 'GET', headers, body: rawBody };
    calls.push(call);
    const reply = handler(call);
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  t.after(() => {
    globalThis.fetch = prevFetch;
    if (prevLocation === undefined) delete (globalThis as { location?: unknown }).location;
    else (globalThis as { location?: unknown }).location = prevLocation;
  });

  return calls;
}

function makeServerPurchaseFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: ULID_1,
    number: 'PUR-000001',
    version: 1,
    supplierPartyId: ULID_2,
    supplierName: 'Padma Wholesale',
    supplierBillRef: 'SUP-99',
    businessDate: '2026-11-28',
    dueDate: '2026-12-10',
    status: 'POSTED',
    notes: 'Initial delivery',
    lines: [
      {
        id: ULID_3,
        productId: ULID_4,
        productName: 'Miniket Rice 50kg',
        unitName: 'Bag',
        qty: 2000,
        expiryDate: null,
        lotId: ULID_5,
        unitPriceMinor: 320_000,
        lineTotalMinor: 640_000,
        discountShareMinor: 10_000,
        extraCostShareMinor: 20_000,
        actualUnitCost: 3_250_000,
      },
    ],
    warnings: [],
    createdAt: '2026-11-28T10:00:00.000Z',
    itemsTotalMinor: 640_000,
    discountMinor: 10_000,
    extraCostMinor: 20_000,
    landedCosts: [
      {
        id: ULID_6,
        category: 'TRANSPORT',
        method: 'BY_VALUE',
        amountMinor: 20_000,
        inventoryShareMinor: 20_000,
        cogsShareMinor: 0,
        businessDate: '2026-11-28',
        addedLater: false,
        description: 'Truck fare',
        allocations: [{ purchaseLineId: ULID_3, amountMinor: 20_000 }],
      },
    ],
    grandTotalMinor: 630_000,
    paidMinor: 300_000,
    dueMinor: 330_000,
    paidAccountCode: `CASH:${ULID_6}`,
    paidAccountName: 'Main Cash',
    payments: [
      {
        id: ULID_6,
        number: 'PV-000001',
        businessDate: '2026-11-28',
        accountName: 'Main Cash',
        amountMinor: 300_000,
      },
    ],
    ...overrides,
  };
}

test('Phase 5D moduleRegistry activates /app/purchases, /app/purchases/new, /app/expenses, and /app/quotations while keeping /app/vendors pending', () => {
  assert.equal(resolveConnectedModule('/app/purchases').status, 'live');
  assert.equal(resolveConnectedModule('/app/purchases/new').status, 'live');
  assert.equal(resolveConnectedModule('/app/expenses').status, 'live');
  assert.equal(resolveConnectedModule('/app/quotations').status, 'live');
  assert.equal(resolveConnectedModule('/app/vendors').status, 'pending');
});

test('Phase 5D RBAC predicates match Worker purchaseStore rules exactly', () => {
  assert.equal(hasAnyPurchasesAccess([]), false);
  assert.equal(hasAnyPurchasesAccess(['catalog.product.view']), false);
  assert.equal(hasAnyPurchasesAccess(['purchase.bill.view']), true);
  assert.equal(hasAnyPurchasesAccess(['purchase.bill.create']), true);
  assert.equal(hasAnyPurchasesAccess(['purchase.return.create']), false); // requires inventory.cost.view
  assert.equal(hasAnyPurchasesAccess(['purchase.return.create', 'inventory.cost.view']), true);

  assert.equal(canViewPurchases(['purchase.bill.view']), true);
  assert.equal(canCreatePurchase(['purchase.bill.create']), true);
  assert.equal(canViewPurchaseSuppliers(['party.supplier.view']), true);
  assert.equal(canViewPurchaseProducts(['catalog.product.view']), true);
  assert.equal(canViewPurchaseCosts(['inventory.cost.view']), true);
  assert.equal(canAddPurchaseLandedCost(['purchase.bill.create']), true);
  assert.equal(canVoidPurchase(['purchase.bill.create']), true);

  // Draft RBAC: view requires bill.view + cost.view; save requires bill.create + cost.view; manage requires all three
  assert.equal(canViewPurchaseDrafts(['purchase.bill.view']), false);
  assert.equal(canViewPurchaseDrafts(['purchase.bill.view', 'inventory.cost.view']), true);
  assert.equal(canSavePurchaseDraft(['purchase.bill.create']), false);
  assert.equal(canSavePurchaseDraft(['purchase.bill.create', 'inventory.cost.view']), true);
  assert.equal(canManagePurchaseDrafts(['purchase.bill.create', 'inventory.cost.view']), false);
  assert.equal(canManagePurchaseDrafts(['purchase.bill.view', 'inventory.cost.view']), false);
  assert.equal(
    canManagePurchaseDrafts(['purchase.bill.view', 'purchase.bill.create', 'inventory.cost.view']),
    true,
  );

  // Purchase return create/view require inventory.cost.view
  assert.equal(canCreatePurchaseReturn(['purchase.return.create']), false);
  assert.equal(canCreatePurchaseReturn(['purchase.return.create', 'inventory.cost.view']), true);
  assert.equal(canViewPurchaseReturns(['purchase.bill.view']), false);
  assert.equal(canViewPurchaseReturns(['purchase.bill.view', 'inventory.cost.view']), true);
  assert.equal(canViewPurchaseReturns(['purchase.return.create', 'inventory.cost.view']), true);
});

test('Phase 5D exact BigInt math separates capitalized inventory cost vs supplier-billed payable grand total', () => {
  // 2.5 units @ ৳125.50 = ৳313.75 (31375 poisha)
  assert.equal(computePurchaseLineTotalMinor(2500, 12_550), 31_375);

  const preview = computePurchaseTotals(
    [
      { qtyMilli: 2000, unitPriceMinor: 320_000 }, // 640,000
      { qtyMilli: 1500, unitPriceMinor: 40_000 }, // 60,000
    ],
    10_000, // discount
    [
      { amountMinor: 20_000, paidAccountCode: `BANK:${ULID_6}` }, // paid directly via MFS/Bank -> does NOT add to AP
      { amountMinor: 15_000, paidAccountCode: null }, // accrued on supplier bill -> DOES add to AP
    ],
    [{ amountMinor: 400_000 }],
  );

  assert.equal(preview.itemsTotalMinor, 700_000);
  assert.equal(preview.discountMinor, 10_000);
  assert.equal(preview.extraCostMinor, 35_000);
  assert.equal(preview.paidLandedCostMinor, 20_000);
  assert.equal(preview.supplierBilledExtraCostMinor, 15_000);
  assert.equal(preview.totalInventoryCostMinor, 725_000); // 700k - 10k + 35k
  assert.equal(preview.supplierGrandTotalMinor, 705_000); // 700k - 10k + 15k (excludes directly paid 20k)
  assert.equal(preview.paidTotalMinor, 400_000);
  assert.equal(preview.dueMinor, 305_000);
  assert.equal(preview.advanceMinor, 0);

  // Overpayment produces exact supplier advanceMinor and zero dueMinor
  const overpaid = computePurchaseTotals(
    [{ qtyMilli: 1000, unitPriceMinor: 100_000 }],
    0,
    [],
    [{ amountMinor: 125_000 }],
  );
  assert.equal(overpaid.dueMinor, 0);
  assert.equal(overpaid.advanceMinor, 25_000);

  // Scale-4 actual unit cost formatting
  assert.equal(formatActualUnitCost(1_000_000), '100.00');
  assert.equal(formatActualUnitCost(12_550), '1.255');
  assert.equal(formatActualUnitCost(12_505), '1.2505');
  assert.equal(formatActualUnitCost(0), '0.00');

  // Wire money account codes: CASH -> CASH:<id>, BANK & MFS -> BANK:<id>
  assert.equal(wireMoneyAccountCode({ id: ULID_1, type: 'CASH' }), `CASH:${ULID_1}`);
  assert.equal(wireMoneyAccountCode({ id: ULID_2, type: 'BANK' }), `BANK:${ULID_2}`);
  assert.equal(wireMoneyAccountCode({ id: ULID_3, type: 'MFS' }), `BANK:${ULID_3}`);
});

test('Phase 5D computePurchaseReturnLineValue matches server final-lot plug and proportional half-up rounding', () => {
  const line = {
    qtyReceived: 3000, // 3 units
    qtyReturnable: 2000, // 2 remaining returnable
    billedNetMinor: 100_000, // ৳1,000.00
    valueReturnedMinor: 33_333, // 1 already returned for ৳333.33
  };
  // Partial return of 1 unit: roundHalfUp(100000 * 1000 / 3000) = 33333
  assert.equal(computePurchaseReturnLineValue(line, 1000), 33_333);
  // Full remaining return (2 units === qtyReturnable): exact plug 100000 - 33333 = 66667
  assert.equal(computePurchaseReturnLineValue(line, 2000), 66_667);
  assert.equal(computePurchaseReturnLineValue(line, 0), 0);
});

test('Phase 5D postConnectedPurchase sends strict Idempotency-Key, multi-unit, landedCosts, payments & draftId', async (t) => {
  const calls = mockFetch(t, () => ({
    status: 201,
    body: { data: makeServerPurchaseFixture() },
  }));

  const res = await postConnectedPurchase(
    TOKEN,
    {
      supplierPartyId: ULID_2,
      supplierBillRef: 'SUP-99',
      businessDate: '2026-11-28',
      dueDate: '2026-12-10',
      notes: 'Initial delivery',
      discountMinor: 10_000,
      draftId: ULID_6,
      lines: [
        {
          productId: ULID_4,
          qty: 2000,
          purchaseUnitId: ULID_5,
          unitPriceMinor: 320_000,
        },
      ],
      landedCosts: [
        {
          category: 'TRANSPORT',
          method: 'BY_VALUE',
          amountMinor: 20_000,
          paidAccountCode: `BANK:${ULID_6}`,
          description: 'Truck fare',
        },
      ],
      payments: [{ accountCode: `CASH:${ULID_6}`, amountMinor: 300_000 }],
    },
    ULID_1,
  );

  assert.equal(res.data.number, 'PUR-000001');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, `${ORIGIN}/api/v1/purchases`);
  assert.equal(calls[0].headers['idempotency-key'], ULID_1);
  assert.deepEqual((calls[0].body as Record<string, unknown>).draftId, ULID_6);

  // Rejects invalid MANUAL allocation sum client-side (fail-closed, zero network call)
  await assert.rejects(
    () =>
      postConnectedPurchase(
        TOKEN,
        {
          supplierPartyId: ULID_2,
          lines: [{ productId: ULID_4, qty: 1000, unitPriceMinor: 10_000 }],
          landedCosts: [
            {
              category: 'LABOUR',
              method: 'MANUAL',
              amountMinor: 5_000,
              allocations: [{ lineIndex: 0, amountMinor: 4_000 }],
            },
          ],
        },
        ULID_1,
      ),
    (err: unknown) => err instanceof ApiError && err.kind === 'protocol',
  );
  assert.equal(calls.length, 1);
});

test('Phase 5D addConnectedPurchaseLandedCost and voidConnectedPurchase enforce strict wire contracts', async (t) => {
  const calls = mockFetch(t, (call) => {
    if (call.url.endsWith('/landed-costs')) {
      return {
        status: 201,
        body: { data: makeServerPurchaseFixture({ version: 2, extraCostMinor: 32_000 }) },
      };
    }
    return {
      status: 200,
      body: { data: makeServerPurchaseFixture({ version: 3, status: 'VOIDED' }) },
    };
  });

  const lcRes = await addConnectedPurchaseLandedCost(
    TOKEN,
    ULID_1,
    {
      category: 'LABOUR',
      method: 'MANUAL',
      amountMinor: 12_000,
      businessDate: '2026-11-28',
      description: 'Unloading',
      allocations: [{ purchaseLineId: ULID_3, amountMinor: 12_000 }],
    },
    ULID_2,
  );
  assert.equal(lcRes.data.version, 2);
  assert.equal(calls[0].headers['idempotency-key'], ULID_2);

  const voidRes = await voidConnectedPurchase(TOKEN, ULID_1, {
    expectedVersion: 2,
    reason: 'Duplicate invoice',
  });
  assert.equal(voidRes.data.status, 'VOIDED');
  assert.equal(calls[1].url, `${ORIGIN}/api/v1/purchases/${ULID_1}/void`);
});

test('Phase 5D readReturnablePurchase and postConnectedPurchaseReturn decode strictly and reject tampered payloads', async (t) => {
  const calls = mockFetch(t, (call) => {
    if (call.method === 'GET') {
      return {
        status: 200,
        body: {
          data: {
            purchaseId: ULID_1,
            number: 'PUR-000001',
            businessDate: '2026-11-28',
            supplierName: 'Padma Wholesale',
            supplierPartyId: ULID_2,
            grandTotalMinor: 630_000,
            outstandingMinor: 330_000,
            lines: [
              {
                purchaseLineId: ULID_3,
                productId: ULID_4,
                productName: 'Miniket Rice 50kg',
                unitName: 'Bag',
                lotId: ULID_5,
                qtyReceived: 2000,
                qtyReturned: 0,
                valueReturnedMinor: 0,
                costReturnedMinor: 0,
                qtyReturnable: 2000,
                qtyRemainingInLot: 2000,
                billedNetMinor: 630_000,
                actualUnitCost: 3_250_000,
              },
            ],
          },
        },
      };
    }
    return {
      status: 201,
      body: {
        data: {
          id: ULID_6,
          number: 'PR-000001',
          purchaseId: ULID_1,
          purchaseNumber: 'PUR-000001',
          supplierPartyId: ULID_2,
          supplierName: 'Padma Wholesale',
          businessDate: '2026-11-28',
          reason: 'DAMAGED',
          note: 'Torn bag',
          returnValueMinor: 315_000,
          receivedMinor: 100_000,
          creditMinor: 215_000,
          receiptAccountCode: `BANK:${ULID_5}`,
          receiptAccountName: 'Shop bKash',
          lines: [
            {
              id: ULID_4,
              purchaseLineId: ULID_3,
              productId: ULID_4,
              productName: 'Miniket Rice 50kg',
              unitName: 'Bag',
              qty: 1000,
              valueMinor: 315_000,
            },
          ],
          createdAt: '2026-11-28T11:00:00.000Z',
        },
      },
    };
  });

  const retState = await readReturnablePurchase(TOKEN, ULID_1);
  assert.equal(retState.data.number, 'PUR-000001');
  assert.equal(retState.data.lines[0].qtyRemainingInLot, 2000);

  const created = await postConnectedPurchaseReturn(
    TOKEN,
    {
      purchaseId: ULID_1,
      reason: 'DAMAGED',
      note: 'Torn bag',
      receivedMinor: 100_000,
      receiptAccountCode: `BANK:${ULID_5}`,
      lines: [{ purchaseLineId: ULID_3, qty: 1000 }],
    },
    ULID_2,
  );
  assert.equal(created.data.number, 'PR-000001');
  assert.equal(calls[1].headers['idempotency-key'], ULID_2);

  // Strict fail-closed decoders reject unexpected extra keys
  assert.throws(
    () => decodeReturnablePurchase({ data: { extra: true } }),
    (err: unknown) => err instanceof ApiError && err.kind === 'protocol',
  );
  assert.throws(
    () => decodePurchaseReturnEnvelope({ data: { id: ULID_1 }, extra: 1 }),
    (err: unknown) => err instanceof ApiError && err.kind === 'protocol',
  );
});

test('Phase 5D fail-closed client guards reject LOAN accounts, invalid dates, duplicates, non-VOIDED responses, and mismatched credit-only return account', async (t) => {
  const calls = mockFetch(t, (call) => {
    if (call.url.endsWith('/void')) {
      // Malformed server response claiming POSTED after void
      return { status: 200, body: { data: makeServerPurchaseFixture({ status: 'POSTED' }) } };
    }
    return {
      status: 201,
      body: {
        data: {
          id: ULID_6,
          number: 'PR-000002',
          purchaseId: ULID_1,
          purchaseNumber: 'PUR-000001',
          supplierPartyId: ULID_2,
          supplierName: 'Padma Wholesale',
          businessDate: '2026-11-28',
          reason: 'OTHER',
          note: null,
          returnValueMinor: 50_000,
          receivedMinor: 0,
          creditMinor: 50_000,
          receiptAccountCode: null,
          receiptAccountName: null,
          lines: [
            {
              id: ULID_4,
              purchaseLineId: ULID_3,
              productId: ULID_4,
              productName: 'Miniket Rice 50kg',
              unitName: 'Bag',
              qty: 1000,
              valueMinor: 50_000,
            },
          ],
          createdAt: '2026-11-28T12:00:00.000Z',
        },
      },
    };
  });

  // LOAN account rejected on purchase payment (zero network call)
  await assert.rejects(
    () =>
      postConnectedPurchase(
        TOKEN,
        {
          supplierPartyId: ULID_2,
          lines: [{ productId: ULID_4, qty: 1000, unitPriceMinor: 10_000 }],
          payments: [{ accountCode: `LOAN:${ULID_6}`, amountMinor: 10_000 }],
        },
        ULID_1,
      ),
    (err: unknown) => err instanceof ApiError && err.kind === 'protocol',
  );

  // Invalid calendar date 2026-02-30 rejected
  await assert.rejects(
    () =>
      postConnectedPurchase(
        TOKEN,
        {
          supplierPartyId: ULID_2,
          businessDate: '2026-02-30',
          lines: [{ productId: ULID_4, qty: 1000, unitPriceMinor: 10_000 }],
        },
        ULID_1,
      ),
    (err: unknown) => err instanceof ApiError && err.kind === 'protocol',
  );

  // Duplicate purchaseLineId in purchase return rejected
  await assert.rejects(
    () =>
      postConnectedPurchaseReturn(
        TOKEN,
        {
          purchaseId: ULID_1,
          reason: 'DAMAGED',
          receivedMinor: 0,
          lines: [
            { purchaseLineId: ULID_3, qty: 1000 },
            { purchaseLineId: ULID_3, qty: 1000 },
          ],
        },
        ULID_2,
      ),
    (err: unknown) => err instanceof ApiError && err.kind === 'protocol',
  );

  // Non-null receiptAccountCode when receivedMinor === 0 fails closed (P2-4)
  await assert.rejects(
    () =>
      postConnectedPurchaseReturn(
        TOKEN,
        {
          purchaseId: ULID_1,
          reason: 'OTHER',
          receivedMinor: 0,
          receiptAccountCode: `CASH:${ULID_6}`,
          lines: [{ purchaseLineId: ULID_3, qty: 1000 }],
        },
        ULID_2,
      ),
    (err: unknown) => err instanceof ApiError && err.kind === 'protocol',
  );

  assert.equal(calls.length, 0, 'All client-side protocol rejections must occur before network I/O');

  // Credit-only return (receivedMinor: 0, receiptAccountCode: null) succeeds cleanly
  const creditOnly = await postConnectedPurchaseReturn(
    TOKEN,
    {
      purchaseId: ULID_1,
      reason: 'OTHER',
      receivedMinor: 0,
      receiptAccountCode: null,
      lines: [{ purchaseLineId: ULID_3, qty: 1000 }],
    },
    ULID_2,
  );
  assert.equal(creditOnly.data.receivedMinor, 0);
  assert.equal(creditOnly.data.creditMinor, 50_000);
  assert.equal((calls[0].body as Record<string, unknown>).receiptAccountCode, null);

  // Void response returning POSTED instead of VOIDED fails closed
  await assert.rejects(
    () => voidConnectedPurchase(TOKEN, ULID_1, { expectedVersion: 1, reason: 'Bad bill' }),
    (err: unknown) => err instanceof ApiError && err.kind === 'protocol',
  );
});

test('Phase 5D connected purchase modules have zero preview/demo store imports', () => {
  const files = [
    'src/integration/purchase-writes.ts',
    'src/integration/ConnectedPurchaseEditorWorkspace.tsx',
    'src/integration/ConnectedPurchasesWorkspace.tsx',
  ];
  for (const rel of files) {
    const src = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
    assert.equal(/erpDemoStore|previewStore|mockData/i.test(src), false, `${rel} must not import preview/demo stores`);
    assert.equal(/font-mono/.test(src), false, `${rel} must not apply font-mono to numbers`);
  }
});
