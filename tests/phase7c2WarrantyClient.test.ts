import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ApiError } from '../src/integration/errors.ts';
import { resolveConnectedModule } from '../src/integration/moduleRegistry.ts';
import { postConnectedPurchase, postConnectedPurchaseReturn } from '../src/integration/purchase-writes.ts';
import { postConnectedSale, postConnectedSalesReturn } from '../src/integration/sales-writes.ts';
import {
  canManageWarranty,
  canRecordSerials,
  canRefundWarranty,
  canViewAvailableSerials,
  canViewCustomerPhone,
  canViewSerialProgress,
  canViewWarranty,
  canViewWarrantyCosts,
  createWarrantyClaim,
  decodeAvailableSerialsEnvelope,
  decodePurchaseSerialProgressEnvelope,
  decodeRecordPurchaseSerialsEnvelope,
  decodeWarrantyClaimDetailEnvelope,
  decodeWarrantyClaimList,
  decodeWarrantyLookupEnvelope,
  findDuplicateSerials,
  listWarrantyClaims,
  lookupWarrantyCandidates,
  moveWarrantyClaim,
  parseSerialBatchText,
  readAvailableProductSerials,
  readPurchaseSerialProgress,
  readWarrantyClaimDetail,
  recordPurchaseSerials,
} from '../src/integration/warranty.ts';

const ULID_OP = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const ULID_PUR = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const ULID_PLINE = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const ULID_PROD = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const ULID_LOT = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
const ULID_UNIT_1 = '01ARZ3NDEKTSV4RRFFQ69G5FB0';
const ULID_UNIT_2 = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
const ULID_SALE = '01ARZ3NDEKTSV4RRFFQ69G5FB2';
const ULID_SLINE = '01ARZ3NDEKTSV4RRFFQ69G5FB3';
const ULID_CUST = '01ARZ3NDEKTSV4RRFFQ69G5FB4';
const ULID_SUP = '01ARZ3NDEKTSV4RRFFQ69G5FB5';
const ULID_CLAIM = '01ARZ3NDEKTSV4RRFFQ69G5FB6';
const ULID_EV = '01ARZ3NDEKTSV4RRFFQ69G5FB7';
const ULID_USER = '01ARZ3NDEKTSV4RRFFQ69G5FB8';
const ULID_ACCT = '01ARZ3NDEKTSV4RRFFQ69G5FB9';

function withMockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  fn: () => Promise<void>,
): Promise<void> {
  const prevFetch = globalThis.fetch;
  const prevLocation = (globalThis as { location?: unknown }).location;
  (globalThis as { location?: unknown }).location = { origin: 'https://hisabiq.local' };
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return Promise.resolve(handler(url, init));
  }) as typeof fetch;
  return fn().finally(() => {
    globalThis.fetch = prevFetch;
    if (prevLocation === undefined) delete (globalThis as { location?: unknown }).location;
    else (globalThis as { location?: unknown }).location = prevLocation;
  });
}

function makeSampleSerialUnit(overrides: Record<string, unknown> = {}) {
  return {
    id: ULID_UNIT_1,
    serialNo: 'SN-2026-001',
    productId: ULID_PROD,
    displayName: 'Walton Fridge',
    status: 'AVAILABLE',
    receivedDate: '2026-12-01',
    soldDate: null,
    supplierName: 'Padma Electric',
    vendorPartyId: null,
    vendorStockReceiptId: null,
    vendorLotId: null,
    customerName: null,
    invoiceNumber: null,
    customerWarrantyEnd: null,
    supplierWarrantyEnd: '2027-12-01',
    customerWarrantyLive: false,
    supplierWarrantyLive: true,
    purchaseId: ULID_PUR,
    purchaseLineId: ULID_PLINE,
    lotId: ULID_LOT,
    saleId: null,
    saleLineId: null,
    loanedClaimId: null,
    replacedClaimId: null,
    ...overrides,
  };
}

