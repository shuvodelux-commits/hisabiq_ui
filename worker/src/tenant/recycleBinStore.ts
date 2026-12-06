import { DomainError } from '../http/envelope.ts';
import { generateUlid, isUlid } from '../domain/ulid.ts';
import type { PermissionCode } from '../domain/permissions.ts';
import { escapeLike, requirePerm } from './moneyStore.ts';
import { touchTenantWriteTx } from './backupPeriodStore.ts';

/**
 * Phase 8C-1 (MOD-020) — Source-Specific 30-Day Recycle Bin Store (D14).
 *
 * Only non-posted drafts and soft-deleted/archived master records may enter the Recycle Bin.
 * Posted accounting/stock history (sales, purchases, returns, expenses, payments, journals)
 * is strictly immutable and NEVER enters the Recycle Bin.
 */

export const RECYCLE_RETENTION_DAYS = 30;
export const RECYCLE_RETENTION_MS = RECYCLE_RETENTION_DAYS * 86_400_000;
export const MAX_ACTIVE_PURCHASE_DRAFTS = 100;

export const ELIGIBLE_RECYCLE_KINDS = [
  'SALE_DRAFT',
  'PURCHASE_DRAFT',
  'QUOTATION',
  'PRODUCT',
  'PARTY',
  'EXPENSE_CATEGORY',
  'CATEGORY',
  'BRAND',
  'UNIT',
] as const;

export type RecycleEntityKind = (typeof ELIGIBLE_RECYCLE_KINDS)[number];
export type RecycleModule = 'SALES' | 'PURCHASES' | 'PRODUCTS' | 'PARTIES' | 'EXPENSES' | 'CATALOG';
export type RecycleState = 'DELETED' | 'RESTORED' | 'PURGED' | 'EXPIRED';

const ELIGIBLE_KIND_SET = new Set<string>(ELIGIBLE_RECYCLE_KINDS);

const IMMUTABLE_POSTED_KINDS = new Set<string>([
  'SALE',
  'SALE_INVOICE',
  'INVOICE',
  'PURCHASE',
  'PURCHASE_BILL',
  'SALES_RETURN',
  'PURCHASE_RETURN',
  'EXPENSE',
  'PAYMENT',
  'CUSTOMER_PAYMENT',
  'SUPPLIER_PAYMENT',
  'MONEY_MOVEMENT',
  'CASH_SESSION',
  'JOURNAL',
  'JOURNAL_ENTRY',
  'STOCK_MOVEMENT',
  'STOCK_ADJUSTMENT',
]);

export interface RecycleActor {
  userId: string;
  displayName: string;
}

export interface RecycleBinEntryDto {
  id: string;
  entityKind: RecycleEntityKind;
  module: RecycleModule;
  sourceId: string;
  label: string;
  summary: Record<string, unknown> | null;
  state: RecycleState;
  deletedById: string;
  deletedByName: string | null;
  deletedAt: string;
  expiresAt: string;
  daysRemaining: number;
  restoredById: string | null;
  restoredByName: string | null;
  restoredAt: string | null;
  purgedById: string | null;
  purgedByName: string | null;
  purgedAt: string | null;
  version: number;
}

export interface RecycleBinDetailDto extends RecycleBinEntryDto {
  snapshot: Record<string, unknown>;
}

export interface RecycleBinListResult {
  items: RecycleBinEntryDto[];
  nextCursor: string | null;
  counts: {
    deleted: number;
    expiringSoon: number;
    restored: number;
    purged: number;
    expired: number;
  };
}

type RecycleRow = {
  id: string;
  entity_kind: RecycleEntityKind;
  module: RecycleModule;
  source_id: string;
  label: string;
  summary_json: string | null;
  snapshot_json: string;
  state: RecycleState;
  deleted_by_id: string;
  deleted_by_name: string | null;
  deleted_at: string;
  expires_at: string;
  expires_epoch_ms: number;
  restored_by_id: string | null;
  restored_by_name: string | null;
  restored_at: string | null;
  purged_by_id: string | null;
  purged_by_name: string | null;
  purged_at: string | null;
  version: number;
}

function safeParseObject(json: string | null): Record<string, unknown> | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function mapRecycleRow(row: RecycleRow, nowMs: number): RecycleBinEntryDto {
  const remainingMs = Math.max(0, row.expires_epoch_ms - nowMs);
  const daysRemaining = row.state === 'DELETED' ? Math.ceil(remainingMs / 86_400_000) : 0;
  return {
    id: row.id,
    entityKind: row.entity_kind,
    module: row.module,
    sourceId: row.source_id,
    label: row.label,
    summary: safeParseObject(row.summary_json),
    state: row.state,
    deletedById: row.deleted_by_id,
    deletedByName: row.deleted_by_name,
    deletedAt: row.deleted_at,
    expiresAt: row.expires_at,
    daysRemaining,
    restoredById: row.restored_by_id,
    restoredByName: row.restored_by_name,
    restoredAt: row.restored_at,
    purgedById: row.purged_by_id,
    purgedByName: row.purged_by_name,
    purgedAt: row.purged_at,
    version: row.version,
  };
}

