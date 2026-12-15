import { DomainError } from '../http/envelope.ts';
import { generateUlid } from '../domain/ulid.ts';
import { DEFAULT_GL_ACCOUNTS } from '../domain/permissions.ts';
import { BACKUP_FORMAT_VERSION, sha256Hex } from '../domain/backupCrypto.ts';
import { requireIsoDate, requireNonEmptyString } from '../domain/saasValidation.ts';
import { ensureDefaultLocation, seedDefaultUnitsOnce } from './catalogStore.ts';
import { ensureDefaultExpenseCategories } from './expenseStore.ts';

/**
 * Phase 8B-1 (MOD-022) — Accounting Period Locks, Permission-Based Reopen,
 * Versioned SHA-256 Backup/Inspect/Restore/Reset, and Daily Usage Telemetry Store.
 */

export const CURRENT_SCHEMA_VERSION = 14;

export interface PeriodActor {
  userId: string;
  displayName: string;
}

export interface AccountingPeriodRow {
  id: string;
  lockedThroughDate: string;
  status: 'CLOSED' | 'REOPENED';
  closedById: string;
  closedByName: string | null;
  closedAt: string;
  note: string | null;
  reopenedById: string | null;
  reopenedByName: string | null;
  reopenedAt: string | null;
  reopenReason: string | null;
}

export interface PeriodListResult {
  lockedThroughDate: string | null;
  periods: AccountingPeriodRow[];
}

export interface BackupHistoryRow {
  id: string;
  kind:
    | 'MANUAL_EXPORT'
    | 'AUTO_DAILY'
    | 'AUTO_WEEKLY'
    | 'SAFETY_PRE_RESTORE'
    | 'SAFETY_PRE_RESET'
    | 'RESTORE'
    | 'RESET';
  r2Key: string | null;
  checksumSha256: string | null;
  encrypted: boolean;
  sizeBytes: number;
  rowCount: number;
  schemaVersion: number;
  actorId: string;
  actorName: string | null;
  note: string | null;
  createdAt: string;
}

export interface BackupStatusResult {
  schemaVersion: number;
  backupSecretConfigured: boolean;
  r2AutoBackupEnabled: boolean;
  lockedThroughDate: string | null;
  lastWriteAt: string | null;
  lastDailyBackupAt: string | null;
  lastWeeklyBackupKey: string | null;
  sqliteSizeBytes: number;
  retentionPolicy: {
    dailyDays: number;
    weeklyCount: number;
    safetyCount: number;
    skipIdleDays: boolean;
  };
}

export interface TenantBackupPayload {
  format: 'hisabiq-tenant-backup';
  version: number;
  schemaVersion: number;
  tenantId: string;
  businessName: string;
  exportedAt: string;
  tableCounts: Record<string, number>;
  totalRows: number;
  tables: Record<string, Array<Record<string, unknown>>>;
}

export interface TenantBackupArchive {
  payload: TenantBackupPayload;
  checksumSha256: string;
}

export interface BackupInspectResult {
  valid: boolean;
  encrypted: boolean;
  format: string;
  schemaVersion: number;
  tenantId: string;
  tenantMatches: boolean;
  businessName: string;
  exportedAt: string;
  checksumSha256: string;
  totalRows: number;
  tableCounts: Record<string, number>;
}

export interface TenantUsageTelemetry {
  tenantId: string;
  usageDate: string;
  monthlyInvoices: number;
  activeProducts: number;
  activeUsers: number;
  sqliteSizeBytes: number;
  storageUsedMb: number;
  dailyWriteOps: number;
  freeTierAlert: boolean;
  alertReason: string | null;
}

/**
 * Parent-first topological order of all TenantDO business tables.
 * Deletions run in exact reverse order so SQLite FK constraints stay ON and verified.
 */
export const BACKUP_TABLES_PARENT_FIRST = [
  'tenant_meta',
  'business_settings',
  'roles',
  'role_permissions',
  'tenant_users',
  'accounts_gl',
  'invoice_settings',
  'locations',
  'units',
  'brands',
  'categories',
  'customer_groups',
  'money_accounts',
  'parties',
  'party_roles',
  'products',
  'product_unit_profiles',
  'expense_categories',
  'journal_entries',
  'journal_lines',
  'party_openings',
  'cash_sessions',
  'cash_session_closes',
  'money_movements',
  'customer_payments',
  'supplier_payments',
  'stock_lots',
  'product_serials',
  'inventory_adjustments',
  'quotations',
  'quotation_lines',
  'sales',
  'sale_lines',
  'sale_line_allocations',
  'sale_payments',
  'sale_drafts',
  'sales_returns',
  'sales_return_lines',
  'purchases',
  'purchase_lines',
  'purchase_landed_costs',
  'purchase_landed_cost_allocations',
  'purchase_payments',
  'purchase_drafts',
  'purchase_returns',
  'purchase_return_lines',
  'inventory_units',
  'warranty_claims',
  'warranty_claim_events',
  'expenses',
  'expense_payments',
  'stock_movements',
  'accounting_periods',
  'account_reconciliations',
  'bank_statement_files',
  'statement_lines',
  'reconciliation_matches',
  'recycle_bin_entries',
  'offline_devices',
  'offline_device_users',
  'sync_applied_ops',
  'sync_conflicts',
  'audit_events',
] as const;

