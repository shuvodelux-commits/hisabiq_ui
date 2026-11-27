import { DomainError } from '../http/envelope.ts';
import type { PermissionCode } from './permissions.ts';
import { isUlid } from './ulid.ts';

export type TradingRole = 'CUSTOMER' | 'SUPPLIER' | 'VENDOR';
export type AllPartyRole = TradingRole | 'LENDER' | 'BORROWER' | 'OWNER' | 'PAYEE';
export type TradingStatus = 'ACTIVE' | 'INACTIVE';
export type BalanceDirection = 'RECEIVABLE' | 'PAYABLE' | 'SETTLED';
export type OpeningDirection = 'RECEIVABLE' | 'PAYABLE';
export type PartySortField = 'name' | 'phone' | 'groupName' | 'creditLimit' | 'status' | 'balance';
export type SortDirection = 'ASC' | 'DESC';

export const TRADING_ROLES: readonly TradingRole[] = ['CUSTOMER', 'SUPPLIER', 'VENDOR'];
export const MAX_PARTY_MONEY_MINOR = 900_000_000_000; // ৳9 billion in poisha
export const MAX_PARTY_IMPORT_BATCH = 500;

export const ROLE_CONTROL_ACCOUNTS: Record<TradingRole, readonly [string, string]> = {
  CUSTOMER: ['AR', 'CUSTOMER_ADVANCE'],
  SUPPLIER: ['AP', 'SUPPLIER_ADVANCE'],
  VENDOR: ['VENDOR_PAYABLE', 'VENDOR_ADVANCE'],
};

export function roleViewPermission(role: TradingRole): PermissionCode {
  if (role === 'CUSTOMER') return 'party.customer.view';
  if (role === 'SUPPLIER') return 'party.supplier.view';
  return 'party.vendor.view';
}

export function roleManagePermission(role: TradingRole): PermissionCode {
  if (role === 'CUSTOMER') return 'party.customer.manage';
  if (role === 'SUPPLIER') return 'party.supplier.manage';
  return 'party.vendor.manage';
}

/**
 * Maps (TradingRole, OpeningDirection) to the exact GL control account and signed amount (debit - credit).
 * RECEIVABLE => positive netMinor (debit control account, credit OPENING_EQUITY).
 * PAYABLE    => negative netMinor (debit OPENING_EQUITY, credit control account).
 */
export function resolveOpeningControlAccount(
  role: TradingRole,
  direction: OpeningDirection,
): { accountCode: string; signedSign: 1 | -1 } {
  if (role === 'CUSTOMER') {
    return direction === 'RECEIVABLE'
      ? { accountCode: 'AR', signedSign: 1 }
      : { accountCode: 'CUSTOMER_ADVANCE', signedSign: -1 };
  }
  if (role === 'SUPPLIER') {
    return direction === 'RECEIVABLE'
      ? { accountCode: 'SUPPLIER_ADVANCE', signedSign: 1 }
      : { accountCode: 'AP', signedSign: -1 };
  }
  return direction === 'RECEIVABLE'
    ? { accountCode: 'VENDOR_ADVANCE', signedSign: 1 }
    : { accountCode: 'VENDOR_PAYABLE', signedSign: -1 };
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x1F\x7F]/;
// eslint-disable-next-line no-control-regex
const MULTILINE_CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function hasControlChars(value: string, allowMultiline = false): boolean {
  return allowMultiline ? MULTILINE_CONTROL_CHARS.test(value) : CONTROL_CHARS.test(value);
}

export function normalizePartyNameKey(raw: string): string {
  return raw.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function normalizePartyPhoneKey(raw: string | null): string | null {
  if (raw === null) return null;
  const cleaned = raw.trim().replace(/[\s()-]+/g, '');
  return cleaned.length > 0 ? cleaned.toLowerCase() : null;
}

export function isValidCalendarDate(value: string): boolean {
  const m = DATE_PATTERN.exec(value);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export function assertTradingRole(raw: unknown, field = 'role'): TradingRole {
  if (typeof raw !== 'string' || !TRADING_ROLES.includes(raw as TradingRole)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be CUSTOMER, SUPPLIER, or VENDOR`, 400, { field });
  }
  return raw as TradingRole;
}

export function assertCustomerGroupName(raw: unknown, field = 'name'): string {
  if (typeof raw !== 'string') {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a string`, 400, { field });
  }
  const clean = raw.normalize('NFC').trim().replace(/\s+/g, ' ');
  if (clean.length < 1 || clean.length > 120 || hasControlChars(clean)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be 1..120 printable characters`, 400, { field });
  }
  return clean;
}

export function assertPositiveVersion(raw: unknown, field = 'version'): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1 || raw >= Number.MAX_SAFE_INTEGER) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a positive safe integer`, 400, { field });
  }
  return raw;
}

