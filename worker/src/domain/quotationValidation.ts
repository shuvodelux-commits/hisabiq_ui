import { DomainError } from '../http/envelope.ts';
import { isValidCalendarDate, MAX_QTY_MILLI, roundHalfUpDiv } from './catalogValidation.ts';
import { MAX_MONEY_MINOR } from './moneyValidation.ts';
import { isUlid } from './ulid.ts';

export type QuotationStoredStatus = 'DRAFT' | 'SENT' | 'ACCEPTED' | 'DECLINED' | 'CONVERTED';
export type QuotationDisplayStatus = QuotationStoredStatus | 'EXPIRED';
export type QuotationTransitionTarget = 'DRAFT' | 'SENT' | 'ACCEPTED' | 'DECLINED';

const LIST_STATUS_SET = new Set<string>([
  'ALL',
  'DRAFT',
  'SENT',
  'ACCEPTED',
  'DECLINED',
  'CONVERTED',
  'EXPIRED',
]);
const TRANSITION_TARGET_SET = new Set<string>(['DRAFT', 'SENT', 'ACCEPTED', 'DECLINED']);

const MAX_VERSION = 2_147_483_646;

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

export function addIsoDays(isoDate: string, days: number): string {
  const dt = new Date(`${isoDate}T00:00:00.000Z`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

export function computeQuotationDisplayStatus(
  status: QuotationStoredStatus,
  validUntil: string,
  todayDate: string,
): QuotationDisplayStatus {
  if (status === 'SENT' && validUntil < todayDate) {
    return 'EXPIRED';
  }
  return status;
}

export interface ValidatedQuotationListQuery {
  search: string | null;
  status: 'ALL' | QuotationDisplayStatus;
  partyId: string | null;
  fromDate: string | null;
  toDate: string | null;
  cursor: string | null;
  limit: number;
}

export function validateQuotationListQuery(
  raw: Record<string, string | undefined>,
): ValidatedQuotationListQuery {
  let search: string | null = null;
  if (raw.search !== undefined) {
    const trimmed = raw.search.trim();
    if (trimmed.length > 120) {
      throw new DomainError('VALIDATION_ERROR', 'search must be at most 120 characters', 400, { field: 'search' });
    }
    search = trimmed.length > 0 ? trimmed : null;
  }

  let status: 'ALL' | QuotationDisplayStatus = 'ALL';
  if (raw.status !== undefined && raw.status !== '') {
    const normalized = raw.status.trim().toUpperCase();
    if (!LIST_STATUS_SET.has(normalized)) {
      throw new DomainError('VALIDATION_ERROR', 'Invalid quotation status filter', 400, { field: 'status' });
    }
    status = normalized as 'ALL' | QuotationDisplayStatus;
  }

  let partyId: string | null = null;
  if (raw.partyId !== undefined && raw.partyId !== '') {
    if (!isUlid(raw.partyId)) {
      throw new DomainError('VALIDATION_ERROR', 'Invalid partyId', 400, { field: 'partyId' });
    }
    partyId = raw.partyId;
  }

  let fromDate: string | null = null;
  if (raw.fromDate !== undefined && raw.fromDate !== '') {
    if (!isValidCalendarDate(raw.fromDate)) {
      throw new DomainError('VALIDATION_ERROR', 'fromDate must be YYYY-MM-DD', 400, { field: 'fromDate' });
    }
    fromDate = raw.fromDate;
  }

  let toDate: string | null = null;
  if (raw.toDate !== undefined && raw.toDate !== '') {
    if (!isValidCalendarDate(raw.toDate)) {
      throw new DomainError('VALIDATION_ERROR', 'toDate must be YYYY-MM-DD', 400, { field: 'toDate' });
    }
    toDate = raw.toDate;
  }

  if (fromDate && toDate && fromDate > toDate) {
    throw new DomainError('VALIDATION_ERROR', 'fromDate cannot be after toDate', 400, { field: 'fromDate' });
  }

  let cursor: string | null = null;
  if (raw.cursor !== undefined && raw.cursor !== '') {
    if (!isUlid(raw.cursor)) {
      throw new DomainError('VALIDATION_ERROR', 'Invalid cursor ULID', 400, { field: 'cursor' });
    }
    cursor = raw.cursor;
  }

  let limit = 50;
  if (raw.limit !== undefined && raw.limit !== '') {
    if (!/^\d+$/.test(raw.limit)) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be an integer 1..100', 400, { field: 'limit' });
    }
    limit = Number(raw.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be between 1 and 100', 400, { field: 'limit' });
    }
  }

  return {
    search,
    status,
    partyId,
    fromDate,
    toDate,
    cursor,
    limit,
  };
}

export interface ValidatedQuotationLineInput {
  productId: string;
  unitId: string | null;
  qtyMilli: number;
  secondaryQtyMilli: number;
  unitPriceMinor: number | null;
  lineDiscountMinor: number;
  displayName: string | null;
}

export interface ValidatedQuotationBodyInput {
  partyId: string | null;
  customerName: string | null;
  customerPhone: string | null;
  customerPhoneProvided: boolean;
  businessDate: string | null;
  validUntil: string | null;
  discountMinor: number;
  note: string | null;
  lines: ValidatedQuotationLineInput[];
}

export interface ValidatedQuotationCreateInput extends ValidatedQuotationBodyInput {
  operationId: string | null;
}

export interface ValidatedQuotationUpdateInput extends ValidatedQuotationBodyInput {
  expectedVersion: number;
}

function validateCommonQuotationBody(
  obj: Record<string, unknown>,
): ValidatedQuotationBodyInput {
  let partyId: string | null = null;
  if (obj.partyId !== undefined && obj.partyId !== null) {
    if (typeof obj.partyId !== 'string' || !isUlid(obj.partyId)) {
      throw new DomainError('VALIDATION_ERROR', 'partyId must be a valid ULID or null', 400, { field: 'partyId' });
    }
    partyId = obj.partyId;
  }

  const customerName = assertOptionalNullableString(obj.customerName, 'customerName', 120);
  if (partyId === null && customerName === null) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'customerName is required when partyId is omitted',
      400,
      { field: 'customerName' },
    );
  }

  const customerPhone = assertOptionalNullableString(obj.customerPhone, 'customerPhone', 40);

  let businessDate: string | null = null;
  if (obj.businessDate !== undefined && obj.businessDate !== null) {
    if (typeof obj.businessDate !== 'string' || !isValidCalendarDate(obj.businessDate)) {
      throw new DomainError('VALIDATION_ERROR', 'businessDate must be a valid YYYY-MM-DD date', 400, {
        field: 'businessDate',
      });
    }
    businessDate = obj.businessDate;
  }

  let validUntil: string | null = null;
  if (obj.validUntil !== undefined && obj.validUntil !== null) {
    if (typeof obj.validUntil !== 'string' || !isValidCalendarDate(obj.validUntil)) {
      throw new DomainError('VALIDATION_ERROR', 'validUntil must be a valid YYYY-MM-DD date', 400, {
        field: 'validUntil',
      });
    }
    validUntil = obj.validUntil;
  }

  if (businessDate && validUntil && validUntil < businessDate) {
    throw new DomainError('VALIDATION_ERROR', 'validUntil cannot be earlier than businessDate', 400, {
      field: 'validUntil',
    });
  }

  const discountMinor =
    obj.discountMinor === undefined ? 0 : assertSafeInt(obj.discountMinor, 'discountMinor', 0, MAX_MONEY_MINOR);
  const note = assertOptionalNullableString(obj.note, 'note', 600);

  if (!Array.isArray(obj.lines) || obj.lines.length === 0 || obj.lines.length > 200) {
    throw new DomainError('VALIDATION_ERROR', 'lines must be a non-empty array of 1..200 items', 400, {
      field: 'lines',
    });
  }

  const lines: ValidatedQuotationLineInput[] = obj.lines.map((entry, idx) => {
    const lineObj = assertRecord(entry, `lines[${idx}] must be an object`);
    assertAllowedKeys(lineObj, [
      'productId',
      'unitId',
      'qtyMilli',
      'secondaryQtyMilli',
      'unitPriceMinor',
      'lineDiscountMinor',
      'displayName',
    ]);
    if (typeof lineObj.productId !== 'string' || !isUlid(lineObj.productId)) {
      throw new DomainError('VALIDATION_ERROR', `lines[${idx}].productId must be a valid ULID`, 400, {
        field: `lines[${idx}].productId`,
      });
    }
    let unitId: string | null = null;
    if (lineObj.unitId !== undefined && lineObj.unitId !== null) {
      if (typeof lineObj.unitId !== 'string' || !isUlid(lineObj.unitId)) {
        throw new DomainError('VALIDATION_ERROR', `lines[${idx}].unitId must be a valid ULID or null`, 400, {
          field: `lines[${idx}].unitId`,
        });
      }
      unitId = lineObj.unitId;
    }
    const qtyMilli = assertSafeInt(lineObj.qtyMilli, `lines[${idx}].qtyMilli`, 1, MAX_QTY_MILLI);
    const secondaryQtyMilli =
      lineObj.secondaryQtyMilli === undefined
        ? 0
        : assertSafeInt(lineObj.secondaryQtyMilli, `lines[${idx}].secondaryQtyMilli`, 0, MAX_QTY_MILLI);
    let unitPriceMinor: number | null = null;
    if (lineObj.unitPriceMinor !== undefined && lineObj.unitPriceMinor !== null) {
      unitPriceMinor = assertSafeInt(lineObj.unitPriceMinor, `lines[${idx}].unitPriceMinor`, 0, MAX_MONEY_MINOR);
    }
    const lineDiscountMinor =
      lineObj.lineDiscountMinor === undefined
        ? 0
        : assertSafeInt(lineObj.lineDiscountMinor, `lines[${idx}].lineDiscountMinor`, 0, MAX_MONEY_MINOR);
    const displayName = assertOptionalNullableString(lineObj.displayName, `lines[${idx}].displayName`, 120);

    return {
      productId: lineObj.productId,
      unitId,
      qtyMilli,
      secondaryQtyMilli,
      unitPriceMinor,
      lineDiscountMinor,
      displayName,
    };
  });

  return {
    partyId,
    customerName,
    customerPhone,
    customerPhoneProvided: Object.prototype.hasOwnProperty.call(obj, 'customerPhone'),
    businessDate,
    validUntil,
    discountMinor,
    note,
    lines,
  };
}

