import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { resolveConnectedModule } from '../src/integration/moduleRegistry.ts';
import {
  canConvertQuotationToPos,
  canManageQuotations,
  canViewCatalogUnitProfiles,
  canViewQuotationCustomerPhone,
  canViewQuotations,
  computeQuotationLinePreview,
  computeQuotationTotalsPreview,
  createQuotation,
  decodeQuotationConversionPreviewEnvelope,
  decodeQuotationDeleteEnvelope,
  decodeQuotationDetailEnvelope,
  decodeQuotationList,
  deleteQuotationDraft,
  duplicateQuotation,
  mapPreviewLineToPosCartLine,
  readQuotationConversionPreview,
  readQuotationDetail,
  readQuotations,
  transitionQuotationStatus,
  updateQuotation,
} from '../src/integration/quotations.ts';
import { postConnectedSale } from '../src/integration/sales-writes.ts';

const ULID_Q = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const ULID_P = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const ULID_PROD_A = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const ULID_UNIT_BOX = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const ULID_LINE = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
const ULID_SALE = '01ARZ3NDEKTSV4RRFFQ69G5FB0';
const ULID_REC = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
const ULID_OP = '01ARZ3NDEKTSV4RRFFQ69G5FB2';
const ULID_USER = '01ARZ3NDEKTSV4RRFFQ69G5FB3';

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

function makeSampleLine(overrides: Record<string, unknown> = {}) {
  return {
    id: ULID_LINE,
    lineNo: 1,
    productId: ULID_PROD_A,
    productName: 'Miniket Rice',
    unitId: ULID_UNIT_BOX,
    unitName: 'Box',
    unitFactorMilli: 12_000,
    qtyMilli: 1_000,
    secondaryQtyMilli: 4_000,
    baseQtyMilli: 16_000,
    unitPriceMinor: 12_000,
    lineDiscountMinor: 500,
    lineTotalMinor: 16_000,
    netAmountMinor: 15_500,
    displayName: 'Miniket 50kg',
    ...overrides,
  };
}

function makeSampleDetail(overrides: Record<string, unknown> = {}) {
  return {
    id: ULID_Q,
    number: 'QT-2026-0001',
    businessDate: '2026-12-05',
    validUntil: '2026-12-12',
    partyId: ULID_P,
    customerName: 'Rahim Traders',
    customerPhone: '01711000001',
    subtotalMinor: 15_500,
    discountMinor: 500,
    grandTotalMinor: 15_000,
    status: 'DRAFT',
    displayStatus: 'DRAFT',
    itemCount: 1,
    convertedSaleId: null,
    convertedSaleNumber: null,
    convertedAt: null,
    version: 1,
    updatedAt: '2026-12-05T10:00:00.000Z',
    note: 'বাংলা নোট সহ কোটেশন',
    lines: [makeSampleLine()],
    createdById: ULID_USER,
    createdByName: 'Shop Owner',
    createdAt: '2026-12-05T10:00:00.000Z',
    ...overrides,
  };
}

function makeSampleListItem(overrides: Record<string, unknown> = {}) {
  const item: Record<string, unknown> = { ...makeSampleDetail(overrides) };
  delete item.note;
  delete item.lines;
  delete item.createdById;
  delete item.createdByName;
  delete item.createdAt;
  return item;
}

test('Phase 7A-2 moduleRegistry activates /app/quotations while keeping /app/vendors pending', () => {
  const q = resolveConnectedModule('/app/quotations');
  assert.equal(q.id, 'quotations');
  assert.equal(q.status, 'live');
  assert.equal(q.targetPhase, 'Phase 7A');

  const v = resolveConnectedModule('/app/vendors');
  assert.equal(v.id, 'vendors');
  assert.equal(v.status, 'pending');
});