function writeRecycleAudit(
  sql: SqlStorage,
  eventType: string,
  entityId: string,
  actorId: string,
  payload: Record<string, unknown>,
  nowIso: string,
): void {
  sql.exec(
    `INSERT INTO audit_events (id, event_type, source_id, actor_id, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    generateUlid(),
    eventType,
    entityId,
    actorId,
    JSON.stringify({ entityType: 'recycle_bin', ...payload }),
    nowIso,
  );
  touchTenantWriteTx(sql, nowIso);
}

/**
 * Transitions any overdue DELETED entries past their 30-day retention window to EXPIRED
 * and hard-deletes expired purchase_drafts. Safe to call from alarm(), maintenance, or API.
 */
export function purgeExpiredRecycleBinTx(
  sql: SqlStorage,
  nowMs: number = Date.now(),
  actorId = 'SYSTEM_ALARM',
): { expiredCount: number; purgedPurchaseDrafts: number; purgedQuotations: number } {
  const nowIso = new Date(nowMs).toISOString();
  const expiredRows = sql
    .exec<{ id: string; entity_kind: RecycleEntityKind; source_id: string }>(
      `SELECT id, entity_kind, source_id
       FROM recycle_bin_entries
       WHERE state = 'DELETED' AND expires_epoch_ms <= ?`,
      nowMs,
    )
    .toArray();

  for (const row of expiredRows) {
    sql.exec(
      `UPDATE recycle_bin_entries
       SET state = 'EXPIRED', snapshot_json = '{}', version = version + 1
       WHERE id = ?`,
      row.id,
    );
  }

  const expiredPurchaseDrafts = sql
    .exec<{ id: string }>(
      `SELECT id FROM purchase_drafts
       WHERE deleted_at IS NOT NULL AND recoverable_until_epoch_ms IS NOT NULL AND recoverable_until_epoch_ms <= ?`,
      nowMs,
    )
    .toArray();
  for (const draft of expiredPurchaseDrafts) {
    sql.exec('DELETE FROM purchase_drafts WHERE id = ?', draft.id);
  }

  const expiredQuotations = sql
    .exec<{ id: string }>(
      `SELECT id FROM quotations
       WHERE deleted_at IS NOT NULL AND recoverable_until_epoch_ms IS NOT NULL AND recoverable_until_epoch_ms <= ?`,
      nowMs,
    )
    .toArray();
  for (const qt of expiredQuotations) {
    sql.exec('DELETE FROM quotation_lines WHERE quotation_id = ?', qt.id);
    sql.exec('DELETE FROM quotations WHERE id = ?', qt.id);
  }

  if (expiredRows.length > 0 || expiredPurchaseDrafts.length > 0 || expiredQuotations.length > 0) {
    writeRecycleAudit(
      sql,
      'recycle_bin.expired_purged',
      generateUlid(),
      actorId,
      {
        expiredCount: expiredRows.length,
        purgedPurchaseDrafts: expiredPurchaseDrafts.length,
        purgedQuotations: expiredQuotations.length,
      },
      nowIso,
    );
  }

  return {
    expiredCount: expiredRows.length,
    purgedPurchaseDrafts: expiredPurchaseDrafts.length,
    purgedQuotations: expiredQuotations.length,
  };
}

/**
 * Internal helper invoked by source delete/archive transactions (e.g. deleteSaleDraftTx,
 * deletePurchaseDraftTx, archiveEligibleEntityTx) to record a 30-day Recycle Bin entry.
 */
export function recordRecycleEntryTx(
  sql: SqlStorage,
  input: {
    entityKind: RecycleEntityKind;
    module: RecycleModule;
    sourceId: string;
    label: string;
    summary?: Record<string, unknown> | null;
    snapshot: Record<string, unknown>;
    actorId: string;
    actorName?: string | null;
    nowIso?: string;
    expiresEpochMs?: number;
  },
): RecycleBinEntryDto {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const expiresEpochMs = input.expiresEpochMs ?? nowMs + RECYCLE_RETENTION_MS;
  const expiresAt = new Date(expiresEpochMs).toISOString();
  const id = generateUlid();

  // If a prior open DELETED row exists for the exact same source, close it as EXPIRED to avoid duplicates.
  sql.exec(
    `UPDATE recycle_bin_entries
     SET state = 'EXPIRED', snapshot_json = '{}', version = version + 1
     WHERE entity_kind = ? AND source_id = ? AND state = 'DELETED'`,
    input.entityKind,
    input.sourceId,
  );

  sql.exec(
    `INSERT INTO recycle_bin_entries (
       id, entity_kind, module, source_id, label, summary_json, snapshot_json,
       state, deleted_by_id, deleted_by_name, deleted_at, expires_at, expires_epoch_ms, version
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 'DELETED', ?, ?, ?, ?, ?, 1)`,
    id,
    input.entityKind,
    input.module,
    input.sourceId,
    input.label.trim().slice(0, 180) || input.sourceId,
    input.summary ? JSON.stringify(input.summary) : null,
    JSON.stringify(input.snapshot),
    input.actorId,
    input.actorName ?? null,
    nowIso,
    expiresAt,
    expiresEpochMs,
  );

  const created = sql
    .exec<RecycleRow>('SELECT * FROM recycle_bin_entries WHERE id = ? LIMIT 1', id)
    .one();
  return mapRecycleRow(created, nowMs);
}

/**
 * Syncs open Recycle Bin entries to RESTORED when a record is restored through a source endpoint
 * (such as POST /api/v1/purchases/drafts/:id/restore).
 */
export function markRecycleRestoredForSourceTx(
  sql: SqlStorage,
  entityKind: RecycleEntityKind,
  sourceId: string,
  actor: { userId: string; displayName: string | null },
  nowIso: string,
): void {
  sql.exec(
    `UPDATE recycle_bin_entries
     SET state = 'RESTORED',
         restored_by_id = ?,
         restored_by_name = ?,
         restored_at = ?,
         version = version + 1
     WHERE entity_kind = ? AND source_id = ? AND state = 'DELETED'`,
    actor.userId,
    actor.displayName,
    nowIso,
    entityKind,
    sourceId,
  );
}

function canViewPurchaseDraftRecycle(permissions: ReadonlySet<PermissionCode>): boolean {
  return permissions.has('purchase.bill.view') && permissions.has('inventory.cost.view');
}

function canViewQuotationRecycle(permissions: ReadonlySet<PermissionCode>): boolean {
  return permissions.has('sale.invoice.view');
}

function assertPartyIdentityWideManage(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  partyId: string,
): void {
  const roles = sql
    .exec<{ role: string }>('SELECT role FROM party_roles WHERE party_id = ?', partyId)
    .toArray()
    .map((r) => r.role.toUpperCase());
  if (roles.length === 0) {
    if (
      !permissions.has('party.customer.manage') &&
      !permissions.has('party.supplier.manage') &&
      !permissions.has('party.vendor.manage')
    ) {
      throw new DomainError('FORBIDDEN', 'Missing permission to manage party', 403);
    }
    return;
  }
  for (const role of roles) {
    if (role === 'CUSTOMER' && !permissions.has('party.customer.manage')) {
      throw new DomainError('FORBIDDEN', 'Missing party.customer.manage permission for this party', 403);
    }
    if (role === 'SUPPLIER' && !permissions.has('party.supplier.manage')) {
      throw new DomainError('FORBIDDEN', 'Missing party.supplier.manage permission for this party', 403);
    }
    if (role === 'VENDOR' && !permissions.has('party.vendor.manage')) {
      throw new DomainError('FORBIDDEN', 'Missing party.vendor.manage permission for this party', 403);
    }
    if (role === 'LENDER' || role === 'BORROWER') {
      throw new DomainError('FORBIDDEN', 'Non-trading lender/borrower party identities cannot be modified via Recycle Bin', 403);
    }
  }
}

function mapRecycleRowWithEffectiveState(row: RecycleRow, nowMs: number): RecycleBinEntryDto {
  const dto = mapRecycleRow(row, nowMs);
  if (dto.state === 'DELETED' && row.expires_epoch_ms <= nowMs) {
    return { ...dto, state: 'EXPIRED', daysRemaining: 0 };
  }
  return dto;
}

export function listRecycleBinEntries(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  query: {
    state?: string;
    entityKind?: string;
    module?: string;
    search?: string;
    cursor?: string;
    limit?: number;
  },
): RecycleBinListResult {
  requirePerm(permissions, 'recovery.view');
  const nowMs = Date.now();
  const canSeePurchaseDrafts = canViewPurchaseDraftRecycle(permissions);
  const canSeeQuotations = canViewQuotationRecycle(permissions);

  const stateFilter = (query.state ?? 'DELETED').toUpperCase();
  if (!['DELETED', 'RESTORED', 'PURGED', 'EXPIRED', 'ALL'].includes(stateFilter)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid recycle bin state filter', 400, { field: 'state' });
  }
  const kindFilter = query.entityKind ? query.entityKind.toUpperCase() : null;
  if (kindFilter && !ELIGIBLE_KIND_SET.has(kindFilter)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid entityKind filter', 400, { field: 'entityKind' });
  }
  const moduleFilter = query.module ? query.module.toUpperCase() : null;
  if (moduleFilter && !['SALES', 'PURCHASES', 'PRODUCTS', 'PARTIES', 'EXPENSES', 'CATALOG'].includes(moduleFilter)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid module filter', 400, { field: 'module' });
  }
  const cursor = query.cursor?.trim() || null;
  if (cursor && !isUlid(cursor)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid cursor ULID', 400, { field: 'cursor' });
  }
  const limit = Math.min(Math.max(query.limit ?? 50, 1), 100);

  const visClauses: string[] = [];
  if (!canSeePurchaseDrafts) {
    visClauses.push("entity_kind != 'PURCHASE_DRAFT'");
  }
  if (!canSeeQuotations) {
    visClauses.push("entity_kind != 'QUOTATION'");
  }
  const clauses: string[] = [...visClauses];
  const params: unknown[] = [];

  if (stateFilter === 'DELETED') {
    clauses.push("state = 'DELETED' AND expires_epoch_ms > ?");
    params.push(nowMs);
  } else if (stateFilter === 'EXPIRED') {
    clauses.push("(state = 'EXPIRED' OR (state = 'DELETED' AND expires_epoch_ms <= ?))");
    params.push(nowMs);
  } else if (stateFilter !== 'ALL') {
    clauses.push('state = ?');
    params.push(stateFilter);
  }
  if (kindFilter) {
    clauses.push('entity_kind = ?');
    params.push(kindFilter);
  }
  if (moduleFilter) {
    clauses.push('module = ?');
    params.push(moduleFilter);
  }
  if (query.search?.trim()) {
    clauses.push("label LIKE ? ESCAPE '\\'");
    params.push(`%${escapeLike(query.search.trim())}%`);
  }
  if (cursor) {
    clauses.push('id < ?');
    params.push(cursor);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = sql
    .exec<RecycleRow>(
      `SELECT * FROM recycle_bin_entries ${where} ORDER BY id DESC LIMIT ?`,
      ...params,
      limit + 1,
    )
    .toArray();

  const hasMore = rows.length > limit;
  const sliced = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore && sliced.length > 0 ? sliced[sliced.length - 1].id : null;

  const visWhere = visClauses.length > 0 ? `WHERE ${visClauses.join(' AND ')}` : '';
  const visAnd = visClauses.length > 0 ? `AND ${visClauses.join(' AND ')}` : '';
  const soonCutoff = nowMs + 7 * 86_400_000;
  const countRows = sql
    .exec<{ eff_state: RecycleState; cnt: number }>(
      `SELECT
         CASE WHEN state = 'DELETED' AND expires_epoch_ms <= ? THEN 'EXPIRED' ELSE state END AS eff_state,
         COUNT(*) AS cnt
       FROM recycle_bin_entries ${visWhere}
       GROUP BY eff_state`,
      nowMs,
    )
    .toArray();
  const countMap = new Map(countRows.map((r) => [r.eff_state, r.cnt]));
  const expiringSoon = sql
    .exec<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM recycle_bin_entries
       WHERE state = 'DELETED' AND expires_epoch_ms > ? AND expires_epoch_ms <= ? ${visAnd}`,
      nowMs,
      soonCutoff,
    )
    .one().cnt;

  return {
    items: sliced.map((r) => mapRecycleRowWithEffectiveState(r, nowMs)),
    nextCursor,
    counts: {
      deleted: countMap.get('DELETED') ?? 0,
      expiringSoon,
      restored: countMap.get('RESTORED') ?? 0,
      purged: countMap.get('PURGED') ?? 0,
      expired: countMap.get('EXPIRED') ?? 0,
    },
  };
}

