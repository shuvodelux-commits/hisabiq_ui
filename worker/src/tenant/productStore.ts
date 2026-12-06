import { DomainError } from '../http/envelope.ts';
import { assertPeriodOpenTx, touchTenantWriteTx } from './backupPeriodStore.ts';
import { generateUlid, isUlid } from '../domain/ulid.ts';
import {
  assertPositiveVersion,
  computeStockStatus,
  computeStockValueMinor,
  isOfferLive,
  normalizeCatalogNameKey,
  roundHalfUpDiv,
  todayInTimezone,
  validateImportBatch,
  validateRichProductInput,
  validateSimpleProductInput,
  validateUnitProfiles,
  type ProductStatus,
  type ProductType,
  type ProductUnitProfileInput,
  type StockStatus,
} from '../domain/catalogValidation.ts';
import { ensureDefaultLocation, seedDefaultUnitsOnce } from './catalogStore.ts';
import { computeOwnedStockValuesByProduct, resolveOwnedStockValueMinor } from './inventoryStore.ts';

export interface ProductStoreContext {
  sql: SqlStorage;
  transactionSync: <T>(fn: () => T) => T;
  writeAudit: (eventType: string, sourceId: string, actorId: string, payload: unknown, nowIso: string) => void;
  getTimezone: () => string;
}

export interface ServerProductDto {
  id: string;
  name: string;
  displayName: string;
  brandId: string | null;
  brandName: string | null;
  categoryId: string | null;
  categoryName: string | null;
  parentCategoryName: string | null;
  sku: string | null;
  barcode: string | null;
  description: string | null;
  baseUnitId: string;
  baseUnitName: string;
  sellingPriceMinor: number;
  purchasePriceMinor?: number;
  minStockQty: number;
  status: ProductStatus;
  defaultDiscountType: 'FIXED_AMOUNT' | 'PERCENTAGE' | null;
  defaultDiscountValue: number | null;
  offerEnabled: boolean;
  offerPriceMinor: number | null;
  offerStartDate: string | null;
  offerEndDate: string | null;
  offerLive: boolean;
  hasImage: boolean;
  tracksExpiry: boolean;
  tracksSerial: boolean;
  conversion: { unitId: string; unitName: string; factorQty: number } | null;
  stockQty: number;
  stockValueMinor?: number;
  stockStatus: StockStatus;
  hasStockHistory: boolean;
  usualSupplierId: string | null;
  usualSupplierName: string | null;
  minOrderQty: number | null;
  warrantyMonths: number | null;
  supplierWarrantyMonths: number | null;
  version: number;
}

export interface ProductUnitProfileDto {
  id: string;
  unitId: string;
  unitName: string;
  unitSymbol: string | null;
  level: number;
  conversionToBaseMilli: number;
  sellingPriceMinor: number;
  purchasePriceMinor?: number;
  barcode: string | null;
  isDefaultSale: boolean;
  isDefaultPurchase: boolean;
}

export interface RichProductDto extends ServerProductDto {
  nameBn: string | null;
  productType: ProductType;
  unitProfiles: ProductUnitProfileDto[];
}

export interface ProductListQuery {
  search?: string;
  brandId?: string;
  categoryId?: string;
  status?: ProductStatus;
  cursor?: string;
  limit?: number;
  sort?:
    | 'name'
    | 'barcode'
    | 'categoryName'
    | 'unitName'
    | 'sellingPrice'
    | 'purchasePrice'
    | 'minStockQty'
    | 'status';
  direction?: 'ASC' | 'DESC';
}

export interface ProductListResult {
  data: ServerProductDto[];
  page: { nextCursor: string | null; hasMore: boolean };
  summary: { total: number; active: number; inactive: number; withoutBarcode: number };
}

export interface ImportBatchPermissions {
  canManageUnits: boolean;
  canManageBrands: boolean;
  canManageCategories: boolean;
  canAdjustStock: boolean;
  canViewCost: boolean;
}

export interface ImportBatchReceipt {
  importedCount: number;
  createdCategories: number;
  createdBrands: number;
  createdUnits: number;
  openingStockValueMinor?: number;
  productIds: string[];
}

interface RawProductRow {
  [key: string]: SqlStorageValue;
  id: string;
  sku: string | null;
  name: string;
  name_bn: string | null;
  stock_qty_milli: number;
  unit_cost_subminor: number;
  unit_price_minor: number;
  purchase_price_minor: number;
  brand_id: string | null;
  brand_name: string | null;
  category_id: string | null;
  category_name: string | null;
  parent_category_name: string | null;
  base_unit_id: string | null;
  base_unit_name: string | null;
  barcode: string | null;
  description: string | null;
  product_type: string;
  status: ProductStatus;
  min_stock_milli: number;
  default_discount_type: 'FIXED_AMOUNT' | 'PERCENTAGE' | null;
  default_discount_value: number | null;
  offer_enabled: number;
  offer_price_minor: number | null;
  offer_start_date: string | null;
  offer_end_date: string | null;
  tracks_expiry: number;
  tracks_serial: number;
  conversion_unit_id: string | null;
  conversion_unit_name: string | null;
  conversion_factor_milli: number | null;
  usual_supplier_id: string | null;
  min_order_milli: number | null;
  warranty_months: number | null;
  supplier_warranty_months: number | null;
  image_r2_key: string | null;
  version: number;
  has_stock_history: number;
}

const PRODUCT_SELECT_SQL = `
  SELECT
    p.id,
    p.sku,
    p.name,
    p.name_bn,
    p.stock_qty_milli,
    p.unit_cost_subminor,
    p.unit_price_minor,
    p.purchase_price_minor,
    p.brand_id,
    b.name AS brand_name,
    p.category_id,
    c.name AS category_name,
    pc.name AS parent_category_name,
    p.base_unit_id,
    u.name AS base_unit_name,
    p.barcode,
    p.description,
    p.product_type,
    p.status,
    p.min_stock_milli,
    p.default_discount_type,
    p.default_discount_value,
    p.offer_enabled,
    p.offer_price_minor,
    p.offer_start_date,
    p.offer_end_date,
    p.tracks_expiry,
    p.tracks_serial,
    p.conversion_unit_id,
    cu.name AS conversion_unit_name,
    p.conversion_factor_milli,
    p.usual_supplier_id,
    p.min_order_milli,
    p.warranty_months,
    p.supplier_warranty_months,
    p.image_r2_key,
    p.version,
    CASE WHEN EXISTS (SELECT 1 FROM stock_movements sm WHERE sm.product_id = p.id) THEN 1 ELSE 0 END AS has_stock_history
  FROM products p
  LEFT JOIN brands b ON b.id = p.brand_id
  LEFT JOIN categories c ON c.id = p.category_id
  LEFT JOIN categories pc ON pc.id = c.parent_id
  LEFT JOIN units u ON u.id = p.base_unit_id
  LEFT JOIN units cu ON cu.id = p.conversion_unit_id
`;

const encoder = new TextEncoder();
async function sha256Hex(payload: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(payload));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function mapProductRow(
  row: RawProductRow,
  canViewCost: boolean,
  todayDate: string,
  fallbackUnitId: string,
  fallbackUnitName: string,
  lotSummary?: { lotQtyMilli: number; lotValueMinor: number },
): ServerProductDto {
  const baseUnitId = row.base_unit_id ?? fallbackUnitId;
  const baseUnitName = row.base_unit_name ?? fallbackUnitName;
  const offerEnabled = row.offer_enabled === 1;
  const conversion =
    row.conversion_unit_id && row.conversion_factor_milli
      ? {
          unitId: row.conversion_unit_id,
          unitName: row.conversion_unit_name ?? 'Unit',
          factorQty: row.conversion_factor_milli,
        }
      : null;

  const dto: ServerProductDto = {
    id: row.id,
    name: row.name,
    displayName: row.name,
    brandId: row.brand_id,
    brandName: row.brand_name,
    categoryId: row.category_id,
    categoryName: row.category_name,
    parentCategoryName: row.parent_category_name,
    sku: row.sku,
    barcode: row.barcode,
    description: row.description,
    baseUnitId,
    baseUnitName,
    sellingPriceMinor: row.unit_price_minor,
    minStockQty: row.min_stock_milli,
    status: row.status,
    defaultDiscountType: row.default_discount_type,
    defaultDiscountValue: row.default_discount_value,
    offerEnabled,
    offerPriceMinor: row.offer_price_minor,
    offerStartDate: row.offer_start_date,
    offerEndDate: row.offer_end_date,
    offerLive: isOfferLive(offerEnabled, row.offer_price_minor, row.offer_start_date, row.offer_end_date, todayDate),
    hasImage: row.image_r2_key !== null,
    tracksExpiry: row.tracks_expiry === 1,
    tracksSerial: row.tracks_serial === 1,
    conversion,
    stockQty: row.stock_qty_milli,
    stockStatus: computeStockStatus(row.stock_qty_milli, row.min_stock_milli),
    hasStockHistory: row.has_stock_history === 1,
    usualSupplierId: row.usual_supplier_id,
    usualSupplierName: null,
    minOrderQty: row.min_order_milli,
    warrantyMonths: row.warranty_months,
    supplierWarrantyMonths: row.supplier_warranty_months,
    version: row.version,
  };

  if (canViewCost) {
    dto.purchasePriceMinor = row.purchase_price_minor;
    dto.stockValueMinor = resolveOwnedStockValueMinor(row.stock_qty_milli, row.unit_cost_subminor, lotSummary);
  }
  return dto;
}

