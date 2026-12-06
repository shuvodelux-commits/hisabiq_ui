import { ApiError } from './errors.ts';
import { requestJson } from './http.ts';
import type { ApiRequest } from './http.ts';
import { roundHalfUpDiv } from './sales-writes.ts';

/**
 * Phase 7A-2 (MOD-010) — Pure typed HTTP client, fail-closed decoders, RBAC predicates,
 * and BigInt compound multi-unit math for Connected Quotations.
 *
 * Matches worker/src/quotations/routes.ts, worker/src/domain/quotationValidation.ts,
 * and worker/src/tenant/quotationStore.ts 1:1. Zero React/DOM or preview-store imports.
 */

const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_MONEY_MINOR = 900_000_000_000;
const MAX_QTY_MILLI = 1_000_000_000_000;
const MAX_VERSION = 2_147_483_646;

export type ServerQuotationStoredStatus = 'DRAFT' | 'SENT' | 'ACCEPTED' | 'DECLINED' | 'CONVERTED';
export type ServerQuotationDisplayStatus = ServerQuotationStoredStatus | 'EXPIRED';
export type ServerQuotationStatusFilter = 'ALL' | ServerQuotationDisplayStatus;
export type ServerQuotationTransitionTarget = 'DRAFT' | 'SENT' | 'ACCEPTED' | 'DECLINED';
export type ServerQuotationConversionWarningCode =
  | 'PARTY_INACTIVE'
  | 'PARTY_MISSING'
  | 'PRODUCT_MISSING'
  | 'PRODUCT_INACTIVE'
  | 'UNIT_INVALID'
  | 'PRICE_CHANGED'
  | 'INSUFFICIENT_STOCK';
export type ServerQuotationPartyStatus = 'ACTIVE' | 'INACTIVE' | 'MISSING' | 'WALK_IN';
export type ServerQuotationPreviewProductStatus = 'ACTIVE' | 'INACTIVE' | 'MISSING';

const STORED_STATUS_SET = new Set<string>(['DRAFT', 'SENT', 'ACCEPTED', 'DECLINED', 'CONVERTED']);
const DISPLAY_STATUS_SET = new Set<string>(['DRAFT', 'SENT', 'ACCEPTED', 'DECLINED', 'CONVERTED', 'EXPIRED']);
const LIST_FILTER_STATUS_SET = new Set<string>(['ALL', 'DRAFT', 'SENT', 'ACCEPTED', 'DECLINED', 'CONVERTED', 'EXPIRED']);
const TRANSITION_TARGET_SET = new Set<string>(['DRAFT', 'SENT', 'ACCEPTED', 'DECLINED']);
const WARNING_CODE_SET = new Set<string>([
  'PARTY_INACTIVE',
  'PARTY_MISSING',
  'PRODUCT_MISSING',
  'PRODUCT_INACTIVE',
  'UNIT_INVALID',
  'PRICE_CHANGED',
  'INSUFFICIENT_STOCK',
]);
const PARTY_STATUS_SET = new Set<string>(['ACTIVE', 'INACTIVE', 'MISSING', 'WALK_IN']);
const PREVIEW_PRODUCT_STATUS_SET = new Set<string>(['ACTIVE', 'INACTIVE', 'MISSING']);

export interface ServerQuotationLine {
  id: string;
  lineNo: number;
  productId: string;
  productName: string;
  unitId: string | null;
  unitName: string;
  unitFactorMilli: number;
  qtyMilli: number;
  secondaryQtyMilli: number;
  baseQtyMilli: number;
  unitPriceMinor: number;
  lineDiscountMinor: number;
  lineTotalMinor: number;
  netAmountMinor: number;
  displayName: string | null;
}

export interface ServerQuotationListItem {
  id: string;
  number: string;
  businessDate: string;
  validUntil: string;
  partyId: string | null;
  customerName: string;
  customerPhone: string | null;
  subtotalMinor: number;
  discountMinor: number;
  grandTotalMinor: number;
  status: ServerQuotationStoredStatus;
  displayStatus: ServerQuotationDisplayStatus;
  itemCount: number;
  convertedSaleId: string | null;
  convertedSaleNumber: string | null;
  convertedAt: string | null;
  version: number;
  updatedAt: string;
}

export interface ServerQuotationDetail extends ServerQuotationListItem {
  note: string | null;
  lines: ServerQuotationLine[];
  createdById: string;
  createdByName: string | null;
  createdAt: string;
}

export interface ServerQuotationSummary {
  totalCount: number;
  openCount: number;
  acceptedCount: number;
  convertedCount: number;
  quotedValueMinor: number;
}

export interface ServerQuotationListResult {
  items: ServerQuotationListItem[];
  nextCursor: string | null;
  summary: ServerQuotationSummary;
}

export interface ServerQuotationConversionWarning {
  code: ServerQuotationConversionWarningCode;
  message: string;
  lineId?: string;
  productId?: string;
}

export interface ServerQuotationConversionPreviewLine {
  lineId: string;
  productId: string;
  productName: string;
  displayName: string | null;
  unitId: string | null;
  unitName: string;
  unitFactorMilli: number;
  qtyMilli: number;
  secondaryQtyMilli: number;
  baseQtyMilli: number;
  quotedUnitPriceMinor: number;
  currentUnitPriceMinor: number | null;
  lineDiscountMinor: number;
  lineTotalMinor: number;
  netAmountMinor: number;
  availableStockMilli: number;
  productStatus: ServerQuotationPreviewProductStatus;
  unitValid: boolean;
  priceChanged: boolean;
  insufficientStock: boolean;
}

