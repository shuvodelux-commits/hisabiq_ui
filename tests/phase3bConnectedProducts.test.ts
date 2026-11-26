import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveConnectedModule } from '../src/integration/moduleRegistry.ts';
import { resolveConnectedNavAccess } from '../src/integration/usePermissions.ts';
import {
  decodeImportBatchReceipt,
  decodeRichProduct,
  formatMilliAsInput,
  formatPoishaAsInput,
  generateClientUlid,
  parseProductsCsv,
  parseQtyToMilli,
  parseTakaToPoisha,
  readProductImageBytes,
} from '../src/integration/product-rich-import.ts';

const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const UNIT_ID = '01ARZ3NDEKTSV4RRFFQ69G5F10';
const BOX_ID = '01ARZ3NDEKTSV4RRFFQ69G5F11';
const PROD_ID = '01ARZ3NDEKTSV4RRFFQ69G5F40';
const PROF_1 = '01ARZ3NDEKTSV4RRFFQ69G5F41';
const PROF_2 = '01ARZ3NDEKTSV4RRFFQ69G5F42';

const VALID_PNG_BYTES = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10,
  0, 0, 0, 13, 73, 72, 68, 82,
  0, 0, 0, 1, 0, 0, 0, 1,
  8, 6, 0, 0, 0, 31, 21, 196, 137,
]);

test('Phase 3B module registry activates products as live and sidebar allows catalog-only managers', () => {
  const mod = resolveConnectedModule('/app/products');
  assert.equal(mod.id, 'products');
  assert.equal(mod.status, 'live');

  const catalogOnlySession = {
    status: 'authenticated' as const,
    epoch: 1,
    accessToken: 'jwt',
    tenantId: UNIT_ID,
    userId: BOX_ID,
    displayName: 'Catalog Clerk',
    roleName: 'Catalog Clerk',
    permissions: ['catalog.unit.manage'],
  };
  assert.equal(resolveConnectedNavAccess(catalogOnlySession, 'products'), true);
});

test('Phase 3B ULID generator produces valid unique Crockford Base32 ULIDs', () => {
  const ids = new Set<string>();
  for (let i = 0; i < 20; i += 1) {
    const id = generateClientUlid();
    assert.match(id, ULID_PATTERN);
    ids.add(id);
  }
  assert.equal(ids.size, 20);
});

test('Phase 3B exact string-based decimal parsers & formatters handle Bangla digits and avoid float drift', () => {
  assert.equal(parseTakaToPoisha('0'), 0);
  assert.equal(parseTakaToPoisha('385'), 38_500);
  assert.equal(parseTakaToPoisha('19.99'), 1_999);
  assert.equal(parseTakaToPoisha('0.1'), 10);
  assert.equal(parseTakaToPoisha('.5'), 50);
  assert.equal(parseTakaToPoisha('৩৮৫.৫০'), 38_550);
  assert.equal(parseTakaToPoisha('1,250.05'), 125_005);
  assert.equal(parseTakaToPoisha('-1'), null);
  assert.equal(parseTakaToPoisha('12.345'), null);
  assert.equal(parseTakaToPoisha('abc'), null);

  assert.equal(parseQtyToMilli('0'), 0);
  assert.equal(parseQtyToMilli('12'), 12_000);
  assert.equal(parseQtyToMilli('1.5'), 1_500);
  assert.equal(parseQtyToMilli('.125'), 125);
  assert.equal(parseQtyToMilli('১২.৫'), 12_500);
  assert.equal(parseQtyToMilli('0.125'), 125);
  assert.equal(parseQtyToMilli('1.2345'), null);
  assert.equal(parseQtyToMilli('-2'), null);

  assert.equal(formatPoishaAsInput(0), '0');
  assert.equal(formatPoishaAsInput(38_500), '385');
  assert.equal(formatPoishaAsInput(34_050), '340.50');
  assert.equal(formatPoishaAsInput(1_999), '19.99');
  assert.equal(formatMilliAsInput(0), '0');
  assert.equal(formatMilliAsInput(12_000), '12');
  assert.equal(formatMilliAsInput(1_500), '1.5');
  assert.equal(formatMilliAsInput(125), '0.125');
});