const BACKUP_TABLE_SET = new Set<string>(BACKUP_TABLES_PARENT_FIRST);

/**
 * Operational & master tables wiped during a destructive Business Reset (Q2 locked scope).
 * Preserves: business_settings, roles, role_permissions, tenant_users, invoice_settings, accounts_gl,
 * backup_history, and backup_secret_hash.
 */
const RESET_WIPE_TABLES_CHILD_FIRST = [
  'reconciliation_matches',
  'statement_lines',
  'bank_statement_files',
  'account_reconciliations',
  'warranty_claim_events',
  'warranty_claims',
  'inventory_units',
  'sync_conflicts',
  'sync_applied_ops',
  'offline_device_users',
  'offline_devices',
  'recycle_bin_entries',
  'expense_payments',
  'expenses',
  'expense_categories',
  'purchase_return_lines',
  'purchase_returns',
  'purchase_drafts',
  'purchase_payments',
  'purchase_landed_cost_allocations',
  'purchase_landed_costs',
  'purchase_lines',
  'purchases',
  'sales_return_lines',
  'sales_returns',
  'sale_drafts',
  'sale_payments',
  'sale_line_allocations',
  'sale_lines',
  'sales',
  'quotation_lines',
  'quotations',
  'stock_movements',
  'inventory_adjustments',
  'product_serials',
  'stock_lots',
  'supplier_payments',
  'customer_payments',
  'money_movements',
  'cash_session_closes',
  'cash_sessions',
  'party_openings',
  'journal_lines',
  'journal_entries',
  'product_unit_profiles',
  'products',
  'party_roles',
  'parties',
  'customer_groups',
  'money_accounts',
  'categories',
  'brands',
  'units',
  'locations',
  'accounting_periods',
  'idempotency_keys',
  'outbox_events',
] as const;

const RESET_SEQUENCE_KEYS = [
  'sale_seq',
  'inv_seq',
  'qt_seq',
  'wrn_seq',
  'rec_seq',
  'sr_seq',
  'po_seq',
  'pr_seq',
  'exp_seq',
  'epv_seq',
  'cs_seq',
  'mm_seq',
  'rcp_seq',
  'pay_seq',
  'adj_seq',
  'opn_seq',
  'offline_device_seq',
  'sync_server_seq',
];

function getMetaValue(sql: SqlStorage, key: string): string {
  const row = sql.exec('SELECT value FROM tenant_meta WHERE key = ?', key).toArray()[0] as
    | { value: string }
    | undefined;
  return row?.value ?? '';
}

function setMetaValue(sql: SqlStorage, key: string, value: string): void {
  sql.exec(
    'INSERT INTO tenant_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    key,
    value,
  );
}

export function readLockedThroughDate(sql: SqlStorage): string | null {
  const val = getMetaValue(sql, 'locked_through_date').trim();
  return val.length === 10 ? val : null;
}

/**
 * Enforces accounting period lock (`409 PERIOD_LOCKED`) for any posting, adjustment,
 * payment, opening, cash session, or void touching `businessDate <= locked_through_date`.
 */
export function assertPeriodOpenTx(sql: SqlStorage, businessDate: string, actionLabel = 'post transaction'): void {
  const lockedThrough = readLockedThroughDate(sql);
  if (!lockedThrough) return;
  const datePart = businessDate.slice(0, 10);
  if (datePart <= lockedThrough) {
    throw new DomainError(
      'PERIOD_LOCKED',
      `Cannot ${actionLabel} on ${datePart}: accounting period is closed through ${lockedThrough}`,
      409,
      { lockedThroughDate: lockedThrough, businessDate: datePart },
    );
  }
}

/**
 * Records write activity for smart idle-skip nightly R2 backups & daily usage metering.
 */