function assertExactKeys(raw: Record<string, unknown>, expected: readonly string[], label: string): void {
  const keys = Object.keys(raw);
  for (const key of keys) {
    if (!expected.includes(key)) {
      throw new DomainError('VALIDATION_ERROR', `Unsupported ${label} field: ${key}`, 400, { field: key });
    }
  }
  for (const key of expected) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) {
      throw new DomainError('VALIDATION_ERROR', `Missing required ${label} field: ${key}`, 400, { field: key });
    }
  }
}

function assertAllowedKeys(raw: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      throw new DomainError('VALIDATION_ERROR', `Unsupported ${label} field: ${key}`, 400, { field: key });
    }
  }
}

function assertPartyName(raw: unknown, field = 'name'): string {
  if (typeof raw !== 'string') {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a string`, 400, { field });
  }
  const clean = raw.normalize('NFC').trim();
  if (clean.length < 1 || clean.length > 200 || hasControlChars(clean)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be 1..200 printable characters`, 400, { field });
  }
  return clean;
}

function assertNullableText(raw: unknown, field: string, maxLen: number, allowMultiline = false): string | null {
  if (raw === null) return null;
  if (typeof raw !== 'string') {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a string or null`, 400, { field });
  }
  if (raw.length > maxLen) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be at most ${maxLen} characters`, 400, { field });
  }
  const clean = raw.normalize('NFC').trim();
  if (clean.length === 0) return null;
  if (hasControlChars(clean, allowMultiline)) {
    throw new DomainError('VALIDATION_ERROR', `${field} contains invalid control characters`, 400, { field });
  }
  return clean;
}

function assertNoDuplicateQueryParams(params: URLSearchParams, allowed: ReadonlySet<string>, label: string): void {
  const seen = new Set<string>();
  for (const key of params.keys()) {
    if (!allowed.has(key)) {
      throw new DomainError('VALIDATION_ERROR', `Unsupported ${label} query parameter: ${key}`, 400, { field: key });
    }
    if (seen.has(key)) {
      throw new DomainError('VALIDATION_ERROR', `Duplicate ${label} query parameter: ${key}`, 400, { field: key });
    }
    seen.add(key);
  }
}

function assertNullableUlid(raw: unknown, field: string): string | null {
  if (raw === null) return null;
  if (typeof raw !== 'string' || !isUlid(raw)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a valid ULID or null`, 400, { field });
  }
  return raw;
}

function assertNullableCreditLimit(raw: unknown, field = 'creditLimitMinor'): number | null {
  if (raw === null) return null;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0 || raw > MAX_PARTY_MONEY_MINOR) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a non-negative integer poisha or null`, 400, { field });
  }
  return raw;
}

function assertTradingRolesArray(raw: unknown, selectedRole: TradingRole): TradingRole[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 3) {
    throw new DomainError('VALIDATION_ERROR', 'roles must contain 1..3 distinct trading roles', 400, { field: 'roles' });
  }
  const out: TradingRole[] = [];
  const seen = new Set<TradingRole>();
  for (let i = 0; i < raw.length; i += 1) {
    const r = assertTradingRole(raw[i], `roles[${i}]`);
    if (seen.has(r)) {
      throw new DomainError('VALIDATION_ERROR', 'roles must not contain duplicates', 400, { field: 'roles' });
    }
    seen.add(r);
    out.push(r);
  }
  if (!seen.has(selectedRole)) {
    throw new DomainError('VALIDATION_ERROR', 'roles must include selectedRole', 400, { field: 'roles' });
  }
  return out;
}

export interface PartyListQueryInput {
  role: TradingRole;
  search?: string;
  groupId?: string;
  status?: TradingStatus;
  cursor?: string;
  limit: number;
  sort: PartySortField;
  direction: SortDirection;
}

