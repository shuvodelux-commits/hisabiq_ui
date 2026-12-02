import { ApiError } from './errors.ts';
import { requestJson } from './http.ts';
import type { ApiRequest } from './http.ts';
import { parseTakaInputToMinor, formatMinorToTakaInput, wireMoneyAccountCode } from './sales-writes.ts';

/**
 * Phase 6B — Connected MOD-012 / D07 Expenses & Expense Categories adapter,
 * strict runtime decoders, and RBAC predicates.
 *
 * Pure module (zero React/DOM or preview-store imports).
 */

export { parseTakaInputToMinor, formatMinorToTakaInput, wireMoneyAccountCode };

export type ServerExpenseCategoryStatus = 'ACTIVE' | 'ARCHIVED';
export type ServerExpenseSettlementStatus = 'UNPAID' | 'PARTIAL' | 'PAID';
export type ServerExpenseStatus = 'POSTED' | 'VOIDED';

export interface ServerExpenseCategory {
  id: string;
  name: string;
  nameBn: string | null;
  isSystem: boolean;
  status: ServerExpenseCategoryStatus;
  version: number;
  expenseCount: number;
}

export interface ServerExpensePayment {
  id: string;
  number: string;
  businessDate: string;
  accountCode: string;
  accountName: string;
  amountMinor: number;
  note: string | null;
  isInitial: boolean;
  createdAt: string;
}

export interface ServerExpenseListRow {
  id: string;
  number: string;
  categoryId: string;
  categoryName: string;
  title: string;
  payeeName: string | null;
  payeePartyId: string | null;
  referenceNo: string | null;
  businessDate: string;
  dueDate: string | null;
  totalMinor: number;
  paidMinor: number;
  dueMinor: number;
  settlementStatus: ServerExpenseSettlementStatus;
  status: ServerExpenseStatus;
  overdue: boolean;
  version: number;
}

export interface ServerExpenseSummary {
  expenseCount: number;
  periodTotalMinor: number;
  paidTotalMinor: number;
  unpaidTotalMinor: number;
  overdueTotalMinor: number;
}

export interface ServerExpenseList {
  data: ServerExpenseListRow[];
  page: { nextCursor: string | null; hasMore: boolean };
  summary: ServerExpenseSummary;
}

export interface ServerExpenseDetail extends ServerExpenseListRow {
  notes: string | null;
  voidReason: string | null;
  voidedAt: string | null;
  createdByName: string | null;
  createdAt: string;
  payments: ServerExpensePayment[];
}

export interface ExpenseListQuery {
  search?: string;
  categoryId?: string;
  settlement?: 'ALL' | ServerExpenseSettlementStatus;
  status?: 'ALL' | ServerExpenseStatus;
  fromDate?: string;
  toDate?: string;
  cursor?: string;
  limit?: number;
}

export interface ExpensePaymentLegInput {
  accountCode: string;
  amountMinor: number;
}

export interface CreateExpenseCommand {
  operationId: string;
  categoryId: string;
  title: string;
  totalMinor: number;
  payeeName?: string | null;
  payeePartyId?: string | null;
  referenceNo?: string | null;
  businessDate?: string;
  dueDate?: string | null;
  notes?: string | null;
  payments: ExpensePaymentLegInput[];
}

export interface SettleExpensePaymentCommand {
  operationId: string;
  expenseId: string;
  businessDate?: string;
  note?: string | null;
  payments: ExpensePaymentLegInput[];
}

export interface VoidExpenseCommand {
  expenseId: string;
  expectedVersion: number;
  reason: string;
}

export interface CreateExpenseCategoryCommand {
  name: string;
  nameBn?: string | null;
}

export interface UpdateExpenseCategoryCommand {
  categoryId: string;
  expectedVersion: number;
  name?: string;
  nameBn?: string | null;
  status?: ServerExpenseCategoryStatus;
}

// --- RBAC Predicates (1:1 with worker/src/tenant/expenseStore.ts) ---