export function validateQuotationCreateInput(raw: unknown): ValidatedQuotationCreateInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, [
    'partyId',
    'customerName',
    'customerPhone',
    'businessDate',
    'validUntil',
    'discountMinor',
    'note',
    'lines',
    'operationId',
  ]);
  const common = validateCommonQuotationBody(obj);

  let operationId: string | null = null;
  if (obj.operationId !== undefined && obj.operationId !== null) {
    if (typeof obj.operationId !== 'string' || !isUlid(obj.operationId)) {
      throw new DomainError('VALIDATION_ERROR', 'operationId must be a valid ULID', 400, { field: 'operationId' });
    }
    operationId = obj.operationId;
  }

  return {
    ...common,
    operationId,
  };
}

export function validateQuotationUpdateInput(raw: unknown): ValidatedQuotationUpdateInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, [
    'partyId',
    'customerName',
    'customerPhone',
    'businessDate',
    'validUntil',
    'discountMinor',
    'note',
    'lines',
    'expectedVersion',
  ]);
  const expectedVersion = assertSafeInt(obj.expectedVersion, 'expectedVersion', 1, MAX_VERSION);
  const common = validateCommonQuotationBody(obj);
  return {
    ...common,
    expectedVersion,
  };
}

export function validateQuotationStatusInput(raw: unknown): {
  status: QuotationTransitionTarget;
  expectedVersion: number;
} {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, ['status', 'expectedVersion']);
  if (typeof obj.status !== 'string' || !TRANSITION_TARGET_SET.has(obj.status)) {
    throw new DomainError('VALIDATION_ERROR', 'status must be DRAFT, SENT, ACCEPTED, or DECLINED', 400, {
      field: 'status',
    });
  }
  const expectedVersion = assertSafeInt(obj.expectedVersion, 'expectedVersion', 1, MAX_VERSION);
  return {
    status: obj.status as QuotationTransitionTarget,
    expectedVersion,
  };
}