export interface ServerQuotationConversionPreview {
  quotation: ServerQuotationDetail;
  partyStatus: ServerQuotationPartyStatus;
  canConvert: boolean;
  warnings: ServerQuotationConversionWarning[];
  lines: ServerQuotationConversionPreviewLine[];
}

export interface QuotationListQuery {
  search?: string;
  status?: ServerQuotationStatusFilter;
  partyId?: string;
  fromDate?: string;
  toDate?: string;
  cursor?: string;
  limit?: number;
}

export interface QuotationLineWriteInput {
  productId: string;
  unitId?: string | null;
  qtyMilli: number;
  secondaryQtyMilli?: number;
  unitPriceMinor?: number | null;
  lineDiscountMinor?: number;
  displayName?: string | null;
}

export interface QuotationCreateInput {
  partyId?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  businessDate?: string | null;
  validUntil?: string | null;
  discountMinor?: number;
  note?: string | null;
  lines: QuotationLineWriteInput[];
}

export interface QuotationUpdateInput extends QuotationCreateInput {
  expectedVersion: number;
}

export interface QuotationStatusInput {
  status: ServerQuotationTransitionTarget;
  expectedVersion: number;
}

export interface QuotationDuplicateInput {
  businessDate?: string | null;
  validUntil?: string | null;
}

export interface QuotationDeleteReceipt {
  deleted: true;
  id: string;
  recycleEntryId: string;
}

// --- RBAC Predicates (Locked Decision A4 — never check roleName === 'owner') ---

export function canViewQuotations(permissions: readonly string[]): boolean {
  return permissions.includes('sale.invoice.view');
}

export function canManageQuotations(permissions: readonly string[]): boolean {
  return permissions.includes('sale.invoice.create');
}

export function canConvertQuotationToPos(permissions: readonly string[]): boolean {
  return permissions.includes('sale.invoice.create') && permissions.includes('sale.invoice.view');
}

export function canViewQuotationCustomerPhone(permissions: readonly string[]): boolean {
  return permissions.includes('party.customer.view');
}

export function canViewCatalogUnitProfiles(permissions: readonly string[]): boolean {
  return permissions.includes('catalog.product.view');
}

// --- BigInt Compound Multi-Unit Preview Math (matches worker/src/domain/quotationValidation.ts) ---

export function computeQuotationLinePreview(input: {
  qtyMilli: number;
  secondaryQtyMilli: number;
  unitFactorMilli: number;
  unitPriceMinor: number;
  lineDiscountMinor: number;
}): {
  baseQtyMilli: number;
  lineTotalMinor: number;
  netAmountMinor: number;
  error: string | null;
} {
  if (!Number.isSafeInteger(input.qtyMilli) || input.qtyMilli < 1 || input.qtyMilli > MAX_QTY_MILLI) {
    return { baseQtyMilli: 0, lineTotalMinor: 0, netAmountMinor: 0, error: 'Quantity must be greater than 0.' };
  }
  if (!Number.isSafeInteger(input.unitFactorMilli) || input.unitFactorMilli < 1) {
    return { baseQtyMilli: 0, lineTotalMinor: 0, netAmountMinor: 0, error: 'Unit conversion factor is invalid.' };
  }
  if (
    !Number.isSafeInteger(input.secondaryQtyMilli) ||
    input.secondaryQtyMilli < 0 ||
    input.secondaryQtyMilli > MAX_QTY_MILLI
  ) {
    return { baseQtyMilli: 0, lineTotalMinor: 0, netAmountMinor: 0, error: 'Secondary quantity is invalid.' };
  }
  if (
    input.secondaryQtyMilli > 0 &&
    (input.unitFactorMilli <= 1000 || input.secondaryQtyMilli >= input.unitFactorMilli)
  ) {
    return {
      baseQtyMilli: 0,
      lineTotalMinor: 0,
      netAmountMinor: 0,
      error: 'Small-unit quantity must be strictly less than the unit conversion factor.',
    };
  }
  if (
    !Number.isSafeInteger(input.unitPriceMinor) ||
    input.unitPriceMinor < 0 ||
    input.unitPriceMinor > MAX_MONEY_MINOR
  ) {
    return { baseQtyMilli: 0, lineTotalMinor: 0, netAmountMinor: 0, error: 'Unit price is out of range.' };
  }
  if (
    !Number.isSafeInteger(input.lineDiscountMinor) ||
    input.lineDiscountMinor < 0 ||
    input.lineDiscountMinor > MAX_MONEY_MINOR
  ) {
    return { baseQtyMilli: 0, lineTotalMinor: 0, netAmountMinor: 0, error: 'Line discount is out of range.' };
  }

  const primaryBaseBig = roundHalfUpDiv(BigInt(input.qtyMilli) * BigInt(input.unitFactorMilli), 1000n);
  const baseQtyBig = BigInt(primaryBaseBig) + BigInt(input.secondaryQtyMilli);
  if (baseQtyBig <= 0n || baseQtyBig > BigInt(MAX_QTY_MILLI)) {
    return { baseQtyMilli: 0, lineTotalMinor: 0, netAmountMinor: 0, error: 'Converted base quantity is out of range.' };
  }
  const baseQtyMilli = Number(baseQtyBig);

  const numerator =
    BigInt(input.qtyMilli) * BigInt(input.unitFactorMilli) * BigInt(input.unitPriceMinor) +
    BigInt(input.secondaryQtyMilli) * 1000n * BigInt(input.unitPriceMinor);
  const denominator = 1000n * BigInt(input.unitFactorMilli);
  const lineTotalMinor = roundHalfUpDiv(numerator, denominator);
  if (!Number.isSafeInteger(lineTotalMinor) || lineTotalMinor < 0 || lineTotalMinor > MAX_MONEY_MINOR) {
    return {
      baseQtyMilli,
      lineTotalMinor: 0,
      netAmountMinor: 0,
      error: 'Line total exceeds safe monetary limit.',
    };
  }
  if (input.lineDiscountMinor > lineTotalMinor) {
    return {
      baseQtyMilli,
      lineTotalMinor,
      netAmountMinor: 0,
      error: 'Line discount cannot exceed line total.',
    };
  }

  return {
    baseQtyMilli,
    lineTotalMinor,
    netAmountMinor: lineTotalMinor - input.lineDiscountMinor,
    error: null,
  };
}