function getFallbackUnit(sql: SqlStorage): { id: string; name: string } {
  const row = sql
    .exec<{ id: string; name: string }>("SELECT id, name FROM units WHERE state = 'ACTIVE' ORDER BY id ASC LIMIT 1")
    .toArray();
  if (row.length > 0) return row[0];
  const anyRow = sql.exec<{ id: string; name: string }>('SELECT id, name FROM units ORDER BY id ASC LIMIT 1').toArray();
  if (anyRow.length > 0) return anyRow[0];
  // Only reachable for legacy Phase 0 products seeded without units after all units were deleted
  return { id: '00000000000000000000000000', name: 'Piece' };
}

export function readUnitProfiles(
  sql: SqlStorage,
  productId: string,
  canViewCost: boolean,
): ProductUnitProfileDto[] {
  const rows = sql
    .exec<{
      id: string;
      unit_id: string;
      unit_name: string;
      unit_symbol: string | null;
      level: number;
      conversion_to_base_milli: number;
      selling_price_minor: number;
      purchase_price_minor: number;
      barcode: string | null;
      is_default_sale: number;
      is_default_purchase: number;
    }>(
      `SELECT pup.id, pup.unit_id, u.name AS unit_name, u.symbol AS unit_symbol,
              pup.level, pup.conversion_to_base_milli, pup.selling_price_minor,
              pup.purchase_price_minor, pup.barcode, pup.is_default_sale, pup.is_default_purchase
       FROM product_unit_profiles pup
       JOIN units u ON u.id = pup.unit_id
       WHERE pup.product_id = ?
       ORDER BY pup.level ASC, pup.id ASC`,
      productId,
    )
    .toArray();

  return rows.map((r) => {
    const out: ProductUnitProfileDto = {
      id: r.id,
      unitId: r.unit_id,
      unitName: r.unit_name,
      unitSymbol: r.unit_symbol,
      level: r.level,
      conversionToBaseMilli: r.conversion_to_base_milli,
      sellingPriceMinor: r.selling_price_minor,
      barcode: r.barcode,
      isDefaultSale: r.is_default_sale === 1,
      isDefaultPurchase: r.is_default_purchase === 1,
    };
    if (canViewCost) {
      out.purchasePriceMinor = r.purchase_price_minor;
    }
    return out;
  });
}

function assertSelectableUnit(
  sql: SqlStorage,
  unitId: string,
  field: string,
  allowedArchivedIds?: ReadonlySet<string>,
): void {
  const rows = sql.exec<{ state: string }>('SELECT state FROM units WHERE id = ?', unitId).toArray();
  if (rows.length === 0) {
    throw new DomainError('NOT_FOUND', `${field} unit not found`, 404, { field });
  }
  if (rows[0].state !== 'ACTIVE') {
    if (rows[0].state === 'ARCHIVED' && allowedArchivedIds?.has(unitId)) return;
    throw new DomainError('VALIDATION_ERROR', `${field} unit must be ACTIVE`, 400, { field });
  }
}

function assertSelectableBrand(
  sql: SqlStorage,
  brandId: string | null,
  allowedArchivedId?: string | null,
): void {
  if (!brandId) return;
  const rows = sql.exec<{ state: string }>('SELECT state FROM brands WHERE id = ?', brandId).toArray();
  if (rows.length === 0) {
    throw new DomainError('NOT_FOUND', 'Brand not found', 404, { field: 'brandId' });
  }
  if (rows[0].state !== 'ACTIVE') {
    if (rows[0].state === 'ARCHIVED' && allowedArchivedId === brandId) return;
    throw new DomainError('VALIDATION_ERROR', 'Brand must be ACTIVE', 400, { field: 'brandId' });
  }
}

function assertSelectableCategory(
  sql: SqlStorage,
  categoryId: string | null,
  allowedArchivedId?: string | null,
): void {
  if (!categoryId) return;
  const rows = sql.exec<{ state: string }>('SELECT state FROM categories WHERE id = ?', categoryId).toArray();
  if (rows.length === 0) {
    throw new DomainError('NOT_FOUND', 'Category not found', 404, { field: 'categoryId' });
  }
  if (rows[0].state !== 'ACTIVE') {
    if (rows[0].state === 'ARCHIVED' && allowedArchivedId === categoryId) return;
    throw new DomainError('VALIDATION_ERROR', 'Category must be ACTIVE', 400, { field: 'categoryId' });
  }
}

function assertUniqueSkuAndBarcode(
  sql: SqlStorage,
  sku: string | null,
  barcode: string | null,
  excludeProductId?: string,
  allowSameProductBaseProfileBarcode = false,
): void {
  if (sku !== null) {
    const rows = sql
      .exec<{ id: string }>('SELECT id FROM products WHERE deleted_at IS NULL AND LOWER(sku) = LOWER(?)', sku)
      .toArray();
    if (rows.some((r) => r.id !== excludeProductId)) {
      throw new DomainError('DUPLICATE_SKU', `SKU "${sku}" is already assigned to another product`, 409, {
        field: 'sku',
      });
    }
  }
  if (barcode !== null) {
    const prodRows = sql
      .exec<{ id: string }>(
        'SELECT id FROM products WHERE deleted_at IS NULL AND LOWER(barcode) = LOWER(?)',
        barcode,
      )
      .toArray();
    if (prodRows.some((r) => r.id !== excludeProductId)) {
      throw new DomainError('DUPLICATE_BARCODE', `Barcode "${barcode}" is already assigned to another product`, 409, {
        field: 'barcode',
      });
    }
    const profileRows = sql
      .exec<{ product_id: string; level: number }>(
        'SELECT product_id, level FROM product_unit_profiles WHERE LOWER(barcode) = LOWER(?)',
        barcode,
      )
      .toArray();
    for (const r of profileRows) {
      if (r.product_id !== excludeProductId) {
        throw new DomainError(
          'DUPLICATE_BARCODE',
          `Barcode "${barcode}" is already assigned to another unit profile`,
          409,
          { field: 'barcode' },
        );
      }
      // On same-product update, reject collision with non-base (level > 0) profiles to avoid SQLite UNIQUE 500
      if (allowSameProductBaseProfileBarcode && r.level > 0) {
        throw new DomainError(
          'DUPLICATE_BARCODE',
          `Barcode "${barcode}" is already assigned to a secondary unit profile on this product`,
          409,
          { field: 'barcode' },
        );
      }
    }
  }
}

