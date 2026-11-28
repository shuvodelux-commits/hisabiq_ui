import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertExactQueryParams,
  computeSaleAgeing,
  prorateInvoiceDiscount,
  validatePosProductQuery,
  validateSaleCreateInput,
  validateSaleDraftCreateInput,
  validateSaleDraftUpdateInput,
  validateSalesListQuery,
  validateSalesReturnCreateInput,
  validateSalesReturnListQuery,
  validateSaleVoidInput,
} from '../worker/src/domain/salesValidation.ts';
import { DomainError } from '../worker/src/http/envelope.ts';

const ULID_A = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const ULID_B = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const ULID_C = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const HEX24 = '0123456789abcdef01234567';

function expectDomainError(fn: () => unknown, code: string, status = 400): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof DomainError, `Expected DomainError ${code}`);
  assert.equal(caught.code, code);
  assert.equal(caught.status, status);
}

test('Phase 5A: assertExactQueryParams rejects unknown and duplicate params', () => {
  const ok = assertExactQueryParams(
    new URL('https://hisabiq.local/api/v1/sales?limit=20&origin=ONLINE'),
    ['limit', 'origin'],
  );
  assert.deepEqual(ok, { limit: '20', origin: 'ONLINE' });

  expectDomainError(
    () => assertExactQueryParams(new URL('https://hisabiq.local/api/v1/sales?bogus=1'), ['limit']),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () => assertExactQueryParams(new URL('https://hisabiq.local/api/v1/sales?limit=10&limit=20'), ['limit']),
    'VALIDATION_ERROR',
  );
});

test('Phase 5A: validatePosProductQuery enforces LEGACY and GLOBAL_V2 cursors and bounds', () => {
  const legacy = validatePosProductQuery({
    search: '  Rice  ',
    barcode: ' 894123 ',
    categoryId: ULID_A,
    brandId: ULID_B,
    stockStatus: 'IN_STOCK',
    customerPartyId: ULID_C,
    cursor: ULID_A,
    limit: '25',
  });
  assert.equal(legacy.rankingMode, 'LEGACY');
  assert.equal(legacy.search, 'Rice');
  assert.equal(legacy.barcode, '894123');
  assert.equal(legacy.limit, 25);
  assert.equal(legacy.rankedCursor, null);

  const v2 = validatePosProductQuery({
    rankingMode: 'GLOBAL_V2',
    cursor: `v2.1010.${ULID_A}.${HEX24}`,
    limit: '100',
  });
  assert.equal(v2.rankingMode, 'GLOBAL_V2');
  assert.deepEqual(v2.rankedCursor, { score: 1010, id: ULID_A, fingerprint: HEX24 });

  expectDomainError(() => validatePosProductQuery({ search: 'x'.repeat(121) }), 'VALIDATION_ERROR');
  expectDomainError(() => validatePosProductQuery({ barcode: 'x'.repeat(65) }), 'VALIDATION_ERROR');
  expectDomainError(() => validatePosProductQuery({ categoryId: 'bad' }), 'VALIDATION_ERROR');
  expectDomainError(() => validatePosProductQuery({ brandId: 'bad' }), 'VALIDATION_ERROR');
  expectDomainError(() => validatePosProductQuery({ stockStatus: 'UNKNOWN' }), 'VALIDATION_ERROR');
  expectDomainError(() => validatePosProductQuery({ customerPartyId: 'bad' }), 'VALIDATION_ERROR');
  expectDomainError(() => validatePosProductQuery({ rankingMode: 'V3' }), 'VALIDATION_ERROR');
  expectDomainError(() => validatePosProductQuery({ cursor: 'not-ulid' }), 'VALIDATION_ERROR');
  expectDomainError(() => validatePosProductQuery({ cursor: 'a'.repeat(121) }), 'VALIDATION_ERROR');
  expectDomainError(() => validatePosProductQuery({ rankingMode: 'GLOBAL_V2', cursor: ULID_A }), 'VALIDATION_ERROR');
  expectDomainError(
    () => validatePosProductQuery({ rankingMode: 'GLOBAL_V2', cursor: `v2.1011.${ULID_A}.${HEX24}` }),
    'VALIDATION_ERROR',
  );
  expectDomainError(() => validatePosProductQuery({ limit: '0' }), 'VALIDATION_ERROR');
  expectDomainError(() => validatePosProductQuery({ limit: '101' }), 'VALIDATION_ERROR');
  expectDomainError(() => validatePosProductQuery({ limit: 'abc' }), 'VALIDATION_ERROR');
});