export function touchTenantWriteTx(sql: SqlStorage, nowIso: string): void {
  setMetaValue(sql, 'last_write_at', nowIso);
  const current = Number(getMetaValue(sql, 'daily_write_ops')) || 0;
  setMetaValue(sql, 'daily_write_ops', String(current + 1));
}

export function listPeriods(sql: SqlStorage): PeriodListResult {
  const rows = sql
    .exec(
      `SELECT id, locked_through_date, status, closed_by_id, closed_by_name, closed_at, note,
              reopened_by_id, reopened_by_name, reopened_at, reopen_reason
       FROM accounting_periods
       ORDER BY closed_at DESC, id DESC
       LIMIT 100`,
    )
    .toArray() as Array<{
    id: string;
    locked_through_date: string;
    status: 'CLOSED' | 'REOPENED';
    closed_by_id: string;
    closed_by_name: string | null;
    closed_at: string;
    note: string | null;
    reopened_by_id: string | null;
    reopened_by_name: string | null;
    reopened_at: string | null;
    reopen_reason: string | null;
  }>;

  return {
    lockedThroughDate: readLockedThroughDate(sql),
    periods: rows.map((r) => ({
      id: r.id,
      lockedThroughDate: r.locked_through_date,
      status: r.status,
      closedById: r.closed_by_id,
      closedByName: r.closed_by_name,
      closedAt: r.closed_at,
      note: r.note,
      reopenedById: r.reopened_by_id,
      reopenedByName: r.reopened_by_name,
      reopenedAt: r.reopened_at,
      reopenReason: r.reopen_reason,
    })),
  };
}

export function closePeriodTx(
  sql: SqlStorage,
  actor: PeriodActor,
  input: { lockedThroughDate: unknown; note?: unknown },
): { period: AccountingPeriodRow; lockedThroughDate: string } {
  const lockedThroughDate = requireIsoDate(input.lockedThroughDate, 'lockedThroughDate');
  const note =
    input.note === undefined || input.note === null || input.note === ''
      ? null
      : requireNonEmptyString(input.note, 'note', 300, 1);

  const currentLock = readLockedThroughDate(sql);
  if (currentLock && lockedThroughDate <= currentLock) {
    throw new DomainError(
      'CONFLICT',
      `Accounting period is already closed through ${currentLock}; choose a later date or reopen first`,
      409,
      { lockedThroughDate: currentLock },
    );
  }

  const openCashSession = sql
    .exec<{ id: string; number: string; business_date: string }>(
      "SELECT id, number, business_date FROM cash_sessions WHERE status = 'OPEN' AND business_date <= ? LIMIT 1",
      lockedThroughDate,
    )
    .toArray()[0];
  if (openCashSession) {
    throw new DomainError(
      'OPEN_CASH_SESSION',
      `Cannot close period through ${lockedThroughDate} while cash session ${openCashSession.number} (${openCashSession.business_date}) is still open`,
      409,
      { sessionId: openCashSession.id, businessDate: openCashSession.business_date },
    );
  }

  const nowIso = new Date().toISOString();
  const id = generateUlid();

  sql.exec(
    `INSERT INTO accounting_periods (
       id, locked_through_date, status, closed_by_id, closed_by_name, closed_at, note,
       reopened_by_id, reopened_by_name, reopened_at, reopen_reason
     ) VALUES (?, ?, 'CLOSED', ?, ?, ?, ?, NULL, NULL, NULL, NULL)`,
    id,
    lockedThroughDate,
    actor.userId,
    actor.displayName,
    nowIso,
    note,
  );
  setMetaValue(sql, 'locked_through_date', lockedThroughDate);
  touchTenantWriteTx(sql, nowIso);

  sql.exec(
    `INSERT INTO audit_events (id, event_type, source_id, actor_id, payload_json, created_at)
     VALUES (?, 'PERIOD_CLOSED', ?, ?, ?, ?)`,
    generateUlid(),
    id,
    actor.userId,
    JSON.stringify({ previousLockedThroughDate: currentLock, lockedThroughDate, note, actorName: actor.displayName }),
    nowIso,
  );

  return {
    lockedThroughDate,
    period: {
      id,
      lockedThroughDate,
      status: 'CLOSED',
      closedById: actor.userId,
      closedByName: actor.displayName,
      closedAt: nowIso,
      note,
      reopenedById: null,
      reopenedByName: null,
      reopenedAt: null,
      reopenReason: null,
    },
  };
}

