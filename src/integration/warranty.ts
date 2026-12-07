import { ApiError } from './errors.ts';
import { requestJson } from './http.ts';
import type { ApiRequest } from './http.ts';

/**
 * Phase 7C-2 (MOD-013) — Pure typed HTTP client, fail-closed decoders, RBAC predicates,
 * and serial batch utilities for Connected Warranty & Serial Lifecycle.
 *
 * Matches worker/src/warranty/routes.ts, worker/src/domain/warrantyValidation.ts,
 * and worker/src/tenant/warrantyStore.ts 1:1. Zero React/DOM or preview-store imports.
 */

const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_MONEY_MINOR = 900_000_000_000;
const MAX_QTY_MILLI = 1_000_000_000_000;
const MAX_VERSION = 2_147_483_646;
// eslint-disable-next-line no-control-regex
const SINGLE_LINE_CONTROL_CHARS = /[\x00-\x1F\x7F]/;
// eslint-disable-next-line no-control-regex
const MULTILINE_CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;
const ACCOUNT_CODE_RE = /^(CASH|BANK|MFS):.+$/;

export type ServerSerialUnitStatus =
  | 'AVAILABLE'
  | 'SOLD'
  | 'LOANED'
  | 'IN_WARRANTY'
  | 'REPLACED'
  | 'RETURNED'
  | 'VOID';

export type ServerWarrantyClaimStatus = 'RECEIVED' | 'SENT_TO_SUPPLIER' | 'SETTLED' | 'REJECTED';
export type ServerWarrantyHandling = 'SHOP' | 'COURIER';
export type ServerWarrantyRoute = 'IN_HOUSE' | 'SUPPLIER' | 'MANUFACTURER';
export type ServerWarrantySettlement = 'REPAIR' | 'REPLACE' | 'REFUND' | 'REJECTED';
export type ServerWarrantyLoanerAction = 'ISSUE' | 'RETURN';

const SERIAL_UNIT_STATUS_SET = new Set<string>([
  'AVAILABLE',
  'SOLD',
  'LOANED',
  'IN_WARRANTY',
  'REPLACED',
  'RETURNED',
  'VOID',
]);
const WARRANTY_CLAIM_STATUS_SET = new Set<string>(['RECEIVED', 'SENT_TO_SUPPLIER', 'SETTLED', 'REJECTED']);
const HANDLING_SET = new Set<string>(['SHOP', 'COURIER']);
const ROUTE_SET = new Set<string>(['IN_HOUSE', 'SUPPLIER', 'MANUFACTURER']);
const SETTLEMENT_SET = new Set<string>(['REPAIR', 'REPLACE', 'REFUND', 'REJECTED']);
const PURCHASE_STATUS_SET = new Set<string>(['POSTED', 'VOIDED']);

export interface ServerSerialUnit {
  id: string;
  serialNo: string;
  productId: string;
  displayName: string;
  status: ServerSerialUnitStatus;
  receivedDate: string;
  soldDate: string | null;
  supplierName: string | null;
  vendorPartyId: string | null;
  vendorStockReceiptId: string | null;
  vendorLotId: string | null;
  customerName: string | null;
  invoiceNumber: string | null;
  customerWarrantyEnd: string | null;
  supplierWarrantyEnd: string | null;
  customerWarrantyLive: boolean;
  supplierWarrantyLive: boolean;
  purchaseId: string | null;
  purchaseLineId: string | null;
  lotId: string | null;
  saleId: string | null;
  saleLineId: string | null;
  loanedClaimId: string | null;
  replacedClaimId: string | null;
}

export interface ServerRecordPurchaseSerialsResult {
  purchaseLineId: string;
  purchaseId: string;
  productId: string;
  recorded: number;
  expected: number;
  remaining: number;
  units: ServerSerialUnit[];
}

export interface ServerSerialProgressLine {
  purchaseLineId: string;
  productId: string;
  displayName: string;
  qty: number;
  recorded: number;
  remaining: number;
  serials: ServerSerialUnit[];
}

export interface ServerPurchaseSerialProgress {
  purchaseId: string;
  purchaseNumber: string;
  businessDate: string;
  status: 'POSTED' | 'VOIDED';
  lines: ServerSerialProgressLine[];
}

export interface ServerAvailableSerialsList {
  productId: string;
  items: ServerSerialUnit[];
}

export interface ServerWarrantySerialLookupMatch {
  inventoryUnitId: string;
  serialNo: string;
  status: ServerSerialUnitStatus;
  productId: string;
  displayName: string;
  saleId: string;
  saleLineId: string | null;
  invoiceNumber: string;
  soldDate: string;
  customerPartyId: string | null;
  customerName: string;
  customerPhone: string | null;
  purchaseId: string | null;
  supplierPartyId: string | null;
  supplierName: string | null;
  customerWarrantyEnd: string | null;
  supplierWarrantyEnd: string | null;
  customerWarrantyLive: boolean;
  supplierWarrantyLive: boolean;
  activeClaimId: string | null;
  activeClaimNumber: string | null;
  activeClaimStatus: ServerWarrantyClaimStatus | null;
}

export interface ServerWarrantySaleLineLookupMatch {
  saleId: string;
  saleLineId: string;
  invoiceNumber: string;
  soldDate: string;
  productId: string;
  displayName: string;
  qtySold: number;
  customerPartyId: string | null;
  customerName: string;
  customerPhone: string | null;
  supplierPartyId: string | null;
  supplierName: string | null;
  customerWarrantyEnd: string | null;
  customerWarrantyLive: boolean;
  activeClaimId: string | null;
  activeClaimNumber: string | null;
  activeClaimStatus: ServerWarrantyClaimStatus | null;
}

export interface ServerWarrantyLookupResult {
  serialMatches: ServerWarrantySerialLookupMatch[];
  saleLineMatches: ServerWarrantySaleLineLookupMatch[];
}

export interface ServerWarrantyClaimEvent {
  id: string;
  fromStatus: ServerWarrantyClaimStatus | null;
  toStatus: ServerWarrantyClaimStatus;
  note: string | null;
  meta: Record<string, unknown>;
  actorId: string;
  actorName: string | null;
  createdAt: string;
}

