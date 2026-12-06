import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addIsoDays,
  computeQuotationDisplayStatus,
  computeQuotationLineAmounts,
  validateQuotationCreateInput,
  validateQuotationDuplicateInput,
  validateQuotationListQuery,
  validateQuotationStatusInput,
  validateQuotationUpdateInput,
} from '../worker/src/domain/quotationValidation.ts';
import { DomainError } from '../worker/src/http/envelope.ts';
import { decodeGlobalSearchEnvelope, mapGlobalSearchToOptions } from '../src/integration/ops.ts';
import { RECYCLE_ENTITY_KINDS } from '../src/integration/recycle-offline.ts';
import { decodeSalesInvoiceDetail } from '../src/integration/sales-invoice-detail.ts';

const ULID_A = '01J00000000000000000000001';
const ULID_B = '01J00000000000000000000002';
const ULID_C = '01J00000000000000000000003';

function expectDomainError(fn: () => unknown, code: string): void {
  assert.throws(
    fn,
    (err: unknown) => err instanceof DomainError && err.code === code,
    `Expected DomainError(${code})`,
  );
}

test('quotationValidation validates query filters, dates, strict keys, and limits', () => {
  const ok = validateQuotationListQuery({
    search: '  Rahim_50%  ',
    status: 'expired',
    partyId: ULID_A,
    fromDate: '2026-11-01',
    toDate: '2026-11-30',
    cursor: ULID_B,
    limit: '25',
  });
  assert.equal(ok.search, 'Rahim_50%');
  assert.equal(ok.status, 'EXPIRED');
  assert.equal(ok.partyId, ULID_A);
  assert.equal(ok.limit, 25);

  expectDomainError(() => validateQuotationListQuery({ status: 'BOGUS' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateQuotationListQuery({ partyId: 'not-a-ulid' }), 'VALIDATION_ERROR');
  expectDomainError(
    () => validateQuotationListQuery({ fromDate: '2026-11-30', toDate: '2026-11-01' }),
    'VALIDATION_ERROR',
  );
  expectDomainError(() => validateQuotationListQuery({ limit: '101' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateQuotationListQuery({ limit: '0' }), 'VALIDATION_ERROR');
});

test('quotationValidation computes compound multi-unit BigInt amounts with single-boundary rounding', () => {
  // 2 Box (12 Pcs/Box -> unitFactorMilli=12000) + 5 Pcs @ 120,000 poisha/Box = 290,000 poisha
  const compound = computeQuotationLineAmounts({
    qtyMilli: 2000,
    secondaryQtyMilli: 5000,
    unitFactorMilli: 12000,
    unitPriceMinor: 120_000,
    lineDiscountMinor: 10_000,
  });
  assert.equal(compound.baseQtyMilli, 29000);
  assert.equal(compound.lineTotalMinor, 290_000);
  assert.equal(compound.netAmountMinor, 280_000);

  // Small unit >= factor must fail closed
  expectDomainError(
    () =>
      computeQuotationLineAmounts({
        qtyMilli: 1000,
        secondaryQtyMilli: 12000,
        unitFactorMilli: 12000,
        unitPriceMinor: 120_000,
        lineDiscountMinor: 0,
      }),
    'VALIDATION_ERROR',
  );

  // Small unit with factor 1 (1000) must fail closed
  expectDomainError(
    () =>
      computeQuotationLineAmounts({
        qtyMilli: 1000,
        secondaryQtyMilli: 500,
        unitFactorMilli: 1000,
        unitPriceMinor: 5000,
        lineDiscountMinor: 0,
      }),
    'VALIDATION_ERROR',
  );

  // Line discount > total must fail closed
  expectDomainError(
    () =>
      computeQuotationLineAmounts({
        qtyMilli: 1000,
        secondaryQtyMilli: 0,
        unitFactorMilli: 1000,
        unitPriceMinor: 5000,
        lineDiscountMinor: 5001,
      }),
    'VALIDATION_ERROR',
  );
});

test('quotationValidation validates create/update/status/duplicate schemas and EXPIRED status projection', () => {
  const created = validateQuotationCreateInput({
    customerName: 'Walk-in Prospect',
    businessDate: '2026-12-01',
    validUntil: '2026-12-08',
    discountMinor: 500,
    lines: [{ productId: ULID_A, qtyMilli: 2000, unitPriceMinor: 10_000 }],
    operationId: ULID_B,
  });
  assert.equal(created.partyId, null);
  assert.equal(created.customerName, 'Walk-in Prospect');
  assert.equal(created.operationId, ULID_B);

  expectDomainError(
    () => validateQuotationCreateInput({ lines: [{ productId: ULID_A, qtyMilli: 1000 }] }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateQuotationCreateInput({
        partyId: ULID_A,
        businessDate: '2026-12-10',
        validUntil: '2026-12-05',
        lines: [{ productId: ULID_A, qtyMilli: 1000 }],
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateQuotationUpdateInput({
        expectedVersion: 0,
        customerName: 'X',
        lines: [{ productId: ULID_A, qtyMilli: 1000 }],
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () => validateQuotationStatusInput({ status: 'CONVERTED', expectedVersion: 1 }),
    'VALIDATION_ERROR',
  );

  const dup = validateQuotationDuplicateInput(undefined);
  assert.equal(dup.businessDate, null);
  assert.equal(addIsoDays('2026-12-01', 7), '2026-12-08');
  assert.equal(computeQuotationDisplayStatus('SENT', '2026-12-01', '2026-12-02'), 'EXPIRED');
  assert.equal(computeQuotationDisplayStatus('ACCEPTED', '2026-12-01', '2026-12-02'), 'ACCEPTED');
});

test('Frontend integration decoders support paired sourceQuotationId, QUOTATION recycle kind, and optional search quotations', () => {
  assert.ok(RECYCLE_ENTITY_KINDS.includes('QUOTATION'));

  const baseSalePayload = {
    data: {
      id: ULID_A,
      number: 'INV-000001',
      partyId: ULID_B,
      isWalkIn: false,
      customerName: 'Rahim Traders',
      customerPhone: '01711000001',
      customerGuardianName: null,
      customerAddress: null,
      businessDate: '2026-12-04',
      dueDate: null,
      status: 'POSTED',
      notes: null,
      lines: [
        {
          id: ULID_C,
          productId: ULID_A,
          productName: 'LED Bulb',
          displayName: null,
          unitName: 'Pcs',
          qty: 1000,
          unitPriceMinor: 10_000,
          lineDiscountMinor: 0,
          lineTotalMinor: 10_000,
          discountShareMinor: 0,
          netAmountMinor: 10_000,
          source: 'OWN_STOCK',
          vendorPartyId: null,
          vendorName: null,
          isProvisionalCost: false,
          tracksSerial: false,
          allocations: [],
        },
      ],
      payments: [],
      itemsTotalMinor: 10_000,
      discountMinor: 0,
      grandTotalMinor: 10_000,
      paidMinor: 0,
      dueMinor: 10_000,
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
      sourceQuotationId: ULID_C,
      sourceQuotationNumber: 'QT-000001',
    },
  };

  const decoded = decodeSalesInvoiceDetail(baseSalePayload);
  assert.equal(decoded.data.sourceQuotationId, ULID_C);
  assert.equal(decoded.data.sourceQuotationNumber, 'QT-000001');

  // Unpaired sourceQuotationId without sourceQuotationNumber must fail closed
  const unpaired: Record<string, unknown> = { ...baseSalePayload.data };
  delete unpaired.sourceQuotationNumber;
  assert.throws(() => decodeSalesInvoiceDetail({ data: unpaired }), { kind: 'protocol' });

  // Global search quotations optional decode & option mapping
  const searchRes = decodeGlobalSearchEnvelope({
    data: {
      query: 'QT-000',
      products: [],
      parties: [],
      sales: [],
      purchases: [],
      expenses: [],
      quotations: [
        {
          id: ULID_C,
          number: 'QT-000001',
          customerName: 'Rahim Traders',
          businessDate: '2026-12-04',
          validUntil: '2026-12-11',
          grandTotalMinor: 25_000,
          status: 'ACCEPTED',
        },
      ],
    },
  });
  assert.equal(searchRes.data.quotations?.length, 1);
  const options = mapGlobalSearchToOptions(searchRes.data);
  assert.equal(options[0].kind, 'Quotation');
  assert.equal(options[0].path, `/app/quotations?quote=${ULID_C}`);
});