function writeUnitProfilesSql(
  sql: SqlStorage,
  productId: string,
  profiles: readonly ProductUnitProfileInput[],
  nowIso: string,
  allowedArchivedUnitIds?: ReadonlySet<string>,
): void {
  for (const prof of profiles) {
    assertSelectableUnit(sql, prof.unitId, 'unitProfiles.unitId', allowedArchivedUnitIds);
    if (prof.barcode !== null) {
      const otherProd = sql
        .exec<{ id: string }>(
          'SELECT id FROM products WHERE deleted_at IS NULL AND id != ? AND LOWER(barcode) = LOWER(?)',
          productId,
          prof.barcode,
        )
        .toArray();
      if (otherProd.length > 0) {
        throw new DomainError('DUPLICATE_BARCODE', `Barcode "${prof.barcode}" is already used by another product`, 409);
      }
      const otherProf = sql
        .exec<{ product_id: string }>(
          'SELECT product_id FROM product_unit_profiles WHERE product_id != ? AND LOWER(barcode) = LOWER(?)',
          productId,
          prof.barcode,
        )
        .toArray();
      if (otherProf.length > 0) {
        throw new DomainError('DUPLICATE_BARCODE', `Barcode "${prof.barcode}" is already used by another unit profile`, 409);
      }
    }
  }

  sql.exec('DELETE FROM product_unit_profiles WHERE product_id = ?', productId);
  for (const prof of profiles) {
    sql.exec(
      `INSERT INTO product_unit_profiles (
         id, product_id, unit_id, level, conversion_to_base_milli,
         selling_price_minor, purchase_price_minor, barcode,
         is_default_sale, is_default_purchase, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      generateUlid(),
      productId,
      prof.unitId,
      prof.level,
      prof.conversionToBaseMilli,
      prof.sellingPriceMinor,
      prof.purchasePriceMinor,
      prof.barcode,
      prof.isDefaultSale ? 1 : 0,
      prof.isDefaultPurchase ? 1 : 0,
      nowIso,
      nowIso,
    );
  }
}

export function getProductById(
  ctx: ProductStoreContext,
  productId: string,
  canViewCost: boolean,
): ServerProductDto {
  if (!isUlid(productId)) {
    throw new DomainError('VALIDATION_ERROR', 'Product ID must be a valid ULID', 400);
  }
  const rows = ctx.sql
    .exec<RawProductRow>(`${PRODUCT_SELECT_SQL} WHERE p.id = ? AND p.deleted_at IS NULL`, productId)
    .toArray();
  if (rows.length === 0) {
    throw new DomainError('NOT_FOUND', 'Product not found', 404);
  }
  const fallback = getFallbackUnit(ctx.sql);
  const lotMap = canViewCost ? computeOwnedStockValuesByProduct(ctx.sql, [productId]) : null;
  return mapProductRow(
    rows[0],
    canViewCost,
    todayInTimezone(ctx.getTimezone()),
    fallback.id,
    fallback.name,
    lotMap?.get(productId),
  );
}

export function getRichProductById(
  ctx: ProductStoreContext,
  productId: string,
  canViewCost: boolean,
): RichProductDto {
  if (!isUlid(productId)) {
    throw new DomainError('VALIDATION_ERROR', 'Product ID must be a valid ULID', 400);
  }
  const rows = ctx.sql
    .exec<RawProductRow>(`${PRODUCT_SELECT_SQL} WHERE p.id = ? AND p.deleted_at IS NULL`, productId)
    .toArray();
  if (rows.length === 0) {
    throw new DomainError('NOT_FOUND', 'Product not found', 404);
  }
  const row = rows[0];
  const fallback = getFallbackUnit(ctx.sql);
  const lotMap = canViewCost ? computeOwnedStockValuesByProduct(ctx.sql, [productId]) : null;
  const base = mapProductRow(
    row,
    canViewCost,
    todayInTimezone(ctx.getTimezone()),
    fallback.id,
    fallback.name,
    lotMap?.get(productId),
  );
  const profiles = readUnitProfiles(ctx.sql, productId, canViewCost);
  return {
    ...base,
    nameBn: row.name_bn,
    productType: (row.product_type as ProductType) ?? 'STANDARD',
    unitProfiles: profiles,
  };
}

export function listProductsQuery(
  ctx: ProductStoreContext,
  query: ProductListQuery,
  canViewCost: boolean,
): ProductListResult {
  if (query.sort === 'purchasePrice' && !canViewCost) {
    throw new DomainError('FORBIDDEN', 'Missing permission inventory.cost.view to sort by purchase price', 403);
  }

  const limit = query.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new DomainError('VALIDATION_ERROR', 'limit must be 1..200', 400);
  }

  const where: string[] = ['p.deleted_at IS NULL'];
  const binds: SqlStorageValue[] = [];

  if (query.search !== undefined && query.search.trim().length > 0) {
    const like = `%${query.search.trim().toLowerCase()}%`;
    where.push(
      `(LOWER(p.name) LIKE ? OR LOWER(COALESCE(p.name_bn, '')) LIKE ? OR LOWER(COALESCE(p.sku, '')) LIKE ? OR LOWER(COALESCE(p.barcode, '')) LIKE ?)`,
    );
    binds.push(like, like, like, like);
  }
  if (query.brandId !== undefined) {
    if (!isUlid(query.brandId)) throw new DomainError('VALIDATION_ERROR', 'Invalid brandId', 400);
    where.push('p.brand_id = ?');
    binds.push(query.brandId);
  }
  if (query.categoryId !== undefined) {
    if (!isUlid(query.categoryId)) throw new DomainError('VALIDATION_ERROR', 'Invalid categoryId', 400);
    where.push('p.category_id = ?');
    binds.push(query.categoryId);
  }
  if (query.status !== undefined) {
    if (query.status !== 'ACTIVE' && query.status !== 'INACTIVE') {
      throw new DomainError('VALIDATION_ERROR', 'status must be ACTIVE or INACTIVE', 400);
    }
    where.push('p.status = ?');
    binds.push(query.status);
  }

  const dir = query.direction === 'DESC' ? 'DESC' : 'ASC';
  const sortMap = new Map<string, string>([
    ['name', `p.name COLLATE NOCASE ${dir}, p.id ${dir}`],
    ['barcode', `COALESCE(p.barcode, '') COLLATE NOCASE ${dir}, p.id ${dir}`],
    ['categoryName', `COALESCE(c.name, '') COLLATE NOCASE ${dir}, p.id ${dir}`],
    ['unitName', `COALESCE(u.name, '') COLLATE NOCASE ${dir}, p.id ${dir}`],
    ['sellingPrice', `p.unit_price_minor ${dir}, p.id ${dir}`],
    ['purchasePrice', `p.purchase_price_minor ${dir}, p.id ${dir}`],
    ['minStockQty', `p.min_stock_milli ${dir}, p.id ${dir}`],
    ['status', `p.status ${dir}, p.id ${dir}`],
  ]);
  if (query.sort !== undefined && !sortMap.has(query.sort)) {
    throw new DomainError('VALIDATION_ERROR', `Unsupported sort: ${String(query.sort)}`, 400);
  }
  const orderBy = query.sort ? sortMap.get(query.sort)! : `p.id ${dir}`;

  const allRows = ctx.sql
    .exec<RawProductRow>(
      `${PRODUCT_SELECT_SQL} WHERE ${where.join(' AND ')} ORDER BY ${orderBy}`,
      ...binds,
    )
    .toArray();

  let startIndex = 0;
  if (query.cursor !== undefined) {
    if (!isUlid(query.cursor)) throw new DomainError('VALIDATION_ERROR', 'Invalid cursor ULID', 400);
    const idx = allRows.findIndex((r) => r.id === query.cursor);
    startIndex = idx >= 0 ? idx + 1 : allRows.length;
  }

  const slice = allRows.slice(startIndex, startIndex + limit + 1);
  const hasMore = slice.length > limit;
  const pageRows = hasMore ? slice.slice(0, limit) : slice;
  const nextCursor = hasMore && pageRows.length > 0 ? pageRows[pageRows.length - 1].id : null;

  const fallback = getFallbackUnit(ctx.sql);
  const todayDate = todayInTimezone(ctx.getTimezone());
  const lotMap = canViewCost ? computeOwnedStockValuesByProduct(ctx.sql) : null;
  const data = pageRows.map((r) =>
    mapProductRow(r, canViewCost, todayDate, fallback.id, fallback.name, lotMap?.get(r.id)),
  );

  const summaryRow = ctx.sql
    .exec<{ total: number; active: number; inactive: number; without_barcode: number }>(
      `SELECT
         COUNT(*) AS total,
         COALESCE(SUM(CASE WHEN status = 'ACTIVE' THEN 1 ELSE 0 END), 0) AS active,
         COALESCE(SUM(CASE WHEN status = 'INACTIVE' THEN 1 ELSE 0 END), 0) AS inactive,
         COALESCE(SUM(CASE WHEN barcode IS NULL OR TRIM(barcode) = '' THEN 1 ELSE 0 END), 0) AS without_barcode
       FROM products
       WHERE deleted_at IS NULL`,
    )
    .one();

  return {
    data,
    page: { nextCursor, hasMore },
    summary: {
      total: summaryRow.total,
      active: summaryRow.active,
      inactive: summaryRow.inactive,
      withoutBarcode: summaryRow.without_barcode,
    },
  };
}

function stripCostFromProduct(dto: ServerProductDto, canViewCost: boolean): ServerProductDto {
  if (canViewCost) return dto;
  const copy = { ...dto };
  delete copy.purchasePriceMinor;
  delete copy.stockValueMinor;
  return copy;
}

function stripRichCost(dto: RichProductDto, canViewCost: boolean): RichProductDto {
  if (canViewCost) return dto;
  const base = stripCostFromProduct(dto, false);
  return {
    ...base,
    nameBn: dto.nameBn,
    productType: dto.productType,
    unitProfiles: dto.unitProfiles.map((up) => {
      const copy = { ...up };
      delete copy.purchasePriceMinor;
      return copy;
    }),
  };
}

function stripImportCost(receipt: ImportBatchReceipt, canViewCost: boolean): ImportBatchReceipt {
  if (canViewCost) return receipt;
  const copy = { ...receipt };
  delete copy.openingStockValueMinor;
  return copy;
}

export async function createSimpleProductTx(
  ctx: ProductStoreContext,
  actorId: string,
  canViewCost: boolean,
  operationId: string | null,
  rawBody: Record<string, unknown>,
): Promise<ServerProductDto> {
  if (operationId !== null && !isUlid(operationId)) {
    throw new DomainError('INVALID_OPERATION_ID', 'Idempotency-Key must be a valid ULID', 400);
  }
  const input = validateSimpleProductInput(rawBody);
  const requestHash = operationId
    ? await sha256Hex(JSON.stringify({ kind: 'product.create', input }))
    : null;
  const nowIso = new Date().toISOString();

  return ctx.transactionSync(() => {
    if (operationId && requestHash) {
      const existing = ctx.sql
        .exec<{ request_hash: string; response_json: string }>(
          'SELECT request_hash, response_json FROM idempotency_keys WHERE operation_id = ?',
          operationId,
        )
        .toArray();
      if (existing.length > 0) {
        if (existing[0].request_hash !== requestHash) {
          throw new DomainError(
            'IDEMPOTENCY_KEY_REUSED',
            'Idempotency key was already used with a different product payload',
            409,
          );
        }
        const stored = JSON.parse(existing[0].response_json) as ServerProductDto;
        return stripCostFromProduct(stored, canViewCost);
      }
    }

    assertSelectableUnit(ctx.sql, input.baseUnitId, 'baseUnitId');
    if (input.conversionUnitId) assertSelectableUnit(ctx.sql, input.conversionUnitId, 'conversionUnitId');
    assertSelectableBrand(ctx.sql, input.brandId);
    assertSelectableCategory(ctx.sql, input.categoryId);
    assertUniqueSkuAndBarcode(ctx.sql, input.sku, input.barcode);

    const productId = generateUlid();
    const unitCostSubminor = input.purchasePriceMinor * 100;

    ctx.sql.exec(
      `INSERT INTO products (
         id, sku, name, name_bn, stock_qty_milli, unit_cost_subminor, unit_price_minor,
         purchase_price_minor, brand_id, category_id, base_unit_id, barcode, description,
         product_type, status, min_stock_milli, default_discount_type, default_discount_value,
         offer_enabled, offer_price_minor, offer_start_date, offer_end_date,
         tracks_expiry, tracks_serial, conversion_unit_id, conversion_factor_milli,
         usual_supplier_id, min_order_milli, warranty_months, supplier_warranty_months,
         version, created_at, updated_at
       ) VALUES (?, ?, ?, NULL, 0, ?, ?, ?, ?, ?, ?, ?, ?, 'STANDARD', 'ACTIVE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      productId,
      input.sku,
      input.name,
      unitCostSubminor,
      input.sellingPriceMinor,
      input.purchasePriceMinor,
      input.brandId,
      input.categoryId,
      input.baseUnitId,
      input.barcode,
      input.description,
      input.minStockQty,
      input.defaultDiscountType,
      input.defaultDiscountValue,
      input.offerEnabled ? 1 : 0,
      input.offerPriceMinor,
      input.offerStartDate,
      input.offerEndDate,
      input.tracksExpiry ? 1 : 0,
      input.tracksSerial ? 1 : 0,
      input.conversionUnitId,
      input.conversionFactorQty,
      input.usualSupplierId,
      input.minOrderQty,
      input.warrantyMonths,
      input.supplierWarrantyMonths,
      nowIso,
      nowIso,
    );

    const profiles: ProductUnitProfileInput[] = [
      {
        unitId: input.baseUnitId,
        level: 0,
        conversionToBaseMilli: 1_000,
        sellingPriceMinor: input.sellingPriceMinor,
        purchasePriceMinor: input.purchasePriceMinor,
        barcode: input.barcode,
        isDefaultSale: true,
        isDefaultPurchase: true,
      },
    ];
    if (input.conversionUnitId && input.conversionFactorQty) {
      profiles.push({
        unitId: input.conversionUnitId,
        level: 1,
        conversionToBaseMilli: input.conversionFactorQty,
        sellingPriceMinor: roundHalfUpDiv(
          BigInt(input.sellingPriceMinor) * BigInt(input.conversionFactorQty),
          1_000n,
        ),
        purchasePriceMinor: roundHalfUpDiv(
          BigInt(input.purchasePriceMinor) * BigInt(input.conversionFactorQty),
          1_000n,
        ),
        barcode: null,
        isDefaultSale: false,
        isDefaultPurchase: false,
      });
    }
    writeUnitProfilesSql(ctx.sql, productId, profiles, nowIso);

    ctx.writeAudit('product.created', productId, actorId, { name: input.name, sku: input.sku }, nowIso);

    const fullDto = getProductById(ctx, productId, true);
    if (operationId && requestHash) {
      ctx.sql.exec(
        `INSERT INTO idempotency_keys (operation_id, request_hash, status_code, response_json, created_at)
         VALUES (?, ?, 201, ?, ?)`,
        operationId,
        requestHash,
        JSON.stringify(fullDto),
        nowIso,
      );
    }
    return stripCostFromProduct(fullDto, canViewCost);
  });
}

