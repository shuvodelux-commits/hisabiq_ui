import { env, exports } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { WorkerEnv } from '../src/env.ts';
import { generateUlid } from '../src/domain/ulid.ts';
import {
  assertCatalogKind,
  assertPositiveVersion,
  buildDefaultCatalogFeatures,
  computeStockStatus,
  computeStockValueMinor,
  isOfferLive,
  isValidCalendarDate,
  normalizeCatalogName,
  normalizeCatalogNameBn,
  normalizeUnitSymbol,
  roundHalfUpDiv,
  todayInTimezone,
  validateAdjustmentCommand,
  validateImportBatch,
  validateProductImageUpload,
  validateRichProductInput,
  validateUnitProfiles,
} from '../src/domain/catalogValidation.ts';

const workerEnv = env as unknown as WorkerEnv;
const workerExports = exports as unknown as {
  default: { fetch(input: string | Request, init?: RequestInit): Promise<Response> };
};

interface ApiErr {
  error: { code: string; message: string; details: Record<string, string>; traceId: string };
}

interface CatalogMetaDto {
  units: Array<{ id: string; name: string; nameBn: string | null; symbol: string | null; version: number }>;
  brands: Array<{ id: string; name: string; nameBn: string | null; version: number }>;
  categories: Array<{ id: string; name: string; nameBn: string | null; parentId: string | null; version: number }>;
}

let seq = 83000000;
function nextPhone(): string {
  seq += 1;
  return `019${String(seq).padStart(8, '0')}`;
}

async function api<T>(
  method: string,
  path: string,
  token?: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; json: T; raw: Response }> {
  const headers: Record<string, string> = { Accept: 'application/json', ...(extraHeaders ?? {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await workerExports.default.fetch(`https://hisabiq.local${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const ct = res.headers.get('Content-Type') ?? '';
  const json = ct.includes('application/json') ? ((await res.json()) as T) : (null as unknown as T);
  return { status: res.status, json, raw: res };
}

async function signupOwner(label: string) {
  const phone = nextPhone();
  const password = `OwnerPass#${seq}`;
  const res = await api<{
    data: { accessToken: string; user: { id: string }; tenant: { id: string } };
  }>('POST', '/api/v1/auth/signup', undefined, {
    fullName: `${label} Owner`,
    phone,
    password,
    businessName: `${label} Store`,
    timezone: 'Asia/Dhaka',
  });
  expect(res.status).toBe(201);
  return {
    phone,
    password,
    accessToken: res.json.data.accessToken,
    userId: res.json.data.user.id,
    tenantId: res.json.data.tenant.id,
  };
}

function makeSimpleProduct(baseUnitId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'Biscuit Gold',
    baseUnitId,
    purchasePriceMinor: 1_800,
    sellingPriceMinor: 2_500,
    minStockQty: 5_000,
    brandId: null,
    categoryId: null,
    sku: `SKU-${seq++}`,
    barcode: null,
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
    ...overrides,
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
const VALID_PNG_B64 = bytesToBase64(
  new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]),
);
const VALID_JPEG_B64 = bytesToBase64(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]));
const VALID_GIF_B64 = bytesToBase64(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0]));
const VALID_WEBP_B64 = bytesToBase64(
  new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]),
);

