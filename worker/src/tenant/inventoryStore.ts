import { DomainError } from '../http/envelope.ts';
import { assertPeriodOpenTx, touchTenantWriteTx } from './backupPeriodStore.ts';
import { generateUlid, isUlid } from '../domain/ulid.ts';
import {
  computeStockStatus,
  computeStockValueMinor,
  isValidCalendarDate,
  roundHalfUpDiv,
  todayInTimezone,
  validateAdjustmentCommand,
  type AdjustmentReason,
  type StockStatus,
} from '../domain/catalogValidation.ts';
import { ensureDefaultLocation, seedDefaultUnitsOnce } from './catalogStore.ts';

export interface InventoryStoreContext {
  sql: SqlStorage;
  transactionSync: <T>(fn: () => T) => T;
  writeAudit: (eventType: string, sourceId: string, actorId: string, payload: unknown, nowIso: string) => void;
  getTimezone: () => string;
  getSettingValue: (key: string, defaultVal: string) => string;
}

export interface InventoryStockRowDto {
  productId: string;
  productName: string;
  productStatus: 'ACTIVE' | 'INACTIVE';
  baseUnitName: string;
  tracksExpiry: boolean;
  locationId: string | null;
  locationName: string | null;
  qtyOnHand: number;
  minStockQty: number;
  stockStatus: StockStatus;
  valueMinor?: number;
}

export interface InventoryMovementDto {
  id: string;
  productId: string;
  productName: string;
  locationName: string;
  lotId: string | null;
  qty: number;
  direction: 'IN' | 'OUT';
  sourceType: string;
  sourceId: string;
  sourceNumber: string;
  businessDate: string;
  createdAt: string;
  unitCost?: number;
}

export interface InventoryLotDto {
  id: string;
  productId: string;
  productName: string;
  locationId: string;
  locationName: string;
  ownerType: 'OWNED' | 'VENDOR';
  sourceType: string;
  sourceId: string;
  sourceNumber: string;
  qtyReceived: number;
  qtyRemaining: number;
  expiryDate: string | null;
  status: 'OPEN' | 'CLOSED';
  businessDate: string;
  purchaseUnitCost?: number;
  actualUnitCost?: number;
  landedCostTotal?: number;
  valueMinor?: number;
}

export interface InventoryExpirySummaryDto {
  expiredCount: number;
  expiredValueMinor?: number;
  soonCount: number;
  missingCount: number;
  warnDays: number;
}

export interface InventoryLotPageDto {
  data: InventoryLotDto[];
  page: { nextCursor: string | null; hasMore: boolean };
  valuationMethod: 'FIFO' | 'AVERAGE';
  expiry: InventoryExpirySummaryDto;
}

export interface InventoryAdjustmentRowDto {
  id: string;
  number: string;
  productId: string;
  productName: string;
  locationName: string;
  qtyDelta: number;
  direction: 'IN' | 'OUT';
  qty: number;
  reason: AdjustmentReason;
  note: string | null;
  businessDate: string;
  createdAt: string;
  createdByName: string;
  valueMinor?: number;
}

export interface InventoryAdjustmentRecordDto {
  id: string;
  number: string;
  productId: string;
  productName: string;
  locationId: string;
  locationName: string;
  qtyDelta: number;
  direction: 'IN' | 'OUT';
  qty: number;
  reason: AdjustmentReason;
  note: string | null;
  businessDate: string;
  qtyOnHandAfter: number;
  valueMinor?: number;
}

export interface InventoryReportQuery {
  fromDate?: string;
  toDate?: string;
  productId?: string;
  limit?: number;
}

export interface InventoryLotsQuery {
  productId?: string;
  expiringOnly?: boolean;
  expiry?: 'EXPIRED' | 'SOON' | 'MISSING';
  status?: 'OPEN' | 'CLOSED';
  cursor?: string;
  limit?: number;
  sort?: 'businessDate' | 'expiryDate' | 'qtyReceived' | 'qtyRemaining' | 'status';
  direction?: 'ASC' | 'DESC';
}

