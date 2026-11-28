import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateAddLandedCostInput,
  validateDraftVersionInput,
  validatePurchaseCreateInput,
  validatePurchaseDraftCreateInput,
  validatePurchaseDraftListQuery,
  validatePurchaseDraftUpdateInput,
  validatePurchaseListQuery,
  validatePurchaseReturnCreateInput,
  validatePurchaseReturnListQuery,
  validatePurchaseVoidInput,
} from '../worker/src/domain/purchaseValidation.ts';
import { DomainError } from '../worker/src/http/envelope.ts';
import { MAX_MONEY_MINOR } from '../worker/src/domain/moneyValidation.ts';
import { MAX_QTY_MILLI } from '../worker/src/domain/catalogValidation.ts';
import { decodePurchase, decodePurchaseList } from '../src/integration/purchases.ts';
import { decodePurchaseDraft, decodePurchaseDraftList } from '../src/integration/purchase-drafts.ts';
import { decodeReturnablePurchase } from '../src/integration/returns.ts';
import { decodePurchaseReturnHistory } from '../src/integration/purchase-return-history.ts';

const ULID_A = '01J00000000000000000000001';
const ULID_B = '01J00000000000000000000002';
const ULID_C = '01J00000000000000000000003';
const ULID_D = '01J00000000000000000000004';

function expectDomainError(fn: () => unknown, expectedCode = 'VALIDATION_ERROR'): DomainError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof DomainError, `Expected DomainError, got ${String(err)}`);
    assert.equal(err.code, expectedCode);
    return err;
  }
  assert.fail('Expected DomainError to be thrown');
}