export interface ServerWarrantyClaimListItem {
  id: string;
  number: string;
  status: ServerWarrantyClaimStatus;
  inventoryUnitId: string | null;
  serialNo: string | null;
  saleId: string;
  saleLineId: string | null;
  invoiceNumber: string;
  productId: string;
  productName: string;
  customerPartyId: string | null;
  customerName: string;
  customerPhone: string | null;
  supplierPartyId: string | null;
  supplierName: string | null;
  soldDate: string;
  claimDate: string;
  customerWarrantyEnd: string | null;
  supplierWarrantyEnd: string | null;
  customerWarrantyValid: boolean;
  supplierWarrantyValid: boolean;
  customerWarrantyLive: boolean;
  supplierWarrantyLive: boolean;
  issueDescription: string;
  handling: ServerWarrantyHandling;
  route: ServerWarrantyRoute;
  courierName: string | null;
  supplierRef: string | null;
  expectedDate: string | null;
  settlement: ServerWarrantySettlement | null;
  settlementNote: string | null;
  loanerUnitId: string | null;
  loanerSerialNo: string | null;
  loanerReturnedAt: string | null;
  replacementUnitId: string | null;
  replacementSerialNo: string | null;
  replacementLotId: string | null;
  replacementCostMinor: number | null;
  recoveryMinor: number;
  recoveryAccountCode: string | null;
  recoveryAccountName: string | null;
  refundMinor: number;
  refundAccountCode: string | null;
  refundAccountName: string | null;
  refundCreditMinor: number;
  settledAt: string | null;
  version: number;
  nextStatuses: ServerWarrantyClaimStatus[];
  createdAt: string;
  updatedAt: string;
}

export interface ServerWarrantyClaimDetail extends ServerWarrantyClaimListItem {
  replacementJournalEntryId: string | null;
  recoveryJournalEntryId: string | null;
  refundJournalEntryId: string | null;
  createdById: string;
  createdByName: string | null;
  events: ServerWarrantyClaimEvent[];
}

export interface ServerWarrantyClaimSummary {
  totalCount: number;
  openCount: number;
  receivedCount: number;
  sentToSupplierCount: number;
  settledCount: number;
  rejectedCount: number;
  activeLoanerCount: number;
}

export interface ServerWarrantyClaimListResult {
  items: ServerWarrantyClaimListItem[];
  nextCursor: string | null;
  summary: ServerWarrantyClaimSummary;
}

export interface RecordPurchaseSerialsInput {
  purchaseLineId: string;
  serials: string[];
}

export interface AvailableSerialsQuery {
  search?: string;
  limit?: number;
}

export interface WarrantyLookupQuery {
  serial?: string;
  phone?: string;
  invoiceNumber?: string;
}

export interface WarrantyListQuery {
  status?: 'ALL' | ServerWarrantyClaimStatus;
  openOnly?: boolean;
  search?: string;
  fromDate?: string;
  toDate?: string;
  cursor?: string;
  limit?: number;
}

export interface CreateWarrantyClaimInput {
  inventoryUnitId?: string | null;
  saleId?: string | null;
  saleLineId?: string | null;
  productId?: string | null;
  issueDescription: string;
  claimDate?: string | null;
  handling?: ServerWarrantyHandling;
  route?: ServerWarrantyRoute;
  courierName?: string | null;
  supplierPartyId?: string | null;
  supplierRef?: string | null;
  expectedDate?: string | null;
  loanerUnitId?: string | null;
}

export interface MoveWarrantyClaimInput {
  toStatus: ServerWarrantyClaimStatus;
  version: number;
  businessDate?: string | null;
  note?: string | null;
  handling?: ServerWarrantyHandling;
  route?: ServerWarrantyRoute;
  courierName?: string | null;
  supplierPartyId?: string | null;
  supplierRef?: string | null;
  expectedDate?: string | null;
  loanerAction?: ServerWarrantyLoanerAction | null;
  loanerUnitId?: string | null;
  settlement?: ServerWarrantySettlement | null;
  settlementNote?: string | null;
  replacementUnitId?: string | null;
  recoveryMinor?: number;
  recoveryAccountCode?: string | null;
  refundMinor?: number;
  refundAccountCode?: string | null;
  refundCreditMinor?: number;
}

// --- RBAC Permissions (matches worker/src/tenant/warrantyStore.ts) ---

export function canViewWarranty(permissions: readonly string[]): boolean {
  return permissions.includes('sale.invoice.view');
}

export function canManageWarranty(permissions: readonly string[]): boolean {
  return permissions.includes('sale.invoice.create');
}

export function canRefundWarranty(permissions: readonly string[]): boolean {
  return permissions.includes('sale.invoice.create') && permissions.includes('sale.return.create');
}

export function canViewWarrantyCosts(permissions: readonly string[]): boolean {
  return permissions.includes('inventory.cost.view');
}

export function canViewCustomerPhone(permissions: readonly string[]): boolean {
  return permissions.includes('party.customer.view');
}

export function canViewSerialProgress(permissions: readonly string[]): boolean {
  return permissions.includes('purchase.bill.view');
}

export function canRecordSerials(permissions: readonly string[]): boolean {
  return permissions.includes('purchase.bill.create');
}

export function canViewAvailableSerials(permissions: readonly string[]): boolean {
  return permissions.includes('sale.invoice.view') || permissions.includes('inventory.stock.view');
}

// --- Pure Serial Batch Helpers ---

export function normalizeSerialBatchKey(serial: string): string {
  return serial.normalize('NFC').trim().toLowerCase();
}

export function parseSerialBatchText(raw: string): string[] {
  return raw
    .split(/[\n,]+/g)
    .map((part) => part.normalize('NFC').trim())
    .filter((part) => part.length > 0);
}

export function findDuplicateSerials(serials: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates: string[] = [];
  const dupNorms = new Set<string>();
  for (const s of serials) {
    const clean = s.normalize('NFC').trim();
    if (!clean) continue;
    const norm = clean.toLowerCase();
    if (seen.has(norm)) {
      if (!dupNorms.has(norm)) {
        dupNorms.add(norm);
        duplicates.push(clean);
      }
    } else {
      seen.add(norm);
    }
  }
  return duplicates;
}

// --- Fail-Closed Guards & Exact Decoders ---

function protocol(message = 'Warranty response could not be verified'): never {
  throw new ApiError('protocol', message);
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return x !== null && typeof x === 'object' && !Array.isArray(x);
}

function exactKeys(x: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(x);
  if (actual.length !== keys.length) return false;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(x, key)) return false;
  }
  return true;
}

function isUlid(x: unknown): x is string {
  return typeof x === 'string' && ULID_RE.test(x);
}

