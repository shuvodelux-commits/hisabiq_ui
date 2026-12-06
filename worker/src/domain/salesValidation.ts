import { DomainError } from '../http/envelope.ts';
import { isValidCalendarDate, MAX_QTY_MILLI } from './catalogValidation.ts';
import { MAX_MONEY_MINOR, parseMoneyAccountCode, type ParsedAccountCode } from './moneyValidation.ts';
import { isUlid } from './ulid.ts';

function validateUniqueSerialUnitIds(
  raw: unknown,
  field: string,
  seenGlobal: Set<string>,
): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 500) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be an array of at most 500 ULIDs`, 400, { field });
  }
  const out: string[] = [];
  for (let j = 0; j < raw.length; j += 1) {
    const val = raw[j];
    if (typeof val !== 'string' || !isUlid(val)) {
      throw new DomainError('VALIDATION_ERROR', `${field}[${j}] must be a valid ULID`, 400, {
        field: `${field}[${j}]`,
      });
    }
    if (seenGlobal.has(val)) {
      throw new DomainError('VALIDATION_ERROR', `Duplicate serialUnitId "${val}" in request`, 400, {
        field: `${field}[${j}]`,
      });
    }
    seenGlobal.add(val);
    out.push(val);
  }
  return out;
}

export type PosStockStatus = 'IN_STOCK' | 'LOW_STOCK' | 'ZERO_STOCK' | 'NEGATIVE_STOCK';
export type PosRankingMode = 'LEGACY' | 'GLOBAL_V2';
export type SaleOriginMode = 'ONLINE' | 'OFFLINE';
export type SaleStatus = 'POSTED' | 'VOIDED';
export type SaleAgeing = 'NOT_DUE' | 'D1_30' | 'D31_60' | 'D61_90' | 'D90_PLUS';
export type OverpaymentMode = 'CHANGE' | 'ADVANCE';
export type SalesReturnReason =
  | 'DAMAGED'
  | 'WRONG_ITEM'
  | 'CHANGED_MIND'
  | 'EXTRA_QUANTITY'
  | 'OTHER';

const POS_STOCK_STATUSES = new Set<string>(['IN_STOCK', 'LOW_STOCK', 'ZERO_STOCK', 'NEGATIVE_STOCK']);
const SALE_ORIGINS = new Set<string>(['ONLINE', 'OFFLINE']);
const OVERPAYMENT_MODES = new Set<string>(['CHANGE', 'ADVANCE']);
const RETURN_REASONS = new Set<string>([
  'DAMAGED',
  'WRONG_ITEM',
  'CHANGED_MIND',
  'EXTRA_QUANTITY',
  'OTHER',
]);

const RANKED_POS_CURSOR_RE = /^v2\.([0-9]{1,4})\.([0-7][0-9A-HJKMNP-TV-Z]{25})\.([a-f0-9]{24})$/;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

const MAX_CART_JSON_LENGTH = 120_000;
const MAX_CART_DEPTH = 40;
const MAX_CART_NODES = 20_000;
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

export function assertExactQueryParams(
  url: URL,
  allowed: readonly string[],
): Record<string, string> {
  const allowedSet = new Set(allowed);
  const out: Record<string, string> = {};
  for (const [key, value] of url.searchParams.entries()) {
    if (!allowedSet.has(key)) {
      throw new DomainError('VALIDATION_ERROR', `Unknown query parameter: ${key}`, 400, { field: key });
    }
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      throw new DomainError('VALIDATION_ERROR', `Duplicate query parameter: ${key}`, 400, { field: key });
    }
    out[key] = value;
  }
  return out;
}

export interface ValidatedPosProductQuery {
  search: string | null;
  barcode: string | null;
  categoryId: string | null;
  brandId: string | null;
  stockStatus: PosStockStatus | null;
  customerPartyId: string | null;
  rankingMode: PosRankingMode;
  cursor: string | null;
  rankedCursor: { score: number; id: string; fingerprint: string } | null;
  limit: number;
}

export function validatePosProductQuery(raw: Record<string, string | undefined>): ValidatedPosProductQuery {
  let search: string | null = null;
  if (raw.search !== undefined) {
    const trimmed = raw.search.trim();
    if (trimmed.length > 120) {
      throw new DomainError('VALIDATION_ERROR', 'search must be at most 120 characters', 400, { field: 'search' });
    }
    search = trimmed.length > 0 ? trimmed : null;
  }

  let barcode: string | null = null;
  if (raw.barcode !== undefined) {
    const trimmed = raw.barcode.trim();
    if (trimmed.length > 64) {
      throw new DomainError('VALIDATION_ERROR', 'barcode must be at most 64 characters', 400, { field: 'barcode' });
    }
    barcode = trimmed.length > 0 ? trimmed : null;
  }

  let categoryId: string | null = null;
  if (raw.categoryId !== undefined && raw.categoryId !== '') {
    if (!isUlid(raw.categoryId)) {
      throw new DomainError('VALIDATION_ERROR', 'Invalid categoryId', 400, { field: 'categoryId' });
    }
    categoryId = raw.categoryId;
  }

  let brandId: string | null = null;
  if (raw.brandId !== undefined && raw.brandId !== '') {
    if (!isUlid(raw.brandId)) {
      throw new DomainError('VALIDATION_ERROR', 'Invalid brandId', 400, { field: 'brandId' });
    }
    brandId = raw.brandId;
  }

  let stockStatus: PosStockStatus | null = null;
  if (raw.stockStatus !== undefined && raw.stockStatus !== '') {
    if (!POS_STOCK_STATUSES.has(raw.stockStatus)) {
      throw new DomainError('VALIDATION_ERROR', 'Invalid stockStatus', 400, { field: 'stockStatus' });
    }
    stockStatus = raw.stockStatus as PosStockStatus;
  }

  let customerPartyId: string | null = null;
  if (raw.customerPartyId !== undefined && raw.customerPartyId !== '') {
    if (!isUlid(raw.customerPartyId)) {
      throw new DomainError('VALIDATION_ERROR', 'Invalid customerPartyId', 400, { field: 'customerPartyId' });
    }
    customerPartyId = raw.customerPartyId;
  }

  let rankingMode: PosRankingMode = 'LEGACY';
  if (raw.rankingMode !== undefined && raw.rankingMode !== '') {
    if (raw.rankingMode !== 'GLOBAL_V2') {
      throw new DomainError('VALIDATION_ERROR', 'rankingMode must be GLOBAL_V2 when specified', 400, {
        field: 'rankingMode',
      });
    }
    rankingMode = 'GLOBAL_V2';
  }

  let cursor: string | null = null;
  let rankedCursor: { score: number; id: string; fingerprint: string } | null = null;
  if (raw.cursor !== undefined && raw.cursor !== '') {
    const trimmed = raw.cursor.trim();
    if (trimmed.length > 120) {
      throw new DomainError('VALIDATION_ERROR', 'Invalid cursor', 400, { field: 'cursor' });
    }
    if (rankingMode === 'LEGACY') {
      if (!isUlid(trimmed)) {
        throw new DomainError('VALIDATION_ERROR', 'LEGACY cursor must be a valid ULID', 400, { field: 'cursor' });
      }
      cursor = trimmed;
    } else {
      const m = RANKED_POS_CURSOR_RE.exec(trimmed);
      if (!m) {
        throw new DomainError('VALIDATION_ERROR', 'Invalid GLOBAL_V2 ranked cursor', 400, { field: 'cursor' });
      }
      const score = Number(m[1]);
      if (!Number.isSafeInteger(score) || score < 0 || score > 1010) {
        throw new DomainError('VALIDATION_ERROR', 'Ranked cursor score out of range', 400, { field: 'cursor' });
      }
      cursor = trimmed;
      rankedCursor = { score, id: m[2], fingerprint: m[3] };
    }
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
    barcode,
    categoryId,
    brandId,
    stockStatus,
    customerPartyId,
    rankingMode,
    cursor,
    rankedCursor,
    limit,
  };
}

export interface ValidatedSaleDraftInput {
  label: string;
  customerName: string | null;
  itemCount: number;
  grandTotalMinor: number;
  cart: Record<string, unknown>;
  cartJson: string;
}

export interface ValidatedSaleDraftUpdateInput extends ValidatedSaleDraftInput {
  expectedVersion: number;
}

function validateOpaqueCart(value: unknown): { cart: Record<string, unknown>; cartJson: string } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new DomainError('VALIDATION_ERROR', 'cart must be a JSON object', 400, { field: 'cart' });
  }
  const seen = new WeakSet<object>();
  let nodes = 0;

  function walk(node: unknown, depth: number): void {
    nodes += 1;
    if (nodes > MAX_CART_NODES || depth > MAX_CART_DEPTH) {
      throw new DomainError('VALIDATION_ERROR', 'cart exceeds maximum allowed depth or node count', 400, {
        field: 'cart',
      });
    }
    if (node === null || typeof node === 'boolean') return;
    if (typeof node === 'string') {
      if (/^data:/i.test(node)) {
        throw new DomainError('VALIDATION_ERROR', 'cart cannot contain data: URI strings', 400, { field: 'cart' });
      }
      return;
    }
    if (typeof node === 'number') {
      if (!Number.isFinite(node)) {
        throw new DomainError('VALIDATION_ERROR', 'cart contains non-finite number', 400, { field: 'cart' });
      }
      return;
    }
    if (typeof node !== 'object' || seen.has(node)) {
      throw new DomainError('VALIDATION_ERROR', 'cart must be a pure acyclic JSON object', 400, { field: 'cart' });
    }
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        walk(node[i], depth + 1);
      }
      return;
    }
    for (const key of Object.keys(node as Record<string, unknown>)) {
      if (key === '__proto__' || key === 'prototype' || key === 'constructor') {
        throw new DomainError('VALIDATION_ERROR', `cart contains forbidden key: ${key}`, 400, { field: 'cart' });
      }
      walk((node as Record<string, unknown>)[key], depth + 1);
    }
  }

  walk(value, 0);
  const cartJson = JSON.stringify(value);
  if (cartJson.length > MAX_CART_JSON_LENGTH) {
    throw new DomainError('VALIDATION_ERROR', 'cart JSON exceeds maximum 120000 byte limit', 400, { field: 'cart' });
  }
  return { cart: JSON.parse(cartJson) as Record<string, unknown>, cartJson };
}

function validateSaleDraftCore(obj: Record<string, unknown>): ValidatedSaleDraftInput {
  if (typeof obj.label !== 'string') {
    throw new DomainError('VALIDATION_ERROR', 'label must be a string', 400, { field: 'label' });
  }
  if (!obj.label.trim() || obj.label.length > 80 || obj.label !== obj.label.trim()) {
    throw new DomainError('VALIDATION_ERROR', 'label must be trimmed and 1..80 characters', 400, { field: 'label' });
  }
  const label = obj.label;

  let customerName: string | null = null;
  if (obj.customerName !== null) {
    if (
      typeof obj.customerName !== 'string' ||
      obj.customerName.length > 120 ||
      obj.customerName !== obj.customerName.trim()
    ) {
      throw new DomainError('VALIDATION_ERROR', 'customerName must be null or trimmed string <= 120 chars', 400, {
        field: 'customerName',
      });
    }
    customerName = obj.customerName;
  }

  const itemCount = assertSafeInt(obj.itemCount, 'itemCount', 0, 500);
  const grandTotalMinor = assertSafeInt(obj.grandTotalMinor, 'grandTotalMinor', 0, MAX_MONEY_MINOR);
  const { cart, cartJson } = validateOpaqueCart(obj.cart);

  return { label, customerName, itemCount, grandTotalMinor, cart, cartJson };
}

export function validateSaleDraftCreateInput(raw: unknown): ValidatedSaleDraftInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, ['label', 'customerName', 'itemCount', 'grandTotalMinor', 'cart']);
  return validateSaleDraftCore(obj);
}

export function validateSaleDraftUpdateInput(raw: unknown): ValidatedSaleDraftUpdateInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, ['label', 'customerName', 'itemCount', 'grandTotalMinor', 'cart', 'expectedVersion']);
  const core = validateSaleDraftCore(obj);
  const expectedVersion = assertSafeInt(obj.expectedVersion, 'expectedVersion', 1, MAX_VERSION);
  return { ...core, expectedVersion };
}

export interface ValidatedSaleLineInput {
  productId: string;
  qtyMilli: number;
  unitId: string | null;
  unitPriceMinor: number | null;
  lineDiscountMinor: number;
  displayName: string | null;
  serialUnitIds: string[];
}

export interface ValidatedSalePaymentInput {
  accountCodeRaw: string;
  accountParsed: ParsedAccountCode;
  amountMinor: number;
}

export interface ValidatedSalePresentationInput {
  customerDisplayName: string | null;
  customerPhone: string | null;
  customerGuardianName: string | null;
  customerAddress: string | null;
  deliveryAddress: string | null;
  courierName: string | null;
  deliveryInstruction: string | null;
  paymentNote: string | null;
  customLabel1: string | null;
  customValue1: string | null;
  customLabel2: string | null;
  customValue2: string | null;
  customLabel3: string | null;
  customValue3: string | null;
}

export interface ValidatedSaleCreateInput {
  partyId: string | null;
  businessDate: string | null;
  dueDate: string | null;
  notes: string | null;
  discountMinor: number;
  applyRounding: boolean | null;
  overpaymentMode: OverpaymentMode | null;
  draftId: string | null;
  originMode: SaleOriginMode;
  originDeviceName: string | null;
  originDeviceCode: string | null;
  deviceCreatedAt: string | null;
  presentation: ValidatedSalePresentationInput | null;
  sourceQuotationId: string | null;
  lines: ValidatedSaleLineInput[];
  payments: ValidatedSalePaymentInput[];
  operationId: string | null;
}

function validatePresentation(raw: unknown): ValidatedSalePresentationInput | null {
  if (raw === undefined || raw === null) return null;
  const obj = assertRecord(raw, 'presentation must be an object or null');
  assertAllowedKeys(obj, [
    'customerDisplayName',
    'customerPhone',
    'customerGuardianName',
    'customerAddress',
    'deliveryAddress',
    'courierName',
    'deliveryInstruction',
    'paymentNote',
    'customLabel1',
    'customValue1',
    'customLabel2',
    'customValue2',
    'customLabel3',
    'customValue3',
  ]);
  return {
    customerDisplayName: assertOptionalNullableString(obj.customerDisplayName, 'presentation.customerDisplayName', 120),
    customerPhone: assertOptionalNullableString(obj.customerPhone, 'presentation.customerPhone', 40),
    customerGuardianName: assertOptionalNullableString(
      obj.customerGuardianName,
      'presentation.customerGuardianName',
      120,
    ),
    customerAddress: assertOptionalNullableString(obj.customerAddress, 'presentation.customerAddress', 300),
    deliveryAddress: assertOptionalNullableString(obj.deliveryAddress, 'presentation.deliveryAddress', 300),
    courierName: assertOptionalNullableString(obj.courierName, 'presentation.courierName', 120),
    deliveryInstruction: assertOptionalNullableString(obj.deliveryInstruction, 'presentation.deliveryInstruction', 300),
    paymentNote: assertOptionalNullableString(obj.paymentNote, 'presentation.paymentNote', 300),
    customLabel1: assertOptionalNullableString(obj.customLabel1, 'presentation.customLabel1', 80),
    customValue1: assertOptionalNullableString(obj.customValue1, 'presentation.customValue1', 160),
    customLabel2: assertOptionalNullableString(obj.customLabel2, 'presentation.customLabel2', 80),
    customValue2: assertOptionalNullableString(obj.customValue2, 'presentation.customValue2', 160),
    customLabel3: assertOptionalNullableString(obj.customLabel3, 'presentation.customLabel3', 80),
    customValue3: assertOptionalNullableString(obj.customValue3, 'presentation.customValue3', 160),
  };
}

export function validateSaleCreateInput(raw: unknown): ValidatedSaleCreateInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, [
    'partyId',
    'businessDate',
    'dueDate',
    'notes',
    'discountMinor',
    'applyRounding',
    'overpaymentMode',
    'draftId',
    'originMode',
    'originDeviceName',
    'originDeviceCode',
    'deviceCreatedAt',
    'presentation',
    'sourceQuotationId',
    'lines',
    'payments',
    'operationId',
  ]);

  let partyId: string | null = null;
  if (obj.partyId !== undefined && obj.partyId !== null) {
    if (typeof obj.partyId !== 'string' || !isUlid(obj.partyId)) {
      throw new DomainError('VALIDATION_ERROR', 'partyId must be a valid ULID or null', 400, { field: 'partyId' });
    }
    partyId = obj.partyId;
  }

  let businessDate: string | null = null;
  if (obj.businessDate !== undefined && obj.businessDate !== null) {
    if (typeof obj.businessDate !== 'string' || !isValidCalendarDate(obj.businessDate)) {
      throw new DomainError('VALIDATION_ERROR', 'businessDate must be a valid YYYY-MM-DD date', 400, {
        field: 'businessDate',
      });
    }
    businessDate = obj.businessDate;
  }

  let dueDate: string | null = null;
  if (obj.dueDate !== undefined && obj.dueDate !== null) {
    if (typeof obj.dueDate !== 'string' || !isValidCalendarDate(obj.dueDate)) {
      throw new DomainError('VALIDATION_ERROR', 'dueDate must be a valid YYYY-MM-DD date', 400, {
        field: 'dueDate',
      });
    }
    dueDate = obj.dueDate;
  }

  const notes = assertOptionalNullableString(obj.notes, 'notes', 500);
  const discountMinor =
    obj.discountMinor === undefined ? 0 : assertSafeInt(obj.discountMinor, 'discountMinor', 0, MAX_MONEY_MINOR);

  let applyRounding: boolean | null = null;
  if (obj.applyRounding !== undefined) {
    if (typeof obj.applyRounding !== 'boolean') {
      throw new DomainError('VALIDATION_ERROR', 'applyRounding must be a boolean', 400, { field: 'applyRounding' });
    }
    applyRounding = obj.applyRounding;
  }

  let overpaymentMode: OverpaymentMode | null = null;
  if (obj.overpaymentMode !== undefined && obj.overpaymentMode !== null) {
    if (typeof obj.overpaymentMode !== 'string' || !OVERPAYMENT_MODES.has(obj.overpaymentMode)) {
      throw new DomainError('VALIDATION_ERROR', 'overpaymentMode must be CHANGE or ADVANCE', 400, {
        field: 'overpaymentMode',
      });
    }
    overpaymentMode = obj.overpaymentMode as OverpaymentMode;
  }

  let draftId: string | null = null;
  if (obj.draftId !== undefined && obj.draftId !== null) {
    if (typeof obj.draftId !== 'string' || !isUlid(obj.draftId)) {
      throw new DomainError('VALIDATION_ERROR', 'draftId must be a valid ULID or null', 400, { field: 'draftId' });
    }
    draftId = obj.draftId;
  }

  let originMode: SaleOriginMode = 'ONLINE';
  if (obj.originMode !== undefined) {
    if (typeof obj.originMode !== 'string' || !SALE_ORIGINS.has(obj.originMode)) {
      throw new DomainError('VALIDATION_ERROR', 'originMode must be ONLINE or OFFLINE', 400, {
        field: 'originMode',
      });
    }
    originMode = obj.originMode as SaleOriginMode;
  }

  const originDeviceName = assertOptionalNullableString(obj.originDeviceName, 'originDeviceName', 100);
  const originDeviceCode = assertOptionalNullableString(obj.originDeviceCode, 'originDeviceCode', 64);

  let deviceCreatedAt: string | null = null;
  if (obj.deviceCreatedAt !== undefined && obj.deviceCreatedAt !== null) {
    if (
      typeof obj.deviceCreatedAt !== 'string' ||
      !ISO_TS_RE.test(obj.deviceCreatedAt) ||
      !Number.isFinite(Date.parse(obj.deviceCreatedAt))
    ) {
      throw new DomainError('VALIDATION_ERROR', 'deviceCreatedAt must be a valid ISO-8601 timestamp', 400, {
        field: 'deviceCreatedAt',
      });
    }
    deviceCreatedAt = obj.deviceCreatedAt;
  }

  const presentation = validatePresentation(obj.presentation);

  let sourceQuotationId: string | null = null;
  if (obj.sourceQuotationId !== undefined && obj.sourceQuotationId !== null) {
    if (typeof obj.sourceQuotationId !== 'string' || !isUlid(obj.sourceQuotationId)) {
      throw new DomainError('VALIDATION_ERROR', 'sourceQuotationId must be a valid ULID or null', 400, {
        field: 'sourceQuotationId',
      });
    }
    sourceQuotationId = obj.sourceQuotationId;
  }

  if (!Array.isArray(obj.lines) || obj.lines.length === 0 || obj.lines.length > 200) {
    throw new DomainError('VALIDATION_ERROR', 'lines must be a non-empty array of 1..200 items', 400, {
      field: 'lines',
    });
  }

  const seenSaleSerialIds = new Set<string>();
  const lines: ValidatedSaleLineInput[] = obj.lines.map((entry, idx) => {
    const lineObj = assertRecord(entry, `lines[${idx}] must be an object`);
    assertAllowedKeys(lineObj, [
      'productId',
      'qtyMilli',
      'unitId',
      'unitPriceMinor',
      'lineDiscountMinor',
      'displayName',
      'serialUnitIds',
    ]);
    if (typeof lineObj.productId !== 'string' || !isUlid(lineObj.productId)) {
      throw new DomainError('VALIDATION_ERROR', `lines[${idx}].productId must be a valid ULID`, 400, {
        field: `lines[${idx}].productId`,
      });
    }
    const qtyMilli = assertSafeInt(lineObj.qtyMilli, `lines[${idx}].qtyMilli`, 1, MAX_QTY_MILLI);
    let unitId: string | null = null;
    if (lineObj.unitId !== undefined && lineObj.unitId !== null) {
      if (typeof lineObj.unitId !== 'string' || !isUlid(lineObj.unitId)) {
        throw new DomainError('VALIDATION_ERROR', `lines[${idx}].unitId must be a valid ULID or null`, 400, {
          field: `lines[${idx}].unitId`,
        });
      }
      unitId = lineObj.unitId;
    }
    let unitPriceMinor: number | null = null;
    if (lineObj.unitPriceMinor !== undefined && lineObj.unitPriceMinor !== null) {
      unitPriceMinor = assertSafeInt(lineObj.unitPriceMinor, `lines[${idx}].unitPriceMinor`, 0, MAX_MONEY_MINOR);
    }
    const lineDiscountMinor =
      lineObj.lineDiscountMinor === undefined
        ? 0
        : assertSafeInt(lineObj.lineDiscountMinor, `lines[${idx}].lineDiscountMinor`, 0, MAX_MONEY_MINOR);
    const displayName = assertOptionalNullableString(lineObj.displayName, `lines[${idx}].displayName`, 120);
    const serialUnitIds = validateUniqueSerialUnitIds(
      lineObj.serialUnitIds,
      `lines[${idx}].serialUnitIds`,
      seenSaleSerialIds,
    );
    return {
      productId: lineObj.productId,
      qtyMilli,
      unitId,
      unitPriceMinor,
      lineDiscountMinor,
      displayName,
      serialUnitIds,
    };
  });

  const rawPayments = obj.payments === undefined ? [] : obj.payments;
  if (!Array.isArray(rawPayments) || rawPayments.length > 20) {
    throw new DomainError('VALIDATION_ERROR', 'payments must be an array of 0..20 entries', 400, {
      field: 'payments',
    });
  }
  const payments: ValidatedSalePaymentInput[] = rawPayments.map((entry, idx) => {
    const payObj = assertRecord(entry, `payments[${idx}] must be an object`);
    assertAllowedKeys(payObj, ['accountCode', 'amountMinor']);
    const accountParsed = parseMoneyAccountCode(payObj.accountCode, `payments[${idx}].accountCode`);
    const amountMinor = assertSafeInt(payObj.amountMinor, `payments[${idx}].amountMinor`, 1, MAX_MONEY_MINOR);
    return {
      accountCodeRaw: String(payObj.accountCode).trim(),
      accountParsed,
      amountMinor,
    };
  });

  let operationId: string | null = null;
  if (obj.operationId !== undefined && obj.operationId !== null) {
    if (typeof obj.operationId !== 'string' || !isUlid(obj.operationId)) {
      throw new DomainError('VALIDATION_ERROR', 'operationId must be a valid ULID', 400, { field: 'operationId' });
    }
    operationId = obj.operationId;
  }

  return {
    partyId,
    businessDate,
    dueDate,
    notes,
    discountMinor,
    applyRounding,
    overpaymentMode,
    draftId,
    originMode,
    originDeviceName,
    originDeviceCode,
    deviceCreatedAt,
    presentation,
    sourceQuotationId,
    lines,
    payments,
    operationId,
  };
}

export interface ValidatedSalesListQuery {
  search: string | null;
  partyId: string | null;
  fromDate: string | null;
  toDate: string | null;
  unpaidOnly: boolean;
  origin: 'ALL' | SaleOriginMode;
  cursor: string | null;
  limit: number;
}

export function validateSalesListQuery(raw: Record<string, string | undefined>): ValidatedSalesListQuery {
  let search: string | null = null;
  if (raw.search !== undefined) {
    const trimmed = raw.search.trim();
    if (trimmed.length > 64) {
      throw new DomainError('VALIDATION_ERROR', 'search must be at most 64 characters', 400, { field: 'search' });
    }
    search = trimmed.length > 0 ? trimmed : null;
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
      throw new DomainError('VALIDATION_ERROR', 'Invalid fromDate', 400, { field: 'fromDate' });
    }
    fromDate = raw.fromDate;
  }

  let toDate: string | null = null;
  if (raw.toDate !== undefined && raw.toDate !== '') {
    if (!isValidCalendarDate(raw.toDate)) {
      throw new DomainError('VALIDATION_ERROR', 'Invalid toDate', 400, { field: 'toDate' });
    }
    toDate = raw.toDate;
  }

  if (fromDate && toDate && fromDate > toDate) {
    throw new DomainError('VALIDATION_ERROR', 'fromDate cannot be after toDate', 400, { field: 'fromDate' });
  }

  let unpaidOnly = false;
  if (raw.unpaidOnly !== undefined && raw.unpaidOnly !== '') {
    if (raw.unpaidOnly === 'true') unpaidOnly = true;
    else if (raw.unpaidOnly === 'false') unpaidOnly = false;
    else {
      throw new DomainError('VALIDATION_ERROR', 'unpaidOnly must be true or false', 400, { field: 'unpaidOnly' });
    }
  }

  let origin: 'ALL' | SaleOriginMode = 'ALL';
  if (raw.origin !== undefined && raw.origin !== '') {
    if (raw.origin !== 'ALL' && raw.origin !== 'ONLINE' && raw.origin !== 'OFFLINE') {
      throw new DomainError('VALIDATION_ERROR', 'origin must be ALL, ONLINE, or OFFLINE', 400, { field: 'origin' });
    }
    origin = raw.origin;
  }

  let cursor: string | null = null;
  if (raw.cursor !== undefined && raw.cursor !== '') {
    if (!isUlid(raw.cursor)) {
      throw new DomainError('VALIDATION_ERROR', 'cursor must be a valid ULID', 400, { field: 'cursor' });
    }
    cursor = raw.cursor;
  }

  let limit = 20;
  if (raw.limit !== undefined && raw.limit !== '') {
    if (!/^\d+$/.test(raw.limit)) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be an integer 1..200', 400, { field: 'limit' });
    }
    limit = Number(raw.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be between 1 and 200', 400, { field: 'limit' });
    }
  }

  return { search, partyId, fromDate, toDate, unpaidOnly, origin, cursor, limit };
}

export interface ValidatedSaleVoidInput {
  expectedVersion: number;
  reason: string;
}

export function validateSaleVoidInput(raw: unknown): ValidatedSaleVoidInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, ['expectedVersion', 'reason']);
  const expectedVersion = assertSafeInt(obj.expectedVersion, 'expectedVersion', 1, MAX_VERSION);
  const reason = assertRequiredTrimmedString(obj.reason, 'reason', 250);
  return { expectedVersion, reason };
}

export interface ValidatedSalesReturnLineInput {
  saleLineId: string;
  qty: number;
  serialUnitIds: string[];
}

export interface ValidatedSalesReturnCreateInput {
  saleId: string;
  businessDate: string | null;
  reason: SalesReturnReason;
  note: string | null;
  lines: ValidatedSalesReturnLineInput[];
  refundMinor: number;
  refundAccountParsed: ParsedAccountCode | null;
  operationId: string | null;
}

export function validateSalesReturnCreateInput(raw: unknown): ValidatedSalesReturnCreateInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, [
    'saleId',
    'businessDate',
    'reason',
    'note',
    'lines',
    'refundMinor',
    'refundAccountCode',
    'operationId',
  ]);

  if (typeof obj.saleId !== 'string' || !isUlid(obj.saleId)) {
    throw new DomainError('VALIDATION_ERROR', 'saleId must be a valid ULID', 400, { field: 'saleId' });
  }

  let businessDate: string | null = null;
  if (obj.businessDate !== undefined && obj.businessDate !== null) {
    if (typeof obj.businessDate !== 'string' || !isValidCalendarDate(obj.businessDate)) {
      throw new DomainError('VALIDATION_ERROR', 'businessDate must be a valid YYYY-MM-DD date', 400, {
        field: 'businessDate',
      });
    }
    businessDate = obj.businessDate;
  }

  if (typeof obj.reason !== 'string' || !RETURN_REASONS.has(obj.reason)) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'reason must be DAMAGED, WRONG_ITEM, CHANGED_MIND, EXTRA_QUANTITY, or OTHER',
      400,
      { field: 'reason' },
    );
  }
  const reason = obj.reason as SalesReturnReason;
  const note = assertOptionalNullableString(obj.note, 'note', 500);

  if (!Array.isArray(obj.lines) || obj.lines.length === 0 || obj.lines.length > 200) {
    throw new DomainError('VALIDATION_ERROR', 'lines must be a non-empty array of 1..200 items', 400, {
      field: 'lines',
    });
  }
  const seenLineIds = new Set<string>();
  const seenReturnSerialIds = new Set<string>();
  const lines: ValidatedSalesReturnLineInput[] = obj.lines.map((entry, idx) => {
    const lineObj = assertRecord(entry, `lines[${idx}] must be an object`);
    assertAllowedKeys(lineObj, ['saleLineId', 'qty', 'serialUnitIds']);
    if (typeof lineObj.saleLineId !== 'string' || !isUlid(lineObj.saleLineId)) {
      throw new DomainError('VALIDATION_ERROR', `lines[${idx}].saleLineId must be a valid ULID`, 400, {
        field: `lines[${idx}].saleLineId`,
      });
    }
    if (seenLineIds.has(lineObj.saleLineId)) {
      throw new DomainError('VALIDATION_ERROR', `Duplicate saleLineId: ${lineObj.saleLineId}`, 400, {
        field: `lines[${idx}].saleLineId`,
      });
    }
    seenLineIds.add(lineObj.saleLineId);
    const qty = assertSafeInt(lineObj.qty, `lines[${idx}].qty`, 1, MAX_QTY_MILLI);
    const serialUnitIds = validateUniqueSerialUnitIds(
      lineObj.serialUnitIds,
      `lines[${idx}].serialUnitIds`,
      seenReturnSerialIds,
    );
    return { saleLineId: lineObj.saleLineId, qty, serialUnitIds };
  });

  const refundMinor =
    obj.refundMinor === undefined ? 0 : assertSafeInt(obj.refundMinor, 'refundMinor', 0, MAX_MONEY_MINOR);
  let refundAccountParsed: ParsedAccountCode | null = null;
  if (refundMinor > 0) {
    if (obj.refundAccountCode === undefined || obj.refundAccountCode === null) {
      throw new DomainError('VALIDATION_ERROR', 'refundAccountCode is required when refundMinor > 0', 400, {
        field: 'refundAccountCode',
      });
    }
    refundAccountParsed = parseMoneyAccountCode(obj.refundAccountCode, 'refundAccountCode');
  } else if (obj.refundAccountCode !== undefined && obj.refundAccountCode !== null) {
    throw new DomainError('VALIDATION_ERROR', 'refundAccountCode must be omitted or null when refundMinor is 0', 400, {
      field: 'refundAccountCode',
    });
  }

  let operationId: string | null = null;
  if (obj.operationId !== undefined && obj.operationId !== null) {
    if (typeof obj.operationId !== 'string' || !isUlid(obj.operationId)) {
      throw new DomainError('VALIDATION_ERROR', 'operationId must be a valid ULID', 400, { field: 'operationId' });
    }
    operationId = obj.operationId;
  }

  return {
    saleId: obj.saleId,
    businessDate,
    reason,
    note,
    lines,
    refundMinor,
    refundAccountParsed,
    operationId,
  };
}

export interface ValidatedSalesReturnListQuery {
  cursor: string | null;
  limit: number;
}

export function validateSalesReturnListQuery(raw: Record<string, string | undefined>): ValidatedSalesReturnListQuery {
  let cursor: string | null = null;
  if (raw.cursor !== undefined && raw.cursor !== '') {
    if (!isUlid(raw.cursor)) {
      throw new DomainError('VALIDATION_ERROR', 'cursor must be a valid ULID', 400, { field: 'cursor' });
    }
    cursor = raw.cursor;
  }

  let limit = 20;
  if (raw.limit !== undefined && raw.limit !== '') {
    if (!/^\d+$/.test(raw.limit)) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be an integer 1..100', 400, { field: 'limit' });
    }
    limit = Number(raw.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be between 1 and 100', 400, { field: 'limit' });
    }
  }

  return { cursor, limit };
}

export function computeSaleAgeing(
  dueDate: string | null,
  businessDate: string,
  status: SaleStatus,
  dueMinor: number,
  todayDate: string,
): SaleAgeing {
  if (status === 'VOIDED' || dueMinor <= 0) return 'NOT_DUE';
  const anchor = dueDate ?? businessDate;
  const anchorMs = Date.parse(`${anchor}T00:00:00.000Z`);
  const todayMs = Date.parse(`${todayDate}T00:00:00.000Z`);
  const diffDays = Math.floor((todayMs - anchorMs) / 86_400_000);
  if (diffDays <= 0) return 'NOT_DUE';
  if (diffDays <= 30) return 'D1_30';
  if (diffDays <= 60) return 'D31_60';
  if (diffDays <= 90) return 'D61_90';
  return 'D90_PLUS';
}

/**
 * Deterministic proportional invoice-level discount allocation across lines.
 * Guarantees SUM(shares) === invoiceDiscountMinor and 0 <= share[i] <= lineTotals[i].
 */
export function prorateInvoiceDiscount(lineTotals: readonly number[], invoiceDiscountMinor: number): number[] {
  const shares = new Array<number>(lineTotals.length).fill(0);
  if (invoiceDiscountMinor <= 0 || lineTotals.length === 0) return shares;
  const sum = lineTotals.reduce((acc, v) => acc + v, 0);
  if (sum <= 0) return shares;

  let assigned = 0;
  const remainders: Array<{ idx: number; rem: bigint }> = [];
  const totalBig = BigInt(sum);
  const discBig = BigInt(invoiceDiscountMinor);

  for (let i = 0; i < lineTotals.length; i += 1) {
    const num = BigInt(lineTotals[i]) * discBig;
    const base = Number(num / totalBig);
    const clamped = Math.min(base, lineTotals[i]);
    shares[i] = clamped;
    assigned += clamped;
    remainders.push({ idx: i, rem: num % totalBig });
  }

  let left = invoiceDiscountMinor - assigned;
  remainders.sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.idx - b.idx));
  for (const r of remainders) {
    if (left <= 0) break;
    if (shares[r.idx] < lineTotals[r.idx]) {
      shares[r.idx] += 1;
      left -= 1;
    }
  }
  return shares;
}
