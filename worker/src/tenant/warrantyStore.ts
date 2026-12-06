import { DomainError } from '../http/envelope.ts';
import { roundHalfUpDiv } from '../domain/catalogValidation.ts';
import type { MoneyAccountType } from '../domain/moneyValidation.ts';
import type { PermissionCode } from '../domain/permissions.ts';
import { generateUlid, isUlid } from '../domain/ulid.ts';
import {
  addCalendarMonths,
  isWarrantyLive,
  normalizeSerialNo,
  validateAvailableSerialsQuery,
  validateRecordSerialsInput,
  validateWarrantyClaimCreateInput,
  validateWarrantyClaimMoveInput,
  validateWarrantyListQuery,
  validateWarrantyLookupQuery,
  WARRANTY_NEXT_STATUSES,
  type SerialUnitStatus,
  type WarrantyClaimStatus,
  type WarrantyHandling,
  type WarrantyRoute,
  type WarrantySettlement,
} from '../domain/warrantyValidation.ts';
import { assertPeriodOpenTx, touchTenantWriteTx } from './backupPeriodStore.ts';
import { ensureDefaultLocation } from './catalogStore.ts';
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
} from './moneyStore.ts';

export interface WarrantyStoreContext {
  readonly sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  writeAudit(
    eventType: string,
    sourceId: string,
    actorId: string,
    payload: Record<string, unknown>,
    nowIso: string,
  ): void;
}

