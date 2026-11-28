import { DomainError } from '../http/envelope.ts';
import { isValidCalendarDate } from './partyValidation.ts';
import { isUlid } from './ulid.ts';

export type MoneyAccountType = 'CASH' | 'BANK' | 'MFS' | 'LOAN';
export type MoneyAccountStatus = 'ACTIVE' | 'INACTIVE';
export type StatementKindFilter = 'ALL' | 'SALE' | 'PURCHASE' | 'EXPENSE' | 'MOVEMENT' | 'OTHER';
export type CashSessionStatus = 'OPEN' | 'CLOSED';
export type CashCloseStatus = 'ACTIVE' | 'SUPERSEDED';
export type CashDifferenceKind = 'MATCHED' | 'SHORT' | 'OVER';
export type MoneyMovementKind = 'TRANSFER';
export type PaymentStatus = 'POSTED' | 'VOIDED';

export const MONEY_ACCOUNT_TYPES: readonly MoneyAccountType[] = ['CASH', 'BANK', 'MFS', 'LOAN'];
export const STATEMENT_KINDS: readonly StatementKindFilter[] = [
  'ALL',
  'SALE',
  'PURCHASE',
  'EXPENSE',
  'MOVEMENT',
  'OTHER',
];
export const MAX_MONEY_MINOR = 900_000_000_000; // ৳9 billion in poisha

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x1F\x7F]/;
// eslint-disable-next-line no-control-regex
const MULTILINE_CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;

function assertRecord(raw: unknown, label = 'Request body'): Record<string, unknown> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainError('VALIDATION_ERROR', `${label} must be a JSON object`, 400);
  }
  return raw as Record<string, unknown>;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new DomainError('VALIDATION_ERROR', `Unexpected field: ${key}`, 400, { field: key });
    }
  }
}

function assertCleanSingleLine(raw: unknown, field: string, minLen: number, maxLen: number): string {
  if (typeof raw !== 'string') {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a string`, 400, { field });
  }
  const clean = raw.normalize('NFC').trim().replace(/\s+/g, ' ');
  if (clean.length < minLen || clean.length > maxLen || CONTROL_CHARS.test(clean)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be ${minLen}..${maxLen} printable characters`, 400, {
      field,
    });
  }
  return clean;
}

function assertOptionalNullableText(raw: unknown, field: string, maxLen: number, allowMultiline = false): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a string or null`, 400, { field });
  }
  const clean = raw.normalize('NFC').trim();
  if (!clean) return null;
  const pattern = allowMultiline ? MULTILINE_CONTROL_CHARS : CONTROL_CHARS;
  if (clean.length > maxLen || pattern.test(clean)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be at most ${maxLen} printable characters`, 400, {
      field,
    });
  }
  return clean;
}

function assertNonNegativeMoney(raw: unknown, field: string): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0 || raw > MAX_MONEY_MINOR) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be an integer between 0 and ${MAX_MONEY_MINOR}`, 400, {
      field,
    });
  }
  return raw;
}

function assertPositiveMoney(raw: unknown, field: string): number {
  const val = assertNonNegativeMoney(raw, field);
  if (val <= 0) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be greater than 0`, 400, { field });
  }
  return val;
}

function assertVersion(raw: unknown, field = 'expectedVersion'): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1 || raw >= Number.MAX_SAFE_INTEGER) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a positive safe integer`, 400, { field });
  }
  return raw;
}

function assertCalendarDate(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || !isValidCalendarDate(raw)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a valid YYYY-MM-DD date`, 400, { field });
  }
  return raw;
}