export function updateSimpleProductTx(
  ctx: ProductStoreContext,
  actorId: string,
  canViewCost: boolean,
  productId: string,
  rawBody: Record<string, unknown>,
): ServerProductDto {
  if (!isUlid(productId)) {
    throw new DomainError('VALIDATION_ERROR', 'Product ID must be a valid ULID', 400);
  }
  if (!Object.prototype.hasOwnProperty.call(rawBody, 'version')) {
    throw new DomainError('VALIDATION_ERROR', 'version is required for product update', 400, { field: 'version' });
  }
  const expectedVersion = assertPositiveVersion(rawBody.version, 'version');
  const { version: _ignored, ...rest } = rawBody;
  const input = validateSimpleProductInput(rest);
  const nowIso = new Date().toISOString();

  return ctx.transactionSync(() => {
    const existingRows = ctx.sql
      .exec<{
        id: string;
        version: number;
        base_unit_id: string | null;
        conversion_unit_id: string | null;
        brand_id: string | null;
        category_id: string | null;
        purchase_price_minor: number;
        tracks_serial: number;
        stock_qty_milli: number;
      }>(
        `SELECT id, version, base_unit_id, conversion_unit_id, brand_id, category_id, purchase_price_minor, tracks_serial, stock_qty_milli
         FROM products WHERE id = ? AND deleted_at IS NULL`,
        productId,
      )
      .toArray();
    if (existingRows.length === 0) {
      throw new DomainError('NOT_FOUND', 'Product not found', 404);
    }
    const existing = existingRows[0];
    if (existing.version !== expectedVersion) {
      throw new DomainError('VERSION_CONFLICT', 'Product was modified concurrently; reload before saving', 409);
    }
    if (!canViewCost && input.purchasePriceMinor !== existing.purchase_price_minor) {
      throw new DomainError('FORBIDDEN', 'Missing permission inventory.cost.view to modify purchase cost', 403);
    }
    const nextTracksSerial = input.tracksSerial ? 1 : 0;
    if (nextTracksSerial !== existing.tracks_serial) {
      const unitCount = ctx.sql
        .exec<{ c: number }>(
          "SELECT COUNT(*) AS c FROM inventory_units WHERE product_id = ? AND status != 'VOID'",
          productId,
        )
        .one().c;
      if (existing.stock_qty_milli !== 0 || unitCount > 0) {
        throw new DomainError(
          'SERIAL_TRACKING_LOCKED',
          'Cannot change serial tracking while product has non-zero stock or recorded serial units',
          409,
          { field: 'tracksSerial' },
        );
      }
    }

    // Allow keeping an already-archived master when unchanged; reject newly selecting archived/inactive masters
    const allowedArchivedUnits = new Set<string>();
    if (existing.base_unit_id) allowedArchivedUnits.add(existing.base_unit_id);
    if (existing.conversion_unit_id) allowedArchivedUnits.add(existing.conversion_unit_id);

    assertSelectableUnit(ctx.sql, input.baseUnitId, 'baseUnitId', allowedArchivedUnits);
    if (input.conversionUnitId) {
      assertSelectableUnit(ctx.sql, input.conversionUnitId, 'conversionUnitId', allowedArchivedUnits);
    }
    assertSelectableBrand(ctx.sql, input.brandId, existing.brand_id);
    assertSelectableCategory(ctx.sql, input.categoryId, existing.category_id);
    assertUniqueSkuAndBarcode(ctx.sql, input.sku, input.barcode, productId, true);

    // Check if changing baseUnitId collides with an existing non-base unit profile on this product
    const currentProfiles = ctx.sql
      .exec<{ id: string; unit_id: string; level: number }>(
        'SELECT id, unit_id, level FROM product_unit_profiles WHERE product_id = ? ORDER BY level ASC',
        productId,
      )
      .toArray();
    const baseProfRow =
      currentProfiles.find((p) => p.level === 0) ??
      currentProfiles.find((p) => p.unit_id === existing.base_unit_id);
    const conflictingUnitProfile = currentProfiles.find(
      (p) => p.id !== baseProfRow?.id && p.unit_id === input.baseUnitId,
    );
    if (conflictingUnitProfile && currentProfiles.length > 2) {
      throw new DomainError(
        'CONFLICT',
        'Target baseUnitId is already assigned to another unit profile; update via unit-profiles',
        409,
        { field: 'baseUnitId' },
      );
    }

    ctx.sql.exec(
      `UPDATE products SET
         sku = ?, name = ?, unit_cost_subminor = ?, unit_price_minor = ?, purchase_price_minor = ?,
         brand_id = ?, category_id = ?, base_unit_id = ?, barcode = ?, description = ?,
         min_stock_milli = ?, default_discount_type = ?, default_discount_value = ?,
         offer_enabled = ?, offer_price_minor = ?, offer_start_date = ?, offer_end_date = ?,
         tracks_expiry = ?, tracks_serial = ?, conversion_unit_id = ?, conversion_factor_milli = ?,
         usual_supplier_id = ?, min_order_milli = ?, warranty_months = ?, supplier_warranty_months = ?,
         version = version + 1, updated_at = ?
       WHERE id = ?`,
      input.sku,
      input.name,
      input.purchasePriceMinor * 100,
      input.sellingPriceMinor,
      input.purchasePriceMinor,
      input.brandId,
      input.categoryId,
      input.baseUnitId,
      input.barcode,
      input.description,
      input.minStockQty,
      input.defaultDiscountType,
      input.defaultDiscountValue,
      input.offerEnabled ? 1 : 0,
      input.offerPriceMinor,
      input.offerStartDate,
      input.offerEndDate,
      input.tracksExpiry ? 1 : 0,
      input.tracksSerial ? 1 : 0,
      input.conversionUnitId,
      input.conversionFactorQty,
      input.usualSupplierId,
      input.minOrderQty,
      input.warrantyMonths,
      input.supplierWarrantyMonths,
      nowIso,
      productId,
    );

    // Keep unit profiles cleanly synchronized without throwing UNIQUE constraint errors
    if (currentProfiles.length <= 2) {
      const nextProfiles: ProductUnitProfileInput[] = [
        {
          unitId: input.baseUnitId,
          level: 0,
          conversionToBaseMilli: 1_000,
          sellingPriceMinor: input.sellingPriceMinor,
          purchasePriceMinor: input.purchasePriceMinor,
          barcode: input.barcode,
          isDefaultSale: true,
          isDefaultPurchase: true,
        },
      ];
      if (input.conversionUnitId && input.conversionFactorQty) {
        nextProfiles.push({
          unitId: input.conversionUnitId,
          level: 1,
          conversionToBaseMilli: input.conversionFactorQty,
          sellingPriceMinor: roundHalfUpDiv(
            BigInt(input.sellingPriceMinor) * BigInt(input.conversionFactorQty),
            1_000n,
          ),
          purchasePriceMinor: roundHalfUpDiv(
            BigInt(input.purchasePriceMinor) * BigInt(input.conversionFactorQty),
            1_000n,
          ),
          barcode: null,
          isDefaultSale: false,
          isDefaultPurchase: false,
        });
      }
      writeUnitProfilesSql(ctx.sql, productId, nextProfiles, nowIso, allowedArchivedUnits);
    } else if (baseProfRow) {
      ctx.sql.exec(
        `UPDATE product_unit_profiles
         SET unit_id = ?, selling_price_minor = ?, purchase_price_minor = ?, barcode = ?, updated_at = ?
         WHERE id = ?`,
        input.baseUnitId,
        input.sellingPriceMinor,
        input.purchasePriceMinor,
        input.barcode,
        nowIso,
        baseProfRow.id,
      );
    }

    ctx.writeAudit('product.updated', productId, actorId, { name: input.name, version: expectedVersion + 1 }, nowIso);
    return getProductById(ctx, productId, canViewCost);
  });
}