export function computeQuotationTotalsPreview(
  lines: ReadonlyArray<{ netAmountMinor: number }>,
  discountMinor: number,
): {
  subtotalMinor: number;
  discountMinor: number;
  grandTotalMinor: number;
} {
  let subtotalMinor = 0;
  for (const line of lines) {
    const net = Number.isSafeInteger(line.netAmountMinor) ? Math.max(0, line.netAmountMinor) : 0;
    subtotalMinor = Math.min(MAX_MONEY_MINOR, subtotalMinor + net);
  }
  const safeDiscount = Number.isSafeInteger(discountMinor) ? Math.max(0, Math.min(subtotalMinor, discountMinor)) : 0;
  return {
    subtotalMinor,
    discountMinor: safeDiscount,
    grandTotalMinor: subtotalMinor - safeDiscount,
  };
}

// --- Pure Conversion-Preview -> POS Cart Line Mapper ---

export interface MappedPosQuotationCartLine {
  productId: string;
  productName: string;
  displayName: string | null;
  unitId: string | null;
  unitName: string;
  unitFactorMilli: number;
  qtyMilli: number;
  unitPriceMinor: number;
  lineDiscountMinor: number;
  sellableOwnedQty: number;
  quotedUnitPriceMinor: number;
  currentUnitPriceMinor: number | null;
  priceChanged: boolean;
  compoundConverted: boolean;
  unitFallback: boolean;
  roundingDeltaMinor: number;
  discountClamped: boolean;
  blockedReason: 'PRODUCT_INACTIVE' | 'PRODUCT_MISSING' | null;
}

export function mapPreviewLineToPosCartLine(
  line: ServerQuotationConversionPreviewLine,
  baseUnitName?: string,
): MappedPosQuotationCartLine {
  if (line.productStatus === 'MISSING' || line.productStatus === 'INACTIVE') {
    return {
      productId: line.productId,
      productName: line.productName,
      displayName: line.displayName,
      unitId: null,
      unitName: line.unitName,
      unitFactorMilli: 1000,
      qtyMilli: line.baseQtyMilli,
      unitPriceMinor: line.quotedUnitPriceMinor,
      lineDiscountMinor: line.lineDiscountMinor,
      sellableOwnedQty: line.availableStockMilli,
      quotedUnitPriceMinor: line.quotedUnitPriceMinor,
      currentUnitPriceMinor: line.currentUnitPriceMinor,
      priceChanged: line.priceChanged,
      compoundConverted: false,
      unitFallback: false,
      roundingDeltaMinor: 0,
      discountClamped: false,
      blockedReason: line.productStatus === 'MISSING' ? 'PRODUCT_MISSING' : 'PRODUCT_INACTIVE',
    };
  }

  // Non-compound valid unit: preserve unitId + unitFactorMilli + quotedUnitPriceMinor 1:1
  if (line.secondaryQtyMilli === 0 && line.unitValid) {
    return {
      productId: line.productId,
      productName: line.productName,
      displayName: line.displayName,
      unitId: line.unitId,
      unitName: line.unitName,
      unitFactorMilli: line.unitFactorMilli,
      qtyMilli: line.qtyMilli,
      unitPriceMinor: line.quotedUnitPriceMinor,
      lineDiscountMinor: line.lineDiscountMinor,
      sellableOwnedQty: line.availableStockMilli,
      quotedUnitPriceMinor: line.quotedUnitPriceMinor,
      currentUnitPriceMinor: line.currentUnitPriceMinor,
      priceChanged: line.priceChanged,
      compoundConverted: false,
      unitFallback: false,
      roundingDeltaMinor: 0,
      discountClamped: false,
      blockedReason: null,
    };
  }

  // Compound line (secondaryQtyMilli > 0) or invalid unit (!unitValid) for active product:
  // Convert cleanly into base units because POST /api/v1/sales lines take a single unitId + qtyMilli.
  // Note: when !line.unitValid, server already sets currentUnitPriceMinor to the product's base-unit price.
  const effectiveBasePriceMinor = roundHalfUpDiv(
    BigInt(line.lineTotalMinor) * 1000n,
    BigInt(Math.max(1, line.baseQtyMilli)),
  );
  const recomputedLineTotalMinor = roundHalfUpDiv(
    BigInt(line.baseQtyMilli) * BigInt(effectiveBasePriceMinor),
    1000n,
  );
  const roundingDeltaMinor = recomputedLineTotalMinor - line.lineTotalMinor;
  const clampedLineDiscountMinor = Math.min(line.lineDiscountMinor, recomputedLineTotalMinor);
  const currentBasePriceMinor =
    line.currentUnitPriceMinor === null
      ? null
      : line.unitValid
        ? roundHalfUpDiv(
            BigInt(line.currentUnitPriceMinor) * 1000n,
            BigInt(Math.max(1, line.unitFactorMilli)),
          )
        : line.currentUnitPriceMinor;

  return {
    productId: line.productId,
    productName: line.productName,
    displayName: line.displayName,
    unitId: null,
    unitName: baseUnitName || (line.unitFactorMilli === 1000 ? line.unitName : 'Base unit'),
    unitFactorMilli: 1000,
    qtyMilli: line.baseQtyMilli,
    unitPriceMinor: effectiveBasePriceMinor,
    lineDiscountMinor: clampedLineDiscountMinor,
    sellableOwnedQty: line.availableStockMilli,
    quotedUnitPriceMinor: effectiveBasePriceMinor,
    currentUnitPriceMinor: currentBasePriceMinor,
    priceChanged: line.priceChanged,
    compoundConverted: line.secondaryQtyMilli > 0,
    unitFallback: !line.unitValid,
    roundingDeltaMinor,
    discountClamped: line.lineDiscountMinor > recomputedLineTotalMinor,
    blockedReason: null,
  };
}