test('Phase 5A: Sale Draft create/update validation guards cart depth, data: URI, proto keys, and size', () => {
  const valid = validateSaleDraftCreateInput({
    label: 'Counter #1',
    customerName: 'Rahim Traders',
    itemCount: 3,
    grandTotalMinor: 45000,
    cart: { lines: [{ id: ULID_A, qty: 2, active: true, note: null }] },
  });
  assert.equal(valid.label, 'Counter #1');
  assert.equal(valid.itemCount, 3);

  const upd = validateSaleDraftUpdateInput({
    label: 'Counter #1',
    customerName: null,
    itemCount: 0,
    grandTotalMinor: 0,
    cart: {},
    expectedVersion: 1,
  });
  assert.equal(upd.expectedVersion, 1);

  expectDomainError(() => validateSaleDraftCreateInput(null), 'VALIDATION_ERROR');
  expectDomainError(() => validateSaleDraftCreateInput([]), 'VALIDATION_ERROR');
  expectDomainError(
    () =>
      validateSaleDraftCreateInput({
        label: 'A',
        customerName: null,
        itemCount: 1,
        grandTotalMinor: 0,
        cart: {},
        extra: 1,
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateSaleDraftCreateInput({
        label: ' A ',
        customerName: null,
        itemCount: 1,
        grandTotalMinor: 0,
        cart: {},
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateSaleDraftCreateInput({
        label: 'A',
        customerName: ' Rahim ',
        itemCount: 1,
        grandTotalMinor: 0,
        cart: {},
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateSaleDraftCreateInput({
        label: 123,
        customerName: null,
        itemCount: 1,
        grandTotalMinor: 0,
        cart: {},
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateSaleDraftCreateInput({
        label: 'A',
        customerName: null,
        itemCount: 1,
        grandTotalMinor: 0,
        cart: { img: 'DATA:image/png;base64,AAA' },
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateSaleDraftCreateInput({
        label: 'A',
        customerName: null,
        itemCount: 1,
        grandTotalMinor: 0,
        cart: { constructor: {} },
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateSaleDraftCreateInput({
        label: 'A',
        customerName: null,
        itemCount: 1,
        grandTotalMinor: 0,
        cart: { n: Number.POSITIVE_INFINITY },
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateSaleDraftCreateInput({
        label: 'A',
        customerName: null,
        itemCount: 1,
        grandTotalMinor: 0,
        cart: [],
      }),
    'VALIDATION_ERROR',
  );
  let deep: Record<string, unknown> = { leaf: 1 };
  for (let i = 0; i < 42; i += 1) deep = { child: deep };
  expectDomainError(
    () =>
      validateSaleDraftCreateInput({
        label: 'A',
        customerName: null,
        itemCount: 1,
        grandTotalMinor: 0,
        cart: deep,
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateSaleDraftCreateInput({
        label: 'A',
        customerName: null,
        itemCount: 1,
        grandTotalMinor: 0,
        cart: { big: 'a'.repeat(121_000) },
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateSaleDraftUpdateInput({
        label: 'A',
        customerName: null,
        itemCount: 1,
        grandTotalMinor: 0,
        cart: {},
        expectedVersion: 0,
      }),
    'VALIDATION_ERROR',
  );
});

test('Phase 5A: Sale create, list, void, and return validators reject invalid fields', () => {
  const sale = validateSaleCreateInput({
    partyId: ULID_A,
    businessDate: '2026-11-27',
    dueDate: '2026-12-10',
    notes: '  Priority delivery  ',
    discountMinor: 500,
    applyRounding: false,
    overpaymentMode: 'ADVANCE',
    draftId: ULID_B,
    originMode: 'OFFLINE',
    originDeviceName: 'Counter Tab',
    originDeviceCode: 'POS-01',
    deviceCreatedAt: '2026-11-27T10:00:00.000Z',
    presentation: {
      customerDisplayName: 'Rahim',
      deliveryAddress: 'Dhaka',
    },
    lines: [
      {
        productId: ULID_C,
        qtyMilli: 2000,
        unitId: ULID_A,
        unitPriceMinor: 12000,
        lineDiscountMinor: 200,
        displayName: 'Premium Rice',
      },
    ],
    payments: [{ accountCode: 'CASH:MAIN', amountMinor: 20000 }],
    operationId: ULID_C,
  });
  assert.equal(sale.notes, 'Priority delivery');
  assert.equal(sale.lines.length, 1);
  assert.equal(sale.payments.length, 1);

  expectDomainError(() => validateSaleCreateInput({ lines: [] }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSaleCreateInput({ partyId: 'bad', lines: [{ productId: ULID_A, qtyMilli: 1000 }] }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSaleCreateInput({ businessDate: '2026-02-30', lines: [{ productId: ULID_A, qtyMilli: 1000 }] }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSaleCreateInput({ dueDate: 'bad', lines: [{ productId: ULID_A, qtyMilli: 1000 }] }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSaleCreateInput({ applyRounding: 'yes', lines: [{ productId: ULID_A, qtyMilli: 1000 }] }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSaleCreateInput({ overpaymentMode: 'NONE', lines: [{ productId: ULID_A, qtyMilli: 1000 }] }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSaleCreateInput({ draftId: 'bad', lines: [{ productId: ULID_A, qtyMilli: 1000 }] }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSaleCreateInput({ originMode: 'MOBILE', lines: [{ productId: ULID_A, qtyMilli: 1000 }] }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSaleCreateInput({ deviceCreatedAt: 'not-iso', lines: [{ productId: ULID_A, qtyMilli: 1000 }] }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSaleCreateInput({ lines: [{ productId: 'bad', qtyMilli: 1000 }] }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSaleCreateInput({ lines: [{ productId: ULID_A, qtyMilli: 0 }] }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSaleCreateInput({ lines: [{ productId: ULID_A, qtyMilli: 1000, unitId: 'bad' }] }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSaleCreateInput({ lines: [{ productId: ULID_A, qtyMilli: 1000 }], payments: 'bad' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSaleCreateInput({ lines: [{ productId: ULID_A, qtyMilli: 1000 }], operationId: 'bad' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSaleCreateInput({ lines: [{ productId: ULID_A, qtyMilli: 1000 }], presentation: { bogus: 'x' } }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSaleCreateInput({ lines: [{ productId: ULID_A, qtyMilli: 1000 }], notes: 123 }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSaleCreateInput({ lines: [{ productId: ULID_A, qtyMilli: 1000 }], notes: 'x'.repeat(501) }), 'VALIDATION_ERROR');

  const listQ = validateSalesListQuery({
    search: 'INV',
    partyId: ULID_A,
    fromDate: '2026-11-01',
    toDate: '2026-11-30',
    unpaidOnly: 'true',
    origin: 'ONLINE',
    cursor: ULID_B,
    limit: '50',
  });
  assert.equal(listQ.unpaidOnly, true);
  assert.equal(validateSalesListQuery({ unpaidOnly: 'false' }).unpaidOnly, false);
  expectDomainError(() => validateSalesListQuery({ search: 'x'.repeat(65) }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSalesListQuery({ partyId: 'bad' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSalesListQuery({ fromDate: 'bad' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSalesListQuery({ toDate: 'bad' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSalesListQuery({ fromDate: '2026-12-01', toDate: '2026-11-01' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSalesListQuery({ unpaidOnly: 'yes' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSalesListQuery({ origin: 'POS' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSalesListQuery({ cursor: 'bad' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSalesListQuery({ limit: '201' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSalesListQuery({ limit: 'abc' }), 'VALIDATION_ERROR');

  assert.deepEqual(validateSaleVoidInput({ expectedVersion: 1, reason: '  Wrong entry  ' }), {
    expectedVersion: 1,
    reason: 'Wrong entry',
  });
  expectDomainError(() => validateSaleVoidInput({ expectedVersion: 1, reason: '   ' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSaleVoidInput({ expectedVersion: 1, reason: 42 }), 'VALIDATION_ERROR');

  const ret = validateSalesReturnCreateInput({
    saleId: ULID_A,
    businessDate: '2026-11-27',
    reason: 'DAMAGED',
    note: 'Broken seal',
    lines: [{ saleLineId: ULID_B, qty: 1000 }],
    refundMinor: 5000,
    refundAccountCode: 'CASH:MAIN',
    operationId: ULID_C,
  });
  assert.equal(ret.refundMinor, 5000);
  assert.equal(ret.refundAccountParsed?.prefix, 'CASH');

  expectDomainError(() => validateSalesReturnCreateInput({ saleId: 'bad', reason: 'DAMAGED', lines: [{ saleLineId: ULID_B, qty: 1000 }] }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSalesReturnCreateInput({ saleId: ULID_A, businessDate: 'bad', reason: 'DAMAGED', lines: [{ saleLineId: ULID_B, qty: 1000 }] }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSalesReturnCreateInput({ saleId: ULID_A, reason: 'EXPIRED', lines: [{ saleLineId: ULID_B, qty: 1000 }] }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSalesReturnCreateInput({ saleId: ULID_A, reason: 'DAMAGED', lines: [] }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSalesReturnCreateInput({ saleId: ULID_A, reason: 'DAMAGED', lines: [{ saleLineId: 'bad', qty: 1000 }] }), 'VALIDATION_ERROR');
  expectDomainError(
    () =>
      validateSalesReturnCreateInput({
        saleId: ULID_A,
        reason: 'DAMAGED',
        lines: [
          { saleLineId: ULID_B, qty: 1000 },
          { saleLineId: ULID_B, qty: 500 },
        ],
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateSalesReturnCreateInput({
        saleId: ULID_A,
        reason: 'DAMAGED',
        lines: [{ saleLineId: ULID_B, qty: 1000 }],
        refundMinor: 100,
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateSalesReturnCreateInput({
        saleId: ULID_A,
        reason: 'DAMAGED',
        lines: [{ saleLineId: ULID_B, qty: 1000 }],
        refundMinor: 0,
        refundAccountCode: 'CASH:MAIN',
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateSalesReturnCreateInput({
        saleId: ULID_A,
        reason: 'DAMAGED',
        lines: [{ saleLineId: ULID_B, qty: 1000 }],
        operationId: 'bad',
      }),
    'VALIDATION_ERROR',
  );

  assert.deepEqual(validateSalesReturnListQuery({ cursor: ULID_A, limit: '50' }), { cursor: ULID_A, limit: 50 });
  expectDomainError(() => validateSalesReturnListQuery({ cursor: 'bad' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSalesReturnListQuery({ limit: '101' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSalesReturnListQuery({ limit: 'x' }), 'VALIDATION_ERROR');
});

test('Phase 5A: computeSaleAgeing and prorateInvoiceDiscount are exact', () => {
  assert.equal(computeSaleAgeing(null, '2026-11-27', 'VOIDED', 1000, '2026-12-30'), 'NOT_DUE');
  assert.equal(computeSaleAgeing(null, '2026-11-27', 'POSTED', 0, '2026-12-30'), 'NOT_DUE');
  assert.equal(computeSaleAgeing('2026-12-01', '2026-11-27', 'POSTED', 1000, '2026-11-27'), 'NOT_DUE');
  assert.equal(computeSaleAgeing('2026-11-10', '2026-11-01', 'POSTED', 1000, '2026-11-27'), 'D1_30');
  assert.equal(computeSaleAgeing('2026-10-15', '2026-10-01', 'POSTED', 1000, '2026-11-27'), 'D31_60');
  assert.equal(computeSaleAgeing('2026-09-10', '2026-09-01', 'POSTED', 1000, '2026-11-27'), 'D61_90');
  assert.equal(computeSaleAgeing('2026-07-01', '2026-07-01', 'POSTED', 1000, '2026-11-27'), 'D90_PLUS');

  assert.deepEqual(prorateInvoiceDiscount([1000, 1000, 1000], 100), [34, 33, 33]);
  assert.deepEqual(prorateInvoiceDiscount([1000, 2000], 0), [0, 0]);
  assert.deepEqual(prorateInvoiceDiscount([0, 0], 100), [0, 0]);
});