export function setProductStatusTx(
  ctx: ProductStoreContext,
  actorId: string,
  canViewCost: boolean,
  productId: string,
  body: Record<string, unknown>,
): ServerProductDto {
  if (!isUlid(productId)) {
    throw new DomainError('VALIDATION_ERROR', 'Product ID must be a valid ULID', 400);
  }
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== 'status') {
    throw new DomainError('VALIDATION_ERROR', 'Status command must contain only the status field', 400);
  }
  const statusRaw = body.status;
  if (statusRaw !== 'ACTIVE' && statusRaw !== 'INACTIVE') {
    throw new DomainError('VALIDATION_ERROR', 'status must be ACTIVE or INACTIVE', 400, { field: 'status' });
  }
  const nowIso = new Date().toISOString();

  return ctx.transactionSync(() => {
    const existing = ctx.sql
      .exec<{ id: string }>('SELECT id FROM products WHERE id = ? AND deleted_at IS NULL', productId)
      .toArray();
    if (existing.length === 0) {
      throw new DomainError('NOT_FOUND', 'Product not found', 404);
    }
    ctx.sql.exec(
      'UPDATE products SET status = ?, version = version + 1, updated_at = ? WHERE id = ?',
      statusRaw,
      nowIso,
      productId,
    );
    ctx.writeAudit('product.status_changed', productId, actorId, { status: statusRaw }, nowIso);
    return getProductById(ctx, productId, canViewCost);
  });
}

function computeEan13(base12: string): string {
  let sum = 0;
  for (let i = 0; i < 12; i += 1) {
    const digit = Number(base12[i]);
    sum += i % 2 === 0 ? digit : digit * 3;
  }
  const check = (10 - (sum % 10)) % 10;
  return `${base12}${check}`;
}