// --- Strict Validation & Fail-Closed Runtime Decoders ---

function protocol(message = 'Quotation request or response could not be verified'): never {
  throw new ApiError('protocol', message);
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return x !== null && typeof x === 'object' && !Array.isArray(x);
}

function hasExactKeys(obj: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  return (
    required.every((k) => Object.prototype.hasOwnProperty.call(obj, k)) &&
    Object.keys(obj).every((k) => required.includes(k) || optional.includes(k))
  );
}

function isUlid(x: unknown): x is string {
  return typeof x === 'string' && ULID_RE.test(x);
}

function isNullableUlid(x: unknown): x is string | null {
  return x === null || isUlid(x);
}

function isCalendarDate(x: unknown): x is string {
  if (typeof x !== 'string' || !DATE_RE.test(x)) return false;
  const dt = new Date(`${x}T00:00:00.000Z`);
  return Number.isFinite(dt.getTime()) && dt.toISOString().slice(0, 10) === x;
}

function isSafeInt(x: unknown, min: number, max: number): x is number {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= min && x <= max;
}

function isNonEmptyStr(x: unknown): x is string {
  return typeof x === 'string' && x.trim().length > 0;
}

function isNullableStr(x: unknown): x is string | null {
  return x === null || typeof x === 'string';
}

const QUOTATION_LINE_KEYS = [
  'id',
  'lineNo',
  'productId',
  'productName',
  'unitId',
  'unitName',
  'unitFactorMilli',
  'qtyMilli',
  'secondaryQtyMilli',
  'baseQtyMilli',
  'unitPriceMinor',
  'lineDiscountMinor',
  'lineTotalMinor',
  'netAmountMinor',
  'displayName',
] as const;

const QUOTATION_LIST_ITEM_KEYS = [
  'id',
  'number',
  'businessDate',
  'validUntil',
  'partyId',
  'customerName',
  'customerPhone',
  'subtotalMinor',
  'discountMinor',
  'grandTotalMinor',
  'status',
  'displayStatus',
  'itemCount',
  'convertedSaleId',
  'convertedSaleNumber',
  'convertedAt',
  'version',
  'updatedAt',
] as const;

const QUOTATION_DETAIL_KEYS = [
  ...QUOTATION_LIST_ITEM_KEYS,
  'note',
  'lines',
  'createdById',
  'createdByName',
  'createdAt',
] as const;

const PREVIEW_LINE_KEYS = [
  'lineId',
  'productId',
  'productName',
  'displayName',
  'unitId',
  'unitName',
  'unitFactorMilli',
  'qtyMilli',
  'secondaryQtyMilli',
  'baseQtyMilli',
  'quotedUnitPriceMinor',
  'currentUnitPriceMinor',
  'lineDiscountMinor',
  'lineTotalMinor',
  'netAmountMinor',
  'availableStockMilli',
  'productStatus',
  'unitValid',
  'priceChanged',
  'insufficientStock',
] as const;

function decodeQuotationLine(raw: unknown): ServerQuotationLine {
  if (!isRecord(raw) || !hasExactKeys(raw, QUOTATION_LINE_KEYS)) {
    protocol('Invalid quotation line');
  }
  if (
    !isUlid(raw.id) ||
    !isSafeInt(raw.lineNo, 1, 1000) ||
    !isUlid(raw.productId) ||
    !isNonEmptyStr(raw.productName) ||
    !isNullableUlid(raw.unitId) ||
    !isNonEmptyStr(raw.unitName) ||
    !isSafeInt(raw.unitFactorMilli, 1, MAX_QTY_MILLI) ||
    !isSafeInt(raw.qtyMilli, 1, MAX_QTY_MILLI) ||
    !isSafeInt(raw.secondaryQtyMilli, 0, MAX_QTY_MILLI) ||
    !isSafeInt(raw.baseQtyMilli, 1, MAX_QTY_MILLI) ||
    !isSafeInt(raw.unitPriceMinor, 0, MAX_MONEY_MINOR) ||
    !isSafeInt(raw.lineDiscountMinor, 0, MAX_MONEY_MINOR) ||
    !isSafeInt(raw.lineTotalMinor, 0, MAX_MONEY_MINOR) ||
    !isSafeInt(raw.netAmountMinor, 0, MAX_MONEY_MINOR) ||
    !isNullableStr(raw.displayName)
  ) {
    protocol('Invalid quotation line fields');
  }
  return raw as unknown as ServerQuotationLine;
}