describe('D20 Exhaustive Backend Tests — Catalog, Multi-Unit Products, R2 Images, Batch Import & Inventory', () => {
  it('1. Catalog metadata-v1, hierarchy cycles, duplicate names, strict keys, version conflict & archive guards', async () => {
    const owner = await signupOwner('CatExhaustive');

    // GET /api/v1/catalog/metadata-v1 (direct endpoint)
    const meta1 = await api<{ data: CatalogMetaDto }>('GET', '/api/v1/catalog/metadata-v1', owner.accessToken);
    expect(meta1.status).toBe(200);
    expect(meta1.json.data.units.length).toBeGreaterThan(0);
    const pcsId = meta1.json.data.units[0].id;

    // Create errors: unsupported fields on v1 & legacy, missing parentId on v1 category, invalid parentId
    expect((await api<ApiErr>('POST', '/api/v1/catalog/metadata-v1/categories', owner.accessToken, { name: 'Bad', parentId: null, extra: 1 })).status).toBe(400);
    expect((await api<ApiErr>('POST', '/api/v1/catalog/metadata-v1/categories', owner.accessToken, { name: 'NoParent' })).status).toBe(400);
    expect((await api<ApiErr>('POST', '/api/v1/catalog/metadata-v1/categories', owner.accessToken, { name: 'BadParent', parentId: 'not-ulid' })).status).toBe(400);
    expect((await api<ApiErr>('POST', '/api/v1/catalog/metadata-v1/categories', owner.accessToken, { name: 'MissingParent', parentId: generateUlid() })).status).toBe(404);
    expect((await api<ApiErr>('POST', '/api/v1/catalog/brands', owner.accessToken, { name: 'BadLegacy', unknownKey: true })).status).toBe(400);

    // Create root category + child + duplicate at same level (409 DUPLICATE_NAME)
    const rootRes = await api<{ data: CatalogMetaDto }>('POST', '/api/v1/catalog/metadata-v1/categories', owner.accessToken, {
      name: 'Electronics',
      nameBn: 'ইলেকট্রনিক্স',
      parentId: null,
    });
    expect(rootRes.status).toBe(201);
    const rootCat = rootRes.json.data.categories.find((c) => c.name === 'Electronics')!;

    const dupCat = await api<ApiErr>('POST', '/api/v1/catalog/metadata-v1/categories', owner.accessToken, {
      name: 'electronics',
      parentId: null,
    });
    expect(dupCat.status).toBe(409);
    expect(dupCat.json.error.code).toBe('DUPLICATE_NAME');

    const childRes = await api<{ data: CatalogMetaDto }>('POST', '/api/v1/catalog/metadata-v1/categories', owner.accessToken, {
      name: 'Phones',
      parentId: rootCat.id,
    });
    expect(childRes.status).toBe(201);
    const childCat = childRes.json.data.categories.find((c) => c.name === 'Phones')!;

    // Cycle detection: moving rootCat under its own childCat -> 400
    const cycleRes = await api<ApiErr>(
      'PATCH',
      `/api/v1/catalog/metadata-v1/categories/${rootCat.id}/full-edit`,
      owner.accessToken,
      { name: 'Electronics', nameBn: 'ইলেকট্রনিক্স', parentId: childCat.id, expectedVersion: rootCat.version },
    );
    expect(cycleRes.status).toBe(400);

    // Stale version on full-edit -> 409 VERSION_CONFLICT
    const staleEdit = await api<ApiErr>(
      'PATCH',
      `/api/v1/catalog/metadata-v1/categories/${rootCat.id}/full-edit`,
      owner.accessToken,
      { name: 'Electronics 2', expectedVersion: 99 },
    );
    expect(staleEdit.status).toBe(409);
    expect(staleEdit.json.error.code).toBe('VERSION_CONFLICT');

    // Invalid ULID / not-found / unsupported keys across legacy rename, metadata patch, full-edit, remove
    expect((await api<ApiErr>('PATCH', '/api/v1/catalog/brands/not-ulid', owner.accessToken, { name: 'X' })).status).toBe(400);
    expect((await api<ApiErr>('PATCH', `/api/v1/catalog/brands/${generateUlid()}`, owner.accessToken, { name: 'X', extra: 1 })).status).toBe(400);
    expect((await api<ApiErr>('PATCH', `/api/v1/catalog/brands/${generateUlid()}`, owner.accessToken, { name: 'X' })).status).toBe(404);
    expect((await api<ApiErr>('PATCH', '/api/v1/catalog/metadata-v1/units/not-ulid', owner.accessToken, { expectedVersion: 1, symbol: 'x' })).status).toBe(400);
    expect((await api<ApiErr>('PATCH', `/api/v1/catalog/metadata-v1/units/${generateUlid()}`, owner.accessToken, { expectedVersion: 1, bad: 1 })).status).toBe(400);
    expect((await api<ApiErr>('PATCH', `/api/v1/catalog/metadata-v1/units/${generateUlid()}`, owner.accessToken, { expectedVersion: 1 })).status).toBe(400);
    expect((await api<ApiErr>('PATCH', `/api/v1/catalog/metadata-v1/units/${generateUlid()}`, owner.accessToken, { expectedVersion: 1, symbol: 'x' })).status).toBe(404);
    expect((await api<ApiErr>('PATCH', '/api/v1/catalog/metadata-v1/units/not-ulid/full-edit', owner.accessToken, { name: 'X', expectedVersion: 1 })).status).toBe(400);
    expect((await api<ApiErr>('PATCH', `/api/v1/catalog/metadata-v1/units/${generateUlid()}/full-edit`, owner.accessToken, { name: 'X', expectedVersion: 1, extra: 1 })).status).toBe(400);
    expect((await api<ApiErr>('PATCH', `/api/v1/catalog/metadata-v1/units/${generateUlid()}/full-edit`, owner.accessToken, { name: 'X', expectedVersion: 1 })).status).toBe(404);
    expect((await api<ApiErr>('POST', '/api/v1/catalog/brands/not-ulid/remove', owner.accessToken, {})).status).toBe(400);
    expect((await api<ApiErr>('POST', `/api/v1/catalog/brands/${generateUlid()}/remove`, owner.accessToken, {})).status).toBe(404);

    // Unit metadata-v1 create with symbol + metadata PATCH + full-edit PATCH
    const unitRes = await api<{ data: CatalogMetaDto }>('POST', '/api/v1/catalog/metadata-v1/units', owner.accessToken, {
      name: 'Dozen',
      nameBn: 'ডজন',
      symbol: 'dz',
    });
    expect(unitRes.status).toBe(201);
    const unitRow = unitRes.json.data.units.find((u) => u.name === 'Dozen')!;

    const unitMetaPatch = await api<{ data: CatalogMetaDto }>(
      'PATCH',
      `/api/v1/catalog/metadata-v1/units/${unitRow.id}`,
      owner.accessToken,
      { expectedVersion: unitRow.version, symbol: 'DZ', nameBn: 'ডজন (১২)' },
    );
    expect(unitMetaPatch.status).toBe(200);
    const patchedUnit = unitMetaPatch.json.data.units.find((u) => u.id === unitRow.id)!;
    expect(patchedUnit.symbol).toBe('DZ');

    const unitFullEdit = await api<{ data: CatalogMetaDto }>(
      'PATCH',
      `/api/v1/catalog/metadata-v1/units/${unitRow.id}/full-edit`,
      owner.accessToken,
      { name: 'Dozen Pack', nameBn: 'ডজন প্যাক', symbol: 'dzp', expectedVersion: patchedUnit.version },
    );
    expect(unitFullEdit.status).toBe(200);
    expect(unitFullEdit.json.data.units.find((u) => u.id === unitRow.id)?.symbol).toBe('dzp');

    // Create brand + child category, attach a product so /remove ARCHIVES (not DELETES) them, then verify archived conflicts!
    const brandRes = await api<{ data: { brands: Array<{ id: string; name: string }> } }>(
      'POST',
      '/api/v1/catalog/brands',
      owner.accessToken,
      { name: 'ReferencedBrand' },
    );
    expect(brandRes.status).toBe(201);
    const brandId = brandRes.json.data.brands.find((b) => b.name === 'ReferencedBrand')!.id;

    const prod = await api<{ data: { id: string } }>(
      'POST',
      '/api/v1/products',
      owner.accessToken,
      makeSimpleProduct(pcsId, { name: 'Brand Holder', brandId, categoryId: childCat.id }),
      { 'Idempotency-Key': generateUlid() },
    );
    expect(prod.status).toBe(201);

    const rmBrand = await api<{ data: { outcome: string } }>('POST', `/api/v1/catalog/brands/${brandId}/remove`, owner.accessToken, {});
    expect(rmBrand.status).toBe(200);
    expect(rmBrand.json.data.outcome).toBe('ARCHIVED');
    // Double-archive, legacy rename, metadata patch, full-edit on archived entry all return 409 CONFLICT
    expect((await api<ApiErr>('POST', `/api/v1/catalog/brands/${brandId}/remove`, owner.accessToken, {})).status).toBe(409);
    expect((await api<ApiErr>('PATCH', `/api/v1/catalog/brands/${brandId}`, owner.accessToken, { name: 'Renamed' })).status).toBe(409);
    expect((await api<ApiErr>('PATCH', `/api/v1/catalog/metadata-v1/brands/${brandId}`, owner.accessToken, { expectedVersion: 2, nameBn: 'টেস্ট' })).status).toBe(409);
    expect((await api<ApiErr>('PATCH', `/api/v1/catalog/metadata-v1/brands/${brandId}/full-edit`, owner.accessToken, { name: 'R', expectedVersion: 2 })).status).toBe(409);

    // Archive child category (referenced by prod -> ARCHIVED), then reject creating a child under archived parent -> 400
    const rmChild = await api<{ data: { outcome: string } }>('POST', `/api/v1/catalog/categories/${childCat.id}/remove`, owner.accessToken, {});
    expect(rmChild.status).toBe(200);
    expect(rmChild.json.data.outcome).toBe('ARCHIVED');
    const underArchived = await api<ApiErr>('POST', '/api/v1/catalog/metadata-v1/categories', owner.accessToken, {
      name: 'SubUnderArchived',
      parentId: childCat.id,
    });
    expect(underArchived.status).toBe(400);
  });

  it('2. Products query filters/sorts, non-cost-viewer purchasePrice tamper 403, VERSION_CONFLICT & R2 image guards', async () => {
    const owner = await signupOwner('ProdExhaustive');
    const cat = await api<{ data: CatalogMetaDto }>('GET', '/api/v1/catalog/metadata-v1', owner.accessToken);
    const pcsId = cat.json.data.units.find((u) => u.name.toLowerCase().includes('piece'))!.id;
    const boxRes = await api<{ data: { units: Array<{ id: string; name: string }> } }>('POST', '/api/v1/catalog/units', owner.accessToken, { name: 'Box' });
    const boxId = boxRes.json.data.units.find((u) => u.name === 'Box')!.id;
    const brandRes = await api<{ data: { brands: Array<{ id: string; name: string }> } }>('POST', '/api/v1/catalog/brands', owner.accessToken, { name: 'Acme' });
    const brandId = brandRes.json.data.brands.find((b) => b.name === 'Acme')!.id;
    const catRes = await api<{ data: { categories: Array<{ id: string; name: string }> } }>('POST', '/api/v1/catalog/categories', owner.accessToken, { name: 'Snacks' });
    const categoryId = catRes.json.data.categories.find((c) => c.name === 'Snacks')!.id;

    // Create a multi-unit rich product
    const baseRich: Record<string, unknown> = {
      ...makeSimpleProduct(pcsId, {
        name: 'Biscuit Gold',
        sku: 'BIS-001',
        brandId,
        categoryId,
        sellingPriceMinor: 2500,
        purchasePriceMinor: 1800,
      }),
      nameBn: 'বিস্কুট গোল্ড',
      productType: 'STANDARD',
      unitProfiles: [
        { unitId: pcsId, level: 0, conversionToBaseMilli: 1000, sellingPriceMinor: 2500, purchasePriceMinor: 1800, barcode: null, isDefaultSale: true, isDefaultPurchase: false },
        { unitId: boxId, level: 1, conversionToBaseMilli: 12000, sellingPriceMinor: 28000, purchasePriceMinor: 20000, barcode: null, isDefaultSale: false, isDefaultPurchase: true },
      ],
    };
    const prod = await api<{ data: { id: string; version: number } }>(
      'POST',
      '/api/v1/products/rich',
      owner.accessToken,
      baseRich,
      { 'Idempotency-Key': generateUlid() },
    );
    expect(prod.status).toBe(201);
    const prodId = prod.json.data.id;

    // Query validation errors on GET /api/v1/products
    expect((await api<ApiErr>('GET', '/api/v1/products?unknownParam=1', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', `/api/v1/products?search=${'a'.repeat(121)}`, owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v1/products?status=DELETED', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v1/products?limit=abc', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v1/products?sort=hacker', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v1/products?direction=SIDEWAYS', owner.accessToken)).status).toBe(400);

    // Valid filtered + sorted product list
    const filtered = await api<{ data: Array<{ id: string }> }>(
      'GET',
      `/api/v1/products?search=Biscuit&brandId=${brandId}&categoryId=${categoryId}&status=ACTIVE&sort=sellingPrice&direction=DESC&limit=10`,
      owner.accessToken,
    );
    expect(filtered.status).toBe(200);
    expect(filtered.json.data.map((p) => p.id)).toEqual([prodId]);

    // Stale version on PATCH /api/v1/products/:id/rich -> 409 VERSION_CONFLICT
    const staleProd = await api<ApiErr>('PATCH', `/api/v1/products/${prodId}/rich`, owner.accessToken, {
      ...baseRich,
      version: 99,
      name: 'Biscuit Gold v2',
    });
    expect(staleProd.status).toBe(409);
    expect(staleProd.json.error.code).toBe('VERSION_CONFLICT');

    // Create custom role with catalog.product.view + catalog.product.manage WITHOUT inventory.cost.view
    const noCostRole = await api<{ data: { id: string } }>('POST', '/api/v1/roles', owner.accessToken, {
      name: 'Catalog Clerk No Cost',
      permissions: ['catalog.product.view', 'catalog.product.manage'],
    });
    const clerkPhone = nextPhone();
    await api('POST', '/api/v1/users', owner.accessToken, {
      displayName: 'Catalog Clerk',
      phone: clerkPhone,
      password: 'ClerkPassword#1',
      roleId: noCostRole.json.data.id,
    });
    const clerkLogin = await api<{ data: { accessToken: string } }>('POST', '/api/v1/auth/login', undefined, {
      identifier: clerkPhone,
      password: 'ClerkPassword#1',
    });
    const clerkToken = clerkLogin.json.data.accessToken;

    // Clerk trying to alter product purchasePriceMinor -> 403 FORBIDDEN
    const tamperCost = await api<ApiErr>('PATCH', `/api/v1/products/${prodId}/rich`, clerkToken, {
      ...baseRich,
      version: prod.json.data.version,
      purchasePriceMinor: 9999,
    });
    expect(tamperCost.status).toBe(403);

    // Clerk trying to alter unitProfile purchasePriceMinor -> 403 FORBIDDEN
    const { purchasePriceMinor: _dropCost, ...baseWithoutCost } = baseRich;
    const tamperUnitCost = await api<ApiErr>('PATCH', `/api/v1/products/${prodId}/rich`, clerkToken, {
      ...baseWithoutCost,
      version: prod.json.data.version,
      unitProfiles: [
        { unitId: pcsId, level: 0, conversionToBaseMilli: 1000, sellingPriceMinor: 2600, purchasePriceMinor: 9999, barcode: null, isDefaultSale: true, isDefaultPurchase: true },
      ],
    });
    expect(tamperUnitCost.status).toBe(403);

    // Clerk omitting cost fields updates selling price cleanly while preserving stored cost!
    const validClerkEdit = await api<{ data: { version: number } }>('PATCH', `/api/v1/products/${prodId}/rich`, clerkToken, {
      ...baseWithoutCost,
      version: prod.json.data.version,
      name: 'Biscuit Gold Edited',
      sellingPriceMinor: 2700,
      unitProfiles: [
        { unitId: pcsId, level: 0, conversionToBaseMilli: 1000, sellingPriceMinor: 2700, barcode: null, isDefaultSale: true, isDefaultPurchase: true },
      ],
    });
    expect(validClerkEdit.status).toBe(200);

    // Product R2 Image exhaustive tests: bad keys, upload PNG/JPEG/WEBP, replace old R2 cleanup, corrupt/empty/missing R2 -> 404, DELETE
    expect((await api<ApiErr>('POST', `/api/v1/products/${prodId}/image`, owner.accessToken, { mime: 'image/png', dataBase64: VALID_PNG_B64, extra: 1 })).status).toBe(400);
    expect((await api('POST', `/api/v1/products/${prodId}/image`, owner.accessToken, { mime: 'image/png', dataBase64: VALID_PNG_B64 })).status).toBe(200);
    expect((await api('POST', `/api/v1/products/${prodId}/image`, owner.accessToken, { mime: 'image/jpeg', dataBase64: VALID_JPEG_B64 })).status).toBe(200);
    expect((await api('POST', `/api/v1/products/${prodId}/image`, owner.accessToken, { mime: 'image/webp', dataBase64: VALID_WEBP_B64 })).status).toBe(200);

    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(owner.tenantId));
    const imgMeta = await stub.getProductImageMeta(owner.tenantId, owner.userId, prodId);
    expect(imgMeta.ok).toBe(true);
    const imgR2Key = (imgMeta as { ok: true; data: { r2Key: string } }).data.r2Key;

    // Corrupt customMetadata.tenantId -> 404 IMAGE_NOT_FOUND
    await workerEnv.MEDIA.put(imgR2Key, new Uint8Array([1, 2, 3]), {
      httpMetadata: { contentType: 'image/webp' },
      customMetadata: { tenantId: generateUlid(), productId: prodId },
    });
    expect((await api<ApiErr>('GET', `/api/v1/products/${prodId}/image`, owner.accessToken)).status).toBe(404);

    // Empty R2 object -> 404 IMAGE_NOT_FOUND
    await workerEnv.MEDIA.put(imgR2Key, new Uint8Array(0), {
      httpMetadata: { contentType: 'image/webp' },
      customMetadata: { tenantId: owner.tenantId, productId: prodId },
    });
    expect((await api<ApiErr>('GET', `/api/v1/products/${prodId}/image`, owner.accessToken)).status).toBe(404);

    // Missing R2 object -> 404 IMAGE_NOT_FOUND
    await workerEnv.MEDIA.delete(imgR2Key);
    expect((await api<ApiErr>('GET', `/api/v1/products/${prodId}/image`, owner.accessToken)).status).toBe(404);

    // GIF is rejected for product images (only PNG/JPEG/WEBP allowed); re-upload PNG and DELETE
    expect((await api<ApiErr>('POST', `/api/v1/products/${prodId}/image`, owner.accessToken, { mime: 'image/gif', dataBase64: VALID_GIF_B64 })).status).toBe(400);
    expect((await api('POST', `/api/v1/products/${prodId}/image`, owner.accessToken, { mime: 'image/png', dataBase64: VALID_PNG_B64 })).status).toBe(200);
    expect((await api('DELETE', `/api/v1/products/${prodId}/image`, owner.accessToken)).status).toBe(200);
    expect((await api<ApiErr>('GET', `/api/v1/products/${prodId}/image`, owner.accessToken)).status).toBe(404);
  });

  it('3. Product batch import RBAC, idempotency conflict & INACTIVE catalog conflict guards', async () => {
    const owner = await signupOwner('ProdImportExh');
    const meta = await api<{ data: CatalogMetaDto }>('GET', '/api/v1/catalog/metadata-v1', owner.accessToken);
    const pcsId = meta.json.data.units[0].id;

    // Missing Idempotency-Key -> 400 INVALID_OPERATION_ID
    const noKey = await api<ApiErr>('POST', '/api/v1/products/import', owner.accessToken, {
      items: [{ name: 'Item A', baseUnitName: 'Piece', sellingPriceMinor: 1000, purchasePriceMinor: 800 }],
    });
    expect(noKey.status).toBe(400);
    expect(noKey.json.error.code).toBe('INVALID_OPERATION_ID');

    // Idempotent import + payload mismatch on same key -> 409
    const opKey = generateUlid();
    const okImport = await api<{ data: { importedCount: number } }>(
      'POST',
      '/api/v1/products/import',
      owner.accessToken,
      { items: [{ name: 'Rice 1kg', baseUnitName: 'Piece', sellingPriceMinor: 8500, purchasePriceMinor: 7000 }] },
      { 'Idempotency-Key': opKey },
    );
    expect(okImport.status).toBe(201);
    const mismatch = await api<ApiErr>(
      'POST',
      '/api/v1/products/import',
      owner.accessToken,
      { items: [{ name: 'Different Rice', baseUnitName: 'Piece', sellingPriceMinor: 9000, purchasePriceMinor: 7000 }] },
      { 'Idempotency-Key': opKey },
    );
    expect(mismatch.status).toBe(409);

    // Create unit/brand/category, mark INACTIVE -> batch import referencing them must return 409 CONFLICT
    const uRes = await api<{ data: { units: Array<{ id: string; name: string }> } }>('POST', '/api/v1/catalog/units', owner.accessToken, { name: 'InactUnit' });
    const inactUnitId = uRes.json.data.units.find((u) => u.name === 'InactUnit')!.id;
    const bRes = await api<{ data: { brands: Array<{ id: string; name: string }> } }>('POST', '/api/v1/catalog/brands', owner.accessToken, { name: 'InactBrand' });
    const inactBrandId = bRes.json.data.brands.find((b) => b.name === 'InactBrand')!.id;
    const cRes = await api<{ data: { categories: Array<{ id: string; name: string }> } }>('POST', '/api/v1/catalog/categories', owner.accessToken, { name: 'InactCat' });
    const inactCatId = cRes.json.data.categories.find((c) => c.name === 'InactCat')!.id;

    const impStub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(owner.tenantId));
    await runInDurableObject(impStub, async (_inst, state) => {
      state.storage.sql.exec("UPDATE units SET state = 'INACTIVE' WHERE id = ?", inactUnitId);
      state.storage.sql.exec("UPDATE brands SET state = 'INACTIVE' WHERE id = ?", inactBrandId);
      state.storage.sql.exec("UPDATE categories SET state = 'INACTIVE' WHERE id = ?", inactCatId);
    });

    expect(
      (await api<ApiErr>('POST', '/api/v1/products/import', owner.accessToken, { items: [{ name: 'P1', baseUnitName: 'InactUnit', sellingPriceMinor: 100, purchasePriceMinor: 50 }] }, { 'Idempotency-Key': generateUlid() })).status,
    ).toBe(409);
    expect(
      (await api<ApiErr>('POST', '/api/v1/products/import', owner.accessToken, { items: [{ name: 'P2', baseUnitName: 'Piece', brandName: 'InactBrand', sellingPriceMinor: 100, purchasePriceMinor: 50 }] }, { 'Idempotency-Key': generateUlid() })).status,
    ).toBe(409);
    expect(
      (await api<ApiErr>('POST', '/api/v1/products/import', owner.accessToken, { items: [{ name: 'P3', baseUnitName: 'Piece', categoryName: 'InactCat', sellingPriceMinor: 100, purchasePriceMinor: 50 }] }, { 'Idempotency-Key': generateUlid() })).status,
    ).toBe(409);

    // Custom role with ONLY catalog.product.manage cannot import opening stock OR auto-create new units/brands/categories
    const narrowRole = await api<{ data: { id: string } }>('POST', '/api/v1/roles', owner.accessToken, {
      name: 'Narrow Importer',
      permissions: ['catalog.product.view', 'catalog.product.manage', 'inventory.cost.view'],
    });
    const impPhone = nextPhone();
    await api('POST', '/api/v1/users', owner.accessToken, {
      displayName: 'Narrow Importer',
      phone: impPhone,
      password: 'ImportPass#1',
      roleId: narrowRole.json.data.id,
    });
    const impLogin = await api<{ data: { accessToken: string } }>('POST', '/api/v1/auth/login', undefined, {
      identifier: impPhone,
      password: 'ImportPass#1',
    });
    const impToken = impLogin.json.data.accessToken;
    expect(pcsId).toBeTruthy();

    expect(
      (await api<ApiErr>('POST', '/api/v1/products/import', impToken, { items: [{ name: 'StockItem', baseUnitName: 'Piece', sellingPriceMinor: 500, purchasePriceMinor: 300, openingStockQty: 5000 }] }, { 'Idempotency-Key': generateUlid() })).status,
    ).toBe(403);
    expect(
      (await api<ApiErr>('POST', '/api/v1/products/import', impToken, { items: [{ name: 'UItem', baseUnitName: 'BrandNewUnit', sellingPriceMinor: 500, purchasePriceMinor: 300 }] }, { 'Idempotency-Key': generateUlid() })).status,
    ).toBe(403);
    expect(
      (await api<ApiErr>('POST', '/api/v1/products/import', impToken, { items: [{ name: 'BItem', baseUnitName: 'Piece', brandName: 'BrandNewBrand', sellingPriceMinor: 500, purchasePriceMinor: 300 }] }, { 'Idempotency-Key': generateUlid() })).status,
    ).toBe(403);
    expect(
      (await api<ApiErr>('POST', '/api/v1/products/import', impToken, { items: [{ name: 'CItem', baseUnitName: 'Piece', categoryName: 'BrandNewCat', sellingPriceMinor: 500, purchasePriceMinor: 300 }] }, { 'Idempotency-Key': generateUlid() })).status,
    ).toBe(403);
  });

  it('4. Inventory report, lots (EXPIRED/SOON/MISSING/OPEN/CLOSED, all sorts, cursor) & adjustments exhaustive matrix', async () => {
    const owner = await signupOwner('InvExhaustive');
    const cat = await api<{ data: CatalogMetaDto }>('GET', '/api/v1/catalog/metadata-v1', owner.accessToken);
    const pcsId = cat.json.data.units.find((u) => u.name.toLowerCase().includes('piece'))!.id;

    // Create expiry-tracked product
    const prod = await api<{ data: { id: string } }>(
      'POST',
      '/api/v1/products',
      owner.accessToken,
      makeSimpleProduct(pcsId, { name: 'Fresh Milk 1L', sellingPriceMinor: 10000, purchasePriceMinor: 8000, tracksExpiry: true }),
      { 'Idempotency-Key': generateUlid() },
    );
    expect(prod.status).toBe(201);
    const prodId = prod.json.data.id;

    // Validation errors on /api/v1/inventory report query
    expect((await api<ApiErr>('GET', '/api/v1/inventory?badParam=1', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v1/inventory?fromDate=2026-02-30', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v1/inventory?toDate=not-a-date', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v1/inventory?fromDate=2026-12-10&toDate=2026-12-01', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v1/inventory?productId=bad-ulid', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v1/inventory?limit=abc', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v1/inventory?limit=999', owner.accessToken)).status).toBe(400);

    // Validation errors on /api/v1/inventory/lots query
    expect((await api<ApiErr>('GET', '/api/v1/inventory/lots?bad=1', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v1/inventory/lots?productId=bad', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v1/inventory/lots?expiringOnly=maybe', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v1/inventory/lots?expiry=UNKNOWN', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v1/inventory/lots?status=ARCHIVED', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v1/inventory/lots?limit=abc', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v1/inventory/lots?limit=150', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v1/inventory/lots?sort=badSort', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v1/inventory/lots?direction=UP', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v1/inventory/lots?cursor=bad-cursor', owner.accessToken)).status).toBe(400);

    // Adjustment validation errors: missing Idempotency-Key, nonexistent product
    expect(
      (await api<ApiErr>('POST', '/api/v1/inventory/adjustments', owner.accessToken, {
        productId: prodId,
        qtyDelta: 1000,
        reason: 'RECOUNT',
        note: null,
        businessDate: '2026-11-20',
      })).status,
    ).toBe(400);
    expect(
      (await api<ApiErr>('POST', '/api/v1/inventory/adjustments', owner.accessToken, {
        productId: generateUlid(),
        qtyDelta: 1000,
        reason: 'RECOUNT',
        note: null,
        businessDate: '2026-11-20',
      }, { 'Idempotency-Key': generateUlid() })).status,
    ).toBe(404);

    // Post 3 IN adjustments + 1 OUT FIFO adjustment (closing oldest lot), then set realistic expiry dates on lots to test EXPIRED, SOON & MISSING!
    const today = todayInTimezone('Asia/Dhaka');
    const [y, m, d] = today.split('-').map(Number);
    const soonDate = new Date(Date.UTC(y, m - 1, d + 5)).toISOString().slice(0, 10);

    const a1 = await api('POST', '/api/v1/inventory/adjustments', owner.accessToken, {
      productId: prodId, qtyDelta: 5000, reason: 'RECOUNT', note: 'Batch 1', businessDate: '2026-01-10',
    }, { 'Idempotency-Key': generateUlid() });
    expect(a1.status).toBe(201);
    const a2 = await api('POST', '/api/v1/inventory/adjustments', owner.accessToken, {
      productId: prodId, qtyDelta: 4000, reason: 'RECOUNT', note: 'Batch 2', businessDate: today,
    }, { 'Idempotency-Key': generateUlid() });
    expect(a2.status).toBe(201);
    const a3 = await api('POST', '/api/v1/inventory/adjustments', owner.accessToken, {
      productId: prodId, qtyDelta: 3000, reason: 'OTHER', note: 'Batch 3', businessDate: today,
    }, { 'Idempotency-Key': generateUlid() });
    expect(a3.status).toBe(201);

    // Annotate lots with EXPIRED, SOON, and NULL (MISSING) expiry dates
    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(owner.tenantId));
    await runInDurableObject(stub, async (_inst, state) => {
      const lots = state.storage.sql
        .exec<{ id: string }>('SELECT id FROM stock_lots WHERE product_id = ? ORDER BY created_at ASC, id ASC', prodId)
        .toArray();
      expect(lots.length).toBe(3);
      state.storage.sql.exec('UPDATE stock_lots SET expiry_date = ? WHERE id = ?', '2025-01-01', lots[0].id);
      state.storage.sql.exec('UPDATE stock_lots SET expiry_date = ? WHERE id = ?', soonDate, lots[1].id);
      state.storage.sql.exec('UPDATE stock_lots SET expiry_date = NULL WHERE id = ?', lots[2].id);
    });

    // Consume 4000m (leaves 1000m OPEN in expired lot so expiry=EXPIRED finds it)
    const consume1 = await api('POST', '/api/v1/inventory/adjustments', owner.accessToken, {
      productId: prodId, qtyDelta: -4000, reason: 'DAMAGE', note: 'Partial expired discard', businessDate: today,
    }, { 'Idempotency-Key': generateUlid() });
    expect(consume1.status).toBe(201);

    // Test every /api/v1/inventory/lots filter + sort + cursor combination
    type LotPageResp = { data: { data: Array<{ id: string }>; page: { nextCursor: string | null } } };
    const expLots = await api<LotPageResp>(
      'GET',
      `/api/v1/inventory/lots?productId=${prodId}&expiry=EXPIRED`,
      owner.accessToken,
    );
    expect(expLots.status).toBe(200);
    expect(expLots.json.data.data.length).toBe(1);

    // Now consume the remaining 1000m of the expired lot so it transitions OPEN -> CLOSED
    const consume2 = await api('POST', '/api/v1/inventory/adjustments', owner.accessToken, {
      productId: prodId, qtyDelta: -1000, reason: 'DAMAGE', note: 'Final expired discard', businessDate: today,
    }, { 'Idempotency-Key': generateUlid() });
    expect(consume2.status).toBe(201);

    const closedLots = await api<LotPageResp>(
      'GET',
      `/api/v1/inventory/lots?productId=${prodId}&status=CLOSED`,
      owner.accessToken,
    );
    expect(closedLots.status).toBe(200);
    expect(closedLots.json.data.data.length).toBe(1);

    const soonLots = await api<LotPageResp>(
      'GET',
      `/api/v1/inventory/lots?productId=${prodId}&expiry=SOON&expiringOnly=true`,
      owner.accessToken,
    );
    expect(soonLots.status).toBe(200);
    expect(soonLots.json.data.data.length).toBe(1);

    const missingLots = await api<LotPageResp>(
      'GET',
      `/api/v1/inventory/lots?productId=${prodId}&expiry=MISSING&expiringOnly=false`,
      owner.accessToken,
    );
    expect(missingLots.status).toBe(200);
    expect(missingLots.json.data.data.length).toBe(1);

    for (const sort of ['businessDate', 'expiryDate', 'qtyReceived', 'qtyRemaining', 'status']) {
      const sorted = await api<LotPageResp>(
        'GET',
        `/api/v1/inventory/lots?productId=${prodId}&sort=${sort}&direction=ASC&limit=2`,
        owner.accessToken,
      );
      expect(sorted.status).toBe(200);
      expect(sorted.json.data.data.length).toBe(2);
    }

    // Cursor pagination on lots
    const page1 = await api<LotPageResp>(
      'GET',
      `/api/v1/inventory/lots?productId=${prodId}&limit=1`,
      owner.accessToken,
    );
    expect(page1.status).toBe(200);
    expect(page1.json.data.page.nextCursor).toBeTruthy();
    const page2 = await api<LotPageResp>(
      'GET',
      `/api/v1/inventory/lots?productId=${prodId}&limit=1&cursor=${page1.json.data.page.nextCursor}`,
      owner.accessToken,
    );
    expect(page2.status).toBe(200);
    expect(page2.json.data.data.length).toBe(1);
    expect(page2.json.data.data[0].id).not.toBe(page1.json.data.data[0].id);

    // Report + adjustments filtered by productId, fromDate, toDate
    const rep = await api<{ data: unknown }>(
      'GET',
      `/api/v1/inventory?productId=${prodId}&fromDate=2025-01-01&toDate=${today}&limit=10`,
      owner.accessToken,
    );
    expect(rep.status).toBe(200);

    const adjList = await api<{ data: Array<{ id: string }> }>(
      'GET',
      `/api/v1/inventory/adjustments?productId=${prodId}&fromDate=2025-01-01&toDate=${today}`,
      owner.accessToken,
    );
    expect(adjList.status).toBe(200);
    expect(adjList.json.data.length).toBe(5);

    // Verify balanced trial balance = 0
    const snap = await stub.getSnapshot(owner.tenantId);
    expect(snap.ok).toBe(true);
    expect((snap as { ok: true; data: { trialBalanceSignedSum: number } }).data.trialBalanceSignedSum).toBe(0);
  });

  it('5. Catalog domain validation & math boundaries (poisha x100, qty x1000, unit cost x10000, rounding & overflow)', () => {
    expect(buildDefaultCatalogFeatures().productOffers).toBe(true);
    expect(computeStockStatus(-1000, 1000)).toBe('NEGATIVE_STOCK');
    expect(computeStockStatus(0, 1000)).toBe('ZERO_STOCK');
    expect(computeStockStatus(1000, 1000)).toBe('LOW_STOCK');
    expect(computeStockStatus(2000, 1000)).toBe('IN_STOCK');

    expect(isValidCalendarDate('2026-02-29')).toBe(false);
    expect(isValidCalendarDate('2024-02-29')).toBe(true);
    expect(isValidCalendarDate(123)).toBe(false);
    expect(todayInTimezone('Invalid/Zone_Fallback')).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // Offer liveness boundaries (5 args: offerEnabled, offerPriceMinor, start, end, today)
    expect(isOfferLive(false, 1000, null, null, '2026-11-26')).toBe(false);
    expect(isOfferLive(true, null, null, null, '2026-11-26')).toBe(false);
    expect(isOfferLive(true, 1000, '2026-12-01', null, '2026-11-26')).toBe(false);
    expect(isOfferLive(true, 1000, null, '2026-11-01', '2026-11-26')).toBe(false);
    expect(isOfferLive(true, 1000, '2026-11-01', '2026-12-01', '2026-11-26')).toBe(true);

    // Rounding half-up & stock value arithmetic
    expect(roundHalfUpDiv(5n, 2n)).toBe(3);
    expect(() => roundHalfUpDiv(-5n, 2n)).toThrow();
    expect(() => roundHalfUpDiv(1n, 0n)).toThrow();
    expect(computeStockValueMinor(0, 500000)).toBe(0);
    expect(computeStockValueMinor(1500, 100000)).toBe(1500);
    expect(() => computeStockValueMinor(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)).toThrow();

    // Name, Bangla name, symbol, kind, version guards
    expect(() => normalizeCatalogName('   ')).toThrow();
    expect(() => normalizeCatalogName('A\x00B')).toThrow();
    expect(normalizeCatalogNameBn(null)).toBeNull();
    expect(() => normalizeCatalogNameBn('   ')).toThrow();
    expect(() => normalizeCatalogNameBn(123)).toThrow();
    expect(() => normalizeCatalogNameBn('ব'.repeat(121))).toThrow();
    expect(normalizeUnitSymbol(null)).toBeNull();
    expect(() => normalizeUnitSymbol(undefined)).toThrow();
    expect(() => normalizeUnitSymbol(99)).toThrow();
    expect(() => normalizeUnitSymbol('S'.repeat(25))).toThrow();
    expect(() => assertCatalogKind('invalid-kind')).toThrow();
    expect(() => assertPositiveVersion(0)).toThrow();
    expect(() => assertPositiveVersion('1')).toThrow();

    // Unit profiles, rich product, adjustment, import & image validation error paths
    const u1 = generateUlid();
    const u2 = generateUlid();
    expect(() => validateUnitProfiles('not-array', u1)).toThrow();
    expect(() => validateUnitProfiles([], u1)).toThrow();
    expect(() =>
      validateUnitProfiles(
        [
          { unitId: u1, level: 0, conversionToBaseMilli: 1000, sellingPriceMinor: 100, isDefaultSale: true, isDefaultPurchase: true },
          { unitId: u1, level: 1, conversionToBaseMilli: 1000, sellingPriceMinor: 100, isDefaultSale: false, isDefaultPurchase: false },
        ],
        u1,
      ),
    ).toThrow();
    expect(() =>
      validateUnitProfiles(
        [{ unitId: u2, level: 0, conversionToBaseMilli: 2000, sellingPriceMinor: 100, isDefaultSale: true, isDefaultPurchase: true }],
        u1,
      ),
    ).toThrow();

    expect(() => validateRichProductInput({ name: 'X', baseUnitId: 'bad', sellingPriceMinor: 100 })).toThrow();
    expect(() => validateRichProductInput(makeSimpleProduct(u1, { sellingPriceMinor: -1 }))).toThrow();
    expect(() =>
      validateRichProductInput(makeSimpleProduct(u1, { offerEnabled: true, offerPriceMinor: 100, offerStartDate: '2026-12-10', offerEndDate: '2026-12-01' })),
    ).toThrow();

    expect(() => validateAdjustmentCommand({ productId: 'bad' })).toThrow();
    expect(() =>
      validateAdjustmentCommand({ productId: u1, qtyDelta: 1000, reason: 'INVALID', note: null, businessDate: '2026-11-26' }),
    ).toThrow();
    expect(() =>
      validateAdjustmentCommand({ productId: u1, qtyDelta: 0, reason: 'DAMAGE', note: null, businessDate: '2026-11-26' }),
    ).toThrow();
    expect(() =>
      validateAdjustmentCommand({ productId: u1, qtyDelta: 1000, reason: 'DAMAGE', note: null, extra: 1 }),
    ).toThrow();

    expect(() => validateImportBatch({ items: [] })).toThrow();
    expect(() => validateImportBatch({ items: 'bad' })).toThrow();
    expect(() => validateImportBatch({ businessDate: '2026-02-30', items: [{ name: 'A', baseUnitName: 'Piece', sellingPriceMinor: 100 }] })).toThrow();
    expect(() => validateImportBatch({ items: ['not-an-object'] })).toThrow();
    expect(() => validateImportBatch({ items: [{ name: 123, baseUnitName: 'Piece', sellingPriceMinor: 100 }] })).toThrow();
    expect(() => validateImportBatch({ items: [{ name: '   ', baseUnitName: 'Piece', sellingPriceMinor: 100 }] })).toThrow();
    expect(() => validateImportBatch({ items: [{ name: 'A', baseUnitName: 'Piece', sellingPriceMinor: 100, productType: 'UNKNOWN' }] })).toThrow();
    expect(() => validateImportBatch({ items: [{ name: 'A', baseUnitName: 'Piece', sellingPriceMinor: 100, unitProfiles: 'bad' }] })).toThrow();
    expect(() => validateImportBatch({ items: [{ name: 'A', baseUnitName: 'Piece', sellingPriceMinor: 100, unitProfiles: ['bad'] }] })).toThrow();
    expect(() => validateImportBatch({ items: [{ name: 'A', baseUnitName: 'Piece', sellingPriceMinor: 100, unitProfiles: [{ unitName: 'Box', level: 1, conversionToBaseMilli: -5, sellingPriceMinor: 100 }] }] })).toThrow();
    expect(() => validateProductImageUpload('image/bmp', VALID_PNG_B64)).toThrow();
    expect(() => validateProductImageUpload('image/png', 'bad!base64')).toThrow();
    expect(() => validateProductImageUpload('image/png', 'AAAAAAAAAAAAAAAAAAA=')).toThrow();

    // Discount, conversion unit, and D03 unitProfiles validation boundaries
    expect(() => validateRichProductInput(makeSimpleProduct(u1, { defaultDiscountType: 'BOGUS', defaultDiscountValue: 10 }))).toThrow();
    expect(() => validateRichProductInput(makeSimpleProduct(u1, { defaultDiscountType: 'FIXED_AMOUNT', defaultDiscountValue: null }))).toThrow();
    expect(() => validateRichProductInput(makeSimpleProduct(u1, { defaultDiscountType: 'PERCENTAGE', defaultDiscountValue: 10_001 }))).toThrow();
    expect(() => validateRichProductInput(makeSimpleProduct(u1, { conversionUnitId: u2, conversionFactorQty: null }))).toThrow();
    expect(() => validateRichProductInput(makeSimpleProduct(u1, { conversionUnitId: u1, conversionFactorQty: 1000 }))).toThrow();
    expect(() => validateRichProductInput({ ...makeSimpleProduct(u1), productType: 'INVALID_TYPE' })).toThrow();
    expect(() => validateRichProductInput(makeSimpleProduct(u1, { name: 123 }))).toThrow();
    expect(() => validateRichProductInput(makeSimpleProduct(u1, { name: '   ' }))).toThrow();
    expect(() => validateRichProductInput(makeSimpleProduct(u1, { offerEnabled: 'yes' }))).toThrow();
    expect(() => validateRichProductInput(makeSimpleProduct(u1, { brandId: 'not-ulid' }))).toThrow();
    expect(() => validateRichProductInput(makeSimpleProduct(u1, { sku: 999 }))).toThrow();
    expect(() => validateRichProductInput(makeSimpleProduct(u1, { sku: 'X'.repeat(201) }))).toThrow();
    expect(() => validateRichProductInput(makeSimpleProduct(u1, { offerStartDate: '2026-02-30' }))).toThrow();
    expect(() => validateAdjustmentCommand({ productId: u1, qtyDelta: 1000, reason: 'RECOUNT', note: 123 })).toThrow();
    expect(() => validateAdjustmentCommand({ productId: u1, qtyDelta: 1000, reason: 'RECOUNT', note: null, businessDate: '2026-02-30' })).toThrow();

    expect(() => validateUnitProfiles(['bad-item'], u1)).toThrow();
    expect(() => validateUnitProfiles([{ unitId: u1, level: 0, conversionToBaseMilli: 1000, sellingPriceMinor: 100, isDefaultSale: true, isDefaultPurchase: true, extra: 1 }], u1)).toThrow();
    expect(() => validateUnitProfiles([{ unitId: 'bad', level: 0, conversionToBaseMilli: 1000, sellingPriceMinor: 100, isDefaultSale: true, isDefaultPurchase: true }], u1)).toThrow();
    expect(() => validateUnitProfiles([{ unitId: u1, level: 1, conversionToBaseMilli: 1000, sellingPriceMinor: 100, isDefaultSale: true, isDefaultPurchase: true }], u1)).toThrow();
    expect(() => validateUnitProfiles([{ unitId: u1, level: 0, conversionToBaseMilli: 2000, sellingPriceMinor: 100, isDefaultSale: true, isDefaultPurchase: true }], u1)).toThrow();
    expect(() =>
      validateUnitProfiles(
        [
          { unitId: u1, level: 0, conversionToBaseMilli: 1000, sellingPriceMinor: 100, barcode: 'SAME-BC', isDefaultSale: true, isDefaultPurchase: true },
          { unitId: u2, level: 0, conversionToBaseMilli: 5000, sellingPriceMinor: 500, barcode: 'OTHER-BC', isDefaultSale: false, isDefaultPurchase: false },
        ],
        u1,
      ),
    ).toThrow();
    expect(() =>
      validateUnitProfiles(
        [
          { unitId: u1, level: 0, conversionToBaseMilli: 1000, sellingPriceMinor: 100, barcode: 'SAME-BC', isDefaultSale: true, isDefaultPurchase: true },
          { unitId: u2, level: 1, conversionToBaseMilli: 5000, sellingPriceMinor: 500, barcode: 'SAME-BC', isDefaultSale: false, isDefaultPurchase: false },
        ],
        u1,
      ),
    ).toThrow();
    expect(() =>
      validateUnitProfiles(
        [
          { unitId: u1, level: 0, conversionToBaseMilli: 1000, sellingPriceMinor: 100, isDefaultSale: true, isDefaultPurchase: true },
          { unitId: u2, level: 1, conversionToBaseMilli: 5000, sellingPriceMinor: 500, isDefaultSale: true, isDefaultPurchase: false },
        ],
        u1,
      ),
    ).toThrow();
    expect(() =>
      validateUnitProfiles(
        [
          { unitId: u1, level: 0, conversionToBaseMilli: 1000, sellingPriceMinor: 100, isDefaultSale: true, isDefaultPurchase: true },
          { unitId: u2, level: 1, conversionToBaseMilli: 5000, sellingPriceMinor: 500, isDefaultSale: false, isDefaultPurchase: true },
        ],
        u1,
      ),
    ).toThrow();
  });

  it('6. Product CRUD, simple PATCH, unit-profiles PUT, barcode idempotency, status & cursor pagination exhaustive matrix', async () => {
    const owner = await signupOwner('ProdCrudExh');
    const meta = await api<{ data: CatalogMetaDto }>('GET', '/api/v1/catalog/metadata-v1', owner.accessToken);
    const pcsId = meta.json.data.units.find((u) => u.name.toLowerCase().includes('piece'))!.id;
    const boxRes = await api<{ data: { units: Array<{ id: string; name: string }> } }>('POST', '/api/v1/catalog/units', owner.accessToken, { name: 'CartonBox' });
    const boxId = boxRes.json.data.units.find((u) => u.name === 'CartonBox')!.id;
    const packRes = await api<{ data: { units: Array<{ id: string; name: string }> } }>('POST', '/api/v1/catalog/units', owner.accessToken, { name: 'InnerPack' });
    const packId = packRes.json.data.units.find((u) => u.name === 'InnerPack')!.id;
    const brandRes = await api<{ data: { brands: Array<{ id: string; name: string }> } }>('POST', '/api/v1/catalog/brands', owner.accessToken, { name: 'PranExh' });
    const brandId = brandRes.json.data.brands.find((b) => b.name === 'PranExh')!.id;
    const catRes = await api<{ data: { categories: Array<{ id: string; name: string }> } }>('POST', '/api/v1/catalog/categories', owner.accessToken, { name: 'BeverageExh' });
    const catId = catRes.json.data.categories.find((c) => c.name === 'BeverageExh')!.id;

    // Invalid query ULIDs & limit bounds on GET /api/v1/products
    expect((await api<ApiErr>('GET', '/api/v1/products?brandId=bad', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v1/products?categoryId=bad', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v1/products?cursor=bad', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v1/products?limit=0', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', '/api/v1/products?limit=201', owner.accessToken)).status).toBe(400);

    // Invalid ULIDs & 404s on single-product read/write routes
    const ghostId = generateUlid();
    expect((await api<ApiErr>('GET', '/api/v1/products/bad-id', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', `/api/v1/products/${ghostId}`, owner.accessToken)).status).toBe(404);
    expect((await api<ApiErr>('GET', '/api/v1/products/bad-id/rich', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', `/api/v1/products/${ghostId}/rich`, owner.accessToken)).status).toBe(404);
    expect((await api<ApiErr>('GET', '/api/v1/products/bad-id/unit-profiles', owner.accessToken)).status).toBe(400);
    expect((await api<ApiErr>('GET', `/api/v1/products/${ghostId}/unit-profiles`, owner.accessToken)).status).toBe(404);
    expect((await api<ApiErr>('PATCH', '/api/v1/products/bad-id', owner.accessToken, { ...makeSimpleProduct(pcsId), version: 1 })).status).toBe(400);
    expect((await api<ApiErr>('PATCH', `/api/v1/products/${ghostId}`, owner.accessToken, makeSimpleProduct(pcsId))).status).toBe(400);
    expect((await api<ApiErr>('PATCH', `/api/v1/products/${ghostId}`, owner.accessToken, { ...makeSimpleProduct(pcsId), version: 1 })).status).toBe(404);
    expect((await api<ApiErr>('PATCH', '/api/v1/products/bad-id/rich', owner.accessToken, { ...makeSimpleProduct(pcsId), version: 1 })).status).toBe(400);
    expect((await api<ApiErr>('PATCH', `/api/v1/products/${ghostId}/rich`, owner.accessToken, makeSimpleProduct(pcsId))).status).toBe(400);
    expect((await api<ApiErr>('PATCH', `/api/v1/products/${ghostId}/rich`, owner.accessToken, { ...makeSimpleProduct(pcsId), version: 1 })).status).toBe(404);
    expect((await api<ApiErr>('POST', '/api/v1/products/bad-id/status', owner.accessToken, { status: 'INACTIVE' })).status).toBe(400);
    expect((await api<ApiErr>('POST', `/api/v1/products/${ghostId}/status`, owner.accessToken, { status: 'INACTIVE', extra: 1 })).status).toBe(400);
    expect((await api<ApiErr>('POST', `/api/v1/products/${ghostId}/status`, owner.accessToken, { status: 'BOGUS' })).status).toBe(400);
    expect((await api<ApiErr>('POST', `/api/v1/products/${ghostId}/status`, owner.accessToken, { status: 'INACTIVE' })).status).toBe(404);
    expect((await api<ApiErr>('POST', '/api/v1/products/bad-id/barcode', owner.accessToken, {})).status).toBe(400);
    expect((await api<ApiErr>('POST', `/api/v1/products/${ghostId}/barcode`, owner.accessToken, {})).status).toBe(404);
    expect((await api<ApiErr>('PUT', '/api/v1/products/bad-id/unit-profiles', owner.accessToken, { unitProfiles: [] })).status).toBe(400);
    expect((await api<ApiErr>('PUT', `/api/v1/products/${ghostId}/unit-profiles`, owner.accessToken, { unitProfiles: [{ unitId: pcsId, level: 0, conversionToBaseMilli: 1000, sellingPriceMinor: 100, purchasePriceMinor: 50, barcode: null, isDefaultSale: true, isDefaultPurchase: true }] })).status).toBe(404);

    // Invalid Idempotency-Key & nonexistent master refs on POST /api/v1/products + /products/rich
    expect((await api<ApiErr>('POST', '/api/v1/products', owner.accessToken, makeSimpleProduct(pcsId), { 'Idempotency-Key': 'not-ulid' })).status).toBe(400);
    expect((await api<ApiErr>('POST', '/api/v1/products/rich', owner.accessToken, makeSimpleProduct(pcsId), { 'Idempotency-Key': 'not-ulid' })).status).toBe(400);
    expect((await api<ApiErr>('POST', '/api/v1/products', owner.accessToken, makeSimpleProduct(generateUlid()), { 'Idempotency-Key': generateUlid() })).status).toBe(404);
    expect((await api<ApiErr>('POST', '/api/v1/products', owner.accessToken, makeSimpleProduct(pcsId, { brandId: generateUlid() }), { 'Idempotency-Key': generateUlid() })).status).toBe(404);
    expect((await api<ApiErr>('POST', '/api/v1/products', owner.accessToken, makeSimpleProduct(pcsId, { categoryId: generateUlid() }), { 'Idempotency-Key': generateUlid() })).status).toBe(404);

    // Create 2 products (including rich product with idempotent replay + mismatch 409)
    const richOp = generateUlid();
    const richPayload = {
      ...makeSimpleProduct(pcsId, {
        name: 'Juice 250ml',
        sku: 'JUI-250',
        barcode: '890999000111',
        brandId,
        categoryId: catId,
        conversionUnitId: boxId,
        conversionFactorQty: 12_000,
      }),
      unitProfiles: [
        { unitId: pcsId, level: 0, conversionToBaseMilli: 1000, sellingPriceMinor: 2500, purchasePriceMinor: 1800, barcode: '890999000111', isDefaultSale: true, isDefaultPurchase: false },
        { unitId: boxId, level: 1, conversionToBaseMilli: 12000, sellingPriceMinor: 28000, purchasePriceMinor: 20000, barcode: '890999000112', isDefaultSale: false, isDefaultPurchase: true },
      ],
    };
    const r1 = await api<{ data: { id: string; version: number } }>('POST', '/api/v1/products/rich', owner.accessToken, richPayload, { 'Idempotency-Key': richOp });
    expect(r1.status).toBe(201);
    const p1Id = r1.json.data.id;
    const r1Replay = await api<{ data: { id: string } }>('POST', '/api/v1/products/rich', owner.accessToken, richPayload, { 'Idempotency-Key': richOp });
    expect(r1Replay.status).toBe(201);
    expect(r1Replay.json.data.id).toBe(p1Id);
    const r1Mismatch = await api<ApiErr>('POST', '/api/v1/products/rich', owner.accessToken, { ...richPayload, name: 'Tampered' }, { 'Idempotency-Key': richOp });
    expect(r1Mismatch.status).toBe(409);

    // Second product for cursor pagination + duplicate barcode conflict against product & unit-profile barcode
    const p2Res = await api<{ data: { id: string; version: number } }>(
      'POST',
      '/api/v1/products',
      owner.accessToken,
      makeSimpleProduct(pcsId, { name: 'Water 500ml', sku: 'WAT-500', barcode: null }),
      { 'Idempotency-Key': generateUlid() },
    );
    expect(p2Res.status).toBe(201);
    const p2Id = p2Res.json.data.id;

    // Duplicate barcode collision against p1's base barcode & box unit-profile barcode -> 409
    expect(
      (await api<ApiErr>('POST', '/api/v1/products', owner.accessToken, makeSimpleProduct(pcsId, { barcode: '890999000111' }), { 'Idempotency-Key': generateUlid() })).status,
    ).toBe(409);
    expect(
      (await api<ApiErr>('POST', '/api/v1/products', owner.accessToken, makeSimpleProduct(pcsId, { barcode: '890999000112' }), { 'Idempotency-Key': generateUlid() })).status,
    ).toBe(409);

    // Cursor pagination across products (limit=1 -> page 2 via cursor)
    const prodPage1 = await api<{ data: Array<{ id: string }>; page: { nextCursor: string | null } }>(
      'GET',
      '/api/v1/products?limit=1',
      owner.accessToken,
    );
    expect(prodPage1.status).toBe(200);
    expect(prodPage1.json.page.nextCursor).toBeTruthy();
    const prodPage2 = await api<{ data: Array<{ id: string }> }>(
      'GET',
      `/api/v1/products?limit=1&cursor=${prodPage1.json.page.nextCursor}`,
      owner.accessToken,
    );
    expect(prodPage2.status).toBe(200);
    expect(prodPage2.json.data.length).toBe(1);
    expect(prodPage2.json.data[0].id).not.toBe(prodPage1.json.data[0].id);

    // Barcode generation on p2 -> generates once, second call returns existing barcode idempotently
    const bc1 = await api<{ data: { barcode: string } }>('POST', `/api/v1/products/${p2Id}/barcode`, owner.accessToken, {});
    expect(bc1.status).toBe(200);
    const bc2 = await api<{ data: { barcode: string } }>('POST', `/api/v1/products/${p2Id}/barcode`, owner.accessToken, {});
    expect(bc2.status).toBe(200);
    expect(bc2.json.data.barcode).toBe(bc1.json.data.barcode);

    // Archive brand & category referenced by p1 -> p1 can still be edited preserving its archived brand/category!
    await api('POST', `/api/v1/catalog/brands/${brandId}/remove`, owner.accessToken, {});
    await api('POST', `/api/v1/catalog/categories/${catId}/remove`, owner.accessToken, {});
    const editWithArchived = await api<{ data: { version: number } }>(
      'PATCH',
      `/api/v1/products/${p1Id}`,
      owner.accessToken,
      {
        ...makeSimpleProduct(pcsId, {
          name: 'Juice 250ml Updated',
          sku: 'JUI-250',
          barcode: '890999000111',
          brandId,
          categoryId: catId,
          conversionUnitId: boxId,
          conversionFactorQty: 12_000,
        }),
        version: r1.json.data.version,
      },
    );
    expect(editWithArchived.status).toBe(200);

    // PUT /api/v1/products/:id/unit-profiles: stale expectedVersion -> 409, and non-cost-viewer RBAC guards
    const staleUp = await api<ApiErr>('PUT', `/api/v1/products/${p1Id}/unit-profiles`, owner.accessToken, {
      expectedVersion: 99,
      unitProfiles: [
        { unitId: pcsId, level: 0, conversionToBaseMilli: 1000, sellingPriceMinor: 2500, purchasePriceMinor: 1800, barcode: '890999000111', isDefaultSale: true, isDefaultPurchase: true },
      ],
    });
    expect(staleUp.status).toBe(409);

    const noCostRole = await api<{ data: { id: string } }>('POST', '/api/v1/roles', owner.accessToken, {
      name: 'NoCostUnitMgr',
      permissions: ['catalog.product.view', 'catalog.product.manage'],
    });
    const ncPhone = nextPhone();
    await api('POST', '/api/v1/users', owner.accessToken, {
      displayName: 'NoCost Mgr',
      phone: ncPhone,
      password: 'NoCostPass#1',
      roleId: noCostRole.json.data.id,
    });
    const ncLogin = await api<{ data: { accessToken: string } }>('POST', '/api/v1/auth/login', undefined, {
      identifier: ncPhone,
      password: 'NoCostPass#1',
    });
    const ncToken = ncLogin.json.data.accessToken;

    // Non-cost-viewer trying to change purchasePriceMinor on simple PATCH -> 403
    expect(
      (await api<ApiErr>('PATCH', `/api/v1/products/${p1Id}`, ncToken, {
        ...makeSimpleProduct(pcsId, { name: 'Juice', sku: 'JUI-250', barcode: '890999000111', brandId, categoryId: catId, purchasePriceMinor: 9999 }),
        version: editWithArchived.json.data.version,
      })).status,
    ).toBe(403);

    // Non-cost-viewer trying to add a brand-new unit profile (packId) with non-zero purchasePriceMinor -> 403
    expect(
      (await api<ApiErr>('PUT', `/api/v1/products/${p1Id}/unit-profiles`, ncToken, {
        expectedVersion: editWithArchived.json.data.version,
        unitProfiles: [
          { unitId: pcsId, level: 0, conversionToBaseMilli: 1000, sellingPriceMinor: 2500, purchasePriceMinor: 1800, barcode: '890999000111', isDefaultSale: true, isDefaultPurchase: false },
          { unitId: packId, level: 1, conversionToBaseMilli: 6000, sellingPriceMinor: 14000, purchasePriceMinor: 10000, barcode: null, isDefaultSale: false, isDefaultPurchase: true },
        ],
      })).status,
    ).toBe(403);

    // Non-cost-viewer trying to alter base unit profile purchasePriceMinor -> 403
    expect(
      (await api<ApiErr>('PUT', `/api/v1/products/${p1Id}/unit-profiles`, ncToken, {
        expectedVersion: editWithArchived.json.data.version,
        unitProfiles: [
          { unitId: pcsId, level: 0, conversionToBaseMilli: 1000, sellingPriceMinor: 2500, purchasePriceMinor: 7777, barcode: '890999000111', isDefaultSale: true, isDefaultPurchase: true },
        ],
      })).status,
    ).toBe(403);
  });
});