test('Phase 7A-2 RBAC predicates strictly align with A4 permissions without roleName inspection', () => {
  assert.equal(canViewQuotations([]), false);
  assert.equal(canViewQuotations(['catalog.product.view']), false);
  assert.equal(canViewQuotations(['sale.invoice.create']), false);
  assert.equal(canViewQuotations(['sale.invoice.view']), true);

  assert.equal(canManageQuotations(['sale.invoice.view']), false);
  assert.equal(canManageQuotations(['sale.invoice.create']), true);

  assert.equal(canConvertQuotationToPos(['sale.invoice.view']), false);
  assert.equal(canConvertQuotationToPos(['sale.invoice.create']), false);
  assert.equal(canConvertQuotationToPos(['sale.invoice.view', 'sale.invoice.create']), true);

  assert.equal(canViewQuotationCustomerPhone(['sale.invoice.view']), false);
  assert.equal(canViewQuotationCustomerPhone(['party.customer.view']), true);

  assert.equal(canViewCatalogUnitProfiles(['sale.invoice.view']), false);
  assert.equal(canViewCatalogUnitProfiles(['catalog.product.view']), true);
});

test('Phase 7A-2 runtime decoders accept valid payloads and fail closed on malformed or unsafe data', () => {
  const list = decodeQuotationList({
    items: [makeSampleListItem({ customerPhone: null })],
    nextCursor: ULID_Q,
    summary: {
      totalCount: 1,
      openCount: 1,
      acceptedCount: 0,
      convertedCount: 0,
      quotedValueMinor: 15_000,
    },
  });
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].customerPhone, null);
  assert.equal(list.nextCursor, ULID_Q);

  const detail = decodeQuotationDetailEnvelope({
    data: makeSampleDetail({
      status: 'CONVERTED',
      displayStatus: 'CONVERTED',
      convertedSaleId: ULID_SALE,
      convertedSaleNumber: 'INV-2026-0001',
      convertedAt: '2026-12-05T11:00:00.000Z',
      version: 3,
    }),
  });
  assert.equal(detail.data.status, 'CONVERTED');
  assert.equal(detail.data.convertedSaleNumber, 'INV-2026-0001');

  const delReceipt = decodeQuotationDeleteEnvelope(
    { data: { deleted: true, id: ULID_Q, recycleEntryId: ULID_REC } },
    ULID_Q,
  );
  assert.equal(delReceipt.data.deleted, true);

  const preview = decodeQuotationConversionPreviewEnvelope({
    data: {
      quotation: makeSampleDetail({ status: 'ACCEPTED', displayStatus: 'ACCEPTED', version: 2 }),
      partyStatus: 'ACTIVE',
      canConvert: true,
      warnings: [
        { code: 'PRICE_CHANGED', message: 'Price changed', lineId: ULID_LINE, productId: ULID_PROD_A },
        { code: 'INSUFFICIENT_STOCK', message: 'Low stock', lineId: ULID_LINE, productId: ULID_PROD_A },
      ],
      lines: [
        {
          lineId: ULID_LINE,
          productId: ULID_PROD_A,
          productName: 'Miniket Rice',
          displayName: null,
          unitId: ULID_UNIT_BOX,
          unitName: 'Box',
          unitFactorMilli: 12_000,
          qtyMilli: 1_000,
          secondaryQtyMilli: 4_000,
          baseQtyMilli: 16_000,
          quotedUnitPriceMinor: 12_000,
          currentUnitPriceMinor: 13_200,
          lineDiscountMinor: 500,
          lineTotalMinor: 16_000,
          netAmountMinor: 15_500,
          availableStockMilli: -2_000, // negative stock allowed by server policy
          productStatus: 'ACTIVE',
          unitValid: true,
          priceChanged: true,
          insufficientStock: true,
        },
      ],
    },
  });
  assert.equal(preview.data.lines[0].availableStockMilli, -2_000);
  assert.equal(preview.data.warnings.length, 2);

  // Fail closed checks
  assert.throws(() => decodeQuotationList({ data: { items: [], nextCursor: null, summary: {} } }));
  assert.throws(() =>
    decodeQuotationList({
      items: [{ ...makeSampleListItem(), extraKey: true }],
      nextCursor: null,
      summary: { totalCount: 1, openCount: 1, acceptedCount: 0, convertedCount: 0, quotedValueMinor: 0 },
    }),
  );
  assert.throws(() =>
    decodeQuotationDetailEnvelope({
      data: makeSampleDetail({ businessDate: '2026-12-10', validUntil: '2026-12-05' }),
    }),
  );
  assert.throws(() =>
    decodeQuotationDetailEnvelope({
      data: makeSampleDetail({ status: 'CONVERTED', displayStatus: 'CONVERTED', convertedSaleId: null }),
    }),
  );
  assert.throws(() =>
    decodeQuotationDetailEnvelope({
      data: makeSampleDetail({ convertedSaleId: ULID_SALE, convertedSaleNumber: null, convertedAt: null }),
    }),
  );
  assert.throws(() =>
    decodeQuotationDeleteEnvelope({ data: { deleted: true, id: ULID_P, recycleEntryId: ULID_REC } }, ULID_Q),
  );
  assert.throws(() =>
    decodeQuotationConversionPreviewEnvelope({
      data: {
        quotation: makeSampleDetail({ status: 'ACCEPTED', displayStatus: 'ACCEPTED' }),
        partyStatus: 'ACTIVE',
        canConvert: true,
        warnings: [{ code: 'UNKNOWN_WARN', message: 'bad' }],
        lines: [],
      },
    }),
  );
  assert.throws(() =>
    decodeQuotationDetailEnvelope({
      data: makeSampleDetail({ createdById: 'not-a-ulid' }),
    }),
  );
  assert.throws(() =>
    decodeQuotationConversionPreviewEnvelope({
      data: {
        quotation: makeSampleDetail({ status: 'ACCEPTED', displayStatus: 'ACCEPTED' }),
        partyStatus: 'ACTIVE',
        canConvert: true,
        warnings: [],
        lines: [
          {
            lineId: ULID_LINE,
            productId: ULID_PROD_A,
            productName: 'Rice',
            displayName: null,
            unitId: null,
            unitName: 'Pc',
            unitFactorMilli: 1000,
            qtyMilli: 1000,
            secondaryQtyMilli: 0,
            baseQtyMilli: 1000,
            quotedUnitPriceMinor: 1000,
            currentUnitPriceMinor: 1000,
            lineDiscountMinor: 0,
            lineTotalMinor: 1000,
            netAmountMinor: 1000,
            availableStockMilli: 5000,
            productStatus: 'ACTIVE',
            unitValid: true,
            priceChanged: false,
            insufficientStock: false,
          },
          {
            lineId: ULID_LINE,
            productId: ULID_PROD_A,
            productName: 'Rice',
            displayName: null,
            unitId: null,
            unitName: 'Pc',
            unitFactorMilli: 1000,
            qtyMilli: 1000,
            secondaryQtyMilli: 0,
            baseQtyMilli: 1000,
            quotedUnitPriceMinor: 1000,
            currentUnitPriceMinor: 1000,
            lineDiscountMinor: 0,
            lineTotalMinor: 1000,
            netAmountMinor: 1000,
            availableStockMilli: 5000,
            productStatus: 'ACTIVE',
            unitValid: true,
            priceChanged: false,
            insufficientStock: false,
          },
        ],
      },
    }),
  );
  assert.throws(() =>
    decodeQuotationConversionPreviewEnvelope({
      data: {
        quotation: makeSampleDetail({ status: 'ACCEPTED', displayStatus: 'ACCEPTED' }),
        partyStatus: 'ACTIVE',
        canConvert: true,
        warnings: [],
        lines: [
          {
            lineId: ULID_LINE,
            productId: ULID_PROD_A,
            productName: 'Rice',
            displayName: null,
            unitId: null,
            unitName: 'Pc',
            unitFactorMilli: 1000,
            qtyMilli: 1000,
            secondaryQtyMilli: 0,
            baseQtyMilli: 1000,
            quotedUnitPriceMinor: 1000,
            currentUnitPriceMinor: 1000,
            lineDiscountMinor: 100,
            lineTotalMinor: 1000,
            netAmountMinor: 999,
            availableStockMilli: 5000,
            productStatus: 'ACTIVE',
            unitValid: true,
            priceChanged: false,
            insufficientStock: false,
          },
        ],
      },
    }),
  );
});