export function canViewExpenses(permissions: readonly string[]): boolean {
  return permissions.includes('expense.record.view');
}

export function canCreateExpenses(permissions: readonly string[]): boolean {
  return permissions.includes('expense.record.create');
}

export function hasAnyExpensesAccess(permissions: readonly string[]): boolean {
  return canViewExpenses(permissions) || canCreateExpenses(permissions);
}

// --- Strict Fail-Closed Runtime Decoders ---

const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function bad(msg: string): never {
  throw new ApiError('protocol', msg, { status: 502, code: 'CONTRACT_MISMATCH' });
}

function asObj(v: unknown, label: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) bad(`${label} must be an object`);
  return v as Record<string, unknown>;
}

function asStr(v: unknown, label: string): string {
  if (typeof v !== 'string') bad(`${label} must be a string`);
  return v;
}

function asNonEmptyStr(v: unknown, label: string): string {
  const s = asStr(v, label);
  if (!s.trim()) bad(`${label} must be non-empty`);
  return s;
}

function asNullableStr(v: unknown, label: string): string | null {
  if (v === null) return null;
  return asStr(v, label);
}

function asBool(v: unknown, label: string): boolean {
  if (typeof v !== 'boolean') bad(`${label} must be a boolean`);
  return v;
}

function asInt(v: unknown, label: string, min = 0): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min) {
    bad(`${label} must be an integer >= ${min}`);
  }
  return v;
}

function asDateStr(v: unknown, label: string): string {
  const s = asStr(v, label);
  if (!DATE_RE.test(s)) bad(`${label} must be YYYY-MM-DD`);
  return s;
}

function asNullableDateStr(v: unknown, label: string): string | null {
  if (v === null) return null;
  return asDateStr(v, label);
}

function decodeExpenseCategoryRaw(v: unknown, label: string): ServerExpenseCategory {
  const o = asObj(v, label);
  const status = asStr(o.status, `${label}.status`);
  if (status !== 'ACTIVE' && status !== 'ARCHIVED') bad(`${label}.status invalid`);
  return {
    id: asNonEmptyStr(o.id, `${label}.id`),
    name: asNonEmptyStr(o.name, `${label}.name`),
    nameBn: asNullableStr(o.nameBn, `${label}.nameBn`),
    isSystem: asBool(o.isSystem, `${label}.isSystem`),
    status,
    version: asInt(o.version, `${label}.version`, 1),
    expenseCount: asInt(o.expenseCount, `${label}.expenseCount`, 0),
  };
}

export function decodeExpenseCategoryEnvelope(raw: unknown): { data: ServerExpenseCategory } {
  const o = asObj(raw, 'expenseCategoryEnvelope');
  return { data: decodeExpenseCategoryRaw(o.data, 'expenseCategoryEnvelope.data') };
}

export function decodeExpenseCategoryListEnvelope(raw: unknown): { data: ServerExpenseCategory[] } {
  const o = asObj(raw, 'expenseCategoryList');
  if (!Array.isArray(o.data)) bad('expenseCategoryList.data must be an array');
  return {
    data: o.data.map((row, idx) => decodeExpenseCategoryRaw(row, `expenseCategoryList.data[${idx}]`)),
  };
}

function decodeExpensePaymentRaw(v: unknown, label: string): ServerExpensePayment {
  const o = asObj(v, label);
  return {
    id: asNonEmptyStr(o.id, `${label}.id`),
    number: asNonEmptyStr(o.number, `${label}.number`),
    businessDate: asDateStr(o.businessDate, `${label}.businessDate`),
    accountCode: asNonEmptyStr(o.accountCode, `${label}.accountCode`),
    accountName: asNonEmptyStr(o.accountName, `${label}.accountName`),
    amountMinor: asInt(o.amountMinor, `${label}.amountMinor`, 1),
    note: asNullableStr(o.note, `${label}.note`),
    isInitial: asBool(o.isInitial, `${label}.isInitial`),
    createdAt: asNonEmptyStr(o.createdAt, `${label}.createdAt`),
  };
}

