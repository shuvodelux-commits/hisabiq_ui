import { DomainError } from '../http/envelope.ts';
import type { PermissionCode } from '../domain/permissions.ts';
import { computeStockStatus, MAX_QTY_MILLI, roundHalfUpDiv } from '../domain/catalogValidation.ts';
import { canonicalWireAccountCode, MAX_MONEY_MINOR } from '../domain/moneyValidation.ts';
import {
  computeSaleAgeing,
  prorateInvoiceDiscount,
  validatePosProductQuery,
  validateSaleCreateInput,
  validateSaleDraftCreateInput,
  validateSaleDraftUpdateInput,
  validateSalesListQuery,
  validateSalesReturnCreateInput,
  validateSalesReturnListQuery,
  validateSaleVoidInput,
  type PosStockStatus,
  type SaleAgeing,
  type SaleOriginMode,
  type SalesReturnReason,
  type SaleStatus,
} from '../domain/salesValidation.ts';
import { generateUlid, isUlid } from '../domain/ulid.ts';
import { addCalendarMonths } from '../domain/warrantyValidation.ts';
import { ensureDefaultLocation } from './catalogStore.ts';
import { assertPeriodOpenTx, touchTenantWriteTx } from './backupPeriodStore.ts';
import { recordRecycleEntryTx } from './recycleBinStore.ts';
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

export interface SaleStoreContext {
  readonly sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  writeAudit(eventType: string, sourceId: string, actorId: string, payload: Record<string, unknown>, nowIso: string): void;
  getSettingValue(key: string, defaultVal: string): string;
}

// --- DTOs matching src/integration/saleMapping.ts, sale-draft-writes.ts, sales-invoices.ts, sales-invoice-detail.ts, returns.ts, sales-return-history.ts ---

export interface PosProductDto {
  id: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  brandName: string | null;
  categoryName: string | null;
  unitName: string;
  sellingPriceMinor: number;
  groupPriceMinor: number | null;
  qtyOnHand: number;
  sellableOwnedQty: number;
  minStockQty: number;
  stockStatus: PosStockStatus;
  hasImage: boolean;
  tracksSerial: boolean;
  searchText: string;
  purchasePriceMinor?: number;
}

export interface PosProductListDto {
  items: PosProductDto[];
  nextCursor: string | null;
  negativeStockPolicy: 'BLOCK' | 'WARN' | 'ALLOW';
}

export interface OpenCustomerInvoiceDto {
  id: string;
  number: string;
  businessDate: string;
  dueDate: string | null;
  grandTotalMinor: number;
  outstandingMinor: number;
}

export interface CustomerStandingDto {
  partyId: string | null;
  name: string | null;
  phone: string | null;
  dueMinor: number;
  advanceMinor: number;
  creditLimitMinor: number | null;
  openInvoices: OpenCustomerInvoiceDto[];
}

export interface SaleDraftDto {
  id: string;
  label: string;
  customerName: string | null;
  itemCount: number;
  grandTotalMinor: number;
  businessDate: string;
  savedAt: string;
  cart: Record<string, unknown>;
}

export interface SaleDraftDetailDto extends SaleDraftDto {
  version: number;
  updatedAt: string;
}

export interface SaleInvoiceRowDto {
  originMode: SaleOriginMode;
  id: string;
  number: string;
  partyId: string;
  customerName: string;
  customerPhone: string | null;
  businessDate: string;
  dueDate: string | null;
  status: SaleStatus;
  grandTotalMinor: number;
  paidMinor: number;
  dueMinor: number;
  ageing: SaleAgeing;
}

export interface SalesInvoicesListDto {
  items: SaleInvoiceRowDto[];
  nextCursor: string | null;
  totals: {
    salesMinor: number;
    receivedMinor: number;
    dueMinor: number;
    invoiceCount: number;
  };
}

export interface SaleDetailAllocationDto {
  sourceType: 'OWNED' | 'VENDOR' | 'NEGATIVE';
  qty: number;
  vendorPartyId: string | null;
  serialUnitIds: string[];
  id: string;
  ownedLotId: string | null;
  vendorStockReceiptId: string | null;
  vendorLotId: string | null;
  inventoryUnitId: string | null;
  serialNo: string | null;
  unitCostUsed: number | null;
}

export interface SaleDetailLineDto {
  id: string;
  productId: string;
  productName: string;
  displayName: string | null;
  unitName: string;
  qty: number;
  unitPriceMinor: number;
  lineDiscountMinor: number;
  lineTotalMinor: number;
  discountShareMinor: number;
  netAmountMinor: number;
  source: 'OWN_STOCK' | 'VENDOR_CONSIGNMENT';
  vendorPartyId: string | null;
  vendorName: string | null;
  isProvisionalCost: boolean;
  tracksSerial: boolean;
  allocations: SaleDetailAllocationDto[];
  costMinor?: number;
}

export interface SaleDetailPaymentDto {
  id: string;
  accountCode: string;
  accountName: string;
  accountType: 'CASH' | 'BANK';
  amountMinor: number;
}

export interface SaleDetailReceiptDto {
  id: string;
  number: string;
  businessDate: string;
  accountName: string;
  amountMinor: number;
}

export interface SaleDetailPresentationDto {
  customerDisplayName: string | null;
  customerPhone: string | null;
  customerGuardianName: string | null;
  customerAddress: string | null;
  deliveryAddress: string | null;
  courierName: string | null;
  deliveryInstruction: string | null;
  paymentNote: string | null;
  customLabel1: string | null;
  customValue1: string | null;
  customLabel2: string | null;
  customValue2: string | null;
  customLabel3: string | null;
  customValue3: string | null;
  lineNames: Array<{ saleLineId: string; displayName: string }>;
}

export interface SaleDetailDto {
  id: string;
  number: string;
  partyId: string;
  isWalkIn: boolean;
  customerName: string;
  customerPhone: string | null;
  customerGuardianName: string | null;
  customerAddress: string | null;
  businessDate: string;
  dueDate: string | null;
  status: SaleStatus;
  notes: string | null;
  lines: SaleDetailLineDto[];
  payments: SaleDetailPaymentDto[];
  itemsTotalMinor: number;
  discountMinor: number;
  grandTotalMinor: number;
  paidMinor: number;
  dueMinor: number;
  changeMinor: number;
  advanceMinor: number;
  ageing: SaleAgeing;
  version: number;
  presentation: SaleDetailPresentationDto | null;
  receipts: SaleDetailReceiptDto[];
  warnings: string[];
  originMode: SaleOriginMode;
  originDeviceName: string | null;
  originDeviceCode: string | null;
  deviceCreatedAt: string | null;
  sourceQuotationId?: string;
  sourceQuotationNumber?: string;
  cogsMinor?: number;
  profitMinor?: number;
}

export interface ReturnableSaleLineDto {
  saleLineId: string;
  productId: string;
  productName: string;
  unitName: string;
  qtySold: number;
  qtyReturned: number;
  valueReturnedMinor: number;
  qtyReturnable: number;
  unitPriceMinor: number;
  netAmountMinor: number;
  returnable: boolean;
  tracksSerial: boolean;
  serials: Array<{
    id: string;
    serialNo: string;
    sourceType: 'OWNED' | 'VENDOR';
    vendorPartyId: string | null;
  }>;
}

export interface ReturnableSaleDto {
  saleId: string;
  number: string;
  businessDate: string;
  customerName: string;
  customerPhone: string | null;
  customerAddress: string | null;
  customerGuardianName: string | null;
  partyId: string;
  isWalkIn: boolean;
  grandTotalMinor: number;
  dueMinor: number;
  lines: ReturnableSaleLineDto[];
  refundLimit: {
    perReturnMinor: number | null;
    perDayMinor: number | null;
    usedTodayMinor: number;
  };
}

export interface SalesReturnLineDto {
  id: string;
  saleLineId: string;
  productId: string;
  productName: string;
  unitName: string;
  qty: number;
  valueMinor: number;
}

export interface SalesReturnDto {
  id: string;
  number: string;
  saleId: string;
  saleNumber: string;
  partyId: string;
  customerName: string;
  businessDate: string;
  reason: SalesReturnReason;
  note: string | null;
  returnValueMinor: number;
  refundMinor: number;
  creditMinor: number;
  refundAccountCode: string | null;
  refundAccountName: string | null;
  approvedByName: string | null;
  lines: SalesReturnLineDto[];
  createdAt: string;
}

export interface SalesReturnHistoryDto {
  returns: SalesReturnDto[];
  nextCursor: string | null;
  totalValueMinor: number;
  totalRefundMinor: number;
}

// --- Internal helpers ---

interface PartyCustomerRow {
  [key: string]: SqlStorageValue;
  id: string;
  name: string;
  phone: string | null;
  address: string | null;
  guardian_name: string | null;
  credit_limit_minor: number | null;
  status: 'ACTIVE' | 'INACTIVE';
  is_system_reserved: number;
}

interface SaleRow {
  [key: string]: SqlStorageValue;
  id: string;
  invoice_no: string;
  business_date: string;
  customer_id: string | null;
  is_walk_in: number;
  customer_name: string;
  customer_phone: string | null;
  customer_guardian_name: string | null;
  customer_address: string | null;
  due_date: string | null;
  notes: string | null;
  subtotal_minor: number;
  discount_minor: number;
  rounding_minor: number;
  grand_total_minor: number;
  paid_minor: number;
  due_minor: number;
  change_minor: number;
  advance_minor: number;
  cogs_minor: number;
  status: SaleStatus;
  origin_mode: SaleOriginMode;
  origin_device_name: string | null;
  origin_device_code: string | null;
  device_created_at: string | null;
  source_quotation_id: string | null;
  source_quotation_number: string | null;
  presentation_json: string | null;
  warnings_json: string;
  journal_entry_id: string | null;
  void_journal_entry_id: string | null;
  void_reason: string | null;
  voided_at: string | null;
  version: number;
  created_by_id: string | null;
  created_by_name: string | null;
  created_at: string;
  updated_at: string;
}

interface SaleLineRow {
  [key: string]: SqlStorageValue;
  id: string;
  sale_id: string;
  line_no: number;
  product_id: string;
  product_name: string;
  display_name: string | null;
  unit_name: string;
  qty_milli: number;
  unit_price_minor: number;
  line_discount_minor: number;
  line_total_minor: number;
  discount_share_minor: number;
  net_amount_minor: number;
  unit_cost_subminor: number;
  cost_minor: number;
  source: 'OWN_STOCK' | 'VENDOR_CONSIGNMENT';
  vendor_party_id: string | null;
  vendor_name: string | null;
  is_provisional_cost: number;
  tracks_serial: number;
}

function ensureWalkInCustomerTx(sql: SqlStorage, nowIso: string): PartyCustomerRow {
  const existing = sql
    .exec<PartyCustomerRow>(
      `SELECT p.id, p.name, p.phone, p.address, p.guardian_name, p.credit_limit_minor, p.status, p.is_system_reserved
       FROM parties p
       JOIN party_roles pr ON pr.party_id = p.id
       WHERE p.is_system_reserved = 1 AND pr.role = 'CUSTOMER'
       LIMIT 1`,
    )
    .toArray()[0];
  if (existing) return existing;

  const id = generateUlid();
  sql.exec(
    `INSERT INTO parties (
       id, name, name_norm, phone, phone_norm, address, guardian_name, nid, email, notes,
       customer_group_id, credit_limit_minor, status, is_system_reserved, version, created_at, updated_at
     ) VALUES (?, 'Walk-in Customer', 'walk-in customer', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'ACTIVE', 1, 1, ?, ?)`,
    id,
    nowIso,
    nowIso,
  );
  sql.exec(
    `INSERT INTO party_roles (party_id, role, created_at) VALUES (?, 'CUSTOMER', ?)`,
    id,
    nowIso,
  );
  return {
    id,
    name: 'Walk-in Customer',
    phone: null,
    address: null,
    guardian_name: null,
    credit_limit_minor: null,
    status: 'ACTIVE',
    is_system_reserved: 1,
  };
}

function readCustomerParty(sql: SqlStorage, partyId: string): PartyCustomerRow | null {
  return (
    sql
      .exec<PartyCustomerRow>(
        `SELECT p.id, p.name, p.phone, p.address, p.guardian_name, p.credit_limit_minor, p.status, p.is_system_reserved
         FROM parties p
         JOIN party_roles pr ON pr.party_id = p.id
         WHERE p.id = ? AND pr.role = 'CUSTOMER'
         LIMIT 1`,
        partyId,
      )
      .toArray()[0] ?? null
  );
}

function readCustomerJournalStanding(
  sql: SqlStorage,
  partyId: string,
): { dueMinor: number; advanceMinor: number } {
  const arRow = sql
    .exec<{ s: number }>(
      `SELECT COALESCE(SUM(amount_signed_minor), 0) AS s
       FROM journal_lines
       WHERE party_id = ? AND account_code = 'AR'`,
      partyId,
    )
    .one();
  const advRow = sql
    .exec<{ s: number }>(
      `SELECT COALESCE(SUM(amount_signed_minor), 0) AS s
       FROM journal_lines
       WHERE party_id = ? AND account_code = 'CUSTOMER_ADVANCE'`,
      partyId,
    )
    .one();
  return {
    dueMinor: Math.max(0, Number(arRow.s)),
    advanceMinor: Math.max(0, -Number(advRow.s)),
  };
}

function redactSaleDetailCost(dto: SaleDetailDto, canViewCost: boolean): SaleDetailDto {
  if (canViewCost) return dto;
  const copy: SaleDetailDto = {
    ...dto,
    lines: dto.lines.map((line) => {
      const { costMinor: _c, ...rest } = line;
      return {
        ...rest,
        allocations: rest.allocations.map((alloc) => ({
          ...alloc,
          unitCostUsed: null,
        })),
      };
    }),
  };
  delete copy.cogsMinor;
  delete copy.profitMinor;
  return copy;
}

function resolveSaleGrandTotalMinor(sale: {
  grand_total_minor: number;
  subtotal_minor: number;
  discount_minor: number;
  rounding_minor: number;
}): number {
  if (sale.grand_total_minor === 0 && sale.discount_minor === 0 && sale.rounding_minor === 0 && sale.subtotal_minor > 0) {
    return sale.subtotal_minor;
  }
  return sale.grand_total_minor;
}

function assertSafeMoneyTotal(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_MONEY_MINOR) {
    throw new DomainError('VALIDATION_ERROR', `${field} exceeds maximum allowed monetary range`, 400, { field });
  }
  return value;
}

/**
 * Reconciles invoice whole-taka roundingMinor into sale_lines.netAmountMinor so
 * SUM(sale_lines.netAmountMinor) === grandTotalMinor ALWAYS (prevents P0-1 return rounding exploit/drift).
 */
function distributeRoundingIntoLines(
  lines: Array<{ netAmountMinor: number }>,
  roundingMinor: number,
  grandTotalMinor: number,
): void {
  if (lines.length === 0 || roundingMinor === 0) return;
  if (grandTotalMinor === 0) {
    for (const l of lines) l.netAmountMinor = 0;
    return;
  }
  // Order indices by largest netAmountMinor descending for deterministic absorption without going negative
  const indices = lines.map((_, idx) => idx).sort((a, b) => lines[b].netAmountMinor - lines[a].netAmountMinor || a - b);
  if (roundingMinor > 0) {
    lines[indices[0]].netAmountMinor += roundingMinor;
    return;
  }
  let rem = -roundingMinor;
  for (const idx of indices) {
    if (rem <= 0) break;
    const deduct = Math.min(rem, lines[idx].netAmountMinor);
    lines[idx].netAmountMinor -= deduct;
    rem -= deduct;
  }
}