const LIST_SORT_FIELDS: readonly PartySortField[] = [
  'name',
  'phone',
  'groupName',
  'creditLimit',
  'status',
  'balance',
];

export function validatePartyListQuery(params: URLSearchParams): PartyListQueryInput {
  const allowed = new Set(['role', 'search', 'groupId', 'status', 'cursor', 'limit', 'sort', 'direction']);
  assertNoDuplicateQueryParams(params, allowed, 'party list');
  const role = assertTradingRole(params.get('role'), 'role');

  const searchRaw = params.get('search');
  let search: string | undefined;
  if (searchRaw !== null) {
    const trimmed = searchRaw.trim();
    if (trimmed.length > 120 || hasControlChars(trimmed)) {
      throw new DomainError('VALIDATION_ERROR', 'search must be at most 120 printable characters', 400, {
        field: 'search',
      });
    }
    if (trimmed.length > 0) search = trimmed;
  }

  const groupIdRaw = params.get('groupId');
  let groupId: string | undefined;
  if (groupIdRaw !== null) {
    if (role !== 'CUSTOMER') {
      throw new DomainError('VALIDATION_ERROR', 'groupId filter is only valid for CUSTOMER role', 400, {
        field: 'groupId',
      });
    }
    if (!isUlid(groupIdRaw)) {
      throw new DomainError('VALIDATION_ERROR', 'groupId must be a valid ULID', 400, { field: 'groupId' });
    }
    groupId = groupIdRaw;
  }

  const statusRaw = params.get('status');
  let status: TradingStatus | undefined;
  if (statusRaw !== null) {
    if (statusRaw !== 'ACTIVE' && statusRaw !== 'INACTIVE') {
      throw new DomainError('VALIDATION_ERROR', 'status must be ACTIVE or INACTIVE', 400, { field: 'status' });
    }
    status = statusRaw;
  }

  const cursorRaw = params.get('cursor');
  let cursor: string | undefined;
  if (cursorRaw !== null) {
    if (!isUlid(cursorRaw)) {
      throw new DomainError('VALIDATION_ERROR', 'cursor must be a valid ULID', 400, { field: 'cursor' });
    }
    cursor = cursorRaw;
  }

  const limitRaw = params.get('limit');
  let limit = 50;
  if (limitRaw !== null) {
    if (!/^\d+$/.test(limitRaw)) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be an integer between 1 and 200', 400, { field: 'limit' });
    }
    limit = Number(limitRaw);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be between 1 and 200', 400, { field: 'limit' });
    }
  }

  const sortRaw = params.get('sort');
  let sort: PartySortField = 'name';
  if (sortRaw !== null) {
    if (!LIST_SORT_FIELDS.includes(sortRaw as PartySortField)) {
      throw new DomainError('VALIDATION_ERROR', 'Unsupported sort field', 400, { field: 'sort' });
    }
    if (role !== 'CUSTOMER' && (sortRaw === 'groupName' || sortRaw === 'creditLimit')) {
      throw new DomainError('VALIDATION_ERROR', `sort=${sortRaw} is only valid for CUSTOMER role`, 400, {
        field: 'sort',
      });
    }
    sort = sortRaw as PartySortField;
  }

  const dirRaw = params.get('direction');
  let direction: SortDirection = 'ASC';
  if (dirRaw !== null) {
    if (dirRaw !== 'ASC' && dirRaw !== 'DESC') {
      throw new DomainError('VALIDATION_ERROR', 'direction must be ASC or DESC', 400, { field: 'direction' });
    }
    direction = dirRaw;
  }

  return { role, search, groupId, status, cursor, limit, sort, direction };
}

export interface PartyLedgerQueryInput {
  role: TradingRole;
  fromDate?: string;
  toDate?: string;
  cursor?: string;
  limit: number;
}