test('Phase 3B CSV parser handles BOM, CRLF, quotes, >500 row limit, unterminated quotes, and in-batch duplicates', () => {
  const csv =
    '\uFEFF' +
    [
      'name,nameBn,sku,barcode,category,brand,unit,purchasePrice,sellingPrice,minStock,openingStock',
      '"Miniket Rice, 5kg","মিনিকেট ""প্রিমিয়াম"" চাল",RICE-5KG,8901234567890,Groceries,Aarong,Bag,340.50,385,5,20',
      'Soybean Oil 2L,,OIL-2L,,Groceries,Rupchanda,Bottle,315,350,3,0',
    ].join('\r\n');

  const parsed = parseProductsCsv(csv);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[0].name, 'Miniket Rice, 5kg');
  assert.equal(parsed.items[0].nameBn, 'মিনিকেট "প্রিমিয়াম" চাল');
  assert.equal(parsed.items[0].purchasePriceMinor, 34_050);
  assert.equal(parsed.items[0].sellingPriceMinor, 38_500);
  assert.equal(parsed.items[0].minStockQty, 5_000);
  assert.equal(parsed.items[0].openingStockQty, 20_000);
  assert.equal(parsed.items[1].nameBn, null);
  assert.equal(parsed.items[1].openingStockQty, 0);

  // Invalid price precision
  const badParsed = parseProductsCsv('name,sellingPrice\nBad Price,12.345');
  assert.ok(badParsed.errors.length > 0);

  // Unterminated quote
  const unclosed = parseProductsCsv('name,sellingPrice\n"Unclosed,10');
  assert.ok(unclosed.errors[0]?.includes('unterminated'));

  // Duplicate SKU and duplicate barcode inside the same batch
  const dupSku = parseProductsCsv('name,sku,sellingPrice\nItem 1,DUP-1,10\nItem 2,dup-1,20');
  assert.ok(dupSku.errors.some((e) => e.includes('duplicate SKU')));
  const dupBc = parseProductsCsv('name,barcode,sellingPrice\nItem 1,890111,10\nItem 2,890111,20');
  assert.ok(dupBc.errors.some((e) => e.includes('duplicate barcode')));

  // >500 row batch limit
  const rows501 = ['name,sellingPrice', ...Array.from({ length: 501 }, (_, i) => `Prod ${i},10`)].join('\n');
  const overLimit = parseProductsCsv(rows501);
  assert.equal(overLimit.items.length, 0);
  assert.ok(overLimit.errors[0]?.includes('500'));
});

