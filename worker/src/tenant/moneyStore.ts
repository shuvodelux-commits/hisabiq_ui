import { DomainError } from '../http/envelope.ts';
import { assertPeriodOpenTx, touchTenantWriteTx } from './backupPeriodStore.ts';
import type { PermissionCode } from '../domain/permissions.ts';
import {
  canonicalWireAccountCode,
  normalizeAccountNameKey,
  parseMoneyAccountCode,
  validateCashCloseInput,
  validateCashReopenInput,
  validateCashStartInput,
  validateCustomerPaymentInput,
  validateDailyCashQuery,
  validateDatedListQuery,
  validateMoneyAccountCreateInput,
  validateMoneyAccountListQuery,
  validateMoneyAccountPatchInput,
  validateMoneyAccountStatementQuery,
  validateMoneyMovementCreateInput,
  validatePaymentVoidInput,
  validateSupplierPaymentInput,
  type CashCloseStatus,
  type CashDifferenceKind,
  type CashSessionStatus,
  type MoneyAccountStatus,
  type MoneyAccountType,
  type ParsedAccountCode,
  type PaymentStatus,
  type StatementKindFilter,
} from '../domain/moneyValidation.ts';
import { generateUlid, isUlid } from '../domain/ulid.ts';

export interface MoneyStoreContext {
  readonly sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  writeAudit(eventType: string, sourceId: string, actorId: string, payload: Record<string, unknown>, nowIso: string): void;
}

// --- DTOs matching src/integration/accounts.ts, src/services/cashSessionApi.ts, counter-single-account.ts, money-transfer.ts ---

export interface MoneyAccountDto {
  id: string;
  name: string;
  type: MoneyAccountType;
  holderName: string | null;
  reference: string | null;
  isDrawer: boolean;
  status: MoneyAccountStatus;
  balanceMinor: number;
  openingAmountMinor: number | null;
  openingDate: string | null;
  version: number;
}

export interface MoneyAccountListDto {
  accounts: MoneyAccountDto[];
  totalCashMinor: number;
  totalBankMinor: number;
  totalMfsMinor: number;
  totalLoanMinor: number;
}

export interface MoneyAccountStatementRowDto {
  journalLineId: string;
  businessDate: string;
  createdAt: string;
  sourceType: string;
  sourceNumber: string;
  sourceId: string | null;
  description: string;
  reference: string;
  amountMinor: number;
  debitMinor: number;
  creditMinor: number;
  runningBalanceMinor: number;
}

export interface MoneyAccountStatementDto {
  accountId: string;
  accountName: string;
  type: MoneyAccountType;
  openingBalanceMinor: number;
  closingBalanceMinor: number;
  totalInMinor: number;
  totalOutMinor: number;
  rows: MoneyAccountStatementRowDto[];
  page: { nextCursor: string | null; hasMore: boolean };
}

export interface CashCloseDto {
  id: string;
  status: CashCloseStatus;
  openingAmountMinor: number;
  cashInMinor: number;
  cashOutMinor: number;
  expectedClosingMinor: number;
  countedClosingMinor: number;
  differenceMinor: number;
  differenceKind: CashDifferenceKind;
  differenceReason: string | null;
  reopenReason: string | null;
  closedAt: string;
  closedByName: string | null;
  supersededAt: string | null;
}

export interface CashDaySessionDto {
  id: string;
  number: string;
  accountId: string;
  accountName: string;
  businessDate: string;
  status: CashSessionStatus;
  openingAmountMinor: number;
  previousClosingMinor: number | null;
  cashInMinor: number;
  cashOutMinor: number;
  expectedClosingMinor: number;
  openedAt: string;
  openedByName: string | null;
  closes: CashCloseDto[];
  version: number;
}

export interface CashDayStatusDto {
  enabled: boolean;
  drawerAccountId: string | null;
  businessDate: string;
  todaySession: CashDaySessionDto | null;
  blockedByDate: string | null;
  blockedSession: CashDaySessionDto | null;
  previousClosingMinor: number | null;
  drawerBalanceMinor: number;
  canReopenToday: boolean;
}

export interface DailyCashRowDto {
  sessionId: string;
  businessDate: string;
  status: CashSessionStatus;
  openingAmountMinor: number;
  cashInMinor: number;
  cashOutMinor: number;
  expectedClosingMinor: number | null;
  countedClosingMinor: number | null;
  differenceMinor: number | null;
  differenceKind: CashDifferenceKind | null;
  differenceReason: string | null;
  wasReopened: boolean;
}

export interface DailyCashHistoryDto {
  rows: DailyCashRowDto[];
  page: { nextCursor: string | null; hasMore: boolean };
}

export interface PostedMoneyTransferDto {
  id: string;
  number: string;
  kind: 'TRANSFER';
  fromAccountCode: string;
  fromAccountName: string;
  toAccountCode: string;
  toAccountName: string;
  amountMinor: number;
  businessDate: string;
  reference: string | null;
  note: string | null;
  createdAt: string;
}

export interface MoneyMovementListDto {
  data: PostedMoneyTransferDto[];
  page: { nextCursor: string | null; hasMore: boolean };
}

export interface CustomerPaymentAllocationDto {
  saleId: string;
  saleNumber: string;
  amountMinor: number;
}

export interface SupplierPaymentAllocationDto {
  purchaseId: string;
  purchaseNumber: string;
  amountMinor: number;
}

export interface CustomerPaymentDto {
  id: string;
  number: string;
  customerPartyId: string;
  customerName: string;
  accountCode: string;
  accountName: string;
  amountMinor: number;
  settledMinor: number;
  advanceMinor: number;
  businessDate: string;
  note: string | null;
  allocations: CustomerPaymentAllocationDto[];
  status: PaymentStatus;
  entryMode: string;
  voidReason: string | null;
  version: number;
}

export interface CustomerPaymentListDto {
  data: CustomerPaymentDto[];
  page: { nextCursor: string | null; hasMore: boolean };
}

export interface SupplierPaymentDto {
  id: string;
  number: string;
  supplierPartyId: string;
  supplierName: string;
  accountCode: string;
  accountName: string;
  amountMinor: number;
  businessDate: string;
  note: string | null;
  allocations: SupplierPaymentAllocationDto[];
  outstandingAfterMinor: number;
  createdAt: string;
  status: PaymentStatus;
  entryMode: string;
  voidReason: string | null;
  version: number;
}

export interface SupplierPaymentListDto {
  data: SupplierPaymentDto[];
  page: { nextCursor: string | null; hasMore: boolean };
}

// --- Internal DB Row Shapes ---

export interface MoneyAccountRow {
  [key: string]: SqlStorageValue;
  id: string;
  code: string;
  name: string;
  name_norm: string;
  type: MoneyAccountType;
  gl_account_code: string;
  is_default: number;
  is_drawer: number;
  holder_name: string | null;
  reference: string | null;
  opening_amount_minor: number | null;
  opening_date: string | null;
  status: MoneyAccountStatus;
  version: number;
  created_at: string;
  updated_at: string;
}

interface CashSessionRow {
  [key: string]: SqlStorageValue;
  id: string;
  number: string;
  account_id: string;
  business_date: string;
  status: CashSessionStatus;
  opening_amount_minor: number;
  previous_closing_minor: number | null;
  opening_je_rowid: number;
  opened_at: string;
  opened_by_id: string;
  opened_by_name: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

interface CashCloseRow {
  [key: string]: SqlStorageValue;
  id: string;
  session_id: string;
  status: CashCloseStatus;
  opening_amount_minor: number;
  cash_in_minor: number;
  cash_out_minor: number;
  expected_closing_minor: number;
  counted_closing_minor: number;
  difference_minor: number;
  difference_kind: CashDifferenceKind;
  difference_reason: string | null;
  reopen_reason: string | null;
  variance_journal_entry_id: string | null;
  closed_at: string;
  closed_by_id: string;
  closed_by_name: string | null;
  superseded_at: string | null;
  created_at: string;
}

export interface JournalLineSpec {
  accountCode: string;
  amountSignedMinor: number;
  partyId?: string | null;
  partyRole?: string | null;
}

// --- Helpers ---

const encoder = new TextEncoder();

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(input));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function hasPerm(perms: ReadonlySet<PermissionCode>, perm: PermissionCode): boolean {
  return perms.has(perm);
}

export function requirePerm(perms: ReadonlySet<PermissionCode>, perm: PermissionCode, message?: string): void {
  if (!hasPerm(perms, perm)) {
    throw new DomainError('FORBIDDEN', message ?? `Missing required permission: ${perm}`, 403);
  }
}

export function canViewAccountType(perms: ReadonlySet<PermissionCode>, type: MoneyAccountType): boolean {
  if (hasPerm(perms, 'money.account.manage')) return true;
  if (type === 'CASH') return hasPerm(perms, 'cash.account.view');
  return hasPerm(perms, 'bank.account.view');
}

function requireAccountViewPerm(perms: ReadonlySet<PermissionCode>, type: MoneyAccountType): void {
  if (!canViewAccountType(perms, type)) {
    throw new DomainError(
      'FORBIDDEN',
      type === 'CASH' ? 'Cash account view permission required' : 'Bank/MFS account view permission required',
      403,
    );
  }
}

export function requirePrefixViewPerm(perms: ReadonlySet<PermissionCode>, prefix: 'CASH' | 'BANK' | 'LOAN'): void {
  requireAccountViewPerm(perms, prefix === 'CASH' ? 'CASH' : 'BANK');
}

export function readActorDisplayName(sql: SqlStorage, actorId: string): string | null {
  const row = sql
    .exec<{ display_name: string }>('SELECT display_name FROM tenant_users WHERE user_id = ? LIMIT 1', actorId)
    .toArray()[0];
  return row ? row.display_name : null;
}