export function validateQuotationDuplicateInput(raw: unknown): {
  businessDate: string | null;
  validUntil: string | null;
  operationId: string | null;
} {
  if (raw === undefined || raw === null) {
    return { businessDate: null, validUntil: null, operationId: null };
  }
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, ['businessDate', 'validUntil', 'operationId']);

  let businessDate: string | null = null;
  if (obj.businessDate !== undefined && obj.businessDate !== null) {
    if (typeof obj.businessDate !== 'string' || !isValidCalendarDate(obj.businessDate)) {
      throw new DomainError('VALIDATION_ERROR', 'businessDate must be a valid YYYY-MM-DD date', 400, {
        field: 'businessDate',
      });
    }
    businessDate = obj.businessDate;
  }

  let validUntil: string | null = null;
  if (obj.validUntil !== undefined && obj.validUntil !== null) {
    if (typeof obj.validUntil !== 'string' || !isValidCalendarDate(obj.validUntil)) {
      throw new DomainError('VALIDATION_ERROR', 'validUntil must be a valid YYYY-MM-DD date', 400, {
        field: 'validUntil',
      });
    }
    validUntil = obj.validUntil;
  }

  if (businessDate && validUntil && validUntil < businessDate) {
    throw new DomainError('VALIDATION_ERROR', 'validUntil cannot be earlier than businessDate', 400, {
      field: 'validUntil',
    });
  }

  let operationId: string | null = null;
  if (obj.operationId !== undefined && obj.operationId !== null) {
    if (typeof obj.operationId !== 'string' || !isUlid(obj.operationId)) {
      throw new DomainError('VALIDATION_ERROR', 'operationId must be a valid ULID', 400, { field: 'operationId' });
    }
    operationId = obj.operationId;
  }

  return { businessDate, validUntil, operationId };
}