export function validatePartyLedgerQuery(params: URLSearchParams): PartyLedgerQueryInput {
  const allowed = new Set(['role', 'fromDate', 'toDate', 'cursor', 'limit']);
  assertNoDuplicateQueryParams(params, allowed, 'ledger');
  const role = assertTradingRole(params.get('role'), 'role');
  const fromDateRaw = params.get('fromDate');
  const toDateRaw = params.get('toDate');
  let fromDate: string | undefined;
  let toDate: string | undefined;
  if (fromDateRaw !== null) {
    if (!isValidCalendarDate(fromDateRaw)) {
      throw new DomainError('VALIDATION_ERROR', 'fromDate must be YYYY-MM-DD', 400, { field: 'fromDate' });
    }
    fromDate = fromDateRaw;
  }
  if (toDateRaw !== null) {
    if (!isValidCalendarDate(toDateRaw)) {
      throw new DomainError('VALIDATION_ERROR', 'toDate must be YYYY-MM-DD', 400, { field: 'toDate' });
    }
    toDate = toDateRaw;
  }
  if (fromDate && toDate && fromDate > toDate) {
    throw new DomainError('VALIDATION_ERROR', 'fromDate cannot be after toDate', 400, { field: 'fromDate' });
  }

  const cursorRaw = params.get('cursor');
  let cursor: string | undefined;
  if (cursorRaw !== null) {
    if (!isUlid(cursorRaw)) {
      throw new DomainError('VALIDATION_ERROR', 'cursor must be a valid ULID', 400, { field: 'cursor' });
    }
    cursor = cursorRaw;
  }

  const limitRaw = params.get('limit');
  let limit = 100;
  if (limitRaw !== null) {
    if (!/^\d+$/.test(limitRaw)) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be an integer between 1 and 200', 400, { field: 'limit' });
    }
    limit = Number(limitRaw);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be between 1 and 200', 400, { field: 'limit' });
    }
  }

  return { role, fromDate, toDate, cursor, limit };
}

export interface PartyV2CreatePayload {
  selectedRole: TradingRole;
  name: string;
  roles: TradingRole[];
  phone: string | null;
  address: string | null;
  guardianName: string | null;
  nid: string | null;
  email: string | null;
  notes: string | null;
  customerGroupId: string | null;
  creditLimitMinor: number | null;
}

const PARTY_CREATE_KEYS = [
  'selectedRole',
  'name',
  'roles',
  'phone',
  'address',
  'guardianName',
  'nid',
  'email',
  'notes',
  'customerGroupId',
  'creditLimitMinor',
] as const;

export function validatePartyV2CreateInput(raw: Record<string, unknown>): PartyV2CreatePayload {
  assertExactKeys(raw, PARTY_CREATE_KEYS, 'party create');
  const selectedRole = assertTradingRole(raw.selectedRole, 'selectedRole');
  const roles = assertTradingRolesArray(raw.roles, selectedRole);
  const name = assertPartyName(raw.name, 'name');
  const phone = assertNullableText(raw.phone, 'phone', 30);
  if (roles.includes('CUSTOMER') && !phone) {
    throw new DomainError('VALIDATION_ERROR', 'phone is required for CUSTOMER parties', 400, { field: 'phone' });
  }
  const address = assertNullableText(raw.address, 'address', 500, true);
  const guardianName = assertNullableText(raw.guardianName, 'guardianName', 200);
  const nid = assertNullableText(raw.nid, 'nid', 60);
  const email = assertNullableText(raw.email, 'email', 200);
  const notes = assertNullableText(raw.notes, 'notes', 2000, true);
  const customerGroupId = assertNullableUlid(raw.customerGroupId, 'customerGroupId');
  const creditLimitMinor = assertNullableCreditLimit(raw.creditLimitMinor, 'creditLimitMinor');
  if (!roles.includes('CUSTOMER') && (customerGroupId !== null || creditLimitMinor !== null)) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'customerGroupId and creditLimitMinor are only allowed when roles includes CUSTOMER',
      400,
    );
  }
  return {
    selectedRole,
    name,
    roles,
    phone,
    address,
    guardianName,
    nid,
    email,
    notes,
    customerGroupId,
    creditLimitMinor,
  };
}

export interface PartyV2EditPayload {
  selectedRole: TradingRole;
  version: number;
  name: string;
  phone: string | null;
}

export function validatePartyV2EditInput(raw: Record<string, unknown>): PartyV2EditPayload {
  assertExactKeys(raw, ['selectedRole', 'version', 'name', 'phone'], 'party edit');
  const selectedRole = assertTradingRole(raw.selectedRole, 'selectedRole');
  const version = assertPositiveVersion(raw.version, 'version');
  const name = assertPartyName(raw.name, 'name');
  const phone = assertNullableText(raw.phone, 'phone', 30);
  return { selectedRole, version, name, phone };
}

export interface PartyV2ProfileEditPayload extends PartyV2CreatePayload {
  version: number;
}