function assertUlidField(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || !isUlid(raw)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a valid ULID`, 400, { field });
  }
  return raw;
}

export function normalizeAccountNameKey(name: string): string {
  return name.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function canonicalWireAccountCode(accountId: string, type: MoneyAccountType): string {
  if (type === 'CASH') return `CASH:${accountId}`;
  if (type === 'LOAN') return `LOAN:${accountId}`;
  return `BANK:${accountId}`;
}

export interface ParsedAccountCode {
  readonly prefix: 'CASH' | 'BANK' | 'LOAN';
  readonly target: string; // ULID or 'MAIN'
}

export function parseMoneyAccountCode(raw: unknown, field = 'accountCode'): ParsedAccountCode {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a valid account code`, 400, { field });
  }
  const code = raw.trim();
  const match = /^(CASH|BANK|LOAN):(.+)$/.exec(code);
  if (!match) {
    throw new DomainError('VALIDATION_ERROR', `${field} must use CASH:<id> or BANK:<id> format`, 400, { field });
  }
  const prefix = match[1] as 'CASH' | 'BANK' | 'LOAN';
  const target = match[2];
  if (target !== 'MAIN' && !isUlid(target)) {
    throw new DomainError('VALIDATION_ERROR', `${field} contains an invalid account identifier`, 400, { field });
  }
  if (target === 'MAIN' && prefix !== 'CASH') {
    throw new DomainError('VALIDATION_ERROR', `${field} MAIN shorthand is only valid for CASH`, 400, { field });
  }
  return { prefix, target };
}

// --- Money Account Queries & Writes ---

export interface ValidatedMoneyAccountListQuery {
  includeInactive: boolean;
  asOf: string | null;
}

export function validateMoneyAccountListQuery(queryString: string): ValidatedMoneyAccountListQuery {
  const params = new URLSearchParams(queryString);
  const seen = new Set<string>();
  for (const key of params.keys()) {
    if (key !== 'includeInactive' && key !== 'asOf') {
      throw new DomainError('VALIDATION_ERROR', `Unsupported query parameter: ${key}`, 400, { field: key });
    }
    if (seen.has(key)) {
      throw new DomainError('VALIDATION_ERROR', `Duplicate query parameter: ${key}`, 400, { field: key });
    }
    seen.add(key);
  }

  let includeInactive = false;
  const rawInc = params.get('includeInactive');
  if (rawInc !== null) {
    if (rawInc !== 'true' && rawInc !== 'false') {
      throw new DomainError('VALIDATION_ERROR', 'includeInactive must be true or false', 400, {
        field: 'includeInactive',
      });
    }
    includeInactive = rawInc === 'true';
  }

  const rawAsOf = params.get('asOf');
  const asOf = rawAsOf !== null ? assertCalendarDate(rawAsOf, 'asOf') : null;
  return { includeInactive, asOf };
}

export interface ValidatedMoneyAccountCreate {
  name: string;
  type: MoneyAccountType;
  holderName: string | null;
  reference: string | null;
  isDrawer: boolean;
  openingAmountMinor: number | null;
  openingDate: string | null;
}

export function validateMoneyAccountCreateInput(raw: unknown): ValidatedMoneyAccountCreate {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, [
    'name',
    'type',
    'holderName',
    'reference',
    'isDrawer',
    'openingAmountMinor',
    'openingDate',
  ]);

  const name = assertCleanSingleLine(obj.name, 'name', 1, 120);
  if (typeof obj.type !== 'string' || !MONEY_ACCOUNT_TYPES.includes(obj.type as MoneyAccountType)) {
    throw new DomainError('VALIDATION_ERROR', 'type must be CASH, BANK, MFS, or LOAN', 400, { field: 'type' });
  }
  const type = obj.type as MoneyAccountType;
  const holderName = assertOptionalNullableText(obj.holderName, 'holderName', 120);
  const reference = assertOptionalNullableText(obj.reference, 'reference', 120);

  let isDrawer = false;
  if (obj.isDrawer !== undefined) {
    if (typeof obj.isDrawer !== 'boolean') {
      throw new DomainError('VALIDATION_ERROR', 'isDrawer must be a boolean', 400, { field: 'isDrawer' });
    }
    isDrawer = obj.isDrawer;
  }
  if (isDrawer && type !== 'CASH') {
    throw new DomainError('VALIDATION_ERROR', 'Only CASH accounts can be designated as the cash drawer', 400, {
      field: 'isDrawer',
    });
  }

  let openingAmountMinor: number | null = null;
  let openingDate: string | null = null;
  if (obj.openingAmountMinor !== undefined && obj.openingAmountMinor !== null) {
    openingAmountMinor = assertNonNegativeMoney(obj.openingAmountMinor, 'openingAmountMinor');
    if (openingAmountMinor === 0) {
      openingAmountMinor = null;
    }
  }
  if (obj.openingDate !== undefined && obj.openingDate !== null) {
    openingDate = assertCalendarDate(obj.openingDate, 'openingDate');
  }
  if (openingAmountMinor !== null && openingDate === null) {
    throw new DomainError('VALIDATION_ERROR', 'openingDate is required when openingAmountMinor > 0', 400, {
      field: 'openingDate',
    });
  }
  if (openingAmountMinor === null) {
    openingDate = null;
  }

  return { name, type, holderName, reference, isDrawer, openingAmountMinor, openingDate };
}