const encoder = new TextEncoder();
async function sha256Hex(payload: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(payload));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function addDaysUtc(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Computes owned inventory value per product in TypeScript BigInt (zero SQLite 64-bit float promotion).
 * Handles pre-v4 unlotted stock remainder cleanly and returns 0 when qtyOnHand <= 0.
 */
export function computeOwnedStockValuesByProduct(
  sql: SqlStorage,
  productIds?: readonly string[],
): Map<string, { lotQtyMilli: number; lotValueMinor: number }> {
  const map = new Map<string, { qtyMilli: bigint; weightedSubminor: bigint }>();
  const rows =
    productIds && productIds.length === 1
      ? sql
          .exec<{ product_id: string; qty_remaining_milli: number; actual_unit_cost_subminor: number }>(
            `SELECT product_id, qty_remaining_milli, actual_unit_cost_subminor
             FROM stock_lots
             WHERE status = 'OPEN' AND owner_type = 'OWNED' AND qty_remaining_milli > 0 AND product_id = ?`,
            productIds[0],
          )
          .toArray()
      : sql
          .exec<{ product_id: string; qty_remaining_milli: number; actual_unit_cost_subminor: number }>(
            `SELECT product_id, qty_remaining_milli, actual_unit_cost_subminor
             FROM stock_lots
             WHERE status = 'OPEN' AND owner_type = 'OWNED' AND qty_remaining_milli > 0`,
          )
          .toArray();

  for (const r of rows) {
    const entry = map.get(r.product_id) ?? { qtyMilli: 0n, weightedSubminor: 0n };
    entry.qtyMilli += BigInt(r.qty_remaining_milli);
    entry.weightedSubminor += BigInt(r.qty_remaining_milli) * BigInt(r.actual_unit_cost_subminor);
    map.set(r.product_id, entry);
  }

  const out = new Map<string, { lotQtyMilli: number; lotValueMinor: number }>();
  for (const [pid, acc] of map.entries()) {
    out.set(pid, {
      lotQtyMilli: Number(acc.qtyMilli),
      lotValueMinor: roundHalfUpDiv(acc.weightedSubminor, 100_000n),
    });
  }
  return out;
}

export function resolveOwnedStockValueMinor(
  stockQtyMilli: number,
  unitCostSubminor: number,
  lotSummary?: { lotQtyMilli: number; lotValueMinor: number },
): number {
  if (stockQtyMilli <= 0) return 0;
  if (!lotSummary || lotSummary.lotQtyMilli <= 0) {
    return computeStockValueMinor(stockQtyMilli, unitCostSubminor);
  }
  if (stockQtyMilli > lotSummary.lotQtyMilli) {
    // Pre-v4 migrated unlotted stock remainder valued at unit_cost_subminor
    const unlotted = stockQtyMilli - lotSummary.lotQtyMilli;
    const combined = BigInt(lotSummary.lotValueMinor) + BigInt(computeStockValueMinor(unlotted, unitCostSubminor));
    if (combined > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new DomainError('VALIDATION_ERROR', 'Stock value exceeds safe integer range', 400);
    }
    return Number(combined);
  }
  return lotSummary.lotValueMinor;
}

function validateReportQuery(query: InventoryReportQuery): {
  fromDate?: string;
  toDate?: string;
  productId?: string;
  limit: number;
} {
  if (query.fromDate !== undefined && !isValidCalendarDate(query.fromDate)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid fromDate', 400);
  }
  if (query.toDate !== undefined && !isValidCalendarDate(query.toDate)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid toDate', 400);
  }
  if (query.fromDate && query.toDate && query.fromDate > query.toDate) {
    throw new DomainError('VALIDATION_ERROR', 'fromDate cannot be after toDate', 400);
  }
  if (query.productId !== undefined && !isUlid(query.productId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid productId', 400);
  }
  const limit = query.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    throw new DomainError('VALIDATION_ERROR', 'limit must be 1..500', 400);
  }
  return { fromDate: query.fromDate, toDate: query.toDate, productId: query.productId, limit };
}

export function readInventoryOverview(
  ctx: InventoryStoreContext,
  queryRaw: InventoryReportQuery,
  canViewCost: boolean,
): { stock: InventoryStockRowDto[]; movements: InventoryMovementDto[] } {
  const query = validateReportQuery(queryRaw);
  const nowIso = new Date().toISOString();
  const defaultLoc = ensureDefaultLocation(ctx.sql, nowIso);
  seedDefaultUnitsOnce(ctx.sql, nowIso);

  const stockWhere: string[] = ['p.deleted_at IS NULL'];
  const stockBinds: SqlStorageValue[] = [];
  if (query.productId) {
    stockWhere.push('p.id = ?');
    stockBinds.push(query.productId);
  }

  const stockRows = ctx.sql
    .exec<{
      product_id: string;
      product_name: string;
      product_status: 'ACTIVE' | 'INACTIVE';
      base_unit_name: string | null;
      tracks_expiry: number;
      stock_qty_milli: number;
      min_stock_milli: number;
      unit_cost_subminor: number;
    }>(
      `SELECT
         p.id AS product_id,
         p.name AS product_name,
         p.status AS product_status,
         u.name AS base_unit_name,
         p.tracks_expiry,
         p.stock_qty_milli,
         p.min_stock_milli,
         p.unit_cost_subminor
       FROM products p
       LEFT JOIN units u ON u.id = p.base_unit_id
       WHERE ${stockWhere.join(' AND ')}
       ORDER BY p.name COLLATE NOCASE ASC, p.id ASC`,
      ...stockBinds,
    )
    .toArray();

  const lotValueMap = canViewCost
    ? computeOwnedStockValuesByProduct(ctx.sql, query.productId ? [query.productId] : undefined)
    : null;

  const stock: InventoryStockRowDto[] = stockRows.map((r) => {
    const out: InventoryStockRowDto = {
      productId: r.product_id,
      productName: r.product_name,
      productStatus: r.product_status,
      baseUnitName: r.base_unit_name ?? 'Piece',
      tracksExpiry: r.tracks_expiry === 1,
      locationId: defaultLoc.id,
      locationName: defaultLoc.name,
      qtyOnHand: r.stock_qty_milli,
      minStockQty: r.min_stock_milli,
      stockStatus: computeStockStatus(r.stock_qty_milli, r.min_stock_milli),
    };
    if (canViewCost && lotValueMap) {
      out.valueMinor = resolveOwnedStockValueMinor(
        r.stock_qty_milli,
        r.unit_cost_subminor,
        lotValueMap.get(r.product_id),
      );
    }
    return out;
  });

  const movWhere: string[] = ['1 = 1'];
  const movBinds: SqlStorageValue[] = [];
  if (query.productId) {
    movWhere.push('sm.product_id = ?');
    movBinds.push(query.productId);
  }
  if (query.fromDate) {
    movWhere.push('COALESCE(sm.business_date, substr(sm.created_at, 1, 10)) >= ?');
    movBinds.push(query.fromDate);
  }
  if (query.toDate) {
    movWhere.push('COALESCE(sm.business_date, substr(sm.created_at, 1, 10)) <= ?');
    movBinds.push(query.toDate);
  }
  movBinds.push(query.limit);

  const movRows = ctx.sql
    .exec<{
      id: string;
      product_id: string;
      product_name: string;
      location_name: string | null;
      lot_id: string | null;
      qty_delta_milli: number;
      direction: 'IN' | 'OUT' | null;
      source_type: string;
      source_id: string;
      source_number: string | null;
      business_date: string | null;
      created_at: string;
      unit_cost_subminor: number;
    }>(
      `SELECT
         sm.id,
         sm.product_id,
         p.name AS product_name,
         l.name AS location_name,
         sm.lot_id,
         sm.qty_delta_milli,
         sm.direction,
         sm.source_type,
         sm.source_id,
         sm.source_number,
         sm.business_date,
         sm.created_at,
         sm.unit_cost_subminor
       FROM stock_movements sm
       JOIN products p ON p.id = sm.product_id
       LEFT JOIN locations l ON l.id = sm.location_id
       WHERE ${movWhere.join(' AND ')}
       ORDER BY sm.created_at DESC, sm.id DESC
       LIMIT ?`,
      ...movBinds,
    )
    .toArray();

  const movements: InventoryMovementDto[] = movRows.map((m) => {
    const direction: 'IN' | 'OUT' = m.direction ?? (m.qty_delta_milli >= 0 ? 'IN' : 'OUT');
    const qty = Math.abs(m.qty_delta_milli);
    const bDate =
      m.business_date && isValidCalendarDate(m.business_date)
        ? m.business_date
        : m.created_at.slice(0, 10);
    const out: InventoryMovementDto = {
      id: m.id,
      productId: m.product_id,
      productName: m.product_name,
      locationName: m.location_name ?? defaultLoc.name,
      lotId: m.lot_id,
      qty,
      direction,
      sourceType: m.source_type,
      sourceId: m.source_id,
      sourceNumber: m.source_number ?? `${m.source_type}-${m.source_id.slice(-6)}`,
      businessDate: bDate,
      createdAt: m.created_at,
    };
    if (canViewCost) {
      out.unitCost = m.unit_cost_subminor;
    }
    return out;
  });

  return { stock, movements };
}

export function readInventoryLots(
  ctx: InventoryStoreContext,
  query: InventoryLotsQuery,
  canViewCost: boolean,
): InventoryLotPageDto {
  const limit = query.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new DomainError('VALIDATION_ERROR', 'limit must be 1..100', 400);
  }
  const todayDate = todayInTimezone(ctx.getTimezone());
  const warnDays = 30;
  const soonThreshold = addDaysUtc(todayDate, warnDays);

  const where: string[] = ['1 = 1'];
  const binds: SqlStorageValue[] = [];
  if (query.productId !== undefined) {
    if (!isUlid(query.productId)) throw new DomainError('VALIDATION_ERROR', 'Invalid productId', 400);
    where.push('sl.product_id = ?');
    binds.push(query.productId);
  }
  if (query.status !== undefined) {
    if (query.status !== 'OPEN' && query.status !== 'CLOSED') {
      throw new DomainError('VALIDATION_ERROR', 'status must be OPEN or CLOSED', 400);
    }
    where.push('sl.status = ?');
    binds.push(query.status);
  }
  if (query.expiringOnly) {
    where.push("sl.status = 'OPEN' AND sl.expiry_date IS NOT NULL AND sl.expiry_date <= ?");
    binds.push(soonThreshold);
  }
  if (query.expiry === 'EXPIRED') {
    where.push("sl.status = 'OPEN' AND sl.expiry_date IS NOT NULL AND sl.expiry_date < ?");
    binds.push(todayDate);
  } else if (query.expiry === 'SOON') {
    where.push("sl.status = 'OPEN' AND sl.expiry_date IS NOT NULL AND sl.expiry_date >= ? AND sl.expiry_date <= ?");
    binds.push(todayDate, soonThreshold);
  } else if (query.expiry === 'MISSING') {
    where.push("sl.status = 'OPEN' AND p.tracks_expiry = 1 AND sl.expiry_date IS NULL");
  }

  const dir = query.direction === 'DESC' ? 'DESC' : 'ASC';
  const sortCols = new Map<string, string>([
    ['businessDate', `sl.business_date ${dir}, sl.id ${dir}`],
    ['expiryDate', `CASE WHEN sl.expiry_date IS NULL THEN 1 ELSE 0 END ASC, sl.expiry_date ${dir}, sl.id ${dir}`],
    ['qtyReceived', `sl.qty_received_milli ${dir}, sl.id ${dir}`],
    ['qtyRemaining', `sl.qty_remaining_milli ${dir}, sl.id ${dir}`],
    ['status', `sl.status ${dir}, sl.id ${dir}`],
  ]);
  if (query.sort !== undefined && !sortCols.has(query.sort)) {
    throw new DomainError('VALIDATION_ERROR', `Unsupported lot sort: ${String(query.sort)}`, 400);
  }
  const orderBy = query.sort ? sortCols.get(query.sort)! : `sl.business_date ${dir}, sl.id ${dir}`;

  const allRows = ctx.sql
    .exec<{
      id: string;
      product_id: string;
      product_name: string;
      location_id: string;
      location_name: string;
      owner_type: 'OWNED' | 'VENDOR';
      source_type: string;
      source_id: string;
      source_number: string;
      qty_received_milli: number;
      qty_remaining_milli: number;
      expiry_date: string | null;
      status: 'OPEN' | 'CLOSED';
      business_date: string;
      purchase_unit_cost_subminor: number;
      actual_unit_cost_subminor: number;
      landed_cost_total_minor: number;
    }>(
      `SELECT
         sl.id, sl.product_id, p.name AS product_name,
         sl.location_id, l.name AS location_name,
         sl.owner_type, sl.source_type, sl.source_id, sl.source_number,
         sl.qty_received_milli, sl.qty_remaining_milli,
         sl.expiry_date, sl.status, sl.business_date,
         sl.purchase_unit_cost_subminor, sl.actual_unit_cost_subminor, sl.landed_cost_total_minor
       FROM stock_lots sl
       JOIN products p ON p.id = sl.product_id
       JOIN locations l ON l.id = sl.location_id
       WHERE ${where.join(' AND ')}
       ORDER BY ${orderBy}`,
      ...binds,
    )
    .toArray();

  let startIdx = 0;
  if (query.cursor !== undefined) {
    if (!isUlid(query.cursor)) throw new DomainError('VALIDATION_ERROR', 'Invalid cursor ULID', 400);
    const idx = allRows.findIndex((r) => r.id === query.cursor);
    startIdx = idx >= 0 ? idx + 1 : allRows.length;
  }
  const slice = allRows.slice(startIdx, startIdx + limit + 1);
  const hasMore = slice.length > limit;
  const pageRows = hasMore ? slice.slice(0, limit) : slice;
  const nextCursor = hasMore && pageRows.length > 0 ? pageRows[pageRows.length - 1].id : null;

  const data: InventoryLotDto[] = pageRows.map((r) => {
    const out: InventoryLotDto = {
      id: r.id,
      productId: r.product_id,
      productName: r.product_name,
      locationId: r.location_id,
      locationName: r.location_name,
      ownerType: r.owner_type,
      sourceType: r.source_type,
      sourceId: r.source_id,
      sourceNumber: r.source_number,
      qtyReceived: r.qty_received_milli,
      qtyRemaining: r.qty_remaining_milli,
      expiryDate: r.expiry_date,
      status: r.status,
      businessDate: r.business_date,
    };
    if (canViewCost) {
      out.purchaseUnitCost = r.purchase_unit_cost_subminor;
      out.actualUnitCost = r.actual_unit_cost_subminor;
      out.landedCostTotal = r.landed_cost_total_minor;
      out.valueMinor = computeStockValueMinor(r.qty_remaining_milli, r.actual_unit_cost_subminor);
    }
    return out;
  });

  // Compute expiry summary in TypeScript BigInt (zero SQLite 64-bit overflow)
  const expBinds: SqlStorageValue[] = [];
  let prodFilter = '';
  if (query.productId) {
    prodFilter = ' AND sl.product_id = ?';
    expBinds.push(query.productId);
  }
  const openLotRows = ctx.sql
    .exec<{
      expiry_date: string | null;
      tracks_expiry: number;
      qty_remaining_milli: number;
      actual_unit_cost_subminor: number;
    }>(
      `SELECT sl.expiry_date, p.tracks_expiry, sl.qty_remaining_milli, sl.actual_unit_cost_subminor
       FROM stock_lots sl
       JOIN products p ON p.id = sl.product_id
       WHERE sl.status = 'OPEN'${prodFilter}`,
      ...expBinds,
    )
    .toArray();

  let expiredCount = 0;
  let soonCount = 0;
  let missingCount = 0;
  let expiredWeighted = 0n;

  for (const row of openLotRows) {
    if (row.expiry_date !== null) {
      if (row.expiry_date < todayDate) {
        expiredCount += 1;
        expiredWeighted += BigInt(row.qty_remaining_milli) * BigInt(row.actual_unit_cost_subminor);
      } else if (row.expiry_date <= soonThreshold) {
        soonCount += 1;
      }
    } else if (row.tracks_expiry === 1) {
      missingCount += 1;
    }
  }

  const expiry: InventoryExpirySummaryDto = {
    expiredCount,
    soonCount,
    missingCount,
    warnDays,
  };
  if (canViewCost) {
    expiry.expiredValueMinor = roundHalfUpDiv(expiredWeighted, 100_000n);
  }

  return {
    data,
    page: { nextCursor, hasMore },
    valuationMethod: 'FIFO',
    expiry,
  };
}

