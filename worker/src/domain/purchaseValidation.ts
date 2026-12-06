import { DomainError } from '../http/envelope.ts';
import { isValidCalendarDate, MAX_QTY_MILLI } from './catalogValidation.ts';
import { MAX_MONEY_MINOR, parseMoneyAccountCode, type ParsedAccountCode } from './moneyValidation.ts';
import { isUlid } from './ulid.ts';
import { validateSerialBatchList } from './warrantyValidation.ts';

export type PurchaseStatus = 'POSTED' | 'VOIDED';
export type PurchaseSettlementFilter = 'ALL' | 'UNPAID' | 'PAID';
export type PurchaseDraftListState = 'active' | 'deleted';
export type LandedCostCategory = 'TRANSPORT' | 'LABOUR' | 'LOADING' | 'DELIVERY' | 'CUSTOMS' | 'OTHER';
export type LandedCostMethod = 'BY_VALUE' | 'BY_QTY' | 'MANUAL';
export type PurchaseReturnReason =
  | 'DAMAGED'
  | 'WRONG_ITEM'
  | 'CHANGED_MIND'
  | 'EXTRA_QUANTITY'
  | 'OTHER';

const SETTLEMENTS = new Set<string>(['ALL', 'UNPAID', 'PAID']);
const LANDED_CATEGORIES = new Set<string>(['TRANSPORT', 'LABOUR', 'LOADING', 'DELIVERY', 'CUSTOMS', 'OTHER']);
const LANDED_METHODS = new Set<string>(['BY_VALUE', 'BY_QTY', 'MANUAL']);
const RETURN_REASONS = new Set<string>(['DAMAGED', 'WRONG_ITEM', 'CHANGED_MIND', 'EXTRA_QUANTITY', 'OTHER']);

const MAX_CART_CHARS = 120_000;
const MAX_CART_DEPTH = 40;
const MAX_CART_NODES = 10_000;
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

function assertStrictTrimmedString(value: unknown, field: string, maxLen: number): string {
  if (typeof value !== 'string') {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a string`, 400, { field });
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || value !== trimmed) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a trimmed string of 1..${maxLen} characters`, 400, {
      field,
    });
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

function assertStrictNullableString(value: unknown, field: string, maxLen: number): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a string or null`, 400, { field });
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLen || value !== trimmed) {
    throw new DomainError(
      'VALIDATION_ERROR',
      `${field} must be null or a trimmed string of at most ${maxLen} characters`,
      400,
      { field },
    );
  }
  return trimmed;
}

function assertCalendarDateField(value: unknown, field: string): string {
  if (typeof value !== 'string' || !isValidCalendarDate(value)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a valid YYYY-MM-DD calendar date`, 400, { field });
  }
  return value;
}

function assertOptionalDateField(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  return assertCalendarDateField(value, field);
}