export interface ValidatedMoneyAccountPatch {
  expectedVersion: number;
  name?: string;
  holderName?: string | null;
  reference?: string | null;
  status?: MoneyAccountStatus;
  isDrawer?: boolean;
}

export function validateMoneyAccountPatchInput(raw: unknown): ValidatedMoneyAccountPatch {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, ['expectedVersion', 'name', 'holderName', 'reference', 'status', 'isDrawer']);
  const expectedVersion = assertVersion(obj.expectedVersion, 'expectedVersion');
  const out: ValidatedMoneyAccountPatch = { expectedVersion };
  let mutated = false;

  if (obj.name !== undefined) {
    out.name = assertCleanSingleLine(obj.name, 'name', 1, 120);
    mutated = true;
  }
  if (obj.holderName !== undefined) {
    out.holderName = assertOptionalNullableText(obj.holderName, 'holderName', 120);
    mutated = true;
  }
  if (obj.reference !== undefined) {
    out.reference = assertOptionalNullableText(obj.reference, 'reference', 120);
    mutated = true;
  }
  if (obj.status !== undefined) {
    if (obj.status !== 'ACTIVE' && obj.status !== 'INACTIVE') {
      throw new DomainError('VALIDATION_ERROR', 'status must be ACTIVE or INACTIVE', 400, { field: 'status' });
    }
    out.status = obj.status;
    mutated = true;
  }
  if (obj.isDrawer !== undefined) {
    if (typeof obj.isDrawer !== 'boolean') {
      throw new DomainError('VALIDATION_ERROR', 'isDrawer must be a boolean', 400, { field: 'isDrawer' });
    }
    out.isDrawer = obj.isDrawer;
    mutated = true;
  }
  if (!mutated) {
    throw new DomainError('VALIDATION_ERROR', 'At least one field must be provided to update the account', 400);
  }
  return out;
}

export interface ValidatedStatementQuery {
  fromDate: string | null;
  toDate: string | null;
  search: string | null;
  kind: StatementKindFilter;
  cursor: string | null;
  limit: number;
}

export function validateMoneyAccountStatementQuery(queryString: string): ValidatedStatementQuery {
  const params = new URLSearchParams(queryString);
  const allowed = ['fromDate', 'toDate', 'search', 'kind', 'cursor', 'limit'];
  const seen = new Set<string>();
  for (const key of params.keys()) {
    if (!allowed.includes(key)) {
      throw new DomainError('VALIDATION_ERROR', `Unsupported query parameter: ${key}`, 400, { field: key });
    }
    if (seen.has(key)) {
      throw new DomainError('VALIDATION_ERROR', `Duplicate query parameter: ${key}`, 400, { field: key });
    }
    seen.add(key);
  }

  const fromDate = params.get('fromDate') !== null ? assertCalendarDate(params.get('fromDate'), 'fromDate') : null;
  const toDate = params.get('toDate') !== null ? assertCalendarDate(params.get('toDate'), 'toDate') : null;
  if (fromDate && toDate && fromDate > toDate) {
    throw new DomainError('VALIDATION_ERROR', 'fromDate cannot be after toDate', 400, { field: 'fromDate' });
  }

  let search: string | null = null;
  const rawSearch = params.get('search');
  if (rawSearch !== null) {
    const clean = rawSearch.trim();
    if (clean.length > 80 || CONTROL_CHARS.test(clean)) {
      throw new DomainError('VALIDATION_ERROR', 'search must be at most 80 printable characters', 400, {
        field: 'search',
      });
    }
    search = clean || null;
  }

  let kind: StatementKindFilter = 'ALL';
  const rawKind = params.get('kind');
  if (rawKind !== null) {
    if (!STATEMENT_KINDS.includes(rawKind as StatementKindFilter)) {
      throw new DomainError('VALIDATION_ERROR', 'Invalid statement kind filter', 400, { field: 'kind' });
    }
    kind = rawKind as StatementKindFilter;
  }

  const rawCursor = params.get('cursor');
  const cursor = rawCursor !== null ? assertUlidField(rawCursor, 'cursor') : null;

  let limit = 50;
  const rawLimit = params.get('limit');
  if (rawLimit !== null) {
    if (!/^\d+$/.test(rawLimit)) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be an integer between 1 and 200', 400, {
        field: 'limit',
      });
    }
    limit = Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be an integer between 1 and 200', 400, {
        field: 'limit',
      });
    }
  }

  return { fromDate, toDate, search, kind, cursor, limit };
}