export function readInventoryAdjustments(
  ctx: InventoryStoreContext,
  queryRaw: InventoryReportQuery,
  canViewCost: boolean,
): InventoryAdjustmentRowDto[] {
  const query = validateReportQuery(queryRaw);
  const where: string[] = ['1 = 1'];
  const binds: SqlStorageValue[] = [];
  if (query.productId) {
    where.push('ia.product_id = ?');
    binds.push(query.productId);
  }
  if (query.fromDate) {
    where.push('ia.business_date >= ?');
    binds.push(query.fromDate);
  }
  if (query.toDate) {
    where.push('ia.business_date <= ?');
    binds.push(query.toDate);
  }
  binds.push(query.limit);

  const rows = ctx.sql
    .exec<{
      id: string;
      number: string;
      product_id: string;
      product_name: string;
      location_name: string;
      qty_delta_milli: number;
      direction: 'IN' | 'OUT';
      qty_milli: number;
      reason: AdjustmentReason;
      note: string | null;
      value_minor: number;
      business_date: string;
      created_at: string;
      created_by_name: string;
    }>(
      `SELECT
         ia.id, ia.number, ia.product_id, p.name AS product_name,
         l.name AS location_name, ia.qty_delta_milli, ia.direction, ia.qty_milli,
         ia.reason, ia.note, ia.value_minor, ia.business_date, ia.created_at, ia.created_by_name
       FROM inventory_adjustments ia
       JOIN products p ON p.id = ia.product_id
       JOIN locations l ON l.id = ia.location_id
       WHERE ${where.join(' AND ')}
       ORDER BY ia.created_at DESC, ia.id DESC
       LIMIT ?`,
      ...binds,
    )
    .toArray();

  return rows.map((r) => {
    const out: InventoryAdjustmentRowDto = {
      id: r.id,
      number: r.number,
      productId: r.product_id,
      productName: r.product_name,
      locationName: r.location_name,
      qtyDelta: r.qty_delta_milli,
      direction: r.direction,
      qty: r.qty_milli,
      reason: r.reason,
      note: r.note,
      businessDate: r.business_date,
      createdAt: r.created_at,
      createdByName: r.created_by_name,
    };
    if (canViewCost) {
      out.valueMinor = r.value_minor;
    }
    return out;
  });
}

