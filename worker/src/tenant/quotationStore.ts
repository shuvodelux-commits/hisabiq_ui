import { DomainError } from '../http/envelope.ts';
import type { PermissionCode } from '../domain/permissions.ts';
import { MAX_MONEY_MINOR } from '../domain/moneyValidation.ts';
import {
  addIsoDays,
  computeQuotationDisplayStatus,
  computeQuotationLineAmounts,
  validateQuotationCreateInput,
  validateQuotationDuplicateInput,
  validateQuotationListQuery,
  validateQuotationStatusInput,
  validateQuotationUpdateInput,
  type QuotationDisplayStatus,
  type QuotationStoredStatus,
  type QuotationTransitionTarget,
  type ValidatedQuotationLineInput,
} from '../domain/quotationValidation.ts';
import { generateUlid, isUlid } from '../domain/ulid.ts';
import { touchTenantWriteTx } from './backupPeriodStore.ts';
import { RECYCLE_RETENTION_MS, recordRecycleEntryTx } from './recycleBinStore.ts';
import {
  escapeLike,
  nextSequence,
  readActorDisplayName,
  readIdempotencyHit,
  readTenantBusinessDate,
  requirePerm,
  resolveOperationId,
  saveIdempotency,
  sha256Hex,
} from './moneyStore.ts';

