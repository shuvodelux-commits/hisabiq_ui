import { DomainError } from '../http/envelope.ts';
import { isUlid } from './ulid.ts';

export type CatalogKind = 'units' | 'brands' | 'categories';
export type CatalogLifecycleKind = 'unit' | 'brand' | 'category';
export type CatalogLifecycleState = 'ACTIVE' | 'INACTIVE' | 'ARCHIVED';
export type ProductStatus = 'ACTIVE' | 'INACTIVE';
export type StockStatus = 'IN_STOCK' | 'LOW_STOCK' | 'ZERO_STOCK' | 'NEGATIVE_STOCK';
export type ProductDiscountType = 'FIXED_AMOUNT' | 'PERCENTAGE';
export type ProductType = 'STANDARD' | 'SERVICE' | 'BUNDLE' | 'DIGITAL';
export type AdjustmentReason = 'DAMAGE' | 'RECOUNT' | 'THEFT_LOSS' | 'OTHER';
export type ProductImageMime = 'image/png' | 'image/jpeg' | 'image/webp';

/**
 * Safe accounting bounds so price * 100 (subminor) and qty * unit_cost_subminor
 * remain strictly exact without overflowing JS safe integers.
 */
export const MAX_PRICE_MINOR = 90_000_000_000_000; // ৳900 billion in poisha (x100 <= MAX_SAFE_INTEGER)
export const MAX_QTY_MILLI = 90_000_000_000_000;
export const MAX_CATEGORY_DEPTH = 16;

export interface CatalogFeaturesDto {
  productOffers: boolean;
  expiryTracking: boolean;
  serialTracking: boolean;
  warranty: boolean;
  customerGroups: boolean;
  vendors: boolean;
}

export interface SimpleProductInput {
  name: string;
  baseUnitId: string;
  purchasePriceMinor: number;
  sellingPriceMinor: number;
  minStockQty: number;
  brandId: string | null;
  categoryId: string | null;
  sku: string | null;
  barcode: string | null;
  description: string | null;
  defaultDiscountType: ProductDiscountType | null;
  defaultDiscountValue: number | null;
  offerEnabled: boolean;
  offerPriceMinor: number | null;
  offerStartDate: string | null;
  offerEndDate: string | null;
  tracksExpiry: boolean;
  tracksSerial: boolean;
  conversionUnitId: string | null;
  conversionFactorQty: number | null;
  usualSupplierId: string | null;
  minOrderQty: number | null;
  warrantyMonths: number | null;
  supplierWarrantyMonths: number | null;
}

export interface ProductUnitProfileInput {
  unitId: string;
  level: number;
  conversionToBaseMilli: number;
  sellingPriceMinor: number;
  purchasePriceMinor: number;
  barcode: string | null;
  isDefaultSale: boolean;
  isDefaultPurchase: boolean;
}

export interface RichProductInput extends SimpleProductInput {
  nameBn: string | null;
  productType: ProductType;
  unitProfiles: ProductUnitProfileInput[];
}

export interface AdjustmentCommandInput {
  productId: string;
  qtyDelta: number;
  reason: AdjustmentReason;
  note: string | null;
  businessDate?: string;
}

export interface ImportProductRowInput {
  name: string;
  nameBn: string | null;
  sku: string | null;
  barcode: string | null;
  description: string | null;
  categoryName: string | null;
  brandName: string | null;
  baseUnitName: string;
  purchasePriceMinor: number;
  sellingPriceMinor: number;
  minStockQty: number;
  openingStockQty: number;
  productType: ProductType;
  tracksExpiry: boolean;
  tracksSerial: boolean;
  warrantyMonths: number | null;
  expiryDate: string | null;
  unitProfiles: Array<{
    unitName: string;
    level: number;
    conversionToBaseMilli: number;
    sellingPriceMinor: number;
    purchasePriceMinor: number;
    barcode: string | null;
    isDefaultSale: boolean;
    isDefaultPurchase: boolean;
  }>;
}

export const SIMPLE_PRODUCT_REQUIRED_KEYS = [
  'name',
  'baseUnitId',
  'purchasePriceMinor',
  'sellingPriceMinor',
  'minStockQty',
  'brandId',
  'categoryId',
  'sku',
  'barcode',
  'description',
  'defaultDiscountType',
  'defaultDiscountValue',
  'offerEnabled',
  'offerPriceMinor',
  'offerStartDate',
  'offerEndDate',
  'tracksExpiry',
  'tracksSerial',
  'conversionUnitId',
  'conversionFactorQty',
  'usualSupplierId',
  'minOrderQty',
  'warrantyMonths',
  'supplierWarrantyMonths',
] as const;