const PARTY_PROFILE_EDIT_KEYS = [
  'selectedRole',
  'version',
  'name',
  'roles',
  'phone',
  'address',
  'guardianName',
  'nid',
  'email',
  'notes',
  'customerGroupId',
  'creditLimitMinor',
] as const;

export function validatePartyV2ProfileEditInput(raw: Record<string, unknown>): PartyV2ProfileEditPayload {
  assertExactKeys(raw, PARTY_PROFILE_EDIT_KEYS, 'party profile edit');
  const version = assertPositiveVersion(raw.version, 'version');
  const { version: _v, ...rest } = raw;
  const base = validatePartyV2CreateInput(rest);
  return { ...base, version };
}

export interface PartyV2StatusPayload {
  selectedRole: TradingRole;
  version: number;
  status: TradingStatus;
}

export function validatePartyV2StatusInput(raw: Record<string, unknown>): PartyV2StatusPayload {
  assertExactKeys(raw, ['selectedRole', 'version', 'status'], 'party status');
  const selectedRole = assertTradingRole(raw.selectedRole, 'selectedRole');
  const version = assertPositiveVersion(raw.version, 'version');
  if (raw.status !== 'ACTIVE' && raw.status !== 'INACTIVE') {
    throw new DomainError('VALIDATION_ERROR', 'status must be ACTIVE or INACTIVE', 400, { field: 'status' });
  }
  return { selectedRole, version, status: raw.status };
}

export interface PartyOpeningCreatePayload {
  role: TradingRole;
  direction: OpeningDirection;
  amountMinor: number;
  businessDate: string;
}

export function validatePartyOpeningCreateInput(raw: Record<string, unknown>): PartyOpeningCreatePayload {
  assertExactKeys(raw, ['role', 'direction', 'amountMinor', 'businessDate'], 'party opening');
  const role = assertTradingRole(raw.role, 'role');
  if (raw.direction !== 'RECEIVABLE' && raw.direction !== 'PAYABLE') {
    throw new DomainError('VALIDATION_ERROR', 'direction must be RECEIVABLE or PAYABLE', 400, { field: 'direction' });
  }
  if (
    typeof raw.amountMinor !== 'number' ||
    !Number.isSafeInteger(raw.amountMinor) ||
    raw.amountMinor <= 0 ||
    raw.amountMinor > MAX_PARTY_MONEY_MINOR
  ) {
    throw new DomainError('VALIDATION_ERROR', 'amountMinor must be a positive integer in poisha', 400, {
      field: 'amountMinor',
    });
  }
  if (typeof raw.businessDate !== 'string' || !isValidCalendarDate(raw.businessDate)) {
    throw new DomainError('VALIDATION_ERROR', 'businessDate must be a valid YYYY-MM-DD calendar date', 400, {
      field: 'businessDate',
    });
  }
  return { role, direction: raw.direction, amountMinor: raw.amountMinor, businessDate: raw.businessDate };
}

export interface PartyOpeningCorrectionPayload extends PartyOpeningCreatePayload {
  expectedVersion: number;
  reason: string;
}

export function validatePartyOpeningCorrectionInput(raw: Record<string, unknown>): PartyOpeningCorrectionPayload {
  assertExactKeys(
    raw,
    ['role', 'expectedVersion', 'direction', 'amountMinor', 'businessDate', 'reason'],
    'party opening correction',
  );
  const expectedVersion = assertPositiveVersion(raw.expectedVersion, 'expectedVersion');
  const reason = assertNullableText(raw.reason, 'reason', 500);
  if (!reason) {
    throw new DomainError('VALIDATION_ERROR', 'reason is required for historical opening correction', 400, {
      field: 'reason',
    });
  }
  const base = validatePartyOpeningCreateInput({
    role: raw.role,
    direction: raw.direction,
    amountMinor: raw.amountMinor,
    businessDate: raw.businessDate,
  });
  return { ...base, expectedVersion, reason };
}

export interface PartyImportRowInput {
  name: string;
  roles: TradingRole[];
  phone: string | null;
  address: string | null;
  guardianName: string | null;
  nid: string | null;
  email: string | null;
  notes: string | null;
  customerGroupName: string | null;
  creditLimitMinor: number | null;
  opening: PartyOpeningCreatePayload | null;
}