test('Phase 7A-2 BigInt compound math matches worker arithmetic with zero float drift', () => {
  // 1 Box (12 Pcs) + 4 Pcs @ 120.00 BDT/Box = 120.00 + 40.00 = 160.00 BDT (16_000 poisha)
  const compound = computeQuotationLinePreview({
    qtyMilli: 1_000,
    secondaryQtyMilli: 4_000,
    unitFactorMilli: 12_000,
    unitPriceMinor: 12_000,
    lineDiscountMinor: 500,
  });
  assert.equal(compound.error, null);
  assert.equal(compound.baseQtyMilli, 16_000);
  assert.equal(compound.lineTotalMinor, 16_000);
  assert.equal(compound.netAmountMinor, 15_500);

  // Fractional BigInt half-up rounding: 1 Pack (3 Base) + 1 Base @ 100.00 BDT (10_000)
  // (3*10000 + 1*10000) / 3 = 40000 / 3 = 13333.333... -> 13333
  const fractional = computeQuotationLinePreview({
    qtyMilli: 1_000,
    secondaryQtyMilli: 1_000,
    unitFactorMilli: 3_000,
    unitPriceMinor: 10_000,
    lineDiscountMinor: 0,
  });
  assert.equal(fractional.error, null);
  assert.equal(fractional.baseQtyMilli, 4_000);
  assert.equal(fractional.lineTotalMinor, 13_333);

  const totals = computeQuotationTotalsPreview([compound, fractional], 1_000);
  assert.equal(totals.subtotalMinor, 28_833);
  assert.equal(totals.discountMinor, 1_000);
  assert.equal(totals.grandTotalMinor, 27_833);

  // Validation error guards
  assert.ok(
    computeQuotationLinePreview({
      qtyMilli: 1_000,
      secondaryQtyMilli: 12_000,
      unitFactorMilli: 12_000,
      unitPriceMinor: 12_000,
      lineDiscountMinor: 0,
    }).error,
  );
  assert.ok(
    computeQuotationLinePreview({
      qtyMilli: 1_000,
      secondaryQtyMilli: 0,
      unitFactorMilli: 1_000,
      unitPriceMinor: 5_000,
      lineDiscountMinor: 6_000,
    }).error,
  );
});