test('Phase 3B strict decoders validate rich D03 product, import receipt, and authenticated R2 image bytes + rejections', async () => {
  const baseRich = {
    id: PROD_ID,
    name: 'AA Battery',
    displayName: 'AA Battery',
    nameBn: 'এএ ব্যাটারি',
    productType: 'STANDARD',
    brandId: null,
    brandName: null,
    categoryId: null,
    categoryName: null,
    parentCategoryName: null,
    sku: 'BAT-AA',
    barcode: '8901234567890',
    description: null,
    baseUnitId: UNIT_ID,
    baseUnitName: 'Piece',
    sellingPriceMinor: 1_500,
    minStockQty: 10_000,
    status: 'ACTIVE',
    defaultDiscountType: null,
    defaultDiscountValue: null,
    offerEnabled: false,
    offerPriceMinor: null,
    offerStartDate: null,
    offerEndDate: null,
    offerLive: false,
    hasImage: true,
    tracksExpiry: false,
    tracksSerial: false,
    conversion: { unitId: BOX_ID, unitName: 'Box', factorQty: 12_000 },
    stockQty: 24_000,
    stockStatus: 'IN_STOCK',
    hasStockHistory: true,
    usualSupplierId: null,
    usualSupplierName: null,
    minOrderQty: null,
    warrantyMonths: null,
    supplierWarrantyMonths: null,
    version: 2,
    unitProfiles: [
      {
        id: PROF_1,
        unitId: UNIT_ID,
        unitName: 'Piece',
        unitSymbol: 'pcs',
        level: 0,
        conversionToBaseMilli: 1_000,
        sellingPriceMinor: 1_500,
        barcode: '8901234567890',
        isDefaultSale: true,
        isDefaultPurchase: false,
      },
      {
        id: PROF_2,
        unitId: BOX_ID,
        unitName: 'Box',
        unitSymbol: 'box',
        level: 1,
        conversionToBaseMilli: 12_000,
        sellingPriceMinor: 17_000,
        barcode: '8901234567891',
        isDefaultSale: false,
        isDefaultPurchase: true,
      },
    ],
  };

  // Without cost view (Cashier)
  const noCost = decodeRichProduct({ data: baseRich });
  assert.equal('purchasePriceMinor' in noCost.data, false);
  assert.equal('purchasePriceMinor' in noCost.data.unitProfiles[1], false);

  // With cost view (Owner)
  const withCost = decodeRichProduct({
    data: {
      ...baseRich,
      purchasePriceMinor: 1_100,
      stockValueMinor: 26_400,
      unitProfiles: [
        { ...baseRich.unitProfiles[0], purchasePriceMinor: 1_100 },
        { ...baseRich.unitProfiles[1], purchasePriceMinor: 12_500 },
      ],
    },
  });
  assert.equal(withCost.data.unitProfiles[1].purchasePriceMinor, 12_500);

  // Import receipt (with & without openingStockValueMinor)
  const recNoCost = decodeImportBatchReceipt({
    data: {
      importedCount: 1,
      createdCategories: 0,
      createdBrands: 0,
      createdUnits: 0,
      productIds: [PROD_ID],
    },
  });
  assert.equal('openingStockValueMinor' in recNoCost.data, false);

  const recWithCost = decodeImportBatchReceipt({
    data: {
      importedCount: 1,
      createdCategories: 1,
      createdBrands: 1,
      createdUnits: 0,
      openingStockValueMinor: 170_000,
      productIds: [PROD_ID],
    },
  });
  assert.equal(recWithCost.data.openingStockValueMinor, 170_000);

  // Authenticated binary R2 image fetch + fail-closed rejections
  const origFetch = globalThis.fetch;
  const origWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { location: { origin: 'https://app.hisabiq.test' } };

  try {
    // 1. Valid PNG
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(init?.credentials, 'omit');
      assert.equal(init?.redirect, 'error');
      const hdrs = new Headers(init?.headers);
      assert.equal(hdrs.get('Authorization'), 'Bearer test.jwt.token');
      return new Response(VALID_PNG_BYTES, { status: 200, headers: { 'Content-Type': 'image/png' } });
    }) as typeof fetch;
    const img = await readProductImageBytes('test.jwt.token', PROD_ID);
    assert.equal(img.mime, 'image/png');
    assert.deepEqual(img.bytes, VALID_PNG_BYTES);

    // 2. Reject SVG MIME
    globalThis.fetch = (async () =>
      new Response('<svg></svg>', { status: 200, headers: { 'Content-Type': 'image/svg+xml' } })) as typeof fetch;
    await assert.rejects(() => readProductImageBytes('test.jwt.token', PROD_ID), /MIME/);

    // 3. Reject magic-byte mismatch (image/png header with JPEG bytes)
    globalThis.fetch = (async () =>
      new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      })) as typeof fetch;
    await assert.rejects(() => readProductImageBytes('test.jwt.token', PROD_ID), /verification/);

    // 4. Reject oversized payload (>144 KB)
    const oversized = new Uint8Array(144 * 1024 + 10);
    oversized.set(VALID_PNG_BYTES, 0);
    globalThis.fetch = (async () =>
      new Response(oversized, { status: 200, headers: { 'Content-Type': 'image/png' } })) as typeof fetch;
    await assert.rejects(() => readProductImageBytes('test.jwt.token', PROD_ID), /verification/);

    // 5. Reject HTTP 404
    globalThis.fetch = (async () => new Response('Not found', { status: 404 })) as typeof fetch;
    await assert.rejects(() => readProductImageBytes('test.jwt.token', PROD_ID), /HTTP 404/);
  } finally {
    globalThis.fetch = origFetch;
    if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = origWindow;
  }
});