const SIMPLE_PRODUCT_KEY_SET = new Set<string>(SIMPLE_PRODUCT_REQUIRED_KEYS);
const RICH_PRODUCT_ALLOWED_KEYS = new Set<string>([
  ...SIMPLE_PRODUCT_REQUIRED_KEYS,
  'nameBn',
  'productType',
  'unitProfiles',
]);

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const ALLOWED_PRODUCT_IMAGE_MIMES = new Set<ProductImageMime>(['image/png', 'image/jpeg', 'image/webp']);
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const MAX_PRODUCT_IMAGE_B64 = 192 * 1024;
const MAX_PRODUCT_IMAGE_BYTES = 144 * 1024;
const VALID_REASONS = new Set<AdjustmentReason>(['DAMAGE', 'RECOUNT', 'THEFT_LOSS', 'OTHER']);
const VALID_PRODUCT_TYPES = new Set<ProductType>(['STANDARD', 'SERVICE', 'BUNDLE', 'DIGITAL']);

export function buildDefaultCatalogFeatures(): CatalogFeaturesDto {
  return {
    productOffers: true,
    expiryTracking: true,
    serialTracking: true,
    warranty: true,
    customerGroups: true,
    vendors: true,
  };
}

export function computeStockStatus(qtyMilli: number, minStockMilli: number): StockStatus {
  if (qtyMilli < 0) return 'NEGATIVE_STOCK';
  if (qtyMilli === 0) return 'ZERO_STOCK';
  if (minStockMilli > 0 && qtyMilli <= minStockMilli) return 'LOW_STOCK';
  return 'IN_STOCK';
}

export function isValidCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = DATE_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1970 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

export function todayInTimezone(timezone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // Fallback to UTC date
  }
  return new Date().toISOString().slice(0, 10);
}

export function isOfferLive(
  offerEnabled: boolean,
  offerPriceMinor: number | null,
  offerStartDate: string | null,
  offerEndDate: string | null,
  todayDate: string,
): boolean {
  if (!offerEnabled || offerPriceMinor === null) return false;
  if (offerStartDate !== null && todayDate < offerStartDate) return false;
  if (offerEndDate !== null && todayDate > offerEndDate) return false;
  return true;
}

export function roundHalfUpDiv(numerator: bigint, divisor: bigint): number {
  if (divisor <= 0n) {
    throw new DomainError('VALIDATION_ERROR', 'Divisor must be positive', 400);
  }
  if (numerator < 0n) {
    throw new DomainError('VALIDATION_ERROR', 'Numerator must be non-negative', 400);
  }
  const result = (numerator + divisor / 2n) / divisor;
  if (result > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new DomainError('VALIDATION_ERROR', 'Calculated value exceeds safe integer range', 400);
  }
  return Number(result);
}

/**
 * Computes integer poisha value for a quantity (milli-units x1000) at unit cost (subminor x10000 = 100 per poisha).
 * Formula: qty_milli * unit_cost_subminor / (1000 * 100) = qty_milli * unit_cost_subminor / 100_000.
 */
export function computeStockValueMinor(qtyMilli: number, unitCostSubminor: number): number {
  if (qtyMilli <= 0 || unitCostSubminor <= 0) return 0;
  return roundHalfUpDiv(BigInt(qtyMilli) * BigInt(unitCostSubminor), 100_000n);
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

export function normalizeCatalogName(raw: unknown, field = 'name'): string {
  if (typeof raw !== 'string') {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a string`, 400, { field });
  }
  const normalized = raw.normalize('NFC').trim().replace(/\s+/gu, ' ');
  if (normalized.length < 1 || normalized.length > 120 || hasControlChars(normalized)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be 1..120 printable characters`, 400, { field });
  }
  return normalized;
}