function decodeQuotationListItem(raw: unknown): ServerQuotationListItem {
  if (!isRecord(raw) || !hasExactKeys(raw, QUOTATION_LIST_ITEM_KEYS)) {
    protocol('Invalid quotation list entry');
  }
  if (
    !isUlid(raw.id) ||
    !isNonEmptyStr(raw.number) ||
    !isCalendarDate(raw.businessDate) ||
    !isCalendarDate(raw.validUntil) ||
    !isNullableUlid(raw.partyId) ||
    typeof raw.customerName !== 'string' ||
    !isNullableStr(raw.customerPhone) ||
    !isSafeInt(raw.subtotalMinor, 0, MAX_MONEY_MINOR) ||
    !isSafeInt(raw.discountMinor, 0, MAX_MONEY_MINOR) ||
    !isSafeInt(raw.grandTotalMinor, 0, MAX_MONEY_MINOR) ||
    typeof raw.status !== 'string' ||
    !STORED_STATUS_SET.has(raw.status) ||
    typeof raw.displayStatus !== 'string' ||
    !DISPLAY_STATUS_SET.has(raw.displayStatus) ||
    !isSafeInt(raw.itemCount, 0, 1000) ||
    !isNullableUlid(raw.convertedSaleId) ||
    !isNullableStr(raw.convertedSaleNumber) ||
    !isNullableStr(raw.convertedAt) ||
    !isSafeInt(raw.version, 1, MAX_VERSION) ||
    !isNonEmptyStr(raw.updatedAt)
  ) {
    protocol('Invalid quotation list item fields');
  }
  if (raw.validUntil < raw.businessDate) {
    protocol('Quotation validUntil precedes businessDate');
  }
  const hasConvId = raw.convertedSaleId !== null;
  const hasConvNum = raw.convertedSaleNumber !== null && raw.convertedSaleNumber.trim().length > 0;
  const hasConvAt = raw.convertedAt !== null && raw.convertedAt.trim().length > 0;
  if (hasConvId !== hasConvNum || hasConvId !== hasConvAt) {
    protocol('Mismatched convertedSale fields on quotation');
  }
  if (raw.status === 'CONVERTED' && !hasConvId) {
    protocol('Converted quotation missing convertedSaleId');
  }
  if (raw.status !== 'CONVERTED' && hasConvId) {
    protocol('Non-converted quotation has convertedSaleId');
  }
  return raw as unknown as ServerQuotationListItem;
}

function decodeQuotationDetailObject(raw: unknown): ServerQuotationDetail {
  if (!isRecord(raw) || !hasExactKeys(raw, QUOTATION_DETAIL_KEYS)) {
    protocol('Invalid quotation detail object');
  }
  const { note, lines, createdById, createdByName, createdAt, ...baseCandidate } = raw;
  decodeQuotationListItem(baseCandidate);
  if (
    !isNullableStr(note) ||
    !Array.isArray(lines) ||
    !isUlid(createdById) ||
    !isNullableStr(createdByName) ||
    !isNonEmptyStr(createdAt)
  ) {
    protocol('Invalid quotation detail fields');
  }
  const lineIds = new Set<string>();
  for (const line of lines) {
    const decodedLine = decodeQuotationLine(line);
    if (lineIds.has(decodedLine.id)) {
      protocol('Duplicate quotation line ID');
    }
    lineIds.add(decodedLine.id);
  }
  return raw as unknown as ServerQuotationDetail;
}

/**
 * GET /api/v1/quotations returns an unwrapped `{ items, nextCursor, summary }` payload.
 */
export function decodeQuotationList(raw: unknown): ServerQuotationListResult {
  if (!isRecord(raw) || !hasExactKeys(raw, ['items', 'nextCursor', 'summary'])) {
    protocol('Invalid quotation list response');
  }
  if (!Array.isArray(raw.items) || !isNullableUlid(raw.nextCursor)) {
    protocol('Invalid quotation list items or cursor');
  }
  const seenIds = new Set<string>();
  for (const entry of raw.items) {
    const item = decodeQuotationListItem(entry);
    if (seenIds.has(item.id)) {
      protocol('Duplicate quotation ID in list');
    }
    seenIds.add(item.id);
  }
  if (
    !isRecord(raw.summary) ||
    !hasExactKeys(raw.summary, ['totalCount', 'openCount', 'acceptedCount', 'convertedCount', 'quotedValueMinor']) ||
    !isSafeInt(raw.summary.totalCount, 0, Number.MAX_SAFE_INTEGER) ||
    !isSafeInt(raw.summary.openCount, 0, Number.MAX_SAFE_INTEGER) ||
    !isSafeInt(raw.summary.acceptedCount, 0, Number.MAX_SAFE_INTEGER) ||
    !isSafeInt(raw.summary.convertedCount, 0, Number.MAX_SAFE_INTEGER) ||
    !isSafeInt(raw.summary.quotedValueMinor, 0, Number.MAX_SAFE_INTEGER)
  ) {
    protocol('Invalid quotation list summary');
  }
  return raw as unknown as ServerQuotationListResult;
}

export function decodeQuotationDetailEnvelope(raw: unknown): { data: ServerQuotationDetail } {
  if (!isRecord(raw) || !hasExactKeys(raw, ['data'])) {
    protocol('Invalid quotation detail envelope');
  }
  decodeQuotationDetailObject(raw.data);
  return raw as unknown as { data: ServerQuotationDetail };
}

export function decodeQuotationDeleteEnvelope(
  raw: unknown,
  expectedId?: string,
): { data: QuotationDeleteReceipt } {
  if (!isRecord(raw) || !hasExactKeys(raw, ['data']) || !isRecord(raw.data)) {
    protocol('Invalid quotation delete envelope');
  }
  const d = raw.data;
  if (
    !hasExactKeys(d, ['deleted', 'id', 'recycleEntryId']) ||
    d.deleted !== true ||
    !isUlid(d.id) ||
    !isUlid(d.recycleEntryId) ||
    (expectedId !== undefined && d.id !== expectedId)
  ) {
    protocol('Invalid quotation delete receipt');
  }
  return raw as unknown as { data: QuotationDeleteReceipt };
}

