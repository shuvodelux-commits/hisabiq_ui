import { DomainError } from '../http/envelope.ts';
import { isValidCalendarDate } from './catalogValidation.ts';
import { MAX_MONEY_MINOR, parseMoneyAccountCode, type ParsedAccountCode } from './moneyValidation.ts';
import { isUlid } from './ulid.ts';

export type SerialUnitStatus =
  | 'AVAILABLE'
  | 'SOLD'
  | 'LOANED'
  | 'IN_WARRANTY'
  | 'REPLACED'
  | 'RETURNED'
  | 'VOID';

export type WarrantyClaimStatus = 'RECEIVED' | 'SENT_TO_SUPPLIER' | 'SETTLED' | 'REJECTED';
export type WarrantyHandling = 'SHOP' | 'COURIER';
export type WarrantyRoute = 'IN_HOUSE' | 'SUPPLIER' | 'MANUFACTURER';
export type WarrantySettlement = 'REPAIR' | 'REPLACE' | 'REFUND' | 'REJECTED';
export type WarrantyLoanerAction = 'ISSUE' | 'RETURN';

export const SERIAL_UNIT_STATUSES: readonly SerialUnitStatus[] = [
  'AVAILABLE',
  'SOLD',
  'LOANED',
  'IN_WARRANTY',
  'REPLACED',
  'RETURNED',
  'VOID',
];

export const WARRANTY_CLAIM_STATUSES: readonly WarrantyClaimStatus[] = [
  'RECEIVED',
  'SENT_TO_SUPPLIER',
  'SETTLED',
  'REJECTED',
];

export const WARRANTY_NEXT_STATUSES: Record<WarrantyClaimStatus, readonly WarrantyClaimStatus[]> = {
  RECEIVED: ['SENT_TO_SUPPLIER', 'SETTLED', 'REJECTED'],
  SENT_TO_SUPPLIER: ['SETTLED', 'REJECTED'],
  SETTLED: [],
  REJECTED: [],
};

const CLAIM_STATUS_SET = new Set<string>(WARRANTY_CLAIM_STATUSES);
const HANDLING_SET = new Set<string>(['SHOP', 'COURIER']);
const ROUTE_SET = new Set<string>(['IN_HOUSE', 'SUPPLIER', 'MANUFACTURER']);
const SETTLEMENT_SET = new Set<string>(['REPAIR', 'REPLACE', 'REFUND', 'REJECTED']);
const LOANER_ACTION_SET = new Set<string>(['ISSUE', 'RETURN']);
const MAX_VERSION = 2_147_483_646;

// eslint-disable-next-line no-control-regex
const SINGLE_LINE_CONTROL_CHARS = /[\x00-\x1F\x7F]/;
// eslint-disable-next-line no-control-regex
const MULTILINE_CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;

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

function assertUlidField(value: unknown, field: string): string {
  if (typeof value !== 'string' || !isUlid(value)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a valid ULID`, 400, { field });
  }
  return value;
}

function assertOptionalNullableUlid(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  return assertUlidField(value, field);
}

function assertCleanString(
  value: unknown,
  field: string,
  maxLen: number,
  options: { required: boolean; allowMultiline?: boolean },
): string | null {
  if (value === undefined || value === null) {
    if (options.required) {
      throw new DomainError('VALIDATION_ERROR', `${field} is required`, 400, { field });
    }
    return null;
  }
  if (typeof value !== 'string') {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a string`, 400, { field });
  }
  const normalized = value.normalize('NFC').trim();
  const controlPattern = options.allowMultiline ? MULTILINE_CONTROL_CHARS : SINGLE_LINE_CONTROL_CHARS;
  if (controlPattern.test(normalized)) {
    throw new DomainError('VALIDATION_ERROR', `${field} contains invalid control characters`, 400, { field });
  }
  if (normalized.length === 0) {
    if (options.required) {
      throw new DomainError('VALIDATION_ERROR', `${field} must be 1..${maxLen} characters`, 400, { field });
    }
    return null;
  }
  if (normalized.length > maxLen) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be at most ${maxLen} characters`, 400, { field });
  }
  return normalized;
}

function assertCalendarDateField(value: unknown, field: string): string {
  if (typeof value !== 'string' || !isValidCalendarDate(value)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a valid YYYY-MM-DD calendar date`, 400, { field });
  }
  return value;
}