export function normalizeCatalogNameKey(name: string): string {
  return name.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

export function normalizeCatalogNameBn(raw: unknown): string | null {
  if (raw === null) return null;
  if (typeof raw !== 'string') {
    throw new DomainError('VALIDATION_ERROR', 'nameBn must be a string or null', 400, { field: 'nameBn' });
  }
  const normalized = raw.normalize('NFC').trim().replace(/\s+/gu, ' ');
  const count = Array.from(normalized).length;
  if (count < 1 || count > 120 || hasControlChars(normalized)) {
    throw new DomainError('VALIDATION_ERROR', 'nameBn must be 1..120 printable characters', 400, {
      field: 'nameBn',
    });
  }
  return normalized;
}

export function normalizeUnitSymbol(raw: unknown): string | null {
  if (raw === null) return null;
  if (typeof raw !== 'string') {
    throw new DomainError('VALIDATION_ERROR', 'symbol must be a string or null', 400, { field: 'symbol' });
  }
  const normalized = raw.normalize('NFC').trim();
  const count = Array.from(normalized).length;
  if (count < 1 || count > 4 || /\s/u.test(normalized) || hasControlChars(normalized)) {
    throw new DomainError('VALIDATION_ERROR', 'symbol must be 1..4 non-whitespace characters', 400, {
      field: 'symbol',
    });
  }
  return normalized;
}

export function assertCatalogKind(raw: string): CatalogKind {
  if (raw === 'units' || raw === 'brands' || raw === 'categories') return raw;
  throw new DomainError('NOT_FOUND', `Unsupported catalog kind: ${raw}`, 404);
}

export function assertPositiveVersion(raw: unknown, field = 'expectedVersion'): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a positive safe integer`, 400, { field });
  }
  return raw;
}

function assertNonNegInt(raw: unknown, field: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0 || raw > max) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a non-negative integer <= ${max}`, 400, { field });
  }
  return raw;
}

function assertOptPosInt(raw: unknown, field: string, max = Number.MAX_SAFE_INTEGER): number | null {
  if (raw === null) return null;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0 || raw > max) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be null or a positive integer <= ${max}`, 400, {
      field,
    });
  }
  return raw;
}

function assertOptNonNegInt(raw: unknown, field: string, max = Number.MAX_SAFE_INTEGER): number | null {
  if (raw === null) return null;
  return assertNonNegInt(raw, field, max);
}

function assertOptUlid(raw: unknown, field: string): string | null {
  if (raw === null) return null;
  if (typeof raw !== 'string' || !isUlid(raw)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a valid ULID or null`, 400, { field });
  }
  return raw;
}

function assertOptText(raw: unknown, field: string, maxLen: number): string | null {
  if (raw === null) return null;
  if (typeof raw !== 'string') {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a string or null`, 400, { field });
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > maxLen || hasControlChars(trimmed)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be <= ${maxLen} printable characters`, 400, {
      field,
    });
  }
  return trimmed;
}

function assertOptDate(raw: unknown, field: string): string | null {
  if (raw === null) return null;
  if (!isValidCalendarDate(raw)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a valid YYYY-MM-DD calendar date`, 400, {
      field,
    });
  }
  return raw;
}

function assertBool(raw: unknown, field: string): boolean {
  if (typeof raw !== 'boolean') {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a boolean`, 400, { field });
  }
  return raw;
}