export function decodeQuotationConversionPreviewEnvelope(
  raw: unknown,
): { data: ServerQuotationConversionPreview } {
  if (!isRecord(raw) || !hasExactKeys(raw, ['data']) || !isRecord(raw.data)) {
    protocol('Invalid conversion preview envelope');
  }
  const d = raw.data;
  if (
    !hasExactKeys(d, ['quotation', 'partyStatus', 'canConvert', 'warnings', 'lines']) ||
    typeof d.partyStatus !== 'string' ||
    !PARTY_STATUS_SET.has(d.partyStatus) ||
    typeof d.canConvert !== 'boolean' ||
    !Array.isArray(d.warnings) ||
    !Array.isArray(d.lines)
  ) {
    protocol('Invalid conversion preview fields');
  }
  decodeQuotationDetailObject(d.quotation);

  for (const w of d.warnings) {
    if (
      !isRecord(w) ||
      !hasExactKeys(w, ['code', 'message'], ['lineId', 'productId']) ||
      typeof w.code !== 'string' ||
      !WARNING_CODE_SET.has(w.code) ||
      !isNonEmptyStr(w.message) ||
      (w.lineId !== undefined && !isUlid(w.lineId)) ||
      (w.productId !== undefined && !isUlid(w.productId))
    ) {
      protocol('Invalid conversion preview warning');
    }
  }

  const seenPreviewLineIds = new Set<string>();
  for (const l of d.lines) {
    if (
      !isRecord(l) ||
      !hasExactKeys(l, PREVIEW_LINE_KEYS) ||
      !isUlid(l.lineId) ||
      !isUlid(l.productId) ||
      !isNonEmptyStr(l.productName) ||
      !isNullableStr(l.displayName) ||
      !isNullableUlid(l.unitId) ||
      !isNonEmptyStr(l.unitName) ||
      !isSafeInt(l.unitFactorMilli, 1, MAX_QTY_MILLI) ||
      !isSafeInt(l.qtyMilli, 1, MAX_QTY_MILLI) ||
      !isSafeInt(l.secondaryQtyMilli, 0, MAX_QTY_MILLI) ||
      !isSafeInt(l.baseQtyMilli, 1, MAX_QTY_MILLI) ||
      !isSafeInt(l.quotedUnitPriceMinor, 0, MAX_MONEY_MINOR) ||
      !(l.currentUnitPriceMinor === null || isSafeInt(l.currentUnitPriceMinor, 0, MAX_MONEY_MINOR)) ||
      !isSafeInt(l.lineDiscountMinor, 0, MAX_MONEY_MINOR) ||
      !isSafeInt(l.lineTotalMinor, 0, MAX_MONEY_MINOR) ||
      !isSafeInt(l.netAmountMinor, 0, MAX_MONEY_MINOR) ||
      l.lineTotalMinor - l.lineDiscountMinor !== l.netAmountMinor ||
      !isSafeInt(l.availableStockMilli, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER) ||
      typeof l.productStatus !== 'string' ||
      !PREVIEW_PRODUCT_STATUS_SET.has(l.productStatus) ||
      typeof l.unitValid !== 'boolean' ||
      typeof l.priceChanged !== 'boolean' ||
      typeof l.insufficientStock !== 'boolean'
    ) {
      protocol('Invalid conversion preview line');
    }
    if (seenPreviewLineIds.has(l.lineId)) {
      protocol('Duplicate conversion preview line ID');
    }
    seenPreviewLineIds.add(l.lineId);
  }

  return raw as unknown as { data: ServerQuotationConversionPreview };
}

// --- Transport Helpers ---

function assertTokenAndTimeout(accessToken: string, timeoutMs: number): void {
  if (typeof accessToken !== 'string' || !accessToken.trim() || /\s/.test(accessToken)) {
    protocol('Invalid access token');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    protocol('Invalid timeout');
  }
}