function assertOptionalNullableDate(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  return assertCalendarDateField(value, field);
}

function assertNonLoanAccountCode(value: unknown, field: string): { code: string; parsed: ParsedAccountCode } {
  const parsed = parseMoneyAccountCode(value, field);
  if (parsed.prefix === 'LOAN') {
    throw new DomainError('VALIDATION_ERROR', 'Loan accounts cannot be used for warranty recovery or refund', 400, {
      field,
    });
  }
  return { code: `${parsed.prefix}:${parsed.target}`, parsed };
}

export function normalizeSerialNo(serial: string): string {
  return serial.normalize('NFC').trim().toLowerCase();
}

/**
 * Adds exact calendar months in UTC with month-end clamping
 * (e.g., 2026-01-31 + 1 month -> 2026-02-28; 2024-01-31 + 1 month -> 2024-02-29).
 */
export function addCalendarMonths(isoDate: string, months: number): string {
  if (!isValidCalendarDate(isoDate)) {
    throw new DomainError('VALIDATION_ERROR', 'isoDate must be a valid YYYY-MM-DD calendar date', 400);
  }
  if (!Number.isSafeInteger(months) || months < 0 || months > 1200) {
    throw new DomainError('VALIDATION_ERROR', 'months must be a safe integer between 0 and 1200', 400);
  }
  if (months === 0) return isoDate;
  const [yStr, mStr, dStr] = isoDate.split('-');
  const year = Number(yStr);
  const monthIndex = Number(mStr) - 1;
  const day = Number(dStr);
  const totalMonths = year * 12 + monthIndex + months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonthIndex = totalMonths % 12;
  const maxDay = new Date(Date.UTC(targetYear, targetMonthIndex + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, maxDay);
  return `${String(targetYear).padStart(4, '0')}-${String(targetMonthIndex + 1).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
}

export function isWarrantyLive(endDate: string | null, asOfDate: string): boolean {
  return endDate !== null && asOfDate <= endDate;
}

export function validateSerialBatchList(
  raw: unknown,
  fieldPrefix: string,
  maxItems = 500,
): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > maxItems) {
    throw new DomainError('VALIDATION_ERROR', `${fieldPrefix} must be a non-empty array of 1..${maxItems} serials`, 400, {
      field: fieldPrefix,
    });
  }
  const seen = new Set<string>();
  const serials: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const clean = assertCleanString(raw[i], `${fieldPrefix}[${i}]`, 64, { required: true })!;
    const norm = normalizeSerialNo(clean);
    if (seen.has(norm)) {
      throw new DomainError('VALIDATION_ERROR', `Duplicate serial number in ${fieldPrefix}: "${clean}"`, 400, {
        field: `${fieldPrefix}[${i}]`,
      });
    }
    seen.add(norm);
    serials.push(clean);
  }
  return serials;
}

// ============================================================================
// 1. POST /api/v1/serials
// ============================================================================

export interface ValidatedRecordSerialsInput {
  purchaseLineId: string;
  serials: string[];
}

export function validateRecordSerialsInput(raw: unknown): ValidatedRecordSerialsInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, ['purchaseLineId', 'serials']);
  const purchaseLineId = assertUlidField(obj.purchaseLineId, 'purchaseLineId');
  const serials = validateSerialBatchList(obj.serials, 'serials', 500);
  return { purchaseLineId, serials };
}

// ============================================================================
// 2. GET /api/v1/serials/available/:productId
// ============================================================================

export interface ValidatedAvailableSerialsQuery {
  search: string | null;
  limit: number;
}

export function validateAvailableSerialsQuery(
  raw: Record<string, string | undefined>,
): ValidatedAvailableSerialsQuery {
  let search: string | null = null;
  if (raw.search !== undefined) {
    const clean = raw.search.normalize('NFC').trim();
    if (clean.length > 120) {
      throw new DomainError('VALIDATION_ERROR', 'search must be at most 120 characters', 400, { field: 'search' });
    }
    search = clean.length > 0 ? clean : null;
  }

  let limit = 100;
  if (raw.limit !== undefined && raw.limit !== '') {
    if (!/^\d+$/.test(raw.limit)) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be an integer between 1 and 500', 400, { field: 'limit' });
    }
    limit = Number(raw.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be between 1 and 500', 400, { field: 'limit' });
    }
  }

  return { search, limit };
}

// ============================================================================
// 3. GET /api/v1/warranty-claims/lookup
// ============================================================================

export interface ValidatedWarrantyLookupQuery {
  serial: string | null;
  phone: string | null;
  invoiceNumber: string | null;
}

export function validateWarrantyLookupQuery(
  raw: Record<string, string | undefined>,
): ValidatedWarrantyLookupQuery {
  const cleanFilter = (value: string | undefined, field: string, maxLen: number): string | null => {
    if (value === undefined) return null;
    const normalized = value.normalize('NFC');
    if (SINGLE_LINE_CONTROL_CHARS.test(normalized)) {
      throw new DomainError('VALIDATION_ERROR', `${field} contains invalid control characters`, 400, { field });
    }
    const trimmed = normalized.trim();
    if (trimmed.length === 0) return null;
    if (trimmed.length > maxLen) {
      throw new DomainError('VALIDATION_ERROR', `${field} must be at most ${maxLen} characters`, 400, { field });
    }
    return trimmed;
  };

  const serial = cleanFilter(raw.serial, 'serial', 64);
  const phone = cleanFilter(raw.phone, 'phone', 40);
  const invoiceNumber = cleanFilter(raw.invoiceNumber, 'invoiceNumber', 64);

  if (serial === null && phone === null && invoiceNumber === null) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'Provide at least one lookup parameter: serial, phone, or invoiceNumber',
      400,
    );
  }

  return { serial, phone, invoiceNumber };
}

// ============================================================================
// 4. GET /api/v1/warranty-claims
// ============================================================================

export interface ValidatedWarrantyListQuery {
  status: 'ALL' | WarrantyClaimStatus;
  openOnly: boolean;
  search: string | null;
  fromDate: string | null;
  toDate: string | null;
  cursor: string | null;
  limit: number;
}

export function validateWarrantyListQuery(raw: Record<string, string | undefined>): ValidatedWarrantyListQuery {
  let status: 'ALL' | WarrantyClaimStatus = 'ALL';
  if (raw.status !== undefined && raw.status !== '') {
    const normalized = raw.status.trim().toUpperCase();
    if (normalized !== 'ALL' && !CLAIM_STATUS_SET.has(normalized)) {
      throw new DomainError(
        'VALIDATION_ERROR',
        'status must be ALL, RECEIVED, SENT_TO_SUPPLIER, SETTLED, or REJECTED',
        400,
        { field: 'status' },
      );
    }
    status = normalized as 'ALL' | WarrantyClaimStatus;
  }

  let openOnly = false;
  if (raw.openOnly !== undefined && raw.openOnly !== '') {
    const normalized = raw.openOnly.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') {
      openOnly = true;
    } else if (normalized === 'false' || normalized === '0') {
      openOnly = false;
    } else {
      throw new DomainError('VALIDATION_ERROR', 'openOnly must be a boolean', 400, { field: 'openOnly' });
    }
  }

  let search: string | null = null;
  if (raw.search !== undefined) {
    const trimmed = raw.search.normalize('NFC').trim();
    if (trimmed.length > 120) {
      throw new DomainError('VALIDATION_ERROR', 'search must be at most 120 characters', 400, { field: 'search' });
    }
    search = trimmed.length > 0 ? trimmed : null;
  }

  let fromDate: string | null = null;
  if (raw.fromDate !== undefined && raw.fromDate !== '') {
    fromDate = assertCalendarDateField(raw.fromDate, 'fromDate');
  }

  let toDate: string | null = null;
  if (raw.toDate !== undefined && raw.toDate !== '') {
    toDate = assertCalendarDateField(raw.toDate, 'toDate');
  }

  if (fromDate && toDate && fromDate > toDate) {
    throw new DomainError('VALIDATION_ERROR', 'fromDate cannot be later than toDate', 400, { field: 'fromDate' });
  }

  let cursor: string | null = null;
  if (raw.cursor !== undefined && raw.cursor !== '') {
    cursor = assertUlidField(raw.cursor, 'cursor');
  }

  let limit = 50;
  if (raw.limit !== undefined && raw.limit !== '') {
    if (!/^\d+$/.test(raw.limit)) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be an integer between 1 and 100', 400, { field: 'limit' });
    }
    limit = Number(raw.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be between 1 and 100', 400, { field: 'limit' });
    }
  }

  return { status, openOnly, search, fromDate, toDate, cursor, limit };
}

// ============================================================================
// 5. POST /api/v1/warranty-claims
// ============================================================================

export interface ValidatedWarrantyClaimCreateInput {
  inventoryUnitId: string | null;
  saleId: string | null;
  saleLineId: string | null;
  productId: string | null;
  issueDescription: string;
  claimDate: string | null;
  handling: WarrantyHandling;
  route: WarrantyRoute;
  courierName: string | null;
  supplierPartyId: string | null;
  supplierRef: string | null;
  expectedDate: string | null;
  loanerUnitId: string | null;
}

export function validateWarrantyClaimCreateInput(raw: unknown): ValidatedWarrantyClaimCreateInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, [
    'inventoryUnitId',
    'saleId',
    'saleLineId',
    'productId',
    'issueDescription',
    'claimDate',
    'handling',
    'route',
    'courierName',
    'supplierPartyId',
    'supplierRef',
    'expectedDate',
    'loanerUnitId',
  ]);

  const inventoryUnitId = assertOptionalNullableUlid(obj.inventoryUnitId, 'inventoryUnitId');
  const saleId = assertOptionalNullableUlid(obj.saleId, 'saleId');
  const saleLineId = assertOptionalNullableUlid(obj.saleLineId, 'saleLineId');
  const productId = assertOptionalNullableUlid(obj.productId, 'productId');

  if (inventoryUnitId === null && (saleId === null || (saleLineId === null && productId === null))) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'Provide inventoryUnitId or saleId with saleLineId/productId to open a warranty claim',
      400,
    );
  }

  const issueDescription = assertCleanString(obj.issueDescription, 'issueDescription', 500, {
    required: true,
    allowMultiline: true,
  })!;
  const claimDate = assertOptionalNullableDate(obj.claimDate, 'claimDate');

  let handling: WarrantyHandling = 'SHOP';
  if (obj.handling !== undefined) {
    if (typeof obj.handling !== 'string' || !HANDLING_SET.has(obj.handling)) {
      throw new DomainError('VALIDATION_ERROR', 'handling must be SHOP or COURIER', 400, { field: 'handling' });
    }
    handling = obj.handling as WarrantyHandling;
  }

  let route: WarrantyRoute = 'IN_HOUSE';
  if (obj.route !== undefined) {
    if (typeof obj.route !== 'string' || !ROUTE_SET.has(obj.route)) {
      throw new DomainError('VALIDATION_ERROR', 'route must be IN_HOUSE, SUPPLIER, or MANUFACTURER', 400, {
        field: 'route',
      });
    }
    route = obj.route as WarrantyRoute;
  }

  const courierName = assertCleanString(obj.courierName, 'courierName', 120, { required: false });
  const supplierPartyId = assertOptionalNullableUlid(obj.supplierPartyId, 'supplierPartyId');
  const supplierRef = assertCleanString(obj.supplierRef, 'supplierRef', 80, { required: false });
  const expectedDate = assertOptionalNullableDate(obj.expectedDate, 'expectedDate');

  if (claimDate !== null && expectedDate !== null && expectedDate < claimDate) {
    throw new DomainError('VALIDATION_ERROR', 'expectedDate cannot be earlier than claimDate', 400, {
      field: 'expectedDate',
    });
  }

  const loanerUnitId = assertOptionalNullableUlid(obj.loanerUnitId, 'loanerUnitId');
  if (loanerUnitId !== null && inventoryUnitId !== null && loanerUnitId === inventoryUnitId) {
    throw new DomainError('VALIDATION_ERROR', 'loanerUnitId cannot match the claimed inventoryUnitId', 400, {
      field: 'loanerUnitId',
    });
  }

  return {
    inventoryUnitId,
    saleId,
    saleLineId,
    productId,
    issueDescription,
    claimDate,
    handling,
    route,
    courierName,
    supplierPartyId,
    supplierRef,
    expectedDate,
    loanerUnitId,
  };
}

// ============================================================================
// 6. POST /api/v1/warranty-claims/:id/move
// ============================================================================

export interface ValidatedWarrantyClaimMoveInput {
  toStatus: WarrantyClaimStatus;
  version: number;
  businessDate: string | null;
  note: string | null;
  handling: WarrantyHandling | undefined;
  route: WarrantyRoute | undefined;
  courierName: string | null | undefined;
  supplierPartyId: string | null | undefined;
  supplierRef: string | null | undefined;
  expectedDate: string | null | undefined;
  loanerAction: WarrantyLoanerAction | null;
  loanerUnitId: string | null;
  settlement: WarrantySettlement | null;
  settlementNote: string | null;
  replacementUnitId: string | null;
  recoveryMinor: number;
  recoveryAccountCode: string | null;
  recoveryAccountParsed: ParsedAccountCode | null;
  refundMinor: number;
  refundAccountCode: string | null;
  refundAccountParsed: ParsedAccountCode | null;
  refundCreditMinor: number;
}

export function validateWarrantyClaimMoveInput(raw: unknown): ValidatedWarrantyClaimMoveInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, [
    'toStatus',
    'version',
    'businessDate',
    'note',
    'handling',
    'route',
    'courierName',
    'supplierPartyId',
    'supplierRef',
    'expectedDate',
    'loanerAction',
    'loanerUnitId',
    'settlement',
    'settlementNote',
    'replacementUnitId',
    'recoveryMinor',
    'recoveryAccountCode',
    'refundMinor',
    'refundAccountCode',
    'refundCreditMinor',
  ]);

  if (typeof obj.toStatus !== 'string' || !CLAIM_STATUS_SET.has(obj.toStatus)) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'toStatus must be RECEIVED, SENT_TO_SUPPLIER, SETTLED, or REJECTED',
      400,
      { field: 'toStatus' },
    );
  }
  const toStatus = obj.toStatus as WarrantyClaimStatus;
  const version = assertSafeInt(obj.version, 'version', 1, MAX_VERSION);
  const businessDate = assertOptionalNullableDate(obj.businessDate, 'businessDate');
  const note = assertCleanString(obj.note, 'note', 500, { required: false, allowMultiline: true });

  let handling: WarrantyHandling | undefined;
  if (Object.prototype.hasOwnProperty.call(obj, 'handling') && obj.handling !== undefined) {
    if (typeof obj.handling !== 'string' || !HANDLING_SET.has(obj.handling)) {
      throw new DomainError('VALIDATION_ERROR', 'handling must be SHOP or COURIER', 400, { field: 'handling' });
    }
    handling = obj.handling as WarrantyHandling;
  }

  let route: WarrantyRoute | undefined;
  if (Object.prototype.hasOwnProperty.call(obj, 'route') && obj.route !== undefined) {
    if (typeof obj.route !== 'string' || !ROUTE_SET.has(obj.route)) {
      throw new DomainError('VALIDATION_ERROR', 'route must be IN_HOUSE, SUPPLIER, or MANUFACTURER', 400, {
        field: 'route',
      });
    }
    route = obj.route as WarrantyRoute;
  }

  let courierName: string | null | undefined;
  if (Object.prototype.hasOwnProperty.call(obj, 'courierName') && obj.courierName !== undefined) {
    courierName = assertCleanString(obj.courierName, 'courierName', 120, { required: false });
  }

  let supplierPartyId: string | null | undefined;
  if (Object.prototype.hasOwnProperty.call(obj, 'supplierPartyId') && obj.supplierPartyId !== undefined) {
    supplierPartyId = assertOptionalNullableUlid(obj.supplierPartyId, 'supplierPartyId');
  }

  let supplierRef: string | null | undefined;
  if (Object.prototype.hasOwnProperty.call(obj, 'supplierRef') && obj.supplierRef !== undefined) {
    supplierRef = assertCleanString(obj.supplierRef, 'supplierRef', 80, { required: false });
  }

  let expectedDate: string | null | undefined;
  if (Object.prototype.hasOwnProperty.call(obj, 'expectedDate') && obj.expectedDate !== undefined) {
    expectedDate = assertOptionalNullableDate(obj.expectedDate, 'expectedDate');
  }

  let loanerAction: WarrantyLoanerAction | null = null;
  if (obj.loanerAction !== undefined && obj.loanerAction !== null) {
    if (typeof obj.loanerAction !== 'string' || !LOANER_ACTION_SET.has(obj.loanerAction)) {
      throw new DomainError('VALIDATION_ERROR', 'loanerAction must be ISSUE or RETURN', 400, { field: 'loanerAction' });
    }
    loanerAction = obj.loanerAction as WarrantyLoanerAction;
  }

  const loanerUnitId = assertOptionalNullableUlid(obj.loanerUnitId, 'loanerUnitId');
  if (loanerAction === 'ISSUE') {
    if (!loanerUnitId) {
      throw new DomainError('VALIDATION_ERROR', 'loanerUnitId is required when loanerAction is ISSUE', 400, {
        field: 'loanerUnitId',
      });
    }
    if (toStatus === 'SETTLED' || toStatus === 'REJECTED') {
      throw new DomainError('VALIDATION_ERROR', 'Cannot issue a temporary loaner while closing a claim', 400, {
        field: 'loanerAction',
      });
    }
  } else if (loanerUnitId !== null) {
    throw new DomainError('VALIDATION_ERROR', 'loanerUnitId is only allowed when loanerAction is ISSUE', 400, {
      field: 'loanerUnitId',
    });
  }

  let settlement: WarrantySettlement | null = null;
  if (obj.settlement !== undefined && obj.settlement !== null) {
    if (typeof obj.settlement !== 'string' || !SETTLEMENT_SET.has(obj.settlement)) {
      throw new DomainError('VALIDATION_ERROR', 'settlement must be REPAIR, REPLACE, REFUND, or REJECTED', 400, {
        field: 'settlement',
      });
    }
    settlement = obj.settlement as WarrantySettlement;
  }

  const settlementNote = assertCleanString(obj.settlementNote, 'settlementNote', 500, {
    required: false,
    allowMultiline: true,
  });
  const replacementUnitId = assertOptionalNullableUlid(obj.replacementUnitId, 'replacementUnitId');

  const recoveryMinor =
    obj.recoveryMinor === undefined || obj.recoveryMinor === null
      ? 0
      : assertSafeInt(obj.recoveryMinor, 'recoveryMinor', 0, MAX_MONEY_MINOR);

  let recoveryAccountCode: string | null = null;
  let recoveryAccountParsed: ParsedAccountCode | null = null;
  if (recoveryMinor > 0) {
    const acct = assertNonLoanAccountCode(obj.recoveryAccountCode, 'recoveryAccountCode');
    recoveryAccountCode = acct.code;
    recoveryAccountParsed = acct.parsed;
  } else if (obj.recoveryAccountCode !== undefined && obj.recoveryAccountCode !== null) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'recoveryAccountCode must be omitted or null when recoveryMinor is 0',
      400,
      { field: 'recoveryAccountCode' },
    );
  }

  const refundMinor =
    obj.refundMinor === undefined || obj.refundMinor === null
      ? 0
      : assertSafeInt(obj.refundMinor, 'refundMinor', 0, MAX_MONEY_MINOR);

  let refundAccountCode: string | null = null;
  let refundAccountParsed: ParsedAccountCode | null = null;
  if (refundMinor > 0) {
    const acct = assertNonLoanAccountCode(obj.refundAccountCode, 'refundAccountCode');
    refundAccountCode = acct.code;
    refundAccountParsed = acct.parsed;
  } else if (obj.refundAccountCode !== undefined && obj.refundAccountCode !== null) {
    throw new DomainError('VALIDATION_ERROR', 'refundAccountCode must be omitted or null when refundMinor is 0', 400, {
      field: 'refundAccountCode',
    });
  }

  const refundCreditMinor =
    obj.refundCreditMinor === undefined || obj.refundCreditMinor === null
      ? 0
      : assertSafeInt(obj.refundCreditMinor, 'refundCreditMinor', 0, MAX_MONEY_MINOR);

  // Enforce terminal/non-terminal invariants
  if (toStatus === 'SETTLED') {
    if (settlement !== 'REPAIR' && settlement !== 'REPLACE' && settlement !== 'REFUND') {
      throw new DomainError(
        'VALIDATION_ERROR',
        'SETTLED transition requires settlement to be REPAIR, REPLACE, or REFUND',
        400,
        { field: 'settlement' },
      );
    }
    if (settlement !== 'REPLACE' && replacementUnitId !== null) {
      throw new DomainError('VALIDATION_ERROR', 'replacementUnitId is only allowed when settlement is REPLACE', 400, {
        field: 'replacementUnitId',
      });
    }
    if (settlement === 'REFUND') {
      const totalRefund = refundMinor + refundCreditMinor;
      if (totalRefund <= 0) {
        throw new DomainError(
          'VALIDATION_ERROR',
          'REFUND settlement requires refundMinor + refundCreditMinor > 0',
          400,
          { field: 'refundMinor' },
        );
      }
      if (totalRefund > MAX_MONEY_MINOR) {
        throw new DomainError('VALIDATION_ERROR', 'refundMinor + refundCreditMinor exceeds maximum limit', 400, {
          field: 'refundMinor',
        });
      }
    } else if (refundMinor > 0 || refundCreditMinor > 0) {
      throw new DomainError(
        'VALIDATION_ERROR',
        'refundMinor and refundCreditMinor are only allowed when settlement is REFUND',
        400,
        { field: 'refundMinor' },
      );
    }
  } else if (toStatus === 'REJECTED') {
    if (settlement !== null && settlement !== 'REJECTED') {
      throw new DomainError('VALIDATION_ERROR', 'REJECTED transition cannot use non-REJECTED settlement', 400, {
        field: 'settlement',
      });
    }
    settlement = 'REJECTED';
    if (replacementUnitId !== null || recoveryMinor > 0 || refundMinor > 0 || refundCreditMinor > 0) {
      throw new DomainError(
        'VALIDATION_ERROR',
        'REJECTED claims cannot include replacementUnitId, recoveryMinor, refundMinor, or refundCreditMinor',
        400,
      );
    }
  } else {
    // RECEIVED or SENT_TO_SUPPLIER
    if (
      settlement !== null ||
      settlementNote !== null ||
      replacementUnitId !== null ||
      recoveryMinor > 0 ||
      refundMinor > 0 ||
      refundCreditMinor > 0
    ) {
      throw new DomainError(
        'VALIDATION_ERROR',
        'Settlement, replacement, recovery, and refund fields are only valid on terminal claim transitions',
        400,
      );
    }
  }

  return {
    toStatus,
    version,
    businessDate,
    note,
    handling,
    route,
    courierName,
    supplierPartyId,
    supplierRef,
    expectedDate,
    loanerAction,
    loanerUnitId,
    settlement,
    settlementNote,
    replacementUnitId,
    recoveryMinor,
    recoveryAccountCode,
    recoveryAccountParsed,
    refundMinor,
    refundAccountCode,
    refundAccountParsed,
    refundCreditMinor,
  };
}