function validateBaseProductFields(raw: Record<string, unknown>, allowedKeys: ReadonlySet<string>): SimpleProductInput {
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      throw new DomainError('VALIDATION_ERROR', `Unsupported product field: ${key}`, 400, { field: key });
    }
  }
  for (const key of SIMPLE_PRODUCT_REQUIRED_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) {
      throw new DomainError('VALIDATION_ERROR', `Missing required product field: ${key}`, 400, { field: key });
    }
  }

  if (typeof raw.name !== 'string') {
    throw new DomainError('VALIDATION_ERROR', 'name is required', 400, { field: 'name' });
  }
  const name = raw.name.normalize('NFC').trim();
  if (name.length < 1 || name.length > 200 || hasControlChars(name)) {
    throw new DomainError('VALIDATION_ERROR', 'name must be 1..200 printable characters', 400, {
      field: 'name',
    });
  }
  if (typeof raw.baseUnitId !== 'string' || !isUlid(raw.baseUnitId)) {
    throw new DomainError('VALIDATION_ERROR', 'baseUnitId must be a valid ULID', 400, { field: 'baseUnitId' });
  }

  const purchasePriceMinor = assertNonNegInt(raw.purchasePriceMinor, 'purchasePriceMinor', MAX_PRICE_MINOR);
  const sellingPriceMinor = assertNonNegInt(raw.sellingPriceMinor, 'sellingPriceMinor', MAX_PRICE_MINOR);
  const minStockQty = assertNonNegInt(raw.minStockQty, 'minStockQty', MAX_QTY_MILLI);
  const brandId = assertOptUlid(raw.brandId, 'brandId');
  const categoryId = assertOptUlid(raw.categoryId, 'categoryId');
  const sku = assertOptText(raw.sku, 'sku', 60);
  const barcode = assertOptText(raw.barcode, 'barcode', 60);
  const description = assertOptText(raw.description, 'description', 2000);

  let defaultDiscountType: ProductDiscountType | null = null;
  if (raw.defaultDiscountType !== null) {
    if (raw.defaultDiscountType !== 'FIXED_AMOUNT' && raw.defaultDiscountType !== 'PERCENTAGE') {
      throw new DomainError('VALIDATION_ERROR', 'defaultDiscountType must be FIXED_AMOUNT, PERCENTAGE, or null', 400, {
        field: 'defaultDiscountType',
      });
    }
    defaultDiscountType = raw.defaultDiscountType;
  }
  const defaultDiscountValue = assertOptNonNegInt(raw.defaultDiscountValue, 'defaultDiscountValue', MAX_PRICE_MINOR);
  if ((defaultDiscountType === null) !== (defaultDiscountValue === null)) {
    throw new DomainError('VALIDATION_ERROR', 'defaultDiscountType and defaultDiscountValue must both be set or null', 400);
  }
  if (defaultDiscountType === 'PERCENTAGE' && defaultDiscountValue !== null && defaultDiscountValue > 10_000) {
    throw new DomainError('VALIDATION_ERROR', 'Percentage discount value exceeds 100%', 400, {
      field: 'defaultDiscountValue',
    });
  }

  const offerEnabled = assertBool(raw.offerEnabled, 'offerEnabled');
  const offerPriceMinor = assertOptNonNegInt(raw.offerPriceMinor, 'offerPriceMinor', MAX_PRICE_MINOR);
  const offerStartDate = assertOptDate(raw.offerStartDate, 'offerStartDate');
  const offerEndDate = assertOptDate(raw.offerEndDate, 'offerEndDate');
  if (offerStartDate && offerEndDate && offerStartDate > offerEndDate) {
    throw new DomainError('VALIDATION_ERROR', 'offerStartDate cannot be after offerEndDate', 400, {
      field: 'offerEndDate',
    });
  }

  const tracksExpiry = assertBool(raw.tracksExpiry, 'tracksExpiry');
  const tracksSerial = assertBool(raw.tracksSerial, 'tracksSerial');
  const conversionUnitId = assertOptUlid(raw.conversionUnitId, 'conversionUnitId');
  const conversionFactorQty = assertOptPosInt(raw.conversionFactorQty, 'conversionFactorQty', MAX_QTY_MILLI);
  if ((conversionUnitId === null) !== (conversionFactorQty === null)) {
    throw new DomainError('VALIDATION_ERROR', 'conversionUnitId and conversionFactorQty must both be set or null', 400);
  }
  if (conversionUnitId !== null && conversionUnitId === raw.baseUnitId) {
    throw new DomainError('VALIDATION_ERROR', 'conversionUnitId must differ from baseUnitId', 400, {
      field: 'conversionUnitId',
    });
  }

  const usualSupplierId = assertOptUlid(raw.usualSupplierId, 'usualSupplierId');
  const minOrderQty = assertOptPosInt(raw.minOrderQty, 'minOrderQty', MAX_QTY_MILLI);
  const warrantyMonths = assertOptPosInt(raw.warrantyMonths, 'warrantyMonths', 600);
  const supplierWarrantyMonths = assertOptPosInt(raw.supplierWarrantyMonths, 'supplierWarrantyMonths', 600);

  return {
    name,
    baseUnitId: raw.baseUnitId,
    purchasePriceMinor,
    sellingPriceMinor,
    minStockQty,
    brandId,
    categoryId,
    sku,
    barcode,
    description,
    defaultDiscountType,
    defaultDiscountValue,
    offerEnabled,
    offerPriceMinor,
    offerStartDate,
    offerEndDate,
    tracksExpiry,
    tracksSerial,
    conversionUnitId,
    conversionFactorQty,
    usualSupplierId,
    minOrderQty,
    warrantyMonths,
    supplierWarrantyMonths,
  };
}

/** Strict 24-key fail-closed validator matching src/integration/product-create.ts verbatim. */
export function validateSimpleProductInput(raw: Record<string, unknown>): SimpleProductInput {
  return validateBaseProductFields(raw, SIMPLE_PRODUCT_KEY_SET);
}