export function generateProductBarcodeTx(
  ctx: ProductStoreContext,
  actorId: string,
  productId: string,
): { barcode: string } {
  if (!isUlid(productId)) {
    throw new DomainError('VALIDATION_ERROR', 'Product ID must be a valid ULID', 400);
  }
  const nowIso = new Date().toISOString();

  return ctx.transactionSync(() => {
    const existing = ctx.sql
      .exec<{ id: string; barcode: string | null }>(
        'SELECT id, barcode FROM products WHERE id = ? AND deleted_at IS NULL',
        productId,
      )
      .toArray();
    if (existing.length === 0) {
      throw new DomainError('NOT_FOUND', 'Product not found', 404);
    }
    if (existing[0].barcode && existing[0].barcode.trim().length > 0) {
      return { barcode: existing[0].barcode };
    }

    const seqRow = ctx.sql
      .exec<{ value: string }>("SELECT value FROM tenant_meta WHERE key = 'barcode_seq'")
      .toArray();
    let seq = seqRow.length > 0 ? Number(seqRow[0].value) : 100000;
    if (!Number.isSafeInteger(seq) || seq < 100000) seq = 100000;

    let candidate = '';
    let found = false;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      seq += 1;
      const base12 = `200${String(seq).padStart(9, '0').slice(-9)}`;
      candidate = computeEan13(base12);
      const dupProd = ctx.sql
        .exec<{ id: string }>(
          'SELECT id FROM products WHERE deleted_at IS NULL AND LOWER(barcode) = LOWER(?)',
          candidate,
        )
        .toArray();
      const dupProf = ctx.sql
        .exec<{ id: string }>(
          'SELECT id FROM product_unit_profiles WHERE LOWER(barcode) = LOWER(?)',
          candidate,
        )
        .toArray();
      if (dupProd.length === 0 && dupProf.length === 0) {
        found = true;
        break;
      }
    }
    if (!found) {
      throw new DomainError('CONFLICT', 'Unable to allocate a unique barcode; please assign manually', 409);
    }

    ctx.sql.exec(
      `INSERT INTO tenant_meta (key, value) VALUES ('barcode_seq', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      String(seq),
    );
    ctx.sql.exec(
      'UPDATE products SET barcode = ?, version = version + 1, updated_at = ? WHERE id = ?',
      candidate,
      nowIso,
      productId,
    );
    ctx.sql.exec(
      `UPDATE product_unit_profiles SET barcode = ?, updated_at = ?
       WHERE product_id = ? AND level = 0 AND barcode IS NULL`,
      candidate,
      nowIso,
      productId,
    );
    ctx.writeAudit('product.barcode_generated', productId, actorId, { barcode: candidate }, nowIso);
    return { barcode: candidate };
  });
}

export function getProductImageMetaTx(
  ctx: ProductStoreContext,
  productId: string,
): { r2Key: string; mime: string; size: number } | null {
  if (!isUlid(productId)) {
    throw new DomainError('VALIDATION_ERROR', 'Product ID must be a valid ULID', 400);
  }
  const rows = ctx.sql
    .exec<{ image_r2_key: string | null; image_mime: string | null; image_size: number | null }>(
      'SELECT image_r2_key, image_mime, image_size FROM products WHERE id = ? AND deleted_at IS NULL',
      productId,
    )
    .toArray();
  if (rows.length === 0) {
    throw new DomainError('NOT_FOUND', 'Product not found', 404);
  }
  if (!rows[0].image_r2_key || !rows[0].image_mime) return null;
  return {
    r2Key: rows[0].image_r2_key,
    mime: rows[0].image_mime,
    size: rows[0].image_size ?? 0,
  };
}

export function setProductImageMetaTx(
  ctx: ProductStoreContext,
  actorId: string,
  canViewCost: boolean,
  productId: string,
  meta: { r2Key: string; mime: string; size: number } | null,
): { product: ServerProductDto; previousR2Key: string | null } {
  if (!isUlid(productId)) {
    throw new DomainError('VALIDATION_ERROR', 'Product ID must be a valid ULID', 400);
  }
  const nowIso = new Date().toISOString();

  return ctx.transactionSync(() => {
    const rows = ctx.sql
      .exec<{ image_r2_key: string | null }>(
        'SELECT image_r2_key FROM products WHERE id = ? AND deleted_at IS NULL',
        productId,
      )
      .toArray();
    if (rows.length === 0) {
      throw new DomainError('NOT_FOUND', 'Product not found', 404);
    }
    const previousR2Key = rows[0].image_r2_key;

    ctx.sql.exec(
      `UPDATE products
       SET image_r2_key = ?, image_mime = ?, image_size = ?, version = version + 1, updated_at = ?
       WHERE id = ?`,
      meta?.r2Key ?? null,
      meta?.mime ?? null,
      meta?.size ?? null,
      nowIso,
      productId,
    );
    ctx.writeAudit(
      meta ? 'product.image_uploaded' : 'product.image_removed',
      productId,
      actorId,
      meta ? { mime: meta.mime, size: meta.size } : {},
      nowIso,
    );
    return {
      product: getProductById(ctx, productId, canViewCost),
      previousR2Key,
    };
  });
}

export function replaceProductUnitProfilesTx(
  ctx: ProductStoreContext,
  actorId: string,
  canViewCost: boolean,
  productId: string,
  rawBody: Record<string, unknown>,
): { productId: string; version: number; unitProfiles: ProductUnitProfileDto[] } {
  if (!isUlid(productId)) {
    throw new DomainError('VALIDATION_ERROR', 'Product ID must be a valid ULID', 400);
  }
  const allowedBodyKeys = new Set(['unitProfiles', 'expectedVersion']);
  for (const key of Object.keys(rawBody)) {
    if (!allowedBodyKeys.has(key)) {
      throw new DomainError('VALIDATION_ERROR', `Unsupported field in unit-profiles request: ${key}`, 400, {
        field: key,
      });
    }
  }
  const expectedVersion =
    rawBody.expectedVersion !== undefined ? assertPositiveVersion(rawBody.expectedVersion, 'expectedVersion') : null;
  const nowIso = new Date().toISOString();

  return ctx.transactionSync(() => {
    const rows = ctx.sql
      .exec<{ base_unit_id: string | null; version: number; purchase_price_minor: number }>(
        'SELECT base_unit_id, version, purchase_price_minor FROM products WHERE id = ? AND deleted_at IS NULL',
        productId,
      )
      .toArray();
    if (rows.length === 0) {
      throw new DomainError('NOT_FOUND', 'Product not found', 404);
    }
    if (expectedVersion !== null && rows[0].version !== expectedVersion) {
      throw new DomainError('VERSION_CONFLICT', 'Product was modified concurrently', 409);
    }

    const baseUnitId = rows[0].base_unit_id ?? getFallbackUnit(ctx.sql).id;
    const profiles = validateUnitProfiles(rawBody.unitProfiles, baseUnitId);

    const existingProfiles = ctx.sql
      .exec<{ unit_id: string; purchase_price_minor: number }>(
        'SELECT unit_id, purchase_price_minor FROM product_unit_profiles WHERE product_id = ?',
        productId,
      )
      .toArray();
    const existingCostByUnit = new Map<string, number>(
      existingProfiles.map((r) => [r.unit_id, r.purchase_price_minor]),
    );
    const existingUnitIds = new Set<string>(existingProfiles.map((r) => r.unit_id));
    existingUnitIds.add(baseUnitId);

    const baseProf = profiles.find((p) => p.unitId === baseUnitId);
    if (!canViewCost) {
      if (baseProf && baseProf.purchasePriceMinor !== rows[0].purchase_price_minor) {
        throw new DomainError('FORBIDDEN', 'Missing permission inventory.cost.view to modify purchase cost', 403);
      }
      for (const prof of profiles) {
        const storedCost = existingCostByUnit.get(prof.unitId);
        if (storedCost === undefined) {
          if (prof.purchasePriceMinor !== 0) {
            throw new DomainError(
              'FORBIDDEN',
              'Missing permission inventory.cost.view to set purchase cost on a unit profile',
              403,
            );
          }
        } else if (prof.purchasePriceMinor !== storedCost) {
          throw new DomainError(
            'FORBIDDEN',
            'Missing permission inventory.cost.view to modify unit profile purchase cost',
            403,
          );
        }
      }
    }

    writeUnitProfilesSql(ctx.sql, productId, profiles, nowIso, existingUnitIds);

    const secondProf = profiles.find((p) => p.unitId !== baseUnitId);
    if (baseProf) {
      // Ensure base barcode does not collide with another product before syncing products.barcode
      assertUniqueSkuAndBarcode(ctx.sql, null, baseProf.barcode, productId, true);
      ctx.sql.exec(
        `UPDATE products
         SET unit_price_minor = ?, purchase_price_minor = ?, unit_cost_subminor = ?, barcode = ?,
             conversion_unit_id = ?, conversion_factor_milli = ?, version = version + 1, updated_at = ?
         WHERE id = ?`,
        baseProf.sellingPriceMinor,
        baseProf.purchasePriceMinor,
        baseProf.purchasePriceMinor * 100,
        baseProf.barcode,
        secondProf?.unitId ?? null,
        secondProf?.conversionToBaseMilli ?? null,
        nowIso,
        productId,
      );
    }

    ctx.writeAudit('product.unit_profiles_updated', productId, actorId, { count: profiles.length }, nowIso);
    return {
      productId,
      version: rows[0].version + 1,
      unitProfiles: readUnitProfiles(ctx.sql, productId, canViewCost),
    };
  });
}

export async function createRichProductTx(
  ctx: ProductStoreContext,
  actorId: string,
  canViewCost: boolean,
  operationId: string | null,
  rawBody: Record<string, unknown>,
): Promise<RichProductDto> {
  if (operationId !== null && !isUlid(operationId)) {
    throw new DomainError('INVALID_OPERATION_ID', 'Idempotency-Key must be a valid ULID', 400);
  }
  const input = validateRichProductInput(rawBody);
  const requestHash = operationId
    ? await sha256Hex(JSON.stringify({ kind: 'product.rich.create', input }))
    : null;
  const nowIso = new Date().toISOString();

  return ctx.transactionSync(() => {
    if (operationId && requestHash) {
      const existing = ctx.sql
        .exec<{ request_hash: string; response_json: string }>(
          'SELECT request_hash, response_json FROM idempotency_keys WHERE operation_id = ?',
          operationId,
        )
        .toArray();
      if (existing.length > 0) {
        if (existing[0].request_hash !== requestHash) {
          throw new DomainError(
            'IDEMPOTENCY_KEY_REUSED',
            'Idempotency key was already used with a different rich product payload',
            409,
          );
        }
        const stored = JSON.parse(existing[0].response_json) as RichProductDto;
        return stripRichCost(stored, canViewCost);
      }
    }

    assertSelectableUnit(ctx.sql, input.baseUnitId, 'baseUnitId');
    if (input.conversionUnitId) assertSelectableUnit(ctx.sql, input.conversionUnitId, 'conversionUnitId');
    assertSelectableBrand(ctx.sql, input.brandId);
    assertSelectableCategory(ctx.sql, input.categoryId);
    assertUniqueSkuAndBarcode(ctx.sql, input.sku, input.barcode);

    const productId = generateUlid();
    const secondProf = input.unitProfiles.find((p) => p.unitId !== input.baseUnitId);
    const conversionUnitId = input.conversionUnitId ?? secondProf?.unitId ?? null;
    const conversionFactorQty = input.conversionFactorQty ?? secondProf?.conversionToBaseMilli ?? null;

    ctx.sql.exec(
      `INSERT INTO products (
         id, sku, name, name_bn, stock_qty_milli, unit_cost_subminor, unit_price_minor,
         purchase_price_minor, brand_id, category_id, base_unit_id, barcode, description,
         product_type, status, min_stock_milli, default_discount_type, default_discount_value,
         offer_enabled, offer_price_minor, offer_start_date, offer_end_date,
         tracks_expiry, tracks_serial, conversion_unit_id, conversion_factor_milli,
         usual_supplier_id, min_order_milli, warranty_months, supplier_warranty_months,
         version, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      productId,
      input.sku,
      input.name,
      input.nameBn,
      input.purchasePriceMinor * 100,
      input.sellingPriceMinor,
      input.purchasePriceMinor,
      input.brandId,
      input.categoryId,
      input.baseUnitId,
      input.barcode,
      input.description,
      input.productType,
      input.minStockQty,
      input.defaultDiscountType,
      input.defaultDiscountValue,
      input.offerEnabled ? 1 : 0,
      input.offerPriceMinor,
      input.offerStartDate,
      input.offerEndDate,
      input.tracksExpiry ? 1 : 0,
      input.tracksSerial ? 1 : 0,
      conversionUnitId,
      conversionFactorQty,
      input.usualSupplierId,
      input.minOrderQty,
      input.warrantyMonths,
      input.supplierWarrantyMonths,
      nowIso,
      nowIso,
    );

    writeUnitProfilesSql(ctx.sql, productId, input.unitProfiles, nowIso);
    ctx.writeAudit(
      'product.rich_created',
      productId,
      actorId,
      { name: input.name, productType: input.productType, unitCount: input.unitProfiles.length },
      nowIso,
    );

    const fullDto = getRichProductById(ctx, productId, true);
    if (operationId && requestHash) {
      ctx.sql.exec(
        `INSERT INTO idempotency_keys (operation_id, request_hash, status_code, response_json, created_at)
         VALUES (?, ?, 201, ?, ?)`,
        operationId,
        requestHash,
        JSON.stringify(fullDto),
        nowIso,
      );
    }
    return stripRichCost(fullDto, canViewCost);
  });
}