export interface SerialUnitDto {
  id: string;
  serialNo: string;
  productId: string;
  displayName: string;
  status: SerialUnitStatus;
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

export interface RecordPurchaseSerialsResultDto {
  purchaseLineId: string;
  purchaseId: string;
  productId: string;
  recorded: number;
  expected: number;
  remaining: number;
  units: SerialUnitDto[];
}

export interface SerialProgressLineDto {
  purchaseLineId: string;
  productId: string;
  displayName: string;
  qty: number;
  recorded: number;
  remaining: number;
  serials: SerialUnitDto[];
}

export interface PurchaseSerialProgressDto {
  purchaseId: string;
  purchaseNumber: string;
  businessDate: string;
  status: 'POSTED' | 'VOIDED';
  lines: SerialProgressLineDto[];
}

export interface AvailableSerialsListDto {
  productId: string;
  items: SerialUnitDto[];
}

export interface WarrantySerialLookupMatchDto {
  inventoryUnitId: string;
  serialNo: string;
  status: SerialUnitStatus;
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
  activeClaimStatus: WarrantyClaimStatus | null;
}

export interface WarrantySaleLineLookupMatchDto {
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
  activeClaimStatus: WarrantyClaimStatus | null;
}

export interface WarrantyLookupResultDto {
  serialMatches: WarrantySerialLookupMatchDto[];
  saleLineMatches: WarrantySaleLineLookupMatchDto[];
}

export interface WarrantyClaimEventDto {
  id: string;
  fromStatus: WarrantyClaimStatus | null;
  toStatus: WarrantyClaimStatus;
  note: string | null;
  meta: Record<string, unknown>;
  actorId: string;
  actorName: string | null;
  createdAt: string;
}

export interface WarrantyClaimListItemDto {
  id: string;
  number: string;
  status: WarrantyClaimStatus;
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
  handling: WarrantyHandling;
  route: WarrantyRoute;
  courierName: string | null;
  supplierRef: string | null;
  expectedDate: string | null;
  settlement: WarrantySettlement | null;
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
  nextStatuses: WarrantyClaimStatus[];
  createdAt: string;
  updatedAt: string;
}

export interface WarrantyClaimDetailDto extends WarrantyClaimListItemDto {
  replacementJournalEntryId: string | null;
  recoveryJournalEntryId: string | null;
  refundJournalEntryId: string | null;
  createdById: string;
  createdByName: string | null;
  events: WarrantyClaimEventDto[];
}

export interface WarrantyClaimListResultDto {
  items: WarrantyClaimListItemDto[];
  nextCursor: string | null;
  summary: {
    totalCount: number;
    openCount: number;
    receivedCount: number;
    sentToSupplierCount: number;
    settledCount: number;
    rejectedCount: number;
    activeLoanerCount: number;
  };
}

interface InventoryUnitJoinedRow {
  [key: string]: SqlStorageValue;
  id: string;
  product_id: string;
  product_name: string;
  serial_no: string;
  serial_no_norm: string;
  status: SerialUnitStatus;
  lot_id: string | null;
  purchase_id: string | null;
  purchase_line_id: string | null;
  supplier_party_id: string | null;
  supplier_name: string | null;
  received_date: string;
  supplier_warranty_end: string | null;
  sale_id: string | null;
  sale_line_id: string | null;
  invoice_number: string | null;
  customer_party_id: string | null;
  customer_name: string | null;
  sold_date: string | null;
  customer_warranty_end: string | null;
  vendor_party_id: string | null;
  vendor_stock_receipt_id: string | null;
  vendor_lot_id: string | null;
  loaned_claim_id: string | null;
  replaced_claim_id: string | null;
}

interface WarrantyClaimRow {
  [key: string]: SqlStorageValue;
  id: string;
  number: string;
  status: WarrantyClaimStatus;
  inventory_unit_id: string | null;
  serial_no: string | null;
  sale_id: string;
  sale_line_id: string | null;
  invoice_number: string;
  product_id: string;
  product_name: string;
  customer_party_id: string | null;
  customer_name: string;
  customer_phone: string | null;
  supplier_party_id: string | null;
  supplier_name: string | null;
  sold_date: string;
  claim_date: string;
  customer_warranty_end: string | null;
  supplier_warranty_end: string | null;
  customer_warranty_valid: number;
  supplier_warranty_valid: number;
  issue_description: string;
  handling: WarrantyHandling;
  route: WarrantyRoute;
  courier_name: string | null;
  supplier_ref: string | null;
  expected_date: string | null;
  settlement: WarrantySettlement | null;
  settlement_note: string | null;
  loaner_unit_id: string | null;
  loaner_serial_no: string | null;
  loaner_returned_at: string | null;
  replacement_unit_id: string | null;
  replacement_serial_no: string | null;
  replacement_lot_id: string | null;
  replacement_cost_minor: number;
  replacement_journal_entry_id: string | null;
  recovery_minor: number;
  recovery_account_id: string | null;
  recovery_account_code: string | null;
  recovery_account_name: string | null;
  recovery_journal_entry_id: string | null;
  refund_minor: number;
  refund_account_id: string | null;
  refund_account_code: string | null;
  refund_account_name: string | null;
  refund_credit_minor: number;
  refund_journal_entry_id: string | null;
  settled_at: string | null;
  version: number;
  created_by_id: string;
  created_by_name: string | null;
  created_at: string;
  updated_at: string;
}

function accountTypeFromWireCode(code: string): MoneyAccountType {
  return code.startsWith('CASH:') ? 'CASH' : 'BANK';
}

function canViewAccountType(permissions: ReadonlySet<PermissionCode>, type: MoneyAccountType): boolean {
  if (permissions.has('money.account.manage')) return true;
  if (type === 'CASH') return permissions.has('cash.account.view');
  return permissions.has('bank.account.view');
}

function canSeeWireAccountCode(permissions: ReadonlySet<PermissionCode>, code: string | null): boolean {
  if (!code) return true;
  return canViewAccountType(permissions, accountTypeFromWireCode(code));
}

function mapSerialUnitDto(row: InventoryUnitJoinedRow, todayDate: string): SerialUnitDto {
  return {
    id: row.id,
    serialNo: row.serial_no,
    productId: row.product_id,
    displayName: row.product_name,
    status: row.status,
    receivedDate: row.received_date,
    soldDate: row.sold_date,
    supplierName: row.supplier_name,
    vendorPartyId: row.vendor_party_id,
    vendorStockReceiptId: row.vendor_stock_receipt_id,
    vendorLotId: row.vendor_lot_id,
    customerName: row.customer_name,
    invoiceNumber: row.invoice_number,
    customerWarrantyEnd: row.customer_warranty_end,
    supplierWarrantyEnd: row.supplier_warranty_end,
    customerWarrantyLive: isWarrantyLive(row.customer_warranty_end, todayDate),
    supplierWarrantyLive: isWarrantyLive(row.supplier_warranty_end, todayDate),
    purchaseId: row.purchase_id,
    purchaseLineId: row.purchase_line_id,
    lotId: row.lot_id,
    saleId: row.sale_id,
    saleLineId: row.sale_line_id,
    loanedClaimId: row.loaned_claim_id,
    replacedClaimId: row.replaced_claim_id,
  };
}

function mapWarrantyClaimItemUnredacted(row: WarrantyClaimRow, todayDate: string): WarrantyClaimListItemDto {
  return {
    id: row.id,
    number: row.number,
    status: row.status,
    inventoryUnitId: row.inventory_unit_id,
    serialNo: row.serial_no,
    saleId: row.sale_id,
    saleLineId: row.sale_line_id,
    invoiceNumber: row.invoice_number,
    productId: row.product_id,
    productName: row.product_name,
    customerPartyId: row.customer_party_id,
    customerName: row.customer_name,
    customerPhone: row.customer_phone,
    supplierPartyId: row.supplier_party_id,
    supplierName: row.supplier_name,
    soldDate: row.sold_date,
    claimDate: row.claim_date,
    customerWarrantyEnd: row.customer_warranty_end,
    supplierWarrantyEnd: row.supplier_warranty_end,
    customerWarrantyValid: row.customer_warranty_valid === 1,
    supplierWarrantyValid: row.supplier_warranty_valid === 1,
    customerWarrantyLive: isWarrantyLive(row.customer_warranty_end, todayDate),
    supplierWarrantyLive: isWarrantyLive(row.supplier_warranty_end, todayDate),
    issueDescription: row.issue_description,
    handling: row.handling,
    route: row.route,
    courierName: row.courier_name,
    supplierRef: row.supplier_ref,
    expectedDate: row.expected_date,
    settlement: row.settlement,
    settlementNote: row.settlement_note,
    loanerUnitId: row.loaner_unit_id,
    loanerSerialNo: row.loaner_serial_no,
    loanerReturnedAt: row.loaner_returned_at,
    replacementUnitId: row.replacement_unit_id,
    replacementSerialNo: row.replacement_serial_no,
    replacementLotId: row.replacement_lot_id,
    replacementCostMinor: row.replacement_cost_minor,
    recoveryMinor: row.recovery_minor,
    recoveryAccountCode: row.recovery_account_code,
    recoveryAccountName: row.recovery_account_name,
    refundMinor: row.refund_minor,
    refundAccountCode: row.refund_account_code,
    refundAccountName: row.refund_account_name,
    refundCreditMinor: row.refund_credit_minor,
    settledAt: row.settled_at,
    version: row.version,
    nextStatuses: [...WARRANTY_NEXT_STATUSES[row.status]],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function projectWarrantyClaimItem(
  dto: WarrantyClaimListItemDto,
  permissions: ReadonlySet<PermissionCode>,
): WarrantyClaimListItemDto {
  const canViewPhone = permissions.has('party.customer.view');
  const canViewCost = permissions.has('inventory.cost.view');
  const canSeeRecoveryAcct = canSeeWireAccountCode(permissions, dto.recoveryAccountCode);
  const canSeeRefundAcct = canSeeWireAccountCode(permissions, dto.refundAccountCode);
  return {
    ...dto,
    customerPhone: canViewPhone ? dto.customerPhone : null,
    replacementCostMinor: canViewCost ? dto.replacementCostMinor : null,
    recoveryAccountCode: canSeeRecoveryAcct ? dto.recoveryAccountCode : null,
    recoveryAccountName: canSeeRecoveryAcct ? dto.recoveryAccountName : null,
    refundAccountCode: canSeeRefundAcct ? dto.refundAccountCode : null,
    refundAccountName: canSeeRefundAcct ? dto.refundAccountName : null,
  };
}

function projectWarrantyClaimDetail(
  dto: WarrantyClaimDetailDto,
  permissions: ReadonlySet<PermissionCode>,
): WarrantyClaimDetailDto {
  const projectedBase = projectWarrantyClaimItem(dto, permissions);
  const redactedEvents = dto.events.map((ev) => {
    const nextMeta = { ...ev.meta };
    const recCode = typeof nextMeta.recoveryAccountCode === 'string' ? nextMeta.recoveryAccountCode : null;
    if (recCode && !canSeeWireAccountCode(permissions, recCode)) {
      delete nextMeta.recoveryAccountCode;
    }
    const refCode = typeof nextMeta.refundAccountCode === 'string' ? nextMeta.refundAccountCode : null;
    if (refCode && !canSeeWireAccountCode(permissions, refCode)) {
      delete nextMeta.refundAccountCode;
    }
    return {
      ...ev,
      meta: nextMeta,
    };
  });
  return {
    ...dto,
    ...projectedBase,
    events: redactedEvents,
  };
}

function hydrateWarrantyClaimDetailUnredacted(
  sql: SqlStorage,
  claimId: string,
  todayDate: string,
): WarrantyClaimDetailDto {
  const row = sql.exec<WarrantyClaimRow>('SELECT * FROM warranty_claims WHERE id = ? LIMIT 1', claimId).one();
  const events = sql
    .exec<{
      id: string;
      from_status: WarrantyClaimStatus | null;
      to_status: WarrantyClaimStatus;
      note: string | null;
      meta_json: string;
      actor_id: string;
      actor_name: string | null;
      created_at: string;
    }>(
      `SELECT id, from_status, to_status, note, meta_json, actor_id, actor_name, created_at
       FROM warranty_claim_events
       WHERE claim_id = ?
       ORDER BY created_at ASC, id ASC`,
      claimId,
    )
    .toArray()
    .map((e) => {
      let meta: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(e.meta_json || '{}');
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          meta = parsed as Record<string, unknown>;
        }
      } catch {
        meta = {};
      }
      return {
        id: e.id,
        fromStatus: e.from_status,
        toStatus: e.to_status,
        note: e.note,
        meta,
        actorId: e.actor_id,
        actorName: e.actor_name,
        createdAt: e.created_at,
      };
    });

  return {
    ...mapWarrantyClaimItemUnredacted(row, todayDate),
    replacementJournalEntryId: row.replacement_journal_entry_id,
    recoveryJournalEntryId: row.recovery_journal_entry_id,
    refundJournalEntryId: row.refund_journal_entry_id,
    createdById: row.created_by_id,
    createdByName: row.created_by_name,
    events,
  };
}

function assertActiveSupplierParty(
  sql: SqlStorage,
  partyId: string,
  field = 'supplierPartyId',
): { id: string; name: string } {
  const party = sql
    .exec<{ id: string; name: string; status: string }>(
      `SELECT p.id, p.name, p.status
       FROM parties p
       JOIN party_roles pr ON pr.party_id = p.id AND pr.role = 'SUPPLIER'
       WHERE p.id = ? LIMIT 1`,
      partyId,
    )
    .toArray()[0];
  if (!party) {
    throw new DomainError('NOT_FOUND', `Supplier ${partyId} not found`, 404, { field });
  }
  if (party.status !== 'ACTIVE') {
    throw new DomainError('PARTY_INACTIVE', `Supplier "${party.name}" is inactive`, 409, { field });
  }
  return { id: party.id, name: party.name };
}

function assertPeriodOpen(sql: SqlStorage, businessDate: string, actionLabel: string): void {
  assertPeriodOpenTx(sql, businessDate, actionLabel);
}

// ============================================================================
// 1. POST /api/v1/serials
// ============================================================================

export async function recordPurchaseSerialsTx(
  ctx: WarrantyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  actorId: string,
  idempotencyHeader: string | null,
  rawBody: unknown,
  testHooks?: { failBeforeCommit?: boolean },
): Promise<RecordPurchaseSerialsResultDto> {
  requirePerm(permissions, 'purchase.bill.create');
  const opId = resolveOperationId(idempotencyHeader, null);
  const input = validateRecordSerialsInput(rawBody);

  const scopedKey = `serial_rec:${opId}`;
  const reqHash = await sha256Hex(JSON.stringify(input));

  return ctx.transactionSync(() => {
    const replay = readIdempotencyHit<RecordPurchaseSerialsResultDto>(ctx.sql, scopedKey, reqHash);
    if (replay) return replay;

      const lineRow = ctx.sql
      .exec<{
        line_id: string;
        purchase_id: string;
        product_id: string;
        qty_milli: number;
        deficit_settled_milli: number;
        lot_id: string;
        purchase_number: string;
        purchase_business_date: string;
        purchase_status: 'POSTED' | 'VOIDED';
        supplier_party_id: string;
        supplier_name: string;
        product_name: string;
        tracks_serial: number;
        supplier_warranty_months: number | null;
      }>(
        `SELECT pl.id AS line_id, pl.purchase_id, pl.product_id, pl.qty_milli, pl.deficit_settled_milli, pl.lot_id,
                p.number AS purchase_number, p.business_date AS purchase_business_date,
                p.status AS purchase_status, p.supplier_party_id, p.supplier_name,
                prod.name AS product_name, prod.tracks_serial, prod.supplier_warranty_months
         FROM purchase_lines pl
         JOIN purchases p ON p.id = pl.purchase_id
         JOIN products prod ON prod.id = pl.product_id
         WHERE pl.id = ? LIMIT 1`,
        input.purchaseLineId,
      )
      .toArray()[0];

    if (!lineRow) {
      throw new DomainError('NOT_FOUND', `Purchase line ${input.purchaseLineId} not found`, 404, {
        field: 'purchaseLineId',
      });
    }
    if (lineRow.purchase_status !== 'POSTED') {
      throw new DomainError(
        'PURCHASE_VOIDED',
        `Cannot record serials on voided purchase ${lineRow.purchase_number}`,
        409,
      );
    }
    if (lineRow.tracks_serial !== 1) {
      throw new DomainError(
        'PRODUCT_NOT_SERIALIZED',
        `Product "${lineRow.product_name}" does not track serial numbers`,
        409,
        { productId: lineRow.product_id },
      );
    }
    if (lineRow.qty_milli % 1000 !== 0) {
      throw new DomainError(
        'NON_INTEGER_SERIAL_QTY',
        `Purchase line quantity (${lineRow.qty_milli / 1000}) must be a whole integer to record serials`,
        409,
      );
    }

    const returnedMilli = ctx.sql
      .exec<{ q: number }>(
        'SELECT COALESCE(SUM(qty_milli), 0) AS q FROM purchase_return_lines WHERE purchase_line_id = ?',
        lineRow.line_id,
      )
      .one().q;
    const purchaseReturnedSerialUnits = Math.min(
      Math.floor(returnedMilli / 1000),
      ctx.sql
        .exec<{ c: number }>(
          "SELECT COUNT(*) AS c FROM inventory_units WHERE purchase_line_id = ? AND status = 'RETURNED' AND sale_id IS NULL",
          lineRow.line_id,
        )
        .one().c,
    );
    const effectiveQtyMilli = Math.max(0, lineRow.qty_milli - lineRow.deficit_settled_milli - returnedMilli);
    const expected = Math.max(0, Math.floor(effectiveQtyMilli / 1000) + purchaseReturnedSerialUnits);
    const existingCount = ctx.sql
      .exec<{ c: number }>(
        "SELECT COUNT(*) AS c FROM inventory_units WHERE purchase_line_id = ? AND status != 'VOID'",
        lineRow.line_id,
      )
      .one().c;

    if (existingCount + input.serials.length > expected) {
      throw new DomainError(
        'SERIAL_COUNT_EXCEEDS_LINE_QTY',
        `Recording ${input.serials.length} serial(s) exceeds remaining line capacity (${expected - existingCount})`,
        409,
        { expected: String(expected), recorded: String(existingCount) },
      );
    }

    const norms = input.serials.map((s) => normalizeSerialNo(s));
    const placeholders = norms.map(() => '?').join(', ');
    const dupRow = ctx.sql
      .exec<{ serial_no: string }>(
        `SELECT serial_no FROM inventory_units
         WHERE product_id = ? AND status != 'VOID' AND serial_no_norm IN (${placeholders})
         LIMIT 1`,
        lineRow.product_id,
        ...norms,
      )
      .toArray()[0];
    if (dupRow) {
      throw new DomainError(
        'DUPLICATE_SERIAL',
        `Serial number "${dupRow.serial_no}" is already registered for "${lineRow.product_name}"`,
        409,
        { serialNo: dupRow.serial_no, productId: lineRow.product_id },
      );
    }

    const nowIso = new Date().toISOString();
    touchTenantWriteTx(ctx.sql, nowIso);
    const todayDate = readTenantBusinessDate(ctx.sql);
    const supplierWarrantyEnd = lineRow.supplier_warranty_months
      ? addCalendarMonths(lineRow.purchase_business_date, lineRow.supplier_warranty_months)
      : null;

    const insertedIds: string[] = [];
    for (let i = 0; i < input.serials.length; i += 1) {
      const serialNo = input.serials[i];
      const serialNorm = norms[i];
      const id = generateUlid();
      insertedIds.push(id);
      ctx.sql.exec(
        `INSERT INTO inventory_units (
           id, product_id, serial_no, serial_no_norm, status, lot_id,
           purchase_id, purchase_line_id, supplier_party_id, supplier_name,
           received_date, supplier_warranty_end,
           sale_id, sale_line_id, invoice_number, customer_party_id, customer_name, sold_date, customer_warranty_end,
           vendor_party_id, vendor_stock_receipt_id, vendor_lot_id,
           loaned_claim_id, replaced_claim_id, created_by_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'AVAILABLE', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?)`,
        id,
        lineRow.product_id,
        serialNo,
        serialNorm,
        lineRow.lot_id,
        lineRow.purchase_id,
        lineRow.line_id,
        lineRow.supplier_party_id,
        lineRow.supplier_name,
        lineRow.purchase_business_date,
        supplierWarrantyEnd,
        actorId,
        nowIso,
        nowIso,
      );
    }

    const idPlaceholders = insertedIds.map(() => '?').join(', ');
    const rows = ctx.sql
      .exec<InventoryUnitJoinedRow>(
        `SELECT iu.*, p.name AS product_name
         FROM inventory_units iu
         JOIN products p ON p.id = iu.product_id
         WHERE iu.id IN (${idPlaceholders})
         ORDER BY iu.id ASC`,
        ...insertedIds,
      )
      .toArray();
    const units = rows.map((r) => mapSerialUnitDto(r, todayDate));
    const totalRecorded = existingCount + units.length;

    const result: RecordPurchaseSerialsResultDto = {
      purchaseLineId: lineRow.line_id,
      purchaseId: lineRow.purchase_id,
      productId: lineRow.product_id,
      recorded: totalRecorded,
      expected,
      remaining: Math.max(0, expected - totalRecorded),
      units,
    };

    saveIdempotency(ctx.sql, scopedKey, reqHash, 201, result, nowIso);
    ctx.writeAudit(
      'serial.recorded',
      lineRow.line_id,
      actorId,
      {
        purchaseId: lineRow.purchase_id,
        purchaseNumber: lineRow.purchase_number,
        purchaseLineId: lineRow.line_id,
        productId: lineRow.product_id,
        addedCount: units.length,
        recorded: totalRecorded,
        expected,
      },
      nowIso,
    );

    if (testHooks?.failBeforeCommit) {
      throw new DomainError('INJECTED_TX_FAILURE', 'Simulated failure before committing serial batch', 500);
    }

    return result;
  });
}

// ============================================================================
// 2. GET /api/v1/serials/progress/:purchaseId
// ============================================================================

export function readPurchaseSerialProgress(
  ctx: WarrantyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  purchaseId: string,
): PurchaseSerialProgressDto {
  requirePerm(permissions, 'purchase.bill.view');
  if (!isUlid(purchaseId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid purchaseId ULID', 400, { field: 'purchaseId' });
  }

  const purchase = ctx.sql
    .exec<{ id: string; number: string; business_date: string; status: 'POSTED' | 'VOIDED' }>(
      'SELECT id, number, business_date, status FROM purchases WHERE id = ? LIMIT 1',
      purchaseId,
    )
    .toArray()[0];

  if (!purchase) {
    throw new DomainError('NOT_FOUND', 'Purchase not found', 404);
  }

  const todayDate = readTenantBusinessDate(ctx.sql);
  const lines = ctx.sql
    .exec<{
      id: string;
      product_id: string;
      product_name: string;
      qty_milli: number;
      deficit_settled_milli: number;
    }>(
      `SELECT pl.id, pl.product_id, pl.product_name, pl.qty_milli, pl.deficit_settled_milli
       FROM purchase_lines pl
       JOIN products p ON p.id = pl.product_id
       WHERE pl.purchase_id = ? AND p.tracks_serial = 1
       ORDER BY pl.line_index ASC, pl.id ASC`,
      purchaseId,
    )
    .toArray();

  const progressLines: SerialProgressLineDto[] = lines.map((line) => {
    const serialRows = ctx.sql
      .exec<InventoryUnitJoinedRow>(
        `SELECT iu.*, p.name AS product_name
         FROM inventory_units iu
         JOIN products p ON p.id = iu.product_id
         WHERE iu.purchase_line_id = ? AND iu.status != 'VOID'
         ORDER BY iu.id ASC`,
        line.id,
      )
      .toArray();
    const returnedMilli = ctx.sql
      .exec<{ q: number }>(
        'SELECT COALESCE(SUM(qty_milli), 0) AS q FROM purchase_return_lines WHERE purchase_line_id = ?',
        line.id,
      )
      .one().q;
    const purchaseReturnedSerialUnits = Math.min(
      Math.floor(returnedMilli / 1000),
      serialRows.filter((r) => r.status === 'RETURNED' && r.sale_id === null).length,
    );
    const effectiveQtyMilli = Math.max(0, line.qty_milli - line.deficit_settled_milli - returnedMilli);
    const qty = Math.max(0, Math.floor(effectiveQtyMilli / 1000) + purchaseReturnedSerialUnits);
    const recorded = serialRows.length;
    return {
      purchaseLineId: line.id,
      productId: line.product_id,
      displayName: line.product_name,
      qty,
      recorded,
      remaining: Math.max(0, qty - recorded),
      serials: serialRows.map((r) => mapSerialUnitDto(r, todayDate)),
    };
  });

  return {
    purchaseId: purchase.id,
    purchaseNumber: purchase.number,
    businessDate: purchase.business_date,
    status: purchase.status,
    lines: progressLines,
  };
}

// ============================================================================
// 3. GET /api/v1/serials/available/:productId
// ============================================================================

export function listAvailableProductSerials(
  ctx: WarrantyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  productId: string,
  rawQuery: Record<string, string | undefined>,
): AvailableSerialsListDto {
  if (!permissions.has('sale.invoice.view') && !permissions.has('inventory.stock.view')) {
    throw new DomainError(
      'FORBIDDEN',
      'Missing required permission: sale.invoice.view or inventory.stock.view',
      403,
    );
  }
  if (!isUlid(productId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid productId ULID', 400, { field: 'productId' });
  }
  const query = validateAvailableSerialsQuery(rawQuery);

  const prod = ctx.sql
    .exec<{ id: string }>('SELECT id FROM products WHERE id = ? AND deleted_at IS NULL LIMIT 1', productId)
    .toArray()[0];
  if (!prod) {
    throw new DomainError('NOT_FOUND', 'Product not found', 404);
  }

  const todayDate = readTenantBusinessDate(ctx.sql);
  const whereParts = ['iu.product_id = ?', "iu.status = 'AVAILABLE'"];
  const params: SqlStorageValue[] = [productId];
  if (query.search) {
    whereParts.push("iu.serial_no_norm LIKE ? ESCAPE '\\'");
    params.push(`%${escapeLike(normalizeSerialNo(query.search))}%`);
  }

  const rows = ctx.sql
    .exec<InventoryUnitJoinedRow>(
      `SELECT iu.*, p.name AS product_name
       FROM inventory_units iu
       JOIN products p ON p.id = iu.product_id
       WHERE ${whereParts.join(' AND ')}
       ORDER BY iu.received_date ASC, iu.id ASC
       LIMIT ?`,
      ...params,
      query.limit,
    )
    .toArray();

  return {
    productId,
    items: rows.map((r) => mapSerialUnitDto(r, todayDate)),
  };
}

// ============================================================================
// 4. GET /api/v1/warranty-claims/lookup
// ============================================================================

export function lookupWarrantyCandidates(
  ctx: WarrantyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  rawQuery: Record<string, string | undefined>,
): WarrantyLookupResultDto {
  requirePerm(permissions, 'sale.invoice.view');
  const query = validateWarrantyLookupQuery(rawQuery);
  const canViewPhone = permissions.has('party.customer.view');

  if (query.phone !== null && !canViewPhone) {
    throw new DomainError('FORBIDDEN', 'Customer phone lookup requires party.customer.view permission', 403, {
      requiredPermission: 'party.customer.view',
    });
  }

  const todayDate = readTenantBusinessDate(ctx.sql);

  const serialWhere = ["iu.status IN ('SOLD', 'IN_WARRANTY', 'REPLACED')", "s.status = 'POSTED'"];
  const serialParams: SqlStorageValue[] = [];
  if (query.serial !== null) {
    serialWhere.push("iu.serial_no_norm LIKE ? ESCAPE '\\'");
    serialParams.push(`%${escapeLike(normalizeSerialNo(query.serial))}%`);
  }
  if (query.invoiceNumber !== null) {
    serialWhere.push("LOWER(s.invoice_no) LIKE ? ESCAPE '\\'");
    serialParams.push(`%${escapeLike(query.invoiceNumber.toLowerCase())}%`);
  }
  if (query.phone !== null) {
    serialWhere.push("LOWER(COALESCE(s.customer_phone, '')) LIKE ? ESCAPE '\\'");
    serialParams.push(`%${escapeLike(query.phone.toLowerCase())}%`);
  }

  const serialRows = ctx.sql
    .exec<{
      id: string;
      serial_no: string;
      status: SerialUnitStatus;
      product_id: string;
      product_name: string;
      sale_id: string;
      sale_line_id: string | null;
      invoice_no: string;
      sold_date: string;
      customer_id: string | null;
      customer_name: string;
      customer_phone: string | null;
      purchase_id: string | null;
      supplier_party_id: string | null;
      supplier_name: string | null;
      customer_warranty_end: string | null;
      supplier_warranty_end: string | null;
      active_claim_id: string | null;
      active_claim_number: string | null;
      active_claim_status: WarrantyClaimStatus | null;
    }>(
      `SELECT iu.id, iu.serial_no, iu.status, iu.product_id, p.name AS product_name,
              iu.sale_id, iu.sale_line_id, s.invoice_no,
              COALESCE(iu.sold_date, s.business_date) AS sold_date,
              s.customer_id, s.customer_name, s.customer_phone,
              iu.purchase_id, iu.supplier_party_id, iu.supplier_name,
              iu.customer_warranty_end, iu.supplier_warranty_end,
              wc.id AS active_claim_id, wc.number AS active_claim_number, wc.status AS active_claim_status
       FROM inventory_units iu
       JOIN products p ON p.id = iu.product_id
       JOIN sales s ON s.id = iu.sale_id
       LEFT JOIN warranty_claims wc
         ON wc.inventory_unit_id = iu.id AND wc.status IN ('RECEIVED', 'SENT_TO_SUPPLIER')
       WHERE ${serialWhere.join(' AND ')}
       ORDER BY COALESCE(iu.sold_date, s.business_date) DESC, iu.id DESC
       LIMIT 50`,
      ...serialParams,
    )
    .toArray();

  const serialMatches: WarrantySerialLookupMatchDto[] = serialRows.map((r) => ({
    inventoryUnitId: r.id,
    serialNo: r.serial_no,
    status: r.status,
    productId: r.product_id,
    displayName: r.product_name,
    saleId: r.sale_id,
    saleLineId: r.sale_line_id,
    invoiceNumber: r.invoice_no,
    soldDate: r.sold_date,
    customerPartyId: r.customer_id,
    customerName: r.customer_name,
    customerPhone: canViewPhone ? r.customer_phone : null,
    purchaseId: r.purchase_id,
    supplierPartyId: r.supplier_party_id,
    supplierName: r.supplier_name,
    customerWarrantyEnd: r.customer_warranty_end,
    supplierWarrantyEnd: r.supplier_warranty_end,
    customerWarrantyLive: isWarrantyLive(r.customer_warranty_end, todayDate),
    supplierWarrantyLive: isWarrantyLive(r.supplier_warranty_end, todayDate),
    activeClaimId: r.active_claim_id,
    activeClaimNumber: r.active_claim_number,
    activeClaimStatus: r.active_claim_status,
  }));

  const saleLineMatches: WarrantySaleLineLookupMatchDto[] = [];
  if (query.invoiceNumber !== null || query.phone !== null) {
    const lineWhere = ["s.status = 'POSTED'", 'sl.tracks_serial = 0'];
    const lineParams: SqlStorageValue[] = [];
    if (query.invoiceNumber !== null) {
      lineWhere.push("LOWER(s.invoice_no) LIKE ? ESCAPE '\\'");
      lineParams.push(`%${escapeLike(query.invoiceNumber.toLowerCase())}%`);
    }
    if (query.phone !== null) {
      lineWhere.push("LOWER(COALESCE(s.customer_phone, '')) LIKE ? ESCAPE '\\'");
      lineParams.push(`%${escapeLike(query.phone.toLowerCase())}%`);
    }

    const lineRows = ctx.sql
      .exec<{
        sale_id: string;
        sale_line_id: string;
        invoice_no: string;
        sold_date: string;
        product_id: string;
        product_name: string;
        qty_milli: number;
        customer_id: string | null;
        customer_name: string;
        customer_phone: string | null;
        warranty_months: number | null;
        usual_supplier_id: string | null;
        supplier_name: string | null;
        active_claim_id: string | null;
        active_claim_number: string | null;
        active_claim_status: WarrantyClaimStatus | null;
      }>(
        `SELECT sl.sale_id, sl.id AS sale_line_id, s.invoice_no, s.business_date AS sold_date,
                sl.product_id, sl.product_name, sl.qty_milli,
                s.customer_id, s.customer_name, s.customer_phone,
                p.warranty_months, p.usual_supplier_id, sp.name AS supplier_name,
                wc.id AS active_claim_id, wc.number AS active_claim_number, wc.status AS active_claim_status
         FROM sale_lines sl
         JOIN sales s ON s.id = sl.sale_id
         JOIN products p ON p.id = sl.product_id
         LEFT JOIN parties sp ON sp.id = p.usual_supplier_id
         LEFT JOIN warranty_claims wc
           ON wc.sale_line_id = sl.id AND wc.inventory_unit_id IS NULL AND wc.status IN ('RECEIVED', 'SENT_TO_SUPPLIER')
         WHERE ${lineWhere.join(' AND ')}
         ORDER BY s.business_date DESC, s.id DESC, sl.line_no ASC
         LIMIT 50`,
        ...lineParams,
      )
      .toArray();

    for (const r of lineRows) {
      const unitCount = ctx.sql
        .exec<{ c: number }>(
          "SELECT COUNT(*) AS c FROM inventory_units WHERE sale_line_id = ? AND status != 'VOID'",
          r.sale_line_id,
        )
        .one().c;
      if (unitCount > 0) continue;

      const returnedQty = ctx.sql
        .exec<{ q: number }>(
          'SELECT COALESCE(SUM(qty_milli), 0) AS q FROM sales_return_lines WHERE sale_line_id = ?',
          r.sale_line_id,
        )
        .one().q;
      const consumedClaimCount = ctx.sql
        .exec<{ c: number }>(
          `SELECT COUNT(*) AS c
           FROM warranty_claims
           WHERE sale_line_id = ?
             AND inventory_unit_id IS NULL
             AND (status IN ('RECEIVED', 'SENT_TO_SUPPLIER') OR (status = 'SETTLED' AND settlement IN ('REPLACE', 'REFUND')))`,
          r.sale_line_id,
        )
        .one().c;
      const netQty = r.qty_milli - returnedQty - consumedClaimCount * 1000;
      if (netQty <= 0) continue;

      const customerWarrantyEnd = r.warranty_months
        ? addCalendarMonths(r.sold_date, r.warranty_months)
        : null;
      saleLineMatches.push({
        saleId: r.sale_id,
        saleLineId: r.sale_line_id,
        invoiceNumber: r.invoice_no,
        soldDate: r.sold_date,
        productId: r.product_id,
        displayName: r.product_name,
        qtySold: netQty,
        customerPartyId: r.customer_id,
        customerName: r.customer_name,
        customerPhone: canViewPhone ? r.customer_phone : null,
        supplierPartyId: r.usual_supplier_id,
        supplierName: r.supplier_name,
        customerWarrantyEnd,
        customerWarrantyLive: isWarrantyLive(customerWarrantyEnd, todayDate),
        activeClaimId: r.active_claim_id,
        activeClaimNumber: r.active_claim_number,
        activeClaimStatus: r.active_claim_status,
      });
    }
  }

  return { serialMatches, saleLineMatches };
}

// ============================================================================
// 5. GET /api/v1/warranty-claims & GET /api/v1/warranty-claims/:id
// ============================================================================

export function listWarrantyClaims(
  ctx: WarrantyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  rawQuery: Record<string, string | undefined>,
): WarrantyClaimListResultDto {
  requirePerm(permissions, 'sale.invoice.view');
  const query = validateWarrantyListQuery(rawQuery);
  const canViewPhone = permissions.has('party.customer.view');
  const todayDate = readTenantBusinessDate(ctx.sql);

  const whereParts: string[] = [];
  const params: SqlStorageValue[] = [];

  if (query.status !== 'ALL') {
    whereParts.push('wc.status = ?');
    params.push(query.status);
  }
  if (query.openOnly) {
    whereParts.push("wc.status IN ('RECEIVED', 'SENT_TO_SUPPLIER')");
  }
  if (query.fromDate) {
    whereParts.push('wc.claim_date >= ?');
    params.push(query.fromDate);
  }
  if (query.toDate) {
    whereParts.push('wc.claim_date <= ?');
    params.push(query.toDate);
  }
  if (query.search) {
    const like = `%${escapeLike(query.search.toLowerCase())}%`;
    if (canViewPhone) {
      whereParts.push(
        `(LOWER(wc.number) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(wc.serial_no, '')) LIKE ? ESCAPE '\\' OR LOWER(wc.invoice_number) LIKE ? ESCAPE '\\' OR LOWER(wc.product_name) LIKE ? ESCAPE '\\' OR LOWER(wc.customer_name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(wc.loaner_serial_no, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(wc.customer_phone, '')) LIKE ? ESCAPE '\\')`,
      );
      params.push(like, like, like, like, like, like, like);
    } else {
      whereParts.push(
        `(LOWER(wc.number) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(wc.serial_no, '')) LIKE ? ESCAPE '\\' OR LOWER(wc.invoice_number) LIKE ? ESCAPE '\\' OR LOWER(wc.product_name) LIKE ? ESCAPE '\\' OR LOWER(wc.customer_name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(wc.loaner_serial_no, '')) LIKE ? ESCAPE '\\')`,
      );
      params.push(like, like, like, like, like, like);
    }
  }

  const baseWhereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
  const summaryRow = ctx.sql
    .exec<{
      total_count: number;
      open_count: number;
      received_count: number;
      sent_count: number;
      settled_count: number;
      rejected_count: number;
      active_loaner_count: number;
    }>(
      `SELECT
         COUNT(*) AS total_count,
         COALESCE(SUM(CASE WHEN wc.status IN ('RECEIVED', 'SENT_TO_SUPPLIER') THEN 1 ELSE 0 END), 0) AS open_count,
         COALESCE(SUM(CASE WHEN wc.status = 'RECEIVED' THEN 1 ELSE 0 END), 0) AS received_count,
         COALESCE(SUM(CASE WHEN wc.status = 'SENT_TO_SUPPLIER' THEN 1 ELSE 0 END), 0) AS sent_count,
         COALESCE(SUM(CASE WHEN wc.status = 'SETTLED' THEN 1 ELSE 0 END), 0) AS settled_count,
         COALESCE(SUM(CASE WHEN wc.status = 'REJECTED' THEN 1 ELSE 0 END), 0) AS rejected_count,
         COALESCE(SUM(CASE WHEN wc.loaner_unit_id IS NOT NULL AND wc.loaner_returned_at IS NULL AND wc.status IN ('RECEIVED', 'SENT_TO_SUPPLIER') THEN 1 ELSE 0 END), 0) AS active_loaner_count
       FROM warranty_claims wc
       ${baseWhereSql}`,
      ...params,
    )
    .one();

  const pageWhere = [...whereParts];
  const pageParams = [...params];
  if (query.cursor) {
    const curRow = ctx.sql
      .exec<{ claim_date: string; id: string }>('SELECT claim_date, id FROM warranty_claims WHERE id = ? LIMIT 1', query.cursor)
      .toArray()[0];
    if (!curRow) {
      throw new DomainError('VALIDATION_ERROR', 'Cursor warranty claim not found', 400, { field: 'cursor' });
    }
    pageWhere.push('(wc.claim_date < ? OR (wc.claim_date = ? AND wc.id < ?))');
    pageParams.push(curRow.claim_date, curRow.claim_date, curRow.id);
  }

  const pageWhereSql = pageWhere.length > 0 ? `WHERE ${pageWhere.join(' AND ')}` : '';
  const rows = ctx.sql
    .exec<WarrantyClaimRow>(
      `SELECT wc.*
       FROM warranty_claims wc
       ${pageWhereSql}
       ORDER BY wc.claim_date DESC, wc.id DESC
       LIMIT ?`,
      ...pageParams,
      query.limit + 1,
    )
    .toArray();

  const hasMore = rows.length > query.limit;
  const sliced = hasMore ? rows.slice(0, query.limit) : rows;
  const nextCursor = hasMore && sliced.length > 0 ? sliced[sliced.length - 1].id : null;

  return {
    items: sliced.map((r) => projectWarrantyClaimItem(mapWarrantyClaimItemUnredacted(r, todayDate), permissions)),
    nextCursor,
    summary: {
      totalCount: Number(summaryRow.total_count),
      openCount: Number(summaryRow.open_count),
      receivedCount: Number(summaryRow.received_count),
      sentToSupplierCount: Number(summaryRow.sent_count),
      settledCount: Number(summaryRow.settled_count),
      rejectedCount: Number(summaryRow.rejected_count),
      activeLoanerCount: Number(summaryRow.active_loaner_count),
    },
  };
}

export function readWarrantyClaimDetail(
  ctx: WarrantyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  claimId: string,
): WarrantyClaimDetailDto {
  requirePerm(permissions, 'sale.invoice.view');
  if (!isUlid(claimId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid warranty claim id ULID', 400, { field: 'id' });
  }
  const exists = ctx.sql
    .exec<{ id: string }>('SELECT id FROM warranty_claims WHERE id = ? LIMIT 1', claimId)
    .toArray()[0];
  if (!exists) {
    throw new DomainError('NOT_FOUND', 'Warranty claim not found', 404);
  }
  const todayDate = readTenantBusinessDate(ctx.sql);
  return projectWarrantyClaimDetail(hydrateWarrantyClaimDetailUnredacted(ctx.sql, claimId, todayDate), permissions);
}

// ============================================================================
// 6. POST /api/v1/warranty-claims
// ============================================================================

export async function createWarrantyClaimTx(
  ctx: WarrantyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  actorId: string,
  idempotencyHeader: string | null,
  rawBody: unknown,
  testHooks?: { failBeforeCommit?: boolean },
): Promise<WarrantyClaimDetailDto> {
  requirePerm(permissions, 'sale.invoice.create');
  const opId = resolveOperationId(idempotencyHeader, null);
  const input = validateWarrantyClaimCreateInput(rawBody);

  const scopedKey = `warranty_create:${opId}`;
  const reqHash = await sha256Hex(JSON.stringify(input));

  const unredacted = ctx.transactionSync(() => {
    const replay = readIdempotencyHit<WarrantyClaimDetailDto>(ctx.sql, scopedKey, reqHash);
    if (replay) return replay;

    const nowIso = new Date().toISOString();
    const todayDate = readTenantBusinessDate(ctx.sql);
    const claimDate = input.claimDate ?? todayDate;
    if (input.expectedDate && input.expectedDate < claimDate) {
      throw new DomainError('VALIDATION_ERROR', 'expectedDate cannot precede claimDate', 400, {
        field: 'expectedDate',
      });
    }
    touchTenantWriteTx(ctx.sql, nowIso);

    let inventoryUnitId: string | null = null;
    let serialNo: string | null = null;
    let saleId: string;
    let saleLineId: string | null = null;
    let invoiceNumber: string;
    let productId: string;
    let productName: string;
    let customerPartyId: string | null;
    let customerName: string;
    let customerPhone: string | null;
    let soldDate: string;
    let supplierPartyId: string | null = null;
    let supplierName: string | null = null;
    let customerWarrantyEnd: string | null = null;
    let supplierWarrantyEnd: string | null = null;

    if (input.inventoryUnitId !== null) {
      const unit = ctx.sql
        .exec<{
          id: string;
          product_id: string;
          serial_no: string;
          status: SerialUnitStatus;
          received_date: string;
          supplier_party_id: string | null;
          supplier_name: string | null;
          supplier_warranty_end: string | null;
          sale_id: string | null;
          sale_line_id: string | null;
          sold_date: string | null;
          customer_warranty_end: string | null;
          product_name: string;
          warranty_months: number | null;
          supplier_warranty_months: number | null;
        }>(
          `SELECT iu.id, iu.product_id, iu.serial_no, iu.status, iu.received_date,
                  iu.supplier_party_id, iu.supplier_name, iu.supplier_warranty_end,
                  iu.sale_id, iu.sale_line_id, iu.sold_date, iu.customer_warranty_end,
                  p.name AS product_name, p.warranty_months, p.supplier_warranty_months
           FROM inventory_units iu
           JOIN products p ON p.id = iu.product_id
           WHERE iu.id = ? LIMIT 1`,
          input.inventoryUnitId,
        )
        .toArray()[0];

      if (!unit) {
        throw new DomainError('NOT_FOUND', `Serial unit ${input.inventoryUnitId} not found`, 404, {
          field: 'inventoryUnitId',
        });
      }

      if (input.productId !== null && input.productId !== unit.product_id) {
        throw new DomainError('VALIDATION_ERROR', 'productId does not match the serial unit product', 400, {
          field: 'productId',
        });
      }
      if (input.saleId !== null && input.saleId !== unit.sale_id) {
        throw new DomainError('VALIDATION_ERROR', 'saleId does not match the serial unit sale', 400, {
          field: 'saleId',
        });
      }
      if (input.saleLineId !== null && input.saleLineId !== unit.sale_line_id) {
        throw new DomainError('VALIDATION_ERROR', 'saleLineId does not match the serial unit sale line', 400, {
          field: 'saleLineId',
        });
      }

      const existingOpenClaim = ctx.sql
        .exec<{ id: string; number: string }>(
          "SELECT id, number FROM warranty_claims WHERE inventory_unit_id = ? AND status IN ('RECEIVED', 'SENT_TO_SUPPLIER') LIMIT 1",
          unit.id,
        )
        .toArray()[0];
      if (existingOpenClaim) {
        throw new DomainError(
          'ACTIVE_CLAIM_EXISTS',
          `Serial "${unit.serial_no}" already has active warranty claim ${existingOpenClaim.number}`,
          409,
          { claimId: existingOpenClaim.id },
        );
      }

      if ((unit.status !== 'SOLD' && unit.status !== 'REPLACED') || !unit.sale_id) {
        throw new DomainError(
          'UNIT_NOT_ELIGIBLE_FOR_CLAIM',
          `Serial "${unit.serial_no}" has status ${unit.status} and cannot enter warranty`,
          409,
          { status: unit.status },
        );
      }

      const sale = ctx.sql
        .exec<{
          id: string;
          invoice_no: string;
          business_date: string;
          status: string;
          customer_id: string | null;
          customer_name: string;
          customer_phone: string | null;
        }>(
          'SELECT id, invoice_no, business_date, status, customer_id, customer_name, customer_phone FROM sales WHERE id = ? LIMIT 1',
          unit.sale_id,
        )
        .toArray()[0];
      if (!sale) {
        throw new DomainError('NOT_FOUND', 'Linked sale invoice not found', 404);
      }
      if (sale.status !== 'POSTED') {
        throw new DomainError('SALE_VOIDED', `Sale ${sale.invoice_no} is voided`, 409);
      }

      inventoryUnitId = unit.id;
      serialNo = unit.serial_no;
      saleId = sale.id;
      saleLineId = unit.sale_line_id;
      invoiceNumber = sale.invoice_no;
      productId = unit.product_id;
      productName = unit.product_name;
      customerPartyId = sale.customer_id;
      customerName = sale.customer_name;
      customerPhone = sale.customer_phone;
      soldDate = unit.sold_date ?? sale.business_date;
      supplierPartyId = unit.supplier_party_id;
      supplierName = unit.supplier_name;
      customerWarrantyEnd =
        unit.customer_warranty_end ??
        (unit.warranty_months ? addCalendarMonths(soldDate, unit.warranty_months) : null);
      supplierWarrantyEnd =
        unit.supplier_warranty_end ??
        (unit.supplier_warranty_months ? addCalendarMonths(unit.received_date, unit.supplier_warranty_months) : null);
    } else {
      const sale = ctx.sql
        .exec<{
          id: string;
          invoice_no: string;
          business_date: string;
          status: string;
          customer_id: string | null;
          customer_name: string;
          customer_phone: string | null;
        }>(
          'SELECT id, invoice_no, business_date, status, customer_id, customer_name, customer_phone FROM sales WHERE id = ? LIMIT 1',
          input.saleId!,
        )
        .toArray()[0];
      if (!sale) {
        throw new DomainError('NOT_FOUND', `Sale ${input.saleId} not found`, 404, { field: 'saleId' });
      }
      if (sale.status !== 'POSTED') {
        throw new DomainError('SALE_VOIDED', `Cannot open warranty claim for voided sale ${sale.invoice_no}`, 409);
      }

      const saleLine = input.saleLineId
        ? ctx.sql
            .exec<{
              id: string;
              product_id: string;
              product_name: string;
              qty_milli: number;
              tracks_serial: number;
            }>(
              'SELECT id, product_id, product_name, qty_milli, tracks_serial FROM sale_lines WHERE id = ? AND sale_id = ? LIMIT 1',
              input.saleLineId,
              sale.id,
            )
            .toArray()[0]
        : ctx.sql
            .exec<{
              id: string;
              product_id: string;
              product_name: string;
              qty_milli: number;
              tracks_serial: number;
            }>(
              'SELECT id, product_id, product_name, qty_milli, tracks_serial FROM sale_lines WHERE sale_id = ? AND product_id = ? ORDER BY line_no ASC LIMIT 1',
              sale.id,
              input.productId!,
            )
            .toArray()[0];

      if (!saleLine) {
        throw new DomainError('NOT_FOUND', 'Matching sale line not found on invoice', 404);
      }
      if (input.productId !== null && saleLine.product_id !== input.productId) {
        throw new DomainError('VALIDATION_ERROR', 'productId does not match the selected saleLineId', 400, {
          field: 'productId',
        });
      }

      const prod = ctx.sql
        .exec<{
          id: string;
          name: string;
          tracks_serial: number;
          warranty_months: number | null;
          usual_supplier_id: string | null;
        }>(
          'SELECT id, name, tracks_serial, warranty_months, usual_supplier_id FROM products WHERE id = ? LIMIT 1',
          saleLine.product_id,
        )
        .one();

      const recordedLineUnits = ctx.sql
        .exec<{ c: number }>(
          "SELECT COUNT(*) AS c FROM inventory_units WHERE sale_line_id = ? AND status != 'VOID'",
          saleLine.id,
        )
        .one().c;

      if (saleLine.tracks_serial === 1 || prod.tracks_serial === 1 || recordedLineUnits > 0) {
        throw new DomainError(
          'SERIAL_UNIT_REQUIRED_FOR_CLAIM',
          `Product "${prod.name}" tracks serial numbers; select the sold serial unit (inventoryUnitId)`,
          400,
          { field: 'inventoryUnitId' },
        );
      }

      const returnedQty = ctx.sql
        .exec<{ q: number }>(
          'SELECT COALESCE(SUM(qty_milli), 0) AS q FROM sales_return_lines WHERE sale_line_id = ?',
          saleLine.id,
        )
        .one().q;
      const consumedClaimCount = ctx.sql
        .exec<{ c: number }>(
          `SELECT COUNT(*) AS c
           FROM warranty_claims
           WHERE sale_line_id = ?
             AND inventory_unit_id IS NULL
             AND (status IN ('RECEIVED', 'SENT_TO_SUPPLIER') OR (status = 'SETTLED' AND settlement IN ('REPLACE', 'REFUND')))`,
          saleLine.id,
        )
        .one().c;
      if (saleLine.qty_milli - returnedQty - consumedClaimCount * 1000 <= 0) {
        throw new DomainError(
          'UNIT_NOT_ELIGIBLE_FOR_CLAIM',
          `All sold quantity for "${prod.name}" has already been returned or claimed under warranty`,
          409,
        );
      }

      saleId = sale.id;
      saleLineId = saleLine.id;
      invoiceNumber = sale.invoice_no;
      productId = prod.id;
      productName = prod.name;
      customerPartyId = sale.customer_id;
      customerName = sale.customer_name;
      customerPhone = sale.customer_phone;
      soldDate = sale.business_date;
      customerWarrantyEnd = prod.warranty_months ? addCalendarMonths(soldDate, prod.warranty_months) : null;
      if (prod.usual_supplier_id) {
        const usual = ctx.sql
          .exec<{ id: string; name: string }>('SELECT id, name FROM parties WHERE id = ? LIMIT 1', prod.usual_supplier_id)
          .toArray()[0];
        if (usual) {
          supplierPartyId = usual.id;
          supplierName = usual.name;
        }
      }
    }

    if (claimDate < soldDate) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `claimDate (${claimDate}) cannot precede invoice businessDate (${soldDate})`,
        400,
        { field: 'claimDate' },
      );
    }

    if (input.supplierPartyId !== null) {
      const sup = assertActiveSupplierParty(ctx.sql, input.supplierPartyId, 'supplierPartyId');
      supplierPartyId = sup.id;
      supplierName = sup.name;
    }

    let loanerUnitId: string | null = null;
    let loanerSerialNo: string | null = null;
    if (input.loanerUnitId !== null) {
      const loaner = ctx.sql
        .exec<{ id: string; serial_no: string; status: SerialUnitStatus }>(
          'SELECT id, serial_no, status FROM inventory_units WHERE id = ? LIMIT 1',
          input.loanerUnitId,
        )
        .toArray()[0];
      if (!loaner) {
        throw new DomainError('NOT_FOUND', `Loaner serial unit ${input.loanerUnitId} not found`, 404, {
          field: 'loanerUnitId',
        });
      }
      if (loaner.status !== 'AVAILABLE' || loaner.id === inventoryUnitId) {
        throw new DomainError(
          'LOANER_UNIT_UNAVAILABLE',
          `Serial "${loaner.serial_no}" has status ${loaner.status} and cannot be issued as a loaner`,
          409,
          { field: 'loanerUnitId' },
        );
      }
      loanerUnitId = loaner.id;
      loanerSerialNo = loaner.serial_no;
    }

    const claimId = generateUlid();
    const claimNumber = nextSequence(ctx.sql, 'wrn_seq', 'WRN');
    const actorName = readActorDisplayName(ctx.sql, actorId);
    const customerWarrantyValid = isWarrantyLive(customerWarrantyEnd, claimDate) ? 1 : 0;
    const supplierWarrantyValid = isWarrantyLive(supplierWarrantyEnd, claimDate) ? 1 : 0;

    if (inventoryUnitId !== null) {
      ctx.sql.exec(
        "UPDATE inventory_units SET status = 'IN_WARRANTY', updated_at = ? WHERE id = ?",
        nowIso,
        inventoryUnitId,
      );
    }

    if (loanerUnitId !== null) {
      ctx.sql.exec(
        "UPDATE inventory_units SET status = 'LOANED', loaned_claim_id = ?, updated_at = ? WHERE id = ?",
        claimId,
        nowIso,
        loanerUnitId,
      );
    }

    ctx.sql.exec(
      `INSERT INTO warranty_claims (
         id, number, status, inventory_unit_id, serial_no, sale_id, sale_line_id, invoice_number,
         product_id, product_name, customer_party_id, customer_name, customer_phone,
         supplier_party_id, supplier_name, sold_date, claim_date,
         customer_warranty_end, supplier_warranty_end, customer_warranty_valid, supplier_warranty_valid,
         issue_description, handling, route, courier_name, supplier_ref, expected_date,
         settlement, settlement_note, loaner_unit_id, loaner_serial_no, loaner_returned_at,
         replacement_unit_id, replacement_serial_no, replacement_lot_id, replacement_cost_minor, replacement_journal_entry_id,
         recovery_minor, recovery_account_id, recovery_account_code, recovery_account_name, recovery_journal_entry_id,
         refund_minor, refund_account_id, refund_account_code, refund_account_name, refund_credit_minor, refund_journal_entry_id,
         settled_at, version, created_by_id, created_by_name, created_at, updated_at
       ) VALUES (
         ?, ?, 'RECEIVED', ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?,
         ?, ?, ?, ?,
         ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?,
         NULL, NULL, ?, ?, NULL,
         NULL, NULL, NULL, 0, NULL,
         0, NULL, NULL, NULL, NULL,
         0, NULL, NULL, NULL, 0, NULL,
         NULL, 1, ?, ?, ?, ?
       )`,
      claimId,
      claimNumber,
      inventoryUnitId,
      serialNo,
      saleId,
      saleLineId,
      invoiceNumber,
      productId,
      productName,
      customerPartyId,
      customerName,
      customerPhone,
      supplierPartyId,
      supplierName,
      soldDate,
      claimDate,
      customerWarrantyEnd,
      supplierWarrantyEnd,
      customerWarrantyValid,
      supplierWarrantyValid,
      input.issueDescription,
      input.handling,
      input.route,
      input.courierName,
      input.supplierRef,
      input.expectedDate,
      loanerUnitId,
      loanerSerialNo,
      actorId,
      actorName,
      nowIso,
      nowIso,
    );

    ctx.sql.exec(
      `INSERT INTO warranty_claim_events (
         id, claim_id, from_status, to_status, note, meta_json, actor_id, actor_name, created_at
       ) VALUES (?, ?, NULL, 'RECEIVED', ?, ?, ?, ?, ?)`,
      generateUlid(),
      claimId,
      input.issueDescription,
      JSON.stringify({
        handling: input.handling,
        route: input.route,
        ...(loanerUnitId ? { loanerUnitId, loanerSerialNo } : {}),
      }),
      actorId,
      actorName,
      nowIso,
    );

    const detail = hydrateWarrantyClaimDetailUnredacted(ctx.sql, claimId, todayDate);
    saveIdempotency(ctx.sql, scopedKey, reqHash, 201, detail, nowIso);
    ctx.writeAudit(
      'warranty.claim.created',
      claimId,
      actorId,
      {
        number: claimNumber,
        saleId,
        productId,
        inventoryUnitId,
        loanerUnitId,
        handling: input.handling,
        route: input.route,
      },
      nowIso,
    );

    if (testHooks?.failBeforeCommit) {
      throw new DomainError('INJECTED_TX_FAILURE', 'Simulated failure before committing warranty claim', 500);
    }

    return detail;
  });

  return projectWarrantyClaimDetail(unredacted, permissions);
}

// ============================================================================
// 7. POST /api/v1/warranty-claims/:id/move
// ============================================================================

function canonicalWireAccountCode(accountId: string, type: MoneyAccountType): string {
  return type === 'CASH' ? `CASH:${accountId}` : `BANK:${accountId}`;
}

export async function moveWarrantyClaimTx(
  ctx: WarrantyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  actorId: string,
  claimId: string,
  idempotencyHeader: string | null,
  rawBody: unknown,
  testHooks?: { failBeforeCommit?: boolean },
): Promise<WarrantyClaimDetailDto> {
  requirePerm(permissions, 'sale.invoice.create');
  if (!isUlid(claimId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid warranty claim id ULID', 400, { field: 'id' });
  }
  const input = validateWarrantyClaimMoveInput(rawBody);
  if (input.settlement === 'REFUND') {
    requirePerm(permissions, 'sale.return.create');
  }
  // Enforce account prefix permissions BEFORE DB lookups or replay (anti-oracle)
  if (input.recoveryAccountParsed) {
    requirePrefixViewPerm(permissions, input.recoveryAccountParsed.prefix);
  }
  if (input.refundAccountParsed) {
    requirePrefixViewPerm(permissions, input.refundAccountParsed.prefix);
  }

  const opId = resolveOperationId(idempotencyHeader, null);
  const scopedKey = `warranty_move:${claimId}:${opId}`;
  const reqHash = await sha256Hex(JSON.stringify(input));

  const unredacted = ctx.transactionSync(() => {
    const replay = readIdempotencyHit<WarrantyClaimDetailDto>(ctx.sql, scopedKey, reqHash);
    if (replay) return replay;

    const claim = ctx.sql.exec<WarrantyClaimRow>('SELECT * FROM warranty_claims WHERE id = ? LIMIT 1', claimId).toArray()[0];
    if (!claim) {
      throw new DomainError('NOT_FOUND', 'Warranty claim not found', 404);
    }
    if (claim.version !== input.version) {
      throw new DomainError(
        'VERSION_CONFLICT',
        `Warranty claim version conflict: expected ${input.version}, found ${claim.version}`,
        409,
        { expectedVersion: String(input.version), currentVersion: String(claim.version) },
      );
    }

    if (claim.status === 'SETTLED' || claim.status === 'REJECTED') {
      throw new DomainError(
        'INVALID_STATUS_TRANSITION',
        `Warranty claim ${claim.number} is already ${claim.status} and cannot transition further`,
        409,
      );
    }

    const isSameStatusLoanerMove = input.toStatus === claim.status && input.loanerAction !== null;
    const allowedTargets = WARRANTY_NEXT_STATUSES[claim.status];
    if (!isSameStatusLoanerMove && !allowedTargets.includes(input.toStatus)) {
      throw new DomainError(
        'INVALID_STATUS_TRANSITION',
        `Cannot move warranty claim ${claim.number} from ${claim.status} to ${input.toStatus}`,
        409,
        { fromStatus: claim.status, toStatus: input.toStatus },
      );
    }

    const nowIso = new Date().toISOString();
    const todayDate = readTenantBusinessDate(ctx.sql);
    const businessDate = input.businessDate ?? todayDate;
    if (businessDate < claim.claim_date) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `businessDate (${businessDate}) cannot precede claimDate (${claim.claim_date})`,
        400,
        { field: 'businessDate' },
      );
    }
    const effectiveExpectedDate = input.expectedDate !== undefined ? input.expectedDate : claim.expected_date;
    if (effectiveExpectedDate !== null && effectiveExpectedDate < claim.claim_date) {
      throw new DomainError('VALIDATION_ERROR', 'expectedDate cannot precede claimDate', 400, {
        field: 'expectedDate',
      });
    }
    touchTenantWriteTx(ctx.sql, nowIso);
    const actorName = readActorDisplayName(ctx.sql, actorId);

    let nextSupplierPartyId = claim.supplier_party_id;
    let nextSupplierName = claim.supplier_name;
    if (input.supplierPartyId !== undefined) {
      if (input.supplierPartyId === null) {
        nextSupplierPartyId = null;
        nextSupplierName = null;
      } else {
        const sup = assertActiveSupplierParty(ctx.sql, input.supplierPartyId, 'supplierPartyId');
        nextSupplierPartyId = sup.id;
        nextSupplierName = sup.name;
      }
    }

    const nextHandling = input.handling ?? claim.handling;
    const nextRoute = input.route ?? claim.route;
    const nextCourierName = input.courierName !== undefined ? input.courierName : claim.courier_name;
    const nextSupplierRef = input.supplierRef !== undefined ? input.supplierRef : claim.supplier_ref;

    let nextLoanerUnitId = claim.loaner_unit_id;
    let nextLoanerSerialNo = claim.loaner_serial_no;
    let nextLoanerReturnedAt = claim.loaner_returned_at;

    // Temporary loaner management (zero permanent GL)
    if (input.loanerAction === 'ISSUE') {
      if (claim.loaner_unit_id !== null && claim.loaner_returned_at === null) {
        throw new DomainError(
          'LOANER_ALREADY_ISSUED',
          `Claim ${claim.number} already has active loaner unit "${claim.loaner_serial_no}"`,
          409,
        );
      }
      const loaner = ctx.sql
        .exec<{ id: string; serial_no: string; status: SerialUnitStatus }>(
          'SELECT id, serial_no, status FROM inventory_units WHERE id = ? LIMIT 1',
          input.loanerUnitId!,
        )
        .toArray()[0];
      if (!loaner) {
        throw new DomainError('NOT_FOUND', `Loaner serial unit ${input.loanerUnitId} not found`, 404, {
          field: 'loanerUnitId',
        });
      }
      if (loaner.status !== 'AVAILABLE' || loaner.id === claim.inventory_unit_id) {
        throw new DomainError(
          'LOANER_UNIT_UNAVAILABLE',
          `Serial "${loaner.serial_no}" has status ${loaner.status} and cannot be issued as a loaner`,
          409,
          { field: 'loanerUnitId' },
        );
      }
      ctx.sql.exec(
        "UPDATE inventory_units SET status = 'LOANED', loaned_claim_id = ?, updated_at = ? WHERE id = ?",
        claim.id,
        nowIso,
        loaner.id,
      );
      nextLoanerUnitId = loaner.id;
      nextLoanerSerialNo = loaner.serial_no;
      nextLoanerReturnedAt = null;
    } else if (input.loanerAction === 'RETURN') {
      if (!claim.loaner_unit_id || claim.loaner_returned_at !== null) {
        throw new DomainError(
          'NO_ACTIVE_LOANER',
          `Claim ${claim.number} has no active loaner unit to return`,
          409,
        );
      }
      ctx.sql.exec(
        "UPDATE inventory_units SET status = 'AVAILABLE', loaned_claim_id = NULL, updated_at = ? WHERE id = ?",
        nowIso,
        claim.loaner_unit_id,
      );
      nextLoanerReturnedAt = nowIso;
    }

    let nextReplacementUnitId = claim.replacement_unit_id;
    let nextReplacementSerialNo = claim.replacement_serial_no;
    let nextReplacementLotId = claim.replacement_lot_id;
    let nextReplacementCostMinor = claim.replacement_cost_minor;
    let nextReplacementJeId = claim.replacement_journal_entry_id;

    let nextRecoveryMinor = claim.recovery_minor;
    let nextRecoveryAccountId = claim.recovery_account_id;
    let nextRecoveryAccountCode = claim.recovery_account_code;
    let nextRecoveryAccountName = claim.recovery_account_name;
    let nextRecoveryJeId = claim.recovery_journal_entry_id;

    let nextRefundMinor = claim.refund_minor;
    let nextRefundAccountId = claim.refund_account_id;
    let nextRefundAccountCode = claim.refund_account_code;
    let nextRefundAccountName = claim.refund_account_name;
    let nextRefundCreditMinor = claim.refund_credit_minor;
    let nextRefundJeId = claim.refund_journal_entry_id;

    let nextSettledAt = claim.settled_at;

    const isTerminal = input.toStatus === 'SETTLED' || input.toStatus === 'REJECTED';
    if (isTerminal) {
      nextSettledAt = nowIso;

      const convertingLoanerToReplacement =
        input.toStatus === 'SETTLED' &&
        input.settlement === 'REPLACE' &&
        Boolean(input.replacementUnitId) &&
        input.replacementUnitId === nextLoanerUnitId &&
        nextLoanerReturnedAt === null;

      // Auto-return any still-open loaner when closing claim (unless converting that loaner directly to replacement)
      if (nextLoanerUnitId !== null && nextLoanerReturnedAt === null && !convertingLoanerToReplacement) {
        ctx.sql.exec(
          "UPDATE inventory_units SET status = 'AVAILABLE', loaned_claim_id = NULL, updated_at = ? WHERE id = ?",
          nowIso,
          nextLoanerUnitId,
        );
        nextLoanerReturnedAt = nowIso;
      }

      // Restore or retire original claimed unit
      if (claim.inventory_unit_id !== null) {
        let nextClaimedUnitStatus: SerialUnitStatus = 'RETURNED';
        if (input.toStatus === 'REJECTED' || input.settlement === 'REPAIR') {
          const origUnit = ctx.sql
            .exec<{ replaced_claim_id: string | null }>(
              'SELECT replaced_claim_id FROM inventory_units WHERE id = ? LIMIT 1',
              claim.inventory_unit_id,
            )
            .toArray()[0];
          nextClaimedUnitStatus = origUnit?.replaced_claim_id ? 'REPLACED' : 'SOLD';
        }
        ctx.sql.exec(
          'UPDATE inventory_units SET status = ?, updated_at = ? WHERE id = ?',
          nextClaimedUnitStatus,
          nowIso,
          claim.inventory_unit_id,
        );
      }

      // Permanent Replacement accounting + FIFO stock consumption
      if (input.toStatus === 'SETTLED' && input.settlement === 'REPLACE') {
        assertPeriodOpen(ctx.sql, businessDate, 'settle warranty replacement');

        const prod = ctx.sql
          .exec<{
            id: string;
            name: string;
            tracks_serial: number;
            stock_qty_milli: number;
            unit_cost_subminor: number;
          }>(
            'SELECT id, name, tracks_serial, stock_qty_milli, unit_cost_subminor FROM products WHERE id = ? LIMIT 1',
            claim.product_id,
          )
          .one();

        let replacementUnit: {
          id: string;
          product_id: string;
          serial_no: string;
          status: SerialUnitStatus;
          lot_id: string | null;
          loaned_claim_id: string | null;
        } | null = null;

        if (prod.tracks_serial === 1) {
          if (!input.replacementUnitId) {
            throw new DomainError(
              'REPLACEMENT_UNIT_REQUIRED',
              `Select a replacement serial unit (replacementUnitId) for serialized product "${prod.name}"`,
              400,
              { field: 'replacementUnitId' },
            );
          }
          const foundUnit = ctx.sql
            .exec<{
              id: string;
              product_id: string;
              serial_no: string;
              status: SerialUnitStatus;
              lot_id: string | null;
              loaned_claim_id: string | null;
            }>(
              'SELECT id, product_id, serial_no, status, lot_id, loaned_claim_id FROM inventory_units WHERE id = ? LIMIT 1',
              input.replacementUnitId,
            )
            .toArray()[0];
          if (!foundUnit) {
            throw new DomainError('NOT_FOUND', `Replacement serial unit ${input.replacementUnitId} not found`, 404, {
              field: 'replacementUnitId',
            });
          }
          if (foundUnit.product_id !== claim.product_id || foundUnit.id === claim.inventory_unit_id) {
            throw new DomainError(
              'REPLACEMENT_UNIT_UNAVAILABLE',
              'Replacement serial unit must belong to the same product and differ from the defective unit',
              409,
              { field: 'replacementUnitId' },
            );
          }
          const eligibleAsAvailable = foundUnit.status === 'AVAILABLE';
          const eligibleAsLoanerConvert =
            convertingLoanerToReplacement &&
            foundUnit.status === 'LOANED' &&
            foundUnit.loaned_claim_id === claim.id;
          if (!eligibleAsAvailable && !eligibleAsLoanerConvert) {
            throw new DomainError(
              'REPLACEMENT_UNIT_UNAVAILABLE',
              `Replacement serial "${foundUnit.serial_no}" has status ${foundUnit.status} and is unavailable`,
              409,
              { field: 'replacementUnitId' },
            );
          }
          replacementUnit = foundUnit;
        } else if (input.replacementUnitId !== null) {
          throw new DomainError(
            'PRODUCT_NOT_SERIALIZED',
            `Product "${prod.name}" does not track serial numbers; omit replacementUnitId`,
            400,
            { field: 'replacementUnitId' },
          );
        }

        if (prod.stock_qty_milli < 1000) {
          throw new DomainError(
            'INSUFFICIENT_STOCK',
            `Insufficient stock for warranty replacement of "${prod.name}"`,
            409,
            { availableMilli: String(prod.stock_qty_milli) },
          );
        }

        const defaultLoc = ensureDefaultLocation(ctx.sql, nowIso);
        let remaining = 1000;
        let weightedCostSubminor = 0n;
        let primaryLotId: string | null = null;
        const consumedLotIds = new Set<string>();

        if (replacementUnit?.lot_id) {
          const unitLot = ctx.sql
            .exec<{ id: string; qty_remaining_milli: number; actual_unit_cost_subminor: number }>(
              `SELECT id, qty_remaining_milli, actual_unit_cost_subminor
               FROM stock_lots
               WHERE id = ? AND product_id = ? AND owner_type = 'OWNED' AND status = 'OPEN' AND qty_remaining_milli > 0
               LIMIT 1`,
              replacementUnit.lot_id,
              claim.product_id,
            )
            .toArray()[0];
          if (unitLot) {
            const take = Math.min(remaining, unitLot.qty_remaining_milli);
            const after = unitLot.qty_remaining_milli - take;
            ctx.sql.exec(
              'UPDATE stock_lots SET qty_remaining_milli = ?, status = ?, updated_at = ? WHERE id = ?',
              after,
              after === 0 ? 'CLOSED' : 'OPEN',
              nowIso,
              unitLot.id,
            );
            ctx.sql.exec(
              `INSERT INTO stock_movements (
                 id, product_id, source_type, source_id, qty_delta_milli, unit_cost_subminor,
                 created_at, location_id, lot_id, direction, source_number, business_date
               ) VALUES (?, ?, 'WARRANTY_REPLACEMENT', ?, ?, ?, ?, ?, ?, 'OUT', ?, ?)`,
              generateUlid(),
              claim.product_id,
              claim.id,
              -take,
              unitLot.actual_unit_cost_subminor,
              nowIso,
              defaultLoc.id,
              unitLot.id,
              claim.number,
              businessDate,
            );
            weightedCostSubminor += BigInt(take) * BigInt(unitLot.actual_unit_cost_subminor);
            primaryLotId = unitLot.id;
            consumedLotIds.add(unitLot.id);
            remaining -= take;
          }
        }

        if (remaining > 0) {
          const openLots = ctx.sql
            .exec<{ id: string; qty_remaining_milli: number; actual_unit_cost_subminor: number }>(
              `SELECT id, qty_remaining_milli, actual_unit_cost_subminor
               FROM stock_lots
               WHERE product_id = ? AND owner_type = 'OWNED' AND status = 'OPEN' AND qty_remaining_milli > 0
               ORDER BY business_date ASC, id ASC`,
              claim.product_id,
            )
            .toArray();
          for (const lot of openLots) {
            if (remaining <= 0) break;
            if (consumedLotIds.has(lot.id)) continue;
            const take = Math.min(remaining, lot.qty_remaining_milli);
            const after = lot.qty_remaining_milli - take;
            ctx.sql.exec(
              'UPDATE stock_lots SET qty_remaining_milli = ?, status = ?, updated_at = ? WHERE id = ?',
              after,
              after === 0 ? 'CLOSED' : 'OPEN',
              nowIso,
              lot.id,
            );
            ctx.sql.exec(
              `INSERT INTO stock_movements (
                 id, product_id, source_type, source_id, qty_delta_milli, unit_cost_subminor,
                 created_at, location_id, lot_id, direction, source_number, business_date
               ) VALUES (?, ?, 'WARRANTY_REPLACEMENT', ?, ?, ?, ?, ?, ?, 'OUT', ?, ?)`,
              generateUlid(),
              claim.product_id,
              claim.id,
              -take,
              lot.actual_unit_cost_subminor,
              nowIso,
              defaultLoc.id,
              lot.id,
              claim.number,
              businessDate,
            );
            weightedCostSubminor += BigInt(take) * BigInt(lot.actual_unit_cost_subminor);
            if (!primaryLotId) primaryLotId = lot.id;
            remaining -= take;
          }
        }

        // Unlotted legacy positive stock fallback (maintains exact stock invariant)
        if (remaining > 0) {
          ctx.sql.exec(
            `INSERT INTO stock_movements (
               id, product_id, source_type, source_id, qty_delta_milli, unit_cost_subminor,
               created_at, location_id, lot_id, direction, source_number, business_date
             ) VALUES (?, ?, 'WARRANTY_REPLACEMENT', ?, ?, ?, ?, ?, NULL, 'OUT', ?, ?)`,
            generateUlid(),
            claim.product_id,
            claim.id,
            -remaining,
            prod.unit_cost_subminor,
            nowIso,
            defaultLoc.id,
            claim.number,
            businessDate,
          );
          weightedCostSubminor += BigInt(remaining) * BigInt(prod.unit_cost_subminor);
        }

        ctx.sql.exec(
          'UPDATE products SET stock_qty_milli = stock_qty_milli - 1000, updated_at = ? WHERE id = ?',
          nowIso,
          claim.product_id,
        );

        const replacementCostMinor = roundHalfUpDiv(weightedCostSubminor, 100_000n);
        nextReplacementCostMinor = replacementCostMinor;
        nextReplacementLotId = primaryLotId;

        if (replacementCostMinor > 0) {
          nextReplacementJeId = postBalancedJournalTx(ctx.sql, {
            sourceType: 'WARRANTY_REPLACEMENT',
            sourceId: claim.id,
            sourceNumber: claim.number,
            businessDate,
            description: `Warranty replacement ${claim.number} (${prod.name})`,
            reference: claim.invoice_number,
            lines: [
              { accountCode: 'WARRANTY_EXPENSE', amountSignedMinor: replacementCostMinor },
              { accountCode: 'INVENTORY', amountSignedMinor: -replacementCostMinor },
            ],
            nowIso,
          });
        }

        if (replacementUnit) {
          ctx.sql.exec(
            `UPDATE inventory_units
             SET status = 'REPLACED',
                 replaced_claim_id = ?,
                 loaned_claim_id = NULL,
                 sale_id = ?,
                 sale_line_id = ?,
                 invoice_number = ?,
                 customer_party_id = ?,
                 customer_name = ?,
                 sold_date = ?,
                 customer_warranty_end = ?,
                 updated_at = ?
             WHERE id = ?`,
            claim.id,
            claim.sale_id,
            claim.sale_line_id,
            claim.invoice_number,
            claim.customer_party_id,
            claim.customer_name,
            claim.sold_date,
            claim.customer_warranty_end,
            nowIso,
            replacementUnit.id,
          );
          nextReplacementUnitId = replacementUnit.id;
          nextReplacementSerialNo = replacementUnit.serial_no;
          if (convertingLoanerToReplacement) {
            nextLoanerReturnedAt = nowIso;
          }
        }
      }

      // Optional supplier recovery accounting
      if (input.toStatus === 'SETTLED' && input.recoveryMinor > 0) {
        assertPeriodOpen(ctx.sql, businessDate, 'record warranty supplier recovery');
        const recoveryAcct = resolveMoneyAccountByCode(
          ctx.sql,
          permissions,
          input.recoveryAccountParsed!,
          'recoveryAccountCode',
        );
        if (recoveryAcct.type === 'LOAN') {
          throw new DomainError('VALIDATION_ERROR', 'Loan accounts cannot be used for warranty recovery', 400, {
            field: 'recoveryAccountCode',
          });
        }
        assertCashDrawerEligibilityTx(ctx.sql, recoveryAcct, businessDate);
        const recoveryWireCode = canonicalWireAccountCode(recoveryAcct.id, recoveryAcct.type);

        nextRecoveryJeId = postBalancedJournalTx(ctx.sql, {
          sourceType: 'WARRANTY_RECOVERY',
          sourceId: claim.id,
          sourceNumber: claim.number,
          businessDate,
          description: `Warranty supplier recovery ${claim.number}`,
          reference: claim.supplier_ref ?? claim.number,
          lines: [
            { accountCode: recoveryAcct.gl_account_code, amountSignedMinor: input.recoveryMinor },
            { accountCode: 'WARRANTY_EXPENSE', amountSignedMinor: -input.recoveryMinor },
          ],
          nowIso,
        });
        nextRecoveryMinor = input.recoveryMinor;
        nextRecoveryAccountId = recoveryAcct.id;
        nextRecoveryAccountCode = recoveryWireCode;
        nextRecoveryAccountName = recoveryAcct.name;
      }

      // Optional warranty refund accounting
      if (input.toStatus === 'SETTLED' && input.settlement === 'REFUND') {
        assertPeriodOpen(ctx.sql, businessDate, 'post warranty refund');

        const sale = ctx.sql
          .exec<{
            id: string;
            customer_id: string | null;
            is_walk_in: number;
            due_minor: number;
            grand_total_minor: number;
            subtotal_minor: number;
          }>(
            'SELECT id, customer_id, is_walk_in, due_minor, grand_total_minor, subtotal_minor FROM sales WHERE id = ? LIMIT 1',
            claim.sale_id,
          )
          .one();

        let maxRefundableMinor = Math.max(0, sale.grand_total_minor || sale.subtotal_minor);
        if (claim.sale_line_id) {
          const saleLine = ctx.sql
            .exec<{ net_amount_minor: number; qty_milli: number }>(
              'SELECT net_amount_minor, qty_milli FROM sale_lines WHERE id = ? LIMIT 1',
              claim.sale_line_id,
            )
            .toArray()[0];
          if (saleLine) {
            const priorSalesRetVal = ctx.sql
              .exec<{ v: number }>(
                'SELECT COALESCE(SUM(value_minor), 0) AS v FROM sales_return_lines WHERE sale_line_id = ?',
                claim.sale_line_id,
              )
              .one().v;
            const priorWarrRefVal = ctx.sql
              .exec<{ v: number }>(
                `SELECT COALESCE(SUM(refund_minor + refund_credit_minor), 0) AS v
                 FROM warranty_claims
                 WHERE sale_line_id = ? AND status = 'SETTLED' AND settlement = 'REFUND' AND id != ?`,
                claim.sale_line_id,
                claim.id,
              )
              .one().v;
            maxRefundableMinor = Math.max(0, saleLine.net_amount_minor - priorSalesRetVal - priorWarrRefVal);
            if (claim.inventory_unit_id !== null && saleLine.qty_milli > 1000) {
              const unitCap = Number(
                (BigInt(saleLine.net_amount_minor) * 1000n + BigInt(saleLine.qty_milli) - 1n) /
                  BigInt(saleLine.qty_milli),
              );
              maxRefundableMinor = Math.min(maxRefundableMinor, unitCap);
            }
          }
        } else {
          const priorInvRetVal = ctx.sql
            .exec<{ v: number }>(
              'SELECT COALESCE(SUM(return_value_minor), 0) AS v FROM sales_returns WHERE sale_id = ?',
              sale.id,
            )
            .one().v;
          const priorInvWarrVal = ctx.sql
            .exec<{ v: number }>(
              `SELECT COALESCE(SUM(refund_minor + refund_credit_minor), 0) AS v
               FROM warranty_claims
               WHERE sale_id = ? AND status = 'SETTLED' AND settlement = 'REFUND' AND id != ?`,
              sale.id,
              claim.id,
            )
            .one().v;
          maxRefundableMinor = Math.max(0, maxRefundableMinor - priorInvRetVal - priorInvWarrVal);
        }

        const totalRefundExpenseMinor = input.refundMinor + input.refundCreditMinor;
        if (totalRefundExpenseMinor > maxRefundableMinor) {
          throw new DomainError(
            'WARRANTY_REFUND_EXCEEDS_VALUE',
            `Total warranty refund (${totalRefundExpenseMinor}) exceeds remaining refundable value (${maxRefundableMinor})`,
            409,
            { maxRefundableMinor: String(maxRefundableMinor) },
          );
        }

        if (input.refundCreditMinor > 0 && (sale.is_walk_in === 1 || !sale.customer_id)) {
          throw new DomainError(
            'WALK_IN_CREDIT_NOT_ALLOWED',
            'Walk-in customer warranty refunds cannot issue store credit; refund in cash/bank instead',
            400,
            { field: 'refundCreditMinor' },
          );
        }

        let refundAcct: MoneyAccountRow | null = null;
        let refundWireCode: string | null = null;
        if (input.refundMinor > 0) {
          refundAcct = resolveMoneyAccountByCode(
            ctx.sql,
            permissions,
            input.refundAccountParsed!,
            'refundAccountCode',
          );
          if (refundAcct.type === 'LOAN') {
            throw new DomainError('VALIDATION_ERROR', 'Loan accounts cannot be used for warranty refunds', 400, {
              field: 'refundAccountCode',
            });
          }
          assertCashDrawerEligibilityTx(ctx.sql, refundAcct, businessDate);
          refundWireCode = canonicalWireAccountCode(refundAcct.id, refundAcct.type);
        }

        const dueSettledMinor = Math.min(input.refundCreditMinor, sale.due_minor);
        let glArSettledMinor = 0;
        let glAdvanceCreatedMinor = input.refundCreditMinor;
        if (sale.customer_id && dueSettledMinor > 0) {
          const arSigned = ctx.sql
            .exec<{ s: number }>(
              "SELECT COALESCE(SUM(amount_signed_minor), 0) AS s FROM journal_lines WHERE party_id = ? AND account_code = 'AR'",
              sale.customer_id,
            )
            .one().s;
          const liveCustomerAr = Math.max(0, Number(arSigned));
          glArSettledMinor = Math.min(dueSettledMinor, liveCustomerAr);
          glAdvanceCreatedMinor = input.refundCreditMinor - glArSettledMinor;
        }

        if (dueSettledMinor > 0) {
          ctx.sql.exec(
            'UPDATE sales SET due_minor = due_minor - ?, updated_at = ? WHERE id = ?',
            dueSettledMinor,
            nowIso,
            sale.id,
          );
        }

        const refundGlLines: JournalLineSpec[] = [
          { accountCode: 'WARRANTY_EXPENSE', amountSignedMinor: totalRefundExpenseMinor },
        ];
        if (input.refundMinor > 0 && refundAcct) {
          refundGlLines.push({
            accountCode: refundAcct.gl_account_code,
            amountSignedMinor: -input.refundMinor,
          });
        }
        if (glArSettledMinor > 0 && sale.customer_id) {
          refundGlLines.push({
            accountCode: 'AR',
            amountSignedMinor: -glArSettledMinor,
            partyId: sale.customer_id,
            partyRole: 'CUSTOMER',
          });
        }
        if (glAdvanceCreatedMinor > 0 && sale.customer_id) {
          refundGlLines.push({
            accountCode: 'CUSTOMER_ADVANCE',
            amountSignedMinor: -glAdvanceCreatedMinor,
            partyId: sale.customer_id,
            partyRole: 'CUSTOMER',
          });
        }

        nextRefundJeId = postBalancedJournalTx(ctx.sql, {
          sourceType: 'WARRANTY_REFUND',
          sourceId: claim.id,
          sourceNumber: claim.number,
          businessDate,
          description: `Warranty refund ${claim.number} (${claim.invoice_number})`,
          reference: claim.invoice_number,
          lines: refundGlLines,
          nowIso,
        });
        nextRefundMinor = input.refundMinor;
        nextRefundAccountId = refundAcct?.id ?? null;
        nextRefundAccountCode = refundWireCode;
        nextRefundAccountName = refundAcct?.name ?? null;
        nextRefundCreditMinor = input.refundCreditMinor;
      }
    }

    const nextVersion = claim.version + 1;
    const nextSettlement = isTerminal ? input.settlement : claim.settlement;
    const nextSettlementNote = isTerminal ? (input.settlementNote ?? input.note ?? claim.settlement_note) : claim.settlement_note;

    ctx.sql.exec(
      `UPDATE warranty_claims
       SET status = ?,
           handling = ?,
           route = ?,
           courier_name = ?,
           supplier_party_id = ?,
           supplier_name = ?,
           supplier_ref = ?,
           expected_date = ?,
           settlement = ?,
           settlement_note = ?,
           loaner_unit_id = ?,
           loaner_serial_no = ?,
           loaner_returned_at = ?,
           replacement_unit_id = ?,
           replacement_serial_no = ?,
           replacement_lot_id = ?,
           replacement_cost_minor = ?,
           replacement_journal_entry_id = ?,
           recovery_minor = ?,
           recovery_account_id = ?,
           recovery_account_code = ?,
           recovery_account_name = ?,
           recovery_journal_entry_id = ?,
           refund_minor = ?,
           refund_account_id = ?,
           refund_account_code = ?,
           refund_account_name = ?,
           refund_credit_minor = ?,
           refund_journal_entry_id = ?,
           settled_at = ?,
           version = ?,
           updated_at = ?
       WHERE id = ? AND version = ?`,
      input.toStatus,
      nextHandling,
      nextRoute,
      nextCourierName,
      nextSupplierPartyId,
      nextSupplierName,
      nextSupplierRef,
      effectiveExpectedDate,
      nextSettlement,
      nextSettlementNote,
      nextLoanerUnitId,
      nextLoanerSerialNo,
      nextLoanerReturnedAt,
      nextReplacementUnitId,
      nextReplacementSerialNo,
      nextReplacementLotId,
      nextReplacementCostMinor,
      nextReplacementJeId,
      nextRecoveryMinor,
      nextRecoveryAccountId,
      nextRecoveryAccountCode,
      nextRecoveryAccountName,
      nextRecoveryJeId,
      nextRefundMinor,
      nextRefundAccountId,
      nextRefundAccountCode,
      nextRefundAccountName,
      nextRefundCreditMinor,
      nextRefundJeId,
      nextSettledAt,
      nextVersion,
      nowIso,
      claim.id,
      claim.version,
    );

    ctx.sql.exec(
      `INSERT INTO warranty_claim_events (
         id, claim_id, from_status, to_status, note, meta_json, actor_id, actor_name, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      generateUlid(),
      claim.id,
      claim.status,
      input.toStatus,
      input.note ?? input.settlementNote,
      JSON.stringify({
        ...(input.loanerAction ? { loanerAction: input.loanerAction, loanerUnitId: nextLoanerUnitId, loanerSerialNo: nextLoanerSerialNo } : {}),
        ...(input.settlement ? { settlement: input.settlement } : {}),
        ...(nextReplacementUnitId ? { replacementUnitId: nextReplacementUnitId, replacementSerialNo: nextReplacementSerialNo } : {}),
        ...(nextRecoveryMinor > 0 ? { recoveryMinor: nextRecoveryMinor, recoveryAccountCode: nextRecoveryAccountCode } : {}),
        ...(nextRefundMinor > 0 || nextRefundCreditMinor > 0
          ? { refundMinor: nextRefundMinor, refundCreditMinor: nextRefundCreditMinor }
          : {}),
      }),
      actorId,
      actorName,
      nowIso,
    );

    const detail = hydrateWarrantyClaimDetailUnredacted(ctx.sql, claim.id, todayDate);
    saveIdempotency(ctx.sql, scopedKey, reqHash, 200, detail, nowIso);
    ctx.writeAudit(
      'warranty.claim.moved',
      claim.id,
      actorId,
      {
        number: claim.number,
        fromStatus: claim.status,
        toStatus: input.toStatus,
        loanerAction: input.loanerAction,
        settlement: input.settlement,
        replacementCostMinor: nextReplacementCostMinor,
        recoveryMinor: nextRecoveryMinor,
        refundMinor: nextRefundMinor,
        refundCreditMinor: nextRefundCreditMinor,
        version: nextVersion,
      },
      nowIso,
    );

    if (testHooks?.failBeforeCommit) {
      throw new DomainError('INJECTED_TX_FAILURE', 'Simulated failure before committing warranty move', 500);
    }

    return detail;
  });

  return projectWarrantyClaimDetail(unredacted, permissions);
}