export interface PartyImportBatchInput {
  items: PartyImportRowInput[];
}

const IMPORT_ROW_ALLOWED_KEYS = [
  'name',
  'roles',
  'phone',
  'address',
  'guardianName',
  'nid',
  'email',
  'notes',
  'customerGroupName',
  'creditLimitMinor',
  'opening',
] as const;

export function validatePartyImportBatch(raw: Record<string, unknown>): PartyImportBatchInput {
  assertExactKeys(raw, ['items'], 'party import');
  if (!Array.isArray(raw.items) || raw.items.length < 1 || raw.items.length > MAX_PARTY_IMPORT_BATCH) {
    throw new DomainError(
      'VALIDATION_ERROR',
      `items must contain 1..${MAX_PARTY_IMPORT_BATCH} parties`,
      400,
      { field: 'items' },
    );
  }
  const items: PartyImportRowInput[] = [];
  for (let i = 0; i < raw.items.length; i += 1) {
    const entry = raw.items[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new DomainError('VALIDATION_ERROR', `items[${i}] must be an object`, 400, { field: `items[${i}]` });
    }
    const rec = entry as Record<string, unknown>;
    assertAllowedKeys(rec, IMPORT_ROW_ALLOWED_KEYS, `items[${i}]`);
    const name = assertPartyName(rec.name, `items[${i}].name`);
    if (!Array.isArray(rec.roles) || rec.roles.length < 1 || rec.roles.length > 3) {
      throw new DomainError('VALIDATION_ERROR', `items[${i}].roles must contain 1..3 trading roles`, 400, {
        field: `items[${i}].roles`,
      });
    }
    const firstRole = assertTradingRole(rec.roles[0], `items[${i}].roles[0]`);
    const roles = assertTradingRolesArray(rec.roles, firstRole);
    const phone = rec.phone === undefined ? null : assertNullableText(rec.phone, `items[${i}].phone`, 30);
    if (roles.includes('CUSTOMER') && !phone) {
      throw new DomainError('VALIDATION_ERROR', `items[${i}].phone is required for CUSTOMER parties`, 400, {
        field: `items[${i}].phone`,
      });
    }
    const address = rec.address === undefined ? null : assertNullableText(rec.address, `items[${i}].address`, 500, true);
    const guardianName =
      rec.guardianName === undefined ? null : assertNullableText(rec.guardianName, `items[${i}].guardianName`, 200);
    const nid = rec.nid === undefined ? null : assertNullableText(rec.nid, `items[${i}].nid`, 60);
    const email = rec.email === undefined ? null : assertNullableText(rec.email, `items[${i}].email`, 200);
    const notes = rec.notes === undefined ? null : assertNullableText(rec.notes, `items[${i}].notes`, 2000, true);
    const customerGroupName =
      rec.customerGroupName === undefined || rec.customerGroupName === null
        ? null
        : assertCustomerGroupName(rec.customerGroupName, `items[${i}].customerGroupName`);
    const creditLimitMinor =
      rec.creditLimitMinor === undefined
        ? null
        : assertNullableCreditLimit(rec.creditLimitMinor, `items[${i}].creditLimitMinor`);
    if (!roles.includes('CUSTOMER') && (customerGroupName !== null || creditLimitMinor !== null)) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `items[${i}]: customerGroupName/creditLimitMinor require CUSTOMER role`,
        400,
        { field: `items[${i}]` },
      );
    }
    let opening: PartyOpeningCreatePayload | null = null;
    if (rec.opening !== undefined && rec.opening !== null) {
      if (typeof rec.opening !== 'object' || Array.isArray(rec.opening)) {
        throw new DomainError('VALIDATION_ERROR', `items[${i}].opening must be an object or null`, 400, {
          field: `items[${i}].opening`,
        });
      }
      opening = validatePartyOpeningCreateInput(rec.opening as Record<string, unknown>);
      if (!roles.includes(opening.role)) {
        throw new DomainError(
          'VALIDATION_ERROR',
          `items[${i}].opening.role must be included in items[${i}].roles`,
          400,
          { field: `items[${i}].opening.role` },
        );
      }
    }
    items.push({
      name,
      roles,
      phone,
      address,
      guardianName,
      nid,
      email,
      notes,
      customerGroupName,
      creditLimitMinor,
      opening,
    });
  }
  return { items };
}