export function validateUnitProfiles(
  rawList: unknown,
  baseUnitId: string,
): ProductUnitProfileInput[] {
  if (!Array.isArray(rawList) || rawList.length === 0 || rawList.length > 8) {
    throw new DomainError('VALIDATION_ERROR', 'unitProfiles must contain 1..8 unit entries', 400, {
      field: 'unitProfiles',
    });
  }
  const seenUnits = new Set<string>();
  const seenLevels = new Set<number>();
  const seenBarcodes = new Set<string>();
  let defaultSaleCount = 0;
  let defaultPurchaseCount = 0;
  const result: ProductUnitProfileInput[] = [];

  const allowedProfileKeys = new Set([
    'unitId',
    'level',
    'conversionToBaseMilli',
    'sellingPriceMinor',
    'purchasePriceMinor',
    'barcode',
    'isDefaultSale',
    'isDefaultPurchase',
  ]);

  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new DomainError('VALIDATION_ERROR', `unitProfiles[${i}] must be an object`, 400);
    }
    const rec = item as Record<string, unknown>;
    for (const key of Object.keys(rec)) {
      if (!allowedProfileKeys.has(key)) {
        throw new DomainError('VALIDATION_ERROR', `Unsupported field in unitProfiles[${i}]: ${key}`, 400, {
          field: key,
        });
      }
    }
    if (typeof rec.unitId !== 'string' || !isUlid(rec.unitId)) {
      throw new DomainError('VALIDATION_ERROR', `unitProfiles[${i}].unitId must be a valid ULID`, 400);
    }
    if (seenUnits.has(rec.unitId)) {
      throw new DomainError('VALIDATION_ERROR', 'Duplicate unitId in unitProfiles', 400, {
        field: 'unitProfiles',
      });
    }
    seenUnits.add(rec.unitId);

    const level = assertNonNegInt(rec.level, `unitProfiles[${i}].level`, 7);
    if (seenLevels.has(level)) {
      throw new DomainError('VALIDATION_ERROR', 'Duplicate level in unitProfiles', 400, {
        field: 'unitProfiles',
      });
    }
    seenLevels.add(level);

    const conversionToBaseMilli = assertOptPosInt(
      rec.conversionToBaseMilli,
      `unitProfiles[${i}].conversionToBaseMilli`,
      MAX_QTY_MILLI,
    );
    if (conversionToBaseMilli === null) {
      throw new DomainError('VALIDATION_ERROR', `unitProfiles[${i}].conversionToBaseMilli must be positive`, 400);
    }
    if (rec.unitId === baseUnitId) {
      if (level !== 0) {
        throw new DomainError('VALIDATION_ERROR', 'Base unit profile must have level = 0', 400, {
          field: 'unitProfiles',
        });
      }
      if (conversionToBaseMilli !== 1_000) {
        throw new DomainError('VALIDATION_ERROR', 'Base unit profile must have conversionToBaseMilli = 1000', 400, {
          field: 'unitProfiles',
        });
      }
    } else if (level === 0) {
      throw new DomainError('VALIDATION_ERROR', 'Only the baseUnitId profile may use level = 0', 400, {
        field: 'unitProfiles',
      });
    }

    const sellingPriceMinor = assertNonNegInt(
      rec.sellingPriceMinor,
      `unitProfiles[${i}].sellingPriceMinor`,
      MAX_PRICE_MINOR,
    );
    const purchasePriceMinor = assertNonNegInt(
      rec.purchasePriceMinor,
      `unitProfiles[${i}].purchasePriceMinor`,
      MAX_PRICE_MINOR,
    );
    const barcode = rec.barcode === undefined ? null : assertOptText(rec.barcode, `unitProfiles[${i}].barcode`, 60);
    if (barcode !== null) {
      const normBc = barcode.toLowerCase();
      if (seenBarcodes.has(normBc)) {
        throw new DomainError('VALIDATION_ERROR', 'Duplicate barcode across unitProfiles', 400, {
          field: 'unitProfiles',
        });
      }
      seenBarcodes.add(normBc);
    }
    const isDefaultSale = assertBool(rec.isDefaultSale ?? false, `unitProfiles[${i}].isDefaultSale`);
    const isDefaultPurchase = assertBool(rec.isDefaultPurchase ?? false, `unitProfiles[${i}].isDefaultPurchase`);
    if (isDefaultSale) defaultSaleCount += 1;
    if (isDefaultPurchase) defaultPurchaseCount += 1;

    result.push({
      unitId: rec.unitId,
      level,
      conversionToBaseMilli,
      sellingPriceMinor,
      purchasePriceMinor,
      barcode,
      isDefaultSale,
      isDefaultPurchase,
    });
  }

  if (!seenUnits.has(baseUnitId)) {
    throw new DomainError('VALIDATION_ERROR', 'unitProfiles must include the product baseUnitId', 400, {
      field: 'unitProfiles',
    });
  }
  if (defaultSaleCount > 1) {
    throw new DomainError('VALIDATION_ERROR', 'At most one unit profile may be marked isDefaultSale', 400, {
      field: 'unitProfiles',
    });
  }
  if (defaultPurchaseCount > 1) {
    throw new DomainError('VALIDATION_ERROR', 'At most one unit profile may be marked isDefaultPurchase', 400, {
      field: 'unitProfiles',
    });
  }

  result.sort((a, b) => a.level - b.level);
  return result;
}

