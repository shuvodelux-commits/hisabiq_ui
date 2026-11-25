import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeCatalog,
  decodeRemoveCatalogEntry,
} from '../src/integration/catalog.ts';
import {
  validateCatalogMetadataV1Create,
} from '../src/integration/catalog-metadata-v1-create.ts';
import {
  decodeCatalogMetadataV1 as decodeMetadataV1FromPrimary,
} from '../src/integration/catalog-metadata-v1.ts';
import {
  decodeCatalogLifecycleV1,
} from '../src/integration/catalog-lifecycle-v1.ts';
import {
  decodeCatalogSettingsUsageV1,
} from '../src/integration/catalog-settings-usage-v1.ts';
import {
  decodeProduct,
  decodeProductList,
} from '../src/integration/products.ts';
import {
  verifySimpleCreate,
} from '../src/integration/product-create.ts';
import {
  decodeInventoryOverview,
  decodeInventoryLotPage,
  decodeInventoryAdjustments,
} from '../src/integration/inventory.ts';
import {
  decodeInventoryAdjustmentResponse,
  validateInventoryAdjustmentCommand,
} from '../src/integration/inventory-adjustment-command.ts';
import {
  buildDefaultCatalogFeatures,
  computeStockStatus,
  validateProductImageUpload,
} from '../worker/src/domain/catalogValidation.ts';

const UNIT_ID = '01ARZ3NDEKTSV4RRFFQ69G5F10';
const BRAND_ID = '01ARZ3NDEKTSV4RRFFQ69G5F20';
const CAT_ID = '01ARZ3NDEKTSV4RRFFQ69G5F30';
const PROD_ID = '01ARZ3NDEKTSV4RRFFQ69G5F40';
const LOC_ID = '01ARZ3NDEKTSV4RRFFQ69G5F50';
const LOT_ID = '01ARZ3NDEKTSV4RRFFQ69G5F60';
const MOV_ID = '01ARZ3NDEKTSV4RRFFQ69G5F70';
const ADJ_ID = '01ARZ3NDEKTSV4RRFFQ69G5F80';

