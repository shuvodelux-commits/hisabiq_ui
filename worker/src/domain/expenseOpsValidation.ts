import { DomainError } from '../http/envelope.ts';
import { isValidCalendarDate } from './catalogValidation.ts';
import { MAX_MONEY_MINOR, parseMoneyAccountCode, type ParsedAccountCode } from './moneyValidation.ts';
import { isUlid } from './ulid.ts';

export type ExpenseCategoryStatus = 'ACTIVE' | 'ARCHIVED';
export type ExpenseStatus = 'POSTED' | 'VOIDED';
export type ExpenseSettlementStatus = 'PAID' | 'PARTIAL' | 'UNPAID';
export type ExpenseSettlementFilter = 'ALL' | 'UNPAID' | 'PARTIAL' | 'PAID';
export type ExpenseStatusFilter = 'ALL' | 'POSTED' | 'VOIDED';

const MAX_VERSION = 2_147_483_646;
const CATEGORY_STATUSES = new Set<string>(['ACTIVE', 'ARCHIVED']);
const EXPENSE_SETTLEMENT_FILTERS = new Set<string>(['ALL', 'UNPAID', 'PARTIAL', 'PAID']);
const EXPENSE_STATUS_FILTERS = new Set<string>(['ALL', 'POSTED', 'VOIDED']);

function assertRecord(raw: unknown, message = 'Request body must be a JSON object'): Record<string, unknown> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainError('VALIDATION_ERROR', message, 400);
  }
  return raw as Record<string, unknown>;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new DomainError('VALIDATION_ERROR', `Unknown field: ${key}`, 400, { field: key });
    }
  }
}

function assertSafeInt(value: unknown, field: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a safe integer between ${min} and ${max}`, 400, {
      field,
    });
  }
  return value;
}

function assertRequiredTrimmedString(value: unknown, field: string, maxLen: number): string {
  if (typeof value !== 'string') {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a string`, 400, { field });
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be 1..${maxLen} characters`, 400, { field });
  }
  return trimmed;
}

function assertOptionalNullableString(value: unknown, field: string, maxLen: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a string or null`, 400, { field });
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLen) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be at most ${maxLen} characters`, 400, { field });
  }
  return trimmed.length === 0 ? null : trimmed;
}

function assertUlidField(value: unknown, field: string): string {
  if (typeof value !== 'string' || !isUlid(value)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a valid ULID`, 400, { field });
  }
  return value;
}