test('Phase 7A-2 mapPreviewLineToPosCartLine preserves pack units, converts compounds safely, and flags blocked items', () => {
  // 1. Clean non-compound pack unit
  const packLine = mapPreviewLineToPosCartLine({
    lineId: ULID_LINE,
    productId: ULID_PROD_A,
    productName: 'Miniket Rice',
    displayName: 'Miniket Pack',
    unitId: ULID_UNIT_BOX,
    unitName: 'Box',
    unitFactorMilli: 12_000,
    qtyMilli: 2_000,
    secondaryQtyMilli: 0,
    baseQtyMilli: 24_000,
    quotedUnitPriceMinor: 12_000,
    currentUnitPriceMinor: 13_200,
    lineDiscountMinor: 0,
    lineTotalMinor: 24_000,
    netAmountMinor: 24_000,
    availableStockMilli: 30_000,
    productStatus: 'ACTIVE',
    unitValid: true,
    priceChanged: true,
    insufficientStock: false,
  });
  assert.equal(packLine.unitId, ULID_UNIT_BOX);
  assert.equal(packLine.unitFactorMilli, 12_000);
  assert.equal(packLine.qtyMilli, 2_000);
  assert.equal(packLine.unitPriceMinor, 12_000);
  assert.equal(packLine.currentUnitPriceMinor, 13_200);
  assert.equal(packLine.compoundConverted, false);
  assert.equal(packLine.blockedReason, null);

  // 2. Compound 1 Box (12) + 4 Pcs -> 16 Base Pcs cleanly
  const compoundLine = mapPreviewLineToPosCartLine(
    {
      lineId: ULID_LINE,
      productId: ULID_PROD_A,
      productName: 'Miniket Rice',
      displayName: null,
      unitId: ULID_UNIT_BOX,
      unitName: 'Box',
      unitFactorMilli: 12_000,
      qtyMilli: 1_000,
      secondaryQtyMilli: 4_000,
      baseQtyMilli: 16_000,
      quotedUnitPriceMinor: 12_000,
      currentUnitPriceMinor: 13_200,
      lineDiscountMinor: 500,
      lineTotalMinor: 16_000,
      netAmountMinor: 15_500,
      availableStockMilli: 50_000,
      productStatus: 'ACTIVE',
      unitValid: true,
      priceChanged: true,
      insufficientStock: false,
    },
    'Piece',
  );
  assert.equal(compoundLine.unitId, null);
  assert.equal(compoundLine.unitName, 'Piece');
  assert.equal(compoundLine.unitFactorMilli, 1000);
  assert.equal(compoundLine.qtyMilli, 16_000);
  assert.equal(compoundLine.unitPriceMinor, 1_000);
  assert.equal(compoundLine.currentUnitPriceMinor, 1_100);
  assert.equal(compoundLine.roundingDeltaMinor, 0);
  assert.equal(compoundLine.compoundConverted, true);

  // 3. Compound with sub-poisha rounding delta tracking
  const roundingCompound = mapPreviewLineToPosCartLine({
    lineId: ULID_LINE,
    productId: ULID_PROD_A,
    productName: 'Spice Pack',
    displayName: null,
    unitId: ULID_UNIT_BOX,
    unitName: 'Set',
    unitFactorMilli: 3_000,
    qtyMilli: 1_000,
    secondaryQtyMilli: 1_000,
    baseQtyMilli: 4_000,
    quotedUnitPriceMinor: 10_000,
    currentUnitPriceMinor: 10_000,
    lineDiscountMinor: 0,
    lineTotalMinor: 13_333,
    netAmountMinor: 13_333,
    availableStockMilli: 10_000,
    productStatus: 'ACTIVE',
    unitValid: true,
    priceChanged: false,
    insufficientStock: false,
  });
  assert.equal(roundingCompound.unitPriceMinor, 3_333);
  assert.equal(roundingCompound.roundingDeltaMinor, -1);

  // 4. Retired / invalid unit fallback (unitValid=false: server already puts base price in currentUnitPriceMinor)
  const retiredUnit = mapPreviewLineToPosCartLine(
    {
      lineId: ULID_LINE,
      productId: ULID_PROD_A,
      productName: 'Oil',
      displayName: null,
      unitId: ULID_UNIT_BOX,
      unitName: 'Old Carton',
      unitFactorMilli: 6_000,
      qtyMilli: 2_000,
      secondaryQtyMilli: 0,
      baseQtyMilli: 12_000,
      quotedUnitPriceMinor: 60_000,
      currentUnitPriceMinor: 12_000,
      lineDiscountMinor: 0,
      lineTotalMinor: 120_000,
      netAmountMinor: 120_000,
      availableStockMilli: 20_000,
      productStatus: 'ACTIVE',
      unitValid: false,
      priceChanged: false,
      insufficientStock: false,
    },
    'Liter',
  );
  assert.equal(retiredUnit.unitFallback, true);
  assert.equal(retiredUnit.unitId, null);
  assert.equal(retiredUnit.unitPriceMinor, 10_000);
  assert.equal(retiredUnit.currentUnitPriceMinor, 12_000);
  assert.equal(retiredUnit.blockedReason, null);
  assert.equal(retiredUnit.discountClamped, false);

  // 5. Negative rounding delta with discount equal to original lineTotal clamps lineDiscountMinor cleanly
  const clampedLine = mapPreviewLineToPosCartLine({
    lineId: ULID_LINE,
    productId: ULID_PROD_A,
    productName: 'Set With Full Discount',
    displayName: null,
    unitId: ULID_UNIT_BOX,
    unitName: 'Set',
    unitFactorMilli: 3_000,
    qtyMilli: 1_000,
    secondaryQtyMilli: 1_000,
    baseQtyMilli: 4_000,
    quotedUnitPriceMinor: 10_000,
    currentUnitPriceMinor: 10_000,
    lineDiscountMinor: 13_333,
    lineTotalMinor: 13_333,
    netAmountMinor: 0,
    availableStockMilli: 10_000,
    productStatus: 'ACTIVE',
    unitValid: true,
    priceChanged: false,
    insufficientStock: false,
  });
  assert.equal(clampedLine.roundingDeltaMinor, -1);
  assert.equal(clampedLine.discountClamped, true);
  assert.equal(clampedLine.lineDiscountMinor, 13_332);

  // 5. Blocked INACTIVE / MISSING
  const inactiveLine = mapPreviewLineToPosCartLine({
    lineId: ULID_LINE,
    productId: ULID_PROD_A,
    productName: 'Old Item',
    displayName: null,
    unitId: null,
    unitName: 'Piece',
    unitFactorMilli: 1000,
    qtyMilli: 1_000,
    secondaryQtyMilli: 0,
    baseQtyMilli: 1_000,
    quotedUnitPriceMinor: 5_000,
    currentUnitPriceMinor: null,
    lineDiscountMinor: 0,
    lineTotalMinor: 5_000,
    netAmountMinor: 5_000,
    availableStockMilli: 0,
    productStatus: 'INACTIVE',
    unitValid: true,
    priceChanged: false,
    insufficientStock: true,
  });
  assert.equal(inactiveLine.blockedReason, 'PRODUCT_INACTIVE');
});