export function readTenantBusinessDate(sql: SqlStorage): string {
  const row = sql
    .exec<{ value: string }>("SELECT value FROM tenant_meta WHERE key = 'timezone' LIMIT 1")
    .toArray()[0];
  const tz = row?.value || 'Asia/Dhaka';
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

export function isCashSessionEnabled(sql: SqlStorage): boolean {
  const row = sql
    .exec<{ value_json: string }>(
      "SELECT value_json FROM business_settings WHERE key = 'setting:cash_session_enabled' LIMIT 1",
    )
    .toArray()[0];
  if (!row) return false;
  try {
    const parsed = JSON.parse(row.value_json);
    return parsed === 'on' || parsed === true;
  } catch {
    return row.value_json === 'on';
  }
}

export function nextSequence(sql: SqlStorage, key: string, prefix: string): string {
  const row = sql.exec<{ value: string }>('SELECT value FROM tenant_meta WHERE key = ? LIMIT 1', key).toArray()[0];
  const nextVal = (row ? Number(row.value) : 0) + 1;
  sql.exec('INSERT OR REPLACE INTO tenant_meta (key, value) VALUES (?, ?)', key, String(nextVal));
  return `${prefix}-${String(nextVal).padStart(6, '0')}`;
}

export function readIdempotencyHit<T>(sql: SqlStorage, scopedKey: string, requestHash: string): T | null {
  const existing = sql
    .exec<{ request_hash: string; response_json: string }>(
      'SELECT request_hash, response_json FROM idempotency_keys WHERE operation_id = ? LIMIT 1',
      scopedKey,
    )
    .toArray()[0];
  if (!existing) return null;
  if (existing.request_hash !== requestHash) {
    throw new DomainError(
      'IDEMPOTENCY_KEY_REUSED',
      'Idempotency-Key was already used with a different request payload',
      409,
    );
  }
  return JSON.parse(existing.response_json) as T;
}

export function saveIdempotency(
  sql: SqlStorage,
  scopedKey: string,
  requestHash: string,
  statusCode: number,
  response: unknown,
  nowIso: string,
): void {
  sql.exec(
    `INSERT INTO idempotency_keys (operation_id, request_hash, status_code, response_json, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    scopedKey,
    requestHash,
    statusCode,
    JSON.stringify(response),
    nowIso,
  );
}

export function resolveOperationId(headerOpId: string | null, bodyOpId: string | null): string {
  const op = headerOpId ?? bodyOpId;
  if (!op || !isUlid(op)) {
    throw new DomainError('VALIDATION_ERROR', 'A valid ULID Idempotency-Key is required', 400, {
      field: 'Idempotency-Key',
    });
  }
  if (headerOpId && bodyOpId && headerOpId !== bodyOpId) {
    throw new DomainError('VALIDATION_ERROR', 'Idempotency-Key header does not match body operationId', 400, {
      field: 'operationId',
    });
  }
  return op;
}

export function postBalancedJournalTx(
  sql: SqlStorage,
  opts: {
    sourceType: string;
    sourceId: string;
    sourceNumber: string;
    businessDate: string;
    description: string;
    reference: string | null;
    lines: readonly JournalLineSpec[];
    nowIso: string;
  },
): string {
  if (opts.lines.length < 2) {
    throw new DomainError('INTERNAL_ERROR', 'Journal entry requires at least two lines', 500);
  }
  let signedSum = 0;
  for (const line of opts.lines) {
    if (!Number.isSafeInteger(line.amountSignedMinor) || line.amountSignedMinor === 0) {
      throw new DomainError('INTERNAL_ERROR', 'Journal line amount must be a non-zero safe integer', 500);
    }
    signedSum += line.amountSignedMinor;
  }
  if (signedSum !== 0) {
    throw new DomainError('ACCOUNTING_IMBALANCE', 'Journal entry failed double-entry balance check', 500);
  }

  assertPeriodOpenTx(sql, opts.businessDate, `post ${opts.sourceType.toLowerCase()}`);
  const entryId = generateUlid();
  sql.exec(
    `INSERT INTO journal_entries (id, source_type, source_id, source_number, business_date, description, reference, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    entryId,
    opts.sourceType,
    opts.sourceId,
    opts.sourceNumber,
    opts.businessDate,
    opts.description,
    opts.reference,
    opts.nowIso,
  );
  touchTenantWriteTx(sql, opts.nowIso);
  for (const line of opts.lines) {
    sql.exec(
      `INSERT INTO journal_lines (id, entry_id, account_code, amount_signed_minor, party_id, party_role)
       VALUES (?, ?, ?, ?, ?, ?)`,
      generateUlid(),
      entryId,
      line.accountCode,
      line.amountSignedMinor,
      line.partyId ?? null,
      line.partyRole ?? null,
    );
  }
  return entryId;
}

function readAccountBalanceMinor(sql: SqlStorage, glAccountCode: string, asOf: string | null = null): number {
  if (asOf) {
    const row = sql
      .exec<{ s: number }>(
        `SELECT COALESCE(SUM(jl.amount_signed_minor), 0) AS s
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         WHERE jl.account_code = ? AND je.business_date <= ?`,
        glAccountCode,
        asOf,
      )
      .one();
    return row.s;
  }
  const row = sql
    .exec<{ s: number }>(
      'SELECT COALESCE(SUM(amount_signed_minor), 0) AS s FROM journal_lines WHERE account_code = ?',
      glAccountCode,
    )
    .one();
  return row.s;
}

function mapAccountDto(sql: SqlStorage, row: MoneyAccountRow, asOf: string | null = null): MoneyAccountDto {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    holderName: row.holder_name,
    reference: row.reference,
    isDrawer: row.is_drawer === 1,
    status: row.status,
    balanceMinor: readAccountBalanceMinor(sql, row.gl_account_code, asOf),
    openingAmountMinor: row.opening_amount_minor,
    openingDate: row.opening_date,
    version: row.version,
  };
}

export function resolveMoneyAccountByCode(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  parsed: ParsedAccountCode,
  field = 'accountCode',
): MoneyAccountRow {
  const canCash = hasPerm(permissions, 'cash.account.view') || hasPerm(permissions, 'money.account.manage');
  const canBank = hasPerm(permissions, 'bank.account.view') || hasPerm(permissions, 'money.account.manage');
  let row: MoneyAccountRow | undefined;
  if (parsed.target === 'MAIN') {
    row = sql
      .exec<MoneyAccountRow>("SELECT * FROM money_accounts WHERE code = 'CASH:MAIN' LIMIT 1")
      .toArray()[0];
  } else {
    row = sql.exec<MoneyAccountRow>('SELECT * FROM money_accounts WHERE id = ? LIMIT 1', parsed.target).toArray()[0];
  }
  if (!row) {
    if (!canCash || !canBank) {
      throw new DomainError('FORBIDDEN', 'Money account access denied', 403);
    }
    throw new DomainError('NOT_FOUND', `Money account not found for ${field}`, 404, { field });
  }
  // Enforce account-type visibility BEFORE status or prefix mismatch checks to prevent existence/type/status/name oracles
  if (!canViewAccountType(permissions, row.type)) {
    throw new DomainError('FORBIDDEN', 'Money account access denied', 403);
  }
  if (row.status !== 'ACTIVE') {
    throw new DomainError('ACCOUNT_INACTIVE', `Money account "${row.name}" is inactive`, 409, { field });
  }
  if (parsed.prefix === 'CASH' && row.type !== 'CASH') {
    throw new DomainError('VALIDATION_ERROR', `${field} prefix CASH does not match account type ${row.type}`, 400, {
      field,
    });
  }
  if (parsed.prefix === 'BANK' && row.type !== 'BANK' && row.type !== 'MFS') {
    throw new DomainError('VALIDATION_ERROR', `${field} prefix BANK does not match account type ${row.type}`, 400, {
      field,
    });
  }
  if (parsed.prefix === 'LOAN' && row.type !== 'LOAN') {
    throw new DomainError('VALIDATION_ERROR', `${field} prefix LOAN does not match account type ${row.type}`, 400, {
      field,
    });
  }
  return row;
}

function readDrawerAccount(sql: SqlStorage): MoneyAccountRow | null {
  return (
    sql
      .exec<MoneyAccountRow>(
        "SELECT * FROM money_accounts WHERE type = 'CASH' AND is_drawer = 1 AND status = 'ACTIVE' LIMIT 1",
      )
      .toArray()[0] ?? null
  );
}

function computeSessionCashFlows(
  sql: SqlStorage,
  glAccountCode: string,
  businessDate: string,
  openingJeRowid: number,
): { cashInMinor: number; cashOutMinor: number } {
  const row = sql
    .exec<{ cash_in: number; cash_out: number }>(
      `SELECT
         COALESCE(SUM(CASE WHEN jl.amount_signed_minor > 0 THEN jl.amount_signed_minor ELSE 0 END), 0) AS cash_in,
         COALESCE(SUM(CASE WHEN jl.amount_signed_minor < 0 THEN -jl.amount_signed_minor ELSE 0 END), 0) AS cash_out
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       WHERE jl.account_code = ?
         AND je.business_date = ?
         AND je.rowid > ?
         AND je.source_type NOT IN ('CASH_SESSION_OPEN', 'CASH_SESSION_CLOSE_VARIANCE', 'CASH_SESSION_REOPEN_REVERSAL')`,
      glAccountCode,
      businessDate,
      openingJeRowid,
    )
    .one();
  return { cashInMinor: row.cash_in, cashOutMinor: row.cash_out };
}

function buildCashSessionDto(sql: SqlStorage, row: CashSessionRow): CashDaySessionDto {
  const acct = sql
    .exec<{ name: string; gl_account_code: string }>(
      'SELECT name, gl_account_code FROM money_accounts WHERE id = ? LIMIT 1',
      row.account_id,
    )
    .one();
  const closes = sql
    .exec<CashCloseRow>(
      'SELECT * FROM cash_session_closes WHERE session_id = ? ORDER BY created_at ASC, id ASC',
      row.id,
    )
    .toArray()
    .map(
      (c): CashCloseDto => ({
        id: c.id,
        status: c.status,
        openingAmountMinor: c.opening_amount_minor,
        cashInMinor: c.cash_in_minor,
        cashOutMinor: c.cash_out_minor,
        expectedClosingMinor: c.expected_closing_minor,
        countedClosingMinor: c.counted_closing_minor,
        differenceMinor: c.difference_minor,
        differenceKind: c.difference_kind,
        differenceReason: c.difference_reason,
        reopenReason: c.reopen_reason,
        closedAt: c.closed_at,
        closedByName: c.closed_by_name,
        supersededAt: c.superseded_at,
      }),
    );

  const activeClose = closes.find((c) => c.status === 'ACTIVE');
  const flows =
    row.status === 'CLOSED' && activeClose
      ? { cashInMinor: activeClose.cashInMinor, cashOutMinor: activeClose.cashOutMinor }
      : computeSessionCashFlows(sql, acct.gl_account_code, row.business_date, row.opening_je_rowid);
  const expectedClosingMinor =
    row.status === 'CLOSED' && activeClose
      ? activeClose.expectedClosingMinor
      : row.opening_amount_minor + flows.cashInMinor - flows.cashOutMinor;

  return {
    id: row.id,
    number: row.number,
    accountId: row.account_id,
    accountName: acct.name,
    businessDate: row.business_date,
    status: row.status,
    openingAmountMinor: row.opening_amount_minor,
    previousClosingMinor: row.previous_closing_minor,
    cashInMinor: flows.cashInMinor,
    cashOutMinor: flows.cashOutMinor,
    expectedClosingMinor,
    openedAt: row.opened_at,
    openedByName: row.opened_by_name,
    closes,
    version: row.version,
  };
}

/**
 * Shared MOD-005 Cash Session ON/OFF gate executed inside transactionSync by every
 * cash-moving writer (transfers, customer receipts, supplier payments, POS, purchases, expenses).
 */
export function assertCashDrawerEligibilityTx(
  sql: SqlStorage,
  account: MoneyAccountRow,
  businessDate: string,
): { sessionId: string | null } {
  if (account.type !== 'CASH') {
    return { sessionId: null };
  }
  const closedSession = sql
    .exec<{ id: string }>(
      "SELECT id FROM cash_sessions WHERE account_id = ? AND business_date = ? AND status = 'CLOSED' LIMIT 1",
      account.id,
      businessDate,
    )
    .toArray()[0];
  if (closedSession) {
    throw new DomainError(
      'CASH_SESSION_CLOSED',
      `Cash session for ${businessDate} is closed; reopen it before posting to this cash account`,
      409,
      { businessDate, sessionId: closedSession.id },
    );
  }
  if (account.is_drawer !== 1) {
    return { sessionId: null };
  }
  if (!isCashSessionEnabled(sql)) {
    return { sessionId: null };
  }

  // Check for an unclosed prior-date session blocking the drawer
  const blocking = sql
    .exec<{ id: string; business_date: string }>(
      `SELECT id, business_date FROM cash_sessions
       WHERE account_id = ? AND status = 'OPEN' AND business_date < ?
       ORDER BY business_date ASC LIMIT 1`,
      account.id,
      businessDate,
    )
    .toArray()[0];
  if (blocking) {
    throw new DomainError(
      'CASH_SESSION_BLOCKED_BY_PRIOR_DAY',
      `Close the open cash session from ${blocking.business_date} before posting cash on ${businessDate}`,
      409,
      { blockedByDate: blocking.business_date },
    );
  }

  const session = sql
    .exec<{ id: string; status: CashSessionStatus }>(
      'SELECT id, status FROM cash_sessions WHERE account_id = ? AND business_date = ? LIMIT 1',
      account.id,
      businessDate,
    )
    .toArray()[0];
  if (!session) {
    throw new DomainError(
      'CASH_SESSION_REQUIRED',
      `Start an open cash session for ${businessDate} before posting to the tracked cash drawer`,
      409,
      { businessDate },
    );
  }
  if (session.status !== 'OPEN') {
    throw new DomainError(
      'CASH_SESSION_CLOSED',
      `Cash session for ${businessDate} is closed; reopen it before posting to the tracked cash drawer`,
      409,
      { businessDate, sessionId: session.id },
    );
  }
  return { sessionId: session.id };
}

// ============================================================================
// 1. MONEY ACCOUNTS & STATEMENTS
// ============================================================================

export function listMoneyAccounts(
  ctx: MoneyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  queryString: string,
): MoneyAccountListDto {
  const canCash = hasPerm(permissions, 'cash.account.view') || hasPerm(permissions, 'money.account.manage');
  const canBank = hasPerm(permissions, 'bank.account.view') || hasPerm(permissions, 'money.account.manage');
  if (!canCash && !canBank) {
    throw new DomainError('FORBIDDEN', 'Money account view permission is required', 403);
  }
  const query = validateMoneyAccountListQuery(queryString);
  const rows = query.includeInactive
    ? ctx.sql
        .exec<MoneyAccountRow>('SELECT * FROM money_accounts ORDER BY is_drawer DESC, type ASC, name_norm ASC, id ASC')
        .toArray()
    : ctx.sql
        .exec<MoneyAccountRow>(
          "SELECT * FROM money_accounts WHERE status = 'ACTIVE' ORDER BY is_drawer DESC, type ASC, name_norm ASC, id ASC",
        )
        .toArray();

  const accounts: MoneyAccountDto[] = [];
  let totalCashMinor = 0;
  let totalBankMinor = 0;
  let totalMfsMinor = 0;
  let totalLoanMinor = 0;

  for (const row of rows) {
    if (!canViewAccountType(permissions, row.type)) continue;
    const dto = mapAccountDto(ctx.sql, row, query.asOf);
    accounts.push(dto);
    if (dto.type === 'CASH') totalCashMinor += dto.balanceMinor;
    else if (dto.type === 'BANK') totalBankMinor += dto.balanceMinor;
    else if (dto.type === 'MFS') totalMfsMinor += dto.balanceMinor;
    else totalLoanMinor += dto.balanceMinor;
  }

  return { accounts, totalCashMinor, totalBankMinor, totalMfsMinor, totalLoanMinor };
}

export async function createMoneyAccountTx(
  ctx: MoneyStoreContext,
  actorId: string,
  permissions: ReadonlySet<PermissionCode>,
  operationIdHeader: string | null,
  rawBody: unknown,
): Promise<MoneyAccountDto> {
  requirePerm(permissions, 'money.account.manage');
  const opId = resolveOperationId(operationIdHeader, null);
  const input = validateMoneyAccountCreateInput(rawBody);
  const scopedKey = `money_acc_create:${opId}`;
  const reqHash = await sha256Hex(JSON.stringify(input));

  return ctx.transactionSync(() => {
    const replay = readIdempotencyHit<MoneyAccountDto>(ctx.sql, scopedKey, reqHash);
    if (replay) return replay;

    const nameNorm = normalizeAccountNameKey(input.name);
    const dup = ctx.sql
      .exec<{ id: string }>("SELECT id FROM money_accounts WHERE name_norm = ? AND status = 'ACTIVE' LIMIT 1", nameNorm)
      .toArray()[0];
    if (dup) {
      throw new DomainError('DUPLICATE_NAME', `An active money account named "${input.name}" already exists`, 409, {
        field: 'name',
      });
    }

    if (input.isDrawer) {
      const currentDrawer = readDrawerAccount(ctx.sql);
      if (currentDrawer) {
        const openSession = ctx.sql
          .exec<{ id: string }>(
            "SELECT id FROM cash_sessions WHERE account_id = ? AND status = 'OPEN' LIMIT 1",
            currentDrawer.id,
          )
          .toArray()[0];
        if (openSession) {
          throw new DomainError(
            'CASH_SESSION_OPEN',
            'Close the active cash session before reassigning the tracked cash drawer',
            409,
          );
        }
        ctx.sql.exec('UPDATE money_accounts SET is_drawer = 0, version = version + 1 WHERE id = ?', currentDrawer.id);
      }
    }

    const nowIso = new Date().toISOString();
    const accountId = generateUlid();
    const glCode = canonicalWireAccountCode(accountId, input.type);
    const glKind = input.type === 'LOAN' ? 'LIABILITY' : 'ASSET';
    const glSide = input.type === 'LOAN' ? 'CREDIT' : 'DEBIT';

    ctx.sql.exec(
      `INSERT INTO accounts_gl (code, name, kind, normal_side, is_system) VALUES (?, ?, ?, ?, 0)`,
      glCode,
      input.name,
      glKind,
      glSide,
    );

    ctx.sql.exec(
      `INSERT INTO money_accounts (
         id, code, name, name_norm, type, gl_account_code, is_default, is_drawer,
         holder_name, reference, opening_amount_minor, opening_date, status, version, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 'ACTIVE', 1, ?, ?)`,
      accountId,
      glCode,
      input.name,
      nameNorm,
      input.type,
      glCode,
      input.isDrawer ? 1 : 0,
      input.holderName,
      input.reference,
      input.openingAmountMinor,
      input.openingDate,
      nowIso,
      nowIso,
    );

    if (input.openingAmountMinor !== null && input.openingAmountMinor > 0 && input.openingDate) {
      const lines: JournalLineSpec[] =
        input.type === 'LOAN'
          ? [
              { accountCode: 'OPENING_EQUITY', amountSignedMinor: input.openingAmountMinor },
              { accountCode: glCode, amountSignedMinor: -input.openingAmountMinor },
            ]
          : [
              { accountCode: glCode, amountSignedMinor: input.openingAmountMinor },
              { accountCode: 'OPENING_EQUITY', amountSignedMinor: -input.openingAmountMinor },
            ];
      postBalancedJournalTx(ctx.sql, {
        sourceType: 'MONEY_ACCOUNT_OPENING',
        sourceId: accountId,
        sourceNumber: `ACC-OPN-${accountId.slice(-6)}`,
        businessDate: input.openingDate,
        description: `Opening balance for ${input.name}`,
        reference: input.reference,
        lines,
        nowIso,
      });
    }

    const created = ctx.sql.exec<MoneyAccountRow>('SELECT * FROM money_accounts WHERE id = ?', accountId).one();
    const dto = mapAccountDto(ctx.sql, created);
    saveIdempotency(ctx.sql, scopedKey, reqHash, 201, dto, nowIso);
    ctx.writeAudit('money.account.created', accountId, actorId, { name: dto.name, type: dto.type }, nowIso);
    return dto;
  });
}

export function patchMoneyAccountTx(
  ctx: MoneyStoreContext,
  actorId: string,
  permissions: ReadonlySet<PermissionCode>,
  accountId: string,
  rawBody: unknown,
): MoneyAccountDto {
  requirePerm(permissions, 'money.account.manage');
  if (!isUlid(accountId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid accountId ULID', 400, { field: 'id' });
  }
  const input = validateMoneyAccountPatchInput(rawBody);

  return ctx.transactionSync(() => {
    const existing = ctx.sql
      .exec<MoneyAccountRow>('SELECT * FROM money_accounts WHERE id = ? LIMIT 1', accountId)
      .toArray()[0];
    if (!existing) {
      throw new DomainError('NOT_FOUND', 'Money account not found', 404);
    }
    if (existing.version !== input.expectedVersion) {
      throw new DomainError('VERSION_CONFLICT', 'Money account was modified concurrently; reload before saving', 409);
    }
    if (input.isDrawer === true && existing.type !== 'CASH') {
      throw new DomainError('VALIDATION_ERROR', 'Only CASH accounts can be designated as the tracked cash drawer', 400);
    }

    const nextStatus = input.status ?? existing.status;
    const nextIsDrawer = input.isDrawer !== undefined ? (input.isDrawer ? 1 : 0) : existing.is_drawer;
    if (input.isDrawer === true && nextStatus !== 'ACTIVE') {
      throw new DomainError('VALIDATION_ERROR', 'Only an ACTIVE CASH account can be designated as the tracked cash drawer', 400, {
        field: 'isDrawer',
      });
    }
    if (nextStatus === 'INACTIVE' && existing.is_drawer === 1) {
      const openSession = ctx.sql
        .exec<{ id: string }>(
          "SELECT id FROM cash_sessions WHERE account_id = ? AND status = 'OPEN' LIMIT 1",
          accountId,
        )
        .toArray()[0];
      if (openSession) {
        throw new DomainError('CASH_SESSION_OPEN', 'Cannot deactivate the cash drawer while a session is open', 409);
      }
      const otherCash = ctx.sql
        .exec<{ c: number }>(
          "SELECT COUNT(*) AS c FROM money_accounts WHERE type = 'CASH' AND status = 'ACTIVE' AND id != ?",
          accountId,
        )
        .one().c;
      if (otherCash === 0) {
        throw new DomainError('LAST_CASH_ACCOUNT', 'Cannot deactivate the last active CASH account', 409);
      }
      throw new DomainError(
        'SOLE_CASH_DRAWER',
        'Assign another active CASH account as the tracked drawer before deactivating the current drawer',
        409,
      );
    }
    if (nextStatus === 'INACTIVE' && existing.status === 'ACTIVE' && existing.type === 'CASH') {
      const otherCash = ctx.sql
        .exec<{ c: number }>(
          "SELECT COUNT(*) AS c FROM money_accounts WHERE type = 'CASH' AND status = 'ACTIVE' AND id != ?",
          accountId,
        )
        .one().c;
      if (otherCash === 0) {
        throw new DomainError('LAST_CASH_ACCOUNT', 'Cannot deactivate the last active CASH account', 409);
      }
    }
    if (input.isDrawer === false && existing.is_drawer === 1) {
      const openSession = ctx.sql
        .exec<{ id: string }>(
          "SELECT id FROM cash_sessions WHERE account_id = ? AND status = 'OPEN' LIMIT 1",
          accountId,
        )
        .toArray()[0];
      if (openSession) {
        throw new DomainError('CASH_SESSION_OPEN', 'Cannot unset tracked drawer while a cash session is open', 409);
      }
      throw new DomainError(
        'SOLE_CASH_DRAWER',
        'Assign another active CASH account as the tracked drawer instead of unsetting the sole drawer',
        409,
      );
    }

    const nextName = input.name ?? existing.name;
    const nextNameNorm = normalizeAccountNameKey(nextName);
    if (nextStatus === 'ACTIVE' && (nextNameNorm !== existing.name_norm || existing.status !== 'ACTIVE')) {
      const dup = ctx.sql
        .exec<{ id: string }>(
          "SELECT id FROM money_accounts WHERE name_norm = ? AND status = 'ACTIVE' AND id != ? LIMIT 1",
          nextNameNorm,
          accountId,
        )
        .toArray()[0];
      if (dup) {
        throw new DomainError('DUPLICATE_NAME', `An active money account named "${nextName}" already exists`, 409, {
          field: 'name',
        });
      }
    }

    if (input.isDrawer === true && existing.is_drawer === 0) {
      const prevDrawer = readDrawerAccount(ctx.sql);
      if (prevDrawer && prevDrawer.id !== accountId) {
        const openSession = ctx.sql
          .exec<{ id: string }>(
            "SELECT id FROM cash_sessions WHERE account_id = ? AND status = 'OPEN' LIMIT 1",
            prevDrawer.id,
          )
          .toArray()[0];
        if (openSession) {
          throw new DomainError(
            'CASH_SESSION_OPEN',
            'Close the active cash session before reassigning the tracked cash drawer',
            409,
          );
        }
        ctx.sql.exec('UPDATE money_accounts SET is_drawer = 0, version = version + 1 WHERE id = ?', prevDrawer.id);
      }
    }

    const nowIso = new Date().toISOString();
    const nextHolder = input.holderName !== undefined ? input.holderName : existing.holder_name;
    const nextRef = input.reference !== undefined ? input.reference : existing.reference;
    const effectiveDrawer = nextStatus === 'INACTIVE' ? 0 : nextIsDrawer;

    ctx.sql.exec(
      `UPDATE money_accounts
       SET name = ?, name_norm = ?, holder_name = ?, reference = ?, status = ?, is_drawer = ?, version = version + 1, updated_at = ?
       WHERE id = ?`,
      nextName,
      nextNameNorm,
      nextHolder,
      nextRef,
      nextStatus,
      effectiveDrawer,
      nowIso,
      accountId,
    );
    ctx.sql.exec('UPDATE accounts_gl SET name = ? WHERE code = ?', nextName, existing.gl_account_code);

    const updated = ctx.sql.exec<MoneyAccountRow>('SELECT * FROM money_accounts WHERE id = ?', accountId).one();
    const dto = mapAccountDto(ctx.sql, updated);
    ctx.writeAudit('money.account.updated', accountId, actorId, { version: dto.version, status: dto.status }, nowIso);
    return dto;
  });
}

function statementKindPredicate(kind: StatementKindFilter): { clause: string; params: SqlStorageValue[] } {
  if (kind === 'ALL') return { clause: '', params: [] };
  if (kind === 'SALE') {
    return { clause: "AND je.source_type IN ('SALE', 'SALE_RETURN', 'CUSTOMER_PAYMENT', 'CUSTOMER_PAYMENT_VOID')", params: [] };
  }
  if (kind === 'PURCHASE') {
    return { clause: "AND je.source_type IN ('PURCHASE', 'PURCHASE_RETURN', 'SUPPLIER_PAYMENT', 'SUPPLIER_PAYMENT_VOID')", params: [] };
  }
  if (kind === 'EXPENSE') {
    return { clause: "AND je.source_type IN ('EXPENSE', 'EXPENSE_PAYMENT')", params: [] };
  }
  if (kind === 'MOVEMENT') {
    return {
      clause: "AND je.source_type IN ('MONEY_MOVEMENT', 'CASH_SESSION_OPEN', 'CASH_SESSION_CLOSE_VARIANCE', 'CASH_SESSION_REOPEN_REVERSAL')",
      params: [],
    };
  }
  return {
    clause:
      "AND je.source_type NOT IN ('SALE', 'SALE_RETURN', 'CUSTOMER_PAYMENT', 'CUSTOMER_PAYMENT_VOID', 'PURCHASE', 'PURCHASE_RETURN', 'SUPPLIER_PAYMENT', 'SUPPLIER_PAYMENT_VOID', 'EXPENSE', 'EXPENSE_PAYMENT', 'MONEY_MOVEMENT', 'CASH_SESSION_OPEN', 'CASH_SESSION_CLOSE_VARIANCE', 'CASH_SESSION_REOPEN_REVERSAL')",
    params: [],
  };
}

export function readMoneyAccountStatement(
  ctx: MoneyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  accountId: string,
  queryString: string,
): MoneyAccountStatementDto {
  const canCash = hasPerm(permissions, 'cash.account.view') || hasPerm(permissions, 'money.account.manage');
  const canBank = hasPerm(permissions, 'bank.account.view') || hasPerm(permissions, 'money.account.manage');
  if (!canCash && !canBank) {
    throw new DomainError('FORBIDDEN', 'Money account view permission is required', 403);
  }
  if (!isUlid(accountId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid accountId ULID', 400, { field: 'id' });
  }
  const acct = ctx.sql
    .exec<MoneyAccountRow>('SELECT * FROM money_accounts WHERE id = ? LIMIT 1', accountId)
    .toArray()[0];
  if (!acct) {
    if (!canCash || !canBank) {
      throw new DomainError('FORBIDDEN', 'Account statement access denied', 403);
    }
    throw new DomainError('NOT_FOUND', 'Money account not found', 404);
  }
  if (!canViewAccountType(permissions, acct.type)) {
    throw new DomainError('FORBIDDEN', 'Account statement access denied', 403);
  }
  const query = validateMoneyAccountStatementQuery(queryString);

  interface StmtDbRow {
    [key: string]: SqlStorageValue;
    journal_line_id: string;
    business_date: string;
    created_at: string;
    source_type: string;
    source_number: string | null;
    source_id: string;
    description: string | null;
    reference: string | null;
    amount_signed_minor: number;
    running_balance_minor: number;
  }

  let openingBalanceMinor = 0;
  if (query.fromDate) {
    openingBalanceMinor = ctx.sql
      .exec<{ s: number }>(
        `SELECT COALESCE(SUM(jl.amount_signed_minor), 0) AS s
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         WHERE jl.account_code = ? AND je.business_date < ?`,
        acct.gl_account_code,
        query.fromDate,
      )
      .one().s;
  }

  const filterParts: string[] = [];
  const params: SqlStorageValue[] = [acct.gl_account_code];
  if (query.fromDate) {
    filterParts.push('s.business_date >= ?');
    params.push(query.fromDate);
  }
  if (query.toDate) {
    filterParts.push('s.business_date <= ?');
    params.push(query.toDate);
  }
  const kindFilter = statementKindPredicate(query.kind);
  if (kindFilter.clause) {
    filterParts.push(kindFilter.clause.replace(/^AND\s+/, '').replace(/\bje\./g, 's.'));
    params.push(...kindFilter.params);
  }
  if (query.search) {
    const like = `%${escapeLike(query.search.toLowerCase())}%`;
    filterParts.push(
      "(LOWER(COALESCE(s.source_number, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(s.description, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(s.reference, '')) LIKE ? ESCAPE '\\' OR LOWER(s.source_type) LIKE ? ESCAPE '\\')",
    );
    params.push(like, like, like, like);
  }

  // Compute true chronological running balances across ALL lines for this account BEFORE applying kind/search filters
  const allMatching = ctx.sql
    .exec<StmtDbRow>(
      `WITH chronological AS (
         SELECT
           jl.id AS journal_line_id,
           je.business_date,
           je.created_at,
           je.source_type,
           je.source_number,
           je.source_id,
           je.description,
           je.reference,
           jl.amount_signed_minor,
           SUM(jl.amount_signed_minor) OVER (
             ORDER BY je.business_date ASC, jl.id ASC
             ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
           ) AS running_balance_minor
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         WHERE jl.account_code = ?
       )
       SELECT *
       FROM chronological s
       ${filterParts.length ? `WHERE ${filterParts.join(' AND ')}` : ''}
       ORDER BY s.business_date ASC, s.journal_line_id ASC`,
      ...params,
    )
    .toArray();

  const fullRows: MoneyAccountStatementRowDto[] = allMatching.map((r) => {
    const amt = r.amount_signed_minor;
    const debitMinor = amt > 0 ? amt : 0;
    const creditMinor = amt < 0 ? -amt : 0;
    return {
      journalLineId: r.journal_line_id,
      businessDate: r.business_date,
      createdAt: r.created_at,
      sourceType: r.source_type,
      sourceNumber: r.source_number ?? r.source_id,
      sourceId: isUlid(r.source_id) ? r.source_id : null,
      description: r.description ?? r.source_type,
      reference: r.reference ?? '',
      amountMinor: amt,
      debitMinor,
      creditMinor,
      runningBalanceMinor: r.running_balance_minor,
    };
  });

  let startIdx = 0;
  if (query.cursor) {
    const found = fullRows.findIndex((r) => r.journalLineId === query.cursor);
    if (found < 0) {
      throw new DomainError('INVALID_CURSOR', 'Pagination cursor was not found in the current statement', 400, {
        field: 'cursor',
      });
    }
    startIdx = found + 1;
  }

  const pageRows = fullRows.slice(startIdx, startIdx + query.limit);
  const hasMore = startIdx + query.limit < fullRows.length;
  const nextCursor = hasMore && pageRows.length > 0 ? pageRows[pageRows.length - 1].journalLineId : null;

  const pageOpening =
    startIdx > 0 && fullRows[startIdx - 1]
      ? fullRows[startIdx - 1].runningBalanceMinor
      : openingBalanceMinor;
  let totalInMinor = 0;
  let totalOutMinor = 0;
  for (const r of pageRows) {
    totalInMinor += r.debitMinor;
    totalOutMinor += r.creditMinor;
  }
  const closingBalanceMinor = readAccountBalanceMinor(ctx.sql, acct.gl_account_code);

  return {
    accountId: acct.id,
    accountName: acct.name,
    type: acct.type,
    openingBalanceMinor: pageOpening,
    closingBalanceMinor,
    totalInMinor,
    totalOutMinor,
    rows: pageRows,
    page: { nextCursor, hasMore },
  };
}

// ============================================================================
// 2. CASH SESSIONS (MOD-005 ON/OFF LIFECYCLE)
// ============================================================================

export function getCashDayStatus(
  ctx: MoneyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
): CashDayStatusDto {
  requirePerm(permissions, 'cash.daily.view');
  const enabled = isCashSessionEnabled(ctx.sql);
  const businessDate = readTenantBusinessDate(ctx.sql);
  const drawer = readDrawerAccount(ctx.sql);
  const drawerAccountId = drawer ? drawer.id : null;
  const drawerBalanceMinor = drawer ? readAccountBalanceMinor(ctx.sql, drawer.gl_account_code) : 0;

  let previousClosingMinor: number | null = null;
  if (drawer) {
    const lastClose = ctx.sql
      .exec<{ counted_closing_minor: number }>(
        `SELECT c.counted_closing_minor
         FROM cash_session_closes c
         JOIN cash_sessions s ON s.id = c.session_id
         WHERE s.account_id = ? AND c.status = 'ACTIVE' AND s.business_date < ?
         ORDER BY s.business_date DESC, c.created_at DESC
         LIMIT 1`,
        drawer.id,
        businessDate,
      )
      .toArray()[0];
    if (lastClose) previousClosingMinor = lastClose.counted_closing_minor;
  }

  // Strictly match src/integration/connected-counter-cash-day.ts:67-68 when OFF
  if (!enabled || !drawer) {
    return {
      enabled,
      drawerAccountId,
      businessDate,
      todaySession: null,
      blockedByDate: null,
      blockedSession: null,
      previousClosingMinor,
      drawerBalanceMinor,
      canReopenToday: false,
    };
  }

  const blockingRow = ctx.sql
    .exec<CashSessionRow>(
      `SELECT * FROM cash_sessions
       WHERE account_id = ? AND status = 'OPEN' AND business_date < ?
       ORDER BY business_date ASC LIMIT 1`,
      drawer.id,
      businessDate,
    )
    .toArray()[0];

  const todayRow = ctx.sql
    .exec<CashSessionRow>(
      'SELECT * FROM cash_sessions WHERE account_id = ? AND business_date = ? LIMIT 1',
      drawer.id,
      businessDate,
    )
    .toArray()[0];

  const blockedSession = blockingRow ? buildCashSessionDto(ctx.sql, blockingRow) : null;
  const blockedByDate = blockingRow ? blockingRow.business_date : null;
  const todaySession = todayRow ? buildCashSessionDto(ctx.sql, todayRow) : null;
  const canReopenToday = Boolean(
    todaySession &&
      todaySession.status === 'CLOSED' &&
      !blockedSession &&
      hasPerm(permissions, 'cash.session.start'),
  );

  return {
    enabled: true,
    drawerAccountId: drawer.id,
    businessDate,
    todaySession,
    blockedByDate,
    blockedSession,
    previousClosingMinor,
    drawerBalanceMinor,
    canReopenToday,
  };
}

export function listDailyCashHistory(
  ctx: MoneyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  queryString: string,
): DailyCashHistoryDto {
  requirePerm(permissions, 'cash.daily.view');
  const query = validateDailyCashQuery(queryString);
  const drawer = readDrawerAccount(ctx.sql);
  if (!drawer) {
    return { rows: [], page: { nextCursor: null, hasMore: false } };
  }

  const allSessions = ctx.sql
    .exec<CashSessionRow>(
      'SELECT * FROM cash_sessions WHERE account_id = ? ORDER BY business_date DESC, id DESC',
      drawer.id,
    )
    .toArray();

  let startIdx = 0;
  if (query.cursor) {
    const idx = allSessions.findIndex((s) => s.id === query.cursor);
    if (idx < 0) {
      throw new DomainError('INVALID_CURSOR', 'Pagination cursor was not found in daily cash history', 400, {
        field: 'cursor',
      });
    }
    startIdx = idx + 1;
  }

  const slice = allSessions.slice(startIdx, startIdx + query.limit);
  const hasMore = startIdx + query.limit < allSessions.length;
  const nextCursor = hasMore && slice.length > 0 ? slice[slice.length - 1].id : null;

  const rows: DailyCashRowDto[] = slice.map((s) => {
    const dto = buildCashSessionDto(ctx.sql, s);
    const activeClose = dto.closes.find((c) => c.status === 'ACTIVE') ?? null;
    const wasReopened = dto.closes.some((c) => c.status === 'SUPERSEDED');
    return {
      sessionId: dto.id,
      businessDate: dto.businessDate,
      status: dto.status,
      openingAmountMinor: dto.openingAmountMinor,
      cashInMinor: dto.cashInMinor,
      cashOutMinor: dto.cashOutMinor,
      expectedClosingMinor: dto.status === 'CLOSED' && activeClose ? activeClose.expectedClosingMinor : dto.expectedClosingMinor,
      countedClosingMinor: activeClose ? activeClose.countedClosingMinor : null,
      differenceMinor: activeClose ? activeClose.differenceMinor : null,
      differenceKind: activeClose ? activeClose.differenceKind : null,
      differenceReason: activeClose ? activeClose.differenceReason : null,
      wasReopened,
    };
  });

  return { rows, page: { nextCursor, hasMore } };
}

function resolveOpeningCounterpartGlCode(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  code: string,
  drawerId: string,
  businessDate: string,
  delta: number,
): string {
  if (code === 'OWNER_CURRENT_ACCOUNT') {
    return delta > 0 ? 'OWNER_CAPITAL' : 'OWNER_DRAWINGS';
  }
  if (code === 'OWNER_CAPITAL' || code === 'OWNER_DRAWINGS' || code === 'OPENING_EQUITY') {
    return code;
  }
  const parsed = parseMoneyAccountCode(code, 'counterpartAccountCode');
  if (parsed.prefix === 'LOAN') {
    throw new DomainError('VALIDATION_ERROR', 'Loan account cannot be used as cash session opening counterpart', 400);
  }
  requirePrefixViewPerm(permissions, parsed.prefix);
  const acct = resolveMoneyAccountByCode(sql, permissions, parsed, 'counterpartAccountCode');
  if (acct.id === drawerId) {
    throw new DomainError('VALIDATION_ERROR', 'counterpartAccountCode cannot be the cash drawer itself', 400);
  }
  assertCashDrawerEligibilityTx(sql, acct, businessDate);
  return acct.gl_account_code;
}

export async function startCashDayTx(
  ctx: MoneyStoreContext,
  actorId: string,
  permissions: ReadonlySet<PermissionCode>,
  operationIdHeader: string | null,
  rawBody: unknown,
): Promise<CashDaySessionDto> {
  requirePerm(permissions, 'cash.session.start');
  const input = validateCashStartInput(rawBody);
  // Pre-check counterpart account-type permission before DB lookup to prevent existence oracles (P1-5)
  if (
    input.counterpartAccountCode &&
    input.counterpartAccountCode !== 'OWNER_CURRENT_ACCOUNT' &&
    input.counterpartAccountCode !== 'OWNER_CAPITAL' &&
    input.counterpartAccountCode !== 'OWNER_DRAWINGS' &&
    input.counterpartAccountCode !== 'OPENING_EQUITY'
  ) {
    const parsedCp = parseMoneyAccountCode(input.counterpartAccountCode, 'counterpartAccountCode');
    if (parsedCp.prefix === 'LOAN') {
      throw new DomainError('VALIDATION_ERROR', 'Loan account cannot be used as cash session opening counterpart', 400);
    }
    requirePrefixViewPerm(permissions, parsedCp.prefix);
  }
  const opId = resolveOperationId(operationIdHeader, input.operationId);
  const scopedKey = `cash_start:${opId}`;
  const reqHash = await sha256Hex(
    JSON.stringify({
      businessDate: input.businessDate,
      openingAmountMinor: input.openingAmountMinor,
      counterpartAccountCode: input.counterpartAccountCode,
      note: input.note,
    }),
  );

  return ctx.transactionSync(() => {
    const replay = readIdempotencyHit<CashDaySessionDto>(ctx.sql, scopedKey, reqHash);
    if (replay) return replay;

    if (!isCashSessionEnabled(ctx.sql)) {
      throw new DomainError('CASH_SESSION_DISABLED', 'Cash sessions are currently turned OFF in business settings', 409);
    }

    const today = readTenantBusinessDate(ctx.sql);
    if (input.businessDate > today) {
      throw new DomainError('VALIDATION_ERROR', `Cannot start a cash session for a future date (${input.businessDate})`, 400, {
        field: 'businessDate',
      });
    }

    const drawer = readDrawerAccount(ctx.sql);
    if (!drawer) {
      throw new DomainError('DRAWER_NOT_FOUND', 'No active tracked cash drawer account exists', 409);
    }

    const existingSameDate = ctx.sql
      .exec<{ id: string }>(
        'SELECT id FROM cash_sessions WHERE account_id = ? AND business_date = ? LIMIT 1',
        drawer.id,
        input.businessDate,
      )
      .toArray()[0];
    if (existingSameDate) {
      throw new DomainError(
        'SESSION_ALREADY_EXISTS',
        `A cash session already exists for ${input.businessDate}; reopen it instead`,
        409,
      );
    }

    const priorOpen = ctx.sql
      .exec<{ id: string; business_date: string }>(
        "SELECT id, business_date FROM cash_sessions WHERE status = 'OPEN' LIMIT 1",
      )
      .toArray()[0];
    if (priorOpen) {
      throw new DomainError(
        'PREVIOUS_SESSION_OPEN',
        `Close open cash session (${priorOpen.business_date}) before starting a new session`,
        409,
        { blockedByDate: priorOpen.business_date },
      );
    }

    const newerSession = ctx.sql
      .exec<{ id: string; business_date: string }>(
        'SELECT id, business_date FROM cash_sessions WHERE account_id = ? AND business_date > ? LIMIT 1',
        drawer.id,
        input.businessDate,
      )
      .toArray()[0];
    if (newerSession) {
      throw new DomainError(
        'BACKDATED_SESSION_CONFLICT',
        `Cannot start a backdated cash session for ${input.businessDate} when a newer session (${newerSession.business_date}) already exists`,
        409,
      );
    }

    const nowIso = new Date().toISOString();
    const sessionId = generateUlid();
    const sessionNumber = nextSequence(ctx.sql, 'cs_seq', 'CS');
    const drawerBalance = readAccountBalanceMinor(ctx.sql, drawer.gl_account_code);

    const lastClose = ctx.sql
      .exec<{ counted_closing_minor: number }>(
        `SELECT c.counted_closing_minor
         FROM cash_session_closes c
         JOIN cash_sessions s ON s.id = c.session_id
         WHERE s.account_id = ? AND c.status = 'ACTIVE' AND s.business_date < ?
         ORDER BY s.business_date DESC, c.created_at DESC LIMIT 1`,
        drawer.id,
        input.businessDate,
      )
      .toArray()[0];
    const previousClosingMinor = lastClose ? lastClose.counted_closing_minor : null;

    const delta = input.openingAmountMinor - drawerBalance;
    if (delta !== 0) {
      if (!input.counterpartAccountCode) {
        throw new DomainError(
          'VALIDATION_ERROR',
          'counterpartAccountCode is required when openingAmountMinor differs from current drawer balance',
          400,
          { field: 'counterpartAccountCode', drawerBalanceMinor: String(drawerBalance) },
        );
      }
      const counterpartGl = resolveOpeningCounterpartGlCode(
        ctx.sql,
        permissions,
        input.counterpartAccountCode,
        drawer.id,
        input.businessDate,
        delta,
      );
      postBalancedJournalTx(ctx.sql, {
        sourceType: 'CASH_SESSION_OPEN',
        sourceId: sessionId,
        sourceNumber: sessionNumber,
        businessDate: input.businessDate,
        description: input.note ?? `Cash session ${sessionNumber} opening float adjustment`,
        reference: sessionNumber,
        lines:
          delta > 0
            ? [
                { accountCode: drawer.gl_account_code, amountSignedMinor: delta },
                { accountCode: counterpartGl, amountSignedMinor: -delta },
              ]
            : [
                { accountCode: counterpartGl, amountSignedMinor: -delta },
                { accountCode: drawer.gl_account_code, amountSignedMinor: delta },
              ],
        nowIso,
      });
    }

    assertPeriodOpenTx(ctx.sql, input.businessDate, 'open cash session');
    const openingJeRowid = ctx.sql
      .exec<{ m: number }>('SELECT COALESCE(MAX(rowid), 0) AS m FROM journal_entries')
      .one().m;
    const actorName = readActorDisplayName(ctx.sql, actorId);
    touchTenantWriteTx(ctx.sql, nowIso);

    ctx.sql.exec(
      `INSERT INTO cash_sessions (
         id, number, account_id, business_date, status, opening_amount_minor, previous_closing_minor,
         opening_je_rowid, opened_at, opened_by_id, opened_by_name, version, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'OPEN', ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      sessionId,
      sessionNumber,
      drawer.id,
      input.businessDate,
      input.openingAmountMinor,
      previousClosingMinor,
      openingJeRowid,
      nowIso,
      actorId,
      actorName,
      nowIso,
      nowIso,
    );

    const row = ctx.sql.exec<CashSessionRow>('SELECT * FROM cash_sessions WHERE id = ?', sessionId).one();
    const dto = buildCashSessionDto(ctx.sql, row);
    saveIdempotency(ctx.sql, scopedKey, reqHash, 201, dto, nowIso);
    ctx.writeAudit(
      'cash.session.started',
      sessionId,
      actorId,
      { number: sessionNumber, businessDate: input.businessDate, openingAmountMinor: input.openingAmountMinor },
      nowIso,
    );
    return dto;
  });
}

export async function closeCashDayTx(
  ctx: MoneyStoreContext,
  actorId: string,
  permissions: ReadonlySet<PermissionCode>,
  sessionId: string,
  operationIdHeader: string | null,
  rawBody: unknown,
): Promise<CashDaySessionDto> {
  requirePerm(permissions, 'cash.session.close');
  if (!isUlid(sessionId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid sessionId ULID', 400, { field: 'sessionId' });
  }
  const input = validateCashCloseInput(rawBody);
  const opId = resolveOperationId(operationIdHeader, input.operationId);
  const scopedKey = `cash_close:${opId}`;
  const reqHash = await sha256Hex(
    JSON.stringify({ sessionId, countedClosingMinor: input.countedClosingMinor, reason: input.reason }),
  );

  return ctx.transactionSync(() => {
    const replay = readIdempotencyHit<CashDaySessionDto>(ctx.sql, scopedKey, reqHash);
    if (replay) return replay;

    const session = ctx.sql
      .exec<CashSessionRow>('SELECT * FROM cash_sessions WHERE id = ? LIMIT 1', sessionId)
      .toArray()[0];
    if (!session) {
      throw new DomainError('NOT_FOUND', 'Cash session not found', 404);
    }
    if (session.status !== 'OPEN') {
      throw new DomainError('SESSION_NOT_OPEN', 'Cash session is already closed', 409);
    }

    const acct = ctx.sql
      .exec<MoneyAccountRow>('SELECT * FROM money_accounts WHERE id = ? LIMIT 1', session.account_id)
      .one();
    const flows = computeSessionCashFlows(ctx.sql, acct.gl_account_code, session.business_date, session.opening_je_rowid);
    const expectedClosingMinor = session.opening_amount_minor + flows.cashInMinor - flows.cashOutMinor;
    const differenceMinor = input.countedClosingMinor - expectedClosingMinor;
    const differenceKind: CashDifferenceKind =
      differenceMinor === 0 ? 'MATCHED' : differenceMinor < 0 ? 'SHORT' : 'OVER';

    if (differenceMinor !== 0 && !input.reason) {
      throw new DomainError(
        'VALIDATION_ERROR',
        'A reason is required when counted closing cash differs from expected balance',
        400,
        { field: 'reason', differenceMinor: String(differenceMinor), differenceKind },
      );
    }

    const nowIso = new Date().toISOString();
    assertPeriodOpenTx(ctx.sql, session.business_date, 'close cash session');
    touchTenantWriteTx(ctx.sql, nowIso);
    const closeId = generateUlid();
    let varianceJeId: string | null = null;

    if (differenceMinor !== 0) {
      const absDiff = Math.abs(differenceMinor);
      varianceJeId = postBalancedJournalTx(ctx.sql, {
        sourceType: 'CASH_SESSION_CLOSE_VARIANCE',
        sourceId: closeId,
        sourceNumber: session.number,
        businessDate: session.business_date,
        description: `Cash ${differenceKind.toLowerCase()} variance on ${session.number}: ${input.reason}`,
        reference: session.number,
        lines:
          differenceMinor < 0
            ? [
                { accountCode: 'CASH_OVER_SHORT', amountSignedMinor: absDiff },
                { accountCode: acct.gl_account_code, amountSignedMinor: -absDiff },
              ]
            : [
                { accountCode: acct.gl_account_code, amountSignedMinor: absDiff },
                { accountCode: 'CASH_OVER_SHORT', amountSignedMinor: -absDiff },
              ],
        nowIso,
      });
    }

    const actorName = readActorDisplayName(ctx.sql, actorId);
    ctx.sql.exec(
      `INSERT INTO cash_session_closes (
         id, session_id, status, opening_amount_minor, cash_in_minor, cash_out_minor,
         expected_closing_minor, counted_closing_minor, difference_minor, difference_kind,
         difference_reason, reopen_reason, variance_journal_entry_id,
         closed_at, closed_by_id, closed_by_name, superseded_at, created_at
       ) VALUES (?, ?, 'ACTIVE', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?)`,
      closeId,
      sessionId,
      session.opening_amount_minor,
      flows.cashInMinor,
      flows.cashOutMinor,
      expectedClosingMinor,
      input.countedClosingMinor,
      differenceMinor,
      differenceKind,
      input.reason,
      varianceJeId,
      nowIso,
      actorId,
      actorName,
      nowIso,
    );

    ctx.sql.exec(
      `UPDATE cash_sessions SET status = 'CLOSED', version = version + 1, updated_at = ? WHERE id = ?`,
      nowIso,
      sessionId,
    );

    const updated = ctx.sql.exec<CashSessionRow>('SELECT * FROM cash_sessions WHERE id = ?', sessionId).one();
    const dto = buildCashSessionDto(ctx.sql, updated);
    saveIdempotency(ctx.sql, scopedKey, reqHash, 200, dto, nowIso);
    ctx.writeAudit(
      'cash.session.closed',
      sessionId,
      actorId,
      {
        number: session.number,
        expectedClosingMinor,
        countedClosingMinor: input.countedClosingMinor,
        differenceMinor,
        differenceKind,
      },
      nowIso,
    );
    return dto;
  });
}

export async function reopenCashDayTx(
  ctx: MoneyStoreContext,
  actorId: string,
  permissions: ReadonlySet<PermissionCode>,
  sessionId: string,
  operationIdHeader: string | null,
  rawBody: unknown,
): Promise<CashDaySessionDto> {
  requirePerm(permissions, 'cash.session.start');
  if (!isUlid(sessionId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid sessionId ULID', 400, { field: 'sessionId' });
  }
  const input = validateCashReopenInput(rawBody);
  const opId = resolveOperationId(operationIdHeader, input.operationId);
  const scopedKey = `cash_reopen:${opId}`;
  const reqHash = await sha256Hex(JSON.stringify({ sessionId, reason: input.reason }));

  return ctx.transactionSync(() => {
    const replay = readIdempotencyHit<CashDaySessionDto>(ctx.sql, scopedKey, reqHash);
    if (replay) return replay;

    if (!isCashSessionEnabled(ctx.sql)) {
      throw new DomainError('CASH_SESSION_DISABLED', 'Cash sessions are currently turned OFF in business settings', 409);
    }

    const session = ctx.sql
      .exec<CashSessionRow>('SELECT * FROM cash_sessions WHERE id = ? LIMIT 1', sessionId)
      .toArray()[0];
    if (!session) {
      throw new DomainError('NOT_FOUND', 'Cash session not found', 404);
    }
    const currentDrawer = readDrawerAccount(ctx.sql);
    if (!currentDrawer || session.account_id !== currentDrawer.id) {
      throw new DomainError(
        'NOT_ACTIVE_DRAWER',
        'Cannot reopen a cash session whose account is no longer the active tracked cash drawer',
        409,
      );
    }
    if (session.status !== 'CLOSED') {
      throw new DomainError('SESSION_NOT_CLOSED', 'Only a closed cash session can be reopened', 409);
    }
    assertPeriodOpenTx(ctx.sql, session.business_date, 'reopen cash day');
    touchTenantWriteTx(ctx.sql, new Date().toISOString());

    const otherOpen = ctx.sql
      .exec<{ id: string }>("SELECT id FROM cash_sessions WHERE status = 'OPEN' AND id != ? LIMIT 1", sessionId)
      .toArray()[0];
    if (otherOpen) {
      throw new DomainError('ANOTHER_SESSION_OPEN', 'Another cash session is already open', 409);
    }

    const newerSession = ctx.sql
      .exec<{ id: string }>(
        'SELECT id FROM cash_sessions WHERE account_id = ? AND business_date > ? LIMIT 1',
        session.account_id,
        session.business_date,
      )
      .toArray()[0];
    if (newerSession) {
      throw new DomainError(
        'CANNOT_REOPEN_HISTORICAL_SESSION',
        'Cannot reopen a historical session after a newer session has been started',
        409,
      );
    }

    const nowIso = new Date().toISOString();
    const activeClose = ctx.sql
      .exec<CashCloseRow>(
        "SELECT * FROM cash_session_closes WHERE session_id = ? AND status = 'ACTIVE' LIMIT 1",
        sessionId,
      )
      .toArray()[0];

    if (activeClose) {
      ctx.sql.exec(
        `UPDATE cash_session_closes
         SET status = 'SUPERSEDED', reopen_reason = ?, superseded_at = ?
         WHERE id = ?`,
        input.reason,
        nowIso,
        activeClose.id,
      );

      if (activeClose.variance_journal_entry_id) {
        const origLines = ctx.sql
          .exec<{ account_code: string; amount_signed_minor: number }>(
            'SELECT account_code, amount_signed_minor FROM journal_lines WHERE entry_id = ?',
            activeClose.variance_journal_entry_id,
          )
          .toArray();
        if (origLines.length >= 2) {
          postBalancedJournalTx(ctx.sql, {
            sourceType: 'CASH_SESSION_REOPEN_REVERSAL',
            sourceId: activeClose.id,
            sourceNumber: session.number,
            businessDate: session.business_date,
            description: `Reversal of close variance on reopen (${session.number}): ${input.reason}`,
            reference: session.number,
            lines: origLines.map((l) => ({
              accountCode: l.account_code,
              amountSignedMinor: -l.amount_signed_minor,
            })),
            nowIso,
          });
        }
      }
    }

    ctx.sql.exec(
      `UPDATE cash_sessions SET status = 'OPEN', version = version + 1, updated_at = ? WHERE id = ?`,
      nowIso,
      sessionId,
    );

    const updated = ctx.sql.exec<CashSessionRow>('SELECT * FROM cash_sessions WHERE id = ?', sessionId).one();
    const dto = buildCashSessionDto(ctx.sql, updated);
    saveIdempotency(ctx.sql, scopedKey, reqHash, 200, dto, nowIso);
    ctx.writeAudit(
      'cash.session.reopened',
      sessionId,
      actorId,
      { number: session.number, reason: input.reason },
      nowIso,
    );
    return dto;
  });
}

// ============================================================================
// 3. CONTRA MONEY TRANSFERS (POST|GET /api/v1/money/movements)
// ============================================================================

export async function createMoneyMovementTx(
  ctx: MoneyStoreContext,
  actorId: string,
  permissions: ReadonlySet<PermissionCode>,
  operationIdHeader: string | null,
  rawBody: unknown,
): Promise<PostedMoneyTransferDto> {
  requirePerm(permissions, 'money.movement.create');
  const input = validateMoneyMovementCreateInput(rawBody);
  // Enforce account-type visibility BEFORE DB lookups or idempotency replay to prevent existence oracles
  requirePrefixViewPerm(permissions, input.fromParsed.prefix);
  requirePrefixViewPerm(permissions, input.toParsed.prefix);
  const opId = resolveOperationId(operationIdHeader, input.operationId);
  const scopedKey = `money_move:${opId}`;
  const reqHash = await sha256Hex(
    JSON.stringify({
      kind: input.kind,
      fromAccountCode: input.fromAccountCode,
      toAccountCode: input.toAccountCode,
      amountMinor: input.amountMinor,
      businessDate: input.businessDate,
      reference: input.reference,
      note: input.note,
    }),
  );

  return ctx.transactionSync(() => {
    const replay = readIdempotencyHit<PostedMoneyTransferDto>(ctx.sql, scopedKey, reqHash);
    if (replay) return replay;

    const fromAcct = resolveMoneyAccountByCode(ctx.sql, permissions, input.fromParsed, 'fromAccountCode');
    const toAcct = resolveMoneyAccountByCode(ctx.sql, permissions, input.toParsed, 'toAccountCode');
    if (fromAcct.id === toAcct.id) {
      throw new DomainError('VALIDATION_ERROR', 'Source and destination accounts must be different', 400);
    }

    assertCashDrawerEligibilityTx(ctx.sql, fromAcct, input.businessDate);
    assertCashDrawerEligibilityTx(ctx.sql, toAcct, input.businessDate);

    const nowIso = new Date().toISOString();
    const moveId = generateUlid();
    const moveNumber = nextSequence(ctx.sql, 'mm_seq', 'MM');
    const fromWireCode = canonicalWireAccountCode(fromAcct.id, fromAcct.type);
    const toWireCode = canonicalWireAccountCode(toAcct.id, toAcct.type);
    const desc = input.note ?? `Transfer from ${fromAcct.name} to ${toAcct.name}`;

    const jeId = postBalancedJournalTx(ctx.sql, {
      sourceType: 'MONEY_MOVEMENT',
      sourceId: moveId,
      sourceNumber: moveNumber,
      businessDate: input.businessDate,
      description: desc,
      reference: input.reference ?? moveNumber,
      lines: [
        { accountCode: toAcct.gl_account_code, amountSignedMinor: input.amountMinor },
        { accountCode: fromAcct.gl_account_code, amountSignedMinor: -input.amountMinor },
      ],
      nowIso,
    });

    const actorName = readActorDisplayName(ctx.sql, actorId);
    ctx.sql.exec(
      `INSERT INTO money_movements (
         id, number, kind, from_account_id, from_account_code, to_account_id, to_account_code,
         amount_minor, business_date, reference, note, journal_entry_id, created_by_id, created_by_name, created_at
       ) VALUES (?, ?, 'TRANSFER', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      moveId,
      moveNumber,
      fromAcct.id,
      fromWireCode,
      toAcct.id,
      toWireCode,
      input.amountMinor,
      input.businessDate,
      input.reference,
      input.note,
      jeId,
      actorId,
      actorName,
      nowIso,
    );

    const dto: PostedMoneyTransferDto = {
      id: moveId,
      number: moveNumber,
      kind: 'TRANSFER',
      fromAccountCode: fromWireCode,
      fromAccountName: fromAcct.name,
      toAccountCode: toWireCode,
      toAccountName: toAcct.name,
      amountMinor: input.amountMinor,
      businessDate: input.businessDate,
      reference: input.reference,
      note: input.note,
      createdAt: nowIso,
    };

    saveIdempotency(ctx.sql, scopedKey, reqHash, 201, dto, nowIso);
    ctx.writeAudit(
      'money.transfer.recorded',
      moveId,
      actorId,
      { number: moveNumber, fromAccountId: fromAcct.id, toAccountId: toAcct.id, amountMinor: input.amountMinor },
      nowIso,
    );
    return dto;
  });
}

export function listMoneyMovements(
  ctx: MoneyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  queryString: string,
): MoneyMovementListDto {
  const canCash = hasPerm(permissions, 'cash.account.view') || hasPerm(permissions, 'money.account.manage');
  const canBank = hasPerm(permissions, 'bank.account.view') || hasPerm(permissions, 'money.account.manage');
  if (!canCash && !canBank && !hasPerm(permissions, 'money.movement.create')) {
    throw new DomainError('FORBIDDEN', 'Money movement view permission is required', 403);
  }
  const query = validateDatedListQuery(queryString, false);
  const whereParts: string[] = [];
  const params: SqlStorageValue[] = [];
  if (query.fromDate) {
    whereParts.push('m.business_date >= ?');
    params.push(query.fromDate);
  }
  if (query.toDate) {
    whereParts.push('m.business_date <= ?');
    params.push(query.toDate);
  }

  interface MoveRow {
    [key: string]: SqlStorageValue;
    id: string;
    number: string;
    kind: 'TRANSFER';
    from_account_code: string;
    from_account_name: string;
    from_type: MoneyAccountType;
    to_account_code: string;
    to_account_name: string;
    to_type: MoneyAccountType;
    amount_minor: number;
    business_date: string;
    reference: string | null;
    note: string | null;
    created_at: string;
  }

  const sqlText = `
    SELECT
      m.id, m.number, m.kind, m.from_account_code, fa.name AS from_account_name, fa.type AS from_type,
      m.to_account_code, ta.name AS to_account_name, ta.type AS to_type,
      m.amount_minor, m.business_date, m.reference, m.note, m.created_at
    FROM money_movements m
    JOIN money_accounts fa ON fa.id = m.from_account_id
    JOIN money_accounts ta ON ta.id = m.to_account_id
    ${whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : ''}
    ORDER BY m.business_date DESC, m.id DESC
  `;
  const allRows = ctx.sql
    .exec<MoveRow>(sqlText, ...params)
    .toArray()
    .filter((r) => canViewAccountType(permissions, r.from_type) && canViewAccountType(permissions, r.to_type));

  let startIdx = 0;
  if (query.cursor) {
    const idx = allRows.findIndex((r) => r.id === query.cursor);
    if (idx < 0) {
      throw new DomainError('INVALID_CURSOR', 'Pagination cursor was not found in money movements', 400, {
        field: 'cursor',
      });
    }
    startIdx = idx + 1;
  }
  const slice = allRows.slice(startIdx, startIdx + query.limit);
  const hasMore = startIdx + query.limit < allRows.length;
  const nextCursor = hasMore && slice.length > 0 ? slice[slice.length - 1].id : null;

  return {
    data: slice.map((r) => ({
      id: r.id,
      number: r.number,
      kind: r.kind,
      fromAccountCode: r.from_account_code,
      fromAccountName: r.from_account_name,
      toAccountCode: r.to_account_code,
      toAccountName: r.to_account_name,
      amountMinor: r.amount_minor,
      businessDate: r.business_date,
      reference: r.reference,
      note: r.note,
      createdAt: r.created_at,
    })),
    page: { nextCursor, hasMore },
  };
}

// ============================================================================
// 4. COUNTER CUSTOMER RECEIPTS (POST|GET /api/v1/customer-payments + VOID)
// ============================================================================

function assertActivePartyWithRole(
  sql: SqlStorage,
  partyId: string,
  role: 'CUSTOMER' | 'SUPPLIER',
): { id: string; name: string } {
  const party = sql
    .exec<{ id: string; name: string; status: string; is_system_reserved: number }>(
      'SELECT id, name, status, is_system_reserved FROM parties WHERE id = ? LIMIT 1',
      partyId,
    )
    .toArray()[0];
  if (!party) {
    throw new DomainError('NOT_FOUND', `${role} party not found`, 404);
  }
  const hasRole = sql
    .exec<{ c: number }>('SELECT COUNT(*) AS c FROM party_roles WHERE party_id = ? AND role = ?', partyId, role)
    .one().c > 0;
  if (!hasRole) {
    throw new DomainError('NOT_FOUND', `${role} party not found`, 404);
  }
  if (party.is_system_reserved === 1) {
    throw new DomainError('SYSTEM_PARTY_RESERVED', 'System-reserved party cannot receive counter settlements', 409);
  }
  if (party.status !== 'ACTIVE') {
    throw new DomainError('PARTY_INACTIVE', `Party "${party.name}" is inactive`, 409);
  }
  return { id: party.id, name: party.name };
}

export async function recordCustomerPaymentTx(
  ctx: MoneyStoreContext,
  actorId: string,
  permissions: ReadonlySet<PermissionCode>,
  operationIdHeader: string | null,
  rawBody: unknown,
  txHooks?: {
    beforePostInTx?: (sql: SqlStorage) => void;
    afterPostInTx?: (sql: SqlStorage, dto: CustomerPaymentDto) => void;
  },
): Promise<CustomerPaymentDto> {
  requirePerm(permissions, 'sale.payment.record');
  requirePerm(permissions, 'party.customer.view');
  const opId = resolveOperationId(operationIdHeader, null);
  const input = validateCustomerPaymentInput(rawBody);
  // Enforce account-type visibility BEFORE DB lookups or idempotency replay (P1-5)
  requirePrefixViewPerm(permissions, input.accountParsed.prefix);
  const scopedKey = `cust_pay:${opId}`;
  const reqHash = await sha256Hex(JSON.stringify(input));

  return ctx.transactionSync(() => {
    txHooks?.beforePostInTx?.(ctx.sql);
    const replay = readIdempotencyHit<CustomerPaymentDto>(ctx.sql, scopedKey, reqHash);
    if (replay) {
      txHooks?.afterPostInTx?.(ctx.sql, replay);
      return replay;
    }

    const customer = assertActivePartyWithRole(ctx.sql, input.customerPartyId, 'CUSTOMER');
    const account = resolveMoneyAccountByCode(ctx.sql, permissions, input.accountParsed, 'accountCode');

    const businessDate = input.businessDate ?? readTenantBusinessDate(ctx.sql);
    assertCashDrawerEligibilityTx(ctx.sql, account, businessDate);

    // Validate EVERY explicitly targeted saleId upfront before applying FIFO allocation (P1-6)
    const validatedSales: Array<{ id: string; invoice_no: string; due_minor: number }> = [];
    for (const saleId of input.saleIds) {
      const sale = ctx.sql
        .exec<{ id: string; invoice_no: string; customer_id: string | null; due_minor: number; status: string }>(
          'SELECT id, invoice_no, customer_id, due_minor, status FROM sales WHERE id = ? LIMIT 1',
          saleId,
        )
        .toArray()[0];
      if (!sale || sale.customer_id !== customer.id || sale.status !== 'POSTED') {
        throw new DomainError('NOT_FOUND', `Eligible posted invoice ${saleId} not found for customer`, 404);
      }
      if (sale.due_minor <= 0) {
        throw new DomainError('SALE_ALREADY_PAID', `Invoice ${sale.invoice_no} has no remaining unpaid balance`, 409);
      }
      validatedSales.push(sale);
    }

    const allocations: CustomerPaymentAllocationDto[] = [];
    let settledMinor = 0;
    let remaining = input.amountMinor;
    for (const sale of validatedSales) {
      if (remaining <= 0) break;
      const alloc = Math.min(remaining, sale.due_minor);
      if (alloc > 0) {
        allocations.push({ saleId: sale.id, saleNumber: sale.invoice_no, amountMinor: alloc });
        ctx.sql.exec(
          'UPDATE sales SET paid_minor = paid_minor + ?, due_minor = due_minor - ? WHERE id = ?',
          alloc,
          alloc,
          sale.id,
        );
        settledMinor += alloc;
        remaining -= alloc;
      }
    }
    const advanceMinor = input.amountMinor - settledMinor;

    const nowIso = new Date().toISOString();
    const paymentId = generateUlid();
    const paymentNumber = nextSequence(ctx.sql, 'rcp_seq', 'RCP');
    const wireCode = canonicalWireAccountCode(account.id, account.type);

    // Balanced double-entry journal: DR Money Account, CR AR (settled) and/or CR CUSTOMER_ADVANCE (on-account/advance)
    const lines: JournalLineSpec[] = [
      { accountCode: account.gl_account_code, amountSignedMinor: input.amountMinor },
    ];
    if (settledMinor > 0) {
      lines.push({
        accountCode: 'AR',
        amountSignedMinor: -settledMinor,
        partyId: customer.id,
        partyRole: 'CUSTOMER',
      });
    }
    if (advanceMinor > 0) {
      lines.push({
        accountCode: 'CUSTOMER_ADVANCE',
        amountSignedMinor: -advanceMinor,
        partyId: customer.id,
        partyRole: 'CUSTOMER',
      });
    }

    const jeId = postBalancedJournalTx(ctx.sql, {
      sourceType: 'CUSTOMER_PAYMENT',
      sourceId: paymentId,
      sourceNumber: paymentNumber,
      businessDate,
      description: input.note ?? `Customer receipt from ${customer.name}`,
      reference: paymentNumber,
      lines,
      nowIso,
    });

    const actorName = readActorDisplayName(ctx.sql, actorId);
    ctx.sql.exec(
      `INSERT INTO customer_payments (
         id, number, customer_party_id, account_id, account_code, amount_minor, settled_minor, advance_minor,
         business_date, note, allocations_json, status, entry_mode, void_reason, journal_entry_id, void_journal_entry_id,
         version, created_by_id, created_by_name, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'POSTED', 'COUNTER_RECEIPT', NULL, ?, NULL, 1, ?, ?, ?, ?)`,
      paymentId,
      paymentNumber,
      customer.id,
      account.id,
      wireCode,
      input.amountMinor,
      settledMinor,
      advanceMinor,
      businessDate,
      input.note,
      JSON.stringify(allocations),
      jeId,
      actorId,
      actorName,
      nowIso,
      nowIso,
    );

    const dto: CustomerPaymentDto = {
      id: paymentId,
      number: paymentNumber,
      customerPartyId: customer.id,
      customerName: customer.name,
      accountCode: wireCode,
      accountName: account.name,
      amountMinor: input.amountMinor,
      settledMinor,
      advanceMinor,
      businessDate,
      note: input.note,
      allocations,
      status: 'POSTED',
      entryMode: 'COUNTER_RECEIPT',
      voidReason: null,
      version: 1,
    };

    saveIdempotency(ctx.sql, scopedKey, reqHash, 201, dto, nowIso);
    ctx.writeAudit(
      'customer.payment.recorded',
      paymentId,
      actorId,
      { number: paymentNumber, customerPartyId: customer.id, accountId: account.id, amountMinor: input.amountMinor },
      nowIso,
    );
    txHooks?.afterPostInTx?.(ctx.sql, dto);
    return dto;
  });
}

export function listCustomerPayments(
  ctx: MoneyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  queryString: string,
): CustomerPaymentListDto {
  if (
    !hasPerm(permissions, 'sale.payment.record') &&
    !hasPerm(permissions, 'sale.invoice.view') &&
    !hasPerm(permissions, 'party.customer.view')
  ) {
    throw new DomainError('FORBIDDEN', 'Customer payment view permission is required', 403);
  }
  const query = validateDatedListQuery(queryString, true);
  const whereParts: string[] = [];
  const params: SqlStorageValue[] = [];
  if (query.fromDate) {
    whereParts.push('cp.business_date >= ?');
    params.push(query.fromDate);
  }
  if (query.toDate) {
    whereParts.push('cp.business_date <= ?');
    params.push(query.toDate);
  }
  if (query.partyId) {
    whereParts.push('cp.customer_party_id = ?');
    params.push(query.partyId);
  }

  interface CpRow {
    [key: string]: SqlStorageValue;
    id: string;
    number: string;
    customer_party_id: string;
    customer_name: string;
    account_code: string;
    account_name: string;
    account_type: MoneyAccountType;
    amount_minor: number;
    settled_minor: number;
    advance_minor: number;
    business_date: string;
    note: string | null;
    allocations_json: string;
    status: PaymentStatus;
    entry_mode: string;
    void_reason: string | null;
    version: number;
  }

  const all = ctx.sql
    .exec<CpRow>(
      `SELECT
         cp.id, cp.number, cp.customer_party_id, p.name AS customer_name,
         cp.account_code, ma.name AS account_name, ma.type AS account_type,
         cp.amount_minor, cp.settled_minor, cp.advance_minor,
         cp.business_date, cp.note, cp.allocations_json, cp.status, cp.entry_mode, cp.void_reason, cp.version
       FROM customer_payments cp
       JOIN parties p ON p.id = cp.customer_party_id
       JOIN money_accounts ma ON ma.id = cp.account_id
       ${whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : ''}
       ORDER BY cp.business_date DESC, cp.id DESC`,
      ...params,
    )
    .toArray()
    .filter((r) => canViewAccountType(permissions, r.account_type));

  let startIdx = 0;
  if (query.cursor) {
    const idx = all.findIndex((r) => r.id === query.cursor);
    if (idx < 0) {
      throw new DomainError('INVALID_CURSOR', 'Pagination cursor was not found in customer payments', 400, {
        field: 'cursor',
      });
    }
    startIdx = idx + 1;
  }
  const slice = all.slice(startIdx, startIdx + query.limit);
  const hasMore = startIdx + query.limit < all.length;
  const nextCursor = hasMore && slice.length > 0 ? slice[slice.length - 1].id : null;

  return {
    data: slice.map((r) => ({
      id: r.id,
      number: r.number,
      customerPartyId: r.customer_party_id,
      customerName: r.customer_name,
      accountCode: r.account_code,
      accountName: r.account_name,
      amountMinor: r.amount_minor,
      settledMinor: r.settled_minor,
      advanceMinor: r.advance_minor,
      businessDate: r.business_date,
      note: r.note,
      allocations: JSON.parse(r.allocations_json || '[]') as CustomerPaymentAllocationDto[],
      status: r.status,
      entryMode: r.entry_mode,
      voidReason: r.void_reason,
      version: r.version,
    })),
    page: { nextCursor, hasMore },
  };
}

export function voidCustomerPaymentTx(
  ctx: MoneyStoreContext,
  actorId: string,
  permissions: ReadonlySet<PermissionCode>,
  paymentId: string,
  rawBody: unknown,
): CustomerPaymentDto {
  requirePerm(permissions, 'sale.payment.record');
  requirePerm(permissions, 'party.customer.view');
  const canCash = hasPerm(permissions, 'cash.account.view') || hasPerm(permissions, 'money.account.manage');
  const canBank = hasPerm(permissions, 'bank.account.view') || hasPerm(permissions, 'money.account.manage');
  if (!canCash && !canBank) {
    throw new DomainError('FORBIDDEN', 'Money account view permission is required', 403);
  }
  if (!isUlid(paymentId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid paymentId ULID', 400, { field: 'id' });
  }
  const input = validatePaymentVoidInput(rawBody);

  return ctx.transactionSync(() => {
    const existing = ctx.sql
      .exec<{
        id: string;
        number: string;
        customer_party_id: string;
        account_id: string;
        account_code: string;
        amount_minor: number;
        settled_minor: number;
        advance_minor: number;
        business_date: string;
        note: string | null;
        allocations_json: string;
        status: PaymentStatus;
        entry_mode: string;
        journal_entry_id: string;
        version: number;
      }>('SELECT * FROM customer_payments WHERE id = ? LIMIT 1', paymentId)
      .toArray()[0];
    if (!existing) {
      if (!canCash || !canBank) {
        throw new DomainError('FORBIDDEN', 'Customer payment access denied', 403);
      }
      throw new DomainError('NOT_FOUND', 'Customer payment not found', 404);
    }

    const account = ctx.sql
      .exec<MoneyAccountRow>('SELECT * FROM money_accounts WHERE id = ? LIMIT 1', existing.account_id)
      .one();
    // Enforce account-type visibility BEFORE version/status checks to prevent oracles (P1-5)
    if (!canViewAccountType(permissions, account.type)) {
      throw new DomainError('FORBIDDEN', 'Customer payment access denied', 403);
    }

    if (existing.version !== input.expectedVersion) {
      throw new DomainError('VERSION_CONFLICT', 'Customer payment was modified concurrently', 409);
    }
    if (existing.status === 'VOIDED') {
      throw new DomainError('ALREADY_VOIDED', 'Customer payment has already been voided', 409);
    }

    assertCashDrawerEligibilityTx(ctx.sql, account, existing.business_date);

    const origLines = ctx.sql
      .exec<{ account_code: string; amount_signed_minor: number; party_id: string | null; party_role: string | null }>(
        'SELECT account_code, amount_signed_minor, party_id, party_role FROM journal_lines WHERE entry_id = ?',
        existing.journal_entry_id,
      )
      .toArray();
    const nowIso = new Date().toISOString();
    const voidJeId = postBalancedJournalTx(ctx.sql, {
      sourceType: 'CUSTOMER_PAYMENT_VOID',
      sourceId: paymentId,
      sourceNumber: existing.number,
      businessDate: existing.business_date,
      description: `Void customer receipt ${existing.number}: ${input.reason}`,
      reference: existing.number,
      lines: origLines.map((l) => ({
        accountCode: l.account_code,
        amountSignedMinor: -l.amount_signed_minor,
        partyId: l.party_id,
        partyRole: l.party_role,
      })),
      nowIso,
    });

    const allocations = JSON.parse(existing.allocations_json || '[]') as CustomerPaymentAllocationDto[];
    for (const alloc of allocations) {
      if (alloc.saleId && alloc.amountMinor > 0) {
        ctx.sql.exec(
          'UPDATE sales SET paid_minor = MAX(0, paid_minor - ?), due_minor = due_minor + ? WHERE id = ?',
          alloc.amountMinor,
          alloc.amountMinor,
          alloc.saleId,
        );
      }
    }

    ctx.sql.exec(
      `UPDATE customer_payments
       SET status = 'VOIDED', void_reason = ?, void_journal_entry_id = ?, version = version + 1, updated_at = ?
       WHERE id = ?`,
      input.reason,
      voidJeId,
      nowIso,
      paymentId,
    );

    const customer = ctx.sql
      .exec<{ name: string }>('SELECT name FROM parties WHERE id = ?', existing.customer_party_id)
      .one();
    ctx.writeAudit('customer.payment.voided', paymentId, actorId, { number: existing.number, reason: input.reason }, nowIso);

    return {
      id: existing.id,
      number: existing.number,
      customerPartyId: existing.customer_party_id,
      customerName: customer.name,
      accountCode: existing.account_code,
      accountName: account.name,
      amountMinor: existing.amount_minor,
      settledMinor: existing.settled_minor,
      advanceMinor: existing.advance_minor,
      businessDate: existing.business_date,
      note: existing.note,
      allocations,
      status: 'VOIDED',
      entryMode: existing.entry_mode,
      voidReason: input.reason,
      version: existing.version + 1,
    };
  });
}

// ============================================================================
// 5. COUNTER SUPPLIER PAYMENTS (POST|GET /api/v1/suppliers/payments + VOID)
// ============================================================================

function computeSupplierOutstandingMinor(sql: SqlStorage, supplierPartyId: string): number {
  const row = sql
    .exec<{ net: number }>(
      `SELECT COALESCE(SUM(amount_signed_minor), 0) AS net
       FROM journal_lines
       WHERE party_id = ? AND account_code IN ('AP', 'SUPPLIER_ADVANCE')`,
      supplierPartyId,
    )
    .one();
  // Negative netMinor means shop owes supplier (PAYABLE); clamp at 0 for outstanding payable
  return Math.max(0, -row.net);
}

export async function recordSupplierPaymentTx(
  ctx: MoneyStoreContext,
  actorId: string,
  permissions: ReadonlySet<PermissionCode>,
  operationIdHeader: string | null,
  rawBody: unknown,
): Promise<SupplierPaymentDto> {
  requirePerm(permissions, 'purchase.payment.record');
  requirePerm(permissions, 'party.supplier.view');
  const opId = resolveOperationId(operationIdHeader, null);
  const input = validateSupplierPaymentInput(rawBody);
  // Enforce account-type visibility BEFORE DB lookups or idempotency replay (P1-5)
  requirePrefixViewPerm(permissions, input.accountParsed.prefix);
  const scopedKey = `supp_pay:${opId}`;
  const reqHash = await sha256Hex(JSON.stringify(input));

  return ctx.transactionSync(() => {
    const replay = readIdempotencyHit<SupplierPaymentDto>(ctx.sql, scopedKey, reqHash);
    if (replay) return replay;

    const supplier = assertActivePartyWithRole(ctx.sql, input.supplierPartyId, 'SUPPLIER');
    const account = resolveMoneyAccountByCode(ctx.sql, permissions, input.accountParsed, 'accountCode');

    // Validate optional target purchaseId belonging to this supplier
    let targetPurchase: { id: string; number: string; due_minor: number } | null = null;
    if (input.purchaseId !== null) {
      const pRow = ctx.sql
        .exec<{ id: string; number: string; supplier_party_id: string; status: string; due_minor: number }>(
          'SELECT id, number, supplier_party_id, status, due_minor FROM purchases WHERE id = ? LIMIT 1',
          input.purchaseId,
        )
        .toArray()[0];
      if (!pRow) {
        throw new DomainError('NOT_FOUND', `Referenced purchase ${input.purchaseId} not found`, 404);
      }
      if (pRow.supplier_party_id !== supplier.id) {
        throw new DomainError('VALIDATION_ERROR', 'Referenced purchase does not belong to this supplier', 400, {
          field: 'purchaseId',
        });
      }
      if (pRow.status !== 'POSTED') {
        throw new DomainError('PURCHASE_VOIDED', 'Cannot allocate payment to a voided purchase', 409, {
          field: 'purchaseId',
        });
      }
      if (pRow.due_minor <= 0) {
        throw new DomainError('ALREADY_PAID', 'Referenced purchase has no remaining due balance', 409, {
          field: 'purchaseId',
        });
      }
      targetPurchase = { id: pRow.id, number: pRow.number, due_minor: pRow.due_minor };
    }

    const businessDate = input.businessDate ?? readTenantBusinessDate(ctx.sql);
    assertCashDrawerEligibilityTx(ctx.sql, account, businessDate);

    // Split payment across AP payable liability first, excess into SUPPLIER_ADVANCE
    const apSigned = ctx.sql
      .exec<{ s: number }>(
        "SELECT COALESCE(SUM(amount_signed_minor), 0) AS s FROM journal_lines WHERE party_id = ? AND account_code = 'AP'",
        supplier.id,
      )
      .one().s;
    const apPayableMinor = Math.max(0, -apSigned);
    const settleApMinor = Math.min(input.amountMinor, apPayableMinor);
    const advanceMinor = input.amountMinor - settleApMinor;

    const nowIso = new Date().toISOString();
    const paymentId = generateUlid();
    const paymentNumber = nextSequence(ctx.sql, 'pay_seq', 'PAY');
    const wireCode = canonicalWireAccountCode(account.id, account.type);

    const allocations: SupplierPaymentAllocationDto[] = [];
    if (targetPurchase) {
      const allocMinor = Math.min(input.amountMinor, targetPurchase.due_minor);
      if (allocMinor > 0) {
        ctx.sql.exec(
          `UPDATE purchases
           SET paid_minor = paid_minor + ?, due_minor = MAX(0, due_minor - ?), updated_at = ?
           WHERE id = ?`,
          allocMinor,
          allocMinor,
          nowIso,
          targetPurchase.id,
        );
        allocations.push({
          purchaseId: targetPurchase.id,
          purchaseNumber: targetPurchase.number,
          amountMinor: allocMinor,
        });
      }
    }

    const lines: JournalLineSpec[] = [
      { accountCode: account.gl_account_code, amountSignedMinor: -input.amountMinor },
    ];
    if (settleApMinor > 0) {
      lines.push({
        accountCode: 'AP',
        amountSignedMinor: settleApMinor,
        partyId: supplier.id,
        partyRole: 'SUPPLIER',
      });
    }
    if (advanceMinor > 0) {
      lines.push({
        accountCode: 'SUPPLIER_ADVANCE',
        amountSignedMinor: advanceMinor,
        partyId: supplier.id,
        partyRole: 'SUPPLIER',
      });
    }

    const jeId = postBalancedJournalTx(ctx.sql, {
      sourceType: 'SUPPLIER_PAYMENT',
      sourceId: paymentId,
      sourceNumber: paymentNumber,
      businessDate,
      description: input.note ?? `Supplier payment to ${supplier.name}`,
      reference: paymentNumber,
      lines,
      nowIso,
    });

    const outstandingAfterMinor = computeSupplierOutstandingMinor(ctx.sql, supplier.id);
    const actorName = readActorDisplayName(ctx.sql, actorId);
    ctx.sql.exec(
      `INSERT INTO supplier_payments (
         id, number, supplier_party_id, account_id, account_code, amount_minor, outstanding_after_minor,
         business_date, note, allocations_json, status, entry_mode, void_reason, journal_entry_id, void_journal_entry_id,
         version, created_by_id, created_by_name, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'POSTED', 'COUNTER_PAYMENT', NULL, ?, NULL, 1, ?, ?, ?, ?)`,
      paymentId,
      paymentNumber,
      supplier.id,
      account.id,
      wireCode,
      input.amountMinor,
      outstandingAfterMinor,
      businessDate,
      input.note,
      JSON.stringify(allocations),
      jeId,
      actorId,
      actorName,
      nowIso,
      nowIso,
    );

    const dto: SupplierPaymentDto = {
      id: paymentId,
      number: paymentNumber,
      supplierPartyId: supplier.id,
      supplierName: supplier.name,
      accountCode: wireCode,
      accountName: account.name,
      amountMinor: input.amountMinor,
      businessDate,
      note: input.note,
      allocations,
      outstandingAfterMinor,
      createdAt: nowIso,
      status: 'POSTED',
      entryMode: 'COUNTER_PAYMENT',
      voidReason: null,
      version: 1,
    };

    saveIdempotency(ctx.sql, scopedKey, reqHash, 201, dto, nowIso);
    ctx.writeAudit(
      'supplier.payment.recorded',
      paymentId,
      actorId,
      { number: paymentNumber, supplierPartyId: supplier.id, accountId: account.id, amountMinor: input.amountMinor },
      nowIso,
    );
    return dto;
  });
}

export function listSupplierPayments(
  ctx: MoneyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  queryString: string,
): SupplierPaymentListDto {
  if (
    !hasPerm(permissions, 'purchase.payment.record') &&
    !hasPerm(permissions, 'purchase.bill.view') &&
    !hasPerm(permissions, 'party.supplier.view')
  ) {
    throw new DomainError('FORBIDDEN', 'Supplier payment view permission is required', 403);
  }
  const query = validateDatedListQuery(queryString, true);
  const whereParts: string[] = [];
  const params: SqlStorageValue[] = [];
  if (query.fromDate) {
    whereParts.push('sp.business_date >= ?');
    params.push(query.fromDate);
  }
  if (query.toDate) {
    whereParts.push('sp.business_date <= ?');
    params.push(query.toDate);
  }
  if (query.partyId) {
    whereParts.push('sp.supplier_party_id = ?');
    params.push(query.partyId);
  }

  interface SpRow {
    [key: string]: SqlStorageValue;
    id: string;
    number: string;
    supplier_party_id: string;
    supplier_name: string;
    account_code: string;
    account_name: string;
    account_type: MoneyAccountType;
    amount_minor: number;
    outstanding_after_minor: number;
    business_date: string;
    note: string | null;
    allocations_json: string;
    created_at: string;
    status: PaymentStatus;
    entry_mode: string;
    void_reason: string | null;
    version: number;
  }

  const all = ctx.sql
    .exec<SpRow>(
      `SELECT
         sp.id, sp.number, sp.supplier_party_id, p.name AS supplier_name,
         sp.account_code, ma.name AS account_name, ma.type AS account_type,
         sp.amount_minor, sp.outstanding_after_minor,
         sp.business_date, sp.note, sp.allocations_json, sp.created_at, sp.status, sp.entry_mode, sp.void_reason, sp.version
       FROM supplier_payments sp
       JOIN parties p ON p.id = sp.supplier_party_id
       JOIN money_accounts ma ON ma.id = sp.account_id
       ${whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : ''}
       ORDER BY sp.business_date DESC, sp.id DESC`,
      ...params,
    )
    .toArray()
    .filter((r) => canViewAccountType(permissions, r.account_type));

  let startIdx = 0;
  if (query.cursor) {
    const idx = all.findIndex((r) => r.id === query.cursor);
    if (idx < 0) {
      throw new DomainError('INVALID_CURSOR', 'Pagination cursor was not found in supplier payments', 400, {
        field: 'cursor',
      });
    }
    startIdx = idx + 1;
  }
  const slice = all.slice(startIdx, startIdx + query.limit);
  const hasMore = startIdx + query.limit < all.length;
  const nextCursor = hasMore && slice.length > 0 ? slice[slice.length - 1].id : null;

  return {
    data: slice.map((r) => ({
      id: r.id,
      number: r.number,
      supplierPartyId: r.supplier_party_id,
      supplierName: r.supplier_name,
      accountCode: r.account_code,
      accountName: r.account_name,
      amountMinor: r.amount_minor,
      businessDate: r.business_date,
      note: r.note,
      allocations: JSON.parse(r.allocations_json || '[]') as SupplierPaymentAllocationDto[],
      outstandingAfterMinor: r.outstanding_after_minor,
      createdAt: r.created_at,
      status: r.status,
      entryMode: r.entry_mode,
      voidReason: r.void_reason,
      version: r.version,
    })),
    page: { nextCursor, hasMore },
  };
}

export function voidSupplierPaymentTx(
  ctx: MoneyStoreContext,
  actorId: string,
  permissions: ReadonlySet<PermissionCode>,
  paymentId: string,
  rawBody: unknown,
): SupplierPaymentDto {
  requirePerm(permissions, 'purchase.payment.record');
  requirePerm(permissions, 'party.supplier.view');
  const canCash = hasPerm(permissions, 'cash.account.view') || hasPerm(permissions, 'money.account.manage');
  const canBank = hasPerm(permissions, 'bank.account.view') || hasPerm(permissions, 'money.account.manage');
  if (!canCash && !canBank) {
    throw new DomainError('FORBIDDEN', 'Money account view permission is required', 403);
  }
  if (!isUlid(paymentId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid paymentId ULID', 400, { field: 'id' });
  }
  const input = validatePaymentVoidInput(rawBody);

  return ctx.transactionSync(() => {
    const existing = ctx.sql
      .exec<{
        id: string;
        number: string;
        supplier_party_id: string;
        account_id: string;
        account_code: string;
        amount_minor: number;
        business_date: string;
        note: string | null;
        allocations_json: string;
        created_at: string;
        status: PaymentStatus;
        entry_mode: string;
        journal_entry_id: string;
        version: number;
      }>('SELECT * FROM supplier_payments WHERE id = ? LIMIT 1', paymentId)
      .toArray()[0];
    if (!existing) {
      if (!canCash || !canBank) {
        throw new DomainError('FORBIDDEN', 'Supplier payment access denied', 403);
      }
      throw new DomainError('NOT_FOUND', 'Supplier payment not found', 404);
    }

    const account = ctx.sql
      .exec<MoneyAccountRow>('SELECT * FROM money_accounts WHERE id = ? LIMIT 1', existing.account_id)
      .one();
    // Enforce account-type visibility BEFORE version/status checks to prevent oracles (P1-5)
    if (!canViewAccountType(permissions, account.type)) {
      throw new DomainError('FORBIDDEN', 'Supplier payment access denied', 403);
    }

    if (existing.version !== input.expectedVersion) {
      throw new DomainError('VERSION_CONFLICT', 'Supplier payment was modified concurrently', 409);
    }
    if (existing.status === 'VOIDED') {
      throw new DomainError('ALREADY_VOIDED', 'Supplier payment has already been voided', 409);
    }

    assertCashDrawerEligibilityTx(ctx.sql, account, existing.business_date);

    const origLines = ctx.sql
      .exec<{ account_code: string; amount_signed_minor: number; party_id: string | null; party_role: string | null }>(
        'SELECT account_code, amount_signed_minor, party_id, party_role FROM journal_lines WHERE entry_id = ?',
        existing.journal_entry_id,
      )
      .toArray();
    const nowIso = new Date().toISOString();
    const voidJeId = postBalancedJournalTx(ctx.sql, {
      sourceType: 'SUPPLIER_PAYMENT_VOID',
      sourceId: paymentId,
      sourceNumber: existing.number,
      businessDate: existing.business_date,
      description: `Void supplier payment ${existing.number}: ${input.reason}`,
      reference: existing.number,
      lines: origLines.map((l) => ({
        accountCode: l.account_code,
        amountSignedMinor: -l.amount_signed_minor,
        partyId: l.party_id,
        partyRole: l.party_role,
      })),
      nowIso,
    });

    const allocations = JSON.parse(existing.allocations_json || '[]') as SupplierPaymentAllocationDto[];
    for (const alloc of allocations) {
      if (alloc.purchaseId && alloc.amountMinor > 0) {
        ctx.sql.exec(
          'UPDATE purchases SET paid_minor = MAX(0, paid_minor - ?), due_minor = due_minor + ?, updated_at = ? WHERE id = ?',
          alloc.amountMinor,
          alloc.amountMinor,
          nowIso,
          alloc.purchaseId,
        );
      }
    }

    ctx.sql.exec(
      `UPDATE supplier_payments
       SET status = 'VOIDED', void_reason = ?, void_journal_entry_id = ?, version = version + 1, updated_at = ?
       WHERE id = ?`,
      input.reason,
      voidJeId,
      nowIso,
      paymentId,
    );

    const supplier = ctx.sql
      .exec<{ name: string }>('SELECT name FROM parties WHERE id = ?', existing.supplier_party_id)
      .one();
    const outstandingAfterMinor = computeSupplierOutstandingMinor(ctx.sql, existing.supplier_party_id);
    ctx.writeAudit('supplier.payment.voided', paymentId, actorId, { number: existing.number, reason: input.reason }, nowIso);

    return {
      id: existing.id,
      number: existing.number,
      supplierPartyId: existing.supplier_party_id,
      supplierName: supplier.name,
      accountCode: existing.account_code,
      accountName: account.name,
      amountMinor: existing.amount_minor,
      businessDate: existing.business_date,
      note: existing.note,
      allocations,
      outstandingAfterMinor,
      createdAt: existing.created_at,
      status: 'VOIDED',
      entryMode: existing.entry_mode,
      voidReason: input.reason,
      version: existing.version + 1,
    };
  });
}