test('Phase 3A Worker catalog, product, and inventory DTO shapes pass EVERY strict frontend decoder verbatim', () => {
  const features = buildDefaultCatalogFeatures();

  // 1. Legacy catalog decoder
  const legacyCatalog = decodeCatalog({
    data: {
      units: [{ id: UNIT_ID, name: 'Piece', nameBn: 'পিস', symbol: 'pcs' }],
      brands: [{ id: BRAND_ID, name: 'Aarong', nameBn: 'আড়ং' }],
      categories: [{ id: CAT_ID, name: 'Dairy', nameBn: 'দুগ্ধজাত', parentId: null }],
      features,
    },
  });
  assert.equal(legacyCatalog.data.units[0].id, UNIT_ID);
  assert.equal(decodeRemoveCatalogEntry({ data: { outcome: 'ARCHIVED' } }).data.outcome, 'ARCHIVED');

  // 2. Catalog metadata-v1 decoder & create validator
  const createCmd = validateCatalogMetadataV1Create({
    kind: 'units',
    name: 'Kilogram',
    nameBn: 'কেজি',
    symbol: 'kg',
  });
  assert.equal(createCmd.kind, 'units');
  const metaV1 = decodeMetadataV1FromPrimary({
    data: {
      units: [{ id: UNIT_ID, name: 'Piece', nameBn: 'পিস', symbol: 'pcs', version: 1 }],
      brands: [{ id: BRAND_ID, name: 'Aarong', nameBn: null, version: 2 }],
      categories: [{ id: CAT_ID, name: 'Dairy', nameBn: null, parentId: null, version: 1 }],
      features,
    },
  });
  assert.equal(metaV1.data.units[0].version, 1);

  // 3. Catalog lifecycle-v1 decoder
  const lifecycleUnit = decodeCatalogLifecycleV1(
    {
      data: {
        kind: 'unit',
        entries: [
          {
            id: UNIT_ID,
            name: 'Piece',
            nameBn: 'পিস',
            symbol: 'pcs',
            version: 1,
            state: 'ACTIVE',
            archivedAt: null,
          },
        ],
      },
    },
    'unit',
  );
  assert.equal(lifecycleUnit.data.entries[0].state, 'ACTIVE');

  // 4. Catalog settings-usage-v1 decoder
  const usage = decodeCatalogSettingsUsageV1({
    data: {
      units: [{ id: UNIT_ID, productCount: 1 }],
      brands: [{ id: BRAND_ID, productCount: 1 }],
      categories: [{ id: CAT_ID, directProductCount: 1, subtreeProductCount: 1, parentState: 'root' }],
      unresolved: { unitIds: [], brandIds: [], categoryIds: [], parentIds: [] },
    },
  });
  assert.equal(usage.data.categories[0].subtreeProductCount, 1);

  // 5. Simple product create validator + product & list decoders (with and without cost view)
  const simpleInput = verifySimpleCreate({
    name: 'Miniket Rice 5kg',
    baseUnitId: UNIT_ID,
    purchasePriceMinor: 34_000,
    sellingPriceMinor: 38_500,
    minStockQty: 5_000,
    brandId: BRAND_ID,
    categoryId: CAT_ID,
    sku: 'RICE-5KG',
    barcode: '8901234567890',
    description: null,
    defaultDiscountType: null,
    defaultDiscountValue: null,
    offerEnabled: false,
    offerPriceMinor: null,
    offerStartDate: null,
    offerEndDate: null,
    tracksExpiry: false,
    tracksSerial: false,
    conversionUnitId: null,
    conversionFactorQty: null,
    usualSupplierId: null,
    minOrderQty: null,
    warrantyMonths: null,
    supplierWarrantyMonths: null,
  });
  assert.equal(simpleInput.name, 'Miniket Rice 5kg');

  const baseProductDto = {
    id: PROD_ID,
    name: 'Miniket Rice 5kg',
    displayName: 'Miniket Rice 5kg',
    brandId: BRAND_ID,
    brandName: 'Aarong',
    categoryId: CAT_ID,
    categoryName: 'Dairy',
    parentCategoryName: null,
    sku: 'RICE-5KG',
    barcode: '8901234567890',
    description: null,
    baseUnitId: UNIT_ID,
    baseUnitName: 'Piece',
    sellingPriceMinor: 38_500,
    minStockQty: 5_000,
    status: 'ACTIVE' as const,
    defaultDiscountType: null,
    defaultDiscountValue: null,
    offerEnabled: false,
    offerPriceMinor: null,
    offerStartDate: null,
    offerEndDate: null,
    offerLive: false,
    hasImage: false,
    tracksExpiry: false,
    tracksSerial: false,
    conversion: null,
    stockQty: 10_000,
    stockStatus: computeStockStatus(10_000, 5_000),
    hasStockHistory: true,
    usualSupplierId: null,
    usualSupplierName: null,
    minOrderQty: null,
    warrantyMonths: null,
    supplierWarrantyMonths: null,
    version: 1,
  };

  // Without cost view (Cashier/Viewer)
  const decodedNoCost = decodeProduct({ data: baseProductDto });
  assert.equal('purchasePriceMinor' in decodedNoCost.data, false);

  // With cost view (Owner/Storekeeper)
  const decodedWithCost = decodeProductList({
    data: [{ ...baseProductDto, purchasePriceMinor: 34_000, stockValueMinor: 340_000 }],
    page: { nextCursor: null, hasMore: false },
    summary: { total: 1, active: 1, inactive: 0, withoutBarcode: 0 },
  });
  assert.equal(decodedWithCost.data[0].purchasePriceMinor, 34_000);

  // 6. Inventory overview, lots, and adjustment decoders
  const overview = decodeInventoryOverview({
    data: {
      stock: [
        {
          productId: PROD_ID,
          productName: 'Miniket Rice 5kg',
          productStatus: 'ACTIVE',
          baseUnitName: 'Piece',
          tracksExpiry: false,
          locationId: LOC_ID,
          locationName: 'Main Store',
          qtyOnHand: 10_000,
          minStockQty: 5_000,
          stockStatus: computeStockStatus(10_000, 5_000),
          valueMinor: 340_000,
        },
      ],
      movements: [
        {
          id: MOV_ID,
          productId: PROD_ID,
          productName: 'Miniket Rice 5kg',
          locationName: 'Main Store',
          lotId: LOT_ID,
          qty: 10_000,
          direction: 'IN',
          sourceType: 'ADJUSTMENT',
          sourceId: ADJ_ID,
          sourceNumber: 'ADJ-000001',
          businessDate: '2026-11-24',
          createdAt: '2026-11-24T10:00:00.000Z',
          unitCost: 340_000,
        },
      ],
    },
  });
  assert.equal(overview.data.stock[0].qtyOnHand, 10_000);

  const lotPage = decodeInventoryLotPage({
    data: {
      data: [
        {
          id: LOT_ID,
          productId: PROD_ID,
          productName: 'Miniket Rice 5kg',
          locationId: LOC_ID,
          locationName: 'Main Store',
          ownerType: 'OWNED',
          sourceType: 'ADJUSTMENT',
          sourceId: ADJ_ID,
          sourceNumber: 'ADJ-000001',
          qtyReceived: 10_000,
          qtyRemaining: 10_000,
          expiryDate: null,
          status: 'OPEN',
          businessDate: '2026-11-24',
          purchaseUnitCost: 340_000,
          actualUnitCost: 340_000,
          landedCostTotal: 0,
          valueMinor: 340_000,
        },
      ],
      page: { nextCursor: null, hasMore: false },
      valuationMethod: 'FIFO',
      expiry: { expiredCount: 0, soonCount: 0, missingCount: 0, warnDays: 30, expiredValueMinor: 0 },
    },
  });
  assert.equal(lotPage.data.valuationMethod, 'FIFO');

  const adjList = decodeInventoryAdjustments({
    data: [
      {
        id: ADJ_ID,
        number: 'ADJ-000001',
        productId: PROD_ID,
        productName: 'Miniket Rice 5kg',
        locationName: 'Main Store',
        qtyDelta: 10_000,
        direction: 'IN',
        qty: 10_000,
        reason: 'RECOUNT',
        note: 'Opening count',
        businessDate: '2026-11-24',
        createdAt: '2026-11-24T10:00:00.000Z',
        createdByName: 'Owner',
        valueMinor: 340_000,
      },
    ],
  });
  assert.equal(adjList.data[0].number, 'ADJ-000001');

  const adjCmd = validateInventoryAdjustmentCommand({
    productId: PROD_ID,
    qtyDelta: 10_000,
    reason: 'RECOUNT',
    note: 'Opening count',
    businessDate: '2026-11-24',
  });
  const adjResp = decodeInventoryAdjustmentResponse(
    {
      data: {
        id: ADJ_ID,
        number: 'ADJ-000001',
        productId: PROD_ID,
        productName: 'Miniket Rice 5kg',
        locationId: LOC_ID,
        locationName: 'Main Store',
        qtyDelta: 10_000,
        direction: 'IN',
        qty: 10_000,
        reason: 'RECOUNT',
        note: 'Opening count',
        businessDate: '2026-11-24',
        qtyOnHandAfter: 10_000,
        valueMinor: 340_000,
      },
    },
    adjCmd,
  );
  assert.equal(adjResp.data.qtyOnHandAfter, 10_000);

  // 7. Product image signature validator
  const pngBytes = Buffer.from([
    137, 80, 78, 71, 13, 10, 26, 10,
    0, 0, 0, 13, 73, 72, 68, 82,
    0, 0, 0, 1, 0, 0, 0, 1,
    8, 6, 0, 0, 0, 31, 21, 196, 137,
  ]).toString('base64');
  const validatedImg = validateProductImageUpload('image/png', pngBytes);
  assert.equal(validatedImg.mime, 'image/png');
  assert.ok(validatedImg.bytes.byteLength >= 16);
});