export function computeQuotationLineAmounts(input: {
  qtyMilli: number;
  secondaryQtyMilli: number;
  unitFactorMilli: number;
  unitPriceMinor: number;
  lineDiscountMinor: number;
  fieldPrefix?: string;
}): {
  baseQtyMilli: number;
  lineTotalMinor: number;
  netAmountMinor: number;
} {
  const prefix = input.fieldPrefix ?? 'lines[0]';
  if (
    input.secondaryQtyMilli > 0 &&
    (input.unitFactorMilli <= 1000 || input.secondaryQtyMilli >= input.unitFactorMilli)
  ) {
    throw new DomainError(
      'VALIDATION_ERROR',
      `${prefix}.secondaryQtyMilli must be strictly less than the unit conversion factor`,
      400,
      { field: `${prefix}.secondaryQtyMilli` },
    );
  }

  const primaryBaseBig = roundHalfUpDiv(BigInt(input.qtyMilli) * BigInt(input.unitFactorMilli), 1000n);
  const baseQtyBig = BigInt(primaryBaseBig) + BigInt(input.secondaryQtyMilli);
  if (baseQtyBig <= 0n || baseQtyBig > BigInt(MAX_QTY_MILLI)) {
    throw new DomainError('VALIDATION_ERROR', `${prefix} converted base quantity is out of range`, 400, {
      field: `${prefix}.qtyMilli`,
    });
  }
  const baseQtyMilli = Number(baseQtyBig);

  const numerator =
    BigInt(input.qtyMilli) * BigInt(input.unitFactorMilli) * BigInt(input.unitPriceMinor) +
    BigInt(input.secondaryQtyMilli) * 1000n * BigInt(input.unitPriceMinor);
  const denominator = 1000n * BigInt(input.unitFactorMilli);
  const lineTotalMinor = roundHalfUpDiv(numerator, denominator);
  if (!Number.isSafeInteger(lineTotalMinor) || lineTotalMinor < 0 || lineTotalMinor > MAX_MONEY_MINOR) {
    throw new DomainError('VALIDATION_ERROR', `${prefix} line total exceeds safe monetary limit`, 400, {
      field: `${prefix}.unitPriceMinor`,
    });
  }

  if (input.lineDiscountMinor > lineTotalMinor) {
    throw new DomainError(
      'VALIDATION_ERROR',
      `${prefix}.lineDiscountMinor cannot exceed lineTotalMinor`,
      400,
      { field: `${prefix}.lineDiscountMinor` },
    );
  }

  return {
    baseQtyMilli,
    lineTotalMinor,
    netAmountMinor: lineTotalMinor - input.lineDiscountMinor,
  };
}