function decodeExpenseListRowRaw(v: unknown, label: string): ServerExpenseListRow {
  const o = asObj(v, label);
  const settlementStatus = asStr(o.settlementStatus, `${label}.settlementStatus`);
  if (settlementStatus !== 'UNPAID' && settlementStatus !== 'PARTIAL' && settlementStatus !== 'PAID') {
    bad(`${label}.settlementStatus invalid`);
  }
  const status = asStr(o.status, `${label}.status`);
  if (status !== 'POSTED' && status !== 'VOIDED') bad(`${label}.status invalid`);
  return {
    id: asNonEmptyStr(o.id, `${label}.id`),
    number: asNonEmptyStr(o.number, `${label}.number`),
    categoryId: asNonEmptyStr(o.categoryId, `${label}.categoryId`),
    categoryName: asNonEmptyStr(o.categoryName, `${label}.categoryName`),
    title: asNonEmptyStr(o.title, `${label}.title`),
    payeeName: asNullableStr(o.payeeName, `${label}.payeeName`),
    payeePartyId: asNullableStr(o.payeePartyId, `${label}.payeePartyId`),
    referenceNo: asNullableStr(o.referenceNo, `${label}.referenceNo`),
    businessDate: asDateStr(o.businessDate, `${label}.businessDate`),
    dueDate: asNullableDateStr(o.dueDate, `${label}.dueDate`),
    totalMinor: asInt(o.totalMinor, `${label}.totalMinor`, 1),
    paidMinor: asInt(o.paidMinor, `${label}.paidMinor`, 0),
    dueMinor: asInt(o.dueMinor, `${label}.dueMinor`, 0),
    settlementStatus,
    status,
    overdue: asBool(o.overdue, `${label}.overdue`),
    version: asInt(o.version, `${label}.version`, 1),
  };
}

export function decodeExpenseList(raw: unknown): ServerExpenseList {
  const o = asObj(raw, 'expenseList');
  if (!Array.isArray(o.data)) bad('expenseList.data must be an array');
  const page = asObj(o.page, 'expenseList.page');
  const summary = asObj(o.summary, 'expenseList.summary');
  return {
    data: o.data.map((row, idx) => decodeExpenseListRowRaw(row, `expenseList.data[${idx}]`)),
    page: {
      nextCursor: asNullableStr(page.nextCursor, 'expenseList.page.nextCursor'),
      hasMore: asBool(page.hasMore, 'expenseList.page.hasMore'),
    },
    summary: {
      expenseCount: asInt(summary.expenseCount, 'expenseList.summary.expenseCount', 0),
      periodTotalMinor: asInt(summary.periodTotalMinor, 'expenseList.summary.periodTotalMinor', 0),
      paidTotalMinor: asInt(summary.paidTotalMinor, 'expenseList.summary.paidTotalMinor', 0),
      unpaidTotalMinor: asInt(summary.unpaidTotalMinor, 'expenseList.summary.unpaidTotalMinor', 0),
      overdueTotalMinor: asInt(summary.overdueTotalMinor, 'expenseList.summary.overdueTotalMinor', 0),
    },
  };
}

export function decodeExpenseDetailEnvelope(raw: unknown): { data: ServerExpenseDetail } {
  const o = asObj(raw, 'expenseDetailEnvelope');
  const d = asObj(o.data, 'expenseDetailEnvelope.data');
  const base = decodeExpenseListRowRaw(d, 'expenseDetailEnvelope.data');
  if (!Array.isArray(d.payments)) bad('expenseDetailEnvelope.data.payments must be an array');
  return {
    data: {
      ...base,
      notes: asNullableStr(d.notes, 'expenseDetailEnvelope.data.notes'),
      voidReason: asNullableStr(d.voidReason, 'expenseDetailEnvelope.data.voidReason'),
      voidedAt: asNullableStr(d.voidedAt, 'expenseDetailEnvelope.data.voidedAt'),
      createdByName: asNullableStr(d.createdByName, 'expenseDetailEnvelope.data.createdByName'),
      createdAt: asNonEmptyStr(d.createdAt, 'expenseDetailEnvelope.data.createdAt'),
      payments: d.payments.map((p, idx) => decodeExpensePaymentRaw(p, `expenseDetailEnvelope.data.payments[${idx}]`)),
    },
  };
}