export function getRecycleBinEntry(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  id: string,
): RecycleBinDetailDto {
  requirePerm(permissions, 'recovery.view');
  if (!isUlid(id)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid recycle bin entry id', 400, { field: 'id' });
  }
  const nowMs = Date.now();

  const row = sql
    .exec<RecycleRow>('SELECT * FROM recycle_bin_entries WHERE id = ? LIMIT 1', id)
    .toArray()[0];
  if (!row) {
    throw new DomainError('NOT_FOUND', 'Recycle bin entry not found', 404);
  }
  if (row.entity_kind === 'PURCHASE_DRAFT' && !canViewPurchaseDraftRecycle(permissions)) {
    throw new DomainError('FORBIDDEN', 'Purchase bill and inventory cost view permissions are required', 403);
  }
  if (row.entity_kind === 'QUOTATION' && !canViewQuotationRecycle(permissions)) {
    throw new DomainError('FORBIDDEN', 'Sales invoice view permission is required', 403);
  }
  const mapped = mapRecycleRowWithEffectiveState(row, nowMs);
  return {
    ...mapped,
    snapshot: mapped.state === 'EXPIRED' ? {} : (safeParseObject(row.snapshot_json) ?? {}),
  };
}

/**
 * Archives an eligible non-posted master record or draft into the 30-day Recycle Bin.
 * Strictly blocks posted accounting/stock documents with 400 POSTED_HISTORY_IMMUTABLE.
 */