export function validateRichProductInput(raw: Record<string, unknown>): RichProductInput {
  const simple = validateBaseProductFields(raw, RICH_PRODUCT_ALLOWED_KEYS);
  const nameBn = raw.nameBn === undefined ? null : normalizeCatalogNameBn(raw.nameBn);
  const rawType = raw.productType ?? 'STANDARD';
  if (typeof rawType !== 'string' || !VALID_PRODUCT_TYPES.has(rawType as ProductType)) {
    throw new DomainError('VALIDATION_ERROR', 'productType must be STANDARD, SERVICE, BUNDLE, or DIGITAL', 400, {
      field: 'productType',
    });
  }
  const unitProfiles =
    raw.unitProfiles !== undefined
      ? validateUnitProfiles(raw.unitProfiles, simple.baseUnitId)
      : [
          {
            unitId: simple.baseUnitId,
            level: 0,
            conversionToBaseMilli: 1_000,
            sellingPriceMinor: simple.sellingPriceMinor,
            purchasePriceMinor: simple.purchasePriceMinor,
            barcode: simple.barcode,
            isDefaultSale: true,
            isDefaultPurchase: true,
          },
        ];

  return {
    ...simple,
    nameBn,
    productType: rawType as ProductType,
    unitProfiles,
  };
}

export function validateAdjustmentCommand(raw: Record<string, unknown>): AdjustmentCommandInput {
  const allowed = new Set(['productId', 'qtyDelta', 'reason', 'note', 'businessDate']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new DomainError('VALIDATION_ERROR', `Unsupported adjustment field: ${key}`, 400, { field: key });
    }
  }
  if (typeof raw.productId !== 'string' || !isUlid(raw.productId)) {
    throw new DomainError('VALIDATION_ERROR', 'productId must be a valid ULID', 400, { field: 'productId' });
  }
  if (
    typeof raw.qtyDelta !== 'number' ||
    !Number.isSafeInteger(raw.qtyDelta) ||
    raw.qtyDelta === 0 ||
    Math.abs(raw.qtyDelta) > MAX_QTY_MILLI
  ) {
    throw new DomainError('VALIDATION_ERROR', 'qtyDelta must be a non-zero safe integer within bounds', 400, {
      field: 'qtyDelta',
    });
  }
  if (typeof raw.reason !== 'string' || !VALID_REASONS.has(raw.reason as AdjustmentReason)) {
    throw new DomainError('VALIDATION_ERROR', 'reason must be DAMAGE, RECOUNT, THEFT_LOSS, or OTHER', 400, {
      field: 'reason',
    });
  }
  if (raw.note !== null && (typeof raw.note !== 'string' || raw.note.length > 500)) {
    throw new DomainError('VALIDATION_ERROR', 'note must be null or a string <= 500 chars', 400, {
      field: 'note',
    });
  }
  const out: AdjustmentCommandInput = {
    productId: raw.productId,
    qtyDelta: raw.qtyDelta,
    reason: raw.reason as AdjustmentReason,
    note: raw.note,
  };
  if (Object.prototype.hasOwnProperty.call(raw, 'businessDate') && raw.businessDate !== undefined) {
    if (!isValidCalendarDate(raw.businessDate)) {
      throw new DomainError('VALIDATION_ERROR', 'businessDate must be a valid YYYY-MM-DD calendar date', 400, {
        field: 'businessDate',
      });
    }
    out.businessDate = raw.businessDate;
  }
  return out;
}