async function sendJson<T>(
  method: ApiRequest['method'],
  path: ApiRequest['path'],
  accessToken: string,
  decode: (raw: unknown) => T,
  options: { body?: unknown; operationId?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  assertTokenAndTimeout(accessToken, timeoutMs);
  if (options.signal?.aborted) {
    throw new ApiError('network', 'Request was aborted');
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  const timer = globalThis.setTimeout(abort, timeoutMs);
  try {
    return await requestJson(
      {
        method,
        path,
        accessToken,
        ...(options.body !== undefined ? { body: options.body } : {}),
        ...(options.operationId !== undefined ? { operationId: options.operationId } : {}),
        signal: controller.signal,
      },
      decode,
    );
  } finally {
    globalThis.clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
  }
}

const ALLOWED_LIST_QUERY_KEYS = ['search', 'status', 'partyId', 'fromDate', 'toDate', 'cursor', 'limit'] as const;

function buildQuotationListPath(query: QuotationListQuery): ApiRequest['path'] {
  if (!isRecord(query) || Object.keys(query).some((k) => !ALLOWED_LIST_QUERY_KEYS.includes(k as (typeof ALLOWED_LIST_QUERY_KEYS)[number]))) {
    protocol('Invalid quotation list query');
  }
  const params = new URLSearchParams();
  if (query.search !== undefined) {
    const trimmed = typeof query.search === 'string' ? query.search.trim() : '';
    if (trimmed.length > 120) protocol('Search query too long');
    if (trimmed.length > 0) params.set('search', trimmed);
  }
  if (query.status !== undefined) {
    if (typeof query.status !== 'string' || !LIST_FILTER_STATUS_SET.has(query.status)) {
      protocol('Invalid quotation status filter');
    }
    params.set('status', query.status);
  }
  if (query.partyId !== undefined) {
    if (!isUlid(query.partyId)) protocol('Invalid partyId filter');
    params.set('partyId', query.partyId);
  }
  if (query.fromDate !== undefined) {
    if (!isCalendarDate(query.fromDate)) protocol('Invalid fromDate filter');
    params.set('fromDate', query.fromDate);
  }
  if (query.toDate !== undefined) {
    if (!isCalendarDate(query.toDate)) protocol('Invalid toDate filter');
    params.set('toDate', query.toDate);
  }
  if (query.fromDate && query.toDate && query.fromDate > query.toDate) {
    protocol('fromDate cannot be after toDate');
  }
  if (query.cursor !== undefined) {
    if (!isUlid(query.cursor)) protocol('Invalid cursor');
    params.set('cursor', query.cursor);
  }
  if (query.limit !== undefined) {
    if (!isSafeInt(query.limit, 1, 100)) protocol('Invalid limit');
    params.set('limit', String(query.limit));
  }
  const qs = params.toString();
  return (qs ? `/api/v1/quotations?${qs}` : '/api/v1/quotations') as ApiRequest['path'];
}

function buildQuotationWriteBody(input: QuotationCreateInput): Record<string, unknown> {
  let partyId: string | null = null;
  if (input.partyId !== undefined && input.partyId !== null) {
    if (!isUlid(input.partyId)) protocol('Invalid customer partyId');
    partyId = input.partyId;
  }
  const customerName = typeof input.customerName === 'string' ? input.customerName.trim() : '';
  if (customerName.length > 120) protocol('Customer name must be at most 120 characters');
  if (partyId === null && customerName.length === 0) {
    protocol('customerName is required when partyId is omitted');
  }
  const customerPhoneProvided = input.customerPhone !== undefined;
  const customerPhone = typeof input.customerPhone === 'string' ? input.customerPhone.trim() : '';
  if (customerPhone.length > 40) protocol('Customer phone must be at most 40 characters');

  if (input.businessDate !== undefined && input.businessDate !== null && !isCalendarDate(input.businessDate)) {
    protocol('Invalid quotation businessDate');
  }
  if (input.validUntil !== undefined && input.validUntil !== null && !isCalendarDate(input.validUntil)) {
    protocol('Invalid quotation validUntil');
  }
  if (input.businessDate && input.validUntil && input.validUntil < input.businessDate) {
    protocol('validUntil cannot be earlier than businessDate');
  }

  const discountMinor = input.discountMinor ?? 0;
  if (!isSafeInt(discountMinor, 0, MAX_MONEY_MINOR)) protocol('Invalid quotation discountMinor');

  const note = typeof input.note === 'string' ? input.note.trim() : '';
  if (note.length > 600) protocol('Quotation note must be at most 600 characters');

  if (!Array.isArray(input.lines) || input.lines.length < 1 || input.lines.length > 200) {
    protocol('Quotation requires 1..200 lines');
  }

  const lines = input.lines.map((line) => {
    if (!isUlid(line.productId)) protocol('Invalid quotation line productId');
    if (line.unitId !== undefined && line.unitId !== null && !isUlid(line.unitId)) {
      protocol('Invalid quotation line unitId');
    }
    if (!isSafeInt(line.qtyMilli, 1, MAX_QTY_MILLI)) protocol('Invalid quotation line qtyMilli');
    const secondaryQtyMilli = line.secondaryQtyMilli ?? 0;
    if (!isSafeInt(secondaryQtyMilli, 0, MAX_QTY_MILLI)) {
      protocol('Invalid quotation line secondaryQtyMilli');
    }
    if (line.unitPriceMinor !== undefined && line.unitPriceMinor !== null && !isSafeInt(line.unitPriceMinor, 0, MAX_MONEY_MINOR)) {
      protocol('Invalid quotation line unitPriceMinor');
    }
    const lineDiscountMinor = line.lineDiscountMinor ?? 0;
    if (!isSafeInt(lineDiscountMinor, 0, MAX_MONEY_MINOR)) {
      protocol('Invalid quotation line discount');
    }
    const displayName = typeof line.displayName === 'string' ? line.displayName.trim() : '';
    if (displayName.length > 120) protocol('Line displayName must be at most 120 characters');

    return {
      productId: line.productId,
      ...(line.unitId ? { unitId: line.unitId } : {}),
      qtyMilli: line.qtyMilli,
      ...(secondaryQtyMilli > 0 ? { secondaryQtyMilli } : {}),
      ...(line.unitPriceMinor !== undefined && line.unitPriceMinor !== null ? { unitPriceMinor: line.unitPriceMinor } : {}),
      ...(lineDiscountMinor > 0 ? { lineDiscountMinor } : {}),
      ...(displayName ? { displayName } : {}),
    };
  });

  return {
    partyId,
    ...(customerName ? { customerName } : {}),
    ...(customerPhoneProvided ? { customerPhone: customerPhone || null } : {}),
    ...(input.businessDate ? { businessDate: input.businessDate } : {}),
    ...(input.validUntil ? { validUntil: input.validUntil } : {}),
    discountMinor,
    ...(note ? { note } : {}),
    lines,
  };
}

// --- Public API Clients ---

export async function readQuotations(
  accessToken: string,
  query: QuotationListQuery = {},
  signal?: AbortSignal,
  timeoutMs = 12_000,
): Promise<ServerQuotationListResult> {
  return sendJson('GET', buildQuotationListPath(query), accessToken, decodeQuotationList, {
    signal,
    timeoutMs,
  });
}

export async function readQuotationDetail(
  accessToken: string,
  quotationId: string,
  signal?: AbortSignal,
  timeoutMs = 12_000,
): Promise<ServerQuotationDetail> {
  if (!isUlid(quotationId)) protocol('Invalid quotationId');
  const envelope = await sendJson(
    'GET',
    `/api/v1/quotations/${quotationId}` as ApiRequest['path'],
    accessToken,
    (raw) => {
      const decoded = decodeQuotationDetailEnvelope(raw);
      if (decoded.data.id !== quotationId) protocol('Quotation ID mismatch');
      return decoded;
    },
    { signal, timeoutMs },
  );
  return envelope.data;
}

export async function createQuotation(
  accessToken: string,
  input: QuotationCreateInput,
  operationId: string,
  signal?: AbortSignal,
  timeoutMs = 15_000,
): Promise<ServerQuotationDetail> {
  if (!isUlid(operationId)) protocol('Invalid quotation operationId');
  const body = buildQuotationWriteBody(input);
  const envelope = await sendJson('POST', '/api/v1/quotations', accessToken, decodeQuotationDetailEnvelope, {
    body,
    operationId,
    signal,
    timeoutMs,
  });
  return envelope.data;
}

export async function updateQuotation(
  accessToken: string,
  quotationId: string,
  input: QuotationUpdateInput,
  signal?: AbortSignal,
  timeoutMs = 15_000,
): Promise<ServerQuotationDetail> {
  if (!isUlid(quotationId)) protocol('Invalid quotationId');
  if (!isSafeInt(input.expectedVersion, 1, MAX_VERSION)) protocol('Invalid expectedVersion');
  const body = {
    ...buildQuotationWriteBody(input),
    expectedVersion: input.expectedVersion,
  };
  const envelope = await sendJson(
    'PUT',
    `/api/v1/quotations/${quotationId}` as ApiRequest['path'],
    accessToken,
    (raw) => {
      const decoded = decodeQuotationDetailEnvelope(raw);
      if (decoded.data.id !== quotationId) protocol('Updated quotation ID mismatch');
      return decoded;
    },
    { body, signal, timeoutMs },
  );
  return envelope.data;
}

export async function transitionQuotationStatus(
  accessToken: string,
  quotationId: string,
  input: QuotationStatusInput,
  signal?: AbortSignal,
  timeoutMs = 15_000,
): Promise<ServerQuotationDetail> {
  if (!isUlid(quotationId)) protocol('Invalid quotationId');
  if (typeof input.status !== 'string' || !TRANSITION_TARGET_SET.has(input.status)) {
    protocol('Invalid quotation status transition target');
  }
  if (!isSafeInt(input.expectedVersion, 1, MAX_VERSION)) protocol('Invalid expectedVersion');
  const envelope = await sendJson(
    'POST',
    `/api/v1/quotations/${quotationId}/status` as ApiRequest['path'],
    accessToken,
    (raw) => {
      const decoded = decodeQuotationDetailEnvelope(raw);
      if (decoded.data.id !== quotationId) protocol('Transitioned quotation ID mismatch');
      return decoded;
    },
    {
      body: { status: input.status, expectedVersion: input.expectedVersion },
      signal,
      timeoutMs,
    },
  );
  return envelope.data;
}

export async function duplicateQuotation(
  accessToken: string,
  quotationId: string,
  operationId: string,
  input: QuotationDuplicateInput = {},
  signal?: AbortSignal,
  timeoutMs = 15_000,
): Promise<ServerQuotationDetail> {
  if (!isUlid(quotationId)) protocol('Invalid quotationId');
  if (!isUlid(operationId)) protocol('Invalid duplicate operationId');
  if (input.businessDate !== undefined && input.businessDate !== null && !isCalendarDate(input.businessDate)) {
    protocol('Invalid duplicate businessDate');
  }
  if (input.validUntil !== undefined && input.validUntil !== null && !isCalendarDate(input.validUntil)) {
    protocol('Invalid duplicate validUntil');
  }
  if (input.businessDate && input.validUntil && input.validUntil < input.businessDate) {
    protocol('validUntil cannot be earlier than businessDate');
  }
  const body: Record<string, unknown> = {
    ...(input.businessDate ? { businessDate: input.businessDate } : {}),
    ...(input.validUntil ? { validUntil: input.validUntil } : {}),
  };
  const envelope = await sendJson(
    'POST',
    `/api/v1/quotations/${quotationId}/duplicate` as ApiRequest['path'],
    accessToken,
    decodeQuotationDetailEnvelope,
    { body, operationId, signal, timeoutMs },
  );
  return envelope.data;
}

export async function deleteQuotationDraft(
  accessToken: string,
  quotationId: string,
  signal?: AbortSignal,
  timeoutMs = 15_000,
): Promise<QuotationDeleteReceipt> {
  if (!isUlid(quotationId)) protocol('Invalid quotationId');
  const envelope = await sendJson(
    'DELETE',
    `/api/v1/quotations/${quotationId}` as ApiRequest['path'],
    accessToken,
    (raw) => decodeQuotationDeleteEnvelope(raw, quotationId),
    { signal, timeoutMs },
  );
  return envelope.data;
}

export async function readQuotationConversionPreview(
  accessToken: string,
  quotationId: string,
  signal?: AbortSignal,
  timeoutMs = 12_000,
): Promise<ServerQuotationConversionPreview> {
  if (!isUlid(quotationId)) protocol('Invalid quotationId');
  const envelope = await sendJson(
    'GET',
    `/api/v1/quotations/${quotationId}/conversion-preview` as ApiRequest['path'],
    accessToken,
    (raw) => {
      const decoded = decodeQuotationConversionPreviewEnvelope(raw);
      if (decoded.data.quotation.id !== quotationId) protocol('Conversion preview quotation ID mismatch');
      return decoded;
    },
    { signal, timeoutMs },
  );
  return envelope.data;
}