export interface QuotationStoreContext {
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

export interface QuotationLineDto {
  id: string;
  lineNo: number;
  productId: string;
  productName: string;
  unitId: string | null;
  unitName: string;
  unitFactorMilli: number;
  qtyMilli: number;
  secondaryQtyMilli: number;
  baseQtyMilli: number;
  unitPriceMinor: number;
  lineDiscountMinor: number;
  lineTotalMinor: number;
  netAmountMinor: number;
  displayName: string | null;
}

export interface QuotationListItemDto {
  id: string;
  number: string;
  businessDate: string;
  validUntil: string;
  partyId: string | null;
  customerName: string;
  customerPhone: string | null;
  subtotalMinor: number;
  discountMinor: number;
  grandTotalMinor: number;
  status: QuotationStoredStatus;
  displayStatus: QuotationDisplayStatus;
  itemCount: number;
  convertedSaleId: string | null;
  convertedSaleNumber: string | null;
  convertedAt: string | null;
  version: number;
  updatedAt: string;
}

export interface QuotationDetailDto extends QuotationListItemDto {
  note: string | null;
  lines: QuotationLineDto[];
  createdById: string;
  createdByName: string | null;
  createdAt: string;
}

export interface QuotationListResultDto {
  items: QuotationListItemDto[];
  nextCursor: string | null;
  summary: {
    totalCount: number;
    openCount: number;
    acceptedCount: number;
    convertedCount: number;
    quotedValueMinor: number;
  };
}

export interface QuotationConversionWarning {
  code: 'PARTY_INACTIVE' | 'PARTY_MISSING' | 'PRODUCT_MISSING' | 'PRODUCT_INACTIVE' | 'UNIT_INVALID' | 'PRICE_CHANGED' | 'INSUFFICIENT_STOCK';
  message: string;
  lineId?: string;
  productId?: string;
}

export interface QuotationConversionPreviewLineDto {
  lineId: string;
  productId: string;
  productName: string;
  displayName: string | null;
  unitId: string | null;
  unitName: string;
  unitFactorMilli: number;
  qtyMilli: number;
  secondaryQtyMilli: number;
  baseQtyMilli: number;
  quotedUnitPriceMinor: number;
  currentUnitPriceMinor: number | null;
  lineDiscountMinor: number;
  lineTotalMinor: number;
  netAmountMinor: number;
  availableStockMilli: number;
  productStatus: 'ACTIVE' | 'INACTIVE' | 'MISSING';
  unitValid: boolean;
  priceChanged: boolean;
  insufficientStock: boolean;
}

export interface QuotationConversionPreviewDto {
  quotation: QuotationDetailDto;
  partyStatus: 'ACTIVE' | 'INACTIVE' | 'MISSING' | 'WALK_IN';
  canConvert: boolean;
  warnings: QuotationConversionWarning[];
  lines: QuotationConversionPreviewLineDto[];
}

interface QuotationRow {
  [key: string]: SqlStorageValue;
  id: string;
  number: string;
  business_date: string;
  valid_until: string;
  party_id: string | null;
  customer_name: string;
  customer_phone: string | null;
  note: string | null;
  subtotal_minor: number;
  discount_minor: number;
  grand_total_minor: number;
  status: QuotationStoredStatus;
  converted_sale_id: string | null;
  converted_sale_number: string | null;
  converted_at: string | null;
  deleted_at: string | null;
  recoverable_until_epoch_ms: number | null;
  version: number;
  created_by_id: string;
  created_by_name: string | null;
  updated_by_id: string | null;
  created_at: string;
  updated_at: string;
}

interface QuotationLineRow {
  [key: string]: SqlStorageValue;
  id: string;
  quotation_id: string;
  line_no: number;
  product_id: string;
  product_name: string;
  unit_id: string | null;
  unit_name: string;
  unit_factor_milli: number;
  qty_milli: number;
  secondary_qty_milli: number;
  base_qty_milli: number;
  unit_price_minor: number;
  line_discount_minor: number;
  line_total_minor: number;
  net_amount_minor: number;
  display_name: string | null;
}

interface PreparedQuotationLine {
  id: string;
  lineNo: number;
  productId: string;
  productName: string;
  unitId: string | null;
  unitName: string;
  unitFactorMilli: number;
  qtyMilli: number;
  secondaryQtyMilli: number;
  baseQtyMilli: number;
  unitPriceMinor: number;
  lineDiscountMinor: number;
  lineTotalMinor: number;
  netAmountMinor: number;
  displayName: string | null;
}

function assertSafeMoneyTotal(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_MONEY_MINOR) {
    throw new DomainError('VALIDATION_ERROR', `${field} exceeds maximum allowed monetary range`, 400, { field });
  }
  return value;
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

function mapQuotationLineRow(r: QuotationLineRow): QuotationLineDto {
  return {
    id: r.id,
    lineNo: r.line_no,
    productId: r.product_id,
    productName: r.product_name,
    unitId: r.unit_id,
    unitName: r.unit_name,
    unitFactorMilli: r.unit_factor_milli,
    qtyMilli: r.qty_milli,
    secondaryQtyMilli: r.secondary_qty_milli,
    baseQtyMilli: r.base_qty_milli,
    unitPriceMinor: r.unit_price_minor,
    lineDiscountMinor: r.line_discount_minor,
    lineTotalMinor: r.line_total_minor,
    netAmountMinor: r.net_amount_minor,
    displayName: r.display_name,
  };
}

function mapQuotationRow(
  r: QuotationRow & { item_count?: number },
  todayDate: string,
  canViewPhone: boolean,
): QuotationListItemDto {
  return {
    id: r.id,
    number: r.number,
    businessDate: r.business_date,
    validUntil: r.valid_until,
    partyId: r.party_id,
    customerName: r.customer_name,
    customerPhone: canViewPhone ? r.customer_phone : null,
    subtotalMinor: r.subtotal_minor,
    discountMinor: r.discount_minor,
    grandTotalMinor: r.grand_total_minor,
    status: r.status,
    displayStatus: computeQuotationDisplayStatus(r.status, r.valid_until, todayDate),
    itemCount: Number(r.item_count ?? 0),
    convertedSaleId: r.converted_sale_id,
    convertedSaleNumber: r.converted_sale_number,
    convertedAt: r.converted_at,
    version: r.version,
    updatedAt: r.updated_at,
  };
}

function loadQuotationDetailInternal(
  sql: SqlStorage,
  quotationId: string,
  todayDate: string,
  canViewPhone: boolean,
): QuotationDetailDto {
  const row = sql
    .exec<QuotationRow>('SELECT * FROM quotations WHERE id = ? AND deleted_at IS NULL LIMIT 1', quotationId)
    .toArray()[0];
  if (!row) {
    throw new DomainError('NOT_FOUND', 'Quotation not found', 404);
  }
  const lineRows = sql
    .exec<QuotationLineRow>(
      'SELECT * FROM quotation_lines WHERE quotation_id = ? ORDER BY line_no ASC, id ASC',
      quotationId,
    )
    .toArray();
  const base = mapQuotationRow({ ...row, item_count: lineRows.length }, todayDate, canViewPhone);
  return {
    ...base,
    note: row.note,
    lines: lineRows.map(mapQuotationLineRow),
    createdById: row.created_by_id,
    createdByName: row.created_by_name,
    createdAt: row.created_at,
  };
}

function redactDetailPhone(detail: QuotationDetailDto, canViewPhone: boolean): QuotationDetailDto {
  if (canViewPhone) return detail;
  return { ...detail, customerPhone: null };
}

function resolveActiveCustomerParty(
  sql: SqlStorage,
  partyId: string,
): { id: string; name: string; phone: string | null } {
  const party = sql
    .exec<{ id: string; name: string; phone: string | null; status: string }>(
      `SELECT p.id, p.name, p.phone, p.status
       FROM parties p
       JOIN party_roles pr ON pr.party_id = p.id
       WHERE p.id = ? AND pr.role = 'CUSTOMER'
       LIMIT 1`,
      partyId,
    )
    .toArray()[0];
  if (!party) {
    throw new DomainError('NOT_FOUND', 'Customer not found', 404, { field: 'partyId' });
  }
  if (party.status !== 'ACTIVE') {
    throw new DomainError('PARTY_INACTIVE', `Customer "${party.name}" is inactive`, 409, { field: 'partyId' });
  }
  return { id: party.id, name: party.name, phone: party.phone };
}

function resolveAndPrepareLines(
  sql: SqlStorage,
  lineInputs: readonly ValidatedQuotationLineInput[],
  businessDate: string,
): { preparedLines: PreparedQuotationLine[]; subtotalMinor: number } {
  const preparedLines: PreparedQuotationLine[] = [];
  let subtotalMinor = 0;

  for (let i = 0; i < lineInputs.length; i += 1) {
    const lineInput = lineInputs[i];
    const prod = sql
      .exec<{
        id: string;
        name: string;
        status: 'ACTIVE' | 'INACTIVE';
        base_unit_id: string | null;
        unit_name: string | null;
        unit_price_minor: number;
        offer_enabled: number;
        offer_price_minor: number | null;
        offer_start_date: string | null;
        offer_end_date: string | null;
      }>(
        `SELECT p.id, p.name, p.status, p.base_unit_id, u.name AS unit_name,
                p.unit_price_minor, p.offer_enabled, p.offer_price_minor, p.offer_start_date, p.offer_end_date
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
      throw new DomainError('PRODUCT_INACTIVE', `Product "${prod.name}" is inactive and cannot be quoted`, 409, {
        field: `lines[${i}].productId`,
      });
    }

    let unitFactorMilli = 1000;
    let resolvedUnitId: string | null = prod.base_unit_id;
    let resolvedUnitName = prod.unit_name ?? 'Pcs';
    let defaultUnitSellingPrice = resolveOfferPrice(
      prod.unit_price_minor,
      prod.offer_enabled,
      prod.offer_price_minor,
      prod.offer_start_date,
      prod.offer_end_date,
      businessDate,
    );

    if (lineInput.unitId) {
      const profile = sql
        .exec<{
          conversion_to_base_milli: number;
          selling_price_minor: number;
          unit_name: string | null;
        }>(
          `SELECT pup.conversion_to_base_milli, pup.selling_price_minor, u.name AS unit_name
           FROM product_unit_profiles pup
           LEFT JOIN units u ON u.id = pup.unit_id
           WHERE pup.product_id = ? AND pup.unit_id = ?
           LIMIT 1`,
          prod.id,
          lineInput.unitId,
        )
        .toArray()[0];
      if (profile) {
        unitFactorMilli = profile.conversion_to_base_milli;
        resolvedUnitId = lineInput.unitId;
        resolvedUnitName = profile.unit_name ?? resolvedUnitName;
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

    const unitPriceMinor = lineInput.unitPriceMinor ?? defaultUnitSellingPrice;
    const amounts = computeQuotationLineAmounts({
      qtyMilli: lineInput.qtyMilli,
      secondaryQtyMilli: lineInput.secondaryQtyMilli,
      unitFactorMilli,
      unitPriceMinor,
      lineDiscountMinor: lineInput.lineDiscountMinor,
      fieldPrefix: `lines[${i}]`,
    });

    subtotalMinor = assertSafeMoneyTotal(subtotalMinor + amounts.netAmountMinor, 'subtotalMinor');

    preparedLines.push({
      id: generateUlid(),
      lineNo: i + 1,
      productId: prod.id,
      productName: prod.name,
      unitId: resolvedUnitId,
      unitName: resolvedUnitName,
      unitFactorMilli,
      qtyMilli: lineInput.qtyMilli,
      secondaryQtyMilli: lineInput.secondaryQtyMilli,
      baseQtyMilli: amounts.baseQtyMilli,
      unitPriceMinor,
      lineDiscountMinor: lineInput.lineDiscountMinor,
      lineTotalMinor: amounts.lineTotalMinor,
      netAmountMinor: amounts.netAmountMinor,
      displayName: lineInput.displayName,
    });
  }

  return { preparedLines, subtotalMinor };
}

function insertQuotationLines(sql: SqlStorage, quotationId: string, lines: readonly PreparedQuotationLine[]): void {
  for (const l of lines) {
    sql.exec(
      `INSERT INTO quotation_lines (
         id, quotation_id, line_no, product_id, product_name,
         unit_id, unit_name, unit_factor_milli,
         qty_milli, secondary_qty_milli, base_qty_milli,
         unit_price_minor, line_discount_minor, line_total_minor, net_amount_minor, display_name
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      l.id,
      quotationId,
      l.lineNo,
      l.productId,
      l.productName,
      l.unitId,
      l.unitName,
      l.unitFactorMilli,
      l.qtyMilli,
      l.secondaryQtyMilli,
      l.baseQtyMilli,
      l.unitPriceMinor,
      l.lineDiscountMinor,
      l.lineTotalMinor,
      l.netAmountMinor,
      l.displayName,
    );
  }
}

export function listQuotations(
  ctx: QuotationStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  rawQuery: Record<string, string | undefined>,
): QuotationListResultDto {
  requirePerm(permissions, 'sale.invoice.view');
  const query = validateQuotationListQuery(rawQuery);
  const todayDate = readTenantBusinessDate(ctx.sql);
  const canViewPhone = permissions.has('party.customer.view');

  const where: string[] = ['q.deleted_at IS NULL'];
  const params: SqlStorageValue[] = [];

  if (query.status === 'EXPIRED') {
    where.push("q.status = 'SENT' AND q.valid_until < ?");
    params.push(todayDate);
  } else if (query.status === 'SENT') {
    where.push("q.status = 'SENT' AND q.valid_until >= ?");
    params.push(todayDate);
  } else if (query.status !== 'ALL') {
    where.push('q.status = ?');
    params.push(query.status);
  }

  if (query.partyId) {
    where.push('q.party_id = ?');
    params.push(query.partyId);
  }
  if (query.fromDate) {
    where.push('q.business_date >= ?');
    params.push(query.fromDate);
  }
  if (query.toDate) {
    where.push('q.business_date <= ?');
    params.push(query.toDate);
  }
  if (query.search) {
    const pat = `%${escapeLike(query.search.toLowerCase())}%`;
    if (canViewPhone) {
      where.push(
        `(LOWER(q.number) LIKE ? ESCAPE '\\' OR LOWER(q.customer_name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(q.customer_phone, '')) LIKE ? ESCAPE '\\')`,
      );
      params.push(pat, pat, pat);
    } else {
      where.push(
        `(LOWER(q.number) LIKE ? ESCAPE '\\' OR LOWER(q.customer_name) LIKE ? ESCAPE '\\')`,
      );
      params.push(pat, pat);
    }
  }

  const pageWhere = [...where];
  const pageParams = [...params];
  if (query.cursor) {
    const curRow = ctx.sql
      .exec<{ business_date: string; id: string }>(
        'SELECT business_date, id FROM quotations WHERE id = ? AND deleted_at IS NULL LIMIT 1',
        query.cursor,
      )
      .toArray()[0];
    if (!curRow) {
      throw new DomainError('VALIDATION_ERROR', 'Cursor quotation not found', 400, { field: 'cursor' });
    }
    pageWhere.push('(q.business_date < ? OR (q.business_date = ? AND q.id < ?))');
    pageParams.push(curRow.business_date, curRow.business_date, curRow.id);
  }

  const rows = ctx.sql
    .exec<QuotationRow & { item_count: number }>(
      `SELECT q.*, (SELECT COUNT(*) FROM quotation_lines ql WHERE ql.quotation_id = q.id) AS item_count
       FROM quotations q
       WHERE ${pageWhere.join(' AND ')}
       ORDER BY q.business_date DESC, q.id DESC
       LIMIT ?`,
      ...pageParams,
      query.limit + 1,
    )
    .toArray();

  const hasMore = rows.length > query.limit;
  const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
  const nextCursor = hasMore && pageRows.length > 0 ? pageRows[pageRows.length - 1].id : null;

  const summaryRow = ctx.sql
    .exec<{
      total_count: number;
      open_count: number;
      accepted_count: number;
      converted_count: number;
      quoted_value_minor: number;
    }>(
      `SELECT
         COUNT(*) AS total_count,
         COUNT(CASE WHEN status = 'DRAFT' OR (status = 'SENT' AND valid_until >= ?) THEN 1 END) AS open_count,
         COUNT(CASE WHEN status = 'ACCEPTED' THEN 1 END) AS accepted_count,
         COUNT(CASE WHEN status = 'CONVERTED' THEN 1 END) AS converted_count,
         COALESCE(SUM(grand_total_minor), 0) AS quoted_value_minor
       FROM quotations
       WHERE deleted_at IS NULL`,
      todayDate,
    )
    .one();

  return {
    items: pageRows.map((r) => mapQuotationRow(r, todayDate, canViewPhone)),
    nextCursor,
    summary: {
      totalCount: Number(summaryRow.total_count),
      openCount: Number(summaryRow.open_count),
      acceptedCount: Number(summaryRow.accepted_count),
      convertedCount: Number(summaryRow.converted_count),
      quotedValueMinor: Number(summaryRow.quoted_value_minor),
    },
  };
}

export function readQuotationDetail(
  ctx: QuotationStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  quotationId: string,
): QuotationDetailDto {
  requirePerm(permissions, 'sale.invoice.view');
  if (!isUlid(quotationId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid quotationId', 400, { field: 'id' });
  }
  const todayDate = readTenantBusinessDate(ctx.sql);
  const canViewPhone = permissions.has('party.customer.view');
  return loadQuotationDetailInternal(ctx.sql, quotationId, todayDate, canViewPhone);
}

export function readQuotationConversionPreview(
  ctx: QuotationStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  quotationId: string,
): QuotationConversionPreviewDto {
  requirePerm(permissions, 'sale.invoice.create');
  if (!isUlid(quotationId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid quotationId', 400, { field: 'id' });
  }
  const todayDate = readTenantBusinessDate(ctx.sql);
  const canViewPhone = permissions.has('party.customer.view');
  const detail = loadQuotationDetailInternal(ctx.sql, quotationId, todayDate, canViewPhone);

  if (detail.status === 'CONVERTED') {
    throw new DomainError(
      'QUOTATION_ALREADY_CONVERTED',
      `Quotation ${detail.number} has already been converted to ${detail.convertedSaleNumber ?? 'a sale'}`,
      409,
    );
  }
  if (detail.status !== 'ACCEPTED') {
    throw new DomainError(
      'QUOTATION_NOT_ACCEPTED',
      `Only ACCEPTED quotations can be converted to a POS sale (current status: ${detail.status})`,
      409,
    );
  }

  const warnings: QuotationConversionWarning[] = [];
  let partyStatus: QuotationConversionPreviewDto['partyStatus'] = 'WALK_IN';
  let blockingIssue = false;

  if (detail.partyId) {
    const pRow = ctx.sql
      .exec<{ name: string; status: 'ACTIVE' | 'INACTIVE' }>(
        `SELECT p.name, p.status
         FROM parties p
         JOIN party_roles pr ON pr.party_id = p.id
         WHERE p.id = ? AND pr.role = 'CUSTOMER'
         LIMIT 1`,
        detail.partyId,
      )
      .toArray()[0];
    if (!pRow) {
      partyStatus = 'MISSING';
      blockingIssue = true;
      warnings.push({
        code: 'PARTY_MISSING',
        message: 'Linked customer record is no longer available.',
      });
    } else if (pRow.status !== 'ACTIVE') {
      partyStatus = 'INACTIVE';
      blockingIssue = true;
      warnings.push({
        code: 'PARTY_INACTIVE',
        message: `Customer "${pRow.name}" is inactive. Reactivate customer or convert without customer link.`,
      });
    } else {
      partyStatus = 'ACTIVE';
    }
  }

  const totalRequestedByProduct = new Map<string, number>();
  for (const line of detail.lines) {
    totalRequestedByProduct.set(
      line.productId,
      (totalRequestedByProduct.get(line.productId) ?? 0) + line.baseQtyMilli,
    );
  }

  const previewLines: QuotationConversionPreviewLineDto[] = [];
  for (const line of detail.lines) {
    const prod = ctx.sql
      .exec<{
        id: string;
        name: string;
        status: 'ACTIVE' | 'INACTIVE';
        base_unit_id: string | null;
        stock_qty_milli: number;
        unit_price_minor: number;
        offer_enabled: number;
        offer_price_minor: number | null;
        offer_start_date: string | null;
        offer_end_date: string | null;
        deleted_at: string | null;
      }>(
        `SELECT id, name, status, base_unit_id, stock_qty_milli, unit_price_minor,
                offer_enabled, offer_price_minor, offer_start_date, offer_end_date, deleted_at
         FROM products
         WHERE id = ?
         LIMIT 1`,
        line.productId,
      )
      .toArray()[0];

    if (!prod || prod.deleted_at !== null) {
      blockingIssue = true;
      warnings.push({
        code: 'PRODUCT_MISSING',
        message: `Product "${line.productName}" is deleted or missing.`,
        lineId: line.id,
        productId: line.productId,
      });
      previewLines.push({
        lineId: line.id,
        productId: line.productId,
        productName: line.productName,
        displayName: line.displayName,
        unitId: line.unitId,
        unitName: line.unitName,
        unitFactorMilli: line.unitFactorMilli,
        qtyMilli: line.qtyMilli,
        secondaryQtyMilli: line.secondaryQtyMilli,
        baseQtyMilli: line.baseQtyMilli,
        quotedUnitPriceMinor: line.unitPriceMinor,
        currentUnitPriceMinor: null,
        lineDiscountMinor: line.lineDiscountMinor,
        lineTotalMinor: line.lineTotalMinor,
        netAmountMinor: line.netAmountMinor,
        availableStockMilli: 0,
        productStatus: 'MISSING',
        unitValid: false,
        priceChanged: false,
        insufficientStock: true,
      });
      continue;
    }

    if (prod.status !== 'ACTIVE') {
      blockingIssue = true;
      warnings.push({
        code: 'PRODUCT_INACTIVE',
        message: `Product "${prod.name}" is inactive and cannot be sold.`,
        lineId: line.id,
        productId: line.productId,
      });
    }

    let unitValid = true;
    let currentUnitPriceMinor = resolveOfferPrice(
      prod.unit_price_minor,
      prod.offer_enabled,
      prod.offer_price_minor,
      prod.offer_start_date,
      prod.offer_end_date,
      todayDate,
    );
    if (line.unitId) {
      const profile = ctx.sql
        .exec<{ selling_price_minor: number }>(
          'SELECT selling_price_minor FROM product_unit_profiles WHERE product_id = ? AND unit_id = ? LIMIT 1',
          prod.id,
          line.unitId,
        )
        .toArray()[0];
      if (profile) {
        currentUnitPriceMinor = profile.selling_price_minor;
      } else if (line.unitId !== prod.base_unit_id) {
        unitValid = false;
        blockingIssue = true;
        warnings.push({
          code: 'UNIT_INVALID',
          message: `Quoted unit "${line.unitName}" for "${prod.name}" is no longer configured.`,
          lineId: line.id,
          productId: line.productId,
        });
      }
    }

    const priceChanged = currentUnitPriceMinor !== line.unitPriceMinor;
    if (priceChanged) {
      warnings.push({
        code: 'PRICE_CHANGED',
        message: `Catalog price for "${prod.name}" changed from ${line.unitPriceMinor} to ${currentUnitPriceMinor}.`,
        lineId: line.id,
        productId: line.productId,
      });
    }

    const totalProductReqMilli = totalRequestedByProduct.get(prod.id) ?? line.baseQtyMilli;
    const insufficientStock = prod.stock_qty_milli < totalProductReqMilli;
    if (insufficientStock) {
      warnings.push({
        code: 'INSUFFICIENT_STOCK',
        message: `Insufficient stock for "${prod.name}": quoted ${totalProductReqMilli}, available ${prod.stock_qty_milli}.`,
        lineId: line.id,
        productId: line.productId,
      });
    }

    previewLines.push({
      lineId: line.id,
      productId: prod.id,
      productName: prod.name,
      displayName: line.displayName,
      unitId: line.unitId,
      unitName: line.unitName,
      unitFactorMilli: line.unitFactorMilli,
      qtyMilli: line.qtyMilli,
      secondaryQtyMilli: line.secondaryQtyMilli,
      baseQtyMilli: line.baseQtyMilli,
      quotedUnitPriceMinor: line.unitPriceMinor,
      currentUnitPriceMinor,
      lineDiscountMinor: line.lineDiscountMinor,
      lineTotalMinor: line.lineTotalMinor,
      netAmountMinor: line.netAmountMinor,
      availableStockMilli: prod.stock_qty_milli,
      productStatus: prod.status,
      unitValid,
      priceChanged,
      insufficientStock,
    });
  }

  return {
    quotation: detail,
    partyStatus,
    canConvert: !blockingIssue,
    warnings,
    lines: previewLines,
  };
}

export async function createQuotationTx(
  ctx: QuotationStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  actorId: string,
  operationIdHeader: string | null,
  rawBody: unknown,
): Promise<QuotationDetailDto> {
  requirePerm(permissions, 'sale.invoice.create');
  const input = validateQuotationCreateInput(rawBody);
  const opId = resolveOperationId(operationIdHeader, input.operationId);
  const scopedKey = `quotation_create:${opId}`;
  const reqHash = await sha256Hex(JSON.stringify(input));
  const canViewPhone = permissions.has('party.customer.view');

  const fullDetail = ctx.transactionSync(() => {
    const replay = readIdempotencyHit<QuotationDetailDto>(ctx.sql, scopedKey, reqHash);
    if (replay) return replay;

    const nowIso = new Date().toISOString();
    const todayDate = readTenantBusinessDate(ctx.sql);
    const businessDate = input.businessDate ?? todayDate;
    const validUntil = input.validUntil ?? addIsoDays(businessDate, 7);
    if (validUntil < businessDate) {
      throw new DomainError('VALIDATION_ERROR', 'validUntil cannot be earlier than businessDate', 400, {
        field: 'validUntil',
      });
    }
    touchTenantWriteTx(ctx.sql, nowIso);

    let resolvedCustomerName = input.customerName ?? '';
    let resolvedCustomerPhone = input.customerPhone;
    if (input.partyId) {
      const party = resolveActiveCustomerParty(ctx.sql, input.partyId);
      if (!resolvedCustomerName) resolvedCustomerName = party.name;
      if (resolvedCustomerPhone === null) resolvedCustomerPhone = party.phone;
    }

    const { preparedLines, subtotalMinor } = resolveAndPrepareLines(ctx.sql, input.lines, businessDate);
    if (input.discountMinor > subtotalMinor) {
      throw new DomainError('VALIDATION_ERROR', 'discountMinor cannot exceed subtotalMinor', 400, {
        field: 'discountMinor',
      });
    }
    const grandTotalMinor = subtotalMinor - input.discountMinor;

    const id = generateUlid();
    const number = nextSequence(ctx.sql, 'qt_seq', 'QT');
    const actorName = readActorDisplayName(ctx.sql, actorId);

    ctx.sql.exec(
      `INSERT INTO quotations (
         id, number, business_date, valid_until, party_id, customer_name, customer_phone,
         note, subtotal_minor, discount_minor, grand_total_minor, status,
         version, created_by_id, created_by_name, updated_by_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', 1, ?, ?, ?, ?, ?)`,
      id,
      number,
      businessDate,
      validUntil,
      input.partyId,
      resolvedCustomerName,
      resolvedCustomerPhone,
      input.note,
      subtotalMinor,
      input.discountMinor,
      grandTotalMinor,
      actorId,
      actorName,
      actorId,
      nowIso,
      nowIso,
    );
    insertQuotationLines(ctx.sql, id, preparedLines);

    const detail = loadQuotationDetailInternal(ctx.sql, id, todayDate, true);
    saveIdempotency(ctx.sql, scopedKey, reqHash, 201, detail, nowIso);
    ctx.writeAudit(
      'quotation.created',
      id,
      actorId,
      { id, number, partyId: input.partyId, grandTotalMinor, businessDate, validUntil },
      nowIso,
    );
    return detail;
  });

  return redactDetailPhone(fullDetail, canViewPhone);
}

export function updateQuotationTx(
  ctx: QuotationStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  actorId: string,
  quotationId: string,
  rawBody: unknown,
): QuotationDetailDto {
  requirePerm(permissions, 'sale.invoice.create');
  if (!isUlid(quotationId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid quotationId', 400, { field: 'id' });
  }
  const input = validateQuotationUpdateInput(rawBody);
  const canViewPhone = permissions.has('party.customer.view');

  return ctx.transactionSync(() => {
    const existing = ctx.sql
      .exec<QuotationRow>('SELECT * FROM quotations WHERE id = ? AND deleted_at IS NULL LIMIT 1', quotationId)
      .toArray()[0];
    if (!existing) {
      throw new DomainError('NOT_FOUND', 'Quotation not found', 404);
    }
    if (existing.version !== input.expectedVersion) {
      throw new DomainError(
        'VERSION_CONFLICT',
        `Quotation version conflict: expected ${input.expectedVersion}, found ${existing.version}`,
        409,
        { expectedVersion: String(input.expectedVersion), currentVersion: String(existing.version) },
      );
    }
    if (existing.status === 'CONVERTED') {
      throw new DomainError(
        'QUOTATION_ALREADY_CONVERTED',
        `Quotation ${existing.number} has already been converted and cannot be edited`,
        409,
      );
    }
    if (existing.status === 'DECLINED') {
      throw new DomainError(
        'INVALID_STATE',
        `Declined quotation ${existing.number} cannot be edited; duplicate it instead`,
        409,
      );
    }

    const nowIso = new Date().toISOString();
    const todayDate = readTenantBusinessDate(ctx.sql);
    const businessDate = input.businessDate ?? existing.business_date;
    const validUntil = input.validUntil ?? (businessDate > existing.valid_until ? addIsoDays(businessDate, 7) : existing.valid_until);
    if (validUntil < businessDate) {
      throw new DomainError('VALIDATION_ERROR', 'validUntil cannot be earlier than businessDate', 400, {
        field: 'validUntil',
      });
    }
    touchTenantWriteTx(ctx.sql, nowIso);

    let resolvedCustomerName = input.customerName ?? '';
    let resolvedCustomerPhone = input.customerPhone;
    if (!canViewPhone && !input.customerPhoneProvided && existing.party_id === input.partyId) {
      resolvedCustomerPhone = existing.customer_phone;
    }
    if (input.partyId) {
      const party = resolveActiveCustomerParty(ctx.sql, input.partyId);
      if (!resolvedCustomerName) resolvedCustomerName = party.name;
      if (resolvedCustomerPhone === null) resolvedCustomerPhone = party.phone;
    }

    const { preparedLines, subtotalMinor } = resolveAndPrepareLines(ctx.sql, input.lines, businessDate);
    if (input.discountMinor > subtotalMinor) {
      throw new DomainError('VALIDATION_ERROR', 'discountMinor cannot exceed subtotalMinor', 400, {
        field: 'discountMinor',
      });
    }
    const grandTotalMinor = subtotalMinor - input.discountMinor;
    const nextVersion = existing.version + 1;

    ctx.sql.exec('DELETE FROM quotation_lines WHERE quotation_id = ?', quotationId);
    insertQuotationLines(ctx.sql, quotationId, preparedLines);

    // Editing DRAFT, SENT, or ACCEPTED resets status to DRAFT per D11 / preview parity
    ctx.sql.exec(
      `UPDATE quotations
       SET business_date = ?, valid_until = ?, party_id = ?, customer_name = ?, customer_phone = ?,
           note = ?, subtotal_minor = ?, discount_minor = ?, grand_total_minor = ?,
           status = 'DRAFT', version = ?, updated_by_id = ?, updated_at = ?
       WHERE id = ? AND version = ? AND deleted_at IS NULL`,
      businessDate,
      validUntil,
      input.partyId,
      resolvedCustomerName,
      resolvedCustomerPhone,
      input.note,
      subtotalMinor,
      input.discountMinor,
      grandTotalMinor,
      nextVersion,
      actorId,
      nowIso,
      quotationId,
      existing.version,
    );

    ctx.writeAudit(
      'quotation.updated',
      quotationId,
      actorId,
      {
        id: quotationId,
        number: existing.number,
        previousStatus: existing.status,
        status: 'DRAFT',
        grandTotalMinor,
        version: nextVersion,
      },
      nowIso,
    );

    return loadQuotationDetailInternal(ctx.sql, quotationId, todayDate, canViewPhone);
  });
}

const TRANSITION_ALLOWLIST: Record<QuotationStoredStatus, readonly QuotationTransitionTarget[]> = {
  DRAFT: ['SENT'],
  SENT: ['ACCEPTED', 'DECLINED', 'DRAFT'],
  ACCEPTED: ['DRAFT'],
  DECLINED: [],
  CONVERTED: [],
};

export function transitionQuotationStatusTx(
  ctx: QuotationStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  actorId: string,
  quotationId: string,
  rawBody: unknown,
): QuotationDetailDto {
  requirePerm(permissions, 'sale.invoice.create');
  if (!isUlid(quotationId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid quotationId', 400, { field: 'id' });
  }
  const input = validateQuotationStatusInput(rawBody);
  const canViewPhone = permissions.has('party.customer.view');

  return ctx.transactionSync(() => {
    const existing = ctx.sql
      .exec<QuotationRow>('SELECT * FROM quotations WHERE id = ? AND deleted_at IS NULL LIMIT 1', quotationId)
      .toArray()[0];
    if (!existing) {
      throw new DomainError('NOT_FOUND', 'Quotation not found', 404);
    }
    if (existing.version !== input.expectedVersion) {
      throw new DomainError(
        'VERSION_CONFLICT',
        `Quotation version conflict: expected ${input.expectedVersion}, found ${existing.version}`,
        409,
        { expectedVersion: String(input.expectedVersion), currentVersion: String(existing.version) },
      );
    }
    if (existing.status === 'CONVERTED') {
      throw new DomainError(
        'QUOTATION_ALREADY_CONVERTED',
        `Quotation ${existing.number} is already converted and cannot change status`,
        409,
      );
    }
    if (!TRANSITION_ALLOWLIST[existing.status].includes(input.status)) {
      throw new DomainError(
        'INVALID_STATE',
        `Transition from ${existing.status} to ${input.status} is not allowed`,
        409,
      );
    }

    const todayDate = readTenantBusinessDate(ctx.sql);
    if (input.status === 'ACCEPTED' && existing.valid_until < todayDate) {
      throw new DomainError(
        'QUOTATION_EXPIRED',
        `Quotation ${existing.number} expired on ${existing.valid_until}; revise it before accepting`,
        409,
      );
    }

    const nowIso = new Date().toISOString();
    const nextVersion = existing.version + 1;
    touchTenantWriteTx(ctx.sql, nowIso);

    ctx.sql.exec(
      `UPDATE quotations
       SET status = ?, version = ?, updated_by_id = ?, updated_at = ?
       WHERE id = ? AND version = ? AND deleted_at IS NULL`,
      input.status,
      nextVersion,
      actorId,
      nowIso,
      quotationId,
      existing.version,
    );

    ctx.writeAudit(
      'quotation.status_changed',
      quotationId,
      actorId,
      {
        id: quotationId,
        number: existing.number,
        fromStatus: existing.status,
        toStatus: input.status,
        version: nextVersion,
      },
      nowIso,
    );

    return loadQuotationDetailInternal(ctx.sql, quotationId, todayDate, canViewPhone);
  });
}

export async function duplicateQuotationTx(
  ctx: QuotationStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  actorId: string,
  quotationId: string,
  operationIdHeader: string | null,
  rawBody: unknown,
): Promise<QuotationDetailDto> {
  requirePerm(permissions, 'sale.invoice.create');
  if (!isUlid(quotationId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid quotationId', 400, { field: 'id' });
  }
  const input = validateQuotationDuplicateInput(rawBody);
  if (operationIdHeader && !isUlid(operationIdHeader)) {
    throw new DomainError('VALIDATION_ERROR', 'Idempotency-Key must be a valid ULID', 400, {
      field: 'Idempotency-Key',
    });
  }
  if (operationIdHeader && input.operationId && operationIdHeader !== input.operationId) {
    throw new DomainError('VALIDATION_ERROR', 'Idempotency-Key header does not match body operationId', 400, {
      field: 'operationId',
    });
  }
  const opId = operationIdHeader ?? input.operationId;
  const scopedKey = opId ? `quotation_duplicate:${quotationId}:${opId}` : null;
  const reqHash = scopedKey ? await sha256Hex(JSON.stringify({ quotationId, ...input })) : null;
  const canViewPhone = permissions.has('party.customer.view');

  const fullDetail = ctx.transactionSync(() => {
    if (scopedKey && reqHash) {
      const replay = readIdempotencyHit<QuotationDetailDto>(ctx.sql, scopedKey, reqHash);
      if (replay) return replay;
    }

    const source = ctx.sql
      .exec<QuotationRow>('SELECT * FROM quotations WHERE id = ? AND deleted_at IS NULL LIMIT 1', quotationId)
      .toArray()[0];
    if (!source) {
      throw new DomainError('NOT_FOUND', 'Quotation not found', 404);
    }

    const todayDate = readTenantBusinessDate(ctx.sql);
    const businessDate = input.businessDate ?? todayDate;
    const validUntil = input.validUntil ?? addIsoDays(businessDate, 7);
    if (validUntil < businessDate) {
      throw new DomainError('VALIDATION_ERROR', 'validUntil cannot be earlier than businessDate', 400, {
        field: 'validUntil',
      });
    }

    let resolvedCustomerName = source.customer_name;
    let resolvedCustomerPhone = source.customer_phone;
    if (source.party_id) {
      const party = resolveActiveCustomerParty(ctx.sql, source.party_id);
      resolvedCustomerName = party.name;
      resolvedCustomerPhone = source.customer_phone ?? party.phone;
    }

    const sourceLines = ctx.sql
      .exec<QuotationLineRow>(
        'SELECT * FROM quotation_lines WHERE quotation_id = ? ORDER BY line_no ASC, id ASC',
        quotationId,
      )
      .toArray();
    if (sourceLines.length === 0) {
      throw new DomainError('INVALID_STATE', 'Source quotation has no lines to duplicate', 409);
    }

    // Re-validate source lines against active products & configured units and preserve quoted amounts
    const lineInputs: ValidatedQuotationLineInput[] = sourceLines.map((l) => ({
      productId: l.product_id,
      unitId: l.unit_id,
      qtyMilli: l.qty_milli,
      secondaryQtyMilli: l.secondary_qty_milli,
      unitPriceMinor: l.unit_price_minor,
      lineDiscountMinor: l.line_discount_minor,
      displayName: l.display_name,
    }));
    const { preparedLines, subtotalMinor } = resolveAndPrepareLines(ctx.sql, lineInputs, businessDate);
    if (source.discount_minor > subtotalMinor) {
      throw new DomainError('VALIDATION_ERROR', 'discountMinor cannot exceed subtotalMinor', 400);
    }
    const grandTotalMinor = subtotalMinor - source.discount_minor;

    const nowIso = new Date().toISOString();
    touchTenantWriteTx(ctx.sql, nowIso);
    const newId = generateUlid();
    const newNumber = nextSequence(ctx.sql, 'qt_seq', 'QT');
    const actorName = readActorDisplayName(ctx.sql, actorId);

    ctx.sql.exec(
      `INSERT INTO quotations (
         id, number, business_date, valid_until, party_id, customer_name, customer_phone,
         note, subtotal_minor, discount_minor, grand_total_minor, status,
         version, created_by_id, created_by_name, updated_by_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', 1, ?, ?, ?, ?, ?)`,
      newId,
      newNumber,
      businessDate,
      validUntil,
      source.party_id,
      resolvedCustomerName,
      resolvedCustomerPhone,
      source.note,
      subtotalMinor,
      source.discount_minor,
      grandTotalMinor,
      actorId,
      actorName,
      actorId,
      nowIso,
      nowIso,
    );
    insertQuotationLines(ctx.sql, newId, preparedLines);

    const detail = loadQuotationDetailInternal(ctx.sql, newId, todayDate, true);
    if (scopedKey && reqHash) {
      saveIdempotency(ctx.sql, scopedKey, reqHash, 201, detail, nowIso);
    }
    ctx.writeAudit(
      'quotation.duplicated',
      newId,
      actorId,
      { id: newId, number: newNumber, sourceQuotationId: source.id, sourceQuotationNumber: source.number },
      nowIso,
    );
    return detail;
  });

  return redactDetailPhone(fullDetail, canViewPhone);
}

export function deleteQuotationDraftTx(
  ctx: QuotationStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  actorId: string,
  quotationId: string,
): { deleted: true; id: string; recycleEntryId: string } {
  requirePerm(permissions, 'sale.invoice.create');
  if (!isUlid(quotationId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid quotationId', 400, { field: 'id' });
  }

  return ctx.transactionSync(() => {
    const existing = ctx.sql
      .exec<QuotationRow>('SELECT * FROM quotations WHERE id = ? AND deleted_at IS NULL LIMIT 1', quotationId)
      .toArray()[0];
    if (!existing) {
      throw new DomainError('NOT_FOUND', 'Quotation not found', 404);
    }
    if (existing.status !== 'DRAFT') {
      throw new DomainError(
        'INVALID_STATE',
        `Only DRAFT quotations can move to Recycle Bin (current status: ${existing.status})`,
        409,
      );
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresEpochMs = nowMs + RECYCLE_RETENTION_MS;
    touchTenantWriteTx(ctx.sql, nowIso);

    ctx.sql.exec(
      `UPDATE quotations
       SET deleted_at = ?, recoverable_until_epoch_ms = ?, version = version + 1, updated_by_id = ?, updated_at = ?
       WHERE id = ? AND deleted_at IS NULL`,
      nowIso,
      expiresEpochMs,
      actorId,
      nowIso,
      quotationId,
    );

    const itemCount = ctx.sql
      .exec<{ c: number }>('SELECT COUNT(*) AS c FROM quotation_lines WHERE quotation_id = ?', quotationId)
      .one().c;

    const recycleEntry = recordRecycleEntryTx(ctx.sql, {
      entityKind: 'QUOTATION',
      module: 'SALES',
      sourceId: existing.id,
      label: existing.number,
      summary: {
        customerName: existing.customer_name,
        itemCount,
        grandTotalMinor: existing.grand_total_minor,
        businessDate: existing.business_date,
        validUntil: existing.valid_until,
      },
      snapshot: {
        id: existing.id,
        number: existing.number,
        customerName: existing.customer_name,
        businessDate: existing.business_date,
        validUntil: existing.valid_until,
        grandTotalMinor: existing.grand_total_minor,
        itemCount,
      },
      actorId,
      actorName: readActorDisplayName(ctx.sql, actorId),
      nowIso,
      expiresEpochMs,
    });

    ctx.writeAudit(
      'quotation.deleted',
      quotationId,
      actorId,
      { id: quotationId, number: existing.number, recycleEntryId: recycleEntry.id },
      nowIso,
    );

    return { deleted: true, id: quotationId, recycleEntryId: recycleEntry.id };
  });
}