test('Phase 7A-2 HTTP client methods enforce strict validation and wire contracts across all 8 endpoints + POS conversion', async () => {
  const requests: Array<{ method: string; url: string; headers: Record<string, string>; body: unknown }> = [];

  await withMockFetch(
    async (url, init) => {
      const headers = new Headers(init?.headers);
      const headerObj: Record<string, string> = {};
      headers.forEach((v, k) => {
        headerObj[k.toLowerCase()] = v;
      });
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : null;
      requests.push({ method: init?.method ?? 'GET', url, headers: headerObj, body: parsedBody });

      if (url.includes('/conversion-preview')) {
        return Response.json({
          data: {
            quotation: makeSampleDetail({ status: 'ACCEPTED', displayStatus: 'ACCEPTED', version: 2 }),
            partyStatus: 'ACTIVE',
            canConvert: true,
            warnings: [],
            lines: [
              {
                lineId: ULID_LINE,
                productId: ULID_PROD_A,
                productName: 'Miniket Rice',
                displayName: null,
                unitId: ULID_UNIT_BOX,
                unitName: 'Box',
                unitFactorMilli: 12_000,
                qtyMilli: 1_000,
                secondaryQtyMilli: 0,
                baseQtyMilli: 12_000,
                quotedUnitPriceMinor: 12_000,
                currentUnitPriceMinor: 12_000,
                lineDiscountMinor: 0,
                lineTotalMinor: 12_000,
                netAmountMinor: 12_000,
                availableStockMilli: 24_000,
                productStatus: 'ACTIVE',
                unitValid: true,
                priceChanged: false,
                insufficientStock: false,
              },
            ],
          },
        });
      }
      if (url.includes('/duplicate') || url.includes('/status') || url.includes('/api/v1/quotations/')) {
        if ((init?.method ?? 'GET') === 'DELETE') {
          return Response.json({ data: { deleted: true, id: ULID_Q, recycleEntryId: ULID_REC } });
        }
        return Response.json({ data: makeSampleDetail({ version: 2 }) });
      }
      if (url.endsWith('/api/v1/sales')) {
        return Response.json({
          data: {
            id: ULID_SALE,
            number: 'INV-2026-0001',
            partyId: ULID_P,
            isWalkIn: false,
            customerName: 'Rahim Traders',
            customerPhone: null,
            customerGuardianName: null,
            customerAddress: null,
            businessDate: '2026-12-05',
            dueDate: null,
            status: 'POSTED',
            notes: null,
            lines: [],
            payments: [],
            itemsTotalMinor: 12_000,
            discountMinor: 0,
            grandTotalMinor: 12_000,
            paidMinor: 12_000,
            dueMinor: 0,
            changeMinor: 0,
            advanceMinor: 0,
            ageing: 'NOT_DUE',
            version: 1,
            presentation: null,
            receipts: [],
            warnings: [],
            originMode: 'ONLINE',
            originDeviceName: null,
            originDeviceCode: null,
            deviceCreatedAt: null,
            sourceQuotationId: ULID_Q,
            sourceQuotationNumber: 'QT-2026-0001',
          },
        });
      }
      if ((init?.method ?? 'GET') === 'POST') {
        return Response.json({ data: makeSampleDetail() }, { status: 201 });
      }
      return Response.json({
        items: [makeSampleListItem()],
        nextCursor: null,
        summary: { totalCount: 1, openCount: 1, acceptedCount: 0, convertedCount: 0, quotedValueMinor: 15_000 },
      });
    },
    async () => {
      await readQuotations('tok-1', { search: 'QT-', status: 'ACCEPTED', fromDate: '2026-12-01', toDate: '2026-12-31', limit: 25 });
      await readQuotationDetail('tok-1', ULID_Q);
      await createQuotation(
        'tok-1',
        {
          partyId: ULID_P,
          businessDate: '2026-12-05',
          validUntil: '2026-12-12',
          discountMinor: 0,
          lines: [{ productId: ULID_PROD_A, unitId: ULID_UNIT_BOX, qtyMilli: 1_000, secondaryQtyMilli: 4_000 }],
        },
        ULID_OP,
      );
      await updateQuotation('tok-1', ULID_Q, {
        expectedVersion: 1,
        partyId: ULID_P,
        customerPhone: null,
        lines: [{ productId: ULID_PROD_A, qtyMilli: 2_000 }],
      });
      await transitionQuotationStatus('tok-1', ULID_Q, { status: 'ACCEPTED', expectedVersion: 2 });
      await duplicateQuotation('tok-1', ULID_Q, ULID_OP, { businessDate: '2026-12-05', validUntil: '2026-12-15' });
      await readQuotationConversionPreview('tok-1', ULID_Q);
      await deleteQuotationDraft('tok-1', ULID_Q);
      const posted = await postConnectedSale(
        'tok-1',
        {
          partyId: ULID_P,
          businessDate: '2026-12-05',
          sourceQuotationId: ULID_Q,
          lines: [
            { productId: ULID_PROD_A, unitId: ULID_UNIT_BOX, qtyMilli: 1_000, unitPriceMinor: 12_000, displayName: '  Miniket Pack  ' },
            { productId: ULID_PROD_A, qtyMilli: 1_000, unitPriceMinor: 1_000, displayName: '   ' },
          ],
          payments: [],
        },
        ULID_OP,
      );
      assert.equal(posted.sourceQuotationId, ULID_Q);
      assert.equal(posted.sourceQuotationNumber, 'QT-2026-0001');
    },
  );

  assert.equal(requests.length, 9);
  assert.ok(requests[0].url.includes('status=ACCEPTED'));
  assert.ok(requests[0].url.includes('search=QT-'));
  assert.equal(requests[2].headers['idempotency-key'], ULID_OP);
  assert.equal(Object.prototype.hasOwnProperty.call(requests[2].body, 'customerPhone'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(requests[3].body, 'customerPhone'), true);
  assert.equal((requests[3].body as Record<string, unknown>).customerPhone, null);
  assert.equal(requests[5].headers['idempotency-key'], ULID_OP);
  assert.equal((requests[8].body as Record<string, unknown>).sourceQuotationId, ULID_Q);
  const postedLines = (requests[8].body as { lines: Array<Record<string, unknown>> }).lines;
  assert.equal(postedLines[0].unitId, ULID_UNIT_BOX);
  assert.equal(postedLines[0].displayName, 'Miniket Pack');
  assert.equal(Object.prototype.hasOwnProperty.call(postedLines[1], 'displayName'), false);

  // Pre-dispatch invalid argument rejections (never hit fetch)
  await assert.rejects(() => readQuotations('tok-1', { fromDate: '2026-12-31', toDate: '2026-12-01' }));
  await assert.rejects(() => readQuotationDetail('tok-1', 'bad-ulid'));
  await assert.rejects(() => createQuotation('tok-1', { partyId: null, lines: [{ productId: ULID_PROD_A, qtyMilli: 1000 }] }, ULID_OP));
  await assert.rejects(() => transitionQuotationStatus('tok-1', ULID_Q, { status: 'CONVERTED' as never, expectedVersion: 1 }));
  await assert.rejects(
    () =>
      postConnectedSale(
        'tok-1',
        {
          partyId: null,
          businessDate: '2026-12-05',
          sourceQuotationId: 'not-a-ulid',
          lines: [{ productId: ULID_PROD_A, qtyMilli: 1000, unitPriceMinor: 1000 }],
          payments: [],
        },
        ULID_OP,
      ),
    /sourceQuotationId/,
  );
});

test('Phase 7A-2 connected components preserve UI contracts, RBAC isolation, and cross-module source links', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const quotationsWorkspace = readFileSync(path.join(root, 'src/integration/ConnectedQuotationsWorkspace.tsx'), 'utf8');
  const posWorkspace = readFileSync(path.join(root, 'src/integration/ConnectedPosWorkspace.tsx'), 'utf8');
  const salesWorkspace = readFileSync(path.join(root, 'src/integration/ConnectedSalesWorkspace.tsx'), 'utf8');
  const recycleWorkspace = readFileSync(path.join(root, 'src/integration/ConnectedRecycleBinWorkspace.tsx'), 'utf8');

  // ConnectedQuotationsWorkspace design & architectural invariants
  assert.doesNotMatch(quotationsWorkspace, /@\/preview|mockQuotations|roleName\s*===\s*'owner'|font-mono/);
  assert.doesNotMatch(quotationsWorkspace, /data-erp-workflow-action/); // Quotations has no 48px terminal POS CTA
  assert.match(quotationsWorkspace, /role="combobox"/);
  assert.match(quotationsWorkspace, /data-quotation-detail-status/);
  assert.match(quotationsWorkspace, /data-quotation-converted-sale-link/);
  assert.match(quotationsWorkspace, /data-quotation-convert-pos/);

  // POS sourceQuotationId conversion handoff markers
  assert.match(posWorkspace, /sourceQuotationId/);
  assert.match(posWorkspace, /data-pos-quotation-banner/);
  assert.match(posWorkspace, /data-pos-quotation-warning/);
  assert.match(posWorkspace, /data-pos-use-current-price/);
  assert.match(posWorkspace, /data-pos-receipt-source-quotation/);

  // Sales invoice link & void rule markers (A3)
  assert.match(salesWorkspace, /data-sales-detail-source-quotation/);
  assert.match(salesWorkspace, /data-sales-void-quotation-note/);

  // Recycle bin deep-link route uses exact /app/quotations?quote= param
  assert.match(recycleWorkspace, /\/app\/quotations\?quote=/);
});