// --- Cash Session Inputs ---

export interface ValidatedDailyCashQuery {
  cursor: string | null;
  limit: number;
}

export function validateDailyCashQuery(queryString: string): ValidatedDailyCashQuery {
  const params = new URLSearchParams(queryString);
  const seen = new Set<string>();
  for (const key of params.keys()) {
    if (key !== 'cursor' && key !== 'limit') {
      throw new DomainError('VALIDATION_ERROR', `Unsupported query parameter: ${key}`, 400, { field: key });
    }
    if (seen.has(key)) {
      throw new DomainError('VALIDATION_ERROR', `Duplicate query parameter: ${key}`, 400, { field: key });
    }
    seen.add(key);
  }
  const rawCursor = params.get('cursor');
  const cursor = rawCursor !== null ? assertUlidField(rawCursor, 'cursor') : null;
  let limit = 50;
  const rawLimit = params.get('limit');
  if (rawLimit !== null) {
    if (!/^\d+$/.test(rawLimit)) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be an integer between 1 and 200', 400, {
        field: 'limit',
      });
    }
    limit = Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be an integer between 1 and 200', 400, {
        field: 'limit',
      });
    }
  }
  return { cursor, limit };
}

export interface ValidatedCashStartInput {
  businessDate: string;
  openingAmountMinor: number;
  counterpartAccountCode: string | null;
  note: string | null;
  operationId: string | null;
}

export function validateCashStartInput(raw: unknown): ValidatedCashStartInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, ['businessDate', 'openingAmountMinor', 'counterpartAccountCode', 'note', 'operationId']);
  const businessDate = assertCalendarDate(obj.businessDate, 'businessDate');
  const openingAmountMinor = assertNonNegativeMoney(obj.openingAmountMinor, 'openingAmountMinor');
  const counterpartAccountCode = assertOptionalNullableText(obj.counterpartAccountCode, 'counterpartAccountCode', 64);
  const note = assertOptionalNullableText(obj.note, 'note', 500, true);
  const operationId = obj.operationId === undefined ? null : assertUlidField(obj.operationId, 'operationId');
  return { businessDate, openingAmountMinor, counterpartAccountCode, note, operationId };
}

export interface ValidatedCashCloseInput {
  countedClosingMinor: number;
  reason: string | null;
  operationId: string | null;
}

export function validateCashCloseInput(raw: unknown): ValidatedCashCloseInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, ['countedClosingMinor', 'reason', 'operationId']);
  const countedClosingMinor = assertNonNegativeMoney(obj.countedClosingMinor, 'countedClosingMinor');
  const reason = assertOptionalNullableText(obj.reason, 'reason', 500, true);
  const operationId = obj.operationId === undefined ? null : assertUlidField(obj.operationId, 'operationId');
  return { countedClosingMinor, reason, operationId };
}

export interface ValidatedCashReopenInput {
  reason: string;
  operationId: string | null;
}

export function validateCashReopenInput(raw: unknown): ValidatedCashReopenInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, ['reason', 'operationId']);
  const reason = assertCleanSingleLine(obj.reason, 'reason', 1, 500);
  const operationId = obj.operationId === undefined ? null : assertUlidField(obj.operationId, 'operationId');
  return { reason, operationId };
}