describe('Phase 5B — Purchase Draft, Purchase, Landed Cost, Void & Purchase Return Validation Contracts', () => {
  it('validates purchase draft queries, create/update/version payloads, and strict cart JSON guards', () => {
    assert.deepEqual(validatePurchaseDraftListQuery({}), { state: 'active' });
    assert.deepEqual(validatePurchaseDraftListQuery({ state: 'deleted' }), { state: 'deleted' });
    expectDomainError(() => validatePurchaseDraftListQuery({ state: 'purged' }));

    const createValid = validatePurchaseDraftCreateInput({
      label: 'Rahim Draft #1',
      supplierName: 'রহিম ট্রেডার্স',
      itemCount: 3,
      grandTotalMinor: 125_000,
      cart: { lines: [{ qty: 2, note: 'বাক্স' }], nested: { ok: true } },
      operationId: ULID_A,
    });
    assert.equal(createValid.label, 'Rahim Draft #1');
    assert.equal(createValid.operationId, ULID_A);

    // Untrimmed label, untrimmed supplierName, invalid operationId, extra key, forbidden cart keys, data: URI, depth/cyclic
    expectDomainError(() =>
      validatePurchaseDraftCreateInput({
        label: ' Untrimmed ',
        supplierName: null,
        itemCount: 0,
        grandTotalMinor: 0,
        cart: {},
        operationId: ULID_A,
      }),
    );
    expectDomainError(() =>
      validatePurchaseDraftCreateInput({
        label: 'Valid',
        supplierName: ' Space ',
        itemCount: 0,
        grandTotalMinor: 0,
        cart: {},
        operationId: ULID_A,
      }),
    );
    expectDomainError(() =>
      validatePurchaseDraftCreateInput({
        label: 'Valid',
        supplierName: null,
        itemCount: 0,
        grandTotalMinor: 0,
        cart: { img: 'data:image/png;base64,AAAA' },
        operationId: ULID_A,
      }),
    );
    expectDomainError(() =>
      validatePurchaseDraftCreateInput({
        label: 'Valid',
        supplierName: null,
        itemCount: 0,
        grandTotalMinor: 0,
        cart: JSON.parse('{"__proto__":{"polluted":true}}'),
        operationId: ULID_A,
      }),
    );
    expectDomainError(() =>
      validatePurchaseDraftCreateInput({
        label: 'Valid',
        supplierName: null,
        itemCount: 0,
        grandTotalMinor: MAX_MONEY_MINOR + 1,
        cart: {},
        operationId: ULID_A,
      }),
    );

    const updValid = validatePurchaseDraftUpdateInput({
      label: 'Updated',
      supplierName: null,
      itemCount: 1,
      grandTotalMinor: 5000,
      cart: { ok: true },
      expectedVersion: 2,
    });
    assert.equal(updValid.expectedVersion, 2);
    expectDomainError(() => validateDraftVersionInput({ expectedVersion: 0 }));
    assert.deepEqual(validateDraftVersionInput({ expectedVersion: 4 }), { expectedVersion: 4 });
  });

  it('validates purchase list query filters, dates, settlement modes, cursor & limit bounds', () => {
    const q = validatePurchaseListQuery({
      search: '  PUR-001 ',
      supplierPartyId: ULID_A,
      fromDate: '2026-11-01',
      toDate: '2026-11-30',
      settlement: 'UNPAID',
      cursor: ULID_B,
      limit: '50',
    });
    assert.equal(q.search, 'PUR-001');
    assert.equal(q.settlement, 'UNPAID');
    assert.equal(q.limit, 50);

    expectDomainError(() => validatePurchaseListQuery({ fromDate: '2026-11-30', toDate: '2026-11-01' }));
    expectDomainError(() => validatePurchaseListQuery({ fromDate: '2026-02-30' }));
    expectDomainError(() => validatePurchaseListQuery({ settlement: 'PARTIAL' }));
    expectDomainError(() => validatePurchaseListQuery({ limit: '101' }));
    expectDomainError(() => validatePurchaseListQuery({ limit: 'abc' }));
    expectDomainError(() => validatePurchaseListQuery({ search: 'x'.repeat(81) }));
  });

  it('validates purchase create with landed costs (BY_VALUE/BY_QTY/MANUAL), split payments, shorthand payment & ceilings', () => {
    const valid = validatePurchaseCreateInput({
      supplierPartyId: ULID_A,
      supplierBillRef: 'SUP-INV-99',
      businessDate: '2026-11-28',
      dueDate: '2026-12-15',
      notes: 'Rice & Oil batch',
      discountMinor: 5000,
      lines: [
        { productId: ULID_B, qty: 2000, purchaseUnitId: ULID_C, unitPriceMinor: 50_000, expiryDate: '2027-06-01' },
        { productId: ULID_D, qty: 1000, unitPriceMinor: 25_000 },
      ],
      landedCosts: [
        { category: 'TRANSPORT', method: 'BY_VALUE', amountMinor: 4000, description: 'Truck fare' },
        {
          category: 'LABOUR',
          method: 'MANUAL',
          amountMinor: 2000,
          paidAccountCode: 'CASH:MAIN',
          allocations: [
            { lineIndex: 0, amountMinor: 1200 },
            { lineIndex: 1, amountMinor: 800 },
          ],
        },
      ],
      payments: [{ accountCode: 'CASH:MAIN', amountMinor: 60_000 }],
    });
    assert.equal(valid.lines.length, 2);
    assert.equal(valid.landedCosts.length, 2);
    assert.equal(valid.payments.length, 1);

    // Reject mixing payments[] and shorthand paidMinor/paidAccountCode
    expectDomainError(() =>
      validatePurchaseCreateInput({
        supplierPartyId: ULID_A,
        lines: [{ productId: ULID_B, qty: 1000, unitPriceMinor: 1000 }],
        payments: [{ accountCode: 'CASH:MAIN', amountMinor: 1000 }],
        paidMinor: 1000,
        paidAccountCode: 'CASH:MAIN',
      }),
    );

    // Reject LOAN account on payment or landed cost
    expectDomainError(() =>
      validatePurchaseCreateInput({
        supplierPartyId: ULID_A,
        lines: [{ productId: ULID_B, qty: 1000, unitPriceMinor: 1000 }],
        payments: [{ accountCode: `LOAN:${ULID_C}`, amountMinor: 1000 }],
      }),
    );

    // Reject MANUAL landed cost whose allocations don't sum to amountMinor
    expectDomainError(() =>
      validatePurchaseCreateInput({
        supplierPartyId: ULID_A,
        lines: [{ productId: ULID_B, qty: 1000, unitPriceMinor: 1000 }],
        landedCosts: [
          {
            category: 'TRANSPORT',
            method: 'MANUAL',
            amountMinor: 1000,
            allocations: [{ lineIndex: 0, amountMinor: 900 }],
          },
        ],
      }),
    );

    // Reject qty exceeding MAX_QTY_MILLI
    expectDomainError(() =>
      validatePurchaseCreateInput({
        supplierPartyId: ULID_A,
        lines: [{ productId: ULID_B, qty: MAX_QTY_MILLI + 1, unitPriceMinor: 1000 }],
      }),
    );
  });

  it('validates added-later landed cost, purchase void, and purchase return payloads', () => {
    const lc = validateAddLandedCostInput({
      category: 'CUSTOMS',
      method: 'MANUAL',
      amountMinor: 3000,
      paidAccountCode: 'CASH:MAIN',
      allocations: [{ purchaseLineId: ULID_A, amountMinor: 3000 }],
    });
    assert.equal(lc.category, 'CUSTOMS');
    expectDomainError(() =>
      validateAddLandedCostInput({
        category: 'CUSTOMS',
        method: 'BY_QTY',
        amountMinor: 3000,
        allocations: [{ purchaseLineId: ULID_A, amountMinor: 3000 }],
      }),
    );

    assert.deepEqual(validatePurchaseVoidInput({ expectedVersion: 1, reason: 'Duplicate entry' }), {
      expectedVersion: 1,
      reason: 'Duplicate entry',
    });
    expectDomainError(() => validatePurchaseVoidInput({ expectedVersion: 1, reason: '   ' }));

    assert.deepEqual(validatePurchaseReturnListQuery({ limit: '10', cursor: ULID_A }), {
      limit: 10,
      cursor: ULID_A,
    });
    expectDomainError(() => validatePurchaseReturnListQuery({ limit: '0' }));

    const pr = validatePurchaseReturnCreateInput({
      purchaseId: ULID_A,
      reason: 'DAMAGED',
      note: 'Broken seal',
      receivedMinor: 5000,
      receiptAccountCode: 'CASH:MAIN',
      lines: [{ purchaseLineId: ULID_B, qty: 1000 }],
    });
    assert.equal(pr.receivedMinor, 5000);

    // Reject duplicate purchaseLineId or receiptAccountCode when receivedMinor = 0
    expectDomainError(() =>
      validatePurchaseReturnCreateInput({
        purchaseId: ULID_A,
        reason: 'DAMAGED',
        receivedMinor: 0,
        receiptAccountCode: 'CASH:MAIN',
        lines: [{ purchaseLineId: ULID_B, qty: 1000 }],
      }),
    );
    expectDomainError(() =>
      validatePurchaseReturnCreateInput({
        purchaseId: ULID_A,
        reason: 'DAMAGED',
        lines: [
          { purchaseLineId: ULID_B, qty: 1000 },
          { purchaseLineId: ULID_B, qty: 500 },
        ],
      }),
    );
  });

  it('verifies all 6 strict frontend decoders accept canonical Phase 5B shapes (including cost-redacted views)', () => {
    const createdAt = '2026-11-28T10:00:00.000Z';
    const deletedAt = '2026-11-28T11:00:00.000Z';
    const recoverableUntilEpochMs = Date.parse(deletedAt) + 30 * 86_400_000;

    const decodedDraft = decodePurchaseDraft({
      data: {
        id: ULID_A,
        label: 'Draft 1',
        supplierName: 'Supplier A',
        itemCount: 1,
        grandTotalMinor: 10_000,
        cart: { lines: [] },
        businessDate: '2026-11-28',
        savedAt: createdAt,
        createdAt,
        version: 2,
        deletedAt,
        recoverableUntilEpochMs,
      },
    });
    assert.equal(decodedDraft.data.id, ULID_A);
    assert.equal(decodePurchaseDraftList({ data: [decodedDraft.data] }).data.length, 1);

    // Cost-redacted purchase list & detail (no inventory.cost.view)
    const redactedList = decodePurchaseList({
      data: [
        {
          id: ULID_A,
          number: 'PUR-000001',
          supplierPartyId: ULID_B,
          supplierName: 'Supplier A',
          supplierBillRef: 'REF-1',
          businessDate: '2026-11-28',
          dueDate: '2026-12-05',
          status: 'POSTED',
          lineCount: 1,
          overdue: false,
        },
      ],
      page: { nextCursor: null },
      summary: { purchaseCount: 1 },
    });
    assert.equal(redactedList.data[0].grandTotalMinor, undefined);

    const redactedDetail = decodePurchase({
      data: {
        id: ULID_A,
        number: 'PUR-000001',
        version: 1,
        supplierPartyId: ULID_B,
        supplierName: 'Supplier A',
        supplierBillRef: 'REF-1',
        businessDate: '2026-11-28',
        dueDate: null,
        status: 'POSTED',
        notes: null,
        lines: [
          {
            id: ULID_C,
            productId: ULID_D,
            productName: 'Rice',
            unitName: 'Piece',
            qty: 2000,
            expiryDate: null,
            lotId: ULID_B,
          },
        ],
        warnings: [],
        createdAt,
      },
    });
    assert.equal(redactedDetail.data.grandTotalMinor, undefined);

    const retPurchase = decodeReturnablePurchase({
      data: {
        purchaseId: ULID_A,
        number: 'PUR-000001',
        businessDate: '2026-11-28',
        supplierName: 'Supplier A',
        supplierPartyId: ULID_B,
        grandTotalMinor: 100_000,
        outstandingMinor: 40_000,
        lines: [
          {
            purchaseLineId: ULID_C,
            productId: ULID_D,
            productName: 'Rice',
            unitName: 'Piece',
            lotId: ULID_B,
            qtyReceived: 2000,
            qtyReturned: 0,
            valueReturnedMinor: 0,
            costReturnedMinor: 0,
            qtyReturnable: 2000,
            qtyRemainingInLot: 1500,
            billedNetMinor: 100_000,
            actualUnitCost: 5_000_000,
          },
        ],
      },
    });
    assert.equal(retPurchase.data.lines[0].qtyRemainingInLot, 1500);

    const hist = decodePurchaseReturnHistory({
      returns: [
        {
          id: ULID_D,
          number: 'PR-000001',
          purchaseId: ULID_A,
          purchaseNumber: 'PUR-000001',
          supplierPartyId: ULID_B,
          supplierName: 'Supplier A',
          businessDate: '2026-11-28',
          reason: 'DAMAGED',
          note: null,
          returnValueMinor: 50_000,
          receivedMinor: 20_000,
          creditMinor: 30_000,
          receiptAccountCode: `CASH:${ULID_C}`,
          receiptAccountName: 'Main Cash',
          lines: [
            {
              id: ULID_C,
              purchaseLineId: ULID_B,
              productId: ULID_A,
              productName: 'Rice',
              unitName: 'Piece',
              qty: 1000,
              valueMinor: 50_000,
            },
          ],
          createdAt,
        },
      ],
      nextCursor: null,
      totalValueMinor: 50_000,
      totalReceivedMinor: 20_000,
    });
    assert.equal(hist.returns.length, 1);
  });
});