function makeSampleClaimItem(overrides: Record<string, unknown> = {}) {
  return {
    id: ULID_CLAIM,
    number: 'WRN-2026-0001',
    status: 'RECEIVED',
    inventoryUnitId: ULID_UNIT_1,
    serialNo: 'SN-2026-001',
    saleId: ULID_SALE,
    saleLineId: ULID_SLINE,
    invoiceNumber: 'INV-2026-0001',
    productId: ULID_PROD,
    productName: 'Walton Fridge',
    customerPartyId: ULID_CUST,
    customerName: 'Karim Enterprise',
    customerPhone: '01711223344',
    supplierPartyId: ULID_SUP,
    supplierName: 'Padma Electric',
    soldDate: '2026-12-02',
    claimDate: '2026-12-05',
    customerWarrantyEnd: '2027-12-02',
    supplierWarrantyEnd: '2027-12-01',
    customerWarrantyValid: true,
    supplierWarrantyValid: true,
    customerWarrantyLive: true,
    supplierWarrantyLive: true,
    issueDescription: 'Compressor noisy on startup',
    handling: 'SHOP',
    route: 'SUPPLIER',
    courierName: null,
    supplierRef: null,
    expectedDate: '2026-12-10',
    settlement: null,
    settlementNote: null,
    loanerUnitId: null,
    loanerSerialNo: null,
    loanerReturnedAt: null,
    replacementUnitId: null,
    replacementSerialNo: null,
    replacementLotId: null,
    replacementCostMinor: null,
    recoveryMinor: 0,
    recoveryAccountCode: null,
    recoveryAccountName: null,
    refundMinor: 0,
    refundAccountCode: null,
    refundAccountName: null,
    refundCreditMinor: 0,
    settledAt: null,
    version: 1,
    nextStatuses: ['SENT_TO_SUPPLIER', 'SETTLED', 'REJECTED'],
    createdAt: '2026-12-05T10:00:00.000Z',
    updatedAt: '2026-12-05T10:00:00.000Z',
    ...overrides,
  };
}

function makeSampleClaimDetail(overrides: Record<string, unknown> = {}) {
  return {
    ...makeSampleClaimItem(),
    replacementJournalEntryId: null,
    recoveryJournalEntryId: null,
    refundJournalEntryId: null,
    createdById: ULID_USER,
    createdByName: 'Owner',
    events: [
      {
        id: ULID_EV,
        fromStatus: null,
        toStatus: 'RECEIVED',
        note: 'Counter check-in',
        meta: { handling: 'SHOP' },
        actorId: ULID_USER,
        actorName: 'Owner',
        createdAt: '2026-12-05T10:00:00.000Z',
      },
    ],
    ...overrides,
  };
}

test('pure serial batch parser & case-insensitive duplicate finder handle EN/Unicode/whitespace', () => {
  assert.deepEqual(parseSerialBatchText('  SN-1, SN-2\nSN-3 , \n SN-4 '), ['SN-1', 'SN-2', 'SN-3', 'SN-4']);
  assert.deepEqual(findDuplicateSerials(['SN-1', 'sn-1', 'SN-2', '  SN-2 ', 'sn-2']), ['sn-1', 'SN-2']);
  assert.deepEqual(findDuplicateSerials(['A-1', 'A-2', 'সি-৩']), []);
});