export function archiveEligibleEntityTx(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  actor: RecycleActor,
  input: { entityKind: string; sourceId: string; reason?: string | null },
): RecycleBinEntryDto {
  const kind = input.entityKind.trim().toUpperCase();
  if (IMMUTABLE_POSTED_KINDS.has(kind)) {
    throw new DomainError(
      'POSTED_HISTORY_IMMUTABLE',
      `Posted ${kind} records are immutable and cannot be moved to the Recycle Bin. Use Void or Return instead.`,
      400,
      { field: 'entityKind' },
    );
  }
  if (!ELIGIBLE_KIND_SET.has(kind)) {
    throw new DomainError('VALIDATION_ERROR', `Unsupported entityKind: ${kind}`, 400, { field: 'entityKind' });
  }
  if (!isUlid(input.sourceId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid sourceId ULID', 400, { field: 'sourceId' });
  }

  const nowIso = new Date().toISOString();
  const reason = input.reason?.trim() || null;
  let entry!: RecycleBinEntryDto;

  switch (kind as RecycleEntityKind) {
    case 'PRODUCT': {
      requirePerm(permissions, 'catalog.product.manage');
      const prod = sql
        .exec<{
          id: string;
          name: string;
          sku: string | null;
          barcode: string | null;
          status: string;
          deleted_at: string | null;
          stock_qty_milli: number;
          unit_price_minor: number;
          version: number;
        }>(
          `SELECT id, name, sku, barcode, status, deleted_at, stock_qty_milli, unit_price_minor, version
           FROM products WHERE id = ? LIMIT 1`,
          input.sourceId,
        )
        .toArray()[0];
      if (!prod) throw new DomainError('NOT_FOUND', 'Product not found', 404);
      if (prod.deleted_at !== null) {
        throw new DomainError('ALREADY_ARCHIVED', 'Product is already in the recycle bin', 409);
      }
      sql.exec(
        `UPDATE products SET status = 'INACTIVE', deleted_at = ?, version = version + 1, updated_at = ? WHERE id = ?`,
        nowIso,
        nowIso,
        prod.id,
      );
      entry = recordRecycleEntryTx(sql, {
        entityKind: 'PRODUCT',
        module: 'PRODUCTS',
        sourceId: prod.id,
        label: prod.name,
        summary: { sku: prod.sku, stockQtyMilli: prod.stock_qty_milli, unitPriceMinor: prod.unit_price_minor, reason },
        snapshot: { id: prod.id, name: prod.name, sku: prod.sku, barcode: prod.barcode },
        actorId: actor.userId,
        actorName: actor.displayName,
        nowIso,
      });
      break;
    }

    case 'PARTY': {
      const party = sql
        .exec<{
          id: string;
          name: string;
          phone: string | null;
          status: string;
          is_system_reserved: number;
          version: number;
        }>(
          `SELECT id, name, phone, status, is_system_reserved, version
           FROM parties WHERE id = ? LIMIT 1`,
          input.sourceId,
        )
        .toArray()[0];
      if (!party) {
        if (
          !permissions.has('party.customer.manage') &&
          !permissions.has('party.supplier.manage') &&
          !permissions.has('party.vendor.manage')
        ) {
          throw new DomainError('FORBIDDEN', 'Missing permission to archive party', 403);
        }
        throw new DomainError('NOT_FOUND', 'Party not found', 404);
      }
      assertPartyIdentityWideManage(sql, permissions, party.id);
      if (party.is_system_reserved === 1) {
        throw new DomainError('SYSTEM_RESERVED', 'System-reserved parties (e.g. Walk-In Customer) cannot be archived', 409);
      }
      if (party.status === 'INACTIVE') {
        throw new DomainError('ALREADY_ARCHIVED', 'Party is already archived/inactive', 409);
      }
      sql.exec(
        `UPDATE parties SET status = 'INACTIVE', version = version + 1, updated_at = ? WHERE id = ?`,
        nowIso,
        party.id,
      );
      entry = recordRecycleEntryTx(sql, {
        entityKind: 'PARTY',
        module: 'PARTIES',
        sourceId: party.id,
        label: party.name,
        summary: { phone: party.phone, reason },
        snapshot: { id: party.id, name: party.name, phone: party.phone },
        actorId: actor.userId,
        actorName: actor.displayName,
        nowIso,
      });
      break;
    }

    case 'EXPENSE_CATEGORY': {
      requirePerm(permissions, 'expense.record.create');
      const cat = sql
        .exec<{ id: string; name: string; name_bn: string | null; is_system: number; status: string }>(
          'SELECT id, name, name_bn, is_system, status FROM expense_categories WHERE id = ? LIMIT 1',
          input.sourceId,
        )
        .toArray()[0];
      if (!cat) throw new DomainError('NOT_FOUND', 'Expense category not found', 404);
      if (cat.is_system === 1) {
        throw new DomainError('SYSTEM_RESERVED', 'System expense categories cannot be archived', 409);
      }
      if (cat.status === 'ARCHIVED') {
        throw new DomainError('ALREADY_ARCHIVED', 'Expense category is already archived', 409);
      }
      sql.exec(
        `UPDATE expense_categories SET status = 'ARCHIVED', version = version + 1, updated_at = ? WHERE id = ?`,
        nowIso,
        cat.id,
      );
      entry = recordRecycleEntryTx(sql, {
        entityKind: 'EXPENSE_CATEGORY',
        module: 'EXPENSES',
        sourceId: cat.id,
        label: cat.name,
        summary: { nameBn: cat.name_bn, reason },
        snapshot: { id: cat.id, name: cat.name, nameBn: cat.name_bn },
        actorId: actor.userId,
        actorName: actor.displayName,
        nowIso,
      });
      break;
    }

    case 'CATEGORY':
    case 'BRAND':
    case 'UNIT': {
      const permMap: Record<'CATEGORY' | 'BRAND' | 'UNIT', PermissionCode> = {
        CATEGORY: 'catalog.category.manage',
        BRAND: 'catalog.brand.manage',
        UNIT: 'catalog.unit.manage',
      };
      const tableMap: Record<'CATEGORY' | 'BRAND' | 'UNIT', string> = {
        CATEGORY: 'categories',
        BRAND: 'brands',
        UNIT: 'units',
      };
      requirePerm(permissions, permMap[kind as 'CATEGORY' | 'BRAND' | 'UNIT']);
      const tbl = tableMap[kind as 'CATEGORY' | 'BRAND' | 'UNIT'];
      const row = sql
        .exec<{ id: string; name: string; name_norm: string; state: string }>(
          `SELECT id, name, name_norm, state FROM ${tbl} WHERE id = ? LIMIT 1`,
          input.sourceId,
        )
        .toArray()[0];
      if (!row) throw new DomainError('NOT_FOUND', `${kind} not found`, 404);
      if (row.state === 'ARCHIVED') {
        throw new DomainError('ALREADY_ARCHIVED', `${kind} is already archived`, 409);
      }
      sql.exec(
        `UPDATE ${tbl} SET state = 'ARCHIVED', archived_at = ?, version = version + 1, updated_at = ? WHERE id = ?`,
        nowIso,
        nowIso,
        row.id,
      );
      entry = recordRecycleEntryTx(sql, {
        entityKind: kind as RecycleEntityKind,
        module: 'CATALOG',
        sourceId: row.id,
        label: row.name,
        summary: { reason },
        snapshot: { id: row.id, name: row.name, nameNorm: row.name_norm },
        actorId: actor.userId,
        actorName: actor.displayName,
        nowIso,
      });
      break;
    }

    case 'SALE_DRAFT': {
      requirePerm(permissions, 'sale.invoice.create');
      const draft = sql
        .exec<{
          id: string;
          label: string;
          customer_name: string | null;
          item_count: number;
          grand_total_minor: number;
          business_date: string;
          cart_json: string;
          version: number;
          created_by_id: string;
          saved_at: string;
          updated_at: string;
        }>('SELECT * FROM sale_drafts WHERE id = ? LIMIT 1', input.sourceId)
        .toArray()[0];
      if (!draft) throw new DomainError('NOT_FOUND', 'Sale draft not found', 404);
      sql.exec('DELETE FROM sale_drafts WHERE id = ?', draft.id);
      entry = recordRecycleEntryTx(sql, {
        entityKind: 'SALE_DRAFT',
        module: 'SALES',
        sourceId: draft.id,
        label: draft.label,
        summary: {
          customerName: draft.customer_name,
          itemCount: draft.item_count,
          grandTotalMinor: draft.grand_total_minor,
          businessDate: draft.business_date,
          reason,
        },
        snapshot: { ...draft },
        actorId: actor.userId,
        actorName: actor.displayName,
        nowIso,
      });
      break;
    }

    case 'PURCHASE_DRAFT': {
      requirePerm(permissions, 'purchase.bill.create');
      requirePerm(permissions, 'inventory.cost.view');
      const draft = sql
        .exec<{
          id: string;
          label: string;
          supplier_name: string | null;
          item_count: number;
          grand_total_minor: number;
          business_date: string;
          deleted_at: string | null;
        }>(
          'SELECT id, label, supplier_name, item_count, grand_total_minor, business_date, deleted_at FROM purchase_drafts WHERE id = ? LIMIT 1',
          input.sourceId,
        )
        .toArray()[0];
      if (!draft) throw new DomainError('NOT_FOUND', 'Purchase draft not found', 404);
      if (draft.deleted_at !== null) {
        throw new DomainError('ALREADY_ARCHIVED', 'Purchase draft is already in the recycle bin', 409);
      }
      const expiresEpochMs = Date.parse(nowIso) + RECYCLE_RETENTION_MS;
      sql.exec(
        `UPDATE purchase_drafts SET deleted_at = ?, recoverable_until_epoch_ms = ?, version = version + 1, updated_at = ? WHERE id = ?`,
        nowIso,
        expiresEpochMs,
        nowIso,
        draft.id,
      );
      entry = recordRecycleEntryTx(sql, {
        entityKind: 'PURCHASE_DRAFT',
        module: 'PURCHASES',
        sourceId: draft.id,
        label: draft.label,
        summary: {
          supplierName: draft.supplier_name,
          itemCount: draft.item_count,
          grandTotalMinor: draft.grand_total_minor,
          businessDate: draft.business_date,
          reason,
        },
        snapshot: { id: draft.id, label: draft.label, supplierName: draft.supplier_name },
        actorId: actor.userId,
        actorName: actor.displayName,
        nowIso,
        expiresEpochMs,
      });
      break;
    }

    case 'QUOTATION': {
      requirePerm(permissions, 'sale.invoice.create');
      const quote = sql
        .exec<{
          id: string;
          number: string;
          customer_name: string;
          business_date: string;
          valid_until: string;
          grand_total_minor: number;
          status: string;
          deleted_at: string | null;
        }>(
          'SELECT id, number, customer_name, business_date, valid_until, grand_total_minor, status, deleted_at FROM quotations WHERE id = ? LIMIT 1',
          input.sourceId,
        )
        .toArray()[0];
      if (!quote) throw new DomainError('NOT_FOUND', 'Quotation not found', 404);
      if (quote.deleted_at !== null) {
        throw new DomainError('ALREADY_ARCHIVED', 'Quotation is already in the recycle bin', 409);
      }
      if (quote.status !== 'DRAFT') {
        throw new DomainError('INVALID_STATE', 'Only DRAFT quotations can move to the recycle bin', 409);
      }
      const itemCount = sql
        .exec<{ c: number }>('SELECT COUNT(*) AS c FROM quotation_lines WHERE quotation_id = ?', quote.id)
        .one().c;
      const expiresEpochMs = Date.parse(nowIso) + RECYCLE_RETENTION_MS;
      sql.exec(
        `UPDATE quotations SET deleted_at = ?, recoverable_until_epoch_ms = ?, version = version + 1, updated_at = ? WHERE id = ?`,
        nowIso,
        expiresEpochMs,
        nowIso,
        quote.id,
      );
      entry = recordRecycleEntryTx(sql, {
        entityKind: 'QUOTATION',
        module: 'SALES',
        sourceId: quote.id,
        label: quote.number,
        summary: {
          customerName: quote.customer_name,
          itemCount,
          grandTotalMinor: quote.grand_total_minor,
          businessDate: quote.business_date,
          validUntil: quote.valid_until,
          reason,
        },
        snapshot: {
          id: quote.id,
          number: quote.number,
          customerName: quote.customer_name,
          businessDate: quote.business_date,
          validUntil: quote.valid_until,
          grandTotalMinor: quote.grand_total_minor,
          itemCount,
        },
        actorId: actor.userId,
        actorName: actor.displayName,
        nowIso,
        expiresEpochMs,
      });
      break;
    }
  }

  writeRecycleAudit(
    sql,
    'recycle_bin.archived',
    entry.id,
    actor.userId,
    { entityKind: entry.entityKind, sourceId: entry.sourceId, label: entry.label, reason },
    nowIso,
  );
  return entry;
}

/**
 * Source-specific restore within the 30-day recovery window.
 */
export function restoreRecycleBinEntryTx(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  actor: RecycleActor,
  id: string,
): RecycleBinEntryDto {
  requirePerm(permissions, 'recovery.restore');
  if (!isUlid(id)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid recycle bin entry id', 400, { field: 'id' });
  }
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const row = sql
    .exec<RecycleRow>('SELECT * FROM recycle_bin_entries WHERE id = ? LIMIT 1', id)
    .toArray()[0];
  if (!row) {
    throw new DomainError('NOT_FOUND', 'Recycle bin entry not found', 404);
  }
  if (row.state !== 'DELETED') {
    throw new DomainError('INVALID_STATE', `Recycle bin entry is already ${row.state}`, 409);
  }
  if (nowMs >= row.expires_epoch_ms) {
    throw new DomainError('RECOVERY_EXPIRED', '30-day recovery window has expired for this item', 409);
  }

  const snap = safeParseObject(row.snapshot_json) ?? {};

  switch (row.entity_kind) {
    case 'SALE_DRAFT': {
      requirePerm(permissions, 'sale.invoice.create');
      const exists = sql
        .exec<{ id: string }>('SELECT id FROM sale_drafts WHERE id = ? LIMIT 1', row.source_id)
        .toArray()[0];
      if (exists) {
        throw new DomainError('RESTORE_CONFLICT', 'Sale draft with this ID is already active', 409);
      }
      sql.exec(
        `INSERT INTO sale_drafts (
           id, label, customer_name, item_count, grand_total_minor, business_date,
           cart_json, version, created_by_id, saved_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.source_id,
        typeof snap.label === 'string' ? snap.label : row.label,
        typeof snap.customer_name === 'string' ? snap.customer_name : null,
        typeof snap.item_count === 'number' ? snap.item_count : 0,
        typeof snap.grand_total_minor === 'number' ? snap.grand_total_minor : 0,
        typeof snap.business_date === 'string' ? snap.business_date : nowIso.slice(0, 10),
        typeof snap.cart_json === 'string' ? snap.cart_json : '{}',
        (typeof snap.version === 'number' ? snap.version : 1) + 1,
        typeof snap.created_by_id === 'string' ? snap.created_by_id : actor.userId,
        typeof snap.saved_at === 'string' ? snap.saved_at : nowIso,
        nowIso,
      );
      break;
    }

    case 'PURCHASE_DRAFT': {
      requirePerm(permissions, 'purchase.bill.create');
      requirePerm(permissions, 'inventory.cost.view');
      const draft = sql
        .exec<{ id: string; deleted_at: string | null }>(
          'SELECT id, deleted_at FROM purchase_drafts WHERE id = ? LIMIT 1',
          row.source_id,
        )
        .toArray()[0];
      if (!draft) {
        throw new DomainError('SOURCE_MISSING', 'Underlying purchase draft was permanently removed', 409);
      }
      if (draft.deleted_at === null) {
        throw new DomainError('RESTORE_CONFLICT', 'Purchase draft is already active', 409);
      }
      const activeCount = sql
        .exec<{ c: number }>('SELECT COUNT(*) AS c FROM purchase_drafts WHERE deleted_at IS NULL')
        .one().c;
      if (activeCount >= MAX_ACTIVE_PURCHASE_DRAFTS) {
        throw new DomainError(
          'DRAFT_LIMIT_REACHED',
          `Maximum active purchase drafts (${MAX_ACTIVE_PURCHASE_DRAFTS}) reached; remove an active draft before restoring`,
          409,
        );
      }
      sql.exec(
        `UPDATE purchase_drafts
         SET deleted_at = NULL, recoverable_until_epoch_ms = NULL, version = version + 1, updated_at = ?
         WHERE id = ?`,
        nowIso,
        row.source_id,
      );
      break;
    }

    case 'QUOTATION': {
      requirePerm(permissions, 'sale.invoice.create');
      const quote = sql
        .exec<{ id: string; party_id: string | null; status: string; deleted_at: string | null }>(
          'SELECT id, party_id, status, deleted_at FROM quotations WHERE id = ? LIMIT 1',
          row.source_id,
        )
        .toArray()[0];
      if (!quote) {
        throw new DomainError('SOURCE_MISSING', 'Underlying quotation was permanently removed', 409);
      }
      if (quote.deleted_at === null) {
        throw new DomainError('RESTORE_CONFLICT', 'Quotation is already active', 409);
      }
      if (quote.status !== 'DRAFT') {
        throw new DomainError('INVALID_STATE', 'Only DRAFT quotations can be restored from Recycle Bin', 409);
      }
      if (quote.party_id) {
        const party = sql
          .exec<{ id: string; status: string }>(
            `SELECT p.id, p.status
             FROM parties p
             JOIN party_roles pr ON pr.party_id = p.id
             WHERE p.id = ? AND pr.role = 'CUSTOMER'
             LIMIT 1`,
            quote.party_id,
          )
          .toArray()[0];
        if (!party || party.status !== 'ACTIVE') {
          throw new DomainError('RESTORE_CONFLICT', 'The original customer is inactive or unavailable', 409);
        }
      }
      const missingProduct = sql
        .exec<{ product_id: string }>(
          `SELECT ql.product_id
           FROM quotation_lines ql
           LEFT JOIN products p ON p.id = ql.product_id
           WHERE ql.quotation_id = ? AND (p.id IS NULL OR p.deleted_at IS NOT NULL)
           LIMIT 1`,
          quote.id,
        )
        .toArray()[0];
      if (missingProduct) {
        throw new DomainError(
          'RESTORE_CONFLICT',
          'A source product on this quotation is unavailable; restore the product first',
          409,
        );
      }
      sql.exec(
        `UPDATE quotations
         SET deleted_at = NULL, recoverable_until_epoch_ms = NULL, version = version + 1, updated_at = ?
         WHERE id = ?`,
        nowIso,
        quote.id,
      );
      break;
    }

    case 'PRODUCT': {
      requirePerm(permissions, 'catalog.product.manage');
      const prod = sql
        .exec<{ id: string; sku: string | null; barcode: string | null }>(
          'SELECT id, sku, barcode FROM products WHERE id = ? LIMIT 1',
          row.source_id,
        )
        .toArray()[0];
      if (!prod) {
        throw new DomainError('SOURCE_MISSING', 'Underlying product record no longer exists', 409);
      }
      if (prod.sku) {
        const dup = sql
          .exec<{ id: string }>(
            `SELECT id FROM products WHERE LOWER(sku) = LOWER(?) AND id != ? AND deleted_at IS NULL LIMIT 1`,
            prod.sku,
            prod.id,
          )
          .toArray()[0];
        if (dup) {
          throw new DomainError('RESTORE_CONFLICT', `Another product already uses SKU "${prod.sku}"`, 409);
        }
      }
      if (prod.barcode) {
        const dupBc = sql
          .exec<{ id: string }>(
            `SELECT id FROM products WHERE LOWER(barcode) = LOWER(?) AND id != ? AND deleted_at IS NULL LIMIT 1`,
            prod.barcode,
            prod.id,
          )
          .toArray()[0];
        if (dupBc) {
          throw new DomainError('RESTORE_CONFLICT', `Another product already uses barcode "${prod.barcode}"`, 409);
        }
      }
      sql.exec(
        `UPDATE products SET status = 'ACTIVE', deleted_at = NULL, version = version + 1, updated_at = ? WHERE id = ?`,
        nowIso,
        prod.id,
      );
      break;
    }

    case 'PARTY': {
      const party = sql
        .exec<{ id: string }>('SELECT id FROM parties WHERE id = ? LIMIT 1', row.source_id)
        .toArray()[0];
      if (!party) {
        throw new DomainError('SOURCE_MISSING', 'Underlying party record no longer exists', 409);
      }
      assertPartyIdentityWideManage(sql, permissions, party.id);
      sql.exec(
        `UPDATE parties SET status = 'ACTIVE', version = version + 1, updated_at = ? WHERE id = ?`,
        nowIso,
        party.id,
      );
      break;
    }

    case 'EXPENSE_CATEGORY': {
      requirePerm(permissions, 'expense.record.create');
      const cat = sql
        .exec<{ id: string; name: string }>('SELECT id, name FROM expense_categories WHERE id = ? LIMIT 1', row.source_id)
        .toArray()[0];
      if (!cat) {
        throw new DomainError('SOURCE_MISSING', 'Underlying expense category no longer exists', 409);
      }
      const dupCat = sql
        .exec<{ id: string }>(
          `SELECT id FROM expense_categories WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND status = 'ACTIVE' AND id != ? LIMIT 1`,
          cat.name,
          cat.id,
        )
        .toArray()[0];
      if (dupCat) {
        throw new DomainError('RESTORE_CONFLICT', `An active expense category named "${cat.name}" already exists`, 409);
      }
      sql.exec(
        `UPDATE expense_categories SET status = 'ACTIVE', version = version + 1, updated_at = ? WHERE id = ?`,
        nowIso,
        cat.id,
      );
      break;
    }

    case 'CATEGORY':
    case 'BRAND':
    case 'UNIT': {
      const permMap: Record<'CATEGORY' | 'BRAND' | 'UNIT', PermissionCode> = {
        CATEGORY: 'catalog.category.manage',
        BRAND: 'catalog.brand.manage',
        UNIT: 'catalog.unit.manage',
      };
      requirePerm(permissions, permMap[row.entity_kind]);
      const tableMap: Record<'CATEGORY' | 'BRAND' | 'UNIT', string> = {
        CATEGORY: 'categories',
        BRAND: 'brands',
        UNIT: 'units',
      };
      const tbl = tableMap[row.entity_kind];
      const existing = sql
        .exec<{ id: string; name_norm: string; parent_id?: string | null }>(
          row.entity_kind === 'CATEGORY'
            ? `SELECT id, name_norm, parent_id FROM categories WHERE id = ? LIMIT 1`
            : `SELECT id, name_norm FROM ${tbl} WHERE id = ? LIMIT 1`,
          row.source_id,
        )
        .toArray()[0];
      if (!existing) {
        throw new DomainError('SOURCE_MISSING', `Underlying ${row.entity_kind} no longer exists`, 409);
      }
      const conflict =
        row.entity_kind === 'CATEGORY'
          ? sql
              .exec<{ id: string }>(
                `SELECT id FROM categories WHERE name_norm = ? AND COALESCE(parent_id, '') = ? AND state != 'ARCHIVED' AND id != ? LIMIT 1`,
                existing.name_norm,
                existing.parent_id ?? '',
                existing.id,
              )
              .toArray()[0]
          : sql
              .exec<{ id: string }>(
                `SELECT id FROM ${tbl} WHERE name_norm = ? AND state != 'ARCHIVED' AND id != ? LIMIT 1`,
                existing.name_norm,
                existing.id,
              )
              .toArray()[0];
      if (conflict) {
        throw new DomainError('RESTORE_CONFLICT', `An active ${row.entity_kind.toLowerCase()} with the same name already exists`, 409);
      }
      sql.exec(
        `UPDATE ${tbl} SET state = 'ACTIVE', archived_at = NULL, version = version + 1, updated_at = ? WHERE id = ?`,
        nowIso,
        existing.id,
      );
      break;
    }
  }

  sql.exec(
    `UPDATE recycle_bin_entries
     SET state = 'RESTORED',
         restored_by_id = ?,
         restored_by_name = ?,
         restored_at = ?,
         version = version + 1
     WHERE id = ?`,
    actor.userId,
    actor.displayName,
    nowIso,
    id,
  );

  writeRecycleAudit(
    sql,
    'recycle_bin.restored',
    id,
    actor.userId,
    { entityKind: row.entity_kind, sourceId: row.source_id, label: row.label },
    nowIso,
  );

  const updated = sql.exec<RecycleRow>('SELECT * FROM recycle_bin_entries WHERE id = ? LIMIT 1', id).one();
  return mapRecycleRow(updated, nowMs);
}

/**
 * Owner-only permanent purge (`recovery.purge`).
 * Hard-deletes unreferenced drafts/master records where FK-safe; preserves FK integrity for referenced master rows
 * while permanently marking the Recycle Bin item PURGED and scrubbing its snapshot payload.
 */
export function purgeRecycleBinEntryTx(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  actor: RecycleActor,
  id: string,
): { entry: RecycleBinEntryDto; hardDeletedSource: boolean; orphanedR2Key: string | null } {
  requirePerm(permissions, 'recovery.purge');
  if (!isUlid(id)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid recycle bin entry id', 400, { field: 'id' });
  }
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const row = sql
    .exec<RecycleRow>('SELECT * FROM recycle_bin_entries WHERE id = ? LIMIT 1', id)
    .toArray()[0];
  if (!row) {
    throw new DomainError('NOT_FOUND', 'Recycle bin entry not found', 404);
  }
  if (row.state === 'PURGED') {
    throw new DomainError('ALREADY_PURGED', 'Recycle bin entry is already permanently purged', 409);
  }
  if (row.state === 'RESTORED') {
    throw new DomainError('INVALID_STATE', 'Cannot purge an entry that has already been restored', 409);
  }

  let hardDeletedSource = false;
  let orphanedR2Key: string | null = null;
  if (row.entity_kind === 'PURCHASE_DRAFT') {
    const existing = sql
      .exec<{ id: string }>('SELECT id FROM purchase_drafts WHERE id = ? AND deleted_at IS NOT NULL LIMIT 1', row.source_id)
      .toArray()[0];
    if (existing) {
      sql.exec('DELETE FROM purchase_drafts WHERE id = ? AND deleted_at IS NOT NULL', row.source_id);
      hardDeletedSource = true;
    }
  } else if (row.entity_kind === 'SALE_DRAFT') {
    hardDeletedSource = true; // already deleted from sale_drafts when moved to recycle bin
  } else if (row.entity_kind === 'QUOTATION') {
    const existing = sql
      .exec<{ id: string }>('SELECT id FROM quotations WHERE id = ? AND deleted_at IS NOT NULL LIMIT 1', row.source_id)
      .toArray()[0];
    if (existing) {
      sql.exec('DELETE FROM quotation_lines WHERE quotation_id = ?', row.source_id);
      sql.exec('DELETE FROM quotations WHERE id = ? AND deleted_at IS NOT NULL', row.source_id);
      hardDeletedSource = true;
    }
  } else if (row.entity_kind === 'EXPENSE_CATEGORY') {
    const refs = sql
      .exec<{ c: number }>('SELECT COUNT(*) AS c FROM expenses WHERE category_id = ?', row.source_id)
      .one().c;
    if (refs === 0) {
      sql.exec(`DELETE FROM expense_categories WHERE id = ? AND status = 'ARCHIVED'`, row.source_id);
      hardDeletedSource = true;
    }
  } else if (row.entity_kind === 'PRODUCT') {
    const refCount =
      sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM sale_lines WHERE product_id = ?', row.source_id).one().c +
      sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM quotation_lines WHERE product_id = ?', row.source_id).one().c +
      sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM purchase_lines WHERE product_id = ?', row.source_id).one().c +
      sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM stock_movements WHERE product_id = ?', row.source_id).one().c +
      sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM stock_lots WHERE product_id = ?', row.source_id).one().c +
      sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM product_serials WHERE product_id = ?', row.source_id).one().c +
      sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM inventory_units WHERE product_id = ?', row.source_id).one().c +
      sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM warranty_claims WHERE product_id = ?', row.source_id).one().c +
      sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM inventory_adjustments WHERE product_id = ?', row.source_id).one().c +
      sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM sales_return_lines WHERE product_id = ?', row.source_id).one().c +
      sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM purchase_return_lines WHERE product_id = ?', row.source_id).one().c;
    if (refCount === 0) {
      const prodRow = sql
        .exec<{ image_r2_key: string | null }>(
          'SELECT image_r2_key FROM products WHERE id = ? AND deleted_at IS NOT NULL LIMIT 1',
          row.source_id,
        )
        .toArray()[0];
      if (prodRow) {
        orphanedR2Key = prodRow.image_r2_key ?? null;
        sql.exec('DELETE FROM product_unit_profiles WHERE product_id = ?', row.source_id);
        sql.exec('DELETE FROM products WHERE id = ? AND deleted_at IS NOT NULL', row.source_id);
        hardDeletedSource = true;
      }
    }
  }

  sql.exec(
    `UPDATE recycle_bin_entries
     SET state = 'PURGED',
         snapshot_json = '{}',
         purged_by_id = ?,
         purged_by_name = ?,
         purged_at = ?,
         version = version + 1
     WHERE id = ?`,
    actor.userId,
    actor.displayName,
    nowIso,
    id,
  );

  writeRecycleAudit(
    sql,
    'recycle_bin.purged',
    id,
    actor.userId,
    { entityKind: row.entity_kind, sourceId: row.source_id, label: row.label, hardDeletedSource },
    nowIso,
  );

  const updated = sql.exec<RecycleRow>('SELECT * FROM recycle_bin_entries WHERE id = ? LIMIT 1', id).one();
  return { entry: mapRecycleRow(updated, nowMs), hardDeletedSource, orphanedR2Key };
}
