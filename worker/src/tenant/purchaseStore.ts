import { DomainError } from '../http/envelope.ts';
import { MAX_QTY_MILLI } from '../domain/catalogValidation.ts';
import { MAX_MONEY_MINOR, type MoneyAccountType } from '../domain/moneyValidation.ts';
import type { PermissionCode } from '../domain/permissions.ts';
import {
  validateAddLandedCostInput,
  validateDraftVersionInput,
  validatePurchaseCreateInput,
  validatePurchaseDraftCreateInput,
  validatePurchaseDraftListQuery,
  validatePurchaseDraftUpdateInput,
  validatePurchaseListQuery,
  validatePurchaseReturnCreateInput,
  validatePurchaseReturnListQuery,
  validatePurchaseVoidInput,
  type LandedCostCategory,
  type LandedCostMethod,
  type PurchaseReturnReason,
  type PurchaseStatus,
} from '../domain/purchaseValidation.ts';
import { generateUlid, isUlid } from '../domain/ulid.ts';
import { addCalendarMonths, normalizeSerialNo } from '../domain/warrantyValidation.ts';
import { assertPeriodOpenTx, touchTenantWriteTx } from './backupPeriodStore.ts';
import {
  MAX_ACTIVE_PURCHASE_DRAFTS,
  markRecycleRestoredForSourceTx,
  recordRecycleEntryTx,
} from './recycleBinStore.ts';
import {
  assertCashDrawerEligibilityTx,
  escapeLike,
  nextSequence,
  postBalancedJournalTx,
  readActorDisplayName,
  readIdempotencyHit,
  readTenantBusinessDate,
  requirePerm,
  requirePrefixViewPerm,
  resolveMoneyAccountByCode,
  resolveOperationId,
  saveIdempotency,
  sha256Hex,
  type JournalLineSpec,
  type MoneyAccountRow,
  type MoneyStoreContext,
} from './moneyStore.ts';

const RECOVERY_MS = 30 * 86_400_000;

function hasPerm(permissions: ReadonlySet<PermissionCode>, code: PermissionCode): boolean {
  return permissions.has(code);
}

// ============================================================================
// Wire DTOs (matching src/integration/purchases.ts, purchase-drafts.ts,
// returns.ts, and purchase-return-history.ts verbatim)
// ============================================================================

export interface PurchaseDraftDto {
  id: string;
  label: string;
  supplierName: string | null;
  itemCount: number;
  grandTotalMinor: number;
  cart: Record<string, unknown>;
  businessDate: string;
  savedAt: string;
  createdAt: string;
  version: number;
  deletedAt: string | null;
  recoverableUntilEpochMs: number | null;
}

export interface PurchaseListRowDto {
  id: string;
  number: string;
  supplierPartyId: string;
  supplierName: string;
  supplierBillRef: string | null;
  businessDate: string;
  dueDate: string | null;
  status: PurchaseStatus;
  lineCount: number;
  overdue: boolean;
  grandTotalMinor?: number;
  paidMinor?: number;
  dueMinor?: number;
}

export interface PurchaseSummaryDto {
  purchaseCount: number;
  periodTotalMinor?: number;
  unpaidTotalMinor?: number;
  overdueTotalMinor?: number;
}

export interface PurchaseListResponseDto {
  data: PurchaseListRowDto[];
  page: { nextCursor: string | null };
  summary: PurchaseSummaryDto;
}

export interface PurchaseLineDto {
  id: string;
  productId: string;
  productName: string;
  unitName: string;
  qty: number;
  expiryDate: string | null;
  lotId: string;
  unitPriceMinor?: number;
  lineTotalMinor?: number;
  discountShareMinor?: number;
  extraCostShareMinor?: number;
  actualUnitCost?: number;
}

export interface PurchasePaymentDto {
  id: string;
  number: string;
  businessDate: string;
  accountName: string;
  amountMinor: number;
}

export interface PurchaseLandedCostDto {
  id: string;
  category: LandedCostCategory;
  method: LandedCostMethod;
  amountMinor: number;
  inventoryShareMinor: number;
  cogsShareMinor: number;
  businessDate: string;
  addedLater: boolean;
  description: string | null;
  allocations: Array<{ purchaseLineId: string; amountMinor: number }>;
}

export interface PurchaseDetailDto {
  id: string;
  number: string;
  version: number;
  supplierPartyId: string;
  supplierName: string;
  supplierBillRef: string | null;
  businessDate: string;
  dueDate: string | null;
  status: PurchaseStatus;
  notes: string | null;
  lines: PurchaseLineDto[];
  warnings: string[];
  createdAt: string;
  itemsTotalMinor?: number;
  discountMinor?: number;
  extraCostMinor?: number;
  landedCosts?: PurchaseLandedCostDto[];
  grandTotalMinor?: number;
  paidMinor?: number;
  dueMinor?: number;
  paidAccountCode?: string | null;
  paidAccountName?: string | null;
  payments?: PurchasePaymentDto[];
}

export interface ReturnablePurchaseLineDto {
  purchaseLineId: string;
  productId: string;
  productName: string;
  unitName: string;
  lotId: string;
  qtyReceived: number;
  qtyReturned: number;
  valueReturnedMinor: number;
  costReturnedMinor: number;
  qtyReturnable: number;
  qtyRemainingInLot: number;
  billedNetMinor: number;
  actualUnitCost: number;
}

export interface ReturnablePurchaseDto {
  purchaseId: string;
  number: string;
  businessDate: string;
  supplierName: string;
  supplierPartyId: string;
  grandTotalMinor: number;
  outstandingMinor: number;
  lines: ReturnablePurchaseLineDto[];
}

export interface PurchaseReturnLineDto {
  id: string;
  purchaseLineId: string;
  productId: string;
  productName: string;
  unitName: string;
  qty: number;
  valueMinor: number;
}

export interface PurchaseReturnDto {
  id: string;
  number: string;
  purchaseId: string;
  purchaseNumber: string;
  supplierPartyId: string;
  supplierName: string;
  businessDate: string;
  reason: PurchaseReturnReason;
  note: string | null;
  returnValueMinor: number;
  receivedMinor: number;
  creditMinor: number;
  receiptAccountCode: string | null;
  receiptAccountName: string | null;
  lines: PurchaseReturnLineDto[];
  createdAt: string;
}

export interface PurchaseReturnHistoryDto {
  returns: PurchaseReturnDto[];
  nextCursor: string | null;
  totalValueMinor: number;
  totalReceivedMinor: number;
}

// ============================================================================
// Pure Math, Allocation & Redaction Helpers
// ============================================================================

function roundHalfUpDiv(numerator: bigint, denominator: bigint): number {
  if (denominator <= 0n) return 0;
  const q = (numerator + denominator / 2n) / denominator;
  const n = Number(q);
  if (!Number.isSafeInteger(n)) {
    throw new DomainError('VALIDATION_ERROR', 'Calculated value exceeds safe integer bounds', 400);
  }
  return n;
}

function assertSafeMoneyTotal(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_MONEY_MINOR) {
    throw new DomainError('VALIDATION_ERROR', `${field} exceeds allowed monetary bounds`, 400, { field });
  }
  return value;
}

function allocateProportionally(totalMinor: number, weights: readonly number[]): number[] {
  const count = weights.length;
  if (count === 0) return [];
  if (totalMinor === 0) return new Array<number>(count).fill(0);

  const weightSum = weights.reduce((acc, w) => acc + BigInt(Math.max(0, w)), 0n);
  const effectiveWeights = weightSum > 0n ? weights.map((w) => BigInt(Math.max(0, w))) : weights.map(() => 1n);
  const effectiveSum = weightSum > 0n ? weightSum : BigInt(count);

  const totalBig = BigInt(totalMinor);
  const baseShares: number[] = [];
  const remainders: Array<{ index: number; rem: bigint }> = [];
  let allocated = 0;

  for (let i = 0; i < count; i += 1) {
    const product = totalBig * effectiveWeights[i];
    const floor = Number(product / effectiveSum);
    const rem = product % effectiveSum;
    baseShares.push(floor);
    remainders.push({ index: i, rem });
    allocated += floor;
  }

  const left = totalMinor - allocated;
  remainders.sort((a, b) => (a.rem === b.rem ? a.index - b.index : b.rem > a.rem ? 1 : -1));
  for (let i = 0; i < left; i += 1) {
    baseShares[remainders[i].index] += 1;
  }
  return baseShares;
}

function canonicalWireAccountCode(accountId: string, type: MoneyAccountType): string {
  return type === 'CASH' ? `CASH:${accountId}` : `BANK:${accountId}`;
}

function canViewAccountType(permissions: ReadonlySet<PermissionCode>, type: MoneyAccountType): boolean {
  if (hasPerm(permissions, 'money.account.manage')) return true;
  if (type === 'CASH') return hasPerm(permissions, 'cash.account.view');
  if (type === 'BANK' || type === 'MFS') return hasPerm(permissions, 'bank.account.view');
  return false;
}

interface PurchaseDetailSnapshot {
  dto: PurchaseDetailDto;
  paymentAccountTypes: MoneyAccountType[];
}

function accountTypeFromWireCode(code: string): MoneyAccountType {
  return code.startsWith('CASH:') ? 'CASH' : 'BANK';
}

function projectPurchaseDetail(
  snapshot: PurchaseDetailSnapshot,
  permissions: ReadonlySet<PermissionCode>,
): PurchaseDetailDto {
  const { dto, paymentAccountTypes } = snapshot;
  if (!hasPerm(permissions, 'inventory.cost.view')) {
    return {
      id: dto.id,
      number: dto.number,
      version: dto.version,
      supplierPartyId: dto.supplierPartyId,
      supplierName: dto.supplierName,
      supplierBillRef: dto.supplierBillRef,
      businessDate: dto.businessDate,
      dueDate: dto.dueDate,
      status: dto.status,
      notes: dto.notes,
      lines: dto.lines.map((l) => ({
        id: l.id,
        productId: l.productId,
        productName: l.productName,
        unitName: l.unitName,
        qty: l.qty,
        expiryDate: l.expiryDate,
        lotId: l.lotId,
      })),
      warnings: dto.warnings,
      createdAt: dto.createdAt,
    };
  }

  const canSeePrimaryAccount =
    dto.paidAccountCode == null || canViewAccountType(permissions, accountTypeFromWireCode(dto.paidAccountCode));
  const filteredPayments = (dto.payments ?? []).filter((_, idx) => {
    const acctType = paymentAccountTypes[idx];
    return acctType !== undefined && canViewAccountType(permissions, acctType);
  });

  return {
    ...dto,
    paidAccountCode: canSeePrimaryAccount ? (dto.paidAccountCode ?? null) : null,
    paidAccountName: canSeePrimaryAccount ? (dto.paidAccountName ?? null) : null,
    payments: filteredPayments,
  };
}

function assertActiveSupplier(
  sql: SqlStorage,
  partyId: string,
): { id: string; name: string } {
  const row = sql
    .exec<{ id: string; name: string; status: string }>(
      'SELECT id, name, status FROM parties WHERE id = ? LIMIT 1',
      partyId,
    )
    .toArray()[0];
  if (!row) {
    throw new DomainError('NOT_FOUND', 'Supplier not found', 404, { field: 'supplierPartyId' });
  }
  if (row.status !== 'ACTIVE') {
    throw new DomainError('PARTY_INACTIVE', 'Cannot create purchase for an inactive supplier', 409, {
      field: 'supplierPartyId',
    });
  }
  const hasRole = sql
    .exec<{ ok: number }>(
      "SELECT 1 AS ok FROM party_roles WHERE party_id = ? AND role = 'SUPPLIER' LIMIT 1",
      partyId,
    )
    .toArray();
  if (hasRole.length === 0) {
    throw new DomainError('VALIDATION_ERROR', 'Referenced party does not have SUPPLIER role', 400, {
      field: 'supplierPartyId',
    });
  }
  return { id: row.id, name: row.name };
}

function readDefaultLocation(sql: SqlStorage): { id: string } {
  const loc = sql
    .exec<{ id: string }>('SELECT id FROM locations WHERE is_default = 1 LIMIT 1')
    .toArray()[0];
  if (loc) return loc;
  const first = sql.exec<{ id: string }>('SELECT id FROM locations ORDER BY id ASC LIMIT 1').toArray()[0];
  if (!first) {
    throw new DomainError('INTERNAL_ERROR', 'Tenant has no inventory location configured', 500);
  }
  return first;
}

// ============================================================================
// 1. Purchase Drafts (MOD-008 DRAFT-P1 — Non-posting + 30-day Recycle/Restore)
// ============================================================================

interface PurchaseDraftRow {
  [key: string]: SqlStorageValue;
  id: string;
  label: string;
  supplier_name: string | null;
  item_count: number;
  grand_total_minor: number;
  business_date: string;
  cart_json: string;
  version: number;
  deleted_at: string | null;
  recoverable_until_epoch_ms: number | null;
  saved_at: string;
  created_at: string;
}

function mapPurchaseDraftRow(row: PurchaseDraftRow): PurchaseDraftDto {
  return {
    id: row.id,
    label: row.label,
    supplierName: row.supplier_name,
    itemCount: row.item_count,
    grandTotalMinor: row.grand_total_minor,
    cart: JSON.parse(row.cart_json) as Record<string, unknown>,
    businessDate: row.business_date,
    savedAt: row.saved_at,
    createdAt: row.created_at,
    version: row.version,
    deletedAt: row.deleted_at,
    recoverableUntilEpochMs: row.recoverable_until_epoch_ms,
  };
}