function readActorRefundCaps(
  sql: SqlStorage,
  actorId: string,
  operationalTodayDate: string,
  targetBusinessDate?: string,
): { perReturnMinor: number | null; perDayMinor: number | null; usedTodayMinor: number; effectiveDailyUsedMinor: number } {
  const roleRow = sql
    .exec<{
      cash_refund_per_return_minor: number | null;
      cash_refund_per_day_minor: number | null;
    }>(
      `SELECT r.cash_refund_per_return_minor, r.cash_refund_per_day_minor
       FROM tenant_users u
       JOIN roles r ON r.id = u.role_id
       WHERE u.user_id = ?
       LIMIT 1`,
      actorId,
    )
    .toArray()[0];

  const usedOpRow = sql
    .exec<{ total: number }>(
      `SELECT COALESCE(SUM(sr.refund_minor), 0) AS total
       FROM sales_returns sr
       JOIN money_accounts ma ON ma.id = sr.refund_account_id
       WHERE sr.created_by_id = ? AND sr.operational_date = ? AND ma.type = 'CASH'`,
      actorId,
      operationalTodayDate,
    )
    .one();
  const usedTodayMinor = Number(usedOpRow.total);

  let usedOnBizDate = 0;
  if (targetBusinessDate) {
    const usedBizRow = sql
      .exec<{ total: number }>(
        `SELECT COALESCE(SUM(sr.refund_minor), 0) AS total
         FROM sales_returns sr
         JOIN money_accounts ma ON ma.id = sr.refund_account_id
         WHERE sr.created_by_id = ? AND sr.business_date = ? AND ma.type = 'CASH'`,
        actorId,
        targetBusinessDate,
      )
      .one();
    usedOnBizDate = Number(usedBizRow.total);
  }

  return {
    perReturnMinor: roleRow ? roleRow.cash_refund_per_return_minor : 0,
    perDayMinor: roleRow ? roleRow.cash_refund_per_day_minor : 0,
    usedTodayMinor,
    effectiveDailyUsedMinor: Math.max(usedTodayMinor, usedOnBizDate),
  };
}

function resolveOfferPrice(
  unitPriceMinor: number,
  offerEnabled: number,
  offerPriceMinor: number | null,
  offerStartDate: string | null,
  offerEndDate: string | null,
  businessDate: string,
): number {
  if (offerEnabled !== 1 || offerPriceMinor === null) return unitPriceMinor;
  if (offerStartDate && businessDate < offerStartDate) return unitPriceMinor;
  if (offerEndDate && businessDate > offerEndDate) return unitPriceMinor;
  return offerPriceMinor;
}

// ============================================================================
// 1. POS PRODUCT SEARCH & CUSTOMER STANDING
// ============================================================================

export async function readPosProducts(
  ctx: SaleStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  rawQuery: Record<string, string | undefined>,
): Promise<PosProductListDto> {
  requirePerm(permissions, 'sale.invoice.view');
  const query = validatePosProductQuery(rawQuery);
  const canViewCost = permissions.has('inventory.cost.view');
  const allowNegative = ctx.getSettingValue('allow_negative_stock', 'off') === 'on';
  const negativeStockPolicy: 'BLOCK' | 'WARN' | 'ALLOW' = allowNegative ? 'ALLOW' : 'BLOCK';
  const today = readTenantBusinessDate(ctx.sql);

  const fingerprint = (
    await sha256Hex(
      JSON.stringify({
        search: query.search,
        barcode: query.barcode,
        categoryId: query.categoryId,
        brandId: query.brandId,
        stockStatus: query.stockStatus,
        customerPartyId: query.customerPartyId,
      }),
    )
  ).slice(0, 24);

  if (query.rankedCursor && query.rankedCursor.fingerprint !== fingerprint) {
    throw new DomainError('VALIDATION_ERROR', 'Cursor fingerprint does not match current query', 400, {
      field: 'cursor',
    });
  }

  const where: string[] = ["p.deleted_at IS NULL", "p.status = 'ACTIVE'"];
  const params: SqlStorageValue[] = [];

  if (query.categoryId) {
    where.push('p.category_id = ?');
    params.push(query.categoryId);
  }
  if (query.brandId) {
    where.push('p.brand_id = ?');
    params.push(query.brandId);
  }
  if (query.barcode) {
    where.push(
      `(LOWER(p.barcode) = LOWER(?) OR EXISTS (SELECT 1 FROM product_unit_profiles pup WHERE pup.product_id = p.id AND LOWER(pup.barcode) = LOWER(?)))`,
    );
    params.push(query.barcode, query.barcode);
  }
  if (query.search) {
    const pat = `%${escapeLike(query.search.toLowerCase())}%`;
    where.push(
      `(LOWER(p.name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(p.name_bn, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(p.sku, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(p.barcode, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(b.name, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(c.name, '')) LIKE ? ESCAPE '\\')`,
    );
    params.push(pat, pat, pat, pat, pat, pat);
  }

  interface RawPosProductRow {
    [key: string]: SqlStorageValue;
    id: string;
    name: string;
    name_bn: string | null;
    sku: string | null;
    barcode: string | null;
    brand_name: string | null;
    category_name: string | null;
    unit_name: string | null;
    unit_price_minor: number;
    purchase_price_minor: number;
    offer_enabled: number;
    offer_price_minor: number | null;
    offer_start_date: string | null;
    offer_end_date: string | null;
    stock_qty_milli: number;
    min_stock_milli: number;
    image_r2_key: string | null;
    tracks_serial: number;
  }

  const rows = ctx.sql
    .exec<RawPosProductRow>(
      `SELECT
         p.id, p.name, p.name_bn, p.sku, p.barcode,
         b.name AS brand_name, c.name AS category_name, u.name AS unit_name,
         p.unit_price_minor, p.purchase_price_minor,
         p.offer_enabled, p.offer_price_minor, p.offer_start_date, p.offer_end_date,
         p.stock_qty_milli, p.min_stock_milli, p.image_r2_key, p.tracks_serial
       FROM products p
       LEFT JOIN brands b ON b.id = p.brand_id
       LEFT JOIN categories c ON c.id = p.category_id
       LEFT JOIN units u ON u.id = p.base_unit_id
       WHERE ${where.join(' AND ')}
       ORDER BY p.id ASC`,
      ...params,
    )
    .toArray();

  const searchLower = query.search ? query.search.toLowerCase() : null;
  const barcodeLower = query.barcode ? query.barcode.toLowerCase() : null;

  interface ScoredPosItem {
    score: number;
    dto: PosProductDto;
  }

  const scored: ScoredPosItem[] = [];
  for (const r of rows) {
    const status = computeStockStatus(r.stock_qty_milli, r.min_stock_milli);
    if (query.stockStatus && status !== query.stockStatus) continue;

    const sellingPriceMinor = resolveOfferPrice(
      r.unit_price_minor,
      r.offer_enabled,
      r.offer_price_minor,
      r.offer_start_date,
      r.offer_end_date,
      today,
    );
    const searchText = [r.name, r.name_bn, r.sku, r.barcode, r.brand_name, r.category_name]
      .filter((part): part is string => typeof part === 'string' && part.length > 0)
      .join(' ')
      .toLowerCase();

    const dto: PosProductDto = {
      id: r.id,
      name: r.name,
      sku: r.sku,
      barcode: r.barcode,
      brandName: r.brand_name,
      categoryName: r.category_name,
      unitName: r.unit_name ?? 'Pcs',
      sellingPriceMinor,
      groupPriceMinor: null,
      qtyOnHand: r.stock_qty_milli,
      sellableOwnedQty: Math.max(0, r.stock_qty_milli),
      minStockQty: r.min_stock_milli,
      stockStatus: status,
      hasImage: r.image_r2_key !== null,
      tracksSerial: r.tracks_serial === 1,
      searchText,
    };
    if (canViewCost) {
      dto.purchasePriceMinor = r.purchase_price_minor;
    }

    let score = 100;
    const term = barcodeLower ?? searchLower;
    if (term) {
      const nameLower = r.name.toLowerCase();
      const skuLower = (r.sku ?? '').toLowerCase();
      const bcLower = (r.barcode ?? '').toLowerCase();
      if (bcLower === term || skuLower === term) {
        score = 1000;
      } else if (nameLower.startsWith(term)) {
        score = 800;
      } else if (skuLower.startsWith(term) || bcLower.startsWith(term)) {
        score = 700;
      } else {
        score = 500;
      }
    }
    if (r.stock_qty_milli > 0) {
      score += 10;
    }
    scored.push({ score, dto });
  }

  if (query.rankingMode === 'LEGACY') {
    const filtered = query.cursor ? scored.filter((item) => item.dto.id > query.cursor!) : scored;
    const hasMore = filtered.length > query.limit;
    const page = hasMore ? filtered.slice(0, query.limit) : filtered;
    const nextCursor = hasMore && page.length > 0 ? page[page.length - 1].dto.id : null;
    return {
      items: page.map((entry) => entry.dto),
      nextCursor,
      negativeStockPolicy,
    };
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.dto.id < b.dto.id ? -1 : a.dto.id > b.dto.id ? 1 : 0;
  });

  const filtered = query.rankedCursor
    ? scored.filter(
        (item) =>
          item.score < query.rankedCursor!.score ||
          (item.score === query.rankedCursor!.score && item.dto.id > query.rankedCursor!.id),
      )
    : scored;
  const hasMore = filtered.length > query.limit;
  const page = hasMore ? filtered.slice(0, query.limit) : filtered;
  const last = page.length > 0 ? page[page.length - 1] : null;
  const nextCursor = hasMore && last ? `v2.${last.score}.${last.dto.id}.${fingerprint}` : null;

  return {
    items: page.map((entry) => entry.dto),
    nextCursor,
    negativeStockPolicy,
  };
}

