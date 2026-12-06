import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addCalendarMonths,
  isWarrantyLive,
  normalizeSerialNo,
  validateAvailableSerialsQuery,
  validateRecordSerialsInput,
  validateSerialBatchList,
  validateWarrantyClaimCreateInput,
  validateWarrantyClaimMoveInput,
  validateWarrantyListQuery,
  validateWarrantyLookupQuery,
} from '../worker/src/domain/warrantyValidation.ts';
import {
  validatePurchaseCreateInput,
  validatePurchaseReturnCreateInput,
} from '../worker/src/domain/purchaseValidation.ts';
import {
  validateSaleCreateInput,
  validateSalesReturnCreateInput,
} from '../worker/src/domain/salesValidation.ts';
import { DomainError } from '../worker/src/http/envelope.ts';
import { decodeGlobalSearchEnvelope, mapGlobalSearchToOptions } from '../src/integration/ops.ts';

const ULID_A = '01J00000000000000000000001';
const ULID_B = '01J00000000000000000000002';
const ULID_C = '01J00000000000000000000003';
const ULID_D = '01J00000000000000000000004';

function expectDomainError(fn: () => unknown, code: string): void {
  assert.throws(
    fn,
    (err: unknown) => err instanceof DomainError && err.code === code,
    `Expected DomainError(${code})`,
  );
}

test('warrantyValidation calendar-month math handles month-end clamping, leap years, and boundary inputs', () => {
  assert.equal(addCalendarMonths('2026-01-31', 1), '2026-02-28');
  assert.equal(addCalendarMonths('2024-01-31', 1), '2024-02-29'); // leap year
  assert.equal(addCalendarMonths('2026-03-31', 1), '2026-04-30');
  assert.equal(addCalendarMonths('2026-11-15', 14), '2028-01-15');
  assert.equal(addCalendarMonths('2026-12-01', 0), '2026-12-01');

  expectDomainError(() => addCalendarMonths('2026-02-29', 1), 'VALIDATION_ERROR');
  expectDomainError(() => addCalendarMonths('2026-01-01', -1), 'VALIDATION_ERROR');
  expectDomainError(() => addCalendarMonths('2026-01-01', 1201), 'VALIDATION_ERROR');
  expectDomainError(() => addCalendarMonths('2026-01-01', 1.5), 'VALIDATION_ERROR');

  assert.equal(isWarrantyLive(null, '2026-12-05'), false);
  assert.equal(isWarrantyLive('2026-12-05', '2026-12-05'), true);
  assert.equal(isWarrantyLive('2026-12-04', '2026-12-05'), false);

  assert.equal(normalizeSerialNo('  SN-Aa\u0065\u0301  '), 'sn-aaé');
});