export function listPurchaseDrafts(
  ctx: MoneyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  rawQuery: Record<string, string | undefined>,
): PurchaseDraftDto[] {
  requirePerm(permissions, 'purchase.bill.view');
  requirePerm(permissions, 'inventory.cost.view');
  const { state } = validatePurchaseDraftListQuery(rawQuery);
  const rows =
    state === 'active'
      ? ctx.sql
          .exec<PurchaseDraftRow>(
            `SELECT id, label, supplier_name, item_count, grand_total_minor, business_date,
                    cart_json, version, deleted_at, recoverable_until_epoch_ms, saved_at, created_at
             FROM purchase_drafts
             WHERE deleted_at IS NULL
             ORDER BY saved_at DESC, id DESC
             LIMIT ?`,
            MAX_ACTIVE_PURCHASE_DRAFTS,
          )
          .toArray()
      : ctx.sql
          .exec<PurchaseDraftRow>(
            `SELECT id, label, supplier_name, item_count, grand_total_minor, business_date,
                    cart_json, version, deleted_at, recoverable_until_epoch_ms, saved_at, created_at
             FROM purchase_drafts
             WHERE deleted_at IS NOT NULL AND recoverable_until_epoch_ms >= ?
             ORDER BY deleted_at DESC, id DESC
             LIMIT ?`,
            Date.now(),
            MAX_ACTIVE_PURCHASE_DRAFTS,
          )
          .toArray();
  return rows.map(mapPurchaseDraftRow);
}

export function readPurchaseDraftDetail(
  ctx: MoneyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  draftId: string,
): PurchaseDraftDto {
  requirePerm(permissions, 'purchase.bill.view');
  requirePerm(permissions, 'inventory.cost.view');
  if (!isUlid(draftId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid purchase draft ID', 400, { field: 'id' });
  }
  const row = ctx.sql
    .exec<PurchaseDraftRow>(
      `SELECT id, label, supplier_name, item_count, grand_total_minor, business_date,
              cart_json, version, deleted_at, recoverable_until_epoch_ms, saved_at, created_at
       FROM purchase_drafts
       WHERE id = ? LIMIT 1`,
      draftId,
    )
    .toArray()[0];
  if (!row) {
    throw new DomainError('NOT_FOUND', 'Purchase draft not found', 404);
  }
  return mapPurchaseDraftRow(row);
}

export async function createPurchaseDraftTx(
  ctx: MoneyStoreContext,
  actorId: string,
  permissions: ReadonlySet<PermissionCode>,
  idempotencyHeader: string | null,
  rawBody: unknown,
): Promise<PurchaseDraftDto> {
  requirePerm(permissions, 'purchase.bill.create');
  requirePerm(permissions, 'inventory.cost.view');
  const input = validatePurchaseDraftCreateInput(rawBody);
  if (idempotencyHeader !== null && idempotencyHeader.trim() !== '' && idempotencyHeader.trim() !== input.operationId) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'Idempotency-Key header does not match body operationId',
      400,
      { field: 'operationId' },
    );
  }

  const scopedKey = `purchase_draft:${input.operationId}`;
  const reqHash = await sha256Hex(JSON.stringify(input));

  return ctx.transactionSync(() => {
    const replay = readIdempotencyHit<PurchaseDraftDto>(ctx.sql, scopedKey, reqHash);
    if (replay) return replay;

    const activeCount = ctx.sql
      .exec<{ c: number }>('SELECT COUNT(*) AS c FROM purchase_drafts WHERE deleted_at IS NULL')
      .one().c;
    if (activeCount >= MAX_ACTIVE_PURCHASE_DRAFTS) {
      throw new DomainError(
        'DRAFT_LIMIT_REACHED',
        `At most ${MAX_ACTIVE_PURCHASE_DRAFTS} active purchase drafts are allowed`,
        409,
      );
    }

    const nowIso = new Date().toISOString();
    const businessDate = readTenantBusinessDate(ctx.sql);
    const draftId = generateUlid();

    ctx.sql.exec(
      `INSERT INTO purchase_drafts (
         id, label, supplier_name, item_count, grand_total_minor, business_date,
         cart_json, version, deleted_at, recoverable_until_epoch_ms,
         created_by_id, saved_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, NULL, NULL, ?, ?, ?, ?)`,
      draftId,
      input.label,
      input.supplierName,
      input.itemCount,
      input.grandTotalMinor,
      businessDate,
      JSON.stringify(input.cart),
      actorId,
      nowIso,
      nowIso,
      nowIso,
    );

    const dto: PurchaseDraftDto = {
      id: draftId,
      label: input.label,
      supplierName: input.supplierName,
      itemCount: input.itemCount,
      grandTotalMinor: input.grandTotalMinor,
      cart: input.cart,
      businessDate,
      savedAt: nowIso,
      createdAt: nowIso,
      version: 1,
      deletedAt: null,
      recoverableUntilEpochMs: null,
    };

    saveIdempotency(ctx.sql, scopedKey, reqHash, 201, dto, nowIso);
    ctx.writeAudit('purchase.draft.created', draftId, actorId, { label: input.label, itemCount: input.itemCount }, nowIso);
    return dto;
  });
}