function assertUlidField(value: unknown, field: string): string {
  if (typeof value !== 'string' || !isUlid(value)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a valid ULID`, 400, { field });
  }
  return value;
}

function assertNonLoanAccountCode(value: unknown, field: string): { code: string; parsed: ParsedAccountCode } {
  const parsed = parseMoneyAccountCode(value, field);
  if (parsed.prefix === 'LOAN') {
    throw new DomainError('VALIDATION_ERROR', 'Loan accounts cannot be used for purchase payments or receipts', 400, {
      field,
    });
  }
  return { code: `${parsed.prefix}:${parsed.target}`, parsed };
}

function assertSerializableCart(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new DomainError('VALIDATION_ERROR', 'cart must be a JSON object', 400, { field: 'cart' });
  }
  const visited = new Set<object>();
  let nodes = 0;
  function visit(value: unknown, depth: number): void {
    nodes += 1;
    if (nodes > MAX_CART_NODES || depth > MAX_CART_DEPTH) {
      throw new DomainError('VALIDATION_ERROR', 'cart exceeds allowed complexity or depth', 400, { field: 'cart' });
    }
    if (value === null || typeof value === 'boolean') return;
    if (typeof value === 'string') {
      if (/^data:/i.test(value)) {
        throw new DomainError('VALIDATION_ERROR', 'cart must not contain data: URIs', 400, { field: 'cart' });
      }
      return;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        throw new DomainError('VALIDATION_ERROR', 'cart contains non-finite number', 400, { field: 'cart' });
      }
      return;
    }
    if (typeof value !== 'object' || visited.has(value)) {
      throw new DomainError('VALIDATION_ERROR', 'cart must be acyclic JSON-serializable data', 400, { field: 'cart' });
    }
    if (Array.isArray(value)) {
      visited.add(value);
      for (const entry of value) {
        visit(entry, depth + 1);
      }
      visited.delete(value);
      return;
    }
    visited.add(value);
    for (const [key, entry] of Object.entries(value)) {
      if (key === '__proto__' || key === 'prototype' || key === 'constructor') {
        throw new DomainError('VALIDATION_ERROR', `Forbidden key in cart: ${key}`, 400, { field: 'cart' });
      }
      visit(entry, depth + 1);
    }
    visited.delete(value);
  }
  visit(input, 0);
  const serialized = JSON.stringify(input);
  if (serialized.length > MAX_CART_CHARS) {
    throw new DomainError('VALIDATION_ERROR', `cart exceeds ${MAX_CART_CHARS} characters`, 400, { field: 'cart' });
  }
  return JSON.parse(serialized) as Record<string, unknown>;
}

// ============================================================================
// 1. Purchase Drafts (MOD-008 DRAFT-P1)
// ============================================================================

export function validatePurchaseDraftListQuery(
  raw: Record<string, string | undefined>,
): { state: PurchaseDraftListState } {
  const state = raw.state ?? 'active';
  if (state !== 'active' && state !== 'deleted') {
    throw new DomainError('VALIDATION_ERROR', 'state must be active or deleted', 400, { field: 'state' });
  }
  return { state };
}

export interface ValidatedPurchaseDraftCreateInput {
  label: string;
  supplierName: string | null;
  itemCount: number;
  grandTotalMinor: number;
  cart: Record<string, unknown>;
  operationId: string;
}

export function validatePurchaseDraftCreateInput(raw: unknown): ValidatedPurchaseDraftCreateInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, ['label', 'supplierName', 'itemCount', 'grandTotalMinor', 'cart', 'operationId']);
  const label = assertStrictTrimmedString(obj.label, 'label', 80);
  const supplierName = assertStrictNullableString(obj.supplierName, 'supplierName', 120);
  const itemCount = assertSafeInt(obj.itemCount, 'itemCount', 0, 500);
  const grandTotalMinor = assertSafeInt(obj.grandTotalMinor, 'grandTotalMinor', 0, MAX_MONEY_MINOR);
  const cart = assertSerializableCart(obj.cart);
  const operationId = assertUlidField(obj.operationId, 'operationId');
  return { label, supplierName, itemCount, grandTotalMinor, cart, operationId };
}

export interface ValidatedPurchaseDraftUpdateInput {
  label: string;
  supplierName: string | null;
  itemCount: number;
  grandTotalMinor: number;
  cart: Record<string, unknown>;
  expectedVersion: number;
}

export function validatePurchaseDraftUpdateInput(raw: unknown): ValidatedPurchaseDraftUpdateInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, ['label', 'supplierName', 'itemCount', 'grandTotalMinor', 'cart', 'expectedVersion']);
  const label = assertStrictTrimmedString(obj.label, 'label', 80);
  const supplierName = assertStrictNullableString(obj.supplierName, 'supplierName', 120);
  const itemCount = assertSafeInt(obj.itemCount, 'itemCount', 0, 500);
  const grandTotalMinor = assertSafeInt(obj.grandTotalMinor, 'grandTotalMinor', 0, MAX_MONEY_MINOR);
  const cart = assertSerializableCart(obj.cart);
  const expectedVersion = assertSafeInt(obj.expectedVersion, 'expectedVersion', 1, MAX_VERSION);
  return { label, supplierName, itemCount, grandTotalMinor, cart, expectedVersion };
}

export function validateDraftVersionInput(raw: unknown): { expectedVersion: number } {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, ['expectedVersion']);
  return { expectedVersion: assertSafeInt(obj.expectedVersion, 'expectedVersion', 1, MAX_VERSION) };
}

// ============================================================================
// 2. Purchase List Query
// ============================================================================

export interface ValidatedPurchaseListQuery {
  search: string | null;
  supplierPartyId: string | null;
  fromDate: string | null;
  toDate: string | null;
  settlement: PurchaseSettlementFilter;
  cursor: string | null;
  limit: number;
}

export function validatePurchaseListQuery(raw: Record<string, string | undefined>): ValidatedPurchaseListQuery {
  let search: string | null = null;
  if (raw.search !== undefined) {
    const trimmed = raw.search.trim();
    if (trimmed.length > 80) {
      throw new DomainError('VALIDATION_ERROR', 'search must be at most 80 characters', 400, { field: 'search' });
    }
    search = trimmed.length > 0 ? trimmed : null;
  }

  let supplierPartyId: string | null = null;
  if (raw.supplierPartyId !== undefined && raw.supplierPartyId !== '') {
    supplierPartyId = assertUlidField(raw.supplierPartyId, 'supplierPartyId');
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
    throw new DomainError('VALIDATION_ERROR', 'fromDate cannot be after toDate', 400, { field: 'fromDate' });
  }

  let settlement: PurchaseSettlementFilter = 'ALL';
  if (raw.settlement !== undefined && raw.settlement !== '') {
    if (!SETTLEMENTS.has(raw.settlement)) {
      throw new DomainError('VALIDATION_ERROR', 'settlement must be ALL, UNPAID, or PAID', 400, {
        field: 'settlement',
      });
    }
    settlement = raw.settlement as PurchaseSettlementFilter;
  }

  let cursor: string | null = null;
  if (raw.cursor !== undefined && raw.cursor !== '') {
    cursor = assertUlidField(raw.cursor, 'cursor');
  }

  let limit = 25;
  if (raw.limit !== undefined && raw.limit !== '') {
    if (!/^\d+$/.test(raw.limit)) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be an integer between 1 and 100', 400, { field: 'limit' });
    }
    const parsed = Number(raw.limit);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be between 1 and 100', 400, { field: 'limit' });
    }
    limit = parsed;
  }

  return { search, supplierPartyId, fromDate, toDate, settlement, cursor, limit };
}

// ============================================================================
// 3. Purchase Create, Inline & Added-Later Landed Costs, and Void
// ============================================================================

export interface ValidatedPurchaseLineInput {
  productId: string;
  qtyMilli: number;
  purchaseUnitId: string | null;
  unitPriceMinor: number;
  expiryDate: string | null;
  serials: string[];
}

export interface ValidatedInlineLandedCostInput {
  category: LandedCostCategory;
  method: LandedCostMethod;
  amountMinor: number;
  description: string | null;
  paidAccountCode: string | null;
  paidAccountParsed: ParsedAccountCode | null;
  manualAllocations: Array<{ lineIndex: number; amountMinor: number }> | null;
}

export interface ValidatedPurchasePaymentInput {
  accountCode: string;
  accountParsed: ParsedAccountCode;
  amountMinor: number;
}

export interface ValidatedPurchaseCreateInput {
  supplierPartyId: string;
  supplierBillRef: string | null;
  businessDate: string | null;
  dueDate: string | null;
  notes: string | null;
  discountMinor: number;
  lines: ValidatedPurchaseLineInput[];
  landedCosts: ValidatedInlineLandedCostInput[];
  payments: ValidatedPurchasePaymentInput[];
  draftId: string | null;
}

export function validatePurchaseCreateInput(raw: unknown): ValidatedPurchaseCreateInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, [
    'supplierPartyId',
    'supplierBillRef',
    'businessDate',
    'dueDate',
    'notes',
    'discountMinor',
    'lines',
    'landedCosts',
    'payments',
    'paidMinor',
    'paidAccountCode',
    'draftId',
  ]);

  const supplierPartyId = assertUlidField(obj.supplierPartyId, 'supplierPartyId');
  const supplierBillRef = assertOptionalNullableString(obj.supplierBillRef, 'supplierBillRef', 80);
  const businessDate = assertOptionalDateField(obj.businessDate, 'businessDate');
  const dueDate = assertOptionalDateField(obj.dueDate, 'dueDate');
  const notes = assertOptionalNullableString(obj.notes, 'notes', 1000);
  const discountMinor =
    obj.discountMinor === undefined ? 0 : assertSafeInt(obj.discountMinor, 'discountMinor', 0, MAX_MONEY_MINOR);

  if (!Array.isArray(obj.lines) || obj.lines.length < 1 || obj.lines.length > 200) {
    throw new DomainError('VALIDATION_ERROR', 'lines must be an array of 1..200 items', 400, { field: 'lines' });
  }

  const lines: ValidatedPurchaseLineInput[] = obj.lines.map((rawLine, idx) => {
    const l = assertRecord(rawLine, `lines[${idx}] must be an object`);
    assertAllowedKeys(l, ['productId', 'qty', 'purchaseUnitId', 'unitPriceMinor', 'expiryDate', 'serials']);
    const productId = assertUlidField(l.productId, `lines[${idx}].productId`);
    const qtyMilli = assertSafeInt(l.qty, `lines[${idx}].qty`, 1, MAX_QTY_MILLI);
    const purchaseUnitId =
      l.purchaseUnitId === undefined || l.purchaseUnitId === null
        ? null
        : assertUlidField(l.purchaseUnitId, `lines[${idx}].purchaseUnitId`);
    const unitPriceMinor = assertSafeInt(l.unitPriceMinor, `lines[${idx}].unitPriceMinor`, 0, MAX_MONEY_MINOR);
    const expiryDate = assertOptionalDateField(l.expiryDate, `lines[${idx}].expiryDate`);
    let serials: string[] = [];
    if (l.serials !== undefined && l.serials !== null) {
      if (Array.isArray(l.serials) && l.serials.length === 0) {
        serials = [];
      } else {
        serials = validateSerialBatchList(l.serials, `lines[${idx}].serials`, 500);
      }
    }
    return { productId, qtyMilli, purchaseUnitId, unitPriceMinor, expiryDate, serials };
  });

  const landedCosts: ValidatedInlineLandedCostInput[] = [];
  if (obj.landedCosts !== undefined) {
    if (!Array.isArray(obj.landedCosts) || obj.landedCosts.length > 20) {
      throw new DomainError('VALIDATION_ERROR', 'landedCosts must be an array of at most 20 items', 400, {
        field: 'landedCosts',
      });
    }
    for (let i = 0; i < obj.landedCosts.length; i += 1) {
      const lc = assertRecord(obj.landedCosts[i], `landedCosts[${i}] must be an object`);
      assertAllowedKeys(lc, ['category', 'method', 'amountMinor', 'description', 'paidAccountCode', 'allocations']);
      if (typeof lc.category !== 'string' || !LANDED_CATEGORIES.has(lc.category)) {
        throw new DomainError('VALIDATION_ERROR', `landedCosts[${i}].category is invalid`, 400, {
          field: `landedCosts[${i}].category`,
        });
      }
      if (typeof lc.method !== 'string' || !LANDED_METHODS.has(lc.method)) {
        throw new DomainError('VALIDATION_ERROR', `landedCosts[${i}].method is invalid`, 400, {
          field: `landedCosts[${i}].method`,
        });
      }
      const amountMinor = assertSafeInt(lc.amountMinor, `landedCosts[${i}].amountMinor`, 1, MAX_MONEY_MINOR);
      const description = assertOptionalNullableString(lc.description, `landedCosts[${i}].description`, 200);
      let paidAccountCode: string | null = null;
      let paidAccountParsed: ParsedAccountCode | null = null;
      if (lc.paidAccountCode !== undefined && lc.paidAccountCode !== null) {
        const res = assertNonLoanAccountCode(lc.paidAccountCode, `landedCosts[${i}].paidAccountCode`);
        paidAccountCode = res.code;
        paidAccountParsed = res.parsed;
      }

      let manualAllocations: Array<{ lineIndex: number; amountMinor: number }> | null = null;
      if (lc.method === 'MANUAL') {
        if (!Array.isArray(lc.allocations) || lc.allocations.length < 1 || lc.allocations.length > lines.length) {
          throw new DomainError(
            'VALIDATION_ERROR',
            `landedCosts[${i}].allocations is required for MANUAL method`,
            400,
            { field: `landedCosts[${i}].allocations` },
          );
        }
        const seenLineIdx = new Set<number>();
        let allocSum = 0;
        manualAllocations = lc.allocations.map((rawAlloc, j) => {
          const a = assertRecord(rawAlloc, `landedCosts[${i}].allocations[${j}] must be an object`);
          assertAllowedKeys(a, ['lineIndex', 'amountMinor']);
          const lineIndex = assertSafeInt(
            a.lineIndex,
            `landedCosts[${i}].allocations[${j}].lineIndex`,
            0,
            lines.length - 1,
          );
          if (seenLineIdx.has(lineIndex)) {
            throw new DomainError(
              'VALIDATION_ERROR',
              `Duplicate lineIndex ${lineIndex} in landedCosts[${i}].allocations`,
              400,
              { field: `landedCosts[${i}].allocations` },
            );
          }
          seenLineIdx.add(lineIndex);
          const allocAmount = assertSafeInt(
            a.amountMinor,
            `landedCosts[${i}].allocations[${j}].amountMinor`,
            0,
            MAX_MONEY_MINOR,
          );
          allocSum += allocAmount;
          return { lineIndex, amountMinor: allocAmount };
        });
        if (allocSum !== amountMinor) {
          throw new DomainError(
            'VALIDATION_ERROR',
            `landedCosts[${i}].allocations sum (${allocSum}) must equal amountMinor (${amountMinor})`,
            400,
            { field: `landedCosts[${i}].allocations` },
          );
        }
      } else if (lc.allocations !== undefined) {
        throw new DomainError(
          'VALIDATION_ERROR',
          `landedCosts[${i}].allocations is only allowed when method is MANUAL`,
          400,
          { field: `landedCosts[${i}].allocations` },
        );
      }

      landedCosts.push({
        category: lc.category as LandedCostCategory,
        method: lc.method as LandedCostMethod,
        amountMinor,
        description,
        paidAccountCode,
        paidAccountParsed,
        manualAllocations,
      });
    }
  }

  // Payments: accept either explicit payments[] array OR legacy single-account paidMinor + paidAccountCode shorthand
  const hasPaymentsArray = obj.payments !== undefined;
  const hasShorthandPayment = obj.paidMinor !== undefined || obj.paidAccountCode !== undefined;
  if (hasPaymentsArray && hasShorthandPayment) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'Provide either payments[] or paidMinor/paidAccountCode, not both',
      400,
      { field: 'payments' },
    );
  }

  const payments: ValidatedPurchasePaymentInput[] = [];
  if (hasPaymentsArray) {
    if (!Array.isArray(obj.payments) || obj.payments.length > 10) {
      throw new DomainError('VALIDATION_ERROR', 'payments must be an array of at most 10 entries', 400, {
        field: 'payments',
      });
    }
    for (let i = 0; i < obj.payments.length; i += 1) {
      const p = assertRecord(obj.payments[i], `payments[${i}] must be an object`);
      assertAllowedKeys(p, ['accountCode', 'amountMinor']);
      const acct = assertNonLoanAccountCode(p.accountCode, `payments[${i}].accountCode`);
      const amountMinor = assertSafeInt(p.amountMinor, `payments[${i}].amountMinor`, 1, MAX_MONEY_MINOR);
      payments.push({ accountCode: acct.code, accountParsed: acct.parsed, amountMinor });
    }
  } else if (hasShorthandPayment) {
    const paidMinor =
      obj.paidMinor === undefined ? 0 : assertSafeInt(obj.paidMinor, 'paidMinor', 0, MAX_MONEY_MINOR);
    if (paidMinor > 0) {
      const acct = assertNonLoanAccountCode(obj.paidAccountCode, 'paidAccountCode');
      payments.push({ accountCode: acct.code, accountParsed: acct.parsed, amountMinor: paidMinor });
    } else if (obj.paidAccountCode !== undefined && obj.paidAccountCode !== null) {
      throw new DomainError('VALIDATION_ERROR', 'paidAccountCode must be null or omitted when paidMinor is 0', 400, {
        field: 'paidAccountCode',
      });
    }
  }

  const draftId =
    obj.draftId === undefined || obj.draftId === null ? null : assertUlidField(obj.draftId, 'draftId');

  return {
    supplierPartyId,
    supplierBillRef,
    businessDate,
    dueDate,
    notes,
    discountMinor,
    lines,
    landedCosts,
    payments,
    draftId,
  };
}

export interface ValidatedAddLandedCostInput {
  category: LandedCostCategory;
  method: LandedCostMethod;
  amountMinor: number;
  businessDate: string | null;
  description: string | null;
  paidAccountCode: string | null;
  paidAccountParsed: ParsedAccountCode | null;
  manualAllocations: Array<{ purchaseLineId: string; amountMinor: number }> | null;
}

export function validateAddLandedCostInput(raw: unknown): ValidatedAddLandedCostInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, [
    'category',
    'method',
    'amountMinor',
    'businessDate',
    'description',
    'paidAccountCode',
    'allocations',
  ]);
  if (typeof obj.category !== 'string' || !LANDED_CATEGORIES.has(obj.category)) {
    throw new DomainError('VALIDATION_ERROR', 'category is invalid', 400, { field: 'category' });
  }
  if (typeof obj.method !== 'string' || !LANDED_METHODS.has(obj.method)) {
    throw new DomainError('VALIDATION_ERROR', 'method is invalid', 400, { field: 'method' });
  }
  const amountMinor = assertSafeInt(obj.amountMinor, 'amountMinor', 1, MAX_MONEY_MINOR);
  const businessDate = assertOptionalDateField(obj.businessDate, 'businessDate');
  const description = assertOptionalNullableString(obj.description, 'description', 200);
  let paidAccountCode: string | null = null;
  let paidAccountParsed: ParsedAccountCode | null = null;
  if (obj.paidAccountCode !== undefined && obj.paidAccountCode !== null) {
    const acct = assertNonLoanAccountCode(obj.paidAccountCode, 'paidAccountCode');
    paidAccountCode = acct.code;
    paidAccountParsed = acct.parsed;
  }

  let manualAllocations: Array<{ purchaseLineId: string; amountMinor: number }> | null = null;
  if (obj.method === 'MANUAL') {
    if (!Array.isArray(obj.allocations) || obj.allocations.length < 1 || obj.allocations.length > 200) {
      throw new DomainError('VALIDATION_ERROR', 'allocations is required for MANUAL landed cost', 400, {
        field: 'allocations',
      });
    }
    const seen = new Set<string>();
    let sum = 0;
    manualAllocations = obj.allocations.map((rawAlloc, idx) => {
      const a = assertRecord(rawAlloc, `allocations[${idx}] must be an object`);
      assertAllowedKeys(a, ['purchaseLineId', 'amountMinor']);
      const purchaseLineId = assertUlidField(a.purchaseLineId, `allocations[${idx}].purchaseLineId`);
      if (seen.has(purchaseLineId)) {
        throw new DomainError('VALIDATION_ERROR', `Duplicate purchaseLineId ${purchaseLineId} in allocations`, 400, {
          field: 'allocations',
        });
      }
      seen.add(purchaseLineId);
      const allocAmt = assertSafeInt(a.amountMinor, `allocations[${idx}].amountMinor`, 0, MAX_MONEY_MINOR);
      sum += allocAmt;
      return { purchaseLineId, amountMinor: allocAmt };
    });
    if (sum !== amountMinor) {
      throw new DomainError('VALIDATION_ERROR', `allocations sum (${sum}) must equal amountMinor (${amountMinor})`, 400, {
        field: 'allocations',
      });
    }
  } else if (obj.allocations !== undefined) {
    throw new DomainError('VALIDATION_ERROR', 'allocations is only allowed when method is MANUAL', 400, {
      field: 'allocations',
    });
  }

  return {
    category: obj.category as LandedCostCategory,
    method: obj.method as LandedCostMethod,
    amountMinor,
    businessDate,
    description,
    paidAccountCode,
    paidAccountParsed,
    manualAllocations,
  };
}

export interface ValidatedPurchaseVoidInput {
  expectedVersion: number;
  reason: string;
}

export function validatePurchaseVoidInput(raw: unknown): ValidatedPurchaseVoidInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, ['expectedVersion', 'reason']);
  const expectedVersion = assertSafeInt(obj.expectedVersion, 'expectedVersion', 1, MAX_VERSION);
  const reason = assertRequiredTrimmedString(obj.reason, 'reason', 500);
  return { expectedVersion, reason };
}

// ============================================================================
// 4. Purchase Returns (MOD-009)
// ============================================================================

export interface ValidatedPurchaseReturnListQuery {
  cursor: string | null;
  limit: number;
}

export function validatePurchaseReturnListQuery(
  raw: Record<string, string | undefined>,
): ValidatedPurchaseReturnListQuery {
  let cursor: string | null = null;
  if (raw.cursor !== undefined && raw.cursor !== '') {
    cursor = assertUlidField(raw.cursor, 'cursor');
  }
  let limit = 20;
  if (raw.limit !== undefined && raw.limit !== '') {
    if (!/^\d+$/.test(raw.limit)) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be an integer between 1 and 100', 400, { field: 'limit' });
    }
    const parsed = Number(raw.limit);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be between 1 and 100', 400, { field: 'limit' });
    }
    limit = parsed;
  }
  return { cursor, limit };
}

export interface ValidatedPurchaseReturnLineInput {
  purchaseLineId: string;
  qtyMilli: number;
  serialUnitIds: string[];
}

export interface ValidatedPurchaseReturnCreateInput {
  purchaseId: string;
  businessDate: string | null;
  reason: PurchaseReturnReason;
  note: string | null;
  receivedMinor: number;
  receiptAccountCode: string | null;
  receiptAccountParsed: ParsedAccountCode | null;
  lines: ValidatedPurchaseReturnLineInput[];
}

export function validatePurchaseReturnCreateInput(raw: unknown): ValidatedPurchaseReturnCreateInput {
  const obj = assertRecord(raw);
  assertAllowedKeys(obj, ['purchaseId', 'businessDate', 'reason', 'note', 'receivedMinor', 'receiptAccountCode', 'lines']);
  const purchaseId = assertUlidField(obj.purchaseId, 'purchaseId');
  const businessDate = assertOptionalDateField(obj.businessDate, 'businessDate');
  if (typeof obj.reason !== 'string' || !RETURN_REASONS.has(obj.reason)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid purchase return reason', 400, { field: 'reason' });
  }
  const note = assertOptionalNullableString(obj.note, 'note', 500);
  const receivedMinor =
    obj.receivedMinor === undefined ? 0 : assertSafeInt(obj.receivedMinor, 'receivedMinor', 0, MAX_MONEY_MINOR);

  let receiptAccountCode: string | null = null;
  let receiptAccountParsed: ParsedAccountCode | null = null;
  if (receivedMinor > 0) {
    const acct = assertNonLoanAccountCode(obj.receiptAccountCode, 'receiptAccountCode');
    receiptAccountCode = acct.code;
    receiptAccountParsed = acct.parsed;
  } else if (obj.receiptAccountCode !== undefined && obj.receiptAccountCode !== null) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'receiptAccountCode must be null or omitted when receivedMinor is 0',
      400,
      { field: 'receiptAccountCode' },
    );
  }

  if (!Array.isArray(obj.lines) || obj.lines.length < 1 || obj.lines.length > 200) {
    throw new DomainError('VALIDATION_ERROR', 'lines must be an array of 1..200 items', 400, { field: 'lines' });
  }
  const seenLines = new Set<string>();
  const seenSerialIds = new Set<string>();
  const lines = obj.lines.map((rawLine, idx) => {
    const l = assertRecord(rawLine, `lines[${idx}] must be an object`);
    assertAllowedKeys(l, ['purchaseLineId', 'qty', 'serialUnitIds']);
    const purchaseLineId = assertUlidField(l.purchaseLineId, `lines[${idx}].purchaseLineId`);
    if (seenLines.has(purchaseLineId)) {
      throw new DomainError('VALIDATION_ERROR', `Duplicate purchaseLineId ${purchaseLineId} in lines`, 400, {
        field: 'lines',
      });
    }
    seenLines.add(purchaseLineId);
    const qtyMilli = assertSafeInt(l.qty, `lines[${idx}].qty`, 1, MAX_QTY_MILLI);
    let serialUnitIds: string[] = [];
    if (l.serialUnitIds !== undefined && l.serialUnitIds !== null) {
      if (!Array.isArray(l.serialUnitIds) || l.serialUnitIds.length > 500) {
        throw new DomainError(
          'VALIDATION_ERROR',
          `lines[${idx}].serialUnitIds must be an array of at most 500 ULIDs`,
          400,
          { field: `lines[${idx}].serialUnitIds` },
        );
      }
      serialUnitIds = l.serialUnitIds.map((rawId, j) => {
        const uid = assertUlidField(rawId, `lines[${idx}].serialUnitIds[${j}]`);
        if (seenSerialIds.has(uid)) {
          throw new DomainError('VALIDATION_ERROR', `Duplicate serialUnitId "${uid}" in purchase return`, 400, {
            field: `lines[${idx}].serialUnitIds[${j}]`,
          });
        }
        seenSerialIds.add(uid);
        return uid;
      });
    }
    return { purchaseLineId, qtyMilli, serialUnitIds };
  });

  return {
    purchaseId,
    businessDate,
    reason: obj.reason as PurchaseReturnReason,
    note,
    receivedMinor,
    receiptAccountCode,
    receiptAccountParsed,
    lines,
  };
}