test('warrantyValidation validates serial batches, available serial query, and claim lookup query', () => {
  const rec = validateRecordSerialsInput({
    purchaseLineId: ULID_A,
    serials: ['  SN-1001 ', 'SN-1002'],
  });
  assert.equal(rec.purchaseLineId, ULID_A);
  assert.deepEqual(rec.serials, ['SN-1001', 'SN-1002']);

  // Duplicate case-insensitive serials rejected
  expectDomainError(
    () => validateRecordSerialsInput({ purchaseLineId: ULID_A, serials: ['abc-1', 'ABC-1'] }),
    'VALIDATION_ERROR',
  );
  // Extra keys, empty list, non-string, oversized list rejected
  expectDomainError(
    () => validateRecordSerialsInput({ purchaseLineId: ULID_A, serials: ['x'], extra: true }),
    'VALIDATION_ERROR',
  );
  expectDomainError(() => validateRecordSerialsInput({ purchaseLineId: 'bad', serials: ['x'] }), 'VALIDATION_ERROR');
  expectDomainError(() => validateSerialBatchList([], 'serials', 500), 'VALIDATION_ERROR');
  expectDomainError(() => validateSerialBatchList(['   '], 'serials', 500), 'VALIDATION_ERROR');
  expectDomainError(() => validateSerialBatchList(['bad\x07line'], 'serials', 500), 'VALIDATION_ERROR');
  expectDomainError(() => validateSerialBatchList(['A'.repeat(65)], 'serials', 500), 'VALIDATION_ERROR');

  const avail = validateAvailableSerialsQuery({ search: ' walton_50% ', limit: '250' });
  assert.equal(avail.search, 'walton_50%');
  assert.equal(avail.limit, 250);
  assert.deepEqual(validateAvailableSerialsQuery({}), { search: null, limit: 100 });
  expectDomainError(() => validateAvailableSerialsQuery({ limit: '501' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateAvailableSerialsQuery({ limit: '0' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateAvailableSerialsQuery({ search: 'x'.repeat(121) }), 'VALIDATION_ERROR');

  const lookup = validateWarrantyLookupQuery({ serial: ' SN-9 ', invoiceNumber: 'INV-1' });
  assert.equal(lookup.serial, 'SN-9');
  assert.equal(lookup.invoiceNumber, 'INV-1');
  assert.equal(lookup.phone, null);
  expectDomainError(() => validateWarrantyLookupQuery({ serial: '   ' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateWarrantyLookupQuery({ phone: 'x'.repeat(41) }), 'VALIDATION_ERROR');
  expectDomainError(() => validateWarrantyLookupQuery({ serial: 'abc\n' }), 'VALIDATION_ERROR');
});

test('warrantyValidation validates list filters, claim creation, and 4-stage move transitions/settlements', () => {
  const listQ = validateWarrantyListQuery({
    status: 'sent_to_supplier',
    openOnly: 'true',
    search: 'তারেক ওয়ালটন',
    fromDate: '2026-11-01',
    toDate: '2026-11-30',
    cursor: ULID_B,
    limit: '75',
  });
  assert.equal(listQ.status, 'SENT_TO_SUPPLIER');
  assert.equal(listQ.openOnly, true);
  assert.equal(listQ.limit, 75);

  expectDomainError(() => validateWarrantyListQuery({ status: 'UNKNOWN' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateWarrantyListQuery({ openOnly: 'maybe' }), 'VALIDATION_ERROR');
  expectDomainError(
    () => validateWarrantyListQuery({ fromDate: '2026-12-10', toDate: '2026-12-01' }),
    'VALIDATION_ERROR',
  );
  expectDomainError(() => validateWarrantyListQuery({ cursor: 'bad' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateWarrantyListQuery({ limit: '101' }), 'VALIDATION_ERROR');

  // Serialized claim create with loaner & Bangla multiline description
  const createSerialized = validateWarrantyClaimCreateInput({
    inventoryUnitId: ULID_A,
    issueDescription: 'স্ক্রিন ফ্লিকার করছে\nচার্জিং পোর্ট কাজ করে না',
    claimDate: '2026-12-05',
    handling: 'COURIER',
    route: 'SUPPLIER',
    courierName: 'Steadfast',
    supplierPartyId: ULID_B,
    supplierRef: 'SUP-REF-1',
    expectedDate: '2026-12-12',
    loanerUnitId: ULID_C,
  });
  assert.equal(createSerialized.handling, 'COURIER');
  assert.equal(createSerialized.loanerUnitId, ULID_C);

  // Reject missing locator, same loaner as claimed unit, expectedDate < claimDate, unknown key
  expectDomainError(() => validateWarrantyClaimCreateInput({ issueDescription: 'Faulty' }), 'VALIDATION_ERROR');
  expectDomainError(
    () => validateWarrantyClaimCreateInput({ saleId: ULID_A, issueDescription: 'Faulty' }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateWarrantyClaimCreateInput({
        inventoryUnitId: ULID_A,
        loanerUnitId: ULID_A,
        issueDescription: 'Same unit',
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateWarrantyClaimCreateInput({
        inventoryUnitId: ULID_A,
        claimDate: '2026-12-10',
        expectedDate: '2026-12-09',
        issueDescription: 'Date order',
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () => validateWarrantyClaimCreateInput({ inventoryUnitId: ULID_A, issueDescription: 'x', bogus: 1 }),
    'VALIDATION_ERROR',
  );

  // Non-terminal move with loaner ISSUE
  const moveLoaner = validateWarrantyClaimMoveInput({
    toStatus: 'SENT_TO_SUPPLIER',
    version: 1,
    loanerAction: 'ISSUE',
    loanerUnitId: ULID_D,
    note: 'Couriered with loaner',
  });
  assert.equal(moveLoaner.loanerAction, 'ISSUE');
  assert.equal(moveLoaner.loanerUnitId, ULID_D);

  // Settled REPLACE + recovery
  const moveReplace = validateWarrantyClaimMoveInput({
    toStatus: 'SETTLED',
    version: 2,
    settlement: 'REPLACE',
    replacementUnitId: ULID_C,
    recoveryMinor: 5000,
    recoveryAccountCode: 'CASH:MAIN',
    settlementNote: 'Replaced & recovered 50 BDT',
  });
  assert.equal(moveReplace.settlement, 'REPLACE');
  assert.equal(moveReplace.recoveryMinor, 5000);
  assert.equal(moveReplace.recoveryAccountCode, 'CASH:MAIN');

  // Settled REFUND with split cash + customer credit
  const moveRefund = validateWarrantyClaimMoveInput({
    toStatus: 'SETTLED',
    version: 3,
    settlement: 'REFUND',
    refundMinor: 10_000,
    refundAccountCode: `BANK:${ULID_A}`,
    refundCreditMinor: 5_000,
  });
  assert.equal(moveRefund.refundMinor, 10_000);
  assert.equal(moveRefund.refundCreditMinor, 5_000);

  // Rejected claim coerces/accepts settlement='REJECTED' and forbids financial fields
  const moveRejected = validateWarrantyClaimMoveInput({
    toStatus: 'REJECTED',
    version: 1,
    note: 'Physical liquid damage',
  });
  assert.equal(moveRejected.settlement, 'REJECTED');

  // Negative / invalid transitions on move validator
  expectDomainError(
    () => validateWarrantyClaimMoveInput({ toStatus: 'SETTLED', version: 1 }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () => validateWarrantyClaimMoveInput({ toStatus: 'SETTLED', version: 1, settlement: 'REJECTED' }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateWarrantyClaimMoveInput({
        toStatus: 'SETTLED',
        version: 1,
        settlement: 'REPAIR',
        replacementUnitId: ULID_C,
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateWarrantyClaimMoveInput({
        toStatus: 'SETTLED',
        version: 1,
        settlement: 'REFUND',
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateWarrantyClaimMoveInput({
        toStatus: 'SETTLED',
        version: 1,
        settlement: 'REFUND',
        refundMinor: 1000,
        refundAccountCode: `LOAN:${ULID_A}`,
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateWarrantyClaimMoveInput({
        toStatus: 'SETTLED',
        version: 1,
        settlement: 'REPAIR',
        recoveryMinor: 1000,
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateWarrantyClaimMoveInput({
        toStatus: 'SENT_TO_SUPPLIER',
        version: 1,
        settlement: 'REPAIR',
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateWarrantyClaimMoveInput({
        toStatus: 'SETTLED',
        version: 1,
        settlement: 'REPAIR',
        loanerAction: 'ISSUE',
        loanerUnitId: ULID_B,
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateWarrantyClaimMoveInput({
        toStatus: 'REJECTED',
        version: 1,
        recoveryMinor: 100,
        recoveryAccountCode: 'CASH:MAIN',
      }),
    'VALIDATION_ERROR',
  );
});

test('purchase/sale/return validators support optional serials/serialUnitIds and ops global search decodes warrantyClaims', () => {
  const p = validatePurchaseCreateInput({
    supplierPartyId: ULID_A,
    lines: [{ productId: ULID_B, qty: 2000, unitPriceMinor: 50_000, serials: ['SN-1', 'SN-2'] }],
  });
  assert.deepEqual(p.lines[0].serials, ['SN-1', 'SN-2']);

  const pr = validatePurchaseReturnCreateInput({
    purchaseId: ULID_A,
    reason: 'DAMAGED',
    lines: [{ purchaseLineId: ULID_B, qty: 1000, serialUnitIds: [ULID_C] }],
  });
  assert.deepEqual(pr.lines[0].serialUnitIds, [ULID_C]);
  // Cross-line duplicate serialUnitId rejected
  expectDomainError(
    () =>
      validatePurchaseReturnCreateInput({
        purchaseId: ULID_A,
        reason: 'DAMAGED',
        lines: [
          { purchaseLineId: ULID_B, qty: 1000, serialUnitIds: [ULID_C] },
          { purchaseLineId: ULID_D, qty: 1000, serialUnitIds: [ULID_C] },
        ],
      }),
    'VALIDATION_ERROR',
  );

  const sale = validateSaleCreateInput({
    lines: [{ productId: ULID_B, qtyMilli: 2000, serialUnitIds: [ULID_C, ULID_D] }],
    payments: [],
  });
  assert.deepEqual(sale.lines[0].serialUnitIds, [ULID_C, ULID_D]);
  // Duplicate serialUnitId across lines rejected
  expectDomainError(
    () =>
      validateSaleCreateInput({
        lines: [
          { productId: ULID_A, qtyMilli: 1000, serialUnitIds: [ULID_C] },
          { productId: ULID_B, qtyMilli: 1000, serialUnitIds: [ULID_C] },
        ],
        payments: [],
      }),
    'VALIDATION_ERROR',
  );

  const sr = validateSalesReturnCreateInput({
    saleId: ULID_A,
    reason: 'WRONG_ITEM',
    lines: [{ saleLineId: ULID_B, qty: 1000, serialUnitIds: [ULID_C] }],
  });
  assert.deepEqual(sr.lines[0].serialUnitIds, [ULID_C]);

  // Global search live decoder with warrantyClaims
  const decodedSearch = decodeGlobalSearchEnvelope({
    data: {
      query: 'WRN-000',
      products: [],
      parties: [],
      sales: [],
      purchases: [],
      expenses: [],
      quotations: [],
      warrantyClaims: [
        {
          id: ULID_D,
          number: 'WRN-000001',
          customerName: 'Tareq Electronics',
          productName: 'Walton Fridge',
          serialNo: 'WLT-8899',
          claimDate: '2026-12-05',
          status: 'RECEIVED',
        },
      ],
    },
  });
  assert.equal(decodedSearch.data.warrantyClaims?.length, 1);
  const opts = mapGlobalSearchToOptions(decodedSearch.data);
  assert.equal(opts[0].kind, 'Warranty');
  assert.equal(opts[0].path, `/app/warranty?claim=${ULID_D}`);

  // Non-array warrantyClaims fails closed
  assert.throws(() =>
    decodeGlobalSearchEnvelope({
      data: {
        query: 'x',
        products: [],
        parties: [],
        sales: [],
        purchases: [],
        expenses: [],
        warrantyClaims: 'bad',
      },
    }),
  );
});