export function readCustomerStanding(
  ctx: SaleStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  partyId: string,
): CustomerStandingDto {
  requirePerm(permissions, 'party.customer.view');
  if (!isUlid(partyId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid customer partyId', 400, { field: 'partyId' });
  }
  const customer = readCustomerParty(ctx.sql, partyId);
  if (!customer) {
    throw new DomainError('NOT_FOUND', 'Customer not found', 404);
  }
  const { dueMinor, advanceMinor } = readCustomerJournalStanding(ctx.sql, customer.id);
  const openRows = ctx.sql
    .exec<{
      id: string;
      invoice_no: string;
      business_date: string;
      due_date: string | null;
      grand_total_minor: number;
      subtotal_minor: number;
      discount_minor: number;
      rounding_minor: number;
      due_minor: number;
    }>(
      `SELECT id, invoice_no, business_date, due_date, grand_total_minor, subtotal_minor, discount_minor, rounding_minor, due_minor
       FROM sales
       WHERE customer_id = ? AND status = 'POSTED' AND due_minor > 0
       ORDER BY business_date ASC, id ASC`,
      customer.id,
    )
    .toArray();

  return {
    partyId: customer.id,
    name: customer.name,
    phone: customer.phone,
    dueMinor,
    advanceMinor,
    creditLimitMinor: customer.credit_limit_minor,
    openInvoices: openRows.map((row) => ({
      id: row.id,
      number: row.invoice_no,
      businessDate: row.business_date,
      dueDate: row.due_date,
      grandTotalMinor: resolveSaleGrandTotalMinor(row),
      outstandingMinor: row.due_minor,
    })),
  };
}

// ============================================================================
// 2. NON-POSTING SALE DRAFTS (MOD-007 M7-02A / M7-03)
// ============================================================================

interface SaleDraftRow {
  [key: string]: SqlStorageValue;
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
}

function mapDraftEightKeys(row: SaleDraftRow): SaleDraftDto {
  return {
    id: row.id,
    label: row.label,
    customerName: row.customer_name,
    itemCount: row.item_count,
    grandTotalMinor: row.grand_total_minor,
    businessDate: row.business_date,
    savedAt: row.saved_at,
    cart: JSON.parse(row.cart_json) as Record<string, unknown>,
  };
}

function mapDraftDetailTenKeys(row: SaleDraftRow): SaleDraftDetailDto {
  return {
    ...mapDraftEightKeys(row),
    version: row.version,
    updatedAt: row.updated_at,
  };
}

export function listSaleDrafts(
  ctx: SaleStoreContext,
  permissions: ReadonlySet<PermissionCode>,
): SaleDraftDto[] {
  requirePerm(permissions, 'sale.invoice.view');
  const rows = ctx.sql
    .exec<SaleDraftRow>('SELECT * FROM sale_drafts ORDER BY saved_at DESC, id DESC LIMIT 200')
    .toArray();
  return rows.map(mapDraftEightKeys);
}

export async function createSaleDraftTx(
  ctx: SaleStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  actorId: string,
  operationIdHeader: string | null,
  rawBody: unknown,
): Promise<SaleDraftDto> {
  requirePerm(permissions, 'sale.invoice.create');
  const opId = resolveOperationId(operationIdHeader, null);
  const input = validateSaleDraftCreateInput(rawBody);
  const scopedKey = `sale_draft:${opId}`;
  const reqHash = await sha256Hex(JSON.stringify(input));

  return ctx.transactionSync(() => {
    const replay = readIdempotencyHit<SaleDraftDto>(ctx.sql, scopedKey, reqHash);
    if (replay) return replay;

    const id = generateUlid();
    const nowIso = new Date().toISOString();
    const businessDate = readTenantBusinessDate(ctx.sql);

    ctx.sql.exec(
      `INSERT INTO sale_drafts (
         id, label, customer_name, item_count, grand_total_minor, business_date,
         cart_json, version, created_by_id, saved_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      id,
      input.label,
      input.customerName,
      input.itemCount,
      input.grandTotalMinor,
      businessDate,
      input.cartJson,
      actorId,
      nowIso,
      nowIso,
    );

    const dto: SaleDraftDto = {
      id,
      label: input.label,
      customerName: input.customerName,
      itemCount: input.itemCount,
      grandTotalMinor: input.grandTotalMinor,
      businessDate,
      savedAt: nowIso,
      cart: input.cart,
    };
    saveIdempotency(ctx.sql, scopedKey, reqHash, 201, dto, nowIso);
    ctx.writeAudit(
      'sale.draft.created',
      id,
      actorId,
      { id, label: input.label, itemCount: input.itemCount, grandTotalMinor: input.grandTotalMinor },
      nowIso,
    );
    return dto;
  });
}

export function readSaleDraftDetail(
  ctx: SaleStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  draftId: string,
): SaleDraftDetailDto {
  requirePerm(permissions, 'sale.invoice.view');
  if (!isUlid(draftId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid draft id', 400, { field: 'id' });
  }
  const row = ctx.sql.exec<SaleDraftRow>('SELECT * FROM sale_drafts WHERE id = ? LIMIT 1', draftId).toArray()[0];
  if (!row) {
    throw new DomainError('NOT_FOUND', 'Sale draft not found', 404);
  }
  return mapDraftDetailTenKeys(row);
}

export function updateSaleDraftTx(
  ctx: SaleStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  actorId: string,
  draftId: string,
  rawBody: unknown,
): SaleDraftDetailDto {
  requirePerm(permissions, 'sale.invoice.create');
  if (!isUlid(draftId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid draft id', 400, { field: 'id' });
  }
  const input = validateSaleDraftUpdateInput(rawBody);

  return ctx.transactionSync(() => {
    const existing = ctx.sql
      .exec<SaleDraftRow>('SELECT * FROM sale_drafts WHERE id = ? LIMIT 1', draftId)
      .toArray()[0];
    if (!existing) {
      throw new DomainError('NOT_FOUND', 'Sale draft not found', 404);
    }
    if (existing.version !== input.expectedVersion) {
      throw new DomainError(
        'VERSION_CONFLICT',
        `Draft version conflict: expected ${input.expectedVersion}, found ${existing.version}`,
        409,
        { expectedVersion: String(input.expectedVersion), currentVersion: String(existing.version) },
      );
    }

    const nowIso = new Date().toISOString();
    const nextVersion = existing.version + 1;
    ctx.sql.exec(
      `UPDATE sale_drafts
       SET label = ?, customer_name = ?, item_count = ?, grand_total_minor = ?,
           cart_json = ?, version = ?, updated_at = ?
       WHERE id = ? AND version = ?`,
      input.label,
      input.customerName,
      input.itemCount,
      input.grandTotalMinor,
      input.cartJson,
      nextVersion,
      nowIso,
      draftId,
      existing.version,
    );

    ctx.writeAudit(
      'sale.draft.updated',
      draftId,
      actorId,
      { id: draftId, version: nextVersion, itemCount: input.itemCount, grandTotalMinor: input.grandTotalMinor },
      nowIso,
    );

    return {
      id: existing.id,
      label: input.label,
      customerName: input.customerName,
      itemCount: input.itemCount,
      grandTotalMinor: input.grandTotalMinor,
      businessDate: existing.business_date,
      savedAt: existing.saved_at,
      cart: input.cart,
      version: nextVersion,
      updatedAt: nowIso,
    };
  });
}

export function deleteSaleDraftTx(
  ctx: SaleStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  actorId: string,
  draftId: string,
): { deleted: true; id: string } {
  requirePerm(permissions, 'sale.invoice.create');
  if (!isUlid(draftId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid draft id', 400, { field: 'id' });
  }
  return ctx.transactionSync(() => {
    const existing = ctx.sql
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
      }>('SELECT * FROM sale_drafts WHERE id = ? LIMIT 1', draftId)
      .toArray()[0];
    if (!existing) {
      throw new DomainError('NOT_FOUND', 'Sale draft not found', 404);
    }
    const nowIso = new Date().toISOString();
    ctx.sql.exec('DELETE FROM sale_drafts WHERE id = ?', draftId);
    recordRecycleEntryTx(ctx.sql, {
      entityKind: 'SALE_DRAFT',
      module: 'SALES',
      sourceId: existing.id,
      label: existing.label,
      summary: {
        customerName: existing.customer_name,
        itemCount: existing.item_count,
        grandTotalMinor: existing.grand_total_minor,
        businessDate: existing.business_date,
      },
      snapshot: { ...existing },
      actorId,
      actorName: readActorDisplayName(ctx.sql, actorId),
      nowIso,
    });
    ctx.writeAudit('sale.draft.deleted', draftId, actorId, { id: draftId, label: existing.label }, nowIso);
    return { deleted: true, id: draftId };
  });
}

// ============================================================================
// 3. ATOMIC POSTED SALES, LIST, DETAIL & VOID (MOD-007 & MOD-009)
// ============================================================================

function loadSaleDetailInternal(
  sql: SqlStorage,
  saleId: string,
  todayDate: string,
  canViewCost: boolean,
): SaleDetailDto {
  const sale = sql.exec<SaleRow>('SELECT * FROM sales WHERE id = ? LIMIT 1', saleId).toArray()[0];
  if (!sale) {
    throw new DomainError('NOT_FOUND', 'Sale invoice not found', 404);
  }

  const lineRows = sql
    .exec<SaleLineRow>('SELECT * FROM sale_lines WHERE sale_id = ? ORDER BY line_no ASC, id ASC', saleId)
    .toArray();

  const allocRows = sql
    .exec<{
      id: string;
      sale_line_id: string;
      source_type: 'OWNED' | 'VENDOR' | 'NEGATIVE';
      qty_milli: number;
      owned_lot_id: string | null;
      vendor_party_id: string | null;
      vendor_stock_receipt_id: string | null;
      vendor_lot_id: string | null;
      inventory_unit_id: string | null;
      serial_no: string | null;
      serial_unit_ids_json: string;
      unit_cost_used: number | null;
    }>(
      `SELECT sla.*
       FROM sale_line_allocations sla
       JOIN sale_lines sl ON sl.id = sla.sale_line_id
       WHERE sl.sale_id = ?
       ORDER BY sla.created_at ASC, sla.id ASC`,
      saleId,
    )
    .toArray();

  const allocByLine = new Map<string, SaleDetailAllocationDto[]>();
  for (const a of allocRows) {
    const list = allocByLine.get(a.sale_line_id) ?? [];
    list.push({
      sourceType: a.source_type,
      qty: a.qty_milli,
      vendorPartyId: a.vendor_party_id,
      serialUnitIds: JSON.parse(a.serial_unit_ids_json || '[]') as string[],
      id: a.id,
      ownedLotId: a.owned_lot_id,
      vendorStockReceiptId: a.vendor_stock_receipt_id,
      vendorLotId: a.vendor_lot_id,
      inventoryUnitId: a.inventory_unit_id,
      serialNo: a.serial_no,
      unitCostUsed: canViewCost ? a.unit_cost_used : null,
    });
    allocByLine.set(a.sale_line_id, list);
  }

  const paymentRows = sql
    .exec<{
      id: string;
      account_code: string;
      account_name: string;
      account_type: 'CASH' | 'BANK';
      amount_minor: number;
    }>('SELECT id, account_code, account_name, account_type, amount_minor FROM sale_payments WHERE sale_id = ? ORDER BY id ASC', saleId)
    .toArray();

  // Join live non-voided customer receipts allocated to this saleId
  const receipts: SaleDetailReceiptDto[] = [];
  if (sale.customer_id) {
    const cpRows = sql
      .exec<{
        id: string;
        number: string;
        business_date: string;
        account_name: string;
        allocations_json: string;
      }>(
        `SELECT cp.id, cp.number, cp.business_date, ma.name AS account_name, cp.allocations_json
         FROM customer_payments cp
         JOIN money_accounts ma ON ma.id = cp.account_id
         WHERE cp.customer_party_id = ? AND cp.status = 'POSTED'
         ORDER BY cp.business_date ASC, cp.id ASC`,
        sale.customer_id,
      )
      .toArray();
    for (const cp of cpRows) {
      const allocs = JSON.parse(cp.allocations_json || '[]') as Array<{
        saleId: string;
        amountMinor: number;
      }>;
      const match = allocs.find((x) => x.saleId === sale.id);
      if (match && match.amountMinor > 0) {
        receipts.push({
          id: cp.id,
          number: cp.number,
          businessDate: cp.business_date,
          accountName: cp.account_name,
          amountMinor: match.amountMinor,
        });
      }
    }
  }

  const lineDtos: SaleDetailLineDto[] = lineRows.map((l) => {
    const base: SaleDetailLineDto = {
      id: l.id,
      productId: l.product_id,
      productName: l.product_name,
      displayName: l.display_name,
      unitName: l.unit_name,
      qty: l.qty_milli,
      unitPriceMinor: l.unit_price_minor,
      lineDiscountMinor: l.line_discount_minor,
      lineTotalMinor: l.line_total_minor,
      discountShareMinor: l.discount_share_minor,
      netAmountMinor: l.net_amount_minor,
      source: l.source,
      vendorPartyId: l.vendor_party_id,
      vendorName: l.vendor_name,
      isProvisionalCost: l.is_provisional_cost === 1,
      tracksSerial: l.tracks_serial === 1,
      allocations: allocByLine.get(l.id) ?? [],
    };
    if (canViewCost) {
      base.costMinor = l.cost_minor;
    }
    return base;
  });

  const lineNames = lineRows
    .filter((l) => l.display_name !== null && l.display_name.trim().length > 0)
    .map((l) => ({ saleLineId: l.id, displayName: l.display_name! }));

  let presentation: SaleDetailPresentationDto | null = null;
  if (sale.presentation_json) {
    const parsed = JSON.parse(sale.presentation_json) as Omit<SaleDetailPresentationDto, 'lineNames'>;
    presentation = { ...parsed, lineNames };
  } else if (lineNames.length > 0) {
    presentation = {
      customerDisplayName: null,
      customerPhone: null,
      customerGuardianName: null,
      customerAddress: null,
      deliveryAddress: null,
      courierName: null,
      deliveryInstruction: null,
      paymentNote: null,
      customLabel1: null,
      customValue1: null,
      customLabel2: null,
      customValue2: null,
      customLabel3: null,
      customValue3: null,
      lineNames,
    };
  }

  const grandTotalMinor = resolveSaleGrandTotalMinor(sale);
  const partyId = sale.customer_id ?? ensureWalkInCustomerTx(sql, sale.created_at).id;

  const detail: SaleDetailDto = {
    id: sale.id,
    number: sale.invoice_no,
    partyId,
    isWalkIn: sale.is_walk_in === 1,
    customerName: sale.customer_name,
    customerPhone: sale.customer_phone,
    customerGuardianName: sale.customer_guardian_name,
    customerAddress: sale.customer_address,
    businessDate: sale.business_date,
    dueDate: sale.due_date,
    status: sale.status,
    notes: sale.notes,
    lines: lineDtos,
    payments: paymentRows.map((p) => ({
      id: p.id,
      accountCode: p.account_code,
      accountName: p.account_name,
      accountType: p.account_type,
      amountMinor: p.amount_minor,
    })),
    itemsTotalMinor: sale.subtotal_minor,
    discountMinor: sale.discount_minor,
    grandTotalMinor,
    paidMinor: sale.paid_minor,
    dueMinor: sale.due_minor,
    changeMinor: sale.change_minor,
    advanceMinor: sale.advance_minor,
    ageing: computeSaleAgeing(sale.due_date, sale.business_date, sale.status, sale.due_minor, todayDate),
    version: sale.version,
    presentation,
    receipts,
    warnings: JSON.parse(sale.warnings_json || '[]') as string[],
    originMode: sale.origin_mode,
    originDeviceName: sale.origin_device_name,
    originDeviceCode: sale.origin_device_code,
    deviceCreatedAt: sale.device_created_at,
    ...(sale.source_quotation_id && sale.source_quotation_number
      ? {
          sourceQuotationId: sale.source_quotation_id,
          sourceQuotationNumber: sale.source_quotation_number,
        }
      : {}),
  };

  if (canViewCost) {
    detail.cogsMinor = sale.cogs_minor;
    detail.profitMinor = grandTotalMinor - sale.cogs_minor;
  }

  return detail;
}

export async function postSaleTx(
  ctx: SaleStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  actorId: string,
  operationIdHeader: string | null,
  rawBody: unknown,
  testHooks?: {
    failAfterJournal?: boolean;
    beforePostInTx?: (sql: SqlStorage) => void;
    afterPostInTx?: (sql: SqlStorage, detail: SaleDetailDto) => void;
  },
): Promise<SaleDetailDto> {
  requirePerm(permissions, 'sale.invoice.create');
  const input = validateSaleCreateInput(rawBody);
  const opId = resolveOperationId(operationIdHeader, input.operationId);

  // Enforce payment account-type visibility BEFORE DB lookups or idempotency replay
  for (const pay of input.payments) {
    if (pay.accountParsed.prefix === 'LOAN') {
      throw new DomainError('VALIDATION_ERROR', 'Loan accounts cannot be used for POS sale payments', 400, {
        field: 'payments',
      });
    }
    requirePrefixViewPerm(permissions, pay.accountParsed.prefix);
  }

  const canViewCost = permissions.has('inventory.cost.view');
  const scopedKey = `sale_post:${opId}`;
  const reqHash = await sha256Hex(JSON.stringify(input));

  const fullResult = ctx.transactionSync(() => {
    testHooks?.beforePostInTx?.(ctx.sql);
    const replay = readIdempotencyHit<SaleDetailDto>(ctx.sql, scopedKey, reqHash);
    if (replay) {
      testHooks?.afterPostInTx?.(ctx.sql, replay);
      return replay;
    }

    const nowIso = new Date().toISOString();
    const todayDate = readTenantBusinessDate(ctx.sql);
    const businessDate = input.businessDate ?? todayDate;
    assertPeriodOpenTx(ctx.sql, businessDate, 'post sale');
    touchTenantWriteTx(ctx.sql, nowIso);
    if (input.dueDate && input.dueDate < businessDate) {
      throw new DomainError('VALIDATION_ERROR', 'dueDate cannot be earlier than businessDate', 400, {
        field: 'dueDate',
      });
    }

    // 1. Resolve customer (named or system-reserved Walk-In)
    let customer: PartyCustomerRow;
    if (input.partyId) {
      const found = readCustomerParty(ctx.sql, input.partyId);
      if (!found) {
        throw new DomainError('NOT_FOUND', 'Customer not found', 404);
      }
      if (found.status !== 'ACTIVE') {
        throw new DomainError('PARTY_INACTIVE', `Customer "${found.name}" is inactive`, 409);
      }
      customer = found;
    } else {
      customer = ensureWalkInCustomerTx(ctx.sql, nowIso);
    }
    const isWalkIn = customer.is_system_reserved === 1;
    if (isWalkIn && input.dueDate !== null) {
      throw new DomainError('VALIDATION_ERROR', 'Walk-in customer sales cannot have a dueDate', 400, {
        field: 'dueDate',
      });
    }
    if (isWalkIn && input.overpaymentMode === 'ADVANCE') {
      throw new DomainError('WALK_IN_ADVANCE_NOT_ALLOWED', 'Walk-in customer cannot hold advance credit', 400, {
        field: 'overpaymentMode',
      });
    }

    // 2. If draftId is supplied, verify it exists upfront (deleted atomically at the end of tx)
    if (input.draftId) {
      const draftRow = ctx.sql
        .exec<{ id: string }>('SELECT id FROM sale_drafts WHERE id = ? LIMIT 1', input.draftId)
        .toArray()[0];
      if (!draftRow) {
        throw new DomainError('NOT_FOUND', 'Referenced sale draft not found', 404, { field: 'draftId' });
      }
    }

    // 2b. If sourceQuotationId is supplied, verify ACCEPTED non-deleted quotation upfront (transitioned atomically in step 11b)
    let sourceQuotation: { id: string; number: string; status: string } | null = null;
    if (input.sourceQuotationId) {
      const qRow = ctx.sql
        .exec<{ id: string; number: string; status: string }>(
          'SELECT id, number, status FROM quotations WHERE id = ? AND deleted_at IS NULL LIMIT 1',
          input.sourceQuotationId,
        )
        .toArray()[0];
      if (!qRow) {
        throw new DomainError('NOT_FOUND', 'Referenced quotation not found', 404, { field: 'sourceQuotationId' });
      }
      if (qRow.status === 'CONVERTED') {
        throw new DomainError(
          'QUOTATION_ALREADY_CONVERTED',
          `Quotation ${qRow.number} has already been converted to a sale`,
          409,
        );
      }
      if (qRow.status !== 'ACCEPTED') {
        throw new DomainError(
          'QUOTATION_NOT_ACCEPTED',
          `Only ACCEPTED quotations can be converted to a sale (current status: ${qRow.status})`,
          409,
        );
      }
      sourceQuotation = qRow;
    }

    // 3. Resolve payment accounts & enforce MOD-005 cash drawer eligibility
    const resolvedPayments: Array<{ account: MoneyAccountRow; amountMinor: number }> = [];
    let totalTenderedMinor = 0;
    let cashTenderedMinor = 0;
    for (let i = 0; i < input.payments.length; i += 1) {
      const pay = input.payments[i];
      const account = resolveMoneyAccountByCode(ctx.sql, permissions, pay.accountParsed, `payments[${i}].accountCode`);
      if (account.type === 'LOAN') {
        throw new DomainError('VALIDATION_ERROR', 'Loan accounts cannot be used for POS sale payments', 400, {
          field: `payments[${i}].accountCode`,
        });
      }
      assertCashDrawerEligibilityTx(ctx.sql, account, businessDate);
      totalTenderedMinor = assertSafeMoneyTotal(totalTenderedMinor + pay.amountMinor, 'payments');
      if (account.type === 'CASH') {
        cashTenderedMinor = assertSafeMoneyTotal(cashTenderedMinor + pay.amountMinor, 'payments');
      }
      resolvedPayments.push({ account, amountMinor: pay.amountMinor });
    }

    // 4. Resolve products, units, pricing & line totals
    const allowNegative = ctx.getSettingValue('allow_negative_stock', 'off') === 'on';
    const posRoundingSetting = ctx.getSettingValue('pos_rounding_mode', 'nearest_1');
    const shouldRound = input.applyRounding !== null ? input.applyRounding : posRoundingSetting === 'nearest_1';
    const defaultLoc = ensureDefaultLocation(ctx.sql, nowIso);

    interface PreparedLine {
      lineId: string;
      lineNo: number;
      productId: string;
      productName: string;
      displayName: string | null;
      unitName: string;
      saleUnitId: string | null;
      saleUnitQtyMilli: number;
      baseQtyMilli: number;
      unitPriceMinor: number;
      grossLineMinor: number;
      lineDiscountMinor: number;
      lineTotalMinor: number;
      discountShareMinor: number;
      netAmountMinor: number;
      unitCostSubminor: number;
      tracksSerial: boolean;
      warrantyMonths: number | null;
      serialUnitIds: string[];
    }

    const preparedLines: PreparedLine[] = [];
    let grossSalesMinor = 0;
    let totalLineDiscountMinor = 0;
    let itemsTotalMinor = 0;

    for (let i = 0; i < input.lines.length; i += 1) {
      const lineInput = input.lines[i];
      const prod = ctx.sql
        .exec<{
          id: string;
          name: string;
          status: 'ACTIVE' | 'INACTIVE';
          base_unit_id: string | null;
          unit_name: string | null;
          unit_price_minor: number;
          unit_cost_subminor: number;
          offer_enabled: number;
          offer_price_minor: number | null;
          offer_start_date: string | null;
          offer_end_date: string | null;
          tracks_serial: number;
          warranty_months: number | null;
        }>(
          `SELECT p.id, p.name, p.status, p.base_unit_id, u.name AS unit_name,
                  p.unit_price_minor, p.unit_cost_subminor,
                  p.offer_enabled, p.offer_price_minor, p.offer_start_date, p.offer_end_date,
                  p.tracks_serial, p.warranty_months
           FROM products p
           LEFT JOIN units u ON u.id = p.base_unit_id
           WHERE p.id = ? AND p.deleted_at IS NULL
           LIMIT 1`,
          lineInput.productId,
        )
        .toArray()[0];

      if (!prod) {
        throw new DomainError('NOT_FOUND', `Product ${lineInput.productId} not found`, 404, {
          field: `lines[${i}].productId`,
        });
      }
      if (prod.status !== 'ACTIVE') {
        throw new DomainError('PRODUCT_INACTIVE', `Product "${prod.name}" is inactive and cannot be sold`, 409, {
          field: `lines[${i}].productId`,
        });
      }

      let conversionToBaseMilli = 1000;
      let defaultUnitSellingPrice = resolveOfferPrice(
        prod.unit_price_minor,
        prod.offer_enabled,
        prod.offer_price_minor,
        prod.offer_start_date,
        prod.offer_end_date,
        businessDate,
      );

      if (lineInput.unitId) {
        const profile = ctx.sql
          .exec<{
            conversion_to_base_milli: number;
            selling_price_minor: number;
          }>(
            `SELECT conversion_to_base_milli, selling_price_minor
             FROM product_unit_profiles
             WHERE product_id = ? AND unit_id = ?
             LIMIT 1`,
            prod.id,
            lineInput.unitId,
          )
          .toArray()[0];
        if (profile) {
          conversionToBaseMilli = profile.conversion_to_base_milli;
          defaultUnitSellingPrice = profile.selling_price_minor;
        } else if (lineInput.unitId !== prod.base_unit_id) {
          throw new DomainError(
            'VALIDATION_ERROR',
            `unitId ${lineInput.unitId} is not configured for product "${prod.name}"`,
            400,
            { field: `lines[${i}].unitId` },
          );
        }
      }

      const selectedUnitPriceMinor = lineInput.unitPriceMinor ?? defaultUnitSellingPrice;
      const baseQtyMilli = roundHalfUpDiv(BigInt(lineInput.qtyMilli) * BigInt(conversionToBaseMilli), 1000n);
      if (baseQtyMilli <= 0 || baseQtyMilli > MAX_QTY_MILLI) {
        throw new DomainError('VALIDATION_ERROR', `lines[${i}] converted base quantity is out of range`, 400, {
          field: `lines[${i}].qtyMilli`,
        });
      }

      if (prod.tracks_serial === 1) {
        if (baseQtyMilli % 1000 !== 0) {
          throw new DomainError(
            'NON_INTEGER_SERIAL_QTY',
            `Serialized product "${prod.name}" must be sold in whole integer units`,
            400,
            { field: `lines[${i}].qtyMilli` },
          );
        }
        const expectedCount = Math.floor(baseQtyMilli / 1000);
        if (lineInput.serialUnitIds.length === 0) {
          throw new DomainError(
            'SERIAL_UNITS_REQUIRED',
            `Product "${prod.name}" requires selecting ${expectedCount} serial unit(s)`,
            400,
            { field: `lines[${i}].serialUnitIds` },
          );
        }
        if (lineInput.serialUnitIds.length !== expectedCount) {
          throw new DomainError(
            'SERIAL_COUNT_MISMATCH',
            `Expected ${expectedCount} serial unit(s) for "${prod.name}", got ${lineInput.serialUnitIds.length}`,
            400,
            { field: `lines[${i}].serialUnitIds` },
          );
        }
      } else if (lineInput.serialUnitIds.length > 0) {
        throw new DomainError(
          'PRODUCT_NOT_SERIALIZED',
          `Product "${prod.name}" does not track serial numbers`,
          400,
          { field: `lines[${i}].serialUnitIds` },
        );
      }

      const grossLineMinor = roundHalfUpDiv(BigInt(lineInput.qtyMilli) * BigInt(selectedUnitPriceMinor), 1000n);
      if (lineInput.lineDiscountMinor > grossLineMinor) {
        throw new DomainError(
          'VALIDATION_ERROR',
          `lines[${i}].lineDiscountMinor cannot exceed gross line total`,
          400,
          { field: `lines[${i}].lineDiscountMinor` },
        );
      }
      const lineTotalMinor = grossLineMinor - lineInput.lineDiscountMinor;
      const effectiveBaseUnitPriceMinor =
        conversionToBaseMilli === 1000
          ? selectedUnitPriceMinor
          : roundHalfUpDiv(BigInt(grossLineMinor) * 1000n, BigInt(baseQtyMilli));

      grossSalesMinor = assertSafeMoneyTotal(grossSalesMinor + grossLineMinor, 'lines');
      totalLineDiscountMinor = assertSafeMoneyTotal(totalLineDiscountMinor + lineInput.lineDiscountMinor, 'lines');
      itemsTotalMinor = assertSafeMoneyTotal(itemsTotalMinor + lineTotalMinor, 'lines');

      preparedLines.push({
        lineId: generateUlid(),
        lineNo: i + 1,
        productId: prod.id,
        productName: prod.name,
        displayName: lineInput.displayName,
        unitName: prod.unit_name ?? 'Pcs',
        saleUnitId: lineInput.unitId ?? prod.base_unit_id,
        saleUnitQtyMilli: lineInput.qtyMilli,
        baseQtyMilli,
        unitPriceMinor: effectiveBaseUnitPriceMinor,
        grossLineMinor,
        lineDiscountMinor: lineInput.lineDiscountMinor,
        lineTotalMinor,
        discountShareMinor: 0,
        netAmountMinor: lineTotalMinor,
        unitCostSubminor: prod.unit_cost_subminor,
        tracksSerial: prod.tracks_serial === 1,
        warrantyMonths: prod.warranty_months,
        serialUnitIds: lineInput.serialUnitIds,
      });
    }

    if (input.discountMinor > itemsTotalMinor) {
      throw new DomainError('VALIDATION_ERROR', 'Invoice discountMinor cannot exceed itemsTotalMinor', 400, {
        field: 'discountMinor',
      });
    }

    const discountShares = prorateInvoiceDiscount(
      preparedLines.map((l) => l.lineTotalMinor),
      input.discountMinor,
    );
    for (let i = 0; i < preparedLines.length; i += 1) {
      preparedLines[i].discountShareMinor = discountShares[i];
      preparedLines[i].netAmountMinor = preparedLines[i].lineTotalMinor - discountShares[i];
    }

    const netBeforeRounding = itemsTotalMinor - input.discountMinor;
    const roundedTotal = shouldRound ? Math.floor((netBeforeRounding + 50) / 100) * 100 : netBeforeRounding;
    const roundingMinor = roundedTotal - netBeforeRounding;
    const grandTotalMinor = assertSafeMoneyTotal(roundedTotal, 'grandTotalMinor');
    distributeRoundingIntoLines(preparedLines, roundingMinor, grandTotalMinor);

    // 5. Settlement math: paidMinor, dueMinor, changeMinor, advanceMinor
    let paidMinor = 0;
    let dueMinor = 0;
    let changeMinor = 0;
    let advanceMinor = 0;

    if (totalTenderedMinor < grandTotalMinor) {
      if (isWalkIn) {
        throw new DomainError(
          'WALK_IN_DUE_NOT_ALLOWED',
          'Walk-in customer sales must be fully paid; select a named customer for due sales',
          400,
        );
      }
      paidMinor = totalTenderedMinor;
      dueMinor = grandTotalMinor - totalTenderedMinor;
    } else if (totalTenderedMinor === grandTotalMinor) {
      paidMinor = grandTotalMinor;
    } else {
      const overpayment = totalTenderedMinor - grandTotalMinor;
      const effectiveMode = isWalkIn
        ? 'CHANGE'
        : input.overpaymentMode ?? (overpayment <= cashTenderedMinor ? 'CHANGE' : 'ADVANCE');
      if (effectiveMode === 'CHANGE') {
        if (overpayment > cashTenderedMinor) {
          throw new DomainError(
            'VALIDATION_ERROR',
            'Overpayment exceeds cash tendered; cannot issue cash change from non-cash payment',
            400,
          );
        }
        changeMinor = overpayment;
        paidMinor = grandTotalMinor;
      } else {
        advanceMinor = overpayment;
        paidMinor = grandTotalMinor;
      }
    }

    // Deduct cash change from CASH payment legs so recorded sale_payments & GL cash debits match net drawer cash retained
    const netPayments = resolvedPayments.map((p) => ({
      account: p.account,
      amountMinor: p.amountMinor,
    }));
    if (changeMinor > 0) {
      let remChange = changeMinor;
      for (let i = netPayments.length - 1; i >= 0 && remChange > 0; i -= 1) {
        if (netPayments[i].account.type !== 'CASH') continue;
        const deduct = Math.min(remChange, netPayments[i].amountMinor);
        netPayments[i].amountMinor -= deduct;
        remChange -= deduct;
      }
    }
    const retainedPayments = netPayments.filter((p) => p.amountMinor > 0);

    // 6. Warnings (credit limit + negative stock collected during FIFO allocation)
    const warnings: string[] = [];
    if (dueMinor > 0 && customer.credit_limit_minor !== null) {
      const currentStanding = readCustomerJournalStanding(ctx.sql, customer.id);
      if (currentStanding.dueMinor + dueMinor > customer.credit_limit_minor) {
        warnings.push(
          `Customer credit limit exceeded (${currentStanding.dueMinor + dueMinor} > ${customer.credit_limit_minor})`,
        );
      }
    }

    // 7. Insert sale header (journal_entry_id updated after GL entry is created)
    const saleId = generateUlid();
    const invoiceNo = nextSequence(ctx.sql, 'inv_seq', 'INV');
    const actorName = readActorDisplayName(ctx.sql, actorId);

    ctx.sql.exec(
      `INSERT INTO sales (
         id, invoice_no, business_date, customer_id, is_walk_in,
         customer_name, customer_phone, customer_guardian_name, customer_address,
         due_date, notes, subtotal_minor, discount_minor, rounding_minor, grand_total_minor,
         paid_minor, due_minor, change_minor, advance_minor, cogs_minor,
         status, origin_mode, origin_device_name, origin_device_code, device_created_at,
         source_quotation_id, source_quotation_number,
         presentation_json, warnings_json, journal_entry_id, void_journal_entry_id,
         void_reason, voided_at, version, created_by_id, created_by_name, created_at, updated_at
       ) VALUES (
         ?, ?, ?, ?, ?,
         ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, 0,
         'POSTED', ?, ?, ?, ?,
         ?, ?,
         ?, '[]', NULL, NULL,
         NULL, NULL, 1, ?, ?, ?, ?
       )`,
      saleId,
      invoiceNo,
      businessDate,
      customer.id,
      isWalkIn ? 1 : 0,
      customer.name,
      customer.phone,
      customer.guardian_name,
      customer.address,
      input.dueDate,
      input.notes,
      itemsTotalMinor,
      input.discountMinor,
      roundingMinor,
      grandTotalMinor,
      paidMinor,
      dueMinor,
      changeMinor,
      advanceMinor,
      input.originMode,
      input.originDeviceName,
      input.originDeviceCode,
      input.deviceCreatedAt,
      sourceQuotation ? sourceQuotation.id : null,
      sourceQuotation ? sourceQuotation.number : null,
      input.presentation ? JSON.stringify(input.presentation) : null,
      actorId,
      actorName,
      nowIso,
      nowIso,
    );

    // 8. FIFO Stock Lot consumption, sale_lines, sale_line_allocations, stock_movements
    let totalCogsMinor = 0;

    for (const line of preparedLines) {
      const prodStockRow = ctx.sql
        .exec<{ stock_qty_milli: number; unit_cost_subminor: number }>(
          'SELECT stock_qty_milli, unit_cost_subminor FROM products WHERE id = ? LIMIT 1',
          line.productId,
        )
        .one();
      const priorStock = prodStockRow.stock_qty_milli;
      const nextStock = priorStock - line.baseQtyMilli;
      if (Math.abs(nextStock) > MAX_QTY_MILLI) {
        throw new DomainError('VALIDATION_ERROR', 'Resulting stock quantity exceeds safe limit', 400);
      }
      if (nextStock < 0 && (!allowNegative || line.tracksSerial || line.serialUnitIds.length > 0)) {
        throw new DomainError(
          'INSUFFICIENT_STOCK',
          `Insufficient stock for "${line.productName}": requested ${line.baseQtyMilli}, available ${priorStock}`,
          409,
          { productId: line.productId, availableMilli: String(priorStock), requestedMilli: String(line.baseQtyMilli) },
        );
      }

      const boundUnits: Array<{ id: string; serial_no: string; lot_id: string | null }> = [];
      if (line.serialUnitIds.length > 0) {
        const placeholders = line.serialUnitIds.map(() => '?').join(', ');
        const foundUnits = ctx.sql
          .exec<{
            id: string;
            product_id: string;
            serial_no: string;
            status: string;
            lot_id: string | null;
          }>(
            `SELECT id, product_id, serial_no, status, lot_id
             FROM inventory_units
             WHERE id IN (${placeholders})`,
            ...line.serialUnitIds,
          )
          .toArray();
        const byId = new Map(foundUnits.map((u) => [u.id, u]));
        for (const uid of line.serialUnitIds) {
          const u = byId.get(uid);
          if (!u || u.product_id !== line.productId || u.status !== 'AVAILABLE') {
            throw new DomainError(
              'SERIAL_UNIT_UNAVAILABLE',
              u
                ? `Serial unit "${u.serial_no}" has status ${u.status} and cannot be sold`
                : `Serial unit ${uid} is not available for "${line.productName}"`,
              409,
              { productId: line.productId, serialUnitId: uid },
            );
          }
          boundUnits.push({ id: u.id, serial_no: u.serial_no, lot_id: u.lot_id });
        }
      }

      const openLots = ctx.sql
        .exec<{ id: string; qty_remaining_milli: number; actual_unit_cost_subminor: number }>(
          `SELECT id, qty_remaining_milli, actual_unit_cost_subminor
           FROM stock_lots
           WHERE product_id = ? AND owner_type = 'OWNED' AND status = 'OPEN' AND qty_remaining_milli > 0
           ORDER BY business_date ASC, id ASC`,
          line.productId,
        )
        .toArray();

      const totalOpenLotQty = openLots.reduce((acc, l) => acc + l.qty_remaining_milli, 0);
      let remaining = line.baseQtyMilli;
      let weightedCostSubminor = 0n;
      let isProvisionalCost = false;

      const allocationsToInsert: Array<{
        id: string;
        sourceType: 'OWNED' | 'NEGATIVE';
        qtyMilli: number;
        ownedLotId: string | null;
        inventoryUnitId: string | null;
        serialNo: string | null;
        serialUnitIds: string[];
        unitCostUsed: number;
      }> = [];

      if (boundUnits.length > 0) {
        const lotById = new Map(openLots.map((l) => [l.id, l]));
        let unlottedLeft = Math.max(0, priorStock - totalOpenLotQty);

        const consumeFromOwnedLot = (
          lot: { id: string; qty_remaining_milli: number; actual_unit_cost_subminor: number },
          need: number,
          unit: { id: string; serial_no: string },
          attachSerial: boolean,
        ): number => {
          const take = Math.min(need, lot.qty_remaining_milli);
          lot.qty_remaining_milli -= take;
          ctx.sql.exec(
            'UPDATE stock_lots SET qty_remaining_milli = ?, status = ?, updated_at = ? WHERE id = ?',
            lot.qty_remaining_milli,
            lot.qty_remaining_milli === 0 ? 'CLOSED' : 'OPEN',
            nowIso,
            lot.id,
          );
          ctx.sql.exec(
            `INSERT INTO stock_movements (
               id, product_id, source_type, source_id, qty_delta_milli, unit_cost_subminor,
               created_at, location_id, lot_id, direction, source_number, business_date
             ) VALUES (?, ?, 'SALE', ?, ?, ?, ?, ?, ?, 'OUT', ?, ?)`,
            generateUlid(),
            line.productId,
            saleId,
            -take,
            lot.actual_unit_cost_subminor,
            nowIso,
            defaultLoc.id,
            lot.id,
            invoiceNo,
            businessDate,
          );
          allocationsToInsert.push({
            id: generateUlid(),
            sourceType: 'OWNED',
            qtyMilli: take,
            ownedLotId: lot.id,
            inventoryUnitId: attachSerial ? unit.id : null,
            serialNo: attachSerial ? unit.serial_no : null,
            serialUnitIds: attachSerial ? [unit.id] : [],
            unitCostUsed: lot.actual_unit_cost_subminor,
          });
          weightedCostSubminor += BigInt(take) * BigInt(lot.actual_unit_cost_subminor);
          return take;
        };

        for (const unit of boundUnits) {
          let unitNeed = 1000;
          let serialAttached = false;

          if (unit.lot_id) {
            const prefLot = lotById.get(unit.lot_id);
            if (prefLot && prefLot.qty_remaining_milli > 0) {
              const taken = consumeFromOwnedLot(prefLot, unitNeed, unit, !serialAttached);
              unitNeed -= taken;
              remaining -= taken;
              serialAttached = true;
            }
          }

          if (unitNeed > 0) {
            for (const lot of openLots) {
              if (unitNeed <= 0) break;
              if (lot.qty_remaining_milli <= 0) continue;
              const taken = consumeFromOwnedLot(lot, unitNeed, unit, !serialAttached);
              unitNeed -= taken;
              remaining -= taken;
              serialAttached = true;
            }
          }

          if (unitNeed > 0 && unlottedLeft > 0) {
            const takeUnlotted = Math.min(unitNeed, unlottedLeft);
            unlottedLeft -= takeUnlotted;
            unitNeed -= takeUnlotted;
            remaining -= takeUnlotted;
            ctx.sql.exec(
              `INSERT INTO stock_movements (
                 id, product_id, source_type, source_id, qty_delta_milli, unit_cost_subminor,
                 created_at, location_id, lot_id, direction, source_number, business_date
               ) VALUES (?, ?, 'SALE', ?, ?, ?, ?, ?, NULL, 'OUT', ?, ?)`,
              generateUlid(),
              line.productId,
              saleId,
              -takeUnlotted,
              prodStockRow.unit_cost_subminor,
              nowIso,
              defaultLoc.id,
              invoiceNo,
              businessDate,
            );
            allocationsToInsert.push({
              id: generateUlid(),
              sourceType: 'OWNED',
              qtyMilli: takeUnlotted,
              ownedLotId: null,
              inventoryUnitId: !serialAttached ? unit.id : null,
              serialNo: !serialAttached ? unit.serial_no : null,
              serialUnitIds: !serialAttached ? [unit.id] : [],
              unitCostUsed: prodStockRow.unit_cost_subminor,
            });
            weightedCostSubminor += BigInt(takeUnlotted) * BigInt(prodStockRow.unit_cost_subminor);
            serialAttached = true;
          }
        }
      } else {
        for (const lot of openLots) {
          if (remaining <= 0) break;
          const take = Math.min(remaining, lot.qty_remaining_milli);
          const lotAfter = lot.qty_remaining_milli - take;
          const lotStatus = lotAfter === 0 ? 'CLOSED' : 'OPEN';
          ctx.sql.exec(
            'UPDATE stock_lots SET qty_remaining_milli = ?, status = ?, updated_at = ? WHERE id = ?',
            lotAfter,
            lotStatus,
            nowIso,
            lot.id,
          );
          ctx.sql.exec(
            `INSERT INTO stock_movements (
               id, product_id, source_type, source_id, qty_delta_milli, unit_cost_subminor,
               created_at, location_id, lot_id, direction, source_number, business_date
             ) VALUES (?, ?, 'SALE', ?, ?, ?, ?, ?, ?, 'OUT', ?, ?)`,
            generateUlid(),
            line.productId,
            saleId,
            -take,
            lot.actual_unit_cost_subminor,
            nowIso,
            defaultLoc.id,
            lot.id,
            invoiceNo,
            businessDate,
          );
          allocationsToInsert.push({
            id: generateUlid(),
            sourceType: 'OWNED',
            qtyMilli: take,
            ownedLotId: lot.id,
            inventoryUnitId: null,
            serialNo: null,
            serialUnitIds: [],
            unitCostUsed: lot.actual_unit_cost_subminor,
          });
          weightedCostSubminor += BigInt(take) * BigInt(lot.actual_unit_cost_subminor);
          remaining -= take;
        }

        // Consume any pre-v4 unlotted positive stock as OWNED
        const unlottedPositive = Math.max(0, priorStock - totalOpenLotQty);
        if (remaining > 0 && unlottedPositive > 0) {
          const takeUnlotted = Math.min(remaining, unlottedPositive);
          ctx.sql.exec(
            `INSERT INTO stock_movements (
               id, product_id, source_type, source_id, qty_delta_milli, unit_cost_subminor,
               created_at, location_id, lot_id, direction, source_number, business_date
             ) VALUES (?, ?, 'SALE', ?, ?, ?, ?, ?, NULL, 'OUT', ?, ?)`,
            generateUlid(),
            line.productId,
            saleId,
            -takeUnlotted,
            prodStockRow.unit_cost_subminor,
            nowIso,
            defaultLoc.id,
            invoiceNo,
            businessDate,
          );
          allocationsToInsert.push({
            id: generateUlid(),
            sourceType: 'OWNED',
            qtyMilli: takeUnlotted,
            ownedLotId: null,
            inventoryUnitId: null,
            serialNo: null,
            serialUnitIds: [],
            unitCostUsed: prodStockRow.unit_cost_subminor,
          });
          weightedCostSubminor += BigInt(takeUnlotted) * BigInt(prodStockRow.unit_cost_subminor);
          remaining -= takeUnlotted;
        }

        // Remaining shortfall is negative stock (only reachable when allowNegative === true)
        if (remaining > 0) {
          isProvisionalCost = true;
          warnings.push(`Negative stock on ${line.productName}`);
          ctx.sql.exec(
            `INSERT INTO stock_movements (
               id, product_id, source_type, source_id, qty_delta_milli, unit_cost_subminor,
               created_at, location_id, lot_id, direction, source_number, business_date
             ) VALUES (?, ?, 'SALE', ?, ?, ?, ?, ?, NULL, 'OUT', ?, ?)`,
            generateUlid(),
            line.productId,
            saleId,
            -remaining,
            prodStockRow.unit_cost_subminor,
            nowIso,
            defaultLoc.id,
            invoiceNo,
            businessDate,
          );
          allocationsToInsert.push({
            id: generateUlid(),
            sourceType: 'NEGATIVE',
            qtyMilli: remaining,
            ownedLotId: null,
            inventoryUnitId: null,
            serialNo: null,
            serialUnitIds: [],
            unitCostUsed: prodStockRow.unit_cost_subminor,
          });
          weightedCostSubminor += BigInt(remaining) * BigInt(prodStockRow.unit_cost_subminor);
        }
      }

      const lineCostMinor = roundHalfUpDiv(weightedCostSubminor, 100_000n);
      const effectiveUnitCostSubminor = roundHalfUpDiv(weightedCostSubminor, BigInt(line.baseQtyMilli));
      totalCogsMinor = assertSafeMoneyTotal(totalCogsMinor + lineCostMinor, 'cogsMinor');

      ctx.sql.exec(
        'UPDATE products SET stock_qty_milli = ?, updated_at = ? WHERE id = ?',
        nextStock,
        nowIso,
        line.productId,
      );

      ctx.sql.exec(
        `INSERT INTO sale_lines (
           id, sale_id, line_no, product_id, qty_milli, unit_price_minor, line_total_minor, unit_cost_subminor,
           product_name, display_name, unit_name, sale_unit_id, sale_unit_qty_milli,
           line_discount_minor, discount_share_minor, net_amount_minor, cost_minor,
           source, vendor_party_id, vendor_name, is_provisional_cost, tracks_serial
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OWN_STOCK', NULL, NULL, ?, ?)`,
        line.lineId,
        saleId,
        line.lineNo,
        line.productId,
        line.baseQtyMilli,
        line.unitPriceMinor,
        line.lineTotalMinor,
        effectiveUnitCostSubminor,
        line.productName,
        line.displayName,
        line.unitName,
        line.saleUnitId,
        line.saleUnitQtyMilli,
        line.lineDiscountMinor,
        line.discountShareMinor,
        line.netAmountMinor,
        lineCostMinor,
        isProvisionalCost ? 1 : 0,
        line.tracksSerial ? 1 : 0,
      );

      for (const alloc of allocationsToInsert) {
        ctx.sql.exec(
          `INSERT INTO sale_line_allocations (
             id, sale_line_id, source_type, qty_milli, owned_lot_id,
             vendor_party_id, vendor_stock_receipt_id, vendor_lot_id,
             inventory_unit_id, serial_no, serial_unit_ids_json, unit_cost_used, created_at
           ) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?)`,
          alloc.id,
          line.lineId,
          alloc.sourceType,
          alloc.qtyMilli,
          alloc.ownedLotId,
          alloc.inventoryUnitId,
          alloc.serialNo,
          JSON.stringify(alloc.serialUnitIds),
          alloc.unitCostUsed,
          nowIso,
        );
      }

      if (boundUnits.length > 0) {
        const customerWarrantyEnd = line.warrantyMonths ? addCalendarMonths(businessDate, line.warrantyMonths) : null;
        for (const u of boundUnits) {
          ctx.sql.exec(
            `UPDATE inventory_units
             SET status = 'SOLD',
                 sale_id = ?,
                 sale_line_id = ?,
                 invoice_number = ?,
                 customer_party_id = ?,
                 customer_name = ?,
                 sold_date = ?,
                 customer_warranty_end = ?,
                 updated_at = ?
             WHERE id = ? AND status = 'AVAILABLE'`,
            saleId,
            line.lineId,
            invoiceNo,
            customer.id,
            customer.name,
            businessDate,
            customerWarrantyEnd,
            nowIso,
            u.id,
          );
        }
      }
    }

    // 9. Insert retained sale_payments
    for (const pay of retainedPayments) {
      const wireCode = canonicalWireAccountCode(pay.account.id, pay.account.type);
      const wireType: 'CASH' | 'BANK' = pay.account.type === 'CASH' ? 'CASH' : 'BANK';
      ctx.sql.exec(
        `INSERT INTO sale_payments (
           id, sale_id, account_id, account_code, account_name, account_type, amount_minor, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        generateUlid(),
        saleId,
        pay.account.id,
        wireCode,
        pay.account.name,
        wireType,
        pay.amountMinor,
        nowIso,
      );
    }

    // 10. Post balanced double-entry journal (exact SUM = 0)
    const journalLines: JournalLineSpec[] = [];
    for (const pay of retainedPayments) {
      journalLines.push({
        accountCode: pay.account.gl_account_code,
        amountSignedMinor: pay.amountMinor,
      });
    }
    if (dueMinor > 0) {
      journalLines.push({
        accountCode: 'AR',
        amountSignedMinor: dueMinor,
        partyId: customer.id,
        partyRole: 'CUSTOMER',
      });
    }
    if (advanceMinor > 0) {
      journalLines.push({
        accountCode: 'CUSTOMER_ADVANCE',
        amountSignedMinor: -advanceMinor,
        partyId: customer.id,
        partyRole: 'CUSTOMER',
      });
    }
    const totalDiscountMinor = totalLineDiscountMinor + input.discountMinor;
    if (totalDiscountMinor > 0) {
      journalLines.push({
        accountCode: 'SALES_DISCOUNT',
        amountSignedMinor: totalDiscountMinor,
      });
    }
    if (grossSalesMinor > 0) {
      journalLines.push({
        accountCode: 'SALES_REVENUE',
        amountSignedMinor: -grossSalesMinor,
      });
    }
    if (roundingMinor !== 0) {
      journalLines.push({
        accountCode: 'ROUNDING_DIFF',
        amountSignedMinor: -roundingMinor,
      });
    }
    if (totalCogsMinor > 0) {
      journalLines.push({ accountCode: 'COGS', amountSignedMinor: totalCogsMinor });
      journalLines.push({ accountCode: 'INVENTORY', amountSignedMinor: -totalCogsMinor });
    }

    let journalEntryId: string | null = null;
    if (journalLines.length >= 2) {
      journalEntryId = postBalancedJournalTx(ctx.sql, {
        sourceType: 'SALE',
        sourceId: saleId,
        sourceNumber: invoiceNo,
        businessDate,
        description: input.notes ?? `Sale invoice ${invoiceNo} — ${customer.name}`,
        reference: invoiceNo,
        lines: journalLines,
        nowIso,
      });
    }

    if (testHooks?.failAfterJournal) {
      throw new DomainError('INJECTED_TX_FAILURE', 'Simulated post-journal failure for atomicity verification', 500);
    }

    ctx.sql.exec(
      'UPDATE sales SET cogs_minor = ?, warnings_json = ?, journal_entry_id = ? WHERE id = ?',
      totalCogsMinor,
      JSON.stringify(warnings),
      journalEntryId,
      saleId,
    );

    // 11. Consume draft atomically if draftId was supplied
    if (input.draftId) {
      ctx.sql.exec('DELETE FROM sale_drafts WHERE id = ?', input.draftId);
    }

    // 11b. Atomically transition linked ACCEPTED quotation to terminal CONVERTED inside the same transaction
    if (sourceQuotation) {
      const updatedRows = ctx.sql
        .exec<{ id: string }>(
          `UPDATE quotations
           SET status = 'CONVERTED',
               converted_sale_id = ?,
               converted_sale_number = ?,
               converted_at = ?,
               version = version + 1,
               updated_by_id = ?,
               updated_at = ?
           WHERE id = ? AND status = 'ACCEPTED' AND deleted_at IS NULL
           RETURNING id`,
          saleId,
          invoiceNo,
          nowIso,
          actorId,
          nowIso,
          sourceQuotation.id,
        )
        .toArray();
      if (updatedRows.length !== 1) {
        throw new DomainError(
          'QUOTATION_ALREADY_CONVERTED',
          `Quotation ${sourceQuotation.number} could not be converted (concurrent state change)`,
          409,
        );
      }
      ctx.writeAudit(
        'quotation.converted',
        sourceQuotation.id,
        actorId,
        {
          quotationId: sourceQuotation.id,
          quotationNumber: sourceQuotation.number,
          saleId,
          saleNumber: invoiceNo,
          grandTotalMinor,
        },
        nowIso,
      );
    }

    const detail = loadSaleDetailInternal(ctx.sql, saleId, todayDate, true);
    saveIdempotency(ctx.sql, scopedKey, reqHash, 201, detail, nowIso);
    ctx.writeAudit(
      'sale.invoice.posted',
      saleId,
      actorId,
      {
        id: saleId,
        number: invoiceNo,
        partyId: customer.id,
        grandTotalMinor,
        paidMinor,
        dueMinor,
        cogsMinor: totalCogsMinor,
        draftId: input.draftId,
        ...(sourceQuotation
          ? { sourceQuotationId: sourceQuotation.id, sourceQuotationNumber: sourceQuotation.number }
          : {}),
      },
      nowIso,
    );
    ctx.sql.exec(
      `INSERT INTO outbox_events (id, topic, payload_json, status, created_at)
       VALUES (?, 'sale.posted', ?, 'PENDING', ?)`,
      generateUlid(),
      JSON.stringify({ id: saleId, number: invoiceNo, grandTotalMinor, businessDate }),
      nowIso,
    );
    testHooks?.afterPostInTx?.(ctx.sql, detail);
    return detail;
  });

  return redactSaleDetailCost(fullResult, canViewCost);
}

export function listSalesInvoices(
  ctx: SaleStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  rawQuery: Record<string, string | undefined>,
): SalesInvoicesListDto {
  requirePerm(permissions, 'sale.invoice.view');
  const query = validateSalesListQuery(rawQuery);
  const todayDate = readTenantBusinessDate(ctx.sql);

  const where: string[] = [];
  const params: SqlStorageValue[] = [];

  if (query.partyId) {
    where.push('s.customer_id = ?');
    params.push(query.partyId);
  }
  if (query.fromDate) {
    where.push('s.business_date >= ?');
    params.push(query.fromDate);
  }
  if (query.toDate) {
    where.push('s.business_date <= ?');
    params.push(query.toDate);
  }
  if (query.unpaidOnly) {
    where.push("s.status = 'POSTED' AND s.due_minor > 0");
  }
  if (query.origin !== 'ALL') {
    where.push('s.origin_mode = ?');
    params.push(query.origin);
  }
  if (query.search) {
    const pat = `%${escapeLike(query.search.toLowerCase())}%`;
    where.push(
      `(LOWER(s.invoice_no) LIKE ? ESCAPE '\\' OR LOWER(s.customer_name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(s.customer_phone, '')) LIKE ? ESCAPE '\\')`,
    );
    params.push(pat, pat, pat);
  }

  const baseWhereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  const totalsRow = ctx.sql
    .exec<{
      sales_minor: number;
      received_minor: number;
      due_minor: number;
      invoice_count: number;
    }>(
      `SELECT
         COALESCE(SUM(CASE WHEN s.status = 'POSTED' THEN CASE WHEN s.grand_total_minor = 0 AND s.discount_minor = 0 AND s.rounding_minor = 0 AND s.subtotal_minor > 0 THEN s.subtotal_minor ELSE s.grand_total_minor END ELSE 0 END), 0) AS sales_minor,
         COALESCE(SUM(CASE WHEN s.status = 'POSTED' THEN s.paid_minor ELSE 0 END), 0) AS received_minor,
         COALESCE(SUM(CASE WHEN s.status = 'POSTED' THEN s.due_minor ELSE 0 END), 0) AS due_minor,
         COUNT(CASE WHEN s.status = 'POSTED' THEN 1 END) AS invoice_count
       FROM sales s
       ${baseWhereSql}`,
      ...params,
    )
    .one();

  const pageWhere = [...where];
  const pageParams = [...params];
  if (query.cursor) {
    const curRow = ctx.sql
      .exec<{ business_date: string; id: string }>('SELECT business_date, id FROM sales WHERE id = ? LIMIT 1', query.cursor)
      .toArray()[0];
    if (!curRow) {
      throw new DomainError('VALIDATION_ERROR', 'Cursor invoice not found', 400, { field: 'cursor' });
    }
    pageWhere.push('(s.business_date < ? OR (s.business_date = ? AND s.id < ?))');
    pageParams.push(curRow.business_date, curRow.business_date, curRow.id);
  }

  const pageWhereSql = pageWhere.length > 0 ? `WHERE ${pageWhere.join(' AND ')}` : '';
  const rows = ctx.sql
    .exec<{
      id: string;
      invoice_no: string;
      customer_id: string | null;
      customer_name: string;
      customer_phone: string | null;
      business_date: string;
      due_date: string | null;
      status: SaleStatus;
      subtotal_minor: number;
      discount_minor: number;
      rounding_minor: number;
      grand_total_minor: number;
      paid_minor: number;
      due_minor: number;
      origin_mode: SaleOriginMode;
      created_at: string;
    }>(
      `SELECT s.id, s.invoice_no, s.customer_id, s.customer_name, s.customer_phone,
              s.business_date, s.due_date, s.status, s.subtotal_minor, s.discount_minor, s.rounding_minor, s.grand_total_minor,
              s.paid_minor, s.due_minor, s.origin_mode, s.created_at
       FROM sales s
       ${pageWhereSql}
       ORDER BY s.business_date DESC, s.id DESC
       LIMIT ?`,
      ...pageParams,
      query.limit + 1,
    )
    .toArray();

  const hasMore = rows.length > query.limit;
  const sliced = hasMore ? rows.slice(0, query.limit) : rows;
  const nextCursor = hasMore && sliced.length > 0 ? sliced[sliced.length - 1].id : null;

  const items: SaleInvoiceRowDto[] = sliced.map((r) => {
    const grandTotalMinor = resolveSaleGrandTotalMinor(r);
    const partyId = r.customer_id ?? ensureWalkInCustomerTx(ctx.sql, r.created_at).id;
    return {
      originMode: r.origin_mode,
      id: r.id,
      number: r.invoice_no,
      partyId,
      customerName: r.customer_name,
      customerPhone: r.customer_phone,
      businessDate: r.business_date,
      dueDate: r.due_date,
      status: r.status,
      grandTotalMinor,
      paidMinor: r.paid_minor,
      dueMinor: r.due_minor,
      ageing: computeSaleAgeing(r.due_date, r.business_date, r.status, r.due_minor, todayDate),
    };
  });

  return {
    items,
    nextCursor,
    totals: {
      salesMinor: Number(totalsRow.sales_minor),
      receivedMinor: Number(totalsRow.received_minor),
      dueMinor: Number(totalsRow.due_minor),
      invoiceCount: Number(totalsRow.invoice_count),
    },
  };
}

export function readSaleInvoiceDetail(
  ctx: SaleStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  saleId: string,
): SaleDetailDto {
  requirePerm(permissions, 'sale.invoice.view');
  if (!isUlid(saleId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid sale id', 400, { field: 'id' });
  }
  const todayDate = readTenantBusinessDate(ctx.sql);
  const canViewCost = permissions.has('inventory.cost.view');
  return loadSaleDetailInternal(ctx.sql, saleId, todayDate, canViewCost);
}

export function voidSaleTx(
  ctx: SaleStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  actorId: string,
  saleId: string,
  rawBody: unknown,
): SaleDetailDto {
  requirePerm(permissions, 'sale.invoice.create');
  if (!isUlid(saleId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid sale id', 400, { field: 'id' });
  }
  const input = validateSaleVoidInput(rawBody);
  const canViewCost = permissions.has('inventory.cost.view');
  const canCash = permissions.has('cash.account.view') || permissions.has('money.account.manage');
  const canBank = permissions.has('bank.account.view') || permissions.has('money.account.manage');

  return ctx.transactionSync(() => {
    const sale = ctx.sql.exec<SaleRow>('SELECT * FROM sales WHERE id = ? LIMIT 1', saleId).toArray()[0];
    if (!sale) {
      // Anti-oracle: never distinguish missing vs inaccessible account-type invoice (P1-5)
      if (!canCash || !canBank) {
        throw new DomainError('FORBIDDEN', 'Sale invoice access denied', 403);
      }
      throw new DomainError('NOT_FOUND', 'Sale invoice not found', 404);
    }

    // Check payment account-type visibility BEFORE status/version checks with non-disclosing 403
    const salePayments = ctx.sql
      .exec<{ account_id: string; account_type: 'CASH' | 'BANK' }>(
        'SELECT account_id, account_type FROM sale_payments WHERE sale_id = ?',
        saleId,
      )
      .toArray();
    for (const sp of salePayments) {
      if ((sp.account_type === 'CASH' && !canCash) || (sp.account_type === 'BANK' && !canBank)) {
        throw new DomainError('FORBIDDEN', 'Sale invoice access denied', 403);
      }
    }

    if (sale.status === 'VOIDED') {
      throw new DomainError('ALREADY_VOIDED', `Invoice ${sale.invoice_no} is already voided`, 409);
    }
    assertPeriodOpenTx(ctx.sql, sale.business_date, 'void sale');
    touchTenantWriteTx(ctx.sql, new Date().toISOString());
    if (sale.version !== input.expectedVersion) {
      throw new DomainError(
        'VERSION_CONFLICT',
        `Sale version conflict: expected ${input.expectedVersion}, found ${sale.version}`,
        409,
        { expectedVersion: String(input.expectedVersion), currentVersion: String(sale.version) },
      );
    }

    // Block void if sales returns already exist
    const retCount = ctx.sql
      .exec<{ c: number }>('SELECT COUNT(*) AS c FROM sales_returns WHERE sale_id = ?', saleId)
      .one().c;
    if (retCount > 0) {
      throw new DomainError(
        'SALE_HAS_RETURNS',
        `Invoice ${sale.invoice_no} has posted sales returns and cannot be voided`,
        409,
      );
    }

    // Block void if active customer payments allocate to this sale
    if (sale.customer_id) {
      const cpRows = ctx.sql
        .exec<{ allocations_json: string }>(
          `SELECT allocations_json FROM customer_payments WHERE customer_party_id = ? AND status = 'POSTED'`,
          sale.customer_id,
        )
        .toArray();
      for (const cp of cpRows) {
        const allocs = JSON.parse(cp.allocations_json || '[]') as Array<{ saleId: string; amountMinor: number }>;
        if (allocs.some((a) => a.saleId === saleId && a.amountMinor > 0)) {
          throw new DomainError(
            'SALE_HAS_RECEIPTS',
            `Invoice ${sale.invoice_no} has active customer receipts; void receipts first`,
            409,
          );
        }
      }
    }

    // Block void if warranty claims or non-SOLD serial activity exist
    const warrantyClaimCount = ctx.sql
      .exec<{ c: number }>('SELECT COUNT(*) AS c FROM warranty_claims WHERE sale_id = ?', saleId)
      .one().c;
    if (warrantyClaimCount > 0) {
      throw new DomainError(
        'SALE_HAS_WARRANTY_CLAIMS',
        `Invoice ${sale.invoice_no} has warranty claims and cannot be voided`,
        409,
      );
    }
    const nonSoldSerial = ctx.sql
      .exec<{ serial_no: string; status: string }>(
        "SELECT serial_no, status FROM inventory_units WHERE sale_id = ? AND status != 'VOID' AND status != 'SOLD' LIMIT 1",
        saleId,
      )
      .toArray()[0];
    if (nonSoldSerial) {
      throw new DomainError(
        'SALE_SERIALS_IN_USE',
        `Invoice ${sale.invoice_no} cannot be voided because serial "${nonSoldSerial.serial_no}" has status ${nonSoldSerial.status}`,
        409,
      );
    }

    // Enforce MOD-005 cash drawer eligibility on original business date for every cash leg
    for (const sp of salePayments) {
      const acct = ctx.sql
        .exec<MoneyAccountRow>('SELECT * FROM money_accounts WHERE id = ? LIMIT 1', sp.account_id)
        .toArray()[0];
      if (acct) {
        assertCashDrawerEligibilityTx(ctx.sql, acct, sale.business_date);
      }
    }

    const nowIso = new Date().toISOString();
    const todayDate = readTenantBusinessDate(ctx.sql);
    const defaultLoc = ensureDefaultLocation(ctx.sql, nowIso);

    // Restore stock & lots while strictly maintaining SUM(open owned lots) == max(0, stock_qty_milli) (P0-2)
    const allocRows = ctx.sql
      .exec<{
        product_id: string;
        qty_milli: number;
        owned_lot_id: string | null;
        unit_cost_used: number | null;
      }>(
        `SELECT sl.product_id, sla.qty_milli, sla.owned_lot_id, sla.unit_cost_used
         FROM sale_line_allocations sla
         JOIN sale_lines sl ON sl.id = sla.sale_line_id
         WHERE sl.sale_id = ?
         ORDER BY sla.id ASC`,
        saleId,
      )
      .toArray();

    for (const a of allocRows) {
      const prodRow = ctx.sql
        .exec<{ stock_qty_milli: number }>('SELECT stock_qty_milli FROM products WHERE id = ? LIMIT 1', a.product_id)
        .one();
      const priorStock = prodRow.stock_qty_milli;
      const nextStock = priorStock + a.qty_milli;
      if (Math.abs(nextStock) > MAX_QTY_MILLI) {
        throw new DomainError('VALIDATION_ERROR', 'Restored stock quantity exceeds safe limit', 400);
      }
      const deficitSettled = priorStock < 0 ? Math.min(a.qty_milli, -priorStock) : 0;
      const lotAdd = a.qty_milli - deficitSettled;
      let movementLotId: string | null = a.owned_lot_id;

      ctx.sql.exec(
        'UPDATE products SET stock_qty_milli = ?, updated_at = ? WHERE id = ?',
        nextStock,
        nowIso,
        a.product_id,
      );

      if (lotAdd > 0) {
        if (a.owned_lot_id) {
          const lotRow = ctx.sql
            .exec<{ qty_received_milli: number; qty_remaining_milli: number }>(
              'SELECT qty_received_milli, qty_remaining_milli FROM stock_lots WHERE id = ? LIMIT 1',
              a.owned_lot_id,
            )
            .toArray()[0];
          if (lotRow) {
            const room = Math.max(0, lotRow.qty_received_milli - lotRow.qty_remaining_milli);
            const restoreOrig = Math.min(lotAdd, room);
            if (restoreOrig > 0) {
              ctx.sql.exec(
                `UPDATE stock_lots
                 SET qty_remaining_milli = qty_remaining_milli + ?, status = 'OPEN', updated_at = ?
                 WHERE id = ?`,
                restoreOrig,
                nowIso,
                a.owned_lot_id,
              );
            }
            const overflow = lotAdd - restoreOrig;
            if (overflow > 0) {
              const extraLotId = generateUlid();
              ctx.sql.exec(
                `INSERT INTO stock_lots (
                   id, product_id, location_id, owner_type, source_type, source_id, source_number,
                   qty_received_milli, qty_remaining_milli, purchase_unit_cost_subminor, actual_unit_cost_subminor,
                   landed_cost_total_minor, expiry_date, status, business_date, created_at, updated_at
                 ) VALUES (?, ?, ?, 'OWNED', 'SALE_VOID', ?, ?, ?, ?, ?, ?, 0, NULL, 'OPEN', ?, ?, ?)`,
                extraLotId,
                a.product_id,
                defaultLoc.id,
                saleId,
                sale.invoice_no,
                overflow,
                overflow,
                a.unit_cost_used ?? 0,
                a.unit_cost_used ?? 0,
                sale.business_date,
                nowIso,
                nowIso,
              );
            }
          }
        } else {
          // Restoring a NEGATIVE / unlotted allocation that creates positive stock opens a tracked OWNED lot
          const restoredLotId = generateUlid();
          movementLotId = restoredLotId;
          ctx.sql.exec(
            `INSERT INTO stock_lots (
               id, product_id, location_id, owner_type, source_type, source_id, source_number,
               qty_received_milli, qty_remaining_milli, purchase_unit_cost_subminor, actual_unit_cost_subminor,
               landed_cost_total_minor, expiry_date, status, business_date, created_at, updated_at
             ) VALUES (?, ?, ?, 'OWNED', 'SALE_VOID', ?, ?, ?, ?, ?, ?, 0, NULL, 'OPEN', ?, ?, ?)`,
            restoredLotId,
            a.product_id,
            defaultLoc.id,
            saleId,
            sale.invoice_no,
            lotAdd,
            lotAdd,
            a.unit_cost_used ?? 0,
            a.unit_cost_used ?? 0,
            sale.business_date,
            nowIso,
            nowIso,
          );
        }
      }

      ctx.sql.exec(
        `INSERT INTO stock_movements (
           id, product_id, source_type, source_id, qty_delta_milli, unit_cost_subminor,
           created_at, location_id, lot_id, direction, source_number, business_date
         ) VALUES (?, ?, 'SALE_VOID', ?, ?, ?, ?, ?, ?, 'IN', ?, ?)`,
        generateUlid(),
        a.product_id,
        saleId,
        a.qty_milli,
        a.unit_cost_used ?? 0,
        nowIso,
        defaultLoc.id,
        movementLotId,
        sale.invoice_no,
        sale.business_date,
      );
    }

    ctx.sql.exec(
      `UPDATE inventory_units
       SET status = 'AVAILABLE',
           sale_id = NULL,
           sale_line_id = NULL,
           invoice_number = NULL,
           customer_party_id = NULL,
           customer_name = NULL,
           sold_date = NULL,
           customer_warranty_end = NULL,
           updated_at = ?
       WHERE sale_id = ? AND status = 'SOLD'`,
      nowIso,
      saleId,
    );

    // Reverse original journal entry on original business_date
    let voidJeId: string | null = null;
    if (sale.journal_entry_id) {
      const origLines = ctx.sql
        .exec<{
          account_code: string;
          amount_signed_minor: number;
          party_id: string | null;
          party_role: string | null;
        }>(
          'SELECT account_code, amount_signed_minor, party_id, party_role FROM journal_lines WHERE entry_id = ? ORDER BY id ASC',
          sale.journal_entry_id,
        )
        .toArray();
      if (origLines.length >= 2) {
        voidJeId = postBalancedJournalTx(ctx.sql, {
          sourceType: 'SALE_VOID',
          sourceId: saleId,
          sourceNumber: sale.invoice_no,
          businessDate: sale.business_date,
          description: `Void sale ${sale.invoice_no}: ${input.reason}`,
          reference: sale.invoice_no,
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

    const nextVersion = sale.version + 1;
    ctx.sql.exec(
      `UPDATE sales
       SET status = 'VOIDED', void_reason = ?, voided_at = ?, void_journal_entry_id = ?,
           version = ?, updated_at = ?
       WHERE id = ? AND version = ?`,
      input.reason,
      nowIso,
      voidJeId,
      nextVersion,
      nowIso,
      saleId,
      sale.version,
    );

    ctx.writeAudit(
      'sale.invoice.voided',
      saleId,
      actorId,
      { id: saleId, number: sale.invoice_no, reason: input.reason, version: nextVersion },
      nowIso,
    );
    ctx.sql.exec(
      `INSERT INTO outbox_events (id, topic, payload_json, status, created_at)
       VALUES (?, 'sale.voided', ?, 'PENDING', ?)`,
      generateUlid(),
      JSON.stringify({ id: saleId, number: sale.invoice_no, reason: input.reason }),
      nowIso,
    );

    return loadSaleDetailInternal(ctx.sql, saleId, todayDate, canViewCost);
  });
}

// ============================================================================
// 4. SALES RETURNS (MOD-009)
// ============================================================================

export function readReturnableSale(
  ctx: SaleStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  actorId: string,
  saleId: string,
): ReturnableSaleDto {
  requirePerm(permissions, 'sale.return.create');
  if (!isUlid(saleId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid saleId', 400, { field: 'saleId' });
  }
  const sale = ctx.sql.exec<SaleRow>('SELECT * FROM sales WHERE id = ? LIMIT 1', saleId).toArray()[0];
  if (!sale) {
    throw new DomainError('NOT_FOUND', 'Sale invoice not found', 404);
  }
  if (sale.status !== 'POSTED') {
    throw new DomainError('SALE_VOIDED', `Invoice ${sale.invoice_no} is voided and cannot be returned`, 409);
  }

  const saleLines = ctx.sql
    .exec<SaleLineRow>('SELECT * FROM sale_lines WHERE sale_id = ? ORDER BY line_no ASC, id ASC', saleId)
    .toArray();

  const returnedTotals = ctx.sql
    .exec<{ sale_line_id: string; qty_ret: number; val_ret: number }>(
      `SELECT srl.sale_line_id, COALESCE(SUM(srl.qty_milli), 0) AS qty_ret, COALESCE(SUM(srl.value_minor), 0) AS val_ret
       FROM sales_return_lines srl
       JOIN sales_returns sr ON sr.id = srl.sales_return_id
       WHERE sr.sale_id = ?
       GROUP BY srl.sale_line_id`,
      saleId,
    )
    .toArray();
  const retByLine = new Map(returnedTotals.map((r) => [r.sale_line_id, { qty: Number(r.qty_ret), val: Number(r.val_ret) }]));

  const todayDate = readTenantBusinessDate(ctx.sql);
  const caps = readActorRefundCaps(ctx.sql, actorId, todayDate);
  const partyId = sale.customer_id ?? ensureWalkInCustomerTx(ctx.sql, sale.created_at).id;
  const grandTotalMinor = resolveSaleGrandTotalMinor(sale);

  return {
    saleId: sale.id,
    number: sale.invoice_no,
    businessDate: sale.business_date,
    customerName: sale.customer_name,
    customerPhone: sale.customer_phone,
    customerAddress: sale.customer_address,
    customerGuardianName: sale.customer_guardian_name,
    partyId,
    isWalkIn: sale.is_walk_in === 1,
    grandTotalMinor,
    dueMinor: sale.due_minor,
    lines: saleLines.map((l) => {
      const prior = retByLine.get(l.id) ?? { qty: 0, val: 0 };
      const warrantyRefundedVal = ctx.sql
        .exec<{ v: number }>(
          "SELECT COALESCE(SUM(refund_minor + refund_credit_minor), 0) AS v FROM warranty_claims WHERE sale_line_id = ? AND status = 'SETTLED' AND settlement = 'REFUND'",
          l.id,
        )
        .one().v;
      const allLineUnits =
        l.tracks_serial === 1
          ? ctx.sql
              .exec<{ id: string; serial_no: string; status: string; vendor_party_id: string | null }>(
                "SELECT id, serial_no, status, vendor_party_id FROM inventory_units WHERE sale_line_id = ? AND status != 'VOID' ORDER BY id ASC",
                l.id,
              )
              .toArray()
          : [];
      const soldSerials = allLineUnits.filter((u) => u.status === 'SOLD');
      const nonSerialWarrantyBlockedQty =
        l.tracks_serial === 0
          ? ctx.sql
              .exec<{ c: number }>(
                "SELECT COUNT(*) AS c FROM warranty_claims WHERE sale_line_id = ? AND inventory_unit_id IS NULL AND (status IN ('RECEIVED', 'SENT_TO_SUPPLIER') OR (status = 'SETTLED' AND settlement = 'REFUND'))",
                l.id,
              )
              .one().c * 1000
          : 0;
      const baseQtyReturnable = Math.max(0, l.qty_milli - prior.qty - nonSerialWarrantyBlockedQty);
      const qtyReturnable =
        l.tracks_serial === 1 && allLineUnits.length > 0
          ? Math.min(baseQtyReturnable, soldSerials.length * 1000)
          : baseQtyReturnable;
      const effectiveQtyReturned = Math.max(0, l.qty_milli - qtyReturnable);
      const effectiveValueReturned = Math.min(l.net_amount_minor, prior.val + warrantyRefundedVal);
      const remainingVal = Math.max(0, l.net_amount_minor - effectiveValueReturned);
      return {
        saleLineId: l.id,
        productId: l.product_id,
        productName: l.product_name,
        unitName: l.unit_name,
        qtySold: l.qty_milli,
        qtyReturned: effectiveQtyReturned,
        valueReturnedMinor: effectiveValueReturned,
        qtyReturnable,
        unitPriceMinor: l.unit_price_minor,
        netAmountMinor: l.net_amount_minor,
        returnable: qtyReturnable > 0 && remainingVal > 0,
        tracksSerial: l.tracks_serial === 1,
        serials: soldSerials.map((s) => ({
          id: s.id,
          serialNo: s.serial_no,
          sourceType: 'OWNED' as const,
          vendorPartyId: s.vendor_party_id,
        })),
      };
    }),
    refundLimit: {
      perReturnMinor: caps.perReturnMinor,
      perDayMinor: caps.perDayMinor,
      usedTodayMinor: caps.usedTodayMinor,
    },
  };
}

interface SalesReturnRow {
  [key: string]: SqlStorageValue;
  id: string;
  number: string;
  sale_id: string;
  sale_number: string;
  party_id: string;
  customer_name: string;
  business_date: string;
  reason: SalesReturnReason;
  note: string | null;
  return_value_minor: number;
  refund_minor: number;
  credit_minor: number;
  refund_account_code: string | null;
  refund_account_name: string | null;
  approved_by_name: string | null;
  created_at: string;
}

function mapSalesReturnDto(sql: SqlStorage, row: SalesReturnRow): SalesReturnDto {
  const lineRows = sql
    .exec<{
      id: string;
      sale_line_id: string;
      product_id: string;
      product_name: string;
      unit_name: string;
      qty_milli: number;
      value_minor: number;
    }>(
      `SELECT id, sale_line_id, product_id, product_name, unit_name, qty_milli, value_minor
       FROM sales_return_lines
       WHERE sales_return_id = ?
       ORDER BY id ASC`,
      row.id,
    )
    .toArray();

  return {
    id: row.id,
    number: row.number,
    saleId: row.sale_id,
    saleNumber: row.sale_number,
    partyId: row.party_id,
    customerName: row.customer_name,
    businessDate: row.business_date,
    reason: row.reason,
    note: row.note,
    returnValueMinor: row.return_value_minor,
    refundMinor: row.refund_minor,
    creditMinor: row.credit_minor,
    refundAccountCode: row.refund_account_code,
    refundAccountName: row.refund_account_name,
    approvedByName: row.approved_by_name,
    lines: lineRows.map((l) => ({
      id: l.id,
      saleLineId: l.sale_line_id,
      productId: l.product_id,
      productName: l.product_name,
      unitName: l.unit_name,
      qty: l.qty_milli,
      valueMinor: l.value_minor,
    })),
    createdAt: row.created_at,
  };
}

export async function postSalesReturnTx(
  ctx: SaleStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  actorId: string,
  operationIdHeader: string | null,
  rawBody: unknown,
): Promise<SalesReturnDto> {
  requirePerm(permissions, 'sale.return.create');
  const input = validateSalesReturnCreateInput(rawBody);
  const opId = resolveOperationId(operationIdHeader, input.operationId);

  // Enforce refund account visibility BEFORE DB lookups or idempotency replay
  if (input.refundAccountParsed) {
    if (input.refundAccountParsed.prefix === 'LOAN') {
      throw new DomainError('VALIDATION_ERROR', 'Loan accounts cannot be used for sales return refunds', 400, {
        field: 'refundAccountCode',
      });
    }
    requirePrefixViewPerm(permissions, input.refundAccountParsed.prefix);
  }

  const scopedKey = `sale_return:${opId}`;
  const reqHash = await sha256Hex(JSON.stringify(input));

  return ctx.transactionSync(() => {
    const replay = readIdempotencyHit<SalesReturnDto>(ctx.sql, scopedKey, reqHash);
    if (replay) return replay;

    const sale = ctx.sql.exec<SaleRow>('SELECT * FROM sales WHERE id = ? LIMIT 1', input.saleId).toArray()[0];
    if (!sale) {
      throw new DomainError('NOT_FOUND', 'Sale invoice not found', 404);
    }
    if (sale.status !== 'POSTED') {
      throw new DomainError('SALE_VOIDED', `Invoice ${sale.invoice_no} is voided and cannot be returned`, 409);
    }

    const nowIso = new Date().toISOString();
    const todayDate = readTenantBusinessDate(ctx.sql);
    const businessDate = input.businessDate ?? todayDate;
    assertPeriodOpenTx(ctx.sql, businessDate, 'post sale return');
    touchTenantWriteTx(ctx.sql, nowIso);
    if (businessDate < sale.business_date) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `Return businessDate (${businessDate}) cannot precede invoice businessDate (${sale.business_date})`,
        400,
        { field: 'businessDate' },
      );
    }
    if (businessDate > todayDate) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `Return businessDate (${businessDate}) cannot be in the future (${todayDate})`,
        400,
        { field: 'businessDate' },
      );
    }

    const saleLines = ctx.sql
      .exec<SaleLineRow>('SELECT * FROM sale_lines WHERE sale_id = ?', sale.id)
      .toArray();
    const saleLineMap = new Map(saleLines.map((l) => [l.id, l]));

    const priorReturns = ctx.sql
      .exec<{ sale_line_id: string; qty_ret: number; val_ret: number; cost_ret: number }>(
        `SELECT srl.sale_line_id,
                COALESCE(SUM(srl.qty_milli), 0) AS qty_ret,
                COALESCE(SUM(srl.value_minor), 0) AS val_ret,
                COALESCE(SUM(srl.cost_minor), 0) AS cost_ret
         FROM sales_return_lines srl
         JOIN sales_returns sr ON sr.id = srl.sales_return_id
         WHERE sr.sale_id = ?
         GROUP BY srl.sale_line_id`,
        sale.id,
      )
      .toArray();
    const priorMap = new Map(
      priorReturns.map((r) => [
        r.sale_line_id,
        { qty: Number(r.qty_ret), val: Number(r.val_ret), cost: Number(r.cost_ret) },
      ]),
    );

    interface PreparedReturnLine {
      id: string;
      saleLine: SaleLineRow;
      qtyMilli: number;
      valueMinor: number;
      costMinor: number;
      unitCostSubminor: number;
      serialIdsToRestore: string[];
    }

    const preparedLines: PreparedReturnLine[] = [];
    let returnValueMinor = 0;
    let totalCogsReversedMinor = 0;

    for (let i = 0; i < input.lines.length; i += 1) {
      const reqLine = input.lines[i];
      const saleLine = saleLineMap.get(reqLine.saleLineId);
      if (!saleLine) {
        throw new DomainError('NOT_FOUND', `Sale line ${reqLine.saleLineId} not found on invoice`, 404, {
          field: `lines[${i}].saleLineId`,
        });
      }
      const prior = priorMap.get(saleLine.id) ?? { qty: 0, val: 0, cost: 0 };
      const nonSerialWarrantyBlockedQty =
        saleLine.tracks_serial === 0
          ? ctx.sql
              .exec<{ c: number }>(
                "SELECT COUNT(*) AS c FROM warranty_claims WHERE sale_line_id = ? AND inventory_unit_id IS NULL AND (status IN ('RECEIVED', 'SENT_TO_SUPPLIER') OR (status = 'SETTLED' AND settlement = 'REFUND'))",
                saleLine.id,
              )
              .one().c * 1000
          : 0;
      const warrantyRefundedVal = ctx.sql
        .exec<{ v: number }>(
          "SELECT COALESCE(SUM(refund_minor + refund_credit_minor), 0) AS v FROM warranty_claims WHERE sale_line_id = ? AND status = 'SETTLED' AND settlement = 'REFUND'",
          saleLine.id,
        )
        .one().v;
      const qtyReturnable = Math.max(0, saleLine.qty_milli - prior.qty - nonSerialWarrantyBlockedQty);
      if (reqLine.qty > qtyReturnable) {
        throw new DomainError(
          'RETURN_QTY_EXCEEDED',
          `Return qty (${reqLine.qty}) exceeds returnable qty (${qtyReturnable}) for "${saleLine.product_name}"`,
          409,
          { saleLineId: saleLine.id, qtyReturnable: String(qtyReturnable) },
        );
      }

      const lineUnits = ctx.sql
        .exec<{ id: string; serial_no: string; status: string }>(
          "SELECT id, serial_no, status FROM inventory_units WHERE sale_line_id = ? AND status != 'VOID' ORDER BY id ASC",
          saleLine.id,
        )
        .toArray();
      const soldUnits = lineUnits.filter((u) => u.status === 'SOLD');
      let serialIdsToRestore: string[] = [];

      if (lineUnits.length > 0 || saleLine.tracks_serial === 1) {
        const unitById = new Map(lineUnits.map((u) => [u.id, u]));
        if (reqLine.serialUnitIds.length > 0) {
          if (reqLine.qty % 1000 !== 0) {
            throw new DomainError(
              'NON_INTEGER_SERIAL_QTY',
              `Return qty (${reqLine.qty / 1000}) for "${saleLine.product_name}" must be a whole integer when returning serial units`,
              400,
              { field: `lines[${i}].qty` },
            );
          }
          const expectedCount = Math.floor(reqLine.qty / 1000);
          if (reqLine.serialUnitIds.length !== expectedCount) {
            throw new DomainError(
              'SERIAL_COUNT_MISMATCH',
              `Expected ${expectedCount} serialUnitIds for "${saleLine.product_name}", got ${reqLine.serialUnitIds.length}`,
              400,
              { field: `lines[${i}].serialUnitIds` },
            );
          }
          for (const uid of reqLine.serialUnitIds) {
            const unit = unitById.get(uid);
            if (!unit) {
              throw new DomainError(
                'SERIAL_UNIT_UNAVAILABLE',
                `Serial unit ${uid} does not belong to sale line ${saleLine.id}`,
                409,
                { field: `lines[${i}].serialUnitIds` },
              );
            }
            if (unit.status === 'IN_WARRANTY' || unit.status === 'REPLACED') {
              throw new DomainError(
                'SERIAL_IN_WARRANTY',
                `Serial "${unit.serial_no}" has warranty status (${unit.status}) and cannot be returned`,
                409,
                { field: `lines[${i}].serialUnitIds` },
              );
            }
            if (unit.status !== 'SOLD') {
              throw new DomainError(
                'SERIAL_UNIT_UNAVAILABLE',
                `Serial "${unit.serial_no}" has status ${unit.status} and cannot be returned`,
                409,
                { field: `lines[${i}].serialUnitIds` },
              );
            }
          }
          serialIdsToRestore = reqLine.serialUnitIds;
        } else if (lineUnits.length > 0) {
          if (soldUnits.length === 0) {
            throw new DomainError(
              'SERIAL_IN_WARRANTY',
              `Serial units for "${saleLine.product_name}" are in warranty or unavailable for return`,
              409,
            );
          }
          if (reqLine.qty % 1000 === 0 && Math.floor(reqLine.qty / 1000) === soldUnits.length) {
            serialIdsToRestore = soldUnits.map((u) => u.id);
          } else {
            throw new DomainError(
              'SERIAL_UNITS_REQUIRED_FOR_RETURN',
              `Select exact serialUnitIds to return serialized item "${saleLine.product_name}"`,
              400,
              { field: `lines[${i}].serialUnitIds` },
            );
          }
        }
      }

      const isFullLineReturned = prior.qty + reqLine.qty === saleLine.qty_milli;
      const remainingVal = Math.max(0, saleLine.net_amount_minor - prior.val - warrantyRefundedVal);
      if (saleLine.net_amount_minor > 0 && remainingVal <= 0) {
        throw new DomainError(
          'RETURN_QTY_EXCEEDED',
          `No refundable value remains for "${saleLine.product_name}" after prior returns and warranty refunds`,
          409,
          { saleLineId: saleLine.id },
        );
      }
      const valueMinor = isFullLineReturned
        ? remainingVal
        : Math.min(remainingVal, roundHalfUpDiv(BigInt(reqLine.qty) * BigInt(saleLine.net_amount_minor), BigInt(saleLine.qty_milli)));

      const remainingCost = Math.max(0, saleLine.cost_minor - prior.cost);
      const costMinor = isFullLineReturned
        ? remainingCost
        : Math.min(remainingCost, roundHalfUpDiv(BigInt(reqLine.qty) * BigInt(saleLine.cost_minor), BigInt(saleLine.qty_milli)));

      const unitCostSubminor =
        costMinor > 0
          ? roundHalfUpDiv(BigInt(costMinor) * 100_000n, BigInt(reqLine.qty))
          : saleLine.unit_cost_subminor;

      returnValueMinor = assertSafeMoneyTotal(returnValueMinor + valueMinor, 'returnValueMinor');
      totalCogsReversedMinor = assertSafeMoneyTotal(totalCogsReversedMinor + costMinor, 'cogsReversedMinor');

      preparedLines.push({
        id: generateUlid(),
        saleLine,
        qtyMilli: reqLine.qty,
        valueMinor,
        costMinor,
        unitCostSubminor,
        serialIdsToRestore,
      });
    }

    if (returnValueMinor <= 0) {
      throw new DomainError('VALIDATION_ERROR', 'Return value must be greater than zero', 400);
    }
    if (input.refundMinor > returnValueMinor) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `refundMinor (${input.refundMinor}) cannot exceed returnValueMinor (${returnValueMinor})`,
        400,
        { field: 'refundMinor' },
      );
    }

    const creditMinor = returnValueMinor - input.refundMinor;
    if (sale.is_walk_in === 1 && creditMinor > 0) {
      throw new DomainError(
        'WALK_IN_CREDIT_NOT_ALLOWED',
        'Walk-in customer returns must be fully refunded; customer credit is not allowed on walk-in invoices',
        400,
      );
    }

    // Resolve refund account + enforce role cash refund caps (operational today + businessDate) + MOD-005 drawer eligibility
    let refundAccount: MoneyAccountRow | null = null;
    let refundAccountCode: string | null = null;
    let refundAccountName: string | null = null;
    if (input.refundMinor > 0 && input.refundAccountParsed) {
      refundAccount = resolveMoneyAccountByCode(
        ctx.sql,
        permissions,
        input.refundAccountParsed,
        'refundAccountCode',
      );
      if (refundAccount.type === 'LOAN') {
        throw new DomainError('VALIDATION_ERROR', 'Loan accounts cannot be used for sales return refunds', 400, {
          field: 'refundAccountCode',
        });
      }
      if (refundAccount.type === 'CASH') {
        const caps = readActorRefundCaps(ctx.sql, actorId, todayDate, businessDate);
        if (caps.perReturnMinor !== null && input.refundMinor > caps.perReturnMinor) {
          throw new DomainError(
            'CASH_REFUND_LIMIT_EXCEEDED',
            `Cash refund (${input.refundMinor}) exceeds role per-return limit (${caps.perReturnMinor})`,
            403,
            { perReturnMinor: String(caps.perReturnMinor) },
          );
        }
        if (caps.perDayMinor !== null && caps.effectiveDailyUsedMinor + input.refundMinor > caps.perDayMinor) {
          throw new DomainError(
            'CASH_REFUND_DAILY_LIMIT_EXCEEDED',
            `Cash refund would exceed role daily limit (${caps.perDayMinor})`,
            403,
            { perDayMinor: String(caps.perDayMinor), usedTodayMinor: String(caps.effectiveDailyUsedMinor) },
          );
        }
      }
      assertCashDrawerEligibilityTx(ctx.sql, refundAccount, businessDate);
      refundAccountCode = canonicalWireAccountCode(refundAccount.id, refundAccount.type);
      refundAccountName = refundAccount.name;
    }

    // Settle original invoice due first, then convert remainder to customer advance
    const dueSettledMinor = Math.min(creditMinor, sale.due_minor);
    const advanceCreatedMinor = creditMinor - dueSettledMinor;
    const partyId = sale.customer_id ?? ensureWalkInCustomerTx(ctx.sql, nowIso).id;

    const returnId = generateUlid();
    const returnNumber = nextSequence(ctx.sql, 'sr_seq', 'SR');
    const actorName = readActorDisplayName(ctx.sql, actorId);
    const defaultLoc = ensureDefaultLocation(ctx.sql, nowIso);

    // Post balanced double-entry journal (exact SUM = 0)
    const journalLines: JournalLineSpec[] = [
      { accountCode: 'SALES_RETURNS', amountSignedMinor: returnValueMinor },
    ];
    if (input.refundMinor > 0 && refundAccount) {
      journalLines.push({
        accountCode: refundAccount.gl_account_code,
        amountSignedMinor: -input.refundMinor,
      });
    }
    if (dueSettledMinor > 0) {
      journalLines.push({
        accountCode: 'AR',
        amountSignedMinor: -dueSettledMinor,
        partyId,
        partyRole: 'CUSTOMER',
      });
    }
    if (advanceCreatedMinor > 0) {
      journalLines.push({
        accountCode: 'CUSTOMER_ADVANCE',
        amountSignedMinor: -advanceCreatedMinor,
        partyId,
        partyRole: 'CUSTOMER',
      });
    }
    if (totalCogsReversedMinor > 0) {
      journalLines.push({ accountCode: 'INVENTORY', amountSignedMinor: totalCogsReversedMinor });
      journalLines.push({ accountCode: 'COGS', amountSignedMinor: -totalCogsReversedMinor });
    }

    const journalEntryId = postBalancedJournalTx(ctx.sql, {
      sourceType: 'SALES_RETURN',
      sourceId: returnId,
      sourceNumber: returnNumber,
      businessDate,
      description: input.note ?? `Sales return ${returnNumber} for ${sale.invoice_no}`,
      reference: sale.invoice_no,
      lines: journalLines,
      nowIso,
    });

    ctx.sql.exec(
      `INSERT INTO sales_returns (
         id, number, sale_id, sale_number, party_id, customer_name, business_date, operational_date,
         reason, note, return_value_minor, refund_minor, credit_minor,
         due_settled_minor, advance_created_minor, cogs_reversed_minor,
         refund_account_id, refund_account_code, refund_account_name,
         approved_by_id, approved_by_name, journal_entry_id, created_by_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      returnId,
      returnNumber,
      sale.id,
      sale.invoice_no,
      partyId,
      sale.customer_name,
      businessDate,
      todayDate,
      input.reason,
      input.note,
      returnValueMinor,
      input.refundMinor,
      creditMinor,
      dueSettledMinor,
      advanceCreatedMinor,
      totalCogsReversedMinor,
      refundAccount?.id ?? null,
      refundAccountCode,
      refundAccountName,
      actorId,
      actorName,
      journalEntryId,
      actorId,
      nowIso,
    );

    // Restore stock & create OWNED return lots (netting any negative-stock deficit first)
    for (const line of preparedLines) {
      const prodRow = ctx.sql
        .exec<{ stock_qty_milli: number }>('SELECT stock_qty_milli FROM products WHERE id = ? LIMIT 1', line.saleLine.product_id)
        .one();
      const priorStock = prodRow.stock_qty_milli;
      const nextStock = priorStock + line.qtyMilli;
      if (Math.abs(nextStock) > MAX_QTY_MILLI) {
        throw new DomainError('VALIDATION_ERROR', 'Restored stock quantity exceeds safe limit', 400);
      }
      const deficitSettled = priorStock < 0 ? Math.min(line.qtyMilli, -priorStock) : 0;
      const lotRemaining = line.qtyMilli - deficitSettled;
      const lotStatus = lotRemaining > 0 ? 'OPEN' : 'CLOSED';
      const lotId = generateUlid();

      ctx.sql.exec(
        'UPDATE products SET stock_qty_milli = ?, updated_at = ? WHERE id = ?',
        nextStock,
        nowIso,
        line.saleLine.product_id,
      );
      ctx.sql.exec(
        `INSERT INTO stock_lots (
           id, product_id, location_id, owner_type, source_type, source_id, source_number,
           qty_received_milli, qty_remaining_milli, purchase_unit_cost_subminor, actual_unit_cost_subminor,
           landed_cost_total_minor, expiry_date, status, business_date, created_at, updated_at
         ) VALUES (?, ?, ?, 'OWNED', 'SALES_RETURN', ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?)`,
        lotId,
        line.saleLine.product_id,
        defaultLoc.id,
        returnId,
        returnNumber,
        line.qtyMilli,
        lotRemaining,
        line.unitCostSubminor,
        line.unitCostSubminor,
        lotStatus,
        businessDate,
        nowIso,
        nowIso,
      );
      ctx.sql.exec(
        `INSERT INTO stock_movements (
           id, product_id, source_type, source_id, qty_delta_milli, unit_cost_subminor,
           created_at, location_id, lot_id, direction, source_number, business_date
         ) VALUES (?, ?, 'SALES_RETURN', ?, ?, ?, ?, ?, ?, 'IN', ?, ?)`,
        generateUlid(),
        line.saleLine.product_id,
        returnId,
        line.qtyMilli,
        line.unitCostSubminor,
        nowIso,
        defaultLoc.id,
        lotId,
        returnNumber,
        businessDate,
      );
      ctx.sql.exec(
        `INSERT INTO sales_return_lines (
           id, sales_return_id, sale_line_id, product_id, product_name, unit_name,
           qty_milli, value_minor, cost_minor, restored_lot_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        line.id,
        returnId,
        line.saleLine.id,
        line.saleLine.product_id,
        line.saleLine.product_name,
        line.saleLine.unit_name,
        line.qtyMilli,
        line.valueMinor,
        line.costMinor,
        lotId,
      );

      for (const uid of line.serialIdsToRestore) {
        ctx.sql.exec(
          `UPDATE inventory_units
           SET status = 'AVAILABLE',
               lot_id = ?,
               sale_id = NULL,
               sale_line_id = NULL,
               invoice_number = NULL,
               customer_party_id = NULL,
               customer_name = NULL,
               sold_date = NULL,
               customer_warranty_end = NULL,
               updated_at = ?
           WHERE id = ? AND status = 'SOLD'`,
          lotId,
          nowIso,
          uid,
        );
      }
    }

    if (dueSettledMinor > 0) {
      ctx.sql.exec(
        'UPDATE sales SET due_minor = due_minor - ?, updated_at = ? WHERE id = ?',
        dueSettledMinor,
        nowIso,
        sale.id,
      );
    }

    const dto: SalesReturnDto = {
      id: returnId,
      number: returnNumber,
      saleId: sale.id,
      saleNumber: sale.invoice_no,
      partyId,
      customerName: sale.customer_name,
      businessDate,
      reason: input.reason,
      note: input.note,
      returnValueMinor,
      refundMinor: input.refundMinor,
      creditMinor,
      refundAccountCode,
      refundAccountName,
      approvedByName: actorName,
      lines: preparedLines.map((l) => ({
        id: l.id,
        saleLineId: l.saleLine.id,
        productId: l.saleLine.product_id,
        productName: l.saleLine.product_name,
        unitName: l.saleLine.unit_name,
        qty: l.qtyMilli,
        valueMinor: l.valueMinor,
      })),
      createdAt: nowIso,
    };

    saveIdempotency(ctx.sql, scopedKey, reqHash, 201, dto, nowIso);
    ctx.writeAudit(
      'sale.return.posted',
      returnId,
      actorId,
      {
        id: returnId,
        number: returnNumber,
        saleId: sale.id,
        returnValueMinor,
        refundMinor: input.refundMinor,
        creditMinor,
        dueSettledMinor,
        advanceCreatedMinor,
      },
      nowIso,
    );
    ctx.sql.exec(
      `INSERT INTO outbox_events (id, topic, payload_json, status, created_at)
       VALUES (?, 'sale.return.posted', ?, 'PENDING', ?)`,
      generateUlid(),
      JSON.stringify({ id: returnId, number: returnNumber, saleId: sale.id, returnValueMinor }),
      nowIso,
    );
    return dto;
  });
}

export function listSalesReturns(
  ctx: SaleStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  rawQuery: Record<string, string | undefined>,
): SalesReturnHistoryDto {
  requirePerm(permissions, 'sale.invoice.view');
  const query = validateSalesReturnListQuery(rawQuery);

  const totals = ctx.sql
    .exec<{ val_total: number; ref_total: number }>(
      `SELECT COALESCE(SUM(return_value_minor), 0) AS val_total,
              COALESCE(SUM(refund_minor), 0) AS ref_total
       FROM sales_returns`,
    )
    .one();

  let rows: SalesReturnRow[];
  if (query.cursor) {
    const cur = ctx.sql
      .exec<{ business_date: string; id: string }>(
        'SELECT business_date, id FROM sales_returns WHERE id = ? LIMIT 1',
        query.cursor,
      )
      .toArray()[0];
    if (!cur) {
      throw new DomainError('VALIDATION_ERROR', 'Cursor sales return not found', 400, { field: 'cursor' });
    }
    rows = ctx.sql
      .exec<SalesReturnRow>(
        `SELECT * FROM sales_returns
         WHERE business_date < ? OR (business_date = ? AND id < ?)
         ORDER BY business_date DESC, id DESC
         LIMIT ?`,
        cur.business_date,
        cur.business_date,
        cur.id,
        query.limit + 1,
      )
      .toArray();
  } else {
    rows = ctx.sql
      .exec<SalesReturnRow>(
        `SELECT * FROM sales_returns
         ORDER BY business_date DESC, id DESC
         LIMIT ?`,
        query.limit + 1,
      )
      .toArray();
  }

  const hasMore = rows.length > query.limit;
  const sliced = hasMore ? rows.slice(0, query.limit) : rows;
  const nextCursor = hasMore && sliced.length > 0 ? sliced[sliced.length - 1].id : null;

  return {
    returns: sliced.map((r) => mapSalesReturnDto(ctx.sql, r)),
    nextCursor,
    totalValueMinor: Number(totals.val_total),
    totalRefundMinor: Number(totals.ref_total),
  };
}

export function readSalesReturnDetail(
  ctx: SaleStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  returnId: string,
): SalesReturnDto {
  requirePerm(permissions, 'sale.invoice.view');
  if (!isUlid(returnId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid sales return id', 400, { field: 'id' });
  }
  const row = ctx.sql
    .exec<SalesReturnRow>('SELECT * FROM sales_returns WHERE id = ? LIMIT 1', returnId)
    .toArray()[0];
  if (!row) {
    throw new DomainError('NOT_FOUND', 'Sales return not found', 404);
  }
  return mapSalesReturnDto(ctx.sql, row);
}