function isNullableUlid(x: unknown): x is string | null {
  return x === null || isUlid(x);
}

function isCalendarDate(x: unknown): x is string {
  if (typeof x !== 'string' || !DATE_RE.test(x)) return false;
  const parsed = new Date(`${x}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === x;
}

function isNullableDate(x: unknown): x is string | null {
  return x === null || isCalendarDate(x);
}

function isNonEmptyString(x: unknown): x is string {
  return typeof x === 'string' && x.trim().length > 0;
}

function isNullableString(x: unknown): x is string | null {
  return x === null || typeof x === 'string';
}

function isSafeInt(x: unknown, min: number, max = Number.MAX_SAFE_INTEGER): x is number {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= min && x <= max;
}

function isNullableMoney(x: unknown): x is number | null {
  return x === null || isSafeInt(x, 0, MAX_MONEY_MINOR);
}

function assertBearerAndTimeout(accessToken: string, timeoutMs: number): void {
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
  assertBearerAndTimeout(accessToken, timeoutMs);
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

const SERIAL_UNIT_KEYS = [
  'id',
  'serialNo',
  'productId',
  'displayName',
  'status',
  'receivedDate',
  'soldDate',
  'supplierName',
  'vendorPartyId',
  'vendorStockReceiptId',
  'vendorLotId',
  'customerName',
  'invoiceNumber',
  'customerWarrantyEnd',
  'supplierWarrantyEnd',
  'customerWarrantyLive',
  'supplierWarrantyLive',
  'purchaseId',
  'purchaseLineId',
  'lotId',
  'saleId',
  'saleLineId',
  'loanedClaimId',
  'replacedClaimId',
] as const;

function decodeSerialUnit(raw: unknown, label: string): ServerSerialUnit {
  if (
    !isRecord(raw) ||
    !exactKeys(raw, SERIAL_UNIT_KEYS) ||
    !isUlid(raw.id) ||
    !isNonEmptyString(raw.serialNo) ||
    !isUlid(raw.productId) ||
    !isNonEmptyString(raw.displayName) ||
    typeof raw.status !== 'string' ||
    !SERIAL_UNIT_STATUS_SET.has(raw.status) ||
    !isCalendarDate(raw.receivedDate) ||
    !isNullableDate(raw.soldDate) ||
    !isNullableString(raw.supplierName) ||
    !isNullableUlid(raw.vendorPartyId) ||
    !isNullableUlid(raw.vendorStockReceiptId) ||
    !isNullableUlid(raw.vendorLotId) ||
    !isNullableString(raw.customerName) ||
    !isNullableString(raw.invoiceNumber) ||
    !isNullableDate(raw.customerWarrantyEnd) ||
    !isNullableDate(raw.supplierWarrantyEnd) ||
    typeof raw.customerWarrantyLive !== 'boolean' ||
    typeof raw.supplierWarrantyLive !== 'boolean' ||
    !isNullableUlid(raw.purchaseId) ||
    !isNullableUlid(raw.purchaseLineId) ||
    !isNullableUlid(raw.lotId) ||
    !isNullableUlid(raw.saleId) ||
    !isNullableUlid(raw.saleLineId) ||
    !isNullableUlid(raw.loanedClaimId) ||
    !isNullableUlid(raw.replacedClaimId)
  ) {
    protocol(`Invalid serial unit in ${label}`);
  }
  return raw as unknown as ServerSerialUnit;
}

const RECORD_SERIALS_KEYS = [
  'purchaseLineId',
  'purchaseId',
  'productId',
  'recorded',
  'expected',
  'remaining',
  'units',
] as const;

export function decodeRecordPurchaseSerialsEnvelope(raw: unknown): { data: ServerRecordPurchaseSerialsResult } {
  if (!isRecord(raw) || !exactKeys(raw, ['data']) || !isRecord(raw.data)) {
    protocol('Invalid serial recording envelope');
  }
  const d = raw.data;
  if (
    !exactKeys(d, RECORD_SERIALS_KEYS) ||
    !isUlid(d.purchaseLineId) ||
    !isUlid(d.purchaseId) ||
    !isUlid(d.productId) ||
    !isSafeInt(d.recorded, 0, MAX_QTY_MILLI) ||
    !isSafeInt(d.expected, 0, MAX_QTY_MILLI) ||
    !isSafeInt(d.remaining, 0, MAX_QTY_MILLI) ||
    !Array.isArray(d.units)
  ) {
    protocol('Invalid serial recording payload');
  }
  const units = d.units.map((u, idx) => decodeSerialUnit(u, `units[${idx}]`));
  return {
    data: {
      purchaseLineId: d.purchaseLineId,
      purchaseId: d.purchaseId,
      productId: d.productId,
      recorded: d.recorded,
      expected: d.expected,
      remaining: d.remaining,
      units,
    },
  };
}

const PROGRESS_LINE_KEYS = [
  'purchaseLineId',
  'productId',
  'displayName',
  'qty',
  'recorded',
  'remaining',
  'serials',
] as const;

const PURCHASE_PROGRESS_KEYS = ['purchaseId', 'purchaseNumber', 'businessDate', 'status', 'lines'] as const;

export function decodePurchaseSerialProgressEnvelope(raw: unknown): { data: ServerPurchaseSerialProgress } {
  if (!isRecord(raw) || !exactKeys(raw, ['data']) || !isRecord(raw.data)) {
    protocol('Invalid purchase serial progress envelope');
  }
  const d = raw.data;
  if (
    !exactKeys(d, PURCHASE_PROGRESS_KEYS) ||
    !isUlid(d.purchaseId) ||
    !isNonEmptyString(d.purchaseNumber) ||
    !isCalendarDate(d.businessDate) ||
    typeof d.status !== 'string' ||
    !PURCHASE_STATUS_SET.has(d.status) ||
    !Array.isArray(d.lines)
  ) {
    protocol('Invalid purchase serial progress payload');
  }
  const lines = d.lines.map((line, lIdx) => {
    if (
      !isRecord(line) ||
      !exactKeys(line, PROGRESS_LINE_KEYS) ||
      !isUlid(line.purchaseLineId) ||
      !isUlid(line.productId) ||
      !isNonEmptyString(line.displayName) ||
      !isSafeInt(line.qty, 0, MAX_QTY_MILLI) ||
      !isSafeInt(line.recorded, 0, MAX_QTY_MILLI) ||
      !isSafeInt(line.remaining, 0, MAX_QTY_MILLI) ||
      !Array.isArray(line.serials)
    ) {
      protocol(`Invalid serial progress line at index ${lIdx}`);
    }
    return {
      purchaseLineId: line.purchaseLineId,
      productId: line.productId,
      displayName: line.displayName,
      qty: line.qty,
      recorded: line.recorded,
      remaining: line.remaining,
      serials: line.serials.map((s, sIdx) => decodeSerialUnit(s, `lines[${lIdx}].serials[${sIdx}]`)),
    };
  });

  return {
    data: {
      purchaseId: d.purchaseId,
      purchaseNumber: d.purchaseNumber,
      businessDate: d.businessDate,
      status: d.status as 'POSTED' | 'VOIDED',
      lines,
    },
  };
}

export function decodeAvailableSerialsEnvelope(raw: unknown): { data: ServerAvailableSerialsList } {
  if (!isRecord(raw) || !exactKeys(raw, ['data']) || !isRecord(raw.data)) {
    protocol('Invalid available serials envelope');
  }
  const d = raw.data;
  if (!exactKeys(d, ['productId', 'items']) || !isUlid(d.productId) || !Array.isArray(d.items)) {
    protocol('Invalid available serials payload');
  }
  return {
    data: {
      productId: d.productId,
      items: d.items.map((item, idx) => decodeSerialUnit(item, `items[${idx}]`)),
    },
  };
}

const SERIAL_LOOKUP_MATCH_KEYS = [
  'inventoryUnitId',
  'serialNo',
  'status',
  'productId',
  'displayName',
  'saleId',
  'saleLineId',
  'invoiceNumber',
  'soldDate',
  'customerPartyId',
  'customerName',
  'customerPhone',
  'purchaseId',
  'supplierPartyId',
  'supplierName',
  'customerWarrantyEnd',
  'supplierWarrantyEnd',
  'customerWarrantyLive',
  'supplierWarrantyLive',
  'activeClaimId',
  'activeClaimNumber',
  'activeClaimStatus',
] as const;

const SALE_LINE_LOOKUP_MATCH_KEYS = [
  'saleId',
  'saleLineId',
  'invoiceNumber',
  'soldDate',
  'productId',
  'displayName',
  'qtySold',
  'customerPartyId',
  'customerName',
  'customerPhone',
  'supplierPartyId',
  'supplierName',
  'customerWarrantyEnd',
  'customerWarrantyLive',
  'activeClaimId',
  'activeClaimNumber',
  'activeClaimStatus',
] as const;

export function decodeWarrantyLookupEnvelope(raw: unknown): { data: ServerWarrantyLookupResult } {
  if (!isRecord(raw) || !exactKeys(raw, ['data']) || !isRecord(raw.data)) {
    protocol('Invalid warranty lookup envelope');
  }
  const d = raw.data;
  if (
    !exactKeys(d, ['serialMatches', 'saleLineMatches']) ||
    !Array.isArray(d.serialMatches) ||
    !Array.isArray(d.saleLineMatches)
  ) {
    protocol('Invalid warranty lookup payload');
  }
  const serialMatches = d.serialMatches.map((m, idx) => {
    if (
      !isRecord(m) ||
      !exactKeys(m, SERIAL_LOOKUP_MATCH_KEYS) ||
      !isUlid(m.inventoryUnitId) ||
      !isNonEmptyString(m.serialNo) ||
      typeof m.status !== 'string' ||
      !SERIAL_UNIT_STATUS_SET.has(m.status) ||
      !isUlid(m.productId) ||
      !isNonEmptyString(m.displayName) ||
      !isUlid(m.saleId) ||
      !isNullableUlid(m.saleLineId) ||
      !isNonEmptyString(m.invoiceNumber) ||
      !isCalendarDate(m.soldDate) ||
      !isNullableUlid(m.customerPartyId) ||
      !isNonEmptyString(m.customerName) ||
      !isNullableString(m.customerPhone) ||
      !isNullableUlid(m.purchaseId) ||
      !isNullableUlid(m.supplierPartyId) ||
      !isNullableString(m.supplierName) ||
      !isNullableDate(m.customerWarrantyEnd) ||
      !isNullableDate(m.supplierWarrantyEnd) ||
      typeof m.customerWarrantyLive !== 'boolean' ||
      typeof m.supplierWarrantyLive !== 'boolean' ||
      !isNullableUlid(m.activeClaimId) ||
      !isNullableString(m.activeClaimNumber) ||
      !(m.activeClaimStatus === null || (typeof m.activeClaimStatus === 'string' && WARRANTY_CLAIM_STATUS_SET.has(m.activeClaimStatus)))
    ) {
      protocol(`Invalid warranty serial match at index ${idx}`);
    }
    return m as unknown as ServerWarrantySerialLookupMatch;
  });

  const saleLineMatches = d.saleLineMatches.map((m, idx) => {
    if (
      !isRecord(m) ||
      !exactKeys(m, SALE_LINE_LOOKUP_MATCH_KEYS) ||
      !isUlid(m.saleId) ||
      !isUlid(m.saleLineId) ||
      !isNonEmptyString(m.invoiceNumber) ||
      !isCalendarDate(m.soldDate) ||
      !isUlid(m.productId) ||
      !isNonEmptyString(m.displayName) ||
      !isSafeInt(m.qtySold, 1, MAX_QTY_MILLI) ||
      !isNullableUlid(m.customerPartyId) ||
      !isNonEmptyString(m.customerName) ||
      !isNullableString(m.customerPhone) ||
      !isNullableUlid(m.supplierPartyId) ||
      !isNullableString(m.supplierName) ||
      !isNullableDate(m.customerWarrantyEnd) ||
      typeof m.customerWarrantyLive !== 'boolean' ||
      !isNullableUlid(m.activeClaimId) ||
      !isNullableString(m.activeClaimNumber) ||
      !(m.activeClaimStatus === null || (typeof m.activeClaimStatus === 'string' && WARRANTY_CLAIM_STATUS_SET.has(m.activeClaimStatus)))
    ) {
      protocol(`Invalid warranty sale line match at index ${idx}`);
    }
    return m as unknown as ServerWarrantySaleLineLookupMatch;
  });

  return {
    data: {
      serialMatches,
      saleLineMatches,
    },
  };
}

const CLAIM_ITEM_KEYS = [
  'id',
  'number',
  'status',
  'inventoryUnitId',
  'serialNo',
  'saleId',
  'saleLineId',
  'invoiceNumber',
  'productId',
  'productName',
  'customerPartyId',
  'customerName',
  'customerPhone',
  'supplierPartyId',
  'supplierName',
  'soldDate',
  'claimDate',
  'customerWarrantyEnd',
  'supplierWarrantyEnd',
  'customerWarrantyValid',
  'supplierWarrantyValid',
  'customerWarrantyLive',
  'supplierWarrantyLive',
  'issueDescription',
  'handling',
  'route',
  'courierName',
  'supplierRef',
  'expectedDate',
  'settlement',
  'settlementNote',
  'loanerUnitId',
  'loanerSerialNo',
  'loanerReturnedAt',
  'replacementUnitId',
  'replacementSerialNo',
  'replacementLotId',
  'replacementCostMinor',
  'recoveryMinor',
  'recoveryAccountCode',
  'recoveryAccountName',
  'refundMinor',
  'refundAccountCode',
  'refundAccountName',
  'refundCreditMinor',
  'settledAt',
  'version',
  'nextStatuses',
  'createdAt',
  'updatedAt',
] as const;

const CLAIM_DETAIL_KEYS = [
  ...CLAIM_ITEM_KEYS,
  'replacementJournalEntryId',
  'recoveryJournalEntryId',
  'refundJournalEntryId',
  'createdById',
  'createdByName',
  'events',
] as const;

const CLAIM_EVENT_KEYS = ['id', 'fromStatus', 'toStatus', 'note', 'meta', 'actorId', 'actorName', 'createdAt'] as const;

const CLAIM_SUMMARY_KEYS = [
  'totalCount',
  'openCount',
  'receivedCount',
  'sentToSupplierCount',
  'settledCount',
  'rejectedCount',
  'activeLoanerCount',
] as const;

function validateClaimItemFields(item: Record<string, unknown>, label: string): void {
  if (
    !isUlid(item.id) ||
    !isNonEmptyString(item.number) ||
    typeof item.status !== 'string' ||
    !WARRANTY_CLAIM_STATUS_SET.has(item.status) ||
    !isNullableUlid(item.inventoryUnitId) ||
    !isNullableString(item.serialNo) ||
    !isUlid(item.saleId) ||
    !isNullableUlid(item.saleLineId) ||
    !isNonEmptyString(item.invoiceNumber) ||
    !isUlid(item.productId) ||
    !isNonEmptyString(item.productName) ||
    !isNullableUlid(item.customerPartyId) ||
    !isNonEmptyString(item.customerName) ||
    !isNullableString(item.customerPhone) ||
    !isNullableUlid(item.supplierPartyId) ||
    !isNullableString(item.supplierName) ||
    !isCalendarDate(item.soldDate) ||
    !isCalendarDate(item.claimDate) ||
    !isNullableDate(item.customerWarrantyEnd) ||
    !isNullableDate(item.supplierWarrantyEnd) ||
    typeof item.customerWarrantyValid !== 'boolean' ||
    typeof item.supplierWarrantyValid !== 'boolean' ||
    typeof item.customerWarrantyLive !== 'boolean' ||
    typeof item.supplierWarrantyLive !== 'boolean' ||
    !isNonEmptyString(item.issueDescription) ||
    typeof item.handling !== 'string' ||
    !HANDLING_SET.has(item.handling) ||
    typeof item.route !== 'string' ||
    !ROUTE_SET.has(item.route) ||
    !isNullableString(item.courierName) ||
    !isNullableString(item.supplierRef) ||
    !isNullableDate(item.expectedDate) ||
    !(item.settlement === null || (typeof item.settlement === 'string' && SETTLEMENT_SET.has(item.settlement))) ||
    !isNullableString(item.settlementNote) ||
    !isNullableUlid(item.loanerUnitId) ||
    !isNullableString(item.loanerSerialNo) ||
    !isNullableString(item.loanerReturnedAt) ||
    !isNullableUlid(item.replacementUnitId) ||
    !isNullableString(item.replacementSerialNo) ||
    !isNullableUlid(item.replacementLotId) ||
    !isNullableMoney(item.replacementCostMinor) ||
    !isSafeInt(item.recoveryMinor, 0, MAX_MONEY_MINOR) ||
    !isNullableString(item.recoveryAccountCode) ||
    !isNullableString(item.recoveryAccountName) ||
    !isSafeInt(item.refundMinor, 0, MAX_MONEY_MINOR) ||
    !isNullableString(item.refundAccountCode) ||
    !isNullableString(item.refundAccountName) ||
    !isSafeInt(item.refundCreditMinor, 0, MAX_MONEY_MINOR) ||
    !isNullableString(item.settledAt) ||
    !isSafeInt(item.version, 1, MAX_VERSION) ||
    !Array.isArray(item.nextStatuses) ||
    !item.nextStatuses.every((st) => typeof st === 'string' && WARRANTY_CLAIM_STATUS_SET.has(st)) ||
    !isNonEmptyString(item.createdAt) ||
    !isNonEmptyString(item.updatedAt)
  ) {
    protocol(`Invalid warranty claim fields in ${label}`);
  }
}

function decodeWarrantyClaimListItem(raw: unknown, idx: number): ServerWarrantyClaimListItem {
  if (!isRecord(raw) || !exactKeys(raw, CLAIM_ITEM_KEYS)) {
    protocol(`Invalid warranty claim item keys at index ${idx}`);
  }
  validateClaimItemFields(raw, `items[${idx}]`);
  return raw as unknown as ServerWarrantyClaimListItem;
}

export function decodeWarrantyClaimList(raw: unknown): ServerWarrantyClaimListResult {
  if (!isRecord(raw) || !exactKeys(raw, ['items', 'nextCursor', 'summary'])) {
    protocol('Invalid warranty claims list payload');
  }
  if (!Array.isArray(raw.items) || !isNullableUlid(raw.nextCursor) || !isRecord(raw.summary)) {
    protocol('Invalid warranty claims list fields');
  }
  const s = raw.summary;
  if (
    !exactKeys(s, CLAIM_SUMMARY_KEYS) ||
    !isSafeInt(s.totalCount, 0) ||
    !isSafeInt(s.openCount, 0) ||
    !isSafeInt(s.receivedCount, 0) ||
    !isSafeInt(s.sentToSupplierCount, 0) ||
    !isSafeInt(s.settledCount, 0) ||
    !isSafeInt(s.rejectedCount, 0) ||
    !isSafeInt(s.activeLoanerCount, 0)
  ) {
    protocol('Invalid warranty claims summary fields');
  }

  return {
    items: raw.items.map((item, idx) => decodeWarrantyClaimListItem(item, idx)),
    nextCursor: raw.nextCursor,
    summary: {
      totalCount: s.totalCount,
      openCount: s.openCount,
      receivedCount: s.receivedCount,
      sentToSupplierCount: s.sentToSupplierCount,
      settledCount: s.settledCount,
      rejectedCount: s.rejectedCount,
      activeLoanerCount: s.activeLoanerCount,
    },
  };
}

export function decodeWarrantyClaimDetailEnvelope(raw: unknown): { data: ServerWarrantyClaimDetail } {
  if (!isRecord(raw) || !exactKeys(raw, ['data']) || !isRecord(raw.data)) {
    protocol('Invalid warranty claim detail envelope');
  }
  const d = raw.data;
  if (!exactKeys(d, CLAIM_DETAIL_KEYS)) {
    protocol('Invalid warranty claim detail keys');
  }
  validateClaimItemFields(d, 'detail');
  if (
    !isNullableUlid(d.replacementJournalEntryId) ||
    !isNullableUlid(d.recoveryJournalEntryId) ||
    !isNullableUlid(d.refundJournalEntryId) ||
    !isUlid(d.createdById) ||
    !isNullableString(d.createdByName) ||
    !Array.isArray(d.events)
  ) {
    protocol('Invalid warranty claim audit fields');
  }

  const events = d.events.map((ev, idx) => {
    if (
      !isRecord(ev) ||
      !exactKeys(ev, CLAIM_EVENT_KEYS) ||
      !isUlid(ev.id) ||
      !(ev.fromStatus === null || (typeof ev.fromStatus === 'string' && WARRANTY_CLAIM_STATUS_SET.has(ev.fromStatus))) ||
      typeof ev.toStatus !== 'string' ||
      !WARRANTY_CLAIM_STATUS_SET.has(ev.toStatus) ||
      !isNullableString(ev.note) ||
      !isRecord(ev.meta) ||
      !isUlid(ev.actorId) ||
      !isNullableString(ev.actorName) ||
      !isNonEmptyString(ev.createdAt)
    ) {
      protocol(`Invalid warranty claim event at index ${idx}`);
    }
    return ev as unknown as ServerWarrantyClaimEvent;
  });

  return {
    data: {
      ...(d as unknown as ServerWarrantyClaimDetail),
      events,
    },
  };
}

// --- Client Input Validation & HTTP Operations ---

function cleanOptionalAccountCode(value: string | null | undefined, label: string): string {
  if (typeof value !== 'string') protocol(`${label} must be a non-loan account code`);
  const trimmed = value.trim();
  if (!ACCOUNT_CODE_RE.test(trimmed)) {
    protocol(`${label} must start with CASH:, BANK:, or MFS:`);
  }
  return trimmed;
}

function cleanOptionalText(
  value: string | null | undefined,
  field: string,
  maxLen: number,
  multiline = false,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') protocol(`${field} must be a string`);
  const trimmed = value.normalize('NFC').trim();
  const re = multiline ? MULTILINE_CONTROL_CHARS : SINGLE_LINE_CONTROL_CHARS;
  if (re.test(trimmed)) protocol(`${field} contains unsupported control characters`);
  if (!trimmed) return null;
  if (trimmed.length > maxLen) protocol(`${field} exceeds ${maxLen} characters`);
  return trimmed;
}

export async function recordPurchaseSerials(
  accessToken: string,
  input: RecordPurchaseSerialsInput,
  operationId: string,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<ServerRecordPurchaseSerialsResult> {
  if (!isUlid(operationId)) protocol('Invalid serial recording operationId');
  if (!isUlid(input.purchaseLineId)) protocol('Invalid purchaseLineId');
  if (!Array.isArray(input.serials) || input.serials.length < 1 || input.serials.length > 500) {
    protocol('Provide 1..500 serial numbers');
  }
  const seen = new Set<string>();
  const serials = input.serials.map((s, idx) => {
    const clean = cleanOptionalText(s, `serials[${idx}]`, 64, false);
    if (!clean) protocol(`serials[${idx}] must not be empty`);
    const norm = clean.toLowerCase();
    if (seen.has(norm)) protocol(`Duplicate serial number: ${clean}`);
    seen.add(norm);
    return clean;
  });

  const envelope = await sendJson('POST', '/api/v1/serials', accessToken, decodeRecordPurchaseSerialsEnvelope, {
    body: { purchaseLineId: input.purchaseLineId, serials },
    operationId,
    signal,
    timeoutMs,
  });
  return envelope.data;
}

export async function readPurchaseSerialProgress(
  accessToken: string,
  purchaseId: string,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<ServerPurchaseSerialProgress> {
  if (!isUlid(purchaseId)) protocol('Invalid purchaseId');
  const envelope = await sendJson(
    'GET',
    `/api/v1/serials/progress/${purchaseId}` as ApiRequest['path'],
    accessToken,
    decodePurchaseSerialProgressEnvelope,
    { signal, timeoutMs },
  );
  return envelope.data;
}

export async function readAvailableProductSerials(
  accessToken: string,
  productId: string,
  query: AvailableSerialsQuery = {},
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<ServerAvailableSerialsList> {
  if (!isUlid(productId)) protocol('Invalid productId');
  const params = new URLSearchParams();
  if (query.search && query.search.trim()) {
    params.set('search', query.search.trim().slice(0, 120));
  }
  if (query.limit !== undefined) {
    if (!isSafeInt(query.limit, 1, 500)) protocol('Invalid serial list limit');
    params.set('limit', String(query.limit));
  }
  const qs = params.toString();
  const path = (
    qs ? `/api/v1/serials/available/${productId}?${qs}` : `/api/v1/serials/available/${productId}`
  ) as ApiRequest['path'];
  const envelope = await sendJson('GET', path, accessToken, decodeAvailableSerialsEnvelope, { signal, timeoutMs });
  return envelope.data;
}

export async function lookupWarrantyCandidates(
  accessToken: string,
  query: WarrantyLookupQuery,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<ServerWarrantyLookupResult> {
  const params = new URLSearchParams();
  if (query.serial && query.serial.trim()) params.set('serial', query.serial.trim().slice(0, 64));
  if (query.phone && query.phone.trim()) params.set('phone', query.phone.trim().slice(0, 40));
  if (query.invoiceNumber && query.invoiceNumber.trim()) {
    params.set('invoiceNumber', query.invoiceNumber.trim().slice(0, 64));
  }
  const qs = params.toString();
  if (!qs) protocol('Provide serial, phone, or invoiceNumber for warranty lookup');
  const envelope = await sendJson(
    'GET',
    `/api/v1/warranty-claims/lookup?${qs}` as ApiRequest['path'],
    accessToken,
    decodeWarrantyLookupEnvelope,
    { signal, timeoutMs },
  );
  return envelope.data;
}

export async function listWarrantyClaims(
  accessToken: string,
  query: WarrantyListQuery = {},
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<ServerWarrantyClaimListResult> {
  const params = new URLSearchParams();
  if (query.status && query.status !== 'ALL') {
    if (!WARRANTY_CLAIM_STATUS_SET.has(query.status)) protocol('Invalid warranty status filter');
    params.set('status', query.status);
  }
  if (query.openOnly === true) params.set('openOnly', 'true');
  if (query.search && query.search.trim()) params.set('search', query.search.trim().slice(0, 120));
  if (query.fromDate) {
    if (!isCalendarDate(query.fromDate)) protocol('Invalid fromDate');
    params.set('fromDate', query.fromDate);
  }
  if (query.toDate) {
    if (!isCalendarDate(query.toDate)) protocol('Invalid toDate');
    params.set('toDate', query.toDate);
  }
  if (query.cursor) {
    if (!isUlid(query.cursor)) protocol('Invalid cursor');
    params.set('cursor', query.cursor);
  }
  if (query.limit !== undefined) {
    if (!isSafeInt(query.limit, 1, 100)) protocol('Invalid limit');
    params.set('limit', String(query.limit));
  }
  const qs = params.toString();
  const path = (qs ? `/api/v1/warranty-claims?${qs}` : '/api/v1/warranty-claims') as ApiRequest['path'];
  return sendJson('GET', path, accessToken, decodeWarrantyClaimList, { signal, timeoutMs });
}

export async function readWarrantyClaimDetail(
  accessToken: string,
  claimId: string,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<ServerWarrantyClaimDetail> {
  if (!isUlid(claimId)) protocol('Invalid warranty claim id');
  const envelope = await sendJson(
    'GET',
    `/api/v1/warranty-claims/${claimId}` as ApiRequest['path'],
    accessToken,
    decodeWarrantyClaimDetailEnvelope,
    { signal, timeoutMs },
  );
  return envelope.data;
}

export async function createWarrantyClaim(
  accessToken: string,
  input: CreateWarrantyClaimInput,
  operationId: string,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<ServerWarrantyClaimDetail> {
  if (!isUlid(operationId)) protocol('Invalid warranty create operationId');
  const inventoryUnitId = input.inventoryUnitId ?? null;
  const saleId = input.saleId ?? null;
  const saleLineId = input.saleLineId ?? null;
  const productId = input.productId ?? null;

  if (inventoryUnitId !== null && !isUlid(inventoryUnitId)) protocol('Invalid inventoryUnitId');
  if (saleId !== null && !isUlid(saleId)) protocol('Invalid saleId');
  if (saleLineId !== null && !isUlid(saleLineId)) protocol('Invalid saleLineId');
  if (productId !== null && !isUlid(productId)) protocol('Invalid productId');
  if (inventoryUnitId === null && (saleId === null || (saleLineId === null && productId === null))) {
    protocol('Provide inventoryUnitId or saleId with saleLineId/productId');
  }

  const issueDescription = cleanOptionalText(input.issueDescription, 'issueDescription', 500, true);
  if (!issueDescription) protocol('issueDescription is required');

  const claimDate = input.claimDate ?? null;
  if (claimDate !== null && !isCalendarDate(claimDate)) protocol('Invalid claimDate');

  const handling = input.handling ?? 'SHOP';
  if (!HANDLING_SET.has(handling)) protocol('Invalid handling mode');

  const route = input.route ?? 'IN_HOUSE';
  if (!ROUTE_SET.has(route)) protocol('Invalid warranty route');

  const courierName = cleanOptionalText(input.courierName, 'courierName', 120, false) ?? null;
  const supplierPartyId = input.supplierPartyId ?? null;
  if (supplierPartyId !== null && !isUlid(supplierPartyId)) protocol('Invalid supplierPartyId');

  const supplierRef = cleanOptionalText(input.supplierRef, 'supplierRef', 80, false) ?? null;
  const expectedDate = input.expectedDate ?? null;
  if (expectedDate !== null && !isCalendarDate(expectedDate)) protocol('Invalid expectedDate');
  if (claimDate !== null && expectedDate !== null && expectedDate < claimDate) {
    protocol('expectedDate cannot precede claimDate');
  }

  const loanerUnitId = input.loanerUnitId ?? null;
  if (loanerUnitId !== null && !isUlid(loanerUnitId)) protocol('Invalid loanerUnitId');
  if (loanerUnitId !== null && inventoryUnitId !== null && loanerUnitId === inventoryUnitId) {
    protocol('loanerUnitId cannot match claimed inventoryUnitId');
  }

  const body: Record<string, unknown> = {
    ...(inventoryUnitId ? { inventoryUnitId } : {}),
    ...(saleId ? { saleId } : {}),
    ...(saleLineId ? { saleLineId } : {}),
    ...(productId ? { productId } : {}),
    issueDescription,
    ...(claimDate ? { claimDate } : {}),
    handling,
    route,
    ...(courierName ? { courierName } : {}),
    ...(supplierPartyId ? { supplierPartyId } : {}),
    ...(supplierRef ? { supplierRef } : {}),
    ...(expectedDate ? { expectedDate } : {}),
    ...(loanerUnitId ? { loanerUnitId } : {}),
  };

  const envelope = await sendJson('POST', '/api/v1/warranty-claims', accessToken, decodeWarrantyClaimDetailEnvelope, {
    body,
    operationId,
    signal,
    timeoutMs,
  });
  return envelope.data;
}

export async function moveWarrantyClaim(
  accessToken: string,
  claimId: string,
  input: MoveWarrantyClaimInput,
  operationId: string,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<ServerWarrantyClaimDetail> {
  if (!isUlid(claimId)) protocol('Invalid warranty claim id');
  if (!isUlid(operationId)) protocol('Invalid warranty move operationId');
  if (!WARRANTY_CLAIM_STATUS_SET.has(input.toStatus)) protocol('Invalid target warranty claim status');
  if (!isSafeInt(input.version, 1, MAX_VERSION)) protocol('Invalid warranty claim version');

  const businessDate = input.businessDate ?? null;
  if (businessDate !== null && !isCalendarDate(businessDate)) protocol('Invalid businessDate');

  const note = cleanOptionalText(input.note, 'note', 500, true);
  if (input.handling !== undefined && !HANDLING_SET.has(input.handling)) protocol('Invalid handling');
  if (input.route !== undefined && !ROUTE_SET.has(input.route)) protocol('Invalid route');
  const courierName = cleanOptionalText(input.courierName, 'courierName', 120, false);

  if (input.supplierPartyId !== undefined && input.supplierPartyId !== null && !isUlid(input.supplierPartyId)) {
    protocol('Invalid supplierPartyId');
  }
  const supplierRef = cleanOptionalText(input.supplierRef, 'supplierRef', 80, false);
  if (input.expectedDate !== undefined && input.expectedDate !== null && !isCalendarDate(input.expectedDate)) {
    protocol('Invalid expectedDate');
  }

  const loanerAction = input.loanerAction ?? null;
  if (loanerAction !== null && loanerAction !== 'ISSUE' && loanerAction !== 'RETURN') {
    protocol('loanerAction must be ISSUE or RETURN');
  }
  const loanerUnitId = input.loanerUnitId ?? null;
  if (loanerAction === 'ISSUE') {
    if (!isUlid(loanerUnitId)) protocol('loanerUnitId is required for ISSUE loanerAction');
    if (input.toStatus === 'SETTLED' || input.toStatus === 'REJECTED') {
      protocol('Cannot issue a loaner while closing a claim');
    }
  } else if (loanerUnitId !== null) {
    protocol('loanerUnitId is only allowed with loanerAction ISSUE');
  }

  const settlement = input.settlement ?? null;
  if (settlement !== null && !SETTLEMENT_SET.has(settlement)) protocol('Invalid settlement');
  const settlementNote = cleanOptionalText(input.settlementNote, 'settlementNote', 500, true);
  const replacementUnitId = input.replacementUnitId ?? null;
  if (replacementUnitId !== null && !isUlid(replacementUnitId)) protocol('Invalid replacementUnitId');

  const recoveryMinor = input.recoveryMinor ?? 0;
  if (!isSafeInt(recoveryMinor, 0, MAX_MONEY_MINOR)) protocol('Invalid recoveryMinor');
  const recoveryAccountCode =
    recoveryMinor > 0 ? cleanOptionalAccountCode(input.recoveryAccountCode, 'recoveryAccountCode') : null;

  const refundMinor = input.refundMinor ?? 0;
  if (!isSafeInt(refundMinor, 0, MAX_MONEY_MINOR)) protocol('Invalid refundMinor');
  const refundAccountCode =
    refundMinor > 0 ? cleanOptionalAccountCode(input.refundAccountCode, 'refundAccountCode') : null;

  const refundCreditMinor = input.refundCreditMinor ?? 0;
  if (!isSafeInt(refundCreditMinor, 0, MAX_MONEY_MINOR)) protocol('Invalid refundCreditMinor');

  if (input.toStatus === 'SETTLED') {
    if (settlement !== 'REPAIR' && settlement !== 'REPLACE' && settlement !== 'REFUND') {
      protocol('SETTLED requires REPAIR, REPLACE, or REFUND settlement');
    }
    if (settlement !== 'REPLACE' && replacementUnitId !== null) {
      protocol('replacementUnitId requires REPLACE settlement');
    }
    if (settlement === 'REFUND') {
      const totalRefund = refundMinor + refundCreditMinor;
      if (totalRefund <= 0 || totalRefund > MAX_MONEY_MINOR) {
        protocol('REFUND requires valid positive total refundMinor + refundCreditMinor');
      }
    } else if (refundMinor > 0 || refundCreditMinor > 0) {
      protocol('refundMinor/refundCreditMinor require REFUND settlement');
    }
  } else if (input.toStatus === 'REJECTED') {
    if (settlement !== null && settlement !== 'REJECTED') {
      protocol('REJECTED cannot specify a non-REJECTED settlement');
    }
    if (replacementUnitId !== null || recoveryMinor > 0 || refundMinor > 0 || refundCreditMinor > 0) {
      protocol('REJECTED cannot include replacement, recovery, or refund amounts');
    }
  } else {
    if (
      settlement !== null ||
      (settlementNote !== undefined && settlementNote !== null) ||
      replacementUnitId !== null ||
      recoveryMinor > 0 ||
      refundMinor > 0 ||
      refundCreditMinor > 0
    ) {
      protocol('Settlement/refund/recovery fields require terminal status');
    }
  }

  const body: Record<string, unknown> = {
    toStatus: input.toStatus,
    version: input.version,
    ...(businessDate ? { businessDate } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(input.handling !== undefined ? { handling: input.handling } : {}),
    ...(input.route !== undefined ? { route: input.route } : {}),
    ...(courierName !== undefined ? { courierName } : {}),
    ...(input.supplierPartyId !== undefined ? { supplierPartyId: input.supplierPartyId } : {}),
    ...(supplierRef !== undefined ? { supplierRef } : {}),
    ...(input.expectedDate !== undefined ? { expectedDate: input.expectedDate } : {}),
    ...(loanerAction ? { loanerAction } : {}),
    ...(loanerAction === 'ISSUE' && loanerUnitId ? { loanerUnitId } : {}),
    ...(settlement ? { settlement } : {}),
    ...(settlementNote !== undefined ? { settlementNote } : {}),
    ...(replacementUnitId ? { replacementUnitId } : {}),
    ...(recoveryMinor > 0 ? { recoveryMinor, recoveryAccountCode } : {}),
    ...(refundMinor > 0 ? { refundMinor, refundAccountCode } : {}),
    ...(refundCreditMinor > 0 ? { refundCreditMinor } : {}),
  };

  const envelope = await sendJson(
    'POST',
    `/api/v1/warranty-claims/${claimId}/move` as ApiRequest['path'],
    accessToken,
    decodeWarrantyClaimDetailEnvelope,
    { body, operationId, signal, timeoutMs },
  );
  return envelope.data;
}