export function updateRichProductTx(
  ctx: ProductStoreContext,
  actorId: string,
  canViewCost: boolean,
  productId: string,
  rawBody: Record<string, unknown>,
): RichProductDto {
  if (!isUlid(productId)) {
    throw new DomainError('VALIDATION_ERROR', 'Product ID must be a valid ULID', 400);
  }
  if (!Object.prototype.hasOwnProperty.call(rawBody, 'version')) {
    throw new DomainError('VALIDATION_ERROR', 'version is required for product update', 400, { field: 'version' });
  }
  const expectedVersion = assertPositiveVersion(rawBody.version, 'version');
  const { version: _v, ...rest } = rawBody;

  // Callers with catalog.product.manage but WITHOUT inventory.cost.view cannot read stored purchase costs.
  // Allow them to omit purchasePriceMinor (top-level and/or per unitProfile) to preserve server-side costs
  // cleanly without a 403 or zero-cost oracle, while still denying explicit cost mutations.
  const purchasePriceOmitted = !canViewCost && !Object.prototype.hasOwnProperty.call(rest, 'purchasePriceMinor');
  const omittedUnitCostIds = new Set<string>();
  const normalizedRest: Record<string, unknown> = { ...rest };
  if (purchasePriceOmitted) {
    normalizedRest.purchasePriceMinor = 0;
  }
  if (!canViewCost && Array.isArray(rest.unitProfiles)) {
    normalizedRest.unitProfiles = rest.unitProfiles.map((entry) => {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>;
        if (!Object.prototype.hasOwnProperty.call(rec, 'purchasePriceMinor')) {
          if (typeof rec.unitId === 'string') omittedUnitCostIds.add(rec.unitId);
          return { ...rec, purchasePriceMinor: 0 };
        }
      }
      return entry;
    });
  }

  const input = validateRichProductInput(normalizedRest);
  const nowIso = new Date().toISOString();

  return ctx.transactionSync(() => {
    const existingRows = ctx.sql
      .exec<{
        version: number;
        base_unit_id: string | null;
        conversion_unit_id: string | null;
        brand_id: string | null;
        category_id: string | null;
        purchase_price_minor: number;
        tracks_serial: number;
        stock_qty_milli: number;
      }>(
        `SELECT version, base_unit_id, conversion_unit_id, brand_id, category_id, purchase_price_minor, tracks_serial, stock_qty_milli
         FROM products WHERE id = ? AND deleted_at IS NULL`,
        productId,
      )
      .toArray();
    if (existingRows.length === 0) {
      throw new DomainError('NOT_FOUND', 'Product not found', 404);
    }
    const existing = existingRows[0];
    if (existing.version !== expectedVersion) {
      throw new DomainError('VERSION_CONFLICT', 'Product was modified concurrently; reload before saving', 409);
    }
    const nextTracksSerial = input.tracksSerial ? 1 : 0;
    if (nextTracksSerial !== existing.tracks_serial) {
      const unitCount = ctx.sql
        .exec<{ c: number }>(
          "SELECT COUNT(*) AS c FROM inventory_units WHERE product_id = ? AND status != 'VOID'",
          productId,
        )
        .one().c;
      if (existing.stock_qty_milli !== 0 || unitCount > 0) {
        throw new DomainError(
          'SERIAL_TRACKING_LOCKED',
          'Cannot change serial tracking while product has non-zero stock or recorded serial units',
          409,
          { field: 'tracksSerial' },
        );
      }
    }
    const existingProfileRows = ctx.sql
      .exec<{ unit_id: string; purchase_price_minor: number }>(
        'SELECT unit_id, purchase_price_minor FROM product_unit_profiles WHERE product_id = ?',
        productId,
      )
      .toArray();
    const existingCostByUnit = new Map<string, number>(
      existingProfileRows.map((r) => [r.unit_id, r.purchase_price_minor]),
    );
    const allowedArchivedUnits = new Set<string>(existingProfileRows.map((r) => r.unit_id));
    if (existing.base_unit_id) allowedArchivedUnits.add(existing.base_unit_id);
    if (existing.conversion_unit_id) allowedArchivedUnits.add(existing.conversion_unit_id);

    const effectivePurchasePriceMinor = purchasePriceOmitted ? existing.purchase_price_minor : input.purchasePriceMinor;
    const effectiveUnitProfiles = input.unitProfiles.map((prof) => {
      if (!canViewCost && omittedUnitCostIds.has(prof.unitId)) {
        return { ...prof, purchasePriceMinor: existingCostByUnit.get(prof.unitId) ?? 0 };
      }
      return prof;
    });

    if (!canViewCost) {
      if (!purchasePriceOmitted && effectivePurchasePriceMinor !== existing.purchase_price_minor) {
        throw new DomainError('FORBIDDEN', 'Missing permission inventory.cost.view to modify purchase cost', 403);
      }
      for (const prof of effectiveUnitProfiles) {
        if (omittedUnitCostIds.has(prof.unitId)) continue;
        const storedCost = existingCostByUnit.get(prof.unitId);
        if (storedCost === undefined) {
          if (prof.purchasePriceMinor !== 0) {
            throw new DomainError(
              'FORBIDDEN',
              'Missing permission inventory.cost.view to set purchase cost on a unit profile',
              403,
            );
          }
        } else if (prof.purchasePriceMinor !== storedCost) {
          throw new DomainError(
            'FORBIDDEN',
            'Missing permission inventory.cost.view to modify unit profile purchase cost',
            403,
          );
        }
      }
    }

    assertSelectableUnit(ctx.sql, input.baseUnitId, 'baseUnitId', allowedArchivedUnits);
    if (input.conversionUnitId) {
      assertSelectableUnit(ctx.sql, input.conversionUnitId, 'conversionUnitId', allowedArchivedUnits);
    }
    assertSelectableBrand(ctx.sql, input.brandId, existing.brand_id);
    assertSelectableCategory(ctx.sql, input.categoryId, existing.category_id);
    assertUniqueSkuAndBarcode(ctx.sql, input.sku, input.barcode, productId);

    const secondProf = effectiveUnitProfiles.find((p) => p.unitId !== input.baseUnitId);
    const conversionUnitId = input.conversionUnitId ?? secondProf?.unitId ?? null;
    const conversionFactorQty = input.conversionFactorQty ?? secondProf?.conversionToBaseMilli ?? null;

    ctx.sql.exec(
      `UPDATE products SET
         sku = ?, name = ?, name_bn = ?, unit_cost_subminor = ?, unit_price_minor = ?, purchase_price_minor = ?,
         brand_id = ?, category_id = ?, base_unit_id = ?, barcode = ?, description = ?, product_type = ?,
         min_stock_milli = ?, default_discount_type = ?, default_discount_value = ?,
         offer_enabled = ?, offer_price_minor = ?, offer_start_date = ?, offer_end_date = ?,
         tracks_expiry = ?, tracks_serial = ?, conversion_unit_id = ?, conversion_factor_milli = ?,
         usual_supplier_id = ?, min_order_milli = ?, warranty_months = ?, supplier_warranty_months = ?,
         version = version + 1, updated_at = ?
       WHERE id = ?`,
      input.sku,
      input.name,
      input.nameBn,
      effectivePurchasePriceMinor * 100,
      input.sellingPriceMinor,
      effectivePurchasePriceMinor,
      input.brandId,
      input.categoryId,
      input.baseUnitId,
      input.barcode,
      input.description,
      input.productType,
      input.minStockQty,
      input.defaultDiscountType,
      input.defaultDiscountValue,
      input.offerEnabled ? 1 : 0,
      input.offerPriceMinor,
      input.offerStartDate,
      input.offerEndDate,
      input.tracksExpiry ? 1 : 0,
      input.tracksSerial ? 1 : 0,
      conversionUnitId,
      conversionFactorQty,
      input.usualSupplierId,
      input.minOrderQty,
      input.warrantyMonths,
      input.supplierWarrantyMonths,
      nowIso,
      productId,
    );

    writeUnitProfilesSql(ctx.sql, productId, effectiveUnitProfiles, nowIso, allowedArchivedUnits);
    ctx.writeAudit('product.rich_updated', productId, actorId, { name: input.name, version: expectedVersion + 1 }, nowIso);
    return getRichProductById(ctx, productId, canViewCost);
  });
}