function stripAdjustmentCost(
  record: InventoryAdjustmentRecordDto,
  canViewCost: boolean,
): InventoryAdjustmentRecordDto {
  if (canViewCost) return record;
  const copy = { ...record };
  delete copy.valueMinor;
  return copy;
}

export async function createInventoryAdjustmentTx(
  ctx: InventoryStoreContext,
  actorId: string,
  actorName: string,
  canViewCost: boolean,
  operationId: string,
  rawBody: Record<string, unknown>,
): Promise<InventoryAdjustmentRecordDto> {
  if (!isUlid(operationId)) {
    throw new DomainError('INVALID_OPERATION_ID', 'Idempotency-Key header (ULID) is required', 400);
  }
  const cmd = validateAdjustmentCommand(rawBody);
  const requestHash = await sha256Hex(JSON.stringify({ kind: 'inventory.adjustment', cmd }));
  const nowIso = new Date().toISOString();
  const businessDate = cmd.businessDate ?? todayInTimezone(ctx.getTimezone());

  return ctx.transactionSync(() => {
    // 1. Idempotency check
    const existingIdem = ctx.sql
      .exec<{ request_hash: string; response_json: string }>(
        'SELECT request_hash, response_json FROM idempotency_keys WHERE operation_id = ?',
        operationId,
      )
      .toArray();
    if (existingIdem.length > 0) {
      if (existingIdem[0].request_hash !== requestHash) {
        throw new DomainError(
          'IDEMPOTENCY_KEY_REUSED',
          'Idempotency key was already used with a different adjustment payload',
          409,
        );
      }
      const stored = JSON.parse(existingIdem[0].response_json) as InventoryAdjustmentRecordDto;
      return stripAdjustmentCost(stored, canViewCost);
    }

    const defaultLoc = ensureDefaultLocation(ctx.sql, nowIso);

    // 2. Load product & check serial-tracking + negative-stock policy + safe integer bounds
    const prodRows = ctx.sql
      .exec<{
        id: string;
        name: string;
        tracks_serial: number;
        stock_qty_milli: number;
        unit_cost_subminor: number;
      }>(
        'SELECT id, name, tracks_serial, stock_qty_milli, unit_cost_subminor FROM products WHERE id = ? AND deleted_at IS NULL',
        cmd.productId,
      )
      .toArray();
    if (prodRows.length === 0) {
      throw new DomainError('NOT_FOUND', 'Product not found', 404);
    }
    const product = prodRows[0];
    if (product.tracks_serial === 1) {
      throw new DomainError(
        'SERIALIZED_ADJUSTMENT_UNSUPPORTED',
        `Manual stock adjustments are not supported for serial-tracked product "${product.name}"`,
        409,
        { field: 'productId' },
      );
    }
    const priorStock = product.stock_qty_milli;
    const nextBig = BigInt(priorStock) + BigInt(cmd.qtyDelta);
    if (nextBig > BigInt(Number.MAX_SAFE_INTEGER) || nextBig < BigInt(Number.MIN_SAFE_INTEGER)) {
      throw new DomainError('VALIDATION_ERROR', 'Resulting stock quantity exceeds safe integer bounds', 400);
    }
    const qtyOnHandAfter = Number(nextBig);
    const allowNegative = ctx.getSettingValue('allow_negative_stock', 'off') === 'on';
    if (qtyOnHandAfter < 0 && !allowNegative) {
      throw new DomainError(
        'INSUFFICIENT_STOCK',
        `Cannot reduce stock below zero for ${product.name}`,
        409,
      );
    }

    // 3. Allocate sequential adjustment number
    const seqRow = ctx.sql
      .exec<{ value: string }>("SELECT value FROM tenant_meta WHERE key = 'adj_seq'")
      .toArray();
    const nextSeq = (seqRow.length > 0 ? Number(seqRow[0].value) : 0) + 1;
    ctx.sql.exec(
      `INSERT INTO tenant_meta (key, value) VALUES ('adj_seq', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      String(nextSeq),
    );
    const adjNumber = `ADJ-${String(nextSeq).padStart(6, '0')}`;
    const adjId = generateUlid();
    assertPeriodOpenTx(ctx.sql, businessDate, 'post inventory adjustment');
    touchTenantWriteTx(ctx.sql, nowIso);
    const direction: 'IN' | 'OUT' = cmd.qtyDelta > 0 ? 'IN' : 'OUT';
    const qtyAbs = Math.abs(cmd.qtyDelta);

    // 4. Update product stock balance
    ctx.sql.exec(
      'UPDATE products SET stock_qty_milli = ?, updated_at = ? WHERE id = ?',
      qtyOnHandAfter,
      nowIso,
      product.id,
    );

    let valueMinor = 0;

    if (direction === 'IN') {
      const lotId = generateUlid();
      valueMinor = computeStockValueMinor(qtyAbs, product.unit_cost_subminor);

      // P0-1 fix: net any prior negative-stock deficit so open lot qty_remaining always reconciles with stock_qty_milli & GL INVENTORY
      const deficitSettled = priorStock < 0 ? Math.min(qtyAbs, -priorStock) : 0;
      const lotRemaining = qtyAbs - deficitSettled;
      const lotStatus: 'OPEN' | 'CLOSED' = lotRemaining > 0 ? 'OPEN' : 'CLOSED';

      ctx.sql.exec(
        `INSERT INTO stock_lots (
           id, product_id, location_id, owner_type, source_type, source_id, source_number,
           qty_received_milli, qty_remaining_milli, purchase_unit_cost_subminor, actual_unit_cost_subminor,
           landed_cost_total_minor, expiry_date, status, business_date, created_at, updated_at
         ) VALUES (?, ?, ?, 'OWNED', 'ADJUSTMENT', ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?)`,
        lotId,
        product.id,
        defaultLoc.id,
        adjId,
        adjNumber,
        qtyAbs,
        lotRemaining,
        product.unit_cost_subminor,
        product.unit_cost_subminor,
        lotStatus,
        businessDate,
        nowIso,
        nowIso,
      );

      ctx.sql.exec(
        `INSERT INTO stock_movements (
           id, product_id, source_type, source_id, qty_delta_milli, unit_cost_subminor,
           created_at, location_id, lot_id, direction, source_number, business_date
         ) VALUES (?, ?, 'ADJUSTMENT', ?, ?, ?, ?, ?, ?, 'IN', ?, ?)`,
        generateUlid(),
        product.id,
        adjId,
        cmd.qtyDelta,
        product.unit_cost_subminor,
        nowIso,
        defaultLoc.id,
        lotId,
        adjNumber,
        businessDate,
      );
    } else {
      // FIFO consumption of OWNED open lots (oldest business_date, id first) with per-lot movement traceability
      const openLots = ctx.sql
        .exec<{
          id: string;
          qty_remaining_milli: number;
          actual_unit_cost_subminor: number;
        }>(
          `SELECT id, qty_remaining_milli, actual_unit_cost_subminor
           FROM stock_lots
           WHERE product_id = ? AND owner_type = 'OWNED' AND status = 'OPEN' AND qty_remaining_milli > 0
           ORDER BY business_date ASC, id ASC`,
          product.id,
        )
        .toArray();

      let remainingToConsume = qtyAbs;
      let totalCostWeighted = 0n;

      for (const lot of openLots) {
        if (remainingToConsume <= 0) break;
        const take = Math.min(remainingToConsume, lot.qty_remaining_milli);
        const nextLotRem = lot.qty_remaining_milli - take;
        const nextStatus = nextLotRem === 0 ? 'CLOSED' : 'OPEN';
        ctx.sql.exec(
          'UPDATE stock_lots SET qty_remaining_milli = ?, status = ?, updated_at = ? WHERE id = ?',
          nextLotRem,
          nextStatus,
          nowIso,
          lot.id,
        );
        ctx.sql.exec(
          `INSERT INTO stock_movements (
             id, product_id, source_type, source_id, qty_delta_milli, unit_cost_subminor,
             created_at, location_id, lot_id, direction, source_number, business_date
           ) VALUES (?, ?, 'ADJUSTMENT', ?, ?, ?, ?, ?, ?, 'OUT', ?, ?)`,
          generateUlid(),
          product.id,
          adjId,
          -take,
          lot.actual_unit_cost_subminor,
          nowIso,
          defaultLoc.id,
          lot.id,
          adjNumber,
          businessDate,
        );
        totalCostWeighted += BigInt(take) * BigInt(lot.actual_unit_cost_subminor);
        remainingToConsume -= take;
      }

      if (remainingToConsume > 0) {
        ctx.sql.exec(
          `INSERT INTO stock_movements (
             id, product_id, source_type, source_id, qty_delta_milli, unit_cost_subminor,
             created_at, location_id, lot_id, direction, source_number, business_date
           ) VALUES (?, ?, 'ADJUSTMENT', ?, ?, ?, ?, ?, NULL, 'OUT', ?, ?)`,
          generateUlid(),
          product.id,
          adjId,
          -remainingToConsume,
          product.unit_cost_subminor,
          nowIso,
          defaultLoc.id,
          adjNumber,
          businessDate,
        );
        totalCostWeighted += BigInt(remainingToConsume) * BigInt(product.unit_cost_subminor);
      }

      valueMinor = roundHalfUpDiv(totalCostWeighted, 100_000n);
    }

    // 5. Insert inventory adjustment row
    ctx.sql.exec(
      `INSERT INTO inventory_adjustments (
         id, number, product_id, location_id, qty_delta_milli, direction, qty_milli,
         reason, note, value_minor, business_date, created_by_id, created_by_name, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      adjId,
      adjNumber,
      product.id,
      defaultLoc.id,
      cmd.qtyDelta,
      direction,
      qtyAbs,
      cmd.reason,
      cmd.note,
      valueMinor,
      businessDate,
      actorId,
      actorName,
      nowIso,
    );

    // 6. Balanced double-entry journal (exact SUM = 0)
    if (valueMinor > 0) {
      const entryId = generateUlid();
      ctx.sql.exec(
        `INSERT INTO journal_entries (id, source_type, source_id, business_date, created_at)
         VALUES (?, 'INVENTORY_ADJUSTMENT', ?, ?, ?)`,
        entryId,
        adjId,
        businessDate,
        nowIso,
      );
      const inventorySigned = direction === 'IN' ? valueMinor : -valueMinor;
      const offsetSigned = -inventorySigned;
      ctx.sql.exec(
        `INSERT INTO journal_lines (id, entry_id, account_code, amount_signed_minor)
         VALUES (?, ?, 'INVENTORY', ?), (?, ?, 'INVENTORY_ADJUSTMENT', ?)`,
        generateUlid(),
        entryId,
        inventorySigned,
        generateUlid(),
        entryId,
        offsetSigned,
      );
    }

    const fullRecord: InventoryAdjustmentRecordDto = {
      id: adjId,
      number: adjNumber,
      productId: product.id,
      productName: product.name,
      locationId: defaultLoc.id,
      locationName: defaultLoc.name,
      qtyDelta: cmd.qtyDelta,
      direction,
      qty: qtyAbs,
      reason: cmd.reason,
      note: cmd.note,
      businessDate,
      qtyOnHandAfter,
      valueMinor,
    };

    ctx.writeAudit('inventory.adjustment_created', adjId, actorId, fullRecord, nowIso);
    ctx.sql.exec(
      `INSERT INTO outbox_events (id, topic, payload_json, status, created_at)
       VALUES (?, 'inventory.adjusted', ?, 'PENDING', ?)`,
      generateUlid(),
      JSON.stringify(fullRecord),
      nowIso,
    );
    ctx.sql.exec(
      `INSERT INTO idempotency_keys (operation_id, request_hash, status_code, response_json, created_at)
       VALUES (?, ?, 201, ?, ?)`,
      operationId,
      requestHash,
      JSON.stringify(fullRecord),
      nowIso,
    );

    return stripAdjustmentCost(fullRecord, canViewCost);
  });
}
