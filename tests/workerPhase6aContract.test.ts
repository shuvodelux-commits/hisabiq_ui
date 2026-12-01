import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateAuditLedgerQuery,
  validateDaybookQuery,
  validateExpenseCategoryCreateInput,
  validateExpenseCategoryUpdateInput,
  validateExpenseCreateInput,
  validateExpenseListQuery,
  validateExpenseSettleInput,
  validateExpenseVoidInput,
  validateGlobalSearchQuery,
} from '../worker/src/domain/expenseOpsValidation.ts';
import { generateUlid } from '../worker/src/domain/ulid.ts';

describe('Phase 6A Worker Expenses & Ops Contract Validators', () => {
  it('validates expense category create and update contracts', () => {
    const created = validateExpenseCategoryCreateInput({ name: 'Utilities', nameBn: 'ইউটিলিটি' });
    assert.equal(created.name, 'Utilities');
    assert.equal(created.nameBn, 'ইউটিলিটি');

    const updated = validateExpenseCategoryUpdateInput({ expectedVersion: 1, status: 'ARCHIVED' });
    assert.equal(updated.expectedVersion, 1);
    assert.equal(updated.status, 'ARCHIVED');

    assert.throws(() => validateExpenseCategoryCreateInput({ name: '' }), /1\.\.80/i);
    assert.throws(() => validateExpenseCategoryUpdateInput({ expectedVersion: 1 }), /At least one/i);
  });

  it('validates expense create, settle, void and list contracts', () => {
    const catId = generateUlid();
    const bankId = generateUlid();
    const created = validateExpenseCreateInput({
      categoryId: catId,
      title: 'Shop Rent',
      totalMinor: 50_000,
      payments: [{ accountCode: `BANK:${bankId}`, amountMinor: 25_000 }],
    });
    assert.equal(created.totalMinor, 50_000);
    assert.equal(created.payments.length, 1);

    const settled = validateExpenseSettleInput({
      payments: [{ accountCode: `BANK:${bankId}`, amountMinor: 25_000 }],
    });
    assert.equal(settled.payments[0].amountMinor, 25_000);

    const voided = validateExpenseVoidInput({ expectedVersion: 2, reason: 'Entered twice' });
    assert.equal(voided.expectedVersion, 2);

    const listQ = validateExpenseListQuery({ settlement: 'PARTIAL', limit: '30' });
    assert.equal(listQ.settlement, 'PARTIAL');
    assert.equal(listQ.limit, 30);
  });

  it('validates daybook, audit ledger and global search query contracts', () => {
    const daybook = validateDaybookQuery({ fromDate: '2026-11-01', toDate: '2026-11-30', sourceType: 'expense' });
    assert.equal(daybook.sourceType, 'EXPENSE');

    const audit = validateAuditLedgerQuery({ eventType: 'EXPENSE_VOIDED', limit: '20' });
    assert.equal(audit.eventType, 'EXPENSE_VOIDED');

    const search = validateGlobalSearchQuery({ q: 'Miniket', limit: '5' });
    assert.equal(search.q, 'Miniket');
    assert.equal(search.limit, 5);
  });
});