export async function importProductsBatchTx(
  ctx: ProductStoreContext,
  actorId: string,
  perms: ImportBatchPermissions,
  operationId: string,
  rawBody: Record<string, unknown>,
): Promise<ImportBatchReceipt> {
  if (!isUlid(operationId)) {
    throw new DomainError('INVALID_OPERATION_ID', 'Idempotency-Key header (ULID) is required for batch import', 400);
  }
  const batch = validateImportBatch(rawBody);
  const hasOpeningStock = batch.items.some((item) => item.openingStockQty > 0);
  if (hasOpeningStock && !perms.canAdjustStock) {
    throw new DomainError(
      'FORBIDDEN',
      'Missing permission inventory.adjustment.create for importing opening stock',
      403,
    );
  }
  if (!perms.canViewCost) {
    const hasNonZeroCost = batch.items.some(
      (item) => item.purchasePriceMinor > 0 || item.unitProfiles.some((up) => up.purchasePriceMinor > 0),
    );
    if (hasNonZeroCost) {
      throw new DomainError(
        'FORBIDDEN',
        'Missing permission inventory.cost.view to set purchase cost during import',
        403,
      );
    }
  }

  const requestHash = await sha256Hex(JSON.stringify({ kind: 'products.import', batch }));
  const nowIso = new Date().toISOString();
  const businessDate = batch.businessDate ?? todayInTimezone(ctx.getTimezone());

  return ctx.transactionSync(() => {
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
          'Idempotency key was already used with a different import payload',
          409,
        );
      }
      const stored = JSON.parse(existingIdem[0].response_json) as ImportBatchReceipt;
      return stripImportCost(stored, perms.canViewCost);
    }

    const defaultLoc = ensureDefaultLocation(ctx.sql, nowIso);
    seedDefaultUnitsOnce(ctx.sql, nowIso);

    let createdCategories = 0;
    let createdBrands = 0;
    let createdUnits = 0;
    let openingStockValueMinorBig = 0n;
    const productIds: string[] = [];

    function resolveOrCreateUnit(name: string): string {
      const norm = normalizeCatalogNameKey(name);
      const found = ctx.sql
        .exec<{ id: string; state: string }>(
          "SELECT id, state FROM units WHERE name_norm = ? AND state != 'ARCHIVED' LIMIT 1",
          norm,
        )
        .toArray();
      if (found.length > 0) {
        if (found[0].state !== 'ACTIVE') {
          throw new DomainError('CONFLICT', `Unit "${name}" exists but is INACTIVE`, 409);
        }
        return found[0].id;
      }
      if (!perms.canManageUnits) {
        throw new DomainError('FORBIDDEN', `Missing permission catalog.unit.manage to create unit "${name}"`, 403);
      }
      const id = generateUlid();
      ctx.sql.exec(
        `INSERT INTO units (id, name, name_norm, name_bn, symbol, state, archived_at, version, created_at, updated_at)
         VALUES (?, ?, ?, NULL, NULL, 'ACTIVE', NULL, 1, ?, ?)`,
        id,
        name,
        norm,
        nowIso,
        nowIso,
      );
      createdUnits += 1;
      return id;
    }

    function resolveOrCreateBrand(name: string | null): string | null {
      if (!name) return null;
      const norm = normalizeCatalogNameKey(name);
      const found = ctx.sql
        .exec<{ id: string; state: string }>(
          "SELECT id, state FROM brands WHERE name_norm = ? AND state != 'ARCHIVED' LIMIT 1",
          norm,
        )
        .toArray();
      if (found.length > 0) {
        if (found[0].state !== 'ACTIVE') {
          throw new DomainError('CONFLICT', `Brand "${name}" exists but is INACTIVE`, 409);
        }
        return found[0].id;
      }
      if (!perms.canManageBrands) {
        throw new DomainError('FORBIDDEN', `Missing permission catalog.brand.manage to create brand "${name}"`, 403);
      }
      const id = generateUlid();
      ctx.sql.exec(
        `INSERT INTO brands (id, name, name_norm, name_bn, state, archived_at, version, created_at, updated_at)
         VALUES (?, ?, ?, NULL, 'ACTIVE', NULL, 1, ?, ?)`,
        id,
        name,
        norm,
        nowIso,
        nowIso,
      );
      createdBrands += 1;
      return id;
    }

    function resolveOrCreateCategory(name: string | null): string | null {
      if (!name) return null;
      const norm = normalizeCatalogNameKey(name);
      const found = ctx.sql
        .exec<{ id: string; state: string }>(
          "SELECT id, state FROM categories WHERE name_norm = ? AND parent_id IS NULL AND state != 'ARCHIVED' LIMIT 1",
          norm,
        )
        .toArray();
      if (found.length > 0) {
        if (found[0].state !== 'ACTIVE') {
          throw new DomainError('CONFLICT', `Category "${name}" exists but is INACTIVE`, 409);
        }
        return found[0].id;
      }
      if (!perms.canManageCategories) {
        throw new DomainError(
          'FORBIDDEN',
          `Missing permission catalog.category.manage to create category "${name}"`,
          403,
        );
      }
      const id = generateUlid();
      ctx.sql.exec(
        `INSERT INTO categories (id, name, name_norm, name_bn, parent_id, state, archived_at, version, created_at, updated_at)
         VALUES (?, ?, ?, NULL, NULL, 'ACTIVE', NULL, 1, ?, ?)`,
        id,
        name,
        norm,
        nowIso,
        nowIso,
      );
      createdCategories += 1;
      return id;
    }

    const importBatchId = generateUlid();
    const importSourceNumber = `IMP-${importBatchId.slice(-6)}`;

    for (const item of batch.items) {
      assertUniqueSkuAndBarcode(ctx.sql, item.sku, item.barcode);
      const baseUnitId = resolveOrCreateUnit(item.baseUnitName);
      const brandId = resolveOrCreateBrand(item.brandName);
      const categoryId = resolveOrCreateCategory(item.categoryName);

      const profiles: ProductUnitProfileInput[] =
        item.unitProfiles.length > 0
          ? validateUnitProfiles(
              item.unitProfiles.map((up) => ({
                unitId: resolveOrCreateUnit(up.unitName),
                level: up.level,
                conversionToBaseMilli: up.conversionToBaseMilli,
                sellingPriceMinor: up.sellingPriceMinor,
                purchasePriceMinor: up.purchasePriceMinor,
                barcode: up.barcode,
                isDefaultSale: up.isDefaultSale,
                isDefaultPurchase: up.isDefaultPurchase,
              })),
              baseUnitId,
            )
          : [
              {
                unitId: baseUnitId,
                level: 0,
                conversionToBaseMilli: 1_000,
                sellingPriceMinor: item.sellingPriceMinor,
                purchasePriceMinor: item.purchasePriceMinor,
                barcode: item.barcode,
                isDefaultSale: true,
                isDefaultPurchase: true,
              },
            ];

      const secondProf = profiles.find((p) => p.unitId !== baseUnitId);
      const productId = generateUlid();
      const unitCostSubminor = item.purchasePriceMinor * 100;

      ctx.sql.exec(
        `INSERT INTO products (
           id, sku, name, name_bn, stock_qty_milli, unit_cost_subminor, unit_price_minor,
           purchase_price_minor, brand_id, category_id, base_unit_id, barcode, description,
           product_type, status, min_stock_milli, offer_enabled, tracks_expiry, tracks_serial,
           conversion_unit_id, conversion_factor_milli, warranty_months, version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, 0, ?, ?, ?, ?, ?, 1, ?, ?)`,
        productId,
        item.sku,
        item.name,
        item.nameBn,
        item.openingStockQty,
        unitCostSubminor,
        item.sellingPriceMinor,
        item.purchasePriceMinor,
        brandId,
        categoryId,
        baseUnitId,
        item.barcode,
        item.description,
        item.productType,
        item.minStockQty,
        item.tracksExpiry ? 1 : 0,
        item.tracksSerial ? 1 : 0,
        secondProf?.unitId ?? null,
        secondProf?.conversionToBaseMilli ?? null,
        item.warrantyMonths,
        nowIso,
        nowIso,
      );

      writeUnitProfilesSql(ctx.sql, productId, profiles, nowIso);
      productIds.push(productId);

      if (item.openingStockQty > 0) {
        assertPeriodOpenTx(ctx.sql, businessDate, 'import opening stock');
        touchTenantWriteTx(ctx.sql, nowIso);
        const lotId = generateUlid();
        ctx.sql.exec(
          `INSERT INTO stock_lots (
             id, product_id, location_id, owner_type, source_type, source_id, source_number,
             qty_received_milli, qty_remaining_milli, purchase_unit_cost_subminor, actual_unit_cost_subminor,
             landed_cost_total_minor, expiry_date, status, business_date, created_at, updated_at
           ) VALUES (?, ?, ?, 'OWNED', 'OPENING_STOCK', ?, ?, ?, ?, ?, ?, 0, ?, 'OPEN', ?, ?, ?)`,
          lotId,
          productId,
          defaultLoc.id,
          importBatchId,
          importSourceNumber,
          item.openingStockQty,
          item.openingStockQty,
          unitCostSubminor,
          unitCostSubminor,
          item.expiryDate,
          businessDate,
          nowIso,
          nowIso,
        );

        ctx.sql.exec(
          `INSERT INTO stock_movements (
             id, product_id, source_type, source_id, qty_delta_milli, unit_cost_subminor,
             created_at, location_id, lot_id, direction, source_number, business_date
           ) VALUES (?, ?, 'OPENING_STOCK', ?, ?, ?, ?, ?, ?, 'IN', ?, ?)`,
          generateUlid(),
          productId,
          importBatchId,
          item.openingStockQty,
          unitCostSubminor,
          nowIso,
          defaultLoc.id,
          lotId,
          importSourceNumber,
          businessDate,
        );

        const rowVal = computeStockValueMinor(item.openingStockQty, unitCostSubminor);
        openingStockValueMinorBig += BigInt(rowVal);
        if (openingStockValueMinorBig > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new DomainError('VALIDATION_ERROR', 'Batch opening stock value exceeds safe integer range', 400);
        }
      }
    }

    const openingStockValueMinor = Number(openingStockValueMinorBig);
    if (openingStockValueMinor > 0) {
      const entryId = generateUlid();
      ctx.sql.exec(
        `INSERT INTO journal_entries (id, source_type, source_id, business_date, created_at)
         VALUES (?, 'OPENING_STOCK_IMPORT', ?, ?, ?)`,
        entryId,
        importBatchId,
        businessDate,
        nowIso,
      );
      ctx.sql.exec(
        `INSERT INTO journal_lines (id, entry_id, account_code, amount_signed_minor)
         VALUES (?, ?, 'INVENTORY', ?), (?, ?, 'OPENING_EQUITY', ?)`,
        generateUlid(),
        entryId,
        openingStockValueMinor,
        generateUlid(),
        entryId,
        -openingStockValueMinor,
      );
    }

    const fullReceipt: ImportBatchReceipt = {
      importedCount: productIds.length,
      createdCategories,
      createdBrands,
      createdUnits,
      openingStockValueMinor,
      productIds,
    };

    ctx.writeAudit('products.batch_imported', importBatchId, actorId, fullReceipt, nowIso);
    ctx.sql.exec(
      `INSERT INTO outbox_events (id, topic, payload_json, status, created_at)
       VALUES (?, 'products.imported', ?, 'PENDING', ?)`,
      generateUlid(),
      JSON.stringify({ importBatchId, ...fullReceipt }),
      nowIso,
    );
    ctx.sql.exec(
      `INSERT INTO idempotency_keys (operation_id, request_hash, status_code, response_json, created_at)
       VALUES (?, ?, 201, ?, ?)`,
      operationId,
      requestHash,
      JSON.stringify(fullReceipt),
      nowIso,
    );

    return stripImportCost(fullReceipt, perms.canViewCost);
  });
}