export function reopenPeriodTx(
  sql: SqlStorage,
  actor: PeriodActor,
  input: { reason: unknown; newLockedThroughDate?: unknown },
): { previousLockedThroughDate: string; lockedThroughDate: string | null } {
  const reason = requireNonEmptyString(input.reason, 'reason', 400, 5);
  const currentLock = readLockedThroughDate(sql);
  if (!currentLock) {
    throw new DomainError('CONFLICT', 'No accounting period is currently closed', 409);
  }

  let nextLock: string | null = null;
  if (input.newLockedThroughDate !== undefined && input.newLockedThroughDate !== null && input.newLockedThroughDate !== '') {
    nextLock = requireIsoDate(input.newLockedThroughDate, 'newLockedThroughDate');
    if (nextLock >= currentLock) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `newLockedThroughDate (${nextLock}) must be earlier than current lock (${currentLock})`,
        400,
        { field: 'newLockedThroughDate' },
      );
    }
  }

  const nowIso = new Date().toISOString();
  // Mark affected CLOSED period rows as REOPENED
  if (nextLock) {
    sql.exec(
      `UPDATE accounting_periods
       SET status = 'REOPENED', reopened_by_id = ?, reopened_by_name = ?, reopened_at = ?, reopen_reason = ?
       WHERE status = 'CLOSED' AND locked_through_date > ?`,
      actor.userId,
      actor.displayName,
      nowIso,
      reason,
      nextLock,
    );
  } else {
    sql.exec(
      `UPDATE accounting_periods
       SET status = 'REOPENED', reopened_by_id = ?, reopened_by_name = ?, reopened_at = ?, reopen_reason = ?
       WHERE status = 'CLOSED'`,
      actor.userId,
      actor.displayName,
      nowIso,
      reason,
    );
  }

  setMetaValue(sql, 'locked_through_date', nextLock ?? '');
  touchTenantWriteTx(sql, nowIso);

  sql.exec(
    `INSERT INTO audit_events (id, event_type, source_id, actor_id, payload_json, created_at)
     VALUES (?, 'PERIOD_REOPENED', ?, ?, ?, ?)`,
    generateUlid(),
    currentLock,
    actor.userId,
    JSON.stringify({
      previousLockedThroughDate: currentLock,
      newLockedThroughDate: nextLock,
      reason,
      actorName: actor.displayName,
    }),
    nowIso,
  );

  return {
    previousLockedThroughDate: currentLock,
    lockedThroughDate: nextLock,
  };
}

// ==================== Backups, Inspect, Restore & Business Reset ====================

export function readBackupStatus(sql: SqlStorage, r2Bound: boolean): BackupStatusResult {
  const secretHash = getMetaValue(sql, 'backup_secret_hash');
  const lastWriteAt = getMetaValue(sql, 'last_write_at') || null;
  const lastDailyBackupAt = getMetaValue(sql, 'last_daily_backup_at') || null;
  const lastWeeklyBackupKey = getMetaValue(sql, 'last_weekly_backup_key') || null;
  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    backupSecretConfigured: secretHash.length > 0,
    r2AutoBackupEnabled: r2Bound,
    lockedThroughDate: readLockedThroughDate(sql),
    lastWriteAt,
    lastDailyBackupAt,
    lastWeeklyBackupKey,
    sqliteSizeBytes: sql.databaseSize,
    retentionPolicy: {
      dailyDays: 7,
      weeklyCount: 4,
      safetyCount: 3,
      skipIdleDays: true,
    },
  };
}