function assertCalendarDateField(value: unknown, field: string): string {
  if (typeof value !== 'string' || !isValidCalendarDate(value)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a valid YYYY-MM-DD calendar date`, 400, { field });
  }
  return value;
}

function assertOptionalDateField(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  return assertCalendarDateField(value, field);
}

function assertNonLoanAccountCode(value: unknown, field: string): { code: string; parsed: ParsedAccountCode } {
  const parsed = parseMoneyAccountCode(value, field);
  if (parsed.prefix === 'LOAN') {
    throw new DomainError('VALIDATION_ERROR', 'Loan accounts cannot be used for expense payments', 400, {
      field,
    });
  }
  return { code: `${parsed.prefix}:${parsed.target}`, parsed };
}

function parseQueryLimit(raw: string | undefined, defaultLimit: number, maxLimit: number): number {
  if (raw === undefined || raw === '') return defaultLimit;
  if (!/^\d+$/.test(raw)) {
    throw new DomainError('VALIDATION_ERROR', `limit must be an integer between 1 and ${maxLimit}`, 400, {
      field: 'limit',
    });
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maxLimit) {
    throw new DomainError('VALIDATION_ERROR', `limit must be between 1 and ${maxLimit}`, 400, { field: 'limit' });
  }
  return parsed;
}

// ============================================================================
// 1. Expense Categories (MOD-012)
// ============================================================================

export interface ValidatedExpenseCategoryCreateInput {
  name: string;
  nameBn: string | null;
}

export function validateExpenseCategoryCreateInput(raw: unknown): ValidatedExpenseCategoryCreateInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, ['name', 'nameBn']);
  const name = assertRequiredTrimmedString(obj.name, 'name', 80);
  const nameBn = assertOptionalNullableString(obj.nameBn, 'nameBn', 80);
  return { name, nameBn };
}

export interface ValidatedExpenseCategoryUpdateInput {
  expectedVersion: number;
  name?: string;
  nameBn?: string | null;
  status?: ExpenseCategoryStatus;
}

export function validateExpenseCategoryUpdateInput(raw: unknown): ValidatedExpenseCategoryUpdateInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, ['expectedVersion', 'name', 'nameBn', 'status']);
  const expectedVersion = assertSafeInt(obj.expectedVersion, 'expectedVersion', 1, MAX_VERSION);
  const out: ValidatedExpenseCategoryUpdateInput = { expectedVersion };
  let hasChange = false;

  if (obj.name !== undefined) {
    out.name = assertRequiredTrimmedString(obj.name, 'name', 80);
    hasChange = true;
  }
  if (obj.nameBn !== undefined) {
    out.nameBn = assertOptionalNullableString(obj.nameBn, 'nameBn', 80);
    hasChange = true;
  }
  if (obj.status !== undefined) {
    if (typeof obj.status !== 'string' || !CATEGORY_STATUSES.has(obj.status)) {
      throw new DomainError('VALIDATION_ERROR', 'status must be ACTIVE or ARCHIVED', 400, { field: 'status' });
    }
    out.status = obj.status as ExpenseCategoryStatus;
    hasChange = true;
  }

  if (!hasChange) {
    throw new DomainError('VALIDATION_ERROR', 'Provide at least one field to update (name, nameBn, or status)', 400);
  }
  return out;
}

// ============================================================================
// 2. Expenses Create, List, Settle Payment & Void (MOD-012 / D07)
// ============================================================================

export interface ValidatedExpensePaymentLeg {
  accountCode: string;
  accountParsed: ParsedAccountCode;
  amountMinor: number;
}

export interface ValidatedExpenseCreateInput {
  categoryId: string;
  title: string;
  payeeName: string | null;
  payeePartyId: string | null;
  referenceNo: string | null;
  businessDate: string | null;
  dueDate: string | null;
  totalMinor: number;
  notes: string | null;
  payments: ValidatedExpensePaymentLeg[];
}

export function validateExpenseCreateInput(raw: unknown): ValidatedExpenseCreateInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, [
    'categoryId',
    'title',
    'payeeName',
    'payeePartyId',
    'referenceNo',
    'businessDate',
    'dueDate',
    'totalMinor',
    'notes',
    'payments',
  ]);

  const categoryId = assertUlidField(obj.categoryId, 'categoryId');
  const title = assertRequiredTrimmedString(obj.title, 'title', 160);
  const payeeName = assertOptionalNullableString(obj.payeeName, 'payeeName', 120);
  const payeePartyId =
    obj.payeePartyId === undefined || obj.payeePartyId === null
      ? null
      : assertUlidField(obj.payeePartyId, 'payeePartyId');
  const referenceNo = assertOptionalNullableString(obj.referenceNo, 'referenceNo', 80);
  const businessDate = assertOptionalDateField(obj.businessDate, 'businessDate');
  const dueDate = assertOptionalDateField(obj.dueDate, 'dueDate');
  if (businessDate && dueDate && dueDate < businessDate) {
    throw new DomainError('VALIDATION_ERROR', 'dueDate cannot be earlier than businessDate', 400, {
      field: 'dueDate',
    });
  }
  const totalMinor = assertSafeInt(obj.totalMinor, 'totalMinor', 1, MAX_MONEY_MINOR);
  const notes = assertOptionalNullableString(obj.notes, 'notes', 1000);

  const payments: ValidatedExpensePaymentLeg[] = [];
  if (obj.payments !== undefined) {
    if (!Array.isArray(obj.payments) || obj.payments.length > 10) {
      throw new DomainError('VALIDATION_ERROR', 'payments must be an array of at most 10 entries', 400, {
        field: 'payments',
      });
    }
    let paidSum = 0;
    for (let i = 0; i < obj.payments.length; i += 1) {
      const p = assertRecord(obj.payments[i], `payments[${i}] must be an object`);
      assertAllowedKeys(p, ['accountCode', 'amountMinor']);
      const acct = assertNonLoanAccountCode(p.accountCode, `payments[${i}].accountCode`);
      const amountMinor = assertSafeInt(p.amountMinor, `payments[${i}].amountMinor`, 1, MAX_MONEY_MINOR);
      paidSum += amountMinor;
      if (paidSum > totalMinor) {
        throw new DomainError(
          'VALIDATION_ERROR',
          `Total payments (${paidSum}) cannot exceed expense totalMinor (${totalMinor})`,
          400,
          { field: 'payments' },
        );
      }
      payments.push({ accountCode: acct.code, accountParsed: acct.parsed, amountMinor });
    }
  }

  return {
    categoryId,
    title,
    payeeName,
    payeePartyId,
    referenceNo,
    businessDate,
    dueDate,
    totalMinor,
    notes,
    payments,
  };
}

export interface ValidatedExpenseListQuery {
  search: string | null;
  categoryId: string | null;
  settlement: ExpenseSettlementFilter;
  status: ExpenseStatusFilter;
  fromDate: string | null;
  toDate: string | null;
  cursor: string | null;
  limit: number;
}

export function validateExpenseListQuery(raw: Record<string, string | undefined>): ValidatedExpenseListQuery {
  let search: string | null = null;
  if (raw.search !== undefined) {
    const trimmed = raw.search.trim();
    if (trimmed.length > 80) {
      throw new DomainError('VALIDATION_ERROR', 'search must be at most 80 characters', 400, { field: 'search' });
    }
    search = trimmed.length > 0 ? trimmed : null;
  }

  const categoryId =
    raw.categoryId !== undefined && raw.categoryId !== '' ? assertUlidField(raw.categoryId, 'categoryId') : null;

  let settlement: ExpenseSettlementFilter = 'ALL';
  if (raw.settlement !== undefined && raw.settlement !== '') {
    if (!EXPENSE_SETTLEMENT_FILTERS.has(raw.settlement)) {
      throw new DomainError('VALIDATION_ERROR', 'settlement must be ALL, UNPAID, PARTIAL, or PAID', 400, {
        field: 'settlement',
      });
    }
    settlement = raw.settlement as ExpenseSettlementFilter;
  }

  let status: ExpenseStatusFilter = 'ALL';
  if (raw.status !== undefined && raw.status !== '') {
    if (!EXPENSE_STATUS_FILTERS.has(raw.status)) {
      throw new DomainError('VALIDATION_ERROR', 'status must be ALL, POSTED, or VOIDED', 400, { field: 'status' });
    }
    status = raw.status as ExpenseStatusFilter;
  }

  const fromDate = assertOptionalDateField(raw.fromDate, 'fromDate');
  const toDate = assertOptionalDateField(raw.toDate, 'toDate');
  if (fromDate && toDate && fromDate > toDate) {
    throw new DomainError('VALIDATION_ERROR', 'fromDate cannot be after toDate', 400, { field: 'fromDate' });
  }

  const cursor = raw.cursor !== undefined && raw.cursor !== '' ? assertUlidField(raw.cursor, 'cursor') : null;
  const limit = parseQueryLimit(raw.limit, 25, 100);

  return { search, categoryId, settlement, status, fromDate, toDate, cursor, limit };
}

export interface ValidatedExpenseSettleInput {
  businessDate: string | null;
  note: string | null;
  payments: ValidatedExpensePaymentLeg[];
}

export function validateExpenseSettleInput(raw: unknown): ValidatedExpenseSettleInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, ['businessDate', 'note', 'payments']);
  const businessDate = assertOptionalDateField(obj.businessDate, 'businessDate');
  const note = assertOptionalNullableString(obj.note, 'note', 300);

  if (!Array.isArray(obj.payments) || obj.payments.length < 1 || obj.payments.length > 10) {
    throw new DomainError('VALIDATION_ERROR', 'payments must be an array of 1..10 entries', 400, {
      field: 'payments',
    });
  }

  let total = 0;
  const payments = obj.payments.map((rawPay, i) => {
    const p = assertRecord(rawPay, `payments[${i}] must be an object`);
    assertAllowedKeys(p, ['accountCode', 'amountMinor']);
    const acct = assertNonLoanAccountCode(p.accountCode, `payments[${i}].accountCode`);
    const amountMinor = assertSafeInt(p.amountMinor, `payments[${i}].amountMinor`, 1, MAX_MONEY_MINOR);
    total += amountMinor;
    if (total > MAX_MONEY_MINOR) {
      throw new DomainError('VALIDATION_ERROR', 'Total payment amount exceeds safe ceiling', 400, {
        field: 'payments',
      });
    }
    return { accountCode: acct.code, accountParsed: acct.parsed, amountMinor };
  });

  return { businessDate, note, payments };
}

export interface ValidatedExpenseVoidInput {
  expectedVersion: number;
  reason: string;
}

export function validateExpenseVoidInput(raw: unknown): ValidatedExpenseVoidInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, ['expectedVersion', 'reason']);
  const expectedVersion = assertSafeInt(obj.expectedVersion, 'expectedVersion', 1, MAX_VERSION);
  const reason = assertRequiredTrimmedString(obj.reason, 'reason', 500);
  return { expectedVersion, reason };
}

// ============================================================================
// 3. Daybook, Audit Ledger & Global Search Queries (MOD-015 & MOD-016)
// ============================================================================

export interface ValidatedDaybookQuery {
  fromDate: string | null;
  toDate: string | null;
  sourceType: string | null;
  search: string | null;
  cursor: string | null;
  limit: number;
}

export function validateDaybookQuery(raw: Record<string, string | undefined>): ValidatedDaybookQuery {
  const fromDate = assertOptionalDateField(raw.fromDate, 'fromDate');
  const toDate = assertOptionalDateField(raw.toDate, 'toDate');
  if (fromDate && toDate && fromDate > toDate) {
    throw new DomainError('VALIDATION_ERROR', 'fromDate cannot be after toDate', 400, { field: 'fromDate' });
  }

  let sourceType: string | null = null;
  if (raw.sourceType !== undefined && raw.sourceType !== '') {
    const trimmed = raw.sourceType.trim().toUpperCase();
    if (!/^[A-Z0-9_]{1,40}$/.test(trimmed)) {
      throw new DomainError('VALIDATION_ERROR', 'sourceType must be 1..40 uppercase letters, digits, or underscores', 400, {
        field: 'sourceType',
      });
    }
    sourceType = trimmed;
  }

  let search: string | null = null;
  if (raw.search !== undefined) {
    const trimmed = raw.search.trim();
    if (trimmed.length > 80) {
      throw new DomainError('VALIDATION_ERROR', 'search must be at most 80 characters', 400, { field: 'search' });
    }
    search = trimmed.length > 0 ? trimmed : null;
  }

  const cursor = raw.cursor !== undefined && raw.cursor !== '' ? assertUlidField(raw.cursor, 'cursor') : null;
  const limit = parseQueryLimit(raw.limit, 30, 100);
  return { fromDate, toDate, sourceType, search, cursor, limit };
}

export interface ValidatedAuditLedgerQuery {
  eventType: string | null;
  actorId: string | null;
  fromDate: string | null;
  toDate: string | null;
  search: string | null;
  cursor: string | null;
  limit: number;
}

export function validateAuditLedgerQuery(raw: Record<string, string | undefined>): ValidatedAuditLedgerQuery {
  let eventType: string | null = null;
  if (raw.eventType !== undefined && raw.eventType !== '') {
    const trimmed = raw.eventType.trim();
    if (trimmed.length > 80) {
      throw new DomainError('VALIDATION_ERROR', 'eventType must be at most 80 characters', 400, {
        field: 'eventType',
      });
    }
    eventType = trimmed;
  }

  const actorId = raw.actorId !== undefined && raw.actorId !== '' ? assertUlidField(raw.actorId, 'actorId') : null;
  const fromDate = assertOptionalDateField(raw.fromDate, 'fromDate');
  const toDate = assertOptionalDateField(raw.toDate, 'toDate');
  if (fromDate && toDate && fromDate > toDate) {
    throw new DomainError('VALIDATION_ERROR', 'fromDate cannot be after toDate', 400, { field: 'fromDate' });
  }

  let search: string | null = null;
  if (raw.search !== undefined) {
    const trimmed = raw.search.trim();
    if (trimmed.length > 80) {
      throw new DomainError('VALIDATION_ERROR', 'search must be at most 80 characters', 400, { field: 'search' });
    }
    search = trimmed.length > 0 ? trimmed : null;
  }

  const cursor = raw.cursor !== undefined && raw.cursor !== '' ? assertUlidField(raw.cursor, 'cursor') : null;
  const limit = parseQueryLimit(raw.limit, 30, 100);
  return { eventType, actorId, fromDate, toDate, search, cursor, limit };
}

export interface ValidatedGlobalSearchQuery {
  q: string;
  limit: number;
}

export function validateGlobalSearchQuery(raw: Record<string, string | undefined>): ValidatedGlobalSearchQuery {
  const q = assertRequiredTrimmedString(raw.q, 'q', 80);
  const limit = parseQueryLimit(raw.limit, 8, 20);
  return { q, limit };
}