// --- Contra Money Transfer Input ---

export interface ValidatedMoneyTransferInput {
  kind: 'TRANSFER';
  fromAccountCode: string;
  toAccountCode: string;
  fromParsed: ParsedAccountCode;
  toParsed: ParsedAccountCode;
  amountMinor: number;
  businessDate: string;
  reference: string | null;
  note: string | null;
  operationId: string | null;
}

export function validateMoneyMovementCreateInput(raw: unknown): ValidatedMoneyTransferInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, [
    'kind',
    'fromAccountCode',
    'toAccountCode',
    'amountMinor',
    'businessDate',
    'reference',
    'note',
    'operationId',
  ]);
  if (obj.kind !== 'TRANSFER') {
    throw new DomainError('VALIDATION_ERROR', 'kind must be TRANSFER', 400, { field: 'kind' });
  }
  const fromParsed = parseMoneyAccountCode(obj.fromAccountCode, 'fromAccountCode');
  const toParsed = parseMoneyAccountCode(obj.toAccountCode, 'toAccountCode');
  if (fromParsed.prefix === 'LOAN' || toParsed.prefix === 'LOAN') {
    throw new DomainError('VALIDATION_ERROR', 'Loan accounts cannot be used in contra account transfers', 400);
  }
  const fromAccountCode = `${fromParsed.prefix}:${fromParsed.target}`;
  const toAccountCode = `${toParsed.prefix}:${toParsed.target}`;
  if (fromAccountCode === toAccountCode) {
    throw new DomainError('VALIDATION_ERROR', 'fromAccountCode and toAccountCode must be different accounts', 400);
  }
  const amountMinor = assertPositiveMoney(obj.amountMinor, 'amountMinor');
  const businessDate = assertCalendarDate(obj.businessDate, 'businessDate');
  const reference = assertOptionalNullableText(obj.reference, 'reference', 64);
  const note = assertOptionalNullableText(obj.note, 'note', 500, true);
  const operationId = obj.operationId === undefined ? null : assertUlidField(obj.operationId, 'operationId');
  return {
    kind: 'TRANSFER',
    fromAccountCode,
    toAccountCode,
    fromParsed,
    toParsed,
    amountMinor,
    businessDate,
    reference,
    note,
    operationId,
  };
}

// --- Counter Customer Receipt & Supplier Payment Inputs ---

export interface ValidatedCustomerPaymentInput {
  customerPartyId: string;
  accountCode: string;
  accountParsed: ParsedAccountCode;
  amountMinor: number;
  saleIds: string[];
  note: string | null;
  businessDate: string | null;
}

export function validateCustomerPaymentInput(raw: unknown): ValidatedCustomerPaymentInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, ['customerPartyId', 'accountCode', 'amountMinor', 'saleIds', 'note', 'businessDate']);
  const customerPartyId = assertUlidField(obj.customerPartyId, 'customerPartyId');
  const accountParsed = parseMoneyAccountCode(obj.accountCode, 'accountCode');
  if (accountParsed.prefix === 'LOAN') {
    throw new DomainError('VALIDATION_ERROR', 'Loan accounts cannot be used for customer receipts', 400, {
      field: 'accountCode',
    });
  }
  const accountCode = `${accountParsed.prefix}:${accountParsed.target}`;
  const amountMinor = assertPositiveMoney(obj.amountMinor, 'amountMinor');

  let saleIds: string[] = [];
  if (obj.saleIds !== undefined) {
    if (!Array.isArray(obj.saleIds) || obj.saleIds.length > 100) {
      throw new DomainError('VALIDATION_ERROR', 'saleIds must be an array of at most 100 ULIDs', 400, {
        field: 'saleIds',
      });
    }
    saleIds = obj.saleIds.map((id, i) => assertUlidField(id, `saleIds[${i}]`));
    if (new Set(saleIds).size !== saleIds.length) {
      throw new DomainError('VALIDATION_ERROR', 'saleIds must not contain duplicates', 400, { field: 'saleIds' });
    }
  }

  const note = assertOptionalNullableText(obj.note, 'note', 300, true);
  const businessDate =
    obj.businessDate === undefined || obj.businessDate === null
      ? null
      : assertCalendarDate(obj.businessDate, 'businessDate');
  return { customerPartyId, accountCode, accountParsed, amountMinor, saleIds, note, businessDate };
}