export function listBackupHistory(sql: SqlStorage, limit = 50): BackupHistoryRow[] {
  const safeLimit = Math.max(1, Math.min(100, limit));
  const rows = sql
    .exec(
      `SELECT id, kind, r2_key, checksum_sha256, encrypted, size_bytes, row_count, schema_version,
              actor_id, actor_name, note, created_at
       FROM backup_history
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
      safeLimit,
    )
    .toArray() as Array<{
    id: string;
    kind: BackupHistoryRow['kind'];
    r2_key: string | null;
    checksum_sha256: string | null;
    encrypted: number;
    size_bytes: number;
    row_count: number;
    schema_version: number;
    actor_id: string;
    actor_name: string | null;
    note: string | null;
    created_at: string;
  }>;

  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    r2Key: r.r2_key,
    checksumSha256: r.checksum_sha256,
    encrypted: r.encrypted === 1,
    sizeBytes: r.size_bytes,
    rowCount: r.row_count,
    schemaVersion: r.schema_version,
    actorId: r.actor_id,
    actorName: r.actor_name,
    note: r.note,
    createdAt: r.created_at,
  }));
}

export function recordBackupHistoryTx(
  sql: SqlStorage,
  entry: {
    kind: BackupHistoryRow['kind'];
    r2Key?: string | null;
    checksumSha256?: string | null;
    encrypted?: boolean;
    sizeBytes?: number;
    rowCount?: number;
    actorId: string;
    actorName: string | null;
    note?: string | null;
  },
): string {
  const id = generateUlid();
  const nowIso = new Date().toISOString();
  sql.exec(
    `INSERT INTO backup_history (
       id, kind, r2_key, checksum_sha256, encrypted, size_bytes, row_count, schema_version,
       actor_id, actor_name, note, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    entry.kind,
    entry.r2Key ?? null,
    entry.checksumSha256 ?? null,
    entry.encrypted ? 1 : 0,
    entry.sizeBytes ?? 0,
    entry.rowCount ?? 0,
    CURRENT_SCHEMA_VERSION,
    entry.actorId,
    entry.actorName,
    entry.note ?? null,
    nowIso,
  );
  return id;
}

export function setBackupSecretHashTx(sql: SqlStorage, actor: PeriodActor, secretHash: string): void {
  const nowIso = new Date().toISOString();
  setMetaValue(sql, 'backup_secret_hash', secretHash);
  sql.exec(
    `INSERT INTO audit_events (id, event_type, source_id, actor_id, payload_json, created_at)
     VALUES (?, 'BACKUP_SECRET_ROTATED', 'default', ?, ?, ?)`,
    generateUlid(),
    actor.userId,
    JSON.stringify({ actorName: actor.displayName }),
    nowIso,
  );
}

export function readBackupSecretHash(sql: SqlStorage): string | null {
  const val = getMetaValue(sql, 'backup_secret_hash');
  return val.length > 0 ? val : null;
}

export function readTenantBusinessName(sql: SqlStorage): string {
  const row = sql.exec("SELECT value_json FROM business_settings WHERE key = 'business'").toArray()[0] as
    | { value_json: string }
    | undefined;
  if (row) {
    try {
      const parsed = JSON.parse(row.value_json) as { businessName?: string };
      if (typeof parsed.businessName === 'string' && parsed.businessName.trim()) {
        return parsed.businessName.trim();
      }
    } catch {
      // fall through
    }
  }
  return getMetaValue(sql, 'business_name') || 'My Business';
}

export async function buildTenantBackupArchive(sql: SqlStorage, tenantId: string): Promise<TenantBackupArchive> {
  const tables: Record<string, Array<Record<string, unknown>>> = {};
  const tableCounts: Record<string, number> = {};
  let totalRows = 0;

  for (const table of BACKUP_TABLES_PARENT_FIRST) {
    let rows = sql.exec(`SELECT * FROM ${table}`).toArray() as Array<Record<string, unknown>>;
    if (table === 'tenant_meta') {
      // Never export hashed backup secret inside plaintext backup payload
      rows = rows.filter((r) => r.key !== 'backup_secret_hash');
    }
    tables[table] = rows;
    tableCounts[table] = rows.length;
    totalRows += rows.length;
  }

  const payload: TenantBackupPayload = {
    format: 'hisabiq-tenant-backup',
    version: BACKUP_FORMAT_VERSION,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    tenantId,
    businessName: readTenantBusinessName(sql),
    exportedAt: new Date().toISOString(),
    tableCounts,
    totalRows,
    tables,
  };
  const checksumSha256 = await sha256Hex(JSON.stringify(payload));
  return { payload, checksumSha256 };
}

export async function parseAndVerifyArchive(
  rawArchive: unknown,
  expectedTenantId: string,
): Promise<{ archive: TenantBackupArchive; tenantMatches: boolean }> {
  if (typeof rawArchive !== 'object' || rawArchive === null || Array.isArray(rawArchive)) {
    throw new DomainError('INVALID_BACKUP_ARCHIVE', 'Backup archive must be a JSON object', 400);
  }
  const obj = rawArchive as Record<string, unknown>;
  if (typeof obj.checksumSha256 !== 'string' || typeof obj.payload !== 'object' || obj.payload === null) {
    throw new DomainError('INVALID_BACKUP_ARCHIVE', 'Backup archive missing payload or checksumSha256', 400);
  }
  const payload = obj.payload as Record<string, unknown>;
  if (
    payload.format !== 'hisabiq-tenant-backup' ||
    payload.version !== BACKUP_FORMAT_VERSION ||
    typeof payload.schemaVersion !== 'number' ||
    payload.schemaVersion > CURRENT_SCHEMA_VERSION ||
    payload.schemaVersion < 1 ||
    typeof payload.tenantId !== 'string' ||
    typeof payload.exportedAt !== 'string' ||
    typeof payload.tables !== 'object' ||
    payload.tables === null ||
    Array.isArray(payload.tables)
  ) {
    throw new DomainError('INVALID_BACKUP_ARCHIVE', 'Unsupported or incompatible backup schema/format', 400);
  }

  const computedChecksum = await sha256Hex(JSON.stringify(payload));
  if (computedChecksum !== obj.checksumSha256) {
    throw new DomainError('BACKUP_CHECKSUM_MISMATCH', 'Backup SHA-256 integrity check failed (archive modified or corrupt)', 400);
  }

  const tablesObj = payload.tables as Record<string, unknown>;
  for (const key of Object.keys(tablesObj)) {
    if (!BACKUP_TABLE_SET.has(key)) {
      throw new DomainError('INVALID_BACKUP_ARCHIVE', `Unknown table "${key}" in backup archive`, 400);
    }
    if (!Array.isArray(tablesObj[key])) {
      throw new DomainError('INVALID_BACKUP_ARCHIVE', `Table "${key}" rows must be an array`, 400);
    }
  }

  const typedArchive = rawArchive as TenantBackupArchive;
  return {
    archive: typedArchive,
    tenantMatches: typedArchive.payload.tenantId === expectedTenantId,
  };
}

function getTableColumns(sql: SqlStorage, table: string): string[] {
  const rows = sql.exec(`PRAGMA table_info(${table})`).toArray() as Array<{ name: string }>;
  return rows.map((r) => r.name);
}

/**
 * Atomically restores all tables from a verified TenantBackupArchive inside a single SQLite transaction.
 * Any FK violation or corrupt row throws and rolls back the entire restore cleanly.
 */
export function restoreTenantSnapshotTx(
  sql: SqlStorage,
  actor: PeriodActor,
  archive: TenantBackupArchive,
  note: string | null,
): { restoredTables: number; restoredRows: number; checksumSha256: string } {
  const preservedSecretHash = getMetaValue(sql, 'backup_secret_hash');
  const preservedTenantId = getMetaValue(sql, 'tenant_id');

  // 1. Delete in strict child-first order (keeping FK enforcement active!)
  const childFirst = [...BACKUP_TABLES_PARENT_FIRST].reverse();
  for (const table of childFirst) {
    sql.exec(`DELETE FROM ${table}`);
  }
  sql.exec('DELETE FROM idempotency_keys');
  sql.exec('DELETE FROM outbox_events');

  // 2. Insert in strict parent-first topological order
  let restoredRows = 0;
  let restoredTables = 0;
  for (const table of BACKUP_TABLES_PARENT_FIRST) {
    const rows = archive.payload.tables[table];
    if (!Array.isArray(rows) || rows.length === 0) continue;
    const validCols = new Set(getTableColumns(sql, table));
    restoredTables += 1;

    for (const row of rows) {
      if (typeof row !== 'object' || row === null || Array.isArray(row)) {
        throw new DomainError('INVALID_BACKUP_ARCHIVE', `Malformed row in table ${table}`, 400);
      }
      const rawKeys = Object.keys(row);
      if (rawKeys.length === 0) {
        throw new DomainError('INVALID_BACKUP_ARCHIVE', `Empty row object in table ${table}`, 400);
      }
      for (const k of rawKeys) {
        if (!validCols.has(k)) {
          throw new DomainError('INVALID_BACKUP_ARCHIVE', `Unknown column "${k}" in table ${table}`, 400);
        }
      }
      const placeholders = rawKeys.map(() => '?').join(', ');
      const vals = rawKeys.map((c) => {
        const v = row[c];
        if (v === undefined || v === null) return null;
        if (typeof v === 'string' || typeof v === 'number') return v;
        throw new DomainError('INVALID_BACKUP_ARCHIVE', `Invalid non-scalar value in ${table}.${c}`, 400);
      });
      try {
        sql.exec(`INSERT INTO ${table} (${rawKeys.join(', ')}) VALUES (${placeholders})`, ...vals);
      } catch {
        throw new DomainError(
          'INVALID_BACKUP_ARCHIVE',
          `Backup archive failed relational integrity check while restoring table ${table}`,
          400,
        );
      }
      restoredRows += 1;
    }
  }

  // Ensure restored snapshot retains at least 1 active Owner user so tenant is never permanently locked out
  const activeOwnerCount =
    (
      sql
        .exec<{ c: number }>(
          `SELECT COUNT(*) AS c
           FROM tenant_users u
           JOIN roles r ON r.id = u.role_id
           WHERE r.code = 'owner' AND u.status = 'ACTIVE'`,
        )
        .toArray()[0]?.c
    ) ?? 0;
  if (activeOwnerCount < 1) {
    throw new DomainError(
      'INVALID_BACKUP_ARCHIVE',
      'Backup archive must contain at least one active owner account',
      400,
    );
  }

  // Always re-anchor immutable tenant identity & local backup secret hash (even if empty)
  if (preservedTenantId) setMetaValue(sql, 'tenant_id', preservedTenantId);
  setMetaValue(sql, 'backup_secret_hash', preservedSecretHash);

  // If restoring an older schema archive (e.g. v10), backfill Migration 11 system-role offline.* permissions so Owner/Manager/Cashier aren't locked out of MOD-020
  if (archive.payload.schemaVersion < CURRENT_SCHEMA_VERSION) {
    sql.exec(
      `INSERT OR IGNORE INTO role_permissions (role_id, permission_code)
       SELECT r.id, p.code FROM roles r
       JOIN (
         SELECT 'offline.device.view' AS code UNION ALL
         SELECT 'offline.device.manage' UNION ALL
         SELECT 'offline.sync.push' UNION ALL
         SELECT 'offline.conflict.resolve'
       ) p ON r.code = 'owner'`,
    );
    sql.exec(
      `INSERT OR IGNORE INTO role_permissions (role_id, permission_code)
       SELECT r.id, p.code FROM roles r
       JOIN (
         SELECT 'offline.device.view' AS code UNION ALL
         SELECT 'offline.sync.push' UNION ALL
         SELECT 'offline.conflict.resolve'
       ) p ON r.code = 'manager'`,
    );
    sql.exec(
      `INSERT OR IGNORE INTO role_permissions (role_id, permission_code)
       SELECT r.id, p.code FROM roles r
       JOIN (
         SELECT 'offline.device.view' AS code UNION ALL
         SELECT 'offline.sync.push'
       ) p ON r.code = 'cashier'`,
    );
    sql.exec(
      `INSERT OR IGNORE INTO accounts_gl (code, name, kind, normal_side, is_system)
       VALUES ('WARRANTY_EXPENSE', 'Warranty Replacement & Service Expense', 'EXPENSE', 'DEBIT', 1)`,
    );
    sql.exec(`INSERT OR IGNORE INTO tenant_meta (key, value) VALUES ('qt_seq', '0')`);
    sql.exec(`INSERT OR IGNORE INTO tenant_meta (key, value) VALUES ('wrn_seq', '0')`);
    sql.exec(`INSERT OR IGNORE INTO tenant_meta (key, value) VALUES ('rec_seq', '0')`);
  }

  const nowIso = new Date().toISOString();
  touchTenantWriteTx(sql, nowIso);
  recordBackupHistoryTx(sql, {
    kind: 'RESTORE',
    checksumSha256: archive.checksumSha256,
    rowCount: restoredRows,
    actorId: actor.userId,
    actorName: actor.displayName,
    note: note ?? `Restored snapshot exported at ${archive.payload.exportedAt}`,
  });

  sql.exec(
    `INSERT INTO audit_events (id, event_type, source_id, actor_id, payload_json, created_at)
     VALUES (?, 'BACKUP_RESTORED', ?, ?, ?, ?)`,
    generateUlid(),
    archive.checksumSha256.slice(0, 16),
    actor.userId,
    JSON.stringify({
      exportedAt: archive.payload.exportedAt,
      restoredTables,
      restoredRows,
      actorName: actor.displayName,
      note,
    }),
    nowIso,
  );

  return { restoredTables, restoredRows, checksumSha256: archive.checksumSha256 };
}

/**
 * Atomically resets all operational transactions, journals, stock, parties & products
 * while preserving Owner/Team users, Roles, Business/Invoice Settings & Control D1 Subscription.
 */
export function resetTenantBusinessTx(
  sql: SqlStorage,
  actor: PeriodActor,
  note: string | null,
): { wipedTables: number; preservedUsers: number; preservedRoles: number } {
  let wipedTables = 0;
  for (const table of RESET_WIPE_TABLES_CHILD_FIRST) {
    sql.exec(`DELETE FROM ${table}`);
    wipedTables += 1;
  }
  // Remove non-system custom GL accounts (e.g. deleted custom bank/MFS accounts)
  sql.exec('DELETE FROM accounts_gl WHERE is_system = 0');

  // Clear period lock, reset all canonical document sequences to 0, barcode_seq to 100000, offline_invoice_block_next to 1, and allow unit re-seeding
  setMetaValue(sql, 'locked_through_date', '');
  for (const seqKey of RESET_SEQUENCE_KEYS) {
    setMetaValue(sql, seqKey, '0');
  }
  setMetaValue(sql, 'offline_invoice_block_next', '1');
  setMetaValue(sql, 'barcode_seq', '100000');
  sql.exec("DELETE FROM tenant_meta WHERE key = 'default_units_seeded'");

  const nowIso = new Date().toISOString();
  // Ensure default GL accounts, default location, default units, Main Cash Drawer, and default expense categories exist
  for (const gl of DEFAULT_GL_ACCOUNTS) {
    sql.exec(
      `INSERT OR IGNORE INTO accounts_gl (code, name, kind, normal_side, is_system) VALUES (?, ?, ?, ?, 1)`,
      gl.code,
      gl.name,
      gl.kind,
      gl.normalSide,
    );
  }
  ensureDefaultLocation(sql, nowIso);
  seedDefaultUnitsOnce(sql, nowIso);
  sql.exec(
    `INSERT OR IGNORE INTO money_accounts (
       id, code, name, name_norm, type, gl_account_code, is_default, is_drawer, status, version, created_at, updated_at
     ) VALUES (?, 'CASH:MAIN', 'Main Cash', 'main cash', 'CASH', 'CASH:MAIN', 1, 1, 'ACTIVE', 1, ?, ?)`,
    generateUlid(),
    nowIso,
    nowIso,
  );
  ensureDefaultExpenseCategories(sql);

  const preservedUsers =
    (sql.exec('SELECT COUNT(*) AS c FROM tenant_users').toArray()[0] as { c: number } | undefined)?.c ?? 0;
  const preservedRoles =
    (sql.exec('SELECT COUNT(*) AS c FROM roles').toArray()[0] as { c: number } | undefined)?.c ?? 0;

  touchTenantWriteTx(sql, nowIso);
  recordBackupHistoryTx(sql, {
    kind: 'RESET',
    actorId: actor.userId,
    actorName: actor.displayName,
    note: note ?? 'Owner triggered full business data reset',
  });

  sql.exec(
    `INSERT INTO audit_events (id, event_type, source_id, actor_id, payload_json, created_at)
     VALUES (?, 'BUSINESS_RESET', ?, ?, ?, ?)`,
    generateUlid(),
    getMetaValue(sql, 'tenant_id') || 'tenant',
    actor.userId,
    JSON.stringify({ wipedTables, preservedUsers, preservedRoles, actorName: actor.displayName, note }),
    nowIso,
  );

  return { wipedTables, preservedUsers, preservedRoles };
}

export function collectTenantUsageTelemetry(sql: SqlStorage, tenantId: string, now = new Date()): TenantUsageTelemetry {
  const usageDate = now.toISOString().slice(0, 10);
  const monthPrefix = `${usageDate.slice(0, 7)}%`;

  const monthlyInvoices =
    (
      sql
        .exec("SELECT COUNT(*) AS c FROM sales WHERE status = 'POSTED' AND business_date LIKE ?", monthPrefix)
        .toArray()[0] as { c: number } | undefined
    )?.c ?? 0;
  const activeProducts =
    (
      sql.exec("SELECT COUNT(*) AS c FROM products WHERE status = 'ACTIVE'").toArray()[0] as { c: number } | undefined
    )?.c ?? 0;
  const activeUsers =
    (
      sql.exec("SELECT COUNT(*) AS c FROM tenant_users WHERE status = 'ACTIVE'").toArray()[0] as
        | { c: number }
        | undefined
    )?.c ?? 0;

  const sqliteSizeBytes = sql.databaseSize;
  const storageUsedMb = Math.round((sqliteSizeBytes / (1024 * 1024)) * 100) / 100;
  const dailyWriteOps = Number(getMetaValue(sql, 'daily_write_ops')) || 0;

  // 50% Cloudflare Free-tier thresholds (500 MB SQLite DO soft cap -> 250 MB; 100k daily write ops -> 50k)
  const alerts: string[] = [];
  if (storageUsedMb >= 250) alerts.push(`SQLite storage ${storageUsedMb}MB >= 250MB (50% Free cap)`);
  if (dailyWriteOps >= 50_000) alerts.push(`Daily write ops ${dailyWriteOps} >= 50,000 (50% Free cap)`);

  return {
    tenantId,
    usageDate,
    monthlyInvoices,
    activeProducts,
    activeUsers,
    sqliteSizeBytes,
    storageUsedMb,
    dailyWriteOps,
    freeTierAlert: alerts.length > 0,
    alertReason: alerts.length > 0 ? alerts.join('; ') : null,
  };
}