test('all 6 warranty & serial decoders accept valid/redacted shapes and fail closed on drifted keys', () => {
  const recValid = decodeRecordPurchaseSerialsEnvelope({
    data: {
      purchaseLineId: ULID_PLINE,
      purchaseId: ULID_PUR,
      productId: ULID_PROD,
      recorded: 1,
      expected: 2,
      remaining: 1,
      units: [makeSampleSerialUnit()],
    },
  });
  assert.equal(recValid.data.remaining, 1);
  assert.throws(
    () => decodeRecordPurchaseSerialsEnvelope({ data: { ...recValid.data, extraField: 1 } }),
    (err: unknown) => err instanceof ApiError && err.kind === 'protocol',
  );

  const progValid = decodePurchaseSerialProgressEnvelope({
    data: {
      purchaseId: ULID_PUR,
      purchaseNumber: 'PUR-2026-0001',
      businessDate: '2026-12-01',
      status: 'POSTED',
      lines: [
        {
          purchaseLineId: ULID_PLINE,
          productId: ULID_PROD,
          displayName: 'Walton Fridge',
          qty: 2,
          recorded: 1,
          remaining: 1,
          serials: [makeSampleSerialUnit()],
        },
      ],
    },
  });
  assert.equal(progValid.data.lines[0]?.recorded, 1);
  assert.throws(() => decodePurchaseSerialProgressEnvelope({ data: { ...progValid.data, status: 'BAD' } }), ApiError);

  const availValid = decodeAvailableSerialsEnvelope({
    data: { productId: ULID_PROD, items: [makeSampleSerialUnit()] },
  });
  assert.equal(availValid.data.items.length, 1);
  assert.throws(() => decodeAvailableSerialsEnvelope({ data: { productId: 'bad', items: [] } }), ApiError);

  const lookupValid = decodeWarrantyLookupEnvelope({
    data: {
      serialMatches: [
        {
          inventoryUnitId: ULID_UNIT_1,
          serialNo: 'SN-2026-001',
          status: 'SOLD',
          productId: ULID_PROD,
          displayName: 'Walton Fridge',
          saleId: ULID_SALE,
          saleLineId: ULID_SLINE,
          invoiceNumber: 'INV-2026-0001',
          soldDate: '2026-12-02',
          customerPartyId: ULID_CUST,
          customerName: 'Karim Enterprise',
          customerPhone: null, // Redacted for roles without party.customer.view
          purchaseId: ULID_PUR,
          supplierPartyId: ULID_SUP,
          supplierName: 'Padma Electric',
          customerWarrantyEnd: '2027-12-02',
          supplierWarrantyEnd: '2027-12-01',
          customerWarrantyLive: true,
          supplierWarrantyLive: true,
          activeClaimId: null,
          activeClaimNumber: null,
          activeClaimStatus: null,
        },
      ],
      saleLineMatches: [
        {
          saleId: ULID_SALE,
          saleLineId: ULID_SLINE,
          invoiceNumber: 'INV-2026-0001',
          soldDate: '2026-12-02',
          productId: ULID_PROD,
          displayName: 'Stabilizer',
          qtySold: 2000,
          customerPartyId: null,
          customerName: 'Walk-in Customer',
          customerPhone: null,
          supplierPartyId: null,
          supplierName: null,
          customerWarrantyEnd: null,
          customerWarrantyLive: false,
          activeClaimId: null,
          activeClaimNumber: null,
          activeClaimStatus: null,
        },
      ],
    },
  });
  assert.equal(lookupValid.data.serialMatches[0]?.customerPhone, null);
  assert.throws(() => decodeWarrantyLookupEnvelope({ data: { serialMatches: [{}], saleLineMatches: [] } }), ApiError);

  const listValid = decodeWarrantyClaimList({
    items: [
      makeSampleClaimItem({
        customerPhone: null,
        replacementCostMinor: null,
        recoveryAccountCode: null,
        refundAccountCode: null,
      }),
    ],
    nextCursor: null,
    summary: {
      totalCount: 1,
      openCount: 1,
      receivedCount: 1,
      sentToSupplierCount: 0,
      settledCount: 0,
      rejectedCount: 0,
      activeLoanerCount: 0,
    },
  });
  assert.equal(listValid.summary.openCount, 1);
  assert.throws(() => decodeWarrantyClaimList({ data: listValid }), ApiError); // List has no { data } wrapper

  const detailValid = decodeWarrantyClaimDetailEnvelope({
    data: makeSampleClaimDetail({ replacementCostMinor: null }),
  });
  assert.equal(detailValid.data.events.length, 1);
  assert.throws(() => decodeWarrantyClaimDetailEnvelope({ data: { ...detailValid.data, extra: true } }), ApiError);
});