export function updatePurchaseDraftTx(
  ctx: MoneyStoreContext,
  actorId: string,
  permissions: ReadonlySet<PermissionCode>,
  draftId: string,
  rawBody: unknown,
): PurchaseDraftDto {
  requirePerm(permissions, 'purchase.bill.create');
  requirePerm(permissions, 'inventory.cost.view');
  if (!isUlid(draftId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid purchase draft ID', 400, { field: 'id' });
  }
  const input = validatePurchaseDraftUpdateInput(rawBody);

  return ctx.transactionSync(() => {
    const existing = ctx.sql
      .exec<PurchaseDraftRow>(
        `SELECT id, label, supplier_name, item_count, grand_total_minor, business_date,
                cart_json, version, deleted_at, recoverable_until_epoch_ms, saved_at, created_at
         FROM purchase_drafts
         WHERE id = ? LIMIT 1`,
        draftId,
      )
      .toArray()[0];
    if (!existing) {
      throw new DomainError('NOT_FOUND', 'Purchase draft not found', 404);
    }
    if (existing.deleted_at !== null) {
      throw new DomainError('DRAFT_DELETED', 'Cannot update a recycled purchase draft; restore it first', 409);
    }
    if (existing.version !== input.expectedVersion) {
      throw new DomainError('VERSION_CONFLICT', 'Purchase draft was modified concurrently', 409);
    }

    const nowMs = Math.max(Date.now(), Date.parse(existing.created_at));
    const nowIso = new Date(nowMs).toISOString();
    const nextVersion = existing.version + 1;

    ctx.sql.exec(
      `UPDATE purchase_drafts
       SET label = ?, supplier_name = ?, item_count = ?, grand_total_minor = ?,
           cart_json = ?, version = ?, saved_at = ?, updated_at = ?
       WHERE id = ?`,
      input.label,
      input.supplierName,
      input.itemCount,
      input.grandTotalMinor,
      JSON.stringify(input.cart),
      nextVersion,
      nowIso,
      nowIso,
      draftId,
    );

    ctx.writeAudit('purchase.draft.updated', draftId, actorId, { version: nextVersion }, nowIso);

    return {
      id: existing.id,
      label: input.label,
      supplierName: input.supplierName,
      itemCount: input.itemCount,
      grandTotalMinor: input.grandTotalMinor,
      cart: input.cart,
      businessDate: existing.business_date,
      savedAt: nowIso,
      createdAt: existing.created_at,
      version: nextVersion,
      deletedAt: null,
      recoverableUntilEpochMs: null,
    };
  });
}

export function recyclePurchaseDraftTx(
  ctx: MoneyStoreContext,
  actorId: string,
  permissions: ReadonlySet<PermissionCode>,
  draftId: string,
  rawBody: unknown,
): PurchaseDraftDto {
  requirePerm(permissions, 'purchase.bill.create');
  requirePerm(permissions, 'inventory.cost.view');
  if (!isUlid(draftId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid purchase draft ID', 400, { field: 'id' });
  }
  const { expectedVersion } = validateDraftVersionInput(rawBody);

  return ctx.transactionSync(() => {
    const existing = ctx.sql
      .exec<PurchaseDraftRow>(
        `SELECT id, label, supplier_name, item_count, grand_total_minor, business_date,
                cart_json, version, deleted_at, recoverable_until_epoch_ms, saved_at, created_at
         FROM purchase_drafts
         WHERE id = ? LIMIT 1`,
        draftId,
      )
      .toArray()[0];
    if (!existing) {
      throw new DomainError('NOT_FOUND', 'Purchase draft not found', 404);
    }
    if (existing.version !== expectedVersion) {
      throw new DomainError('VERSION_CONFLICT', 'Purchase draft was modified concurrently', 409);
    }
    if (existing.deleted_at !== null) {
      throw new DomainError('ALREADY_DELETED', 'Purchase draft is already in the recycle bin', 409);
    }

    const nowMs = Math.max(Date.now(), Date.parse(existing.created_at));
    const nowIso = new Date(nowMs).toISOString();
    const recoverableUntilEpochMs = Date.parse(nowIso) + RECOVERY_MS;
    const nextVersion = existing.version + 1;

    ctx.sql.exec(
      `UPDATE purchase_drafts
       SET deleted_at = ?, recoverable_until_epoch_ms = ?, version = ?, updated_at = ?
       WHERE id = ?`,
      nowIso,
      recoverableUntilEpochMs,
      nextVersion,
      nowIso,
      draftId,
    );

    recordRecycleEntryTx(ctx.sql, {
      entityKind: 'PURCHASE_DRAFT',
      module: 'PURCHASES',
      sourceId: existing.id,
      label: existing.label,
      summary: {
        supplierName: existing.supplier_name,
        itemCount: existing.item_count,
        grandTotalMinor: existing.grand_total_minor,
        businessDate: existing.business_date,
      },
      snapshot: { id: existing.id, label: existing.label, supplierName: existing.supplier_name },
      actorId,
      actorName: readActorDisplayName(ctx.sql, actorId),
      nowIso,
      expiresEpochMs: recoverableUntilEpochMs,
    });

    ctx.writeAudit('purchase.draft.recycled', draftId, actorId, { version: nextVersion }, nowIso);

    return {
      id: existing.id,
      label: existing.label,
      supplierName: existing.supplier_name,
      itemCount: existing.item_count,
      grandTotalMinor: existing.grand_total_minor,
      cart: JSON.parse(existing.cart_json) as Record<string, unknown>,
      businessDate: existing.business_date,
      savedAt: existing.saved_at,
      createdAt: existing.created_at,
      version: nextVersion,
      deletedAt: nowIso,
      recoverableUntilEpochMs,
    };
  });
}

export function restorePurchaseDraftTx(
  ctx: MoneyStoreContext,
  actorId: string,
  permissions: ReadonlySet<PermissionCode>,
  draftId: string,
  rawBody: unknown,
): PurchaseDraftDto {
  requirePerm(permissions, 'purchase.bill.create');
  requirePerm(permissions, 'inventory.cost.view');
  if (!isUlid(draftId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid purchase draft ID', 400, { field: 'id' });
  }
  const { expectedVersion } = validateDraftVersionInput(rawBody);

  return ctx.transactionSync(() => {
    const existing = ctx.sql
      .exec<PurchaseDraftRow>(
        `SELECT id, label, supplier_name, item_count, grand_total_minor, business_date,
                cart_json, version, deleted_at, recoverable_until_epoch_ms, saved_at, created_at
         FROM purchase_drafts
         WHERE id = ? LIMIT 1`,
        draftId,
      )
      .toArray()[0];
    if (!existing) {
      throw new DomainError('NOT_FOUND', 'Purchase draft not found', 404);
    }
    if (existing.version !== expectedVersion) {
      throw new DomainError('VERSION_CONFLICT', 'Purchase draft was modified concurrently', 409);
    }
    if (existing.deleted_at === null) {
      throw new DomainError('DRAFT_NOT_DELETED', 'Purchase draft is already active', 409);
    }
    if (existing.recoverable_until_epoch_ms === null || Date.now() > existing.recoverable_until_epoch_ms) {
      throw new DomainError('DRAFT_RECOVERY_EXPIRED', 'Purchase draft 30-day recovery window has expired', 409);
    }

    const activeCount = ctx.sql
      .exec<{ c: number }>('SELECT COUNT(*) AS c FROM purchase_drafts WHERE deleted_at IS NULL')
      .one().c;
    if (activeCount >= MAX_ACTIVE_PURCHASE_DRAFTS) {
      throw new DomainError(
        'DRAFT_LIMIT_REACHED',
        `At most ${MAX_ACTIVE_PURCHASE_DRAFTS} active purchase drafts are allowed`,
        409,
      );
    }

    const nowMs = Math.max(Date.now(), Date.parse(existing.created_at));
    const nowIso = new Date(nowMs).toISOString();
    const nextVersion = existing.version + 1;

    ctx.sql.exec(
      `UPDATE purchase_drafts
       SET deleted_at = NULL, recoverable_until_epoch_ms = NULL, version = ?, updated_at = ?
       WHERE id = ?`,
      nextVersion,
      nowIso,
      draftId,
    );

    markRecycleRestoredForSourceTx(
      ctx.sql,
      'PURCHASE_DRAFT',
      draftId,
      { userId: actorId, displayName: readActorDisplayName(ctx.sql, actorId) },
      nowIso,
    );

    ctx.writeAudit('purchase.draft.restored', draftId, actorId, { version: nextVersion }, nowIso);

    return {
      id: existing.id,
      label: existing.label,
      supplierName: existing.supplier_name,
      itemCount: existing.item_count,
      grandTotalMinor: existing.grand_total_minor,
      cart: JSON.parse(existing.cart_json) as Record<string, unknown>,
      businessDate: existing.business_date,
      savedAt: existing.saved_at,
      createdAt: existing.created_at,
      version: nextVersion,
      deletedAt: null,
      recoverableUntilEpochMs: null,
    };
  });
}

// ============================================================================
// 2. Purchase Read Helpers (List & Detail with Cost Redaction)
// ============================================================================

interface PurchaseRow {
  [key: string]: SqlStorageValue;
  id: string;
  number: string;
  supplier_party_id: string;
  supplier_name: string;
  supplier_bill_ref: string | null;
  business_date: string;
  due_date: string | null;
  status: PurchaseStatus;
  notes: string | null;
  items_total_minor: number;
  discount_minor: number;
  extra_cost_minor: number;
  grand_total_minor: number;
  paid_minor: number;
  due_minor: number;
  advance_minor: number;
  paid_account_id: string | null;
  paid_account_code: string | null;
  paid_account_name: string | null;
  warnings_json: string;
  journal_entry_id: string | null;
  void_journal_entry_id: string | null;
  void_reason: string | null;
  voided_at: string | null;
  version: number;
  created_at: string;
}

function hydratePurchaseDetailSnapshot(sql: SqlStorage, purchase: PurchaseRow): PurchaseDetailSnapshot {
  const lineRows = sql
    .exec<{
      id: string;
      product_id: string;
      product_name: string;
      unit_name: string;
      qty_milli: number;
      unit_price_minor: number;
      line_total_minor: number;
      discount_share_minor: number;
      extra_cost_share_minor: number;
      actual_unit_cost_subminor: number;
      expiry_date: string | null;
      lot_id: string;
    }>(
      `SELECT id, product_id, product_name, unit_name, qty_milli, unit_price_minor,
              line_total_minor, discount_share_minor, extra_cost_share_minor,
              actual_unit_cost_subminor, expiry_date, lot_id
       FROM purchase_lines
       WHERE purchase_id = ?
       ORDER BY line_index ASC, id ASC`,
      purchase.id,
    )
    .toArray();

  const lines: PurchaseLineDto[] = lineRows.map((l) => ({
    id: l.id,
    productId: l.product_id,
    productName: l.product_name,
    unitName: l.unit_name,
    qty: l.qty_milli,
    expiryDate: l.expiry_date,
    lotId: l.lot_id,
    unitPriceMinor: l.unit_price_minor,
    lineTotalMinor: l.line_total_minor,
    discountShareMinor: l.discount_share_minor,
    extraCostShareMinor: l.extra_cost_share_minor,
    actualUnitCost: l.actual_unit_cost_subminor,
  }));

  const warnings = JSON.parse(purchase.warnings_json || '[]') as string[];

  // Hydrate landed costs & allocations
  const lcRows = sql
    .exec<{
      id: string;
      category: LandedCostCategory;
      method: LandedCostMethod;
      amount_minor: number;
      inventory_share_minor: number;
      cogs_share_minor: number;
      business_date: string;
      added_later: number;
      description: string | null;
    }>(
      `SELECT id, category, method, amount_minor, inventory_share_minor, cogs_share_minor,
              business_date, added_later, description
       FROM purchase_landed_costs
       WHERE purchase_id = ?
       ORDER BY id ASC`,
      purchase.id,
    )
    .toArray();

  const landedCosts: PurchaseLandedCostDto[] = lcRows.map((lc) => {
    const allocs = sql
      .exec<{ purchase_line_id: string; amount_minor: number }>(
        `SELECT purchase_line_id, amount_minor
         FROM purchase_landed_cost_allocations
         WHERE landed_cost_id = ?
         ORDER BY id ASC`,
        lc.id,
      )
      .toArray();
    return {
      id: lc.id,
      category: lc.category,
      method: lc.method,
      amountMinor: lc.amount_minor,
      inventoryShareMinor: lc.inventory_share_minor,
      cogsShareMinor: lc.cogs_share_minor,
      businessDate: lc.business_date,
      addedLater: lc.added_later === 1,
      description: lc.description,
      allocations: allocs.map((a) => ({
        purchaseLineId: a.purchase_line_id,
        amountMinor: a.amount_minor,
      })),
    };
  });

  // Hydrate initial purchase_payments + live posted supplier_payments allocated to this purchase
  const initialPays = sql
    .exec<{
      id: string;
      number: string;
      business_date: string;
      account_name: string;
      account_type: MoneyAccountType;
      amount_minor: number;
    }>(
      `SELECT id, number, business_date, account_name, account_type, amount_minor
       FROM purchase_payments
       WHERE purchase_id = ?
       ORDER BY id ASC`,
      purchase.id,
    )
    .toArray();

  const payments: PurchasePaymentDto[] = [];
  const paymentAccountTypes: MoneyAccountType[] = [];
  for (const p of initialPays) {
    payments.push({
      id: p.id,
      number: p.number,
      businessDate: p.business_date,
      accountName: p.account_name,
      amountMinor: p.amount_minor,
    });
    paymentAccountTypes.push(p.account_type);
  }

  const supplierPays = sql
    .exec<{
      id: string;
      number: string;
      business_date: string;
      account_name: string;
      account_type: MoneyAccountType;
      allocations_json: string;
    }>(
      `SELECT sp.id, sp.number, sp.business_date, ma.name AS account_name, ma.type AS account_type, sp.allocations_json
       FROM supplier_payments sp
       JOIN money_accounts ma ON ma.id = sp.account_id
       WHERE sp.supplier_party_id = ? AND sp.status = 'POSTED' AND sp.allocations_json != '[]'
       ORDER BY sp.business_date ASC, sp.id ASC`,
      purchase.supplier_party_id,
    )
    .toArray();

  for (const sp of supplierPays) {
    const allocs = JSON.parse(sp.allocations_json || '[]') as Array<{
      purchaseId?: string;
      amountMinor?: number;
    }>;
    for (const a of allocs) {
      if (a.purchaseId === purchase.id && typeof a.amountMinor === 'number' && a.amountMinor > 0) {
        payments.push({
          id: sp.id,
          number: sp.number,
          businessDate: sp.business_date,
          accountName: sp.account_name,
          amountMinor: a.amountMinor,
        });
        paymentAccountTypes.push(sp.account_type);
      }
    }
  }

  return {
    dto: {
      id: purchase.id,
      number: purchase.number,
      version: purchase.version,
      supplierPartyId: purchase.supplier_party_id,
      supplierName: purchase.supplier_name,
      supplierBillRef: purchase.supplier_bill_ref,
      businessDate: purchase.business_date,
      dueDate: purchase.due_date,
      status: purchase.status,
      notes: purchase.notes,
      lines,
      warnings,
      createdAt: purchase.created_at,
      itemsTotalMinor: purchase.items_total_minor,
      discountMinor: purchase.discount_minor,
      extraCostMinor: purchase.extra_cost_minor,
      landedCosts,
      grandTotalMinor: purchase.grand_total_minor,
      paidMinor: purchase.paid_minor,
      dueMinor: purchase.due_minor,
      paidAccountCode: purchase.paid_account_code,
      paidAccountName: purchase.paid_account_name,
      payments,
    },
    paymentAccountTypes,
  };
}

export function listPurchases(
  ctx: MoneyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  rawQuery: Record<string, string | undefined>,
): PurchaseListResponseDto {
  requirePerm(permissions, 'purchase.bill.view');
  const query = validatePurchaseListQuery(rawQuery);
  const canViewCost = hasPerm(permissions, 'inventory.cost.view');
  const today = readTenantBusinessDate(ctx.sql);

  const whereParts: string[] = [];
  const params: SqlStorageValue[] = [];

  if (query.search) {
    const like = `%${escapeLike(query.search.toLowerCase())}%`;
    whereParts.push(
      `(LOWER(p.number) LIKE ? ESCAPE '\\' OR LOWER(p.supplier_name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(p.supplier_bill_ref, '')) LIKE ? ESCAPE '\\')`,
    );
    params.push(like, like, like);
  }
  if (query.supplierPartyId) {
    whereParts.push('p.supplier_party_id = ?');
    params.push(query.supplierPartyId);
  }
  if (query.fromDate) {
    whereParts.push('p.business_date >= ?');
    params.push(query.fromDate);
  }
  if (query.toDate) {
    whereParts.push('p.business_date <= ?');
    params.push(query.toDate);
  }
  if (query.settlement === 'UNPAID') {
    whereParts.push("p.status = 'POSTED' AND p.due_minor > 0");
  } else if (query.settlement === 'PAID') {
    whereParts.push("p.status = 'POSTED' AND p.due_minor = 0");
  }

  interface ListRow {
    [key: string]: SqlStorageValue;
    id: string;
    number: string;
    supplier_party_id: string;
    supplier_name: string;
    supplier_bill_ref: string | null;
    business_date: string;
    due_date: string | null;
    status: PurchaseStatus;
    grand_total_minor: number;
    paid_minor: number;
    due_minor: number;
    line_count: number;
  }

  const matched = ctx.sql
    .exec<ListRow>(
      `SELECT p.id, p.number, p.supplier_party_id, p.supplier_name, p.supplier_bill_ref,
              p.business_date, p.due_date, p.status, p.grand_total_minor, p.paid_minor, p.due_minor,
              (SELECT COUNT(*) FROM purchase_lines pl WHERE pl.purchase_id = p.id) AS line_count
       FROM purchases p
       ${whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : ''}
       ORDER BY p.business_date DESC, p.id DESC`,
      ...params,
    )
    .toArray();

  let periodTotalMinor = 0;
  let unpaidTotalMinor = 0;
  let overdueTotalMinor = 0;
  for (const r of matched) {
    if (r.status === 'POSTED') {
      periodTotalMinor += r.grand_total_minor;
      unpaidTotalMinor += r.due_minor;
      if (r.due_minor > 0 && r.due_date !== null && r.due_date < today) {
        overdueTotalMinor += r.due_minor;
      }
    }
  }

  let startIdx = 0;
  if (query.cursor) {
    const idx = matched.findIndex((r) => r.id === query.cursor);
    if (idx < 0) {
      throw new DomainError('INVALID_CURSOR', 'Pagination cursor was not found in purchases', 400, {
        field: 'cursor',
      });
    }
    startIdx = idx + 1;
  }
  const slice = matched.slice(startIdx, startIdx + query.limit);
  const hasMore = startIdx + query.limit < matched.length;
  const nextCursor = hasMore && slice.length > 0 ? slice[slice.length - 1].id : null;

  const data: PurchaseListRowDto[] = slice.map((r) => {
    const overdue = r.status === 'POSTED' && r.due_minor > 0 && r.due_date !== null && r.due_date < today;
    const row: PurchaseListRowDto = {
      id: r.id,
      number: r.number,
      supplierPartyId: r.supplier_party_id,
      supplierName: r.supplier_name,
      supplierBillRef: r.supplier_bill_ref,
      businessDate: r.business_date,
      dueDate: r.due_date,
      status: r.status,
      lineCount: r.line_count,
      overdue,
    };
    if (canViewCost) {
      row.grandTotalMinor = r.grand_total_minor;
      row.paidMinor = r.paid_minor;
      row.dueMinor = r.due_minor;
    }
    return row;
  });

  const summary: PurchaseSummaryDto = { purchaseCount: matched.length };
  if (canViewCost) {
    summary.periodTotalMinor = periodTotalMinor;
    summary.unpaidTotalMinor = unpaidTotalMinor;
    summary.overdueTotalMinor = overdueTotalMinor;
  }

  return {
    data,
    page: { nextCursor },
    summary,
  };
}

export function readPurchaseDetail(
  ctx: MoneyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  purchaseId: string,
): PurchaseDetailDto {
  requirePerm(permissions, 'purchase.bill.view');
  if (!isUlid(purchaseId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid purchaseId ULID', 400, { field: 'id' });
  }
  const row = ctx.sql
    .exec<PurchaseRow>('SELECT * FROM purchases WHERE id = ? LIMIT 1', purchaseId)
    .toArray()[0];
  if (!row) {
    throw new DomainError('NOT_FOUND', 'Purchase not found', 404);
  }
  return projectPurchaseDetail(hydratePurchaseDetailSnapshot(ctx.sql, row), permissions);
}

// ============================================================================
// 3. Atomic Posted Purchase (POST /api/v1/purchases)
// ============================================================================

export async function postPurchaseTx(
  ctx: MoneyStoreContext,
  actorId: string,
  permissions: ReadonlySet<PermissionCode>,
  idempotencyHeader: string | null,
  rawBody: unknown,
  testHooks?: { failAfterJournal?: boolean },
): Promise<PurchaseDetailDto> {
  requirePerm(permissions, 'purchase.bill.create');
  requirePerm(permissions, 'party.supplier.view');
  const opId = resolveOperationId(idempotencyHeader, null);
  const input = validatePurchaseCreateInput(rawBody);

  // Enforce account-type visibility BEFORE DB lookups or idempotency replay
  for (const pay of input.payments) {
    requirePrefixViewPerm(permissions, pay.accountParsed.prefix);
  }
  for (const lc of input.landedCosts) {
    if (lc.paidAccountParsed) {
      requirePrefixViewPerm(permissions, lc.paidAccountParsed.prefix);
    }
  }

  const scopedKey = `purchase:${opId}`;
  const reqHash = await sha256Hex(JSON.stringify(input));

  const snapshot = ctx.transactionSync(() => {
    const replay = readIdempotencyHit<PurchaseDetailSnapshot>(ctx.sql, scopedKey, reqHash);
    if (replay) return replay;

    const supplier = assertActiveSupplier(ctx.sql, input.supplierPartyId);
    const businessDate = input.businessDate ?? readTenantBusinessDate(ctx.sql);
    const defaultLoc = readDefaultLocation(ctx.sql);
    const nowIso = new Date().toISOString();
    assertPeriodOpenTx(ctx.sql, businessDate, 'post purchase');
    touchTenantWriteTx(ctx.sql, nowIso);
    const warnings: string[] = [];

    // Resolve all payment accounts and check MOD-005 cash drawer eligibility
    const resolvedPayments: Array<{ account: MoneyAccountRow; wireCode: string; amountMinor: number }> = [];
    let paidTotalMinor = 0;
    for (let i = 0; i < input.payments.length; i += 1) {
      const p = input.payments[i];
      const account = resolveMoneyAccountByCode(ctx.sql, permissions, p.accountParsed, `payments[${i}].accountCode`);
      assertCashDrawerEligibilityTx(ctx.sql, account, businessDate);
      paidTotalMinor = assertSafeMoneyTotal(paidTotalMinor + p.amountMinor, 'paidMinor');
      resolvedPayments.push({
        account,
        wireCode: canonicalWireAccountCode(account.id, account.type),
        amountMinor: p.amountMinor,
      });
    }

    // Resolve any separately-paid inline landed cost accounts and check MOD-005 cash drawer eligibility
    const resolvedLandedAccounts: Array<{ account: MoneyAccountRow; wireCode: string } | null> = [];
    for (let i = 0; i < input.landedCosts.length; i += 1) {
      const lc = input.landedCosts[i];
      if (lc.paidAccountParsed) {
        const account = resolveMoneyAccountByCode(
          ctx.sql,
          permissions,
          lc.paidAccountParsed,
          `landedCosts[${i}].paidAccountCode`,
        );
        assertCashDrawerEligibilityTx(ctx.sql, account, businessDate);
        resolvedLandedAccounts.push({
          account,
          wireCode: canonicalWireAccountCode(account.id, account.type),
        });
      } else {
        resolvedLandedAccounts.push(null);
      }
    }

    // Prepare purchase lines (resolve products, multi-unit conversions, base unit price, expiry warnings)
    interface PreparedLine {
      lineId: string;
      lotId: string;
      lineIndex: number;
      productId: string;
      productName: string;
      baseUnitName: string;
      purchaseUnitId: string | null;
      purchaseUnitQtyMilli: number | null;
      baseQtyMilli: number;
      baseUnitPriceMinor: number;
      lineTotalMinor: number;
      expiryDate: string | null;
      tracksExpiry: boolean;
      serials: string[];
      supplierWarrantyMonths: number | null;
    }

    const preparedLines: PreparedLine[] = [];
    const seenSerialsByProduct = new Map<string, Set<string>>();
    let itemsTotalMinor = 0;

    for (let i = 0; i < input.lines.length; i += 1) {
      const rawLine = input.lines[i];
      const prod = ctx.sql
        .exec<{
          id: string;
          name: string;
          status: string;
          deleted_at: string | null;
          base_unit_id: string | null;
          tracks_expiry: number;
          tracks_serial: number;
          supplier_warranty_months: number | null;
          conversion_unit_id: string | null;
          conversion_factor_milli: number | null;
        }>(
          `SELECT id, name, status, deleted_at, base_unit_id, tracks_expiry,
                  tracks_serial, supplier_warranty_months,
                  conversion_unit_id, conversion_factor_milli
           FROM products WHERE id = ? LIMIT 1`,
          rawLine.productId,
        )
        .toArray()[0];

      if (!prod || prod.deleted_at !== null) {
        throw new DomainError('NOT_FOUND', `Product ${rawLine.productId} not found`, 404, {
          field: `lines[${i}].productId`,
        });
      }
      if (prod.status !== 'ACTIVE') {
        throw new DomainError('PRODUCT_INACTIVE', `Product "${prod.name}" is inactive`, 409, {
          field: `lines[${i}].productId`,
        });
      }

      const baseUnitRow = prod.base_unit_id
        ? ctx.sql.exec<{ name: string }>('SELECT name FROM units WHERE id = ? LIMIT 1', prod.base_unit_id).toArray()[0]
        : undefined;
      const baseUnitName = baseUnitRow?.name ?? 'Piece';

      let baseQtyMilli = rawLine.qtyMilli;
      let purchaseUnitId: string | null = rawLine.purchaseUnitId;
      let purchaseUnitQtyMilli: number | null = rawLine.purchaseUnitId ? rawLine.qtyMilli : null;

      if (rawLine.purchaseUnitId && rawLine.purchaseUnitId !== prod.base_unit_id) {
        const profile = ctx.sql
          .exec<{ conversion_to_base_milli: number }>(
            `SELECT conversion_to_base_milli
             FROM product_unit_profiles
             WHERE product_id = ? AND unit_id = ? LIMIT 1`,
            prod.id,
            rawLine.purchaseUnitId,
          )
          .toArray()[0];
        const conversionMilli =
          profile?.conversion_to_base_milli ??
          (prod.conversion_unit_id === rawLine.purchaseUnitId ? prod.conversion_factor_milli : null);
        if (!conversionMilli || conversionMilli <= 0) {
          throw new DomainError(
            'VALIDATION_ERROR',
            `Unit ${rawLine.purchaseUnitId} is not configured for product "${prod.name}"`,
            400,
            { field: `lines[${i}].purchaseUnitId` },
          );
        }
        baseQtyMilli = roundHalfUpDiv(BigInt(rawLine.qtyMilli) * BigInt(conversionMilli), 1000n);
        if (baseQtyMilli < 1 || baseQtyMilli > MAX_QTY_MILLI) {
          throw new DomainError('VALIDATION_ERROR', `Converted base quantity for "${prod.name}" is out of bounds`, 400, {
            field: `lines[${i}].qty`,
          });
        }
      } else if (rawLine.purchaseUnitId === prod.base_unit_id) {
        purchaseUnitId = prod.base_unit_id;
        purchaseUnitQtyMilli = rawLine.qtyMilli;
      }

      if (rawLine.serials.length > 0) {
        if (prod.tracks_serial !== 1) {
          throw new DomainError(
            'PRODUCT_NOT_SERIALIZED',
            `Product "${prod.name}" does not track serial numbers`,
            400,
            { field: `lines[${i}].serials` },
          );
        }
        if (baseQtyMilli % 1000 !== 0) {
          throw new DomainError(
            'NON_INTEGER_SERIAL_QTY',
            `Purchase quantity (${baseQtyMilli / 1000}) for "${prod.name}" must be a whole integer to attach serials`,
            400,
            { field: `lines[${i}].qty` },
          );
        }
        const maxCount = Math.floor(baseQtyMilli / 1000);
        if (rawLine.serials.length > maxCount) {
          throw new DomainError(
            'SERIAL_COUNT_EXCEEDS_LINE_QTY',
            `Provided ${rawLine.serials.length} serial(s) exceeds line quantity (${maxCount}) for "${prod.name}"`,
            409,
            { field: `lines[${i}].serials` },
          );
        }
        const seenSet = seenSerialsByProduct.get(prod.id) ?? new Set<string>();
        for (const s of rawLine.serials) {
          const norm = normalizeSerialNo(s);
          if (seenSet.has(norm)) {
            throw new DomainError(
              'DUPLICATE_SERIAL',
              `Duplicate serial "${s}" across purchase lines for "${prod.name}"`,
              400,
              { field: `lines[${i}].serials` },
            );
          }
          seenSet.add(norm);
        }
        seenSerialsByProduct.set(prod.id, seenSet);
      }

      const lineTotalMinor = assertSafeMoneyTotal(
        roundHalfUpDiv(BigInt(rawLine.qtyMilli) * BigInt(rawLine.unitPriceMinor), 1000n),
        `lines[${i}].lineTotalMinor`,
      );
      const baseUnitPriceMinor = assertSafeMoneyTotal(
        roundHalfUpDiv(BigInt(lineTotalMinor) * 1000n, BigInt(baseQtyMilli)),
        `lines[${i}].unitPriceMinor`,
      );

      itemsTotalMinor = assertSafeMoneyTotal(itemsTotalMinor + lineTotalMinor, 'itemsTotalMinor');

      if (prod.tracks_expiry === 1 && rawLine.expiryDate === null) {
        warnings.push(`Expiry date missing for ${prod.name}`);
      } else if (rawLine.expiryDate !== null && rawLine.expiryDate < businessDate) {
        warnings.push(`Expired batch received for ${prod.name} (${rawLine.expiryDate})`);
      }

      preparedLines.push({
        lineId: generateUlid(),
        lotId: generateUlid(),
        lineIndex: i,
        productId: prod.id,
        productName: prod.name,
        baseUnitName,
        purchaseUnitId,
        purchaseUnitQtyMilli,
        baseQtyMilli,
        baseUnitPriceMinor,
        lineTotalMinor,
        expiryDate: rawLine.expiryDate,
        tracksExpiry: prod.tracks_expiry === 1,
        serials: rawLine.serials,
        supplierWarrantyMonths: prod.supplier_warranty_months,
      });
    }

    if (input.discountMinor > itemsTotalMinor) {
      throw new DomainError('VALIDATION_ERROR', 'discountMinor cannot exceed itemsTotalMinor', 400, {
        field: 'discountMinor',
      });
    }

    // Allocate invoice discount across lines proportionally by lineTotalMinor
    const discountShares = allocateProportionally(
      input.discountMinor,
      preparedLines.map((l) => l.lineTotalMinor),
    );
    const netBilledByLine = preparedLines.map((l, idx) => l.lineTotalMinor - discountShares[idx]);

    // Allocate inline landed costs across lines
    const extraCostSharesByLine = new Array<number>(preparedLines.length).fill(0);
    const landedCostAllocRows: Array<{
      id: string;
      category: LandedCostCategory;
      method: LandedCostMethod;
      amountMinor: number;
      description: string | null;
      paidAccount: { account: MoneyAccountRow; wireCode: string } | null;
      perLine: number[];
    }> = [];

    let extraCostMinor = 0;
    let supplierBilledExtraCostMinor = 0;
    for (let i = 0; i < input.landedCosts.length; i += 1) {
      const lc = input.landedCosts[i];
      extraCostMinor = assertSafeMoneyTotal(extraCostMinor + lc.amountMinor, 'extraCostMinor');
      const paidAcct = resolvedLandedAccounts[i];
      if (!paidAcct) {
        supplierBilledExtraCostMinor = assertSafeMoneyTotal(
          supplierBilledExtraCostMinor + lc.amountMinor,
          'extraCostMinor',
        );
      }

      let perLine: number[];
      if (lc.method === 'BY_VALUE') {
        perLine = allocateProportionally(lc.amountMinor, netBilledByLine);
      } else if (lc.method === 'BY_QTY') {
        perLine = allocateProportionally(
          lc.amountMinor,
          preparedLines.map((l) => l.baseQtyMilli),
        );
      } else {
        perLine = new Array<number>(preparedLines.length).fill(0);
        for (const a of lc.manualAllocations!) {
          perLine[a.lineIndex] = a.amountMinor;
        }
      }

      for (let j = 0; j < preparedLines.length; j += 1) {
        extraCostSharesByLine[j] = assertSafeMoneyTotal(extraCostSharesByLine[j] + perLine[j], 'extraCostShareMinor');
      }

      landedCostAllocRows.push({
        id: generateUlid(),
        category: lc.category,
        method: lc.method,
        amountMinor: lc.amountMinor,
        description: lc.description,
        paidAccount: paidAcct,
        perLine,
      });
    }

    const totalInventoryCostMinor = assertSafeMoneyTotal(
      itemsTotalMinor - input.discountMinor + extraCostMinor,
      'inventoryCostMinor',
    );
    const supplierGrandTotalMinor = assertSafeMoneyTotal(
      itemsTotalMinor - input.discountMinor + supplierBilledExtraCostMinor,
      'grandTotalMinor',
    );
    const dueMinor = Math.max(0, supplierGrandTotalMinor - paidTotalMinor);
    const advanceMinor = Math.max(0, paidTotalMinor - supplierGrandTotalMinor);

    const purchaseId = generateUlid();
    const purchaseNumber = nextSequence(ctx.sql, 'po_seq', 'PUR');
    const actorName = readActorDisplayName(ctx.sql, actorId);

    const primaryPayment = resolvedPayments.length > 0 ? resolvedPayments[0] : null;

    // Post balanced GL journal (if any monetary value or payment exists)
    const journalLines: JournalLineSpec[] = [];
    if (totalInventoryCostMinor > 0) {
      journalLines.push({ accountCode: 'INVENTORY', amountSignedMinor: totalInventoryCostMinor });
    }
    for (const lc of landedCostAllocRows) {
      if (lc.paidAccount) {
        journalLines.push({
          accountCode: lc.paidAccount.account.gl_account_code,
          amountSignedMinor: -lc.amountMinor,
        });
      }
    }
    for (const p of resolvedPayments) {
      journalLines.push({
        accountCode: p.account.gl_account_code,
        amountSignedMinor: -p.amountMinor,
      });
    }
    if (dueMinor > 0) {
      journalLines.push({
        accountCode: 'AP',
        amountSignedMinor: -dueMinor,
        partyId: supplier.id,
        partyRole: 'SUPPLIER',
      });
    }
    if (advanceMinor > 0) {
      journalLines.push({
        accountCode: 'SUPPLIER_ADVANCE',
        amountSignedMinor: advanceMinor,
        partyId: supplier.id,
        partyRole: 'SUPPLIER',
      });
    }

    const journalEntryId =
      journalLines.length > 0
        ? postBalancedJournalTx(ctx.sql, {
            sourceType: 'PURCHASE',
            sourceId: purchaseId,
            sourceNumber: purchaseNumber,
            businessDate,
            description: `Purchase ${purchaseNumber} from ${supplier.name}`,
            reference: input.supplierBillRef ?? purchaseNumber,
            lines: journalLines,
            nowIso,
          })
        : null;

    ctx.sql.exec(
      `INSERT INTO purchases (
         id, number, supplier_party_id, supplier_name, supplier_bill_ref,
         business_date, due_date, status, notes,
         items_total_minor, discount_minor, extra_cost_minor, grand_total_minor,
         paid_minor, due_minor, advance_minor,
         paid_account_id, paid_account_code, paid_account_name,
         warnings_json, journal_entry_id, void_journal_entry_id, void_reason, voided_at,
         version, created_by_id, created_by_name, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'POSTED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 1, ?, ?, ?, ?)`,
      purchaseId,
      purchaseNumber,
      supplier.id,
      supplier.name,
      input.supplierBillRef,
      businessDate,
      input.dueDate,
      input.notes,
      itemsTotalMinor,
      input.discountMinor,
      extraCostMinor,
      supplierGrandTotalMinor,
      paidTotalMinor,
      dueMinor,
      advanceMinor,
      primaryPayment ? primaryPayment.account.id : null,
      primaryPayment ? primaryPayment.wireCode : null,
      primaryPayment ? primaryPayment.account.name : null,
      JSON.stringify(warnings),
      journalEntryId,
      actorId,
      actorName,
      nowIso,
      nowIso,
    );

    // Create stock_lots, purchase_lines, stock_movements, and update products sequentially
    for (let i = 0; i < preparedLines.length; i += 1) {
      const line = preparedLines[i];
      const prodStock = ctx.sql
        .exec<{ stock_qty_milli: number }>('SELECT stock_qty_milli FROM products WHERE id = ? LIMIT 1', line.productId)
        .one();

      const priorStock = prodStock.stock_qty_milli;
      const nextStock = priorStock + line.baseQtyMilli;
      if (Math.abs(nextStock) > MAX_QTY_MILLI) {
        throw new DomainError('VALIDATION_ERROR', `Resulting stock quantity for "${line.productName}" exceeds safe limit`, 400);
      }

      // Net any existing negative-stock deficit so SUM(OPEN OWNED lots) === MAX(0, stock_qty_milli)
      const deficitSettledMilli = priorStock < 0 ? Math.min(line.baseQtyMilli, -priorStock) : 0;
      const lotRemainingMilli = line.baseQtyMilli - deficitSettledMilli;
      const lotStatus = lotRemainingMilli > 0 ? 'OPEN' : 'CLOSED';

      const discountShare = discountShares[i];
      const extraCostShare = extraCostSharesByLine[i];
      const netBilledMinor = line.lineTotalMinor - discountShare;
      const totalLineCostMinor = netBilledMinor + extraCostShare;

      const purchaseUnitCostSubminor = roundHalfUpDiv(BigInt(netBilledMinor) * 100_000n, BigInt(line.baseQtyMilli));
      const actualUnitCostSubminor = roundHalfUpDiv(BigInt(totalLineCostMinor) * 100_000n, BigInt(line.baseQtyMilli));

      ctx.sql.exec(
        `INSERT INTO stock_lots (
           id, product_id, location_id, owner_type, source_type, source_id, source_number,
           qty_received_milli, qty_remaining_milli, purchase_unit_cost_subminor,
           actual_unit_cost_subminor, landed_cost_total_minor, expiry_date, status,
           business_date, created_at, updated_at
         ) VALUES (?, ?, ?, 'OWNED', 'PURCHASE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        line.lotId,
        line.productId,
        defaultLoc.id,
        purchaseId,
        purchaseNumber,
        line.baseQtyMilli,
        lotRemainingMilli,
        purchaseUnitCostSubminor,
        actualUnitCostSubminor,
        extraCostShare,
        line.expiryDate,
        lotStatus,
        businessDate,
        nowIso,
        nowIso,
      );

      ctx.sql.exec(
        `INSERT INTO purchase_lines (
           id, purchase_id, line_index, product_id, product_name, unit_name,
           purchase_unit_id, purchase_unit_qty_milli, qty_milli, deficit_settled_milli,
           unit_price_minor, line_total_minor, discount_share_minor, extra_cost_share_minor,
           actual_unit_cost_subminor, expiry_date, lot_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        line.lineId,
        purchaseId,
        line.lineIndex,
        line.productId,
        line.productName,
        line.baseUnitName,
        line.purchaseUnitId,
        line.purchaseUnitQtyMilli,
        line.baseQtyMilli,
        deficitSettledMilli,
        line.baseUnitPriceMinor,
        line.lineTotalMinor,
        discountShare,
        extraCostShare,
        actualUnitCostSubminor,
        line.expiryDate,
        line.lotId,
        nowIso,
      );

      ctx.sql.exec(
        `INSERT INTO stock_movements (
           id, product_id, source_type, source_id, qty_delta_milli, unit_cost_subminor,
           created_at, location_id, lot_id, direction, source_number, business_date
         ) VALUES (?, ?, 'PURCHASE', ?, ?, ?, ?, ?, ?, 'IN', ?, ?)`,
        generateUlid(),
        line.productId,
        purchaseId,
        line.baseQtyMilli,
        actualUnitCostSubminor,
        nowIso,
        defaultLoc.id,
        line.lotId,
        purchaseNumber,
        businessDate,
      );

      const latestPurchasePriceMinor = roundHalfUpDiv(BigInt(actualUnitCostSubminor), 100n);
      ctx.sql.exec(
        `UPDATE products
         SET stock_qty_milli = ?, unit_cost_subminor = ?, purchase_price_minor = ?, updated_at = ?
         WHERE id = ?`,
        nextStock,
        actualUnitCostSubminor,
        latestPurchasePriceMinor,
        nowIso,
        line.productId,
      );

      if (line.serials.length > 0) {
        const maxAvailableAfterDeficit = Math.floor(lotRemainingMilli / 1000);
        if (line.serials.length > maxAvailableAfterDeficit) {
          throw new DomainError(
            'SERIAL_COUNT_EXCEEDS_LINE_QTY',
            `Provided ${line.serials.length} inline serial(s) exceeds available lot units (${maxAvailableAfterDeficit}) for "${line.productName}" after settling negative stock`,
            409,
            { field: `lines[${i}].serials` },
          );
        }
        const norms = line.serials.map((s) => normalizeSerialNo(s));
        const placeholders = norms.map(() => '?').join(', ');
        const dupRow = ctx.sql
          .exec<{ serial_no: string }>(
            `SELECT serial_no FROM inventory_units
             WHERE product_id = ? AND status != 'VOID' AND serial_no_norm IN (${placeholders})
             LIMIT 1`,
            line.productId,
            ...norms,
          )
          .toArray()[0];
        if (dupRow) {
          throw new DomainError(
            'DUPLICATE_SERIAL',
            `Serial number "${dupRow.serial_no}" is already registered for "${line.productName}"`,
            409,
            { serialNo: dupRow.serial_no, productId: line.productId },
          );
        }
        const supplierWarrantyEnd = line.supplierWarrantyMonths
          ? addCalendarMonths(businessDate, line.supplierWarrantyMonths)
          : null;
        for (let sIdx = 0; sIdx < line.serials.length; sIdx += 1) {
          ctx.sql.exec(
            `INSERT INTO inventory_units (
               id, product_id, serial_no, serial_no_norm, status, lot_id,
               purchase_id, purchase_line_id, supplier_party_id, supplier_name,
               received_date, supplier_warranty_end,
               sale_id, sale_line_id, invoice_number, customer_party_id, customer_name, sold_date, customer_warranty_end,
               vendor_party_id, vendor_stock_receipt_id, vendor_lot_id,
               loaned_claim_id, replaced_claim_id, created_by_id, created_at, updated_at
             ) VALUES (?, ?, ?, ?, 'AVAILABLE', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?)`,
            generateUlid(),
            line.productId,
            line.serials[sIdx],
            norms[sIdx],
            line.lotId,
            purchaseId,
            line.lineId,
            supplier.id,
            supplier.name,
            businessDate,
            supplierWarrantyEnd,
            actorId,
            nowIso,
            nowIso,
          );
        }
      }
    }

    // Persist inline landed costs & per-line allocations
    for (const lc of landedCostAllocRows) {
      ctx.sql.exec(
        `INSERT INTO purchase_landed_costs (
           id, purchase_id, category, method, amount_minor, inventory_share_minor, cogs_share_minor,
           business_date, added_later, description, paid_account_id, paid_account_code,
           journal_entry_id, created_by_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?, ?, ?, ?)`,
        lc.id,
        purchaseId,
        lc.category,
        lc.method,
        lc.amountMinor,
        lc.amountMinor,
        businessDate,
        lc.description,
        lc.paidAccount ? lc.paidAccount.account.id : null,
        lc.paidAccount ? lc.paidAccount.wireCode : null,
        journalEntryId,
        actorId,
        nowIso,
      );

      for (let j = 0; j < preparedLines.length; j += 1) {
        if (lc.perLine[j] > 0 || lc.method === 'MANUAL') {
          ctx.sql.exec(
            `INSERT INTO purchase_landed_cost_allocations (
               id, landed_cost_id, purchase_line_id, amount_minor, inventory_share_minor, cogs_share_minor
             ) VALUES (?, ?, ?, ?, ?, 0)`,
            generateUlid(),
            lc.id,
            preparedLines[j].lineId,
            lc.perLine[j],
            lc.perLine[j],
          );
        }
      }
    }

    // Persist initial purchase payments
    for (const p of resolvedPayments) {
      const payId = generateUlid();
      ctx.sql.exec(
        `INSERT INTO purchase_payments (
           id, purchase_id, number, business_date, account_id, account_code, account_name, account_type, amount_minor, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        payId,
        purchaseId,
        purchaseNumber,
        businessDate,
        p.account.id,
        p.wireCode,
        p.account.name,
        p.account.type === 'CASH' ? 'CASH' : 'BANK',
        p.amountMinor,
        nowIso,
      );
    }

    // Optionally clean up active draft once posted
    if (input.draftId) {
      ctx.sql.exec('DELETE FROM purchase_drafts WHERE id = ? AND deleted_at IS NULL', input.draftId);
    }

    const inserted = ctx.sql.exec<PurchaseRow>('SELECT * FROM purchases WHERE id = ? LIMIT 1', purchaseId).one();
    const unredacted = hydratePurchaseDetailSnapshot(ctx.sql, inserted);

    saveIdempotency(ctx.sql, scopedKey, reqHash, 201, unredacted, nowIso);
    ctx.writeAudit(
      'purchase.posted',
      purchaseId,
      actorId,
      {
        number: purchaseNumber,
        supplierPartyId: supplier.id,
        grandTotalMinor: supplierGrandTotalMinor,
        paidMinor: paidTotalMinor,
        dueMinor,
        lineCount: preparedLines.length,
      },
      nowIso,
    );
    ctx.sql.exec(
      `INSERT INTO outbox_events (id, topic, payload_json, status, created_at)
       VALUES (?, 'purchase.posted', ?, 'PENDING', ?)`,
      generateUlid(),
      JSON.stringify({ purchaseId, number: purchaseNumber, supplierPartyId: supplier.id }),
      nowIso,
    );

    if (testHooks?.failAfterJournal) {
      throw new DomainError('INJECTED_TX_FAILURE', 'Simulated failure after purchase journal and stock writes', 500);
    }

    return unredacted;
  });

  return projectPurchaseDetail(snapshot, permissions);
}

// ============================================================================
// 4. Added-Later Landed Cost (POST /api/v1/purchases/:id/landed-costs)
// ============================================================================

export async function addPurchaseLandedCostTx(
  ctx: MoneyStoreContext,
  actorId: string,
  permissions: ReadonlySet<PermissionCode>,
  purchaseId: string,
  idempotencyHeader: string | null,
  rawBody: unknown,
): Promise<PurchaseDetailDto> {
  requirePerm(permissions, 'purchase.bill.create');
  if (!isUlid(purchaseId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid purchaseId ULID', 400, { field: 'id' });
  }
  const opId = resolveOperationId(idempotencyHeader, null);
  const input = validateAddLandedCostInput(rawBody);

  if (input.paidAccountParsed) {
    requirePrefixViewPerm(permissions, input.paidAccountParsed.prefix);
  }

  const scopedKey = `purchase_lc:${purchaseId}:${opId}`;
  const reqHash = await sha256Hex(JSON.stringify(input));

  const snapshot = ctx.transactionSync(() => {
    const replay = readIdempotencyHit<PurchaseDetailSnapshot>(ctx.sql, scopedKey, reqHash);
    if (replay) return replay;

    const purchase = ctx.sql
      .exec<PurchaseRow>('SELECT * FROM purchases WHERE id = ? LIMIT 1', purchaseId)
      .toArray()[0];
    if (!purchase) {
      throw new DomainError('NOT_FOUND', 'Purchase not found', 404);
    }
    if (purchase.status !== 'POSTED') {
      throw new DomainError('PURCHASE_VOIDED', 'Cannot add landed costs to a voided purchase', 409);
    }

    const businessDate = input.businessDate ?? readTenantBusinessDate(ctx.sql);
    const nowIso = new Date().toISOString();

    let paidAccount: MoneyAccountRow | null = null;
    let paidWireCode: string | null = null;
    if (input.paidAccountParsed) {
      paidAccount = resolveMoneyAccountByCode(ctx.sql, permissions, input.paidAccountParsed, 'paidAccountCode');
      assertCashDrawerEligibilityTx(ctx.sql, paidAccount, businessDate);
      paidWireCode = canonicalWireAccountCode(paidAccount.id, paidAccount.type);
    }

    const lines = ctx.sql
      .exec<{
        id: string;
        qty_milli: number;
        line_total_minor: number;
        discount_share_minor: number;
        extra_cost_share_minor: number;
        lot_id: string;
      }>(
        `SELECT id, qty_milli, line_total_minor, discount_share_minor, extra_cost_share_minor, lot_id
         FROM purchase_lines
         WHERE purchase_id = ?
         ORDER BY line_index ASC, id ASC`,
        purchaseId,
      )
      .toArray();

    let perLine: number[];
    if (input.method === 'BY_VALUE') {
      perLine = allocateProportionally(
        input.amountMinor,
        lines.map((l) => Math.max(0, l.line_total_minor - l.discount_share_minor)),
      );
    } else if (input.method === 'BY_QTY') {
      perLine = allocateProportionally(
        input.amountMinor,
        lines.map((l) => l.qty_milli),
      );
    } else {
      const idxById = new Map(lines.map((l, idx) => [l.id, idx]));
      perLine = new Array<number>(lines.length).fill(0);
      for (const a of input.manualAllocations!) {
        const idx = idxById.get(a.purchaseLineId);
        if (idx === undefined) {
          throw new DomainError('VALIDATION_ERROR', `purchaseLineId ${a.purchaseLineId} does not belong to this purchase`, 400, {
            field: 'allocations',
          });
        }
        perLine[idx] = a.amountMinor;
      }
    }

    // Split each line's allocation between remaining lot qty (INVENTORY) and already-consumed qty (COGS)
    let totalInventoryShare = 0;
    let totalCogsShare = 0;
    const perLineSplit: Array<{ alloc: number; invShare: number; cogsShare: number }> = [];

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const alloc = perLine[i];
      const lot = ctx.sql
        .exec<{
          qty_received_milli: number;
          qty_remaining_milli: number;
          actual_unit_cost_subminor: number;
          landed_cost_total_minor: number;
        }>(
          `SELECT qty_received_milli, qty_remaining_milli, actual_unit_cost_subminor, landed_cost_total_minor
           FROM stock_lots WHERE id = ? LIMIT 1`,
          line.lot_id,
        )
        .one();

      const invShare =
        alloc > 0 && lot.qty_remaining_milli > 0
          ? roundHalfUpDiv(BigInt(alloc) * BigInt(lot.qty_remaining_milli), BigInt(lot.qty_received_milli))
          : 0;
      const cogsShare = alloc - invShare;

      totalInventoryShare += invShare;
      totalCogsShare += cogsShare;
      perLineSplit.push({ alloc, invShare, cogsShare });

      if (alloc > 0) {
        let nextActualUnitCost = lot.actual_unit_cost_subminor;
        if (lot.qty_remaining_milli > 0 && invShare > 0) {
          const remainingCostSubminor =
            BigInt(lot.qty_remaining_milli) * BigInt(lot.actual_unit_cost_subminor) + BigInt(invShare) * 100_000n;
          nextActualUnitCost = roundHalfUpDiv(remainingCostSubminor, BigInt(lot.qty_remaining_milli));
          ctx.sql.exec(
            `UPDATE stock_lots
             SET actual_unit_cost_subminor = ?, landed_cost_total_minor = landed_cost_total_minor + ?, updated_at = ?
             WHERE id = ?`,
            nextActualUnitCost,
            invShare,
            nowIso,
            line.lot_id,
          );
        }
        ctx.sql.exec(
          `UPDATE purchase_lines
           SET extra_cost_share_minor = extra_cost_share_minor + ?, actual_unit_cost_subminor = ?
           WHERE id = ?`,
          alloc,
          nextActualUnitCost,
          line.id,
        );
      }
    }

    const lcId = generateUlid();
    const glLines: JournalLineSpec[] = [];
    if (totalInventoryShare > 0) {
      glLines.push({ accountCode: 'INVENTORY', amountSignedMinor: totalInventoryShare });
    }
    if (totalCogsShare > 0) {
      glLines.push({ accountCode: 'COGS', amountSignedMinor: totalCogsShare });
    }
    if (paidAccount) {
      glLines.push({ accountCode: paidAccount.gl_account_code, amountSignedMinor: -input.amountMinor });
    } else {
      glLines.push({
        accountCode: 'AP',
        amountSignedMinor: -input.amountMinor,
        partyId: purchase.supplier_party_id,
        partyRole: 'SUPPLIER',
      });
    }

    const jeId = postBalancedJournalTx(ctx.sql, {
      sourceType: 'PURCHASE_LANDED_COST',
      sourceId: lcId,
      sourceNumber: purchase.number,
      businessDate,
      description: input.description ?? `Landed cost (${input.category}) for ${purchase.number}`,
      reference: purchase.number,
      lines: glLines,
      nowIso,
    });

    ctx.sql.exec(
      `INSERT INTO purchase_landed_costs (
         id, purchase_id, category, method, amount_minor, inventory_share_minor, cogs_share_minor,
         business_date, added_later, description, paid_account_id, paid_account_code,
         journal_entry_id, created_by_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
      lcId,
      purchaseId,
      input.category,
      input.method,
      input.amountMinor,
      totalInventoryShare,
      totalCogsShare,
      businessDate,
      input.description,
      paidAccount ? paidAccount.id : null,
      paidWireCode,
      jeId,
      actorId,
      nowIso,
    );

    for (let i = 0; i < lines.length; i += 1) {
      if (perLineSplit[i].alloc > 0 || input.method === 'MANUAL') {
        ctx.sql.exec(
          `INSERT INTO purchase_landed_cost_allocations (
             id, landed_cost_id, purchase_line_id, amount_minor, inventory_share_minor, cogs_share_minor
           ) VALUES (?, ?, ?, ?, ?, ?)`,
          generateUlid(),
          lcId,
          lines[i].id,
          perLineSplit[i].alloc,
          perLineSplit[i].invShare,
          perLineSplit[i].cogsShare,
        );
      }
    }

    const nextExtraCost = assertSafeMoneyTotal(purchase.extra_cost_minor + input.amountMinor, 'extraCostMinor');
    if (paidAccount) {
      ctx.sql.exec(
        'UPDATE purchases SET extra_cost_minor = ?, version = version + 1, updated_at = ? WHERE id = ?',
        nextExtraCost,
        nowIso,
        purchaseId,
      );
    } else {
      const nextGrandTotal = assertSafeMoneyTotal(purchase.grand_total_minor + input.amountMinor, 'grandTotalMinor');
      const nextDue = assertSafeMoneyTotal(purchase.due_minor + input.amountMinor, 'dueMinor');
      ctx.sql.exec(
        `UPDATE purchases
         SET extra_cost_minor = ?, grand_total_minor = ?, due_minor = ?, version = version + 1, updated_at = ?
         WHERE id = ?`,
        nextExtraCost,
        nextGrandTotal,
        nextDue,
        nowIso,
        purchaseId,
      );
    }

    const updated = ctx.sql.exec<PurchaseRow>('SELECT * FROM purchases WHERE id = ? LIMIT 1', purchaseId).one();
    const unredacted = hydratePurchaseDetailSnapshot(ctx.sql, updated);

    saveIdempotency(ctx.sql, scopedKey, reqHash, 201, unredacted, nowIso);
    ctx.writeAudit(
      'purchase.landed_cost.added',
      purchaseId,
      actorId,
      {
        landedCostId: lcId,
        category: input.category,
        amountMinor: input.amountMinor,
        inventoryShareMinor: totalInventoryShare,
        cogsShareMinor: totalCogsShare,
      },
      nowIso,
    );
    return unredacted;
  });

  return projectPurchaseDetail(snapshot, permissions);
}

// ============================================================================
// 5. Purchase Void (POST /api/v1/purchases/:id/void)
// ============================================================================

export function voidPurchaseTx(
  ctx: MoneyStoreContext,
  actorId: string,
  permissions: ReadonlySet<PermissionCode>,
  purchaseId: string,
  rawBody: unknown,
): PurchaseDetailDto {
  requirePerm(permissions, 'purchase.bill.create');
  const canCash = hasPerm(permissions, 'cash.account.view') || hasPerm(permissions, 'money.account.manage');
  const canBank = hasPerm(permissions, 'bank.account.view') || hasPerm(permissions, 'money.account.manage');

  if (!isUlid(purchaseId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid purchaseId ULID', 400, { field: 'id' });
  }
  const input = validatePurchaseVoidInput(rawBody);

  const snapshot = ctx.transactionSync(() => {
    const purchase = ctx.sql
      .exec<PurchaseRow>('SELECT * FROM purchases WHERE id = ? LIMIT 1', purchaseId)
      .toArray()[0];

    if (!purchase) {
      if (!canCash || !canBank) {
        throw new DomainError('FORBIDDEN', 'Purchase access denied', 403);
      }
      throw new DomainError('NOT_FOUND', 'Purchase not found', 404);
    }

    // Collect every money account touched by this purchase & its inline landed costs (anti-oracle RBAC before version/status)
    const touchedAccountIds = new Set<string>();
    const initialPays = ctx.sql
      .exec<{ account_id: string }>('SELECT account_id FROM purchase_payments WHERE purchase_id = ?', purchaseId)
      .toArray();
    for (const p of initialPays) touchedAccountIds.add(p.account_id);

    const lcPays = ctx.sql
      .exec<{ paid_account_id: string | null }>(
        'SELECT paid_account_id FROM purchase_landed_costs WHERE purchase_id = ? AND paid_account_id IS NOT NULL',
        purchaseId,
      )
      .toArray();
    for (const lc of lcPays) {
      if (lc.paid_account_id) touchedAccountIds.add(lc.paid_account_id);
    }

    const touchedAccounts: MoneyAccountRow[] = [];
    for (const acctId of touchedAccountIds) {
      const acct = ctx.sql
        .exec<MoneyAccountRow>('SELECT * FROM money_accounts WHERE id = ? LIMIT 1', acctId)
        .one();
      if (!canViewAccountType(permissions, acct.type)) {
        throw new DomainError('FORBIDDEN', 'Purchase access denied', 403);
      }
      touchedAccounts.push(acct);
    }

    if (purchase.version !== input.expectedVersion) {
      throw new DomainError('VERSION_CONFLICT', 'Purchase was modified concurrently', 409);
    }
    if (purchase.status === 'VOIDED') {
      throw new DomainError('ALREADY_VOIDED', 'Purchase has already been voided', 409);
    }
    assertPeriodOpenTx(ctx.sql, purchase.business_date, 'void purchase');
    touchTenantWriteTx(ctx.sql, new Date().toISOString());

    // Guard 1: No purchase returns may exist
    const retCount = ctx.sql
      .exec<{ c: number }>('SELECT COUNT(*) AS c FROM purchase_returns WHERE purchase_id = ?', purchaseId)
      .one().c;
    if (retCount > 0) {
      throw new DomainError('PURCHASE_HAS_RETURNS', 'Cannot void a purchase that has purchase returns', 409);
    }

    // Guard 2: No active posted supplier payments may allocate to this purchase
    const activeSuppPays = ctx.sql
      .exec<{ allocations_json: string }>(
        `SELECT allocations_json FROM supplier_payments
         WHERE supplier_party_id = ? AND status = 'POSTED' AND allocations_json != '[]'`,
        purchase.supplier_party_id,
      )
      .toArray();
    for (const sp of activeSuppPays) {
      const allocs = JSON.parse(sp.allocations_json || '[]') as Array<{ purchaseId?: string; amountMinor?: number }>;
      if (allocs.some((a) => a.purchaseId === purchaseId && (a.amountMinor ?? 0) > 0)) {
        throw new DomainError(
          'PURCHASE_HAS_PAYMENTS',
          'Void linked supplier payments before voiding this purchase',
          409,
        );
      }
    }

    // Guard 3: No added-later landed costs
    const laterLcCount = ctx.sql
      .exec<{ c: number }>(
        'SELECT COUNT(*) AS c FROM purchase_landed_costs WHERE purchase_id = ? AND added_later = 1',
        purchaseId,
      )
      .one().c;
    if (laterLcCount > 0) {
      throw new DomainError(
        'PURCHASE_HAS_LATER_LANDED_COSTS',
        'Cannot void a purchase that has added-later landed cost entries',
        409,
      );
    }

    // Guard 4: Every lot created by this purchase must be completely unconsumed, AND if any line settled
    // a negative-stock deficit, no other open owned stock lots may exist for that product (P0-1)
    const lines = ctx.sql
      .exec<{
        id: string;
        product_id: string;
        product_name: string;
        qty_milli: number;
        deficit_settled_milli: number;
        actual_unit_cost_subminor: number;
        lot_id: string;
      }>(
        `SELECT id, product_id, product_name, qty_milli, deficit_settled_milli, actual_unit_cost_subminor, lot_id
         FROM purchase_lines WHERE purchase_id = ? ORDER BY line_index ASC`,
        purchaseId,
      )
      .toArray();

    for (const line of lines) {
      const lot = ctx.sql
        .exec<{ qty_remaining_milli: number }>('SELECT qty_remaining_milli FROM stock_lots WHERE id = ? LIMIT 1', line.lot_id)
        .one();
      const expectedUnconsumed = line.qty_milli - line.deficit_settled_milli;
      if (lot.qty_remaining_milli !== expectedUnconsumed) {
        throw new DomainError(
          'PURCHASE_LOT_CONSUMED',
          `Cannot void purchase because stock from lot of "${line.product_name}" has already been consumed`,
          409,
        );
      }
      if (line.deficit_settled_milli > 0) {
        const otherOpenQty = ctx.sql
          .exec<{ other_qty: number }>(
            `SELECT COALESCE(SUM(qty_remaining_milli), 0) AS other_qty
             FROM stock_lots
             WHERE product_id = ? AND owner_type = 'OWNED' AND status = 'OPEN'
               AND qty_remaining_milli > 0 AND source_id != ?`,
            line.product_id,
            purchaseId,
          )
          .one().other_qty;
        if (otherOpenQty > 0) {
          throw new DomainError(
            'PURCHASE_LOT_CONSUMED',
            `Cannot void deficit-settling purchase for "${line.product_name}" while subsequent open stock lots exist`,
            409,
          );
        }
      }
    }

    const nonAvailSerial = ctx.sql
      .exec<{ serial_no: string; status: string }>(
        "SELECT serial_no, status FROM inventory_units WHERE purchase_id = ? AND status != 'VOID' AND status != 'AVAILABLE' LIMIT 1",
        purchaseId,
      )
      .toArray()[0];
    if (nonAvailSerial) {
      throw new DomainError(
        'PURCHASE_SERIALS_IN_USE',
        `Cannot void purchase because serial "${nonAvailSerial.serial_no}" has status ${nonAvailSerial.status}`,
        409,
      );
    }

    // Enforce MOD-005 cash drawer eligibility on original businessDate for every CASH account touched
    for (const acct of touchedAccounts) {
      assertCashDrawerEligibilityTx(ctx.sql, acct, purchase.business_date);
    }

    const nowIso = new Date().toISOString();
    const defaultLoc = readDefaultLocation(ctx.sql);

    // Reverse stock & close lots
    for (const line of lines) {
      ctx.sql.exec(
        "UPDATE stock_lots SET qty_remaining_milli = 0, status = 'CLOSED', updated_at = ? WHERE id = ?",
        nowIso,
        line.lot_id,
      );
      ctx.sql.exec(
        'UPDATE products SET stock_qty_milli = stock_qty_milli - ?, updated_at = ? WHERE id = ?',
        line.qty_milli,
        nowIso,
        line.product_id,
      );
      ctx.sql.exec(
        `INSERT INTO stock_movements (
           id, product_id, source_type, source_id, qty_delta_milli, unit_cost_subminor,
           created_at, location_id, lot_id, direction, source_number, business_date
         ) VALUES (?, ?, 'PURCHASE_VOID', ?, ?, ?, ?, ?, ?, 'OUT', ?, ?)`,
        generateUlid(),
        line.product_id,
        purchaseId,
        -line.qty_milli,
        line.actual_unit_cost_subminor,
        nowIso,
        defaultLoc.id,
        line.lot_id,
        purchase.number,
        purchase.business_date,
      );
    }

    ctx.sql.exec(
      "UPDATE inventory_units SET status = 'VOID', updated_at = ? WHERE purchase_id = ? AND status = 'AVAILABLE'",
      nowIso,
      purchaseId,
    );

    // Reverse original journal on original businessDate
    let voidJeId: string | null = null;
    if (purchase.journal_entry_id) {
      const origLines = ctx.sql
        .exec<{ account_code: string; amount_signed_minor: number; party_id: string | null; party_role: string | null }>(
          'SELECT account_code, amount_signed_minor, party_id, party_role FROM journal_lines WHERE entry_id = ?',
          purchase.journal_entry_id,
        )
        .toArray();
      if (origLines.length > 0) {
        voidJeId = postBalancedJournalTx(ctx.sql, {
          sourceType: 'PURCHASE_VOID',
          sourceId: purchaseId,
          sourceNumber: purchase.number,
          businessDate: purchase.business_date,
          description: `Void purchase ${purchase.number}: ${input.reason}`,
          reference: purchase.number,
          lines: origLines.map((l) => ({
            accountCode: l.account_code,
            amountSignedMinor: -l.amount_signed_minor,
            partyId: l.party_id,
            partyRole: l.party_role,
          })),
          nowIso,
        });
      }
    }

    ctx.sql.exec(
      `UPDATE purchases
       SET status = 'VOIDED', void_reason = ?, voided_at = ?, void_journal_entry_id = ?,
           due_minor = 0, version = version + 1, updated_at = ?
       WHERE id = ?`,
      input.reason,
      nowIso,
      voidJeId,
      nowIso,
      purchaseId,
    );

    ctx.writeAudit('purchase.voided', purchaseId, actorId, { number: purchase.number, reason: input.reason }, nowIso);

    const updated = ctx.sql.exec<PurchaseRow>('SELECT * FROM purchases WHERE id = ? LIMIT 1', purchaseId).one();
    return hydratePurchaseDetailSnapshot(ctx.sql, updated);
  });

  return projectPurchaseDetail(snapshot, permissions);
}

// ============================================================================
// 6. Purchase Returns (MOD-009)
// ============================================================================

export function readReturnablePurchase(
  ctx: MoneyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  purchaseId: string,
): ReturnablePurchaseDto {
  requirePerm(permissions, 'purchase.return.create');
  requirePerm(permissions, 'inventory.cost.view');
  if (!isUlid(purchaseId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid purchaseId ULID', 400, { field: 'purchaseId' });
  }
  const purchase = ctx.sql
    .exec<PurchaseRow>('SELECT * FROM purchases WHERE id = ? LIMIT 1', purchaseId)
    .toArray()[0];
  if (!purchase) {
    throw new DomainError('NOT_FOUND', 'Purchase not found', 404);
  }
  if (purchase.status !== 'POSTED') {
    throw new DomainError('PURCHASE_VOIDED', 'Voided purchases cannot be returned', 409);
  }

  const lines = ctx.sql
    .exec<{
      id: string;
      product_id: string;
      product_name: string;
      unit_name: string;
      lot_id: string;
      qty_milli: number;
      line_total_minor: number;
      discount_share_minor: number;
      qty_remaining_milli: number;
      actual_unit_cost_subminor: number;
    }>(
      `SELECT pl.id, pl.product_id, pl.product_name, pl.unit_name, pl.lot_id,
              pl.qty_milli, pl.line_total_minor, pl.discount_share_minor,
              sl.qty_remaining_milli, sl.actual_unit_cost_subminor
       FROM purchase_lines pl
       JOIN stock_lots sl ON sl.id = pl.lot_id
       WHERE pl.purchase_id = ?
       ORDER BY pl.line_index ASC, pl.id ASC`,
      purchaseId,
    )
    .toArray();

  const returnableLines: ReturnablePurchaseLineDto[] = lines.map((l) => {
    const prior = ctx.sql
      .exec<{ qty: number; val: number; cost: number }>(
        `SELECT COALESCE(SUM(qty_milli), 0) AS qty,
                COALESCE(SUM(value_minor), 0) AS val,
                COALESCE(SUM(cost_minor), 0) AS cost
         FROM purchase_return_lines
         WHERE purchase_line_id = ?`,
        l.id,
      )
      .one();

    const billedNetMinor = Math.max(0, l.line_total_minor - l.discount_share_minor);
    const qtyReturnable = Math.max(0, l.qty_milli - prior.qty);

    return {
      purchaseLineId: l.id,
      productId: l.product_id,
      productName: l.product_name,
      unitName: l.unit_name,
      lotId: l.lot_id,
      qtyReceived: l.qty_milli,
      qtyReturned: prior.qty,
      valueReturnedMinor: prior.val,
      costReturnedMinor: prior.cost,
      qtyReturnable,
      qtyRemainingInLot: l.qty_remaining_milli,
      billedNetMinor,
      actualUnitCost: l.actual_unit_cost_subminor,
    };
  });

  return {
    purchaseId: purchase.id,
    number: purchase.number,
    businessDate: purchase.business_date,
    supplierName: purchase.supplier_name,
    supplierPartyId: purchase.supplier_party_id,
    grandTotalMinor: purchase.grand_total_minor,
    outstandingMinor: purchase.due_minor,
    lines: returnableLines,
  };
}

interface PurchaseReturnRow {
  [key: string]: SqlStorageValue;
  id: string;
  number: string;
  purchase_id: string;
  purchase_number: string;
  supplier_party_id: string;
  supplier_name: string;
  business_date: string;
  reason: PurchaseReturnReason;
  note: string | null;
  return_value_minor: number;
  received_minor: number;
  credit_minor: number;
  receipt_account_code: string | null;
  receipt_account_name: string | null;
  created_at: string;
}

function hydratePurchaseReturn(
  sql: SqlStorage,
  row: PurchaseReturnRow,
  permissions: ReadonlySet<PermissionCode>,
): PurchaseReturnDto {
  const lineRows = sql
    .exec<{
      id: string;
      purchase_line_id: string;
      product_id: string;
      product_name: string;
      unit_name: string;
      qty_milli: number;
      value_minor: number;
    }>(
      `SELECT id, purchase_line_id, product_id, product_name, unit_name, qty_milli, value_minor
       FROM purchase_return_lines
       WHERE purchase_return_id = ?
       ORDER BY id ASC`,
      row.id,
    )
    .toArray();

  const canSeeReceiptAccount =
    row.receipt_account_code === null ||
    canViewAccountType(permissions, accountTypeFromWireCode(row.receipt_account_code));

  return {
    id: row.id,
    number: row.number,
    purchaseId: row.purchase_id,
    purchaseNumber: row.purchase_number,
    supplierPartyId: row.supplier_party_id,
    supplierName: row.supplier_name,
    businessDate: row.business_date,
    reason: row.reason,
    note: row.note,
    returnValueMinor: row.return_value_minor,
    receivedMinor: row.received_minor,
    creditMinor: row.credit_minor,
    receiptAccountCode: canSeeReceiptAccount ? row.receipt_account_code : null,
    receiptAccountName: canSeeReceiptAccount ? row.receipt_account_name : null,
    lines: lineRows.map((l) => ({
      id: l.id,
      purchaseLineId: l.purchase_line_id,
      productId: l.product_id,
      productName: l.product_name,
      unitName: l.unit_name,
      qty: l.qty_milli,
      valueMinor: l.value_minor,
    })),
    createdAt: row.created_at,
  };
}

export async function postPurchaseReturnTx(
  ctx: MoneyStoreContext,
  actorId: string,
  permissions: ReadonlySet<PermissionCode>,
  idempotencyHeader: string | null,
  rawBody: unknown,
): Promise<PurchaseReturnDto> {
  requirePerm(permissions, 'purchase.return.create');
  requirePerm(permissions, 'inventory.cost.view');
  const opId = resolveOperationId(idempotencyHeader, null);
  const input = validatePurchaseReturnCreateInput(rawBody);

  // Enforce receipt account visibility BEFORE DB lookups or replay
  if (input.receiptAccountParsed) {
    requirePrefixViewPerm(permissions, input.receiptAccountParsed.prefix);
  }

  const scopedKey = `purchase_ret:${opId}`;
  const reqHash = await sha256Hex(JSON.stringify(input));

  return ctx.transactionSync(() => {
    const replay = readIdempotencyHit<PurchaseReturnDto>(ctx.sql, scopedKey, reqHash);
    if (replay) return replay;

    const purchase = ctx.sql
      .exec<PurchaseRow>('SELECT * FROM purchases WHERE id = ? LIMIT 1', input.purchaseId)
      .toArray()[0];
    if (!purchase) {
      throw new DomainError('NOT_FOUND', 'Purchase not found', 404, { field: 'purchaseId' });
    }
    if (purchase.status !== 'POSTED') {
      throw new DomainError('PURCHASE_VOIDED', 'Cannot return items from a voided purchase', 409);
    }

    const businessDate = input.businessDate ?? readTenantBusinessDate(ctx.sql);
    const nowIso = new Date().toISOString();
    assertPeriodOpenTx(ctx.sql, businessDate, 'post purchase return');
    touchTenantWriteTx(ctx.sql, nowIso);
    const defaultLoc = readDefaultLocation(ctx.sql);

    let receiptAccount: MoneyAccountRow | null = null;
    let receiptWireCode: string | null = null;
    if (input.receivedMinor > 0 && input.receiptAccountParsed) {
      receiptAccount = resolveMoneyAccountByCode(ctx.sql, permissions, input.receiptAccountParsed, 'receiptAccountCode');
      assertCashDrawerEligibilityTx(ctx.sql, receiptAccount, businessDate);
      receiptWireCode = canonicalWireAccountCode(receiptAccount.id, receiptAccount.type);
    }

    interface PreparedReturnLine {
      id: string;
      purchaseLineId: string;
      productId: string;
      productName: string;
      unitName: string;
      lotId: string;
      qtyMilli: number;
      valueMinor: number;
      costMinor: number;
      lotUnitCostSubminor: number;
      lotRemainingAfter: number;
      serialIdsToReturn: string[];
    }

    const preparedLines: PreparedReturnLine[] = [];
    let returnValueMinor = 0;
    let returnCostMinor = 0;

    for (let i = 0; i < input.lines.length; i += 1) {
      const reqLine = input.lines[i];
      const pl = ctx.sql
        .exec<{
          id: string;
          product_id: string;
          product_name: string;
          unit_name: string;
          lot_id: string;
          qty_milli: number;
          line_total_minor: number;
          discount_share_minor: number;
        }>(
          `SELECT id, product_id, product_name, unit_name, lot_id, qty_milli, line_total_minor, discount_share_minor
           FROM purchase_lines
           WHERE id = ? AND purchase_id = ? LIMIT 1`,
          reqLine.purchaseLineId,
          purchase.id,
        )
        .toArray()[0];

      if (!pl) {
        throw new DomainError(
          'VALIDATION_ERROR',
          `purchaseLineId ${reqLine.purchaseLineId} does not belong to purchase ${purchase.id}`,
          400,
          { field: `lines[${i}].purchaseLineId` },
        );
      }

      const prior = ctx.sql
        .exec<{ qty: number; val: number; cost: number }>(
          `SELECT COALESCE(SUM(qty_milli), 0) AS qty,
                  COALESCE(SUM(value_minor), 0) AS val,
                  COALESCE(SUM(cost_minor), 0) AS cost
           FROM purchase_return_lines
           WHERE purchase_line_id = ?`,
          pl.id,
        )
        .one();

      const qtyReturnable = Math.max(0, pl.qty_milli - prior.qty);
      if (reqLine.qtyMilli > qtyReturnable) {
        throw new DomainError(
          'RETURN_QTY_EXCEEDS_PURCHASED',
          `Return quantity (${reqLine.qtyMilli}) exceeds returnable quantity (${qtyReturnable}) for "${pl.product_name}"`,
          409,
          { field: `lines[${i}].qty` },
        );
      }

      const lot = ctx.sql
        .exec<{
          qty_remaining_milli: number;
          actual_unit_cost_subminor: number;
          landed_cost_total_minor: number;
        }>(
          'SELECT qty_remaining_milli, actual_unit_cost_subminor, landed_cost_total_minor FROM stock_lots WHERE id = ? LIMIT 1',
          pl.lot_id,
        )
        .one();

      if (reqLine.qtyMilli > lot.qty_remaining_milli) {
        throw new DomainError(
          'RETURN_QTY_EXCEEDS_LOT_STOCK',
          `Return quantity (${reqLine.qtyMilli}) exceeds remaining stock in lot (${lot.qty_remaining_milli}) for "${pl.product_name}"`,
          409,
          { field: `lines[${i}].qty` },
        );
      }

      const lotRemainingAfter = lot.qty_remaining_milli - reqLine.qtyMilli;
      const availableUnits = ctx.sql
        .exec<{ id: string }>(
          "SELECT id FROM inventory_units WHERE purchase_line_id = ? AND lot_id = ? AND status = 'AVAILABLE' ORDER BY id ASC",
          pl.id,
          pl.lot_id,
        )
        .toArray();
      const availableSet = new Set(availableUnits.map((u) => u.id));
      let serialIdsToReturn: string[] = [];

      if (reqLine.serialUnitIds.length > 0) {
        if (reqLine.qtyMilli % 1000 !== 0) {
          throw new DomainError(
            'NON_INTEGER_SERIAL_QTY',
            `Return quantity (${reqLine.qtyMilli / 1000}) for "${pl.product_name}" must be a whole integer when specifying serials`,
            400,
            { field: `lines[${i}].qty` },
          );
        }
        const expectedCount = Math.floor(reqLine.qtyMilli / 1000);
        if (reqLine.serialUnitIds.length !== expectedCount) {
          throw new DomainError(
            'SERIAL_COUNT_MISMATCH',
            `Expected ${expectedCount} serialUnitIds for "${pl.product_name}", got ${reqLine.serialUnitIds.length}`,
            400,
            { field: `lines[${i}].serialUnitIds` },
          );
        }
        for (const uid of reqLine.serialUnitIds) {
          if (!availableSet.has(uid)) {
            throw new DomainError(
              'SERIAL_UNIT_UNAVAILABLE',
              `Serial unit ${uid} is not AVAILABLE on purchase line ${pl.id}`,
              409,
              { field: `lines[${i}].serialUnitIds` },
            );
          }
        }
        serialIdsToReturn = reqLine.serialUnitIds;
      } else if (availableUnits.length * 1000 > lotRemainingAfter) {
        if (
          reqLine.qtyMilli % 1000 === 0 &&
          availableUnits.length === Math.floor(reqLine.qtyMilli / 1000) &&
          lotRemainingAfter === 0
        ) {
          serialIdsToReturn = availableUnits.map((u) => u.id);
        } else {
          throw new DomainError(
            'SERIAL_UNITS_REQUIRED_FOR_RETURN',
            `Select exact serialUnitIds to return recorded serial units of "${pl.product_name}"`,
            400,
            { field: `lines[${i}].serialUnitIds` },
          );
        }
      }

      const billedNetMinor = Math.max(0, pl.line_total_minor - pl.discount_share_minor);
      const remainingBilledValue = Math.max(0, billedNetMinor - prior.val);
      const valueMinor =
        reqLine.qtyMilli === qtyReturnable
          ? remainingBilledValue
          : Math.min(
              remainingBilledValue,
              roundHalfUpDiv(BigInt(billedNetMinor) * BigInt(reqLine.qtyMilli), BigInt(pl.qty_milli)),
            );

      // Final-lot cost plug (P2-1): avoid +/- 1 poisha rounding residue when clearing the last remaining qty of an unconsumed lot
      const totalLotInventoryCostMinor = billedNetMinor + lot.landed_cost_total_minor;
      const costMinor =
        reqLine.qtyMilli === qtyReturnable && reqLine.qtyMilli === lot.qty_remaining_milli
          ? Math.max(0, totalLotInventoryCostMinor - prior.cost)
          : roundHalfUpDiv(BigInt(reqLine.qtyMilli) * BigInt(lot.actual_unit_cost_subminor), 100_000n);

      returnValueMinor = assertSafeMoneyTotal(returnValueMinor + valueMinor, 'returnValueMinor');
      returnCostMinor = assertSafeMoneyTotal(returnCostMinor + costMinor, 'returnCostMinor');

      preparedLines.push({
        id: generateUlid(),
        purchaseLineId: pl.id,
        productId: pl.product_id,
        productName: pl.product_name,
        unitName: pl.unit_name,
        lotId: pl.lot_id,
        qtyMilli: reqLine.qtyMilli,
        valueMinor,
        costMinor,
        lotUnitCostSubminor: lot.actual_unit_cost_subminor,
        lotRemainingAfter,
        serialIdsToReturn,
      });
    }

    if (input.receivedMinor > returnValueMinor) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `receivedMinor (${input.receivedMinor}) cannot exceed returnValueMinor (${returnValueMinor})`,
        400,
        { field: 'receivedMinor' },
      );
    }

    const creditMinor = returnValueMinor - input.receivedMinor;
    const dueSettledMinor = Math.min(creditMinor, purchase.due_minor);

    // Cap GL AP debit by live supplier AP liability so AP never flips to a positive debit balance (P1-3)
    const apSigned = ctx.sql
      .exec<{ s: number }>(
        "SELECT COALESCE(SUM(amount_signed_minor), 0) AS s FROM journal_lines WHERE party_id = ? AND account_code = 'AP'",
        purchase.supplier_party_id,
      )
      .one().s;
    const apPayableMinor = Math.max(0, -apSigned);
    const glApSettledMinor = Math.min(dueSettledMinor, apPayableMinor);
    const glAdvanceCreatedMinor = creditMinor - glApSettledMinor;

    const returnId = generateUlid();
    const returnNumber = nextSequence(ctx.sql, 'pr_seq', 'PR');
    const actorName = readActorDisplayName(ctx.sql, actorId);

    // Balanced GL:
    // DR Receipt Account (+receivedMinor) + DR AP (+glApSettledMinor) + DR SUPPLIER_ADVANCE (+glAdvanceCreatedMinor)
    // CR INVENTORY (-returnCostMinor) + DR/CR INVENTORY_ADJUSTMENT (+(returnCostMinor - returnValueMinor))
    const glLines: JournalLineSpec[] = [];
    if (input.receivedMinor > 0 && receiptAccount) {
      glLines.push({ accountCode: receiptAccount.gl_account_code, amountSignedMinor: input.receivedMinor });
    }
    if (glApSettledMinor > 0) {
      glLines.push({
        accountCode: 'AP',
        amountSignedMinor: glApSettledMinor,
        partyId: purchase.supplier_party_id,
        partyRole: 'SUPPLIER',
      });
    }
    if (glAdvanceCreatedMinor > 0) {
      glLines.push({
        accountCode: 'SUPPLIER_ADVANCE',
        amountSignedMinor: glAdvanceCreatedMinor,
        partyId: purchase.supplier_party_id,
        partyRole: 'SUPPLIER',
      });
    }
    if (returnCostMinor > 0) {
      glLines.push({ accountCode: 'INVENTORY', amountSignedMinor: -returnCostMinor });
    }
    const costDeltaMinor = returnCostMinor - returnValueMinor;
    if (costDeltaMinor !== 0) {
      glLines.push({ accountCode: 'INVENTORY_ADJUSTMENT', amountSignedMinor: costDeltaMinor });
    }

    const jeId =
      glLines.length > 0
        ? postBalancedJournalTx(ctx.sql, {
            sourceType: 'PURCHASE_RETURN',
            sourceId: returnId,
            sourceNumber: returnNumber,
            businessDate,
            description: `Purchase return ${returnNumber} against ${purchase.number}`,
            reference: purchase.number,
            lines: glLines,
            nowIso,
          })
        : null;

    ctx.sql.exec(
      `INSERT INTO purchase_returns (
         id, number, purchase_id, purchase_number, supplier_party_id, supplier_name,
         business_date, reason, note, return_value_minor, return_cost_minor,
         received_minor, credit_minor, due_settled_minor, advance_created_minor,
         receipt_account_id, receipt_account_code, receipt_account_name,
         journal_entry_id, created_by_id, created_by_name, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      returnId,
      returnNumber,
      purchase.id,
      purchase.number,
      purchase.supplier_party_id,
      purchase.supplier_name,
      businessDate,
      input.reason,
      input.note,
      returnValueMinor,
      returnCostMinor,
      input.receivedMinor,
      creditMinor,
      dueSettledMinor,
      glAdvanceCreatedMinor,
      receiptAccount ? receiptAccount.id : null,
      receiptWireCode,
      receiptAccount ? receiptAccount.name : null,
      jeId,
      actorId,
      actorName,
      nowIso,
    );

    for (const line of preparedLines) {
      ctx.sql.exec(
        `INSERT INTO purchase_return_lines (
           id, purchase_return_id, purchase_line_id, product_id, product_name,
           unit_name, lot_id, qty_milli, value_minor, cost_minor, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        line.id,
        returnId,
        line.purchaseLineId,
        line.productId,
        line.productName,
        line.unitName,
        line.lotId,
        line.qtyMilli,
        line.valueMinor,
        line.costMinor,
        nowIso,
      );

      ctx.sql.exec(
        `UPDATE stock_lots
         SET qty_remaining_milli = ?, status = ?, updated_at = ?
         WHERE id = ?`,
        line.lotRemainingAfter,
        line.lotRemainingAfter === 0 ? 'CLOSED' : 'OPEN',
        nowIso,
        line.lotId,
      );

      ctx.sql.exec(
        'UPDATE products SET stock_qty_milli = stock_qty_milli - ?, updated_at = ? WHERE id = ?',
        line.qtyMilli,
        nowIso,
        line.productId,
      );

      ctx.sql.exec(
        `INSERT INTO stock_movements (
           id, product_id, source_type, source_id, qty_delta_milli, unit_cost_subminor,
           created_at, location_id, lot_id, direction, source_number, business_date
         ) VALUES (?, ?, 'PURCHASE_RETURN', ?, ?, ?, ?, ?, ?, 'OUT', ?, ?)`,
        generateUlid(),
        line.productId,
        returnId,
        -line.qtyMilli,
        line.lotUnitCostSubminor,
        nowIso,
        defaultLoc.id,
        line.lotId,
        returnNumber,
        businessDate,
      );

      for (const uid of line.serialIdsToReturn) {
        ctx.sql.exec(
          "UPDATE inventory_units SET status = 'RETURNED', updated_at = ? WHERE id = ? AND status = 'AVAILABLE'",
          nowIso,
          uid,
        );
      }
    }

    if (dueSettledMinor > 0) {
      ctx.sql.exec(
        'UPDATE purchases SET due_minor = MAX(0, due_minor - ?), updated_at = ? WHERE id = ?',
        dueSettledMinor,
        nowIso,
        purchase.id,
      );
    }

    const inserted = ctx.sql
      .exec<PurchaseReturnRow>('SELECT * FROM purchase_returns WHERE id = ? LIMIT 1', returnId)
      .one();
    const dto = hydratePurchaseReturn(ctx.sql, inserted, permissions);

    saveIdempotency(ctx.sql, scopedKey, reqHash, 201, dto, nowIso);
    ctx.writeAudit(
      'purchase.return.posted',
      returnId,
      actorId,
      {
        number: returnNumber,
        purchaseId: purchase.id,
        returnValueMinor,
        receivedMinor: input.receivedMinor,
        creditMinor,
      },
      nowIso,
    );

    return dto;
  });
}

export function listPurchaseReturns(
  ctx: MoneyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  rawQuery: Record<string, string | undefined>,
): PurchaseReturnHistoryDto {
  if (!hasPerm(permissions, 'purchase.bill.view') && !hasPerm(permissions, 'purchase.return.create')) {
    throw new DomainError('FORBIDDEN', 'Purchase return view permission is required', 403);
  }
  requirePerm(permissions, 'inventory.cost.view');
  const query = validatePurchaseReturnListQuery(rawQuery);
  const all = ctx.sql
    .exec<PurchaseReturnRow>(
      `SELECT id, number, purchase_id, purchase_number, supplier_party_id, supplier_name,
              business_date, reason, note, return_value_minor, received_minor, credit_minor,
              receipt_account_code, receipt_account_name, created_at
       FROM purchase_returns
       ORDER BY business_date DESC, id DESC`,
    )
    .toArray();

  let totalValueMinor = 0;
  let totalReceivedMinor = 0;
  for (const r of all) {
    totalValueMinor += r.return_value_minor;
    totalReceivedMinor += r.received_minor;
  }

  let startIdx = 0;
  if (query.cursor) {
    const idx = all.findIndex((r) => r.id === query.cursor);
    if (idx < 0) {
      throw new DomainError('INVALID_CURSOR', 'Pagination cursor was not found in purchase returns', 400, {
        field: 'cursor',
      });
    }
    startIdx = idx + 1;
  }

  const slice = all.slice(startIdx, startIdx + query.limit);
  const hasMore = startIdx + query.limit < all.length;
  const nextCursor = hasMore && slice.length > 0 ? slice[slice.length - 1].id : null;

  return {
    returns: slice.map((r) => hydratePurchaseReturn(ctx.sql, r, permissions)),
    nextCursor,
    totalValueMinor,
    totalReceivedMinor,
  };
}

export function readPurchaseReturnDetail(
  ctx: MoneyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  returnId: string,
): PurchaseReturnDto {
  if (!hasPerm(permissions, 'purchase.bill.view') && !hasPerm(permissions, 'purchase.return.create')) {
    throw new DomainError('FORBIDDEN', 'Purchase return view permission is required', 403);
  }
  requirePerm(permissions, 'inventory.cost.view');
  if (!isUlid(returnId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid purchaseReturnId ULID', 400, { field: 'id' });
  }
  const row = ctx.sql
    .exec<PurchaseReturnRow>('SELECT * FROM purchase_returns WHERE id = ? LIMIT 1', returnId)
    .toArray()[0];
  if (!row) {
    throw new DomainError('NOT_FOUND', 'Purchase return not found', 404);
  }
  return hydratePurchaseReturn(ctx.sql, row, permissions);
}