// --- Typed API Clients (Same-Origin Bearer + ULID Idempotency-Key) ---

export type JsonTransport = <T>(input: ApiRequest, decode: (raw: unknown) => T) => Promise<T>;

function assertUlid(val: string, field: string): void {
  if (!ULID_RE.test(val)) {
    throw new ApiError('http', `${field} must be a valid ULID`, { status: 400, code: 'VALIDATION_ERROR' });
  }
}

export async function fetchExpenseCategories(
  accessToken: string,
  opts?: { includeArchived?: boolean; signal?: AbortSignal; transport?: JsonTransport },
): Promise<ServerExpenseCategory[]> {
  const send = opts?.transport ?? requestJson;
  const path: `/api/v1/${string}` = opts?.includeArchived
    ? '/api/v1/expenses/categories?includeArchived=true'
    : '/api/v1/expenses/categories';
  const res = await send(
    { method: 'GET', path, accessToken, signal: opts?.signal },
    decodeExpenseCategoryListEnvelope,
  );
  return res.data;
}

export async function createExpenseCategory(
  accessToken: string,
  cmd: CreateExpenseCategoryCommand,
  opts?: { signal?: AbortSignal; transport?: JsonTransport },
): Promise<ServerExpenseCategory> {
  const send = opts?.transport ?? requestJson;
  const res = await send(
    {
      method: 'POST',
      path: '/api/v1/expenses/categories',
      accessToken,
      signal: opts?.signal,
      body: {
        name: cmd.name.trim(),
        ...(cmd.nameBn !== undefined ? { nameBn: cmd.nameBn?.trim() || null } : {}),
      },
    },
    decodeExpenseCategoryEnvelope,
  );
  return res.data;
}

export async function updateExpenseCategory(
  accessToken: string,
  cmd: UpdateExpenseCategoryCommand,
  opts?: { signal?: AbortSignal; transport?: JsonTransport },
): Promise<ServerExpenseCategory> {
  assertUlid(cmd.categoryId, 'categoryId');
  const send = opts?.transport ?? requestJson;
  const body: Record<string, unknown> = { expectedVersion: cmd.expectedVersion };
  if (cmd.name !== undefined) body.name = cmd.name.trim();
  if (cmd.nameBn !== undefined) body.nameBn = cmd.nameBn?.trim() || null;
  if (cmd.status !== undefined) body.status = cmd.status;
  const res = await send(
    {
      method: 'PATCH',
      path: `/api/v1/expenses/categories/${encodeURIComponent(cmd.categoryId)}`,
      accessToken,
      signal: opts?.signal,
      body,
    },
    decodeExpenseCategoryEnvelope,
  );
  return res.data;
}

export async function fetchExpenses(
  accessToken: string,
  query: ExpenseListQuery = {},
  opts?: { signal?: AbortSignal; transport?: JsonTransport },
): Promise<ServerExpenseList> {
  const send = opts?.transport ?? requestJson;
  const params = new URLSearchParams();
  if (query.search?.trim()) params.set('search', query.search.trim());
  if (query.categoryId) params.set('categoryId', query.categoryId);
  if (query.settlement && query.settlement !== 'ALL') params.set('settlement', query.settlement);
  if (query.status && query.status !== 'ALL') params.set('status', query.status);
  if (query.fromDate) params.set('fromDate', query.fromDate);
  if (query.toDate) params.set('toDate', query.toDate);
  if (query.cursor) params.set('cursor', query.cursor);
  if (query.limit) params.set('limit', String(query.limit));
  const path: `/api/v1/${string}` = params.toString() ? `/api/v1/expenses?${params.toString()}` : '/api/v1/expenses';
  return send({ method: 'GET', path, accessToken, signal: opts?.signal }, decodeExpenseList);
}