test('warranty client operations validate inputs and send exact wire requests', async () => {
  await assert.rejects(
    () => recordPurchaseSerials('tok', { purchaseLineId: ULID_PLINE, serials: ['SN-1', 'sn-1'] }, ULID_OP),
    ApiError,
  );
  await assert.rejects(
    () => createWarrantyClaim('tok', { inventoryUnitId: ULID_UNIT_1, loanerUnitId: ULID_UNIT_1, issueDescription: 'Defect' }, ULID_OP),
    ApiError,
  );
  await assert.rejects(
    () =>
      moveWarrantyClaim(
        'tok',
        ULID_CLAIM,
        { toStatus: 'SENT_TO_SUPPLIER', version: 1, loanerAction: 'ISSUE' },
        ULID_OP,
      ),
    ApiError,
  );
  await assert.rejects(
    () =>
      moveWarrantyClaim(
        'tok',
        ULID_CLAIM,
        { toStatus: 'SETTLED', version: 1, settlement: 'REFUND', refundMinor: 5000, refundAccountCode: `LOAN:${ULID_ACCT}` },
        ULID_OP,
      ),
    ApiError,
  );
  await assert.rejects(
    () =>
      moveWarrantyClaim(
        'tok',
        ULID_CLAIM,
        { toStatus: 'REJECTED', version: 1, settlement: 'REJECTED', recoveryMinor: 100, recoveryAccountCode: `CASH:${ULID_ACCT}` },
        ULID_OP,
      ),
    ApiError,
  );

  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  await withMockFetch(
    (url, init) => {
      calls.push({
        url,
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (url.endsWith('/api/v1/serials')) {
        return new Response(
          JSON.stringify({
            data: {
              purchaseLineId: ULID_PLINE,
              purchaseId: ULID_PUR,
              productId: ULID_PROD,
              recorded: 1,
              expected: 1,
              remaining: 0,
              units: [makeSampleSerialUnit()],
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/v1/serials/progress/')) {
        return new Response(
          JSON.stringify({
            data: {
              purchaseId: ULID_PUR,
              purchaseNumber: 'PUR-1',
              businessDate: '2026-12-01',
              status: 'POSTED',
              lines: [],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/v1/serials/available/')) {
        return new Response(JSON.stringify({ data: { productId: ULID_PROD, items: [makeSampleSerialUnit()] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/v1/warranty-claims/lookup')) {
        return new Response(JSON.stringify({ data: { serialMatches: [], saleLineMatches: [] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/move')) {
        return new Response(JSON.stringify({ data: makeSampleClaimDetail({ status: 'SENT_TO_SUPPLIER', version: 2 }) }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes(`/api/v1/warranty-claims/${ULID_CLAIM}`)) {
        return new Response(JSON.stringify({ data: makeSampleClaimDetail() }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/api/v1/warranty-claims') && (init?.method ?? 'GET') === 'POST') {
        return new Response(JSON.stringify({ data: makeSampleClaimDetail() }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          items: [makeSampleClaimItem()],
          nextCursor: null,
          summary: {
            totalCount: 1,
            openCount: 1,
            receivedCount: 1,
            sentToSupplierCount: 0,
            settledCount: 0,
            rejectedCount: 0,
            activeLoanerCount: 0,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
    async () => {
      await recordPurchaseSerials('tok', { purchaseLineId: ULID_PLINE, serials: ['SN-2026-001'] }, ULID_OP);
      await readPurchaseSerialProgress('tok', ULID_PUR);
      await readAvailableProductSerials('tok', ULID_PROD, { search: 'SN-2026' });
      await lookupWarrantyCandidates('tok', { serial: 'SN-2026-001', invoiceNumber: 'INV-1' });
      await listWarrantyClaims('tok', { openOnly: true, limit: 25 });
      await readWarrantyClaimDetail('tok', ULID_CLAIM);
      await createWarrantyClaim('tok', { inventoryUnitId: ULID_UNIT_1, issueDescription: 'Faulty board' }, ULID_OP);
      const moved = await moveWarrantyClaim(
        'tok',
        ULID_CLAIM,
        { toStatus: 'SENT_TO_SUPPLIER', version: 1, loanerAction: 'ISSUE', loanerUnitId: ULID_UNIT_2 },
        ULID_OP,
      );
      assert.equal(moved.version, 2);
    },
  );

  assert.equal(calls.length, 8);
  assert.deepEqual(calls[7]?.body, {
    toStatus: 'SENT_TO_SUPPLIER',
    version: 1,
    loanerAction: 'ISSUE',
    loanerUnitId: ULID_UNIT_2,
  });
});

test('purchase-writes & sales-writes reject duplicate/invalid serials and transmit valid serial arrays', async () => {
  await assert.rejects(
    () =>
      postConnectedPurchase(
        'tok',
        {
          supplierPartyId: ULID_SUP,
          businessDate: '2026-12-05',
          lines: [{ productId: ULID_PROD, qty: 2000, unitPriceMinor: 5000, serials: ['SN-1', 'sn-1'] }],
          payments: [],
        },
        ULID_OP,
      ),
    ApiError,
  );
  await assert.rejects(
    () =>
      postConnectedSale(
        'tok',
        {
          businessDate: '2026-12-05',
          lines: [
            { productId: ULID_PROD, qtyMilli: 1000, unitPriceMinor: 8000, serialUnitIds: [ULID_UNIT_1] },
            { productId: ULID_CUST, qtyMilli: 1000, unitPriceMinor: 8000, serialUnitIds: [ULID_UNIT_1] },
          ],
          payments: [],
        },
        ULID_OP,
      ),
    ApiError,
  );
  await assert.rejects(
    () =>
      postConnectedPurchaseReturn(
        'tok',
        {
          purchaseId: ULID_PUR,
          reason: 'DAMAGED',
          receivedMinor: 0,
          lines: [{ purchaseLineId: ULID_PLINE, qty: 1000, serialUnitIds: ['not-a-ulid'] }],
        },
        ULID_OP,
      ),
    ApiError,
  );
  await assert.rejects(
    () =>
      postConnectedSalesReturn(
        'tok',
        {
          saleId: ULID_SALE,
          reason: 'DAMAGED',
          refundMinor: 0,
          lines: [{ saleLineId: ULID_SLINE, qty: 1000, serialUnitIds: [ULID_UNIT_1, ULID_UNIT_1] }],
        },
        ULID_OP,
      ),
    ApiError,
  );

  const bodies: unknown[] = [];
  await withMockFetch(
    (url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (url.endsWith('/api/v1/purchases')) {
        return new Response(
          JSON.stringify({
            data: {
              id: ULID_PUR,
              number: 'PUR-1',
              version: 1,
              supplierPartyId: ULID_SUP,
              supplierName: 'Padma Electric',
              supplierBillRef: null,
              businessDate: '2026-12-05',
              dueDate: null,
              status: 'POSTED',
              notes: null,
              lines: [
                {
                  id: ULID_PLINE,
                  productId: ULID_PROD,
                  productName: 'Walton Fridge',
                  unitName: 'Piece',
                  qty: 1000,
                  expiryDate: null,
                  lotId: ULID_LOT,
                  unitPriceMinor: 5000,
                  lineTotalMinor: 5000,
                  discountShareMinor: 0,
                  extraCostShareMinor: 0,
                  actualUnitCost: 50000,
                },
              ],
              warnings: [],
              createdAt: '2026-12-05T10:00:00.000Z',
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          data: {
            id: ULID_PUR,
            number: 'PRET-1',
            purchaseId: ULID_PUR,
            purchaseNumber: 'PUR-1',
            supplierPartyId: ULID_SUP,
            supplierName: 'Padma Electric',
            businessDate: '2026-12-05',
            reason: 'DAMAGED',
            note: null,
            returnValueMinor: 5000,
            receivedMinor: 0,
            creditMinor: 5000,
            receiptAccountCode: null,
            receiptAccountName: null,
            lines: [
              {
                id: ULID_PLINE,
                purchaseLineId: ULID_PLINE,
                productId: ULID_PROD,
                productName: 'Walton Fridge',
                unitName: 'Piece',
                qty: 1000,
                valueMinor: 5000,
              },
            ],
            createdAt: '2026-12-05T10:05:00.000Z',
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    },
    async () => {
      await postConnectedPurchase(
        'tok',
        {
          supplierPartyId: ULID_SUP,
          businessDate: '2026-12-05',
          lines: [{ productId: ULID_PROD, qty: 1000, unitPriceMinor: 5000, serials: ['SN-NEW-01'] }],
          payments: [],
        },
        ULID_OP,
      );
      await postConnectedPurchaseReturn(
        'tok',
        {
          purchaseId: ULID_PUR,
          reason: 'DAMAGED',
          receivedMinor: 0,
          lines: [{ purchaseLineId: ULID_PLINE, qty: 1000, serialUnitIds: [ULID_UNIT_1] }],
        },
        ULID_OP,
      );
    },
  );

  assert.deepEqual((bodies[0] as { lines: Array<{ serials?: string[] }> }).lines[0]?.serials, ['SN-NEW-01']);
  assert.deepEqual(
    (bodies[1] as { lines: Array<{ serialUnitIds?: string[] }> }).lines[0]?.serialUnitIds,
    [ULID_UNIT_1],
  );
});

test('warranty RBAC predicates, live module registry, and no-preview-fixture isolation', () => {
  const viewerPerms = ['sale.invoice.view'];
  const managerPerms = ['sale.invoice.view', 'sale.invoice.create', 'inventory.stock.view'];
  const refundManagerPerms = [...managerPerms, 'sale.return.create', 'inventory.cost.view', 'party.customer.view'];

  assert.equal(canViewWarranty(viewerPerms), true);
  assert.equal(canManageWarranty(viewerPerms), false);
  assert.equal(canRefundWarranty(viewerPerms), false);
  assert.equal(canViewWarrantyCosts(viewerPerms), false);
  assert.equal(canViewCustomerPhone(viewerPerms), false);
  assert.equal(canViewAvailableSerials(viewerPerms), true);
  assert.equal(canViewSerialProgress(['purchase.bill.view']), true);
  assert.equal(canRecordSerials(['purchase.bill.create']), true);

  assert.equal(canManageWarranty(managerPerms), true);
  assert.equal(canRefundWarranty(managerPerms), false);
  assert.equal(canRefundWarranty(refundManagerPerms), true);
  assert.equal(canViewWarrantyCosts(refundManagerPerms), true);
  assert.equal(canViewCustomerPhone(refundManagerPerms), true);

  assert.equal(resolveConnectedModule('/app/warranty').status, 'live');
  assert.equal(resolveConnectedModule('/app/warranty').targetPhase, 'Phase 7C');
  assert.equal(resolveConnectedModule('/app/vendors').status, 'pending');
  assert.equal(resolveConnectedModule('/app/reports').status, 'pending');

  const root = path.resolve(import.meta.dirname, '..');
  const warrantySrc = readFileSync(path.join(root, 'src/integration/ConnectedWarrantyWorkspace.tsx'), 'utf8');
  assert.doesNotMatch(warrantySrc, /\.\.\/data\//);
  assert.doesNotMatch(warrantySrc, /erpDemoStore/);
});