export function validateImportBatch(raw: Record<string, unknown>): {
  businessDate?: string;
  items: ImportProductRowInput[];
} {
  if (!Array.isArray(raw.items) || raw.items.length === 0 || raw.items.length > 500) {
    throw new DomainError('VALIDATION_ERROR', 'items must be an array of 1..500 products', 400, {
      field: 'items',
    });
  }
  let businessDate: string | undefined;
  if (raw.businessDate !== undefined && raw.businessDate !== null) {
    if (!isValidCalendarDate(raw.businessDate)) {
      throw new DomainError('VALIDATION_ERROR', 'businessDate must be a valid YYYY-MM-DD calendar date', 400, {
        field: 'businessDate',
      });
    }
    businessDate = raw.businessDate;
  }

  const items: ImportProductRowInput[] = [];
  for (let i = 0; i < raw.items.length; i += 1) {
    const entry = raw.items[i];
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new DomainError('VALIDATION_ERROR', `items[${i}] must be an object`, 400);
    }
    const rec = entry as Record<string, unknown>;
    if (typeof rec.name !== 'string') {
      throw new DomainError('VALIDATION_ERROR', `items[${i}].name is required`, 400);
    }
    const name = rec.name.normalize('NFC').trim();
    if (name.length < 1 || name.length > 200 || hasControlChars(name)) {
      throw new DomainError('VALIDATION_ERROR', `items[${i}].name must be 1..200 printable characters`, 400);
    }
    const nameBn = rec.nameBn === undefined || rec.nameBn === null ? null : normalizeCatalogNameBn(rec.nameBn);
    const sku = rec.sku === undefined ? null : assertOptText(rec.sku, `items[${i}].sku`, 60);
    const barcode = rec.barcode === undefined ? null : assertOptText(rec.barcode, `items[${i}].barcode`, 60);
    const description =
      rec.description === undefined ? null : assertOptText(rec.description, `items[${i}].description`, 2000);
    const categoryName =
      rec.categoryName === undefined || rec.categoryName === null || rec.categoryName === ''
        ? null
        : normalizeCatalogName(rec.categoryName, `items[${i}].categoryName`);
    const brandName =
      rec.brandName === undefined || rec.brandName === null || rec.brandName === ''
        ? null
        : normalizeCatalogName(rec.brandName, `items[${i}].brandName`);
    const baseUnitName = normalizeCatalogName(rec.baseUnitName ?? 'Piece', `items[${i}].baseUnitName`);
    const purchasePriceMinor = assertNonNegInt(
      rec.purchasePriceMinor ?? 0,
      `items[${i}].purchasePriceMinor`,
      MAX_PRICE_MINOR,
    );
    const sellingPriceMinor = assertNonNegInt(
      rec.sellingPriceMinor ?? 0,
      `items[${i}].sellingPriceMinor`,
      MAX_PRICE_MINOR,
    );
    const minStockQty = assertNonNegInt(rec.minStockQty ?? 0, `items[${i}].minStockQty`, MAX_QTY_MILLI);
    const openingStockQty = assertNonNegInt(rec.openingStockQty ?? 0, `items[${i}].openingStockQty`, MAX_QTY_MILLI);
    const rawType = rec.productType ?? 'STANDARD';
    if (typeof rawType !== 'string' || !VALID_PRODUCT_TYPES.has(rawType as ProductType)) {
      throw new DomainError('VALIDATION_ERROR', `items[${i}].productType is invalid`, 400);
    }
    const tracksExpiry = assertBool(rec.tracksExpiry ?? false, `items[${i}].tracksExpiry`);
    const tracksSerial = assertBool(rec.tracksSerial ?? false, `items[${i}].tracksSerial`);
    const warrantyMonths =
      rec.warrantyMonths === undefined ? null : assertOptPosInt(rec.warrantyMonths, `items[${i}].warrantyMonths`, 600);
    const expiryDate =
      rec.expiryDate === undefined ? null : assertOptDate(rec.expiryDate, `items[${i}].expiryDate`);

    const unitProfiles: ImportProductRowInput['unitProfiles'] = [];
    if (rec.unitProfiles !== undefined && rec.unitProfiles !== null) {
      if (!Array.isArray(rec.unitProfiles) || rec.unitProfiles.length > 8) {
        throw new DomainError('VALIDATION_ERROR', `items[${i}].unitProfiles must have <= 8 entries`, 400);
      }
      for (let j = 0; j < rec.unitProfiles.length; j += 1) {
        const up = rec.unitProfiles[j] as Record<string, unknown>;
        if (typeof up !== 'object' || up === null || Array.isArray(up)) {
          throw new DomainError('VALIDATION_ERROR', `items[${i}].unitProfiles[${j}] must be an object`, 400);
        }
        const unitName = normalizeCatalogName(up.unitName, `items[${i}].unitProfiles[${j}].unitName`);
        const level = assertNonNegInt(up.level, `items[${i}].unitProfiles[${j}].level`, 7);
        const conversionToBaseMilli = assertOptPosInt(
          up.conversionToBaseMilli,
          `items[${i}].unitProfiles[${j}].conversionToBaseMilli`,
          MAX_QTY_MILLI,
        );
        if (conversionToBaseMilli === null) {
          throw new DomainError('VALIDATION_ERROR', `items[${i}].unitProfiles[${j}].conversionToBaseMilli must be > 0`, 400);
        }
        unitProfiles.push({
          unitName,
          level,
          conversionToBaseMilli,
          sellingPriceMinor: assertNonNegInt(
            up.sellingPriceMinor,
            `items[${i}].unitProfiles[${j}].sellingPriceMinor`,
            MAX_PRICE_MINOR,
          ),
          purchasePriceMinor: assertNonNegInt(
            up.purchasePriceMinor ?? 0,
            `items[${i}].unitProfiles[${j}].purchasePriceMinor`,
            MAX_PRICE_MINOR,
          ),
          barcode:
            up.barcode === undefined ? null : assertOptText(up.barcode, `items[${i}].unitProfiles[${j}].barcode`, 60),
          isDefaultSale: assertBool(up.isDefaultSale ?? false, `items[${i}].unitProfiles[${j}].isDefaultSale`),
          isDefaultPurchase: assertBool(
            up.isDefaultPurchase ?? false,
            `items[${i}].unitProfiles[${j}].isDefaultPurchase`,
          ),
        });
      }
    }

    items.push({
      name,
      nameBn,
      sku,
      barcode,
      description,
      categoryName,
      brandName,
      baseUnitName,
      purchasePriceMinor,
      sellingPriceMinor,
      minStockQty,
      openingStockQty,
      productType: rawType as ProductType,
      tracksExpiry,
      tracksSerial,
      warrantyMonths,
      expiryDate,
      unitProfiles,
    });
  }

  return { businessDate, items };
}