export interface ValidatedSupplierPaymentInput {
  supplierPartyId: string;
  accountCode: string;
  accountParsed: ParsedAccountCode;
  amountMinor: number;
  purchaseId: string | null;
  note: string | null;
  businessDate: string | null;
}

export function validateSupplierPaymentInput(raw: unknown): ValidatedSupplierPaymentInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, ['supplierPartyId', 'accountCode', 'amountMinor', 'purchaseId', 'note', 'businessDate']);
  const supplierPartyId = assertUlidField(obj.supplierPartyId, 'supplierPartyId');
  const accountParsed = parseMoneyAccountCode(obj.accountCode, 'accountCode');
  if (accountParsed.prefix === 'LOAN') {
    throw new DomainError('VALIDATION_ERROR', 'Loan accounts cannot be used for supplier payments', 400, {
      field: 'accountCode',
    });
  }
  const accountCode = `${accountParsed.prefix}:${accountParsed.target}`;
  const amountMinor = assertPositiveMoney(obj.amountMinor, 'amountMinor');
  const purchaseId =
    obj.purchaseId === undefined || obj.purchaseId === null
      ? null
      : assertUlidField(obj.purchaseId, 'purchaseId');
  const note = assertOptionalNullableText(obj.note, 'note', 500, true);
  const businessDate =
    obj.businessDate === undefined || obj.businessDate === null
      ? null
      : assertCalendarDate(obj.businessDate, 'businessDate');
  return { supplierPartyId, accountCode, accountParsed, amountMinor, purchaseId, note, businessDate };
}

export interface ValidatedPaymentVoidInput {
  expectedVersion: number;
  reason: string;
}

export function validatePaymentVoidInput(raw: unknown): ValidatedPaymentVoidInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, ['expectedVersion', 'reason']);
  const expectedVersion = assertVersion(obj.expectedVersion, 'expectedVersion');
  const reason = assertCleanSingleLine(obj.reason, 'reason', 1, 500);
  return { expectedVersion, reason };
}

export interface ValidatedDatedListQuery {
  fromDate: string | null;
  toDate: string | null;
  partyId: string | null;
  cursor: string | null;
  limit: number;
}

export function validateDatedListQuery(queryString: string, allowPartyId = false): ValidatedDatedListQuery {
  const params = new URLSearchParams(queryString);
  const allowed = allowPartyId ? ['fromDate', 'toDate', 'partyId', 'cursor', 'limit'] : ['fromDate', 'toDate', 'cursor', 'limit'];
  const seen = new Set<string>();
  for (const key of params.keys()) {
    if (!allowed.includes(key)) {
      throw new DomainError('VALIDATION_ERROR', `Unsupported query parameter: ${key}`, 400, { field: key });
    }
    if (seen.has(key)) {
      throw new DomainError('VALIDATION_ERROR', `Duplicate query parameter: ${key}`, 400, { field: key });
    }
    seen.add(key);
  }
  const fromDate = params.get('fromDate') !== null ? assertCalendarDate(params.get('fromDate'), 'fromDate') : null;
  const toDate = params.get('toDate') !== null ? assertCalendarDate(params.get('toDate'), 'toDate') : null;
  if (fromDate && toDate && fromDate > toDate) {
    throw new DomainError('VALIDATION_ERROR', 'fromDate cannot be after toDate', 400, { field: 'fromDate' });
  }
  const rawParty = params.get('partyId');
  const partyId = rawParty !== null ? assertUlidField(rawParty, 'partyId') : null;
  const rawCursor = params.get('cursor');
  const cursor = rawCursor !== null ? assertUlidField(rawCursor, 'cursor') : null;
  let limit = 50;
  const rawLimit = params.get('limit');
  if (rawLimit !== null) {
    if (!/^\d+$/.test(rawLimit)) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be an integer between 1 and 200', 400, { field: 'limit' });
    }
    limit = Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be an integer between 1 and 200', 400, { field: 'limit' });
    }
  }
  return { fromDate, toDate, partyId, cursor, limit };
}