export async function fetchExpenseDetail(
  accessToken: string,
  expenseId: string,
  opts?: { signal?: AbortSignal; transport?: JsonTransport },
): Promise<ServerExpenseDetail> {
  assertUlid(expenseId, 'expenseId');
  const send = opts?.transport ?? requestJson;
  const res = await send(
    {
      method: 'GET',
      path: `/api/v1/expenses/${encodeURIComponent(expenseId)}`,
      accessToken,
      signal: opts?.signal,
    },
    decodeExpenseDetailEnvelope,
  );
  return res.data;
}

export async function createExpense(
  accessToken: string,
  cmd: CreateExpenseCommand,
  opts?: { signal?: AbortSignal; transport?: JsonTransport },
): Promise<ServerExpenseDetail> {
  assertUlid(cmd.operationId, 'operationId');
  assertUlid(cmd.categoryId, 'categoryId');
  const send = opts?.transport ?? requestJson;
  const body: Record<string, unknown> = {
    categoryId: cmd.categoryId,
    title: cmd.title.trim(),
    totalMinor: cmd.totalMinor,
    payments: cmd.payments,
  };
  if (cmd.payeeName !== undefined) body.payeeName = cmd.payeeName?.trim() || null;
  if (cmd.payeePartyId) body.payeePartyId = cmd.payeePartyId;
  if (cmd.referenceNo !== undefined) body.referenceNo = cmd.referenceNo?.trim() || null;
  if (cmd.businessDate) body.businessDate = cmd.businessDate;
  if (cmd.dueDate !== undefined) body.dueDate = cmd.dueDate || null;
  if (cmd.notes !== undefined) body.notes = cmd.notes?.trim() || null;

  const res = await send(
    {
      method: 'POST',
      path: '/api/v1/expenses',
      accessToken,
      operationId: cmd.operationId,
      signal: opts?.signal,
      body,
    },
    decodeExpenseDetailEnvelope,
  );
  return res.data;
}

export async function settleExpensePayment(
  accessToken: string,
  cmd: SettleExpensePaymentCommand,
  opts?: { signal?: AbortSignal; transport?: JsonTransport },
): Promise<ServerExpenseDetail> {
  assertUlid(cmd.operationId, 'operationId');
  assertUlid(cmd.expenseId, 'expenseId');
  const send = opts?.transport ?? requestJson;
  const body: Record<string, unknown> = {
    payments: cmd.payments,
  };
  if (cmd.businessDate) body.businessDate = cmd.businessDate;
  if (cmd.note !== undefined) body.note = cmd.note?.trim() || null;

  const res = await send(
    {
      method: 'POST',
      path: `/api/v1/expenses/${encodeURIComponent(cmd.expenseId)}/payments`,
      accessToken,
      operationId: cmd.operationId,
      signal: opts?.signal,
      body,
    },
    decodeExpenseDetailEnvelope,
  );
  return res.data;
}

export async function voidExpense(
  accessToken: string,
  cmd: VoidExpenseCommand,
  opts?: { signal?: AbortSignal; transport?: JsonTransport },
): Promise<ServerExpenseDetail> {
  assertUlid(cmd.expenseId, 'expenseId');
  const send = opts?.transport ?? requestJson;
  const res = await send(
    {
      method: 'POST',
      path: `/api/v1/expenses/${encodeURIComponent(cmd.expenseId)}/void`,
      accessToken,
      signal: opts?.signal,
      body: {
        expectedVersion: cmd.expectedVersion,
        reason: cmd.reason.trim(),
      },
    },
    decodeExpenseDetailEnvelope,
  );
  return res.data;
}