function hasCanonicalBase64Padding(b64: string): boolean {
  if (b64.endsWith('==')) {
    const idx = B64_ALPHABET.indexOf(b64[b64.length - 3] ?? '');
    return idx >= 0 && (idx & 0x0f) === 0;
  }
  if (b64.endsWith('=')) {
    const idx = B64_ALPHABET.indexOf(b64[b64.length - 2] ?? '');
    return idx >= 0 && (idx & 0x03) === 0;
  }
  return true;
}

function matchesProductImageSignature(mime: ProductImageMime, bytes: Uint8Array): boolean {
  if (mime === 'image/png') {
    return (
      bytes.length >= 16 &&
      bytes[0] === 137 &&
      bytes[1] === 80 &&
      bytes[2] === 78 &&
      bytes[3] === 71 &&
      bytes[4] === 13 &&
      bytes[5] === 10 &&
      bytes[6] === 26 &&
      bytes[7] === 10 &&
      bytes[12] === 73 &&
      bytes[13] === 72 &&
      bytes[14] === 68 &&
      bytes[15] === 82
    );
  }
  if (mime === 'image/jpeg') {
    return bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  }
  // image/webp
  return (
    bytes.length >= 12 &&
    bytes[0] === 82 &&
    bytes[1] === 73 &&
    bytes[2] === 70 &&
    bytes[3] === 70 &&
    bytes[8] === 87 &&
    bytes[9] === 69 &&
    bytes[10] === 66 &&
    bytes[11] === 80
  );
}

/**
 * Validates a product thumbnail upload matching src/integration/product-image.ts verbatim:
 * PNG (with IHDR), JPEG, or WebP; canonical base64 padding; <= 192 KiB base64.
 */
export function validateProductImageUpload(
  mimeRaw: unknown,
  dataBase64Raw: unknown,
): { mime: ProductImageMime; bytes: Uint8Array } {
  if (typeof mimeRaw !== 'string' || !ALLOWED_PRODUCT_IMAGE_MIMES.has(mimeRaw as ProductImageMime)) {
    throw new DomainError('VALIDATION_ERROR', 'mime must be image/png, image/jpeg, or image/webp', 400, {
      field: 'mime',
    });
  }
  const mime = mimeRaw as ProductImageMime;
  if (
    typeof dataBase64Raw !== 'string' ||
    dataBase64Raw.length < 16 ||
    dataBase64Raw.length > MAX_PRODUCT_IMAGE_B64 ||
    dataBase64Raw.length % 4 !== 0 ||
    !CANONICAL_BASE64.test(dataBase64Raw) ||
    !hasCanonicalBase64Padding(dataBase64Raw)
  ) {
    throw new DomainError('VALIDATION_ERROR', 'dataBase64 must be valid canonical base64 image data', 400, {
      field: 'dataBase64',
    });
  }
  let binary: string;
  try {
    binary = atob(dataBase64Raw);
  } catch {
    throw new DomainError('VALIDATION_ERROR', 'Invalid base64 encoding', 400, { field: 'dataBase64' });
  }
  if (binary.length === 0 || binary.length > MAX_PRODUCT_IMAGE_BYTES) {
    throw new DomainError('VALIDATION_ERROR', 'Product image exceeds maximum allowed bytes', 400, {
      field: 'dataBase64',
    });
  }
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  if (!matchesProductImageSignature(mime, bytes)) {
    throw new DomainError('VALIDATION_ERROR', 'Uploaded image bytes do not match declared MIME type', 400, {
      field: 'mime',
    });
  }
  return { mime, bytes };
}
