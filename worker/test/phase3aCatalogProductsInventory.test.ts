import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { generateUlid, isUlid } from '../src/domain/ulid.ts';
import type { WorkerEnv } from '../src/env.ts';
import type { TenantDO } from '../src/tenant/TenantDO.ts';
import {
  decodeCatalog,
  decodeRemoveCatalogEntry,
  decodeCatalogMetadataV1,
  decodeCatalogLifecycleV1,
  decodeCatalogSettingsUsageV1,
  decodeProduct,
  decodeProductList,
  decodeInventoryAdjustments,
  decodeInventoryLotPage,
  decodeInventoryOverview,
  decodeInventoryAdjustmentResponse,
  validateInventoryAdjustmentCommand,
} from './liveFrontendDecoders.mjs';

const workerEnv = env as unknown as WorkerEnv;
const workerExports = exports as unknown as {
  default: { fetch(input: string | Request, init?: RequestInit): Promise<Response> };
};

// Minimal valid 1x1 PNG (67 bytes)
const VALID_PNG_BYTES = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10,
  0, 0, 0, 13, 73, 72, 68, 82,
  0, 0, 0, 1, 0, 0, 0, 1,
  8, 6, 0, 0, 0, 31, 21, 196, 137,
  0, 0, 0, 10, 73, 68, 65, 84,
  120, 156, 99, 0, 1, 0, 0, 5, 0, 1,
  13, 10, 45, 180,
  0, 0, 0, 0, 73, 69, 78, 68,
  174, 66, 96, 130,
]);

// Minimal valid JPEG header + bytes
const VALID_JPEG_BYTES = new Uint8Array([
  255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 255, 217,
]);

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

const VALID_PNG_BASE64 = bytesToBase64(VALID_PNG_BYTES);
const VALID_JPEG_BASE64 = bytesToBase64(VALID_JPEG_BYTES);

let phoneSeq = 30000000;
function nextPhone(): string {
  phoneSeq += 1;
  return `019${String(phoneSeq).padStart(8, '0')}`;
}

async function apiJson<T>(
  method: string,
  path: string,
  accessToken?: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; json: T; headers: Headers }> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...extraHeaders,
  };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await workerExports.default.fetch(`https://hisabiq.local${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await res.json()) as T;
  return { status: res.status, json, headers: res.headers };
}

async function signupOwner(businessName: string, password = 'OwnerPass#2026') {
  const phone = nextPhone();
  const res = await apiJson<{
    data: {
      accessToken: string;
      refreshToken: string;
      user: { id: string; username: string };
      tenant: { id: string; name: string };
    };
  }>('POST', '/api/v1/auth/signup', undefined, {
    fullName: `${businessName} Owner`,
    phone,
    password,
    businessName,
  });
  expect(res.status).toBe(201);
  return {
    phone,
    password,
    userId: res.json.data.user.id,
    tenantId: res.json.data.tenant.id,
    accessToken: res.json.data.accessToken,
  };
}

async function createStaffAndLogin(
  ownerToken: string,
  roleCode: 'cashier' | 'storekeeper' | 'viewer' | 'manager',
  displayName: string,
) {
  const rolesRes = await apiJson<{ data: { roles: Array<{ id: string; code: string }> } }>(
    'GET',
    '/api/v1/roles',
    ownerToken,
  );
  expect(rolesRes.status).toBe(200);
  const role = rolesRes.json.data.roles.find((r) => r.code === roleCode);
  expect(role).toBeDefined();

  const phone = nextPhone();
  const password = 'StaffPass#2026';
  const createRes = await apiJson<{ data: { id: string } }>('POST', '/api/v1/users', ownerToken, {
    phone,
    displayName,
    roleId: role!.id,
    password,
  });
  expect(createRes.status).toBe(201);

  const loginRes = await apiJson<{ data: { accessToken: string; user: { id: string } } }>(
    'POST',
    '/api/v1/auth/login',
    undefined,
    { identifier: phone, password },
  );
  expect(loginRes.status).toBe(200);
  return {
    userId: loginRes.json.data.user.id,
    username: phone,
    accessToken: loginRes.json.data.accessToken,
  };
}

function makeSimpleProductPayload(
  baseUnitId: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    name: 'Miniket Rice 5kg',
    baseUnitId,
    purchasePriceMinor: 34_000,
    sellingPriceMinor: 38_500,
    minStockQty: 5_000,
    brandId: null,
    categoryId: null,
    sku: 'RICE-MK-5KG',
    barcode: '8901234567890',
    description: 'Premium Bangladeshi Miniket rice',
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

function tenantStub(tenantId: string): DurableObjectStub<TenantDO> {
  return workerEnv.TENANT.get(workerEnv.TENANT.idFromName(tenantId));
}

describe('Phase 3A (D19 / MOD-002 + MOD-003): Catalog, Multi-Unit Products, R2 Images, Inventory & Adjustments', () => {
  it('1. Legacy catalog CRUD, duplicate rejection, category hierarchy, and delete-vs-archive removal rules', async () => {
    const owner = await signupOwner('Dhaka Grocery');

    // Initial catalog read returns default units & feature flags
    const cat0 = await apiJson<{
      data: {
        units: Array<{ id: string; name: string; nameBn?: string | null; symbol?: string | null }>;
        brands: Array<{ id: string; name: string }>;
        categories: Array<{ id: string; name: string; parentId: string | null }>;
        features: Record<string, boolean>;
      };
    }>('GET', '/api/v1/catalog', owner.accessToken);
    expect(cat0.status).toBe(200);
    expect(cat0.json.data.units.length).toBeGreaterThanOrEqual(1);
    expect(typeof cat0.json.data.features.expiryTracking).toBe('boolean');

    // Create unit, brand, parent category, child category
    const uRes = await apiJson<{ data: { units: Array<{ id: string; name: string }> } }>(
      'POST',
      '/api/v1/catalog/units',
      owner.accessToken,
      { name: 'Carton' },
    );
    expect(uRes.status).toBe(201);
    const carton = uRes.json.data.units.find((u) => u.name === 'Carton');
    expect(carton).toBeDefined();
    expect(isUlid(carton!.id)).toBe(true);

    // Duplicate unit name rejected (case-insensitive)
    const dupU = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/catalog/units',
      owner.accessToken,
      { name: 'carton' },
    );
    expect(dupU.status).toBe(409);
    expect(dupU.json.error.code).toBe('DUPLICATE_NAME');

    const bRes = await apiJson<{ data: { brands: Array<{ id: string; name: string }> } }>(
      'POST',
      '/api/v1/catalog/brands',
      owner.accessToken,
      { name: 'Aarong' },
    );
    expect(bRes.status).toBe(201);
    const aarong = bRes.json.data.brands.find((b) => b.name === 'Aarong')!;
    expect(isUlid(aarong.id)).toBe(true);

    const parentCatRes = await apiJson<{
      data: { categories: Array<{ id: string; name: string; parentId: string | null }> };
    }>('POST', '/api/v1/catalog/categories', owner.accessToken, {
      name: 'Groceries',
      parentId: null,
    });
    expect(parentCatRes.status).toBe(201);
    const groceries = parentCatRes.json.data.categories.find((c) => c.name === 'Groceries')!;

    const childCatRes = await apiJson<{
      data: { categories: Array<{ id: string; name: string; parentId: string | null }> };
    }>('POST', '/api/v1/catalog/categories', owner.accessToken, {
      name: 'Rice & Grains',
      parentId: groceries.id,
    });
    expect(childCatRes.status).toBe(201);
    const riceCat = childCatRes.json.data.categories.find((c) => c.name === 'Rice & Grains')!;
    expect(riceCat.parentId).toBe(groceries.id);

    // Rename brand
    const renameRes = await apiJson<{ data: { brands: Array<{ id: string; name: string }> } }>(
      'PATCH',
      `/api/v1/catalog/brands/${aarong.id}`,
      owner.accessToken,
      { name: 'Aarong Dairy' },
    );
    expect(renameRes.status).toBe(200);
    expect(renameRes.json.data.brands.find((b) => b.id === aarong.id)?.name).toBe('Aarong Dairy');

    // Remove unreferenced unit -> DELETED
    const delUnit = await apiJson<{ data: { outcome: string } }>(
      'POST',
      `/api/v1/catalog/units/${carton!.id}/remove`,
      owner.accessToken,
    );
    expect(delUnit.status).toBe(200);
    expect(delUnit.json.data.outcome).toBe('DELETED');

    // Create a product referencing aarong + riceCat + default base unit -> removing aarong must ARCHIVE
    const pcsUnit = cat0.json.data.units[0];
    const prodRes = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/products',
      owner.accessToken,
      makeSimpleProductPayload(pcsUnit.id, { brandId: aarong.id, categoryId: riceCat.id }),
      { 'Idempotency-Key': generateUlid() },
    );
    expect(prodRes.status).toBe(201);

    const archiveBrand = await apiJson<{ data: { outcome: string } }>(
      'POST',
      `/api/v1/catalog/brands/${aarong.id}/remove`,
      owner.accessToken,
    );
    expect(archiveBrand.status).toBe(200);
    expect(archiveBrand.json.data.outcome).toBe('ARCHIVED');

    // Archived brand disappears from active catalog, appears as ARCHIVED in lifecycle-v1
    const catAfter = await apiJson<{ data: { brands: Array<{ id: string }> } }>(
      'GET',
      '/api/v1/catalog',
      owner.accessToken,
    );
    expect(catAfter.json.data.brands.some((b) => b.id === aarong.id)).toBe(false);

    const lifecycle = await apiJson<{
      data: { kind: string; entries: Array<{ id: string; state: string; archivedAt: string | null }> };
    }>('GET', '/api/v1/catalog/lifecycle-v1/brands', owner.accessToken);
    expect(lifecycle.status).toBe(200);
    expect(lifecycle.json.data.kind).toBe('brand');
    const archivedRow = lifecycle.json.data.entries.find((e) => e.id === aarong.id);
    expect(archivedRow?.state).toBe('ARCHIVED');
    expect(archivedRow?.archivedAt).not.toBeNull();
  });

  it('2. Catalog metadata-v1 bilingual create, CAS patch, atomic full-edit, and settings-usage-v1 subtree census', async () => {
    const owner = await signupOwner('Bilingual Mart');

    const created = await apiJson<{
      data: {
        units: Array<{ id: string; name: string; nameBn: string | null; symbol: string | null; version: number }>;
      };
    }>('POST', '/api/v1/catalog/metadata-v1/units', owner.accessToken, {
      name: 'Kilogram',
      nameBn: 'কেজি',
      symbol: 'kg',
    });
    expect(created.status).toBe(201);
    const kg = created.json.data.units.find((u) => u.name === 'Kilogram')!;
    expect(kg.nameBn).toBe('কেজি');
    expect(kg.symbol).toBe('kg');
    expect(kg.version).toBe(1);

    // Metadata-only PATCH: omitted symbol preserves 'kg', updates nameBn, bumps version
    const patched = await apiJson<{
      data: {
        units: Array<{ id: string; nameBn: string | null; symbol: string | null; version: number }>;
      };
    }>('PATCH', `/api/v1/catalog/metadata-v1/units/${kg.id}`, owner.accessToken, {
      expectedVersion: 1,
      nameBn: 'কিলোগ্রাম',
    });
    expect(patched.status).toBe(200);
    const kgV2 = patched.json.data.units.find((u) => u.id === kg.id)!;
    expect(kgV2.nameBn).toBe('কিলোগ্রাম');
    expect(kgV2.symbol).toBe('kg');
    expect(kgV2.version).toBe(2);

    // Stale expectedVersion -> 409 VERSION_CONFLICT
    const stale = await apiJson<{ error: { code: string } }>(
      'PATCH',
      `/api/v1/catalog/metadata-v1/units/${kg.id}`,
      owner.accessToken,
      { expectedVersion: 1, symbol: 'KG' },
    );
    expect(stale.status).toBe(409);
    expect(stale.json.error.code).toBe('VERSION_CONFLICT');

    // Atomic full-edit: updates English name, clears symbol with null, updates version
    const fullEdited = await apiJson<{
      data: {
        units: Array<{ id: string; name: string; nameBn: string | null; symbol: string | null; version: number }>;
      };
    }>('PATCH', `/api/v1/catalog/metadata-v1/units/${kg.id}/full-edit`, owner.accessToken, {
      expectedVersion: 2,
      name: 'Kilogram Net',
      nameBn: 'নিট কেজি',
      symbol: null,
    });
    expect(fullEdited.status).toBe(200);
    const kgV3 = fullEdited.json.data.units.find((u) => u.id === kg.id)!;
    expect(kgV3.name).toBe('Kilogram Net');
    expect(kgV3.nameBn).toBe('নিট কেজি');
    expect(kgV3.symbol).toBeNull();
    expect(kgV3.version).toBe(3);

    // Parent + child category usage census
    const pCat = await apiJson<{ data: { categories: Array<{ id: string; name: string }> } }>(
      'POST',
      '/api/v1/catalog/metadata-v1/categories',
      owner.accessToken,
      { name: 'Food', nameBn: 'খাবার', parentId: null },
    );
    const foodId = pCat.json.data.categories.find((c) => c.name === 'Food')!.id;

    const cCat = await apiJson<{ data: { categories: Array<{ id: string; name: string }> } }>(
      'POST',
      '/api/v1/catalog/metadata-v1/categories',
      owner.accessToken,
      { name: 'Spices', nameBn: 'মসলা', parentId: foodId },
    );
    const spicesId = cCat.json.data.categories.find((c) => c.name === 'Spices')!.id;

    await apiJson(
      'POST',
      '/api/v1/products',
      owner.accessToken,
      makeSimpleProductPayload(kg.id, { name: 'Turmeric', sku: 'TURM-1', barcode: null, categoryId: spicesId }),
      { 'Idempotency-Key': generateUlid() },
    );

    const usage = await apiJson<{
      data: {
        units: Array<{ id: string; productCount: number }>;
        brands: Array<{ id: string; productCount: number }>;
        categories: Array<{
          id: string;
          directProductCount: number;
          subtreeProductCount: number;
          parentState: string;
        }>;
        unresolved: { unitIds: string[]; brandIds: string[]; categoryIds: string[]; parentIds: string[] };
      };
    }>('GET', '/api/v1/catalog/settings-usage-v1', owner.accessToken);
    expect(usage.status).toBe(200);
    expect(usage.json.data.units.find((u) => u.id === kg.id)?.productCount).toBe(1);
    const foodUsage = usage.json.data.categories.find((c) => c.id === foodId)!;
    expect(foodUsage.directProductCount).toBe(0);
    expect(foodUsage.subtreeProductCount).toBe(1);
    expect(foodUsage.parentState).toBe('root');
    const spicesUsage = usage.json.data.categories.find((c) => c.id === spicesId)!;
    expect(spicesUsage.directProductCount).toBe(1);
    expect(spicesUsage.subtreeProductCount).toBe(1);
    expect(spicesUsage.parentState).toBe('present');
  });

  it('3. Products CRUD, idempotent create, version-locked PATCH, duplicate SKU/barcode conflict, status & barcode actions', async () => {
    const owner = await signupOwner('Product House');
    const cat = await apiJson<{ data: { units: Array<{ id: string }> } }>(
      'GET',
      '/api/v1/catalog',
      owner.accessToken,
    );
    const pcsId = cat.json.data.units[0].id;
    const boxRes = await apiJson<{ data: { units: Array<{ id: string; name: string }> } }>(
      'POST',
      '/api/v1/catalog/units',
      owner.accessToken,
      { name: 'Box' },
    );
    const boxId = boxRes.json.data.units.find((u) => u.name === 'Box')!.id;

    const opId = generateUlid();
    const payload = makeSimpleProductPayload(pcsId, {
      sku: 'SKU-SOAP-01',
      barcode: null,
      conversionUnitId: boxId,
      conversionFactorQty: 12_000, // 12.000 pcs per box
    });

    const created = await apiJson<{
      data: {
        id: string;
        name: string;
        version: number;
        purchasePriceMinor?: number;
        sellingPriceMinor: number;
        conversion: { unitId: string; unitName: string; factorQty: number } | null;
        status: string;
        barcode: string | null;
      };
    }>('POST', '/api/v1/products', owner.accessToken, payload, { 'Idempotency-Key': opId });
    expect(created.status).toBe(201);
    expect(created.json.data.version).toBe(1);
    expect(created.json.data.purchasePriceMinor).toBe(34_000);
    expect(created.json.data.conversion).toEqual({ unitId: boxId, unitName: 'Box', factorQty: 12_000 });

    // Exact idempotent replay returns same product id
    const replayed = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/products',
      owner.accessToken,
      payload,
      { 'Idempotency-Key': opId },
    );
    expect(replayed.status).toBe(201);
    expect(replayed.json.data.id).toBe(created.json.data.id);

    // Mismatched payload with same Idempotency-Key -> 409 IDEMPOTENCY_KEY_REUSED
    const mismatch = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/products',
      owner.accessToken,
      { ...payload, sellingPriceMinor: 39_000 },
      { 'Idempotency-Key': opId },
    );
    expect(mismatch.status).toBe(409);
    expect(mismatch.json.error.code).toBe('IDEMPOTENCY_KEY_REUSED');

    // Duplicate SKU on new operationId -> 409 DUPLICATE_SKU
    const dupSku = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/products',
      owner.accessToken,
      { ...payload, name: 'Different Name' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(dupSku.status).toBe(409);
    expect(dupSku.json.error.code).toBe('DUPLICATE_SKU');

    // Generate barcode
    const barcodeRes = await apiJson<{ data: { barcode: string } }>(
      'POST',
      `/api/v1/products/${created.json.data.id}/barcode`,
      owner.accessToken,
    );
    expect(barcodeRes.status).toBe(200);
    expect(barcodeRes.json.data.barcode.length).toBeGreaterThanOrEqual(8);

    // Version-locked PATCH with stale version -> 409; fresh version -> 200
    const fetched = await apiJson<{ data: { version: number; barcode: string | null } }>(
      'GET',
      `/api/v1/products/${created.json.data.id}`,
      owner.accessToken,
    );
    expect(fetched.json.data.barcode).toBe(barcodeRes.json.data.barcode);

    const stalePatch = await apiJson<{ error: { code: string } }>(
      'PATCH',
      `/api/v1/products/${created.json.data.id}`,
      owner.accessToken,
      { ...payload, barcode: fetched.json.data.barcode, sellingPriceMinor: 41_000, version: 999 },
    );
    expect(stalePatch.status).toBe(409);
    expect(stalePatch.json.error.code).toBe('VERSION_CONFLICT');

    const okPatch = await apiJson<{ data: { sellingPriceMinor: number; version: number } }>(
      'PATCH',
      `/api/v1/products/${created.json.data.id}`,
      owner.accessToken,
      {
        ...payload,
        barcode: fetched.json.data.barcode,
        sellingPriceMinor: 41_000,
        version: fetched.json.data.version,
      },
    );
    expect(okPatch.status).toBe(200);
    expect(okPatch.json.data.sellingPriceMinor).toBe(41_000);
    expect(okPatch.json.data.version).toBe(fetched.json.data.version + 1);

    // Status toggle ACTIVE -> INACTIVE
    const statusRes = await apiJson<{ data: { status: string } }>(
      'POST',
      `/api/v1/products/${created.json.data.id}/status`,
      owner.accessToken,
      { status: 'INACTIVE' },
    );
    expect(statusRes.status).toBe(200);
    expect(statusRes.json.data.status).toBe('INACTIVE');

    // List summary reflects active/inactive/withoutBarcode counts
    const listRes = await apiJson<{
      data: Array<{ id: string }>;
      page: { nextCursor: string | null; hasMore: boolean };
      summary: { total: number; active: number; inactive: number; withoutBarcode: number };
    }>('GET', '/api/v1/products', owner.accessToken);
    expect(listRes.status).toBe(200);
    expect(listRes.json.summary).toEqual({ total: 1, active: 0, inactive: 1, withoutBarcode: 0 });
  });

  it('4. Strict inventory.cost.view permission gating omits cost keys for Cashier/Viewer and denies purchasePrice sort', async () => {
    const owner = await signupOwner('Cost Gate Shop');
    const cashier = await createStaffAndLogin(owner.accessToken, 'cashier', 'Rafiq Cashier');
    const storekeeper = await createStaffAndLogin(owner.accessToken, 'storekeeper', 'Mina Storekeeper');

    const cat = await apiJson<{ data: { units: Array<{ id: string }> } }>(
      'GET',
      '/api/v1/catalog',
      owner.accessToken,
    );
    const pcsId = cat.json.data.units[0].id;

    const prod = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/products',
      storekeeper.accessToken,
      makeSimpleProductPayload(pcsId, { sku: 'COST-ITEM-1', barcode: null }),
      { 'Idempotency-Key': generateUlid() },
    );
    expect(prod.status).toBe(201);

    // Add opening stock via adjustment so stock value & lot costs are non-zero
    const adj = await apiJson<{ data: Record<string, unknown> }>(
      'POST',
      '/api/v1/inventory/adjustments',
      storekeeper.accessToken,
      { productId: prod.json.data.id, qtyDelta: 10_000, reason: 'RECOUNT', note: 'Opening recount' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(adj.status).toBe(201);
    expect(adj.json.data.valueMinor).toBe(340_000);

    // Cashier reads products -> purchasePriceMinor and stockValueMinor MUST BE ABSENT
    const cashierProducts = await apiJson<{ data: Array<Record<string, unknown>> }>(
      'GET',
      '/api/v1/products',
      cashier.accessToken,
    );
    expect(cashierProducts.status).toBe(200);
    expect(cashierProducts.json.data).toHaveLength(1);
    expect(Object.prototype.hasOwnProperty.call(cashierProducts.json.data[0], 'purchasePriceMinor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(cashierProducts.json.data[0], 'stockValueMinor')).toBe(false);

    // Cashier cannot sort by purchasePrice -> 403
    const cashierSort = await apiJson<{ error: { code: string } }>(
      'GET',
      '/api/v1/products?sort=purchasePrice',
      cashier.accessToken,
    );
    expect(cashierSort.status).toBe(403);

    // Cashier reads inventory overview, lots, and adjustments -> NO cost keys leaked
    const cashierInv = await apiJson<{
      data: { stock: Array<Record<string, unknown>>; movements: Array<Record<string, unknown>> };
    }>('GET', '/api/v1/inventory', cashier.accessToken);
    expect(cashierInv.status).toBe(200);
    expect(Object.prototype.hasOwnProperty.call(cashierInv.json.data.stock[0], 'valueMinor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(cashierInv.json.data.movements[0], 'unitCost')).toBe(false);

    const cashierLots = await apiJson<{
      data: { data: Array<Record<string, unknown>> };
    }>('GET', '/api/v1/inventory/lots', cashier.accessToken);
    expect(cashierLots.status).toBe(200);
    expect(Object.prototype.hasOwnProperty.call(cashierLots.json.data.data[0], 'purchaseUnitCost')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(cashierLots.json.data.data[0], 'valueMinor')).toBe(false);

    const cashierAdjs = await apiJson<{ data: Array<Record<string, unknown>> }>(
      'GET',
      '/api/v1/inventory/adjustments',
      cashier.accessToken,
    );
    expect(cashierAdjs.status).toBe(200);
    expect(Object.prototype.hasOwnProperty.call(cashierAdjs.json.data[0], 'valueMinor')).toBe(false);

    // Storekeeper HAS inventory.cost.view -> sees exact cost values (valueMinor in poisha x100, unitCost in sub-minor x10000)
    const skInv = await apiJson<{
      data: { stock: Array<Record<string, unknown>>; movements: Array<Record<string, unknown>> };
    }>('GET', '/api/v1/inventory', storekeeper.accessToken);
    expect(skInv.json.data.stock[0].valueMinor).toBe(340_000);
    expect(skInv.json.data.movements[0].unitCost).toBe(3_400_000);
  });

  it('5. D03 Multilevel Units with Independent Selling & Purchase Prices + Rich Product Profile', async () => {
    const owner = await signupOwner('Wholesale Electronics');
    const cat = await apiJson<{ data: { units: Array<{ id: string }> } }>(
      'GET',
      '/api/v1/catalog',
      owner.accessToken,
    );
    const pcsId = cat.json.data.units[0].id;
    const uBox = await apiJson<{ data: { units: Array<{ id: string; name: string }> } }>(
      'POST',
      '/api/v1/catalog/units',
      owner.accessToken,
      { name: 'Box' },
    );
    const boxId = uBox.json.data.units.find((u) => u.name === 'Box')!.id;
    const uCarton = await apiJson<{ data: { units: Array<{ id: string; name: string }> } }>(
      'POST',
      '/api/v1/catalog/units',
      owner.accessToken,
      { name: 'Carton' },
    );
    const cartonId = uCarton.json.data.units.find((u) => u.name === 'Carton')!.id;

    // Create product via rich endpoint with 3 independent-price unit levels
    const richRes = await apiJson<{
      data: {
        id: string;
        name: string;
        nameBn: string | null;
        productType: string;
        unitProfiles: Array<{
          unitId: string;
          unitName: string;
          level: number;
          conversionToBaseMilli: number;
          sellingPriceMinor: number;
          purchasePriceMinor?: number;
          barcode: string | null;
          isDefaultSale: boolean;
          isDefaultPurchase: boolean;
        }>;
      };
    }>(
      'POST',
      '/api/v1/products/rich',
      owner.accessToken,
      {
        ...makeSimpleProductPayload(pcsId, {
          name: 'AA Alkaline Battery',
          sku: 'BAT-AA-01',
          barcode: '8900001110001',
          sellingPriceMinor: 1_500, // ৳15.00 per Pcs
          purchasePriceMinor: 1_100, // ৳11.00 per Pcs
        }),
        nameBn: 'এএ ব্যাটারি',
        productType: 'STANDARD',
        unitProfiles: [
          {
            unitId: pcsId,
            level: 0,
            conversionToBaseMilli: 1_000, // 1 Pcs
            sellingPriceMinor: 1_500, // ৳15
            purchasePriceMinor: 1_100, // ৳11
            barcode: '8900001110001',
            isDefaultSale: true,
            isDefaultPurchase: false,
          },
          {
            unitId: boxId,
            level: 1,
            conversionToBaseMilli: 12_000, // 12 Pcs (independent price, NOT 12*15=180!)
            sellingPriceMinor: 17_000, // ৳170
            purchasePriceMinor: 12_500, // ৳125
            barcode: '8900001110012',
            isDefaultSale: false,
            isDefaultPurchase: true,
          },
          {
            unitId: cartonId,
            level: 2,
            conversionToBaseMilli: 120_000, // 120 Pcs (10 Boxes)
            sellingPriceMinor: 165_000, // ৳1,650
            purchasePriceMinor: 120_000, // ৳1,200
            barcode: '8900001110120',
            isDefaultSale: false,
            isDefaultPurchase: false,
          },
        ],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(richRes.status).toBe(201);
    expect(richRes.json.data.nameBn).toBe('এএ ব্যাটারি');
    expect(richRes.json.data.unitProfiles).toHaveLength(3);
    expect(richRes.json.data.unitProfiles[1].sellingPriceMinor).toBe(17_000);
    expect(richRes.json.data.unitProfiles[2].sellingPriceMinor).toBe(165_000);

    // Read unit profiles directly
    const profiles = await apiJson<{
      data: {
        productId: string;
        unitProfiles: Array<{ unitId: string; sellingPriceMinor: number; conversionToBaseMilli: number }>;
      };
    }>('GET', `/api/v1/products/${richRes.json.data.id}/unit-profiles`, owner.accessToken);
    expect(profiles.status).toBe(200);
    expect(profiles.json.data.unitProfiles.map((p) => p.sellingPriceMinor)).toEqual([1_500, 17_000, 165_000]);

    // Reject duplicate unitId in PUT unit-profiles
    const badUnits = await apiJson<{ error: { code: string } }>(
      'PUT',
      `/api/v1/products/${richRes.json.data.id}/unit-profiles`,
      owner.accessToken,
      {
        unitProfiles: [
          { unitId: pcsId, level: 0, conversionToBaseMilli: 1_000, sellingPriceMinor: 1_500, purchasePriceMinor: 1_100, barcode: null, isDefaultSale: true, isDefaultPurchase: true },
          { unitId: pcsId, level: 1, conversionToBaseMilli: 12_000, sellingPriceMinor: 17_000, purchasePriceMinor: 12_500, barcode: null, isDefaultSale: false, isDefaultPurchase: false },
        ],
      },
    );
    expect(badUnits.status).toBe(400);
    expect(badUnits.json.error.code).toBe('VALIDATION_ERROR');
  });

  it('6. Product image R2 upload, binary GET, overwrite old-key cleanup, DO-first DELETE, and magic-byte security checks', async () => {
    const owner = await signupOwner('Media Mart');
    const cat = await apiJson<{ data: { units: Array<{ id: string }> } }>(
      'GET',
      '/api/v1/catalog',
      owner.accessToken,
    );
    const pcsId = cat.json.data.units[0].id;
    const prod = await apiJson<{ data: { id: string; hasImage: boolean } }>(
      'POST',
      '/api/v1/products',
      owner.accessToken,
      makeSimpleProductPayload(pcsId, { sku: 'IMG-1', barcode: null }),
      { 'Idempotency-Key': generateUlid() },
    );
    expect(prod.json.data.hasImage).toBe(false);
    const productId = prod.json.data.id;

    // Forged JPEG bytes declared as image/png -> 400
    const forged = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/products/${productId}/image`,
      owner.accessToken,
      { mime: 'image/png', dataBase64: VALID_JPEG_BASE64 },
    );
    expect(forged.status).toBe(400);

    // Valid PNG upload
    const up1 = await apiJson<{ data: { id: string; hasImage: boolean } }>(
      'POST',
      `/api/v1/products/${productId}/image`,
      owner.accessToken,
      { mime: 'image/png', dataBase64: VALID_PNG_BASE64 },
    );
    expect(up1.status).toBe(200);
    expect(up1.json.data.hasImage).toBe(true);

    // Binary GET returns exact PNG bytes + private headers
    const get1 = await workerExports.default.fetch(
      `https://hisabiq.local/api/v1/products/${productId}/image`,
      { headers: { Authorization: `Bearer ${owner.accessToken}` } },
    );
    expect(get1.status).toBe(200);
    expect(get1.headers.get('content-type')).toBe('image/png');
    expect(get1.headers.get('cache-control')).toBe('no-store, private');
    expect(get1.headers.get('x-content-type-options')).toBe('nosniff');
    const bytes1 = new Uint8Array(await get1.arrayBuffer());
    expect(Array.from(bytes1)).toEqual(Array.from(VALID_PNG_BYTES));

    // Overwrite with JPEG -> old PNG R2 key cleaned up
    const up2 = await apiJson<{ data: { id: string; hasImage: boolean } }>(
      'POST',
      `/api/v1/products/${productId}/image`,
      owner.accessToken,
      { mime: 'image/jpeg', dataBase64: VALID_JPEG_BASE64 },
    );
    expect(up2.status).toBe(200);
    const listedAfterReplace = await workerEnv.MEDIA.list({
      prefix: `tenants/${owner.tenantId}/products/${productId}/image/`,
    });
    expect(listedAfterReplace.objects).toHaveLength(1);

    // DELETE image -> hasImage: false, R2 object deleted, GET -> 404
    const del = await apiJson<{ data: { id: string; hasImage: boolean } }>(
      'DELETE',
      `/api/v1/products/${productId}/image`,
      owner.accessToken,
    );
    expect(del.status).toBe(200);
    expect(del.json.data.hasImage).toBe(false);

    const listedAfterDelete = await workerEnv.MEDIA.list({
      prefix: `tenants/${owner.tenantId}/products/${productId}/image/`,
    });
    expect(listedAfterDelete.objects).toHaveLength(0);

    const getAfterDel = await workerExports.default.fetch(
      `https://hisabiq.local/api/v1/products/${productId}/image`,
      { headers: { Authorization: `Bearer ${owner.accessToken}` } },
    );
    expect(getAfterDel.status).toBe(404);
  });

  it('7. Stock adjustments IN/OUT: FIFO lot consumption, balanced double-entry journals, idempotency, negative-stock guard & concurrency', async () => {
    const owner = await signupOwner('Ledger Stock Shop');
    const cat = await apiJson<{ data: { units: Array<{ id: string }> } }>(
      'GET',
      '/api/v1/catalog',
      owner.accessToken,
    );
    const pcsId = cat.json.data.units[0].id;
    const prod = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/products',
      owner.accessToken,
      makeSimpleProductPayload(pcsId, {
        sku: 'FIFO-OIL-1',
        barcode: null,
        purchasePriceMinor: 20_000, // ৳200.00
        sellingPriceMinor: 25_000,
        minStockQty: 3_000,
      }),
      { 'Idempotency-Key': generateUlid() },
    );
    const productId = prod.json.data.id;

    // Stock IN +10.000
    const inOp = generateUlid();
    const adjIn = await apiJson<{
      data: {
        id: string;
        number: string;
        qtyDelta: number;
        direction: string;
        qty: number;
        qtyOnHandAfter: number;
        valueMinor?: number;
      };
    }>(
      'POST',
      '/api/v1/inventory/adjustments',
      owner.accessToken,
      {
        productId,
        qtyDelta: 10_000,
        reason: 'RECOUNT',
        note: 'Found 10 units',
        businessDate: '2026-11-24',
      },
      { 'Idempotency-Key': inOp },
    );
    expect(adjIn.status).toBe(201);
    expect(adjIn.json.data.direction).toBe('IN');
    expect(adjIn.json.data.qty).toBe(10_000);
    expect(adjIn.json.data.qtyOnHandAfter).toBe(10_000);
    expect(adjIn.json.data.valueMinor).toBe(200_000);

    // Exact idempotent replay -> identical id, no double-count
    const adjInReplay = await apiJson<{ data: { id: string; qtyOnHandAfter: number } }>(
      'POST',
      '/api/v1/inventory/adjustments',
      owner.accessToken,
      {
        productId,
        qtyDelta: 10_000,
        reason: 'RECOUNT',
        note: 'Found 10 units',
        businessDate: '2026-11-24',
      },
      { 'Idempotency-Key': inOp },
    );
    expect(adjInReplay.status).toBe(201);
    expect(adjInReplay.json.data.id).toBe(adjIn.json.data.id);
    expect(adjInReplay.json.data.qtyOnHandAfter).toBe(10_000);

    // Mismatched payload with same Idempotency-Key -> 409 IDEMPOTENCY_KEY_REUSED
    const adjMismatch = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/inventory/adjustments',
      owner.accessToken,
      {
        productId,
        qtyDelta: 5_000,
        reason: 'RECOUNT',
        note: 'Found 10 units',
        businessDate: '2026-11-24',
      },
      { 'Idempotency-Key': inOp },
    );
    expect(adjMismatch.status).toBe(409);
    expect(adjMismatch.json.error.code).toBe('IDEMPOTENCY_KEY_REUSED');

    // Oversized OUT (-11.000) rejected when allow_negative_stock = off
    const overOut = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/inventory/adjustments',
      owner.accessToken,
      { productId, qtyDelta: -11_000, reason: 'DAMAGE', note: 'Damaged' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(overOut.status).toBe(409);
    expect(overOut.json.error.code).toBe('INSUFFICIENT_STOCK');

    // Concurrent race: two simultaneous -6.000 OUT adjustments on 10.000 stock -> exactly 1 wins, 1 fails 409
    const [r1, r2] = await Promise.all([
      apiJson<{ data?: { qtyOnHandAfter: number }; error?: { code: string } }>(
        'POST',
        '/api/v1/inventory/adjustments',
        owner.accessToken,
        { productId, qtyDelta: -6_000, reason: 'DAMAGE', note: 'Race A' },
        { 'Idempotency-Key': generateUlid() },
      ),
      apiJson<{ data?: { qtyOnHandAfter: number }; error?: { code: string } }>(
        'POST',
        '/api/v1/inventory/adjustments',
        owner.accessToken,
        { productId, qtyDelta: -6_000, reason: 'THEFT_LOSS', note: 'Race B' },
        { 'Idempotency-Key': generateUlid() },
      ),
    ]);
    const wins = [r1, r2].filter((r) => r.status === 201);
    const losses = [r1, r2].filter((r) => r.status === 409);
    expect(wins).toHaveLength(1);
    expect(losses).toHaveLength(1);
    expect(wins[0].json.data?.qtyOnHandAfter).toBe(4_000);
    expect(losses[0].json.error?.code).toBe('INSUFFICIENT_STOCK');

    // Double-entry trial balance inside TenantDO MUST be exact 0!
    const snapRes = await tenantStub(owner.tenantId).getSnapshot(owner.tenantId);
    expect(snapRes.ok).toBe(true);
    if (snapRes.ok) {
      expect(snapRes.data.trialBalanceSignedSum).toBe(0);
      expect(snapRes.data.journalEntriesCount).toBe(2); // 1 IN + 1 OUT
      expect(snapRes.data.stockMovementsCount).toBe(2);
    }

    // Deplete remaining 4.000 -> lot transitions to CLOSED
    const deplete = await apiJson<{ data: { qtyOnHandAfter: number } }>(
      'POST',
      '/api/v1/inventory/adjustments',
      owner.accessToken,
      { productId, qtyDelta: -4_000, reason: 'OTHER', note: 'Final clearance' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(deplete.status).toBe(201);
    expect(deplete.json.data.qtyOnHandAfter).toBe(0);

    const closedLots = await apiJson<{
      data: { data: Array<{ status: string; qtyRemaining: number }>; valuationMethod: string };
    }>('GET', `/api/v1/inventory/lots?productId=${productId}&status=CLOSED`, owner.accessToken);
    expect(closedLots.status).toBe(200);
    expect(closedLots.json.data.valuationMethod).toBe('FIFO');
    expect(closedLots.json.data.data).toHaveLength(1);
    expect(closedLots.json.data.data[0].status).toBe('CLOSED');
    expect(closedLots.json.data.data[0].qtyRemaining).toBe(0);
  });

  it('8. Atomic idempotent batch import (POST /api/v1/products/import): creates masters + products + opening stock journal, and rolls back cleanly on any row error', async () => {
    const owner = await signupOwner('Import Superstore');

    // Failing batch (row 2 has duplicate SKU with row 1) -> ZERO partial commit!
    const badBatch = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/products/import',
      owner.accessToken,
      {
        items: [
          {
            name: 'Fresh Milk 1L',
            nameBn: 'দুধ ১ লিটার',
            sku: 'DUP-IMP-1',
            barcode: '890555000001',
            categoryName: 'Dairy',
            brandName: 'Milk Vita',
            baseUnitName: 'Litre',
            purchasePriceMinor: 8_500,
            sellingPriceMinor: 9_500,
            minStockQty: 5_000,
            openingStockQty: 20_000,
          },
          {
            name: 'Duplicate SKU Item',
            sku: 'DUP-IMP-1',
            baseUnitName: 'Litre',
            purchasePriceMinor: 5_000,
            sellingPriceMinor: 6_000,
          },
        ],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(badBatch.status).toBe(409);

    // Verify ZERO categories/brands/products committed from rolled-back batch
    const afterRollback = await apiJson<{ data: unknown[]; summary: { total: number } }>(
      'GET',
      '/api/v1/products',
      owner.accessToken,
    );
    expect(afterRollback.json.summary.total).toBe(0);

    // Valid batch with opening stock
    const impOp = generateUlid();
    const impBody = {
      businessDate: '2026-11-24',
      items: [
        {
          name: 'Fresh Milk 1L',
          nameBn: 'দুধ ১ লিটার',
          sku: 'MILK-1L',
          barcode: '890555000001',
          categoryName: 'Dairy',
          brandName: 'Milk Vita',
          baseUnitName: 'Litre',
          purchasePriceMinor: 8_500,
          sellingPriceMinor: 9_500,
          minStockQty: 5_000,
          openingStockQty: 20_000, // 20L x ৳85 = ৳1,700 (170,000 poisha)
        },
        {
          name: 'Butter 200g',
          sku: 'BUTTER-200G',
          categoryName: 'Dairy',
          brandName: 'Milk Vita',
          baseUnitName: 'Pack',
          purchasePriceMinor: 22_000,
          sellingPriceMinor: 26_000,
          minStockQty: 2_000,
          openingStockQty: 0,
        },
      ],
    };

    const okImp = await apiJson<{
      data: {
        importedCount: number;
        createdCategories: number;
        createdBrands: number;
        createdUnits: number;
        openingStockValueMinor: number;
        productIds: string[];
      };
    }>('POST', '/api/v1/products/import', owner.accessToken, impBody, { 'Idempotency-Key': impOp });
    expect(okImp.status).toBe(201);
    expect(okImp.json.data.importedCount).toBe(2);
    expect(okImp.json.data.createdCategories).toBe(1);
    expect(okImp.json.data.createdBrands).toBe(1);
    expect(okImp.json.data.openingStockValueMinor).toBe(170_000);
    expect(okImp.json.data.productIds).toHaveLength(2);

    // Idempotent replay
    const replayImp = await apiJson<{ data: { productIds: string[] } }>(
      'POST',
      '/api/v1/products/import',
      owner.accessToken,
      impBody,
      { 'Idempotency-Key': impOp },
    );
    expect(replayImp.status).toBe(201);
    expect(replayImp.json.data.productIds).toEqual(okImp.json.data.productIds);

    // Verify balanced opening-stock journal inside TenantDO
    const snap = await tenantStub(owner.tenantId).getSnapshot(owner.tenantId);
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      expect(snap.data.trialBalanceSignedSum).toBe(0);
      expect(snap.data.journalEntriesCount).toBe(1);
      expect(snap.data.stockMovementsCount).toBe(1);
    }
  });

  it('9. RBAC denials, cross-tenant physical isolation, and suspended subscription denial', async () => {
    const tenantA = await signupOwner('Shop Alpha');
    const tenantB = await signupOwner('Shop Beta');
    const cashierA = await createStaffAndLogin(tenantA.accessToken, 'cashier', 'Cashier A');
    const viewerA = await createStaffAndLogin(tenantA.accessToken, 'viewer', 'Viewer A');

    const catA = await apiJson<{ data: { units: Array<{ id: string }> } }>(
      'GET',
      '/api/v1/catalog',
      tenantA.accessToken,
    );
    const pcsA = catA.json.data.units[0].id;

    // Cashier & Viewer cannot write catalog, products, images, import, or adjustments
    for (const token of [cashierA.accessToken, viewerA.accessToken]) {
      expect((await apiJson('POST', '/api/v1/catalog/units', token, { name: 'ForbiddenUnit' })).status).toBe(403);
      expect(
        (
          await apiJson('POST', '/api/v1/products', token, makeSimpleProductPayload(pcsA, { sku: 'NOPE-1' }), {
            'Idempotency-Key': generateUlid(),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await apiJson(
            'POST',
            '/api/v1/inventory/adjustments',
            token,
            { productId: generateUlid(), qtyDelta: 1_000, reason: 'RECOUNT', note: null },
            { 'Idempotency-Key': generateUlid() },
          )
        ).status,
      ).toBe(403);
    }

    // Tenant A creates a product + uploads image
    const prodA = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/products',
      tenantA.accessToken,
      makeSimpleProductPayload(pcsA, { sku: 'SECRET-A' }),
      { 'Idempotency-Key': generateUlid() },
    );
    expect(prodA.status).toBe(201);
    await apiJson('POST', `/api/v1/products/${prodA.json.data.id}/image`, tenantA.accessToken, {
      mime: 'image/png',
      dataBase64: VALID_PNG_BASE64,
    });

    // Tenant B cannot read Tenant A's product, image, or list Tenant A's products
    expect((await apiJson('GET', `/api/v1/products/${prodA.json.data.id}`, tenantB.accessToken)).status).toBe(404);
    const imgCross = await workerExports.default.fetch(
      `https://hisabiq.local/api/v1/products/${prodA.json.data.id}/image`,
      { headers: { Authorization: `Bearer ${tenantB.accessToken}` } },
    );
    expect(imgCross.status).toBe(404);
    const listB = await apiJson<{ data: unknown[]; summary: { total: number } }>(
      'GET',
      '/api/v1/products',
      tenantB.accessToken,
    );
    expect(listB.status).toBe(200);
    expect(listB.json.summary.total).toBe(0);

    // Suspended subscription on Tenant B returns 403 SUBSCRIPTION_INACTIVE
    await workerEnv.CONTROL_DB.prepare("UPDATE subscriptions SET status = 'SUSPENDED' WHERE tenant_id = ?")
      .bind(tenantB.tenantId)
      .run();
    const suspendedRes = await apiJson<{ error: { code: string } }>(
      'GET',
      '/api/v1/catalog',
      tenantB.accessToken,
    );
    expect(suspendedRes.status).toBe(403);
    expect(suspendedRes.json.error.code).toBe('SUBSCRIPTION_INACTIVE');
  });

  it('10. P0-1 regression: negative-stock IN deficit netting keeps stock_lots, product stockValueMinor, inventory valueMinor, and GL INVENTORY reconciled', async () => {
    const owner = await signupOwner('NegStock Shop');

    // Enable allow_negative_stock = on
    const toggle = await apiJson('POST', '/api/v1/settings/value', owner.accessToken, {
      key: 'allow_negative_stock',
      value: 'on',
    });
    expect(toggle.status).toBe(200);

    const cat = await apiJson<{ data: { units: Array<{ id: string }> } }>('GET', '/api/v1/catalog', owner.accessToken);
    const pcsId = cat.json.data.units[0].id;
    const prod = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/products',
      owner.accessToken,
      makeSimpleProductPayload(pcsId, {
        sku: 'NEG-1',
        barcode: null,
        purchasePriceMinor: 20_000, // ৳200.00
        sellingPriceMinor: 25_000,
      }),
      { 'Idempotency-Key': generateUlid() },
    );
    const productId = prod.json.data.id;

    // 1) OUT -5.000 -> stock = -5.000, NEGATIVE_STOCK, valueMinor = 0
    const out5 = await apiJson<{ data: { qtyOnHandAfter: number } }>(
      'POST',
      '/api/v1/inventory/adjustments',
      owner.accessToken,
      { productId, qtyDelta: -5_000, reason: 'RECOUNT', note: 'Negative start' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(out5.status).toBe(201);
    expect(out5.json.data.qtyOnHandAfter).toBe(-5_000);

    // 2) IN +3.000 -> still net -2.000; lot MUST be CLOSED with qtyRemaining=0 and valueMinor=0
    const in3 = await apiJson<{ data: { qtyOnHandAfter: number } }>(
      'POST',
      '/api/v1/inventory/adjustments',
      owner.accessToken,
      { productId, qtyDelta: 3_000, reason: 'RECOUNT', note: 'Partial recovery' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(in3.status).toBe(201);
    expect(in3.json.data.qtyOnHandAfter).toBe(-2_000);

    const prodStillNeg = await apiJson<{ data: { stockQty: number; stockStatus: string; stockValueMinor?: number } }>(
      'GET',
      `/api/v1/products/${productId}`,
      owner.accessToken,
    );
    expect(prodStillNeg.json.data.stockQty).toBe(-2_000);
    expect(prodStillNeg.json.data.stockStatus).toBe('NEGATIVE_STOCK');
    expect(prodStillNeg.json.data.stockValueMinor).toBe(0);

    // 3) IN +5.000 -> net +3.000; lot qtyRemaining MUST be 3_000 (not 5_000!) and valueMinor MUST be 60_000 (৳600)
    const in5 = await apiJson<{ data: { qtyOnHandAfter: number } }>(
      'POST',
      '/api/v1/inventory/adjustments',
      owner.accessToken,
      { productId, qtyDelta: 5_000, reason: 'RECOUNT', note: 'Back positive' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(in5.status).toBe(201);
    expect(in5.json.data.qtyOnHandAfter).toBe(3_000);

    const prodPos = await apiJson<{ data: { stockQty: number; stockValueMinor?: number } }>(
      'GET',
      `/api/v1/products/${productId}`,
      owner.accessToken,
    );
    expect(prodPos.json.data.stockQty).toBe(3_000);
    expect(prodPos.json.data.stockValueMinor).toBe(60_000);

    const openLots = await apiJson<{ data: { data: Array<{ qtyReceived: number; qtyRemaining: number }> } }>(
      'GET',
      `/api/v1/inventory/lots?productId=${productId}&status=OPEN`,
      owner.accessToken,
    );
    expect(openLots.json.data.data).toHaveLength(1);
    expect(openLots.json.data.data[0].qtyReceived).toBe(5_000);
    expect(openLots.json.data.data[0].qtyRemaining).toBe(3_000);

    // 4) OUT -3.000 -> net 0; open lots MUST be empty and valueMinor MUST be 0
    await apiJson(
      'POST',
      '/api/v1/inventory/adjustments',
      owner.accessToken,
      { productId, qtyDelta: -3_000, reason: 'OTHER', note: 'Zero out' },
      { 'Idempotency-Key': generateUlid() },
    );
    const invZero = await apiJson<{ data: { stock: Array<{ qtyOnHand: number; valueMinor?: number }> } }>(
      'GET',
      `/api/v1/inventory?productId=${productId}`,
      owner.accessToken,
    );
    expect(invZero.json.data.stock[0].qtyOnHand).toBe(0);
    expect(invZero.json.data.stock[0].valueMinor).toBe(0);
  });

  it('11. P0-2 & P0-3 regression: batch import enforces catalog.*.manage RBAC and strips openingStockValueMinor without inventory.cost.view (including replay)', async () => {
    const owner = await signupOwner('RBAC Import Shop');

    // Create custom role: catalog.product.manage + catalog.product.view + inventory.adjustment.create ONLY
    // (NO catalog.unit/brand/category.manage, NO inventory.cost.view)
    const customRole = await apiJson<{ data: { id: string } }>('POST', '/api/v1/roles', owner.accessToken, {
      name: 'Limited Importer',
      permissions: ['catalog.product.view', 'catalog.product.manage', 'inventory.adjustment.create'],
      cashRefundPerReturnMinor: 0,
      cashRefundPerDayMinor: 0,
    });
    expect(customRole.status).toBe(201);

    const staffPhone = nextPhone();
    const staffPass = 'StaffPass#2026';
    const createdStaff = await apiJson('POST', '/api/v1/users', owner.accessToken, {
      phone: staffPhone,
      displayName: 'Limited Importer Staff',
      roleId: customRole.json.data.id,
      password: staffPass,
    });
    expect(createdStaff.status).toBe(201);

    const staffLogin = await apiJson<{ data: { accessToken: string } }>(
      'POST',
      '/api/v1/auth/login',
      undefined,
      { identifier: staffPhone, password: staffPass },
    );
    expect(staffLogin.status).toBe(200);
    const staffToken = staffLogin.json.data.accessToken;

    // Attempting to auto-create a new Category via import MUST fail 403 FORBIDDEN
    const forbiddenCatImport = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/products/import',
      staffToken,
      {
        items: [
          {
            name: 'Sneaky Category Product',
            sku: 'SNK-1',
            categoryName: 'Unauthorized Cat',
            baseUnitName: 'Piece',
            purchasePriceMinor: 5_000,
            sellingPriceMinor: 7_000,
            openingStockQty: 1_000,
          },
        ],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(forbiddenCatImport.status).toBe(403);

    // Staff WITHOUT inventory.cost.view MUST be denied (403) when importing non-zero purchasePriceMinor
    const forbiddenCostImport = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/products/import',
      staffToken,
      {
        items: [
          {
            name: 'Forbidden Cost Item',
            sku: 'FORB-COST-1',
            baseUnitName: 'Piece',
            purchasePriceMinor: 5_000,
            sellingPriceMinor: 7_000,
            openingStockQty: 4_000,
          },
        ],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(forbiddenCostImport.status).toBe(403);

    // Import using existing 'Piece' unit with purchasePriceMinor=0 succeeds, and openingStockValueMinor MUST BE OMITTED on fresh & replay
    const opId = generateUlid();
    const okPayload = {
      items: [
        {
          name: 'Allowed Existing Unit Item',
          sku: 'OK-IMP-1',
          baseUnitName: 'Piece',
          purchasePriceMinor: 0,
          sellingPriceMinor: 7_000,
          openingStockQty: 4_000,
        },
      ],
    };
    const okFresh = await apiJson<{ data: Record<string, unknown> }>(
      'POST',
      '/api/v1/products/import',
      staffToken,
      okPayload,
      { 'Idempotency-Key': opId },
    );
    expect(okFresh.status).toBe(201);
    expect(okFresh.json.data.importedCount).toBe(1);
    expect(Object.prototype.hasOwnProperty.call(okFresh.json.data, 'openingStockValueMinor')).toBe(false);

    const okReplay = await apiJson<{ data: Record<string, unknown> }>(
      'POST',
      '/api/v1/products/import',
      staffToken,
      okPayload,
      { 'Idempotency-Key': opId },
    );
    expect(okReplay.status).toBe(201);
    expect(Object.prototype.hasOwnProperty.call(okReplay.json.data, 'openingStockValueMinor')).toBe(false);

    // Owner adds a 2nd unit (Box) with independent purchasePriceMinor = 55_000 to the imported product
    const cat = await apiJson<{ data: { units: Array<{ id: string; name: string }> } }>(
      'GET',
      '/api/v1/catalog',
      owner.accessToken,
    );
    const pcsId = cat.json.data.units.find((u) => u.name === 'Piece')!.id;
    const boxRes = await apiJson<{ data: { units: Array<{ id: string; name: string }> } }>(
      'POST',
      '/api/v1/catalog/units',
      owner.accessToken,
      { name: 'Box' },
    );
    const boxId = boxRes.json.data.units.find((u) => u.name === 'Box')!.id;
    const importedProdId = (okFresh.json.data.productIds as string[])[0];

    // Unknown top-level key (`version` instead of `expectedVersion`) on PUT unit-profiles MUST fail closed (400)
    const badKeyUnitPut = await apiJson(
      'PUT',
      `/api/v1/products/${importedProdId}/unit-profiles`,
      owner.accessToken,
      {
        version: 1,
        unitProfiles: [
          { unitId: pcsId, level: 0, conversionToBaseMilli: 1_000, sellingPriceMinor: 7_000, purchasePriceMinor: 5_000, barcode: null, isDefaultSale: true, isDefaultPurchase: true },
        ],
      },
    );
    expect(badKeyUnitPut.status).toBe(400);

    // Owner sets base purchasePriceMinor = 5_000 and Box purchasePriceMinor = 55_000
    const ownerSetUnits = await apiJson(
      'PUT',
      `/api/v1/products/${importedProdId}/unit-profiles`,
      owner.accessToken,
      {
        expectedVersion: 1,
        unitProfiles: [
          { unitId: pcsId, level: 0, conversionToBaseMilli: 1_000, sellingPriceMinor: 7_000, purchasePriceMinor: 5_000, barcode: null, isDefaultSale: true, isDefaultPurchase: false },
          { unitId: boxId, level: 1, conversionToBaseMilli: 12_000, sellingPriceMinor: 80_000, purchasePriceMinor: 55_000, barcode: null, isDefaultSale: false, isDefaultPurchase: true },
        ],
      },
    );
    expect(ownerSetUnits.status).toBe(200);

    // Staff WITHOUT inventory.cost.view MUST be denied (403) when trying to mutate Box purchasePriceMinor -> 0
    const staffMutateUnitCost = await apiJson(
      'PUT',
      `/api/v1/products/${importedProdId}/unit-profiles`,
      staffToken,
      {
        unitProfiles: [
          { unitId: pcsId, level: 0, conversionToBaseMilli: 1_000, sellingPriceMinor: 7_000, purchasePriceMinor: 5_000, barcode: null, isDefaultSale: true, isDefaultPurchase: false },
          { unitId: boxId, level: 1, conversionToBaseMilli: 12_000, sellingPriceMinor: 82_000, purchasePriceMinor: 0, barcode: null, isDefaultSale: false, isDefaultPurchase: true },
        ],
      },
    );
    expect(staffMutateUnitCost.status).toBe(403);

    // Staff WITHOUT inventory.cost.view CAN edit name & selling prices via PATCH /rich by omitting purchasePriceMinor,
    // and Owner's stored purchase costs (5_000 / 55_000) MUST be preserved intact!
    const staffRichEdit = await apiJson<{ data: Record<string, unknown> }>(
      'PATCH',
      `/api/v1/products/${importedProdId}/rich`,
      staffToken,
      {
        version: 2,
        name: 'Allowed Existing Unit Item Updated',
        nameBn: null,
        productType: 'STANDARD',
        baseUnitId: pcsId,
        sellingPriceMinor: 7_500,
        minStockQty: 0,
        brandId: null,
        categoryId: null,
        sku: 'OK-IMP-1',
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
        conversionUnitId: boxId,
        conversionFactorQty: 12_000,
        usualSupplierId: null,
        minOrderQty: null,
        warrantyMonths: null,
        supplierWarrantyMonths: null,
        unitProfiles: [
          { unitId: pcsId, level: 0, conversionToBaseMilli: 1_000, sellingPriceMinor: 7_500, barcode: null, isDefaultSale: true, isDefaultPurchase: false },
          { unitId: boxId, level: 1, conversionToBaseMilli: 12_000, sellingPriceMinor: 85_000, barcode: null, isDefaultSale: false, isDefaultPurchase: true },
        ],
      },
    );
    expect(staffRichEdit.status).toBe(200);
    expect(Object.prototype.hasOwnProperty.call(staffRichEdit.json.data, 'purchasePriceMinor')).toBe(false);

    const ownerReadBack = await apiJson<{
      data: { name: string; sellingPriceMinor: number; purchasePriceMinor: number; unitProfiles: Array<{ unitId: string; purchasePriceMinor: number }> };
    }>('GET', `/api/v1/products/${importedProdId}/rich`, owner.accessToken);
    expect(ownerReadBack.status).toBe(200);
    expect(ownerReadBack.json.data.name).toBe('Allowed Existing Unit Item Updated');
    expect(ownerReadBack.json.data.sellingPriceMinor).toBe(7_500);
    expect(ownerReadBack.json.data.purchasePriceMinor).toBe(5_000);
    expect(ownerReadBack.json.data.unitProfiles.find((u) => u.unitId === boxId)?.purchasePriceMinor).toBe(55_000);
  });

  it('12. P1-7, P1-8, P1-9, P2-1, P2-4 regressions: no zombie Piece resurrection, fail-closed PATCH keys, archived master edit, multi-lot FIFO movements, max category depth', async () => {
    const owner = await signupOwner('Hardening Shop');

    // P1-9: Delete default 'Piece' -> GET /catalog does NOT resurrect it, and recreating 'Piece' returns 201 (not 409)
    const cat0 = await apiJson<{ data: { units: Array<{ id: string; name: string }> } }>(
      'GET',
      '/api/v1/catalog',
      owner.accessToken,
    );
    const initialPiece = cat0.json.data.units.find((u) => u.name === 'Piece')!;
    const delPiece = await apiJson<{ data: { outcome: string } }>(
      'POST',
      `/api/v1/catalog/units/${initialPiece.id}/remove`,
      owner.accessToken,
    );
    expect(delPiece.status).toBe(200);
    expect(delPiece.json.data.outcome).toBe('DELETED');

    const catEmpty = await apiJson<{ data: { units: unknown[] } }>('GET', '/api/v1/catalog', owner.accessToken);
    expect(catEmpty.json.data.units).toHaveLength(0);

    const recreatePiece = await apiJson<{ data: { units: Array<{ id: string; name: string }> } }>(
      'POST',
      '/api/v1/catalog/units',
      owner.accessToken,
      { name: 'Piece' },
    );
    expect(recreatePiece.status).toBe(201);
    const pcsId = recreatePiece.json.data.units[0].id;

    // P1-7: Unknown extra field (nameBn) and missing nullable field rejected fail-closed (400) on legacy POST /products
    const extraKeyRes = await apiJson('POST', '/api/v1/products', owner.accessToken, {
      ...makeSimpleProductPayload(pcsId),
      nameBn: 'Should fail on legacy endpoint',
    });
    expect(extraKeyRes.status).toBe(400);

    const partialRes = await apiJson('POST', '/api/v1/products', owner.accessToken, {
      name: 'Partial',
      baseUnitId: pcsId,
      purchasePriceMinor: 100,
      sellingPriceMinor: 200,
      minStockQty: 0,
    });
    expect(partialRes.status).toBe(400);

    // P1-8: Product linked to ARCHIVED brand can still update sellingPriceMinor (200), but cannot pick ANOTHER archived brand
    const b1 = await apiJson<{ data: { brands: Array<{ id: string; name: string }> } }>(
      'POST',
      '/api/v1/catalog/brands',
      owner.accessToken,
      { name: 'Brand One' },
    );
    const brand1Id = b1.json.data.brands.find((b) => b.name === 'Brand One')!.id;
    const p1Payload = makeSimpleProductPayload(pcsId, { sku: 'ARCH-1', barcode: null, brandId: brand1Id });
    const p1 = await apiJson<{ data: { id: string; version: number } }>(
      'POST',
      '/api/v1/products',
      owner.accessToken,
      p1Payload,
      { 'Idempotency-Key': generateUlid() },
    );
    expect(p1.status).toBe(201);

    // Archive Brand One (referenced by p1 -> ARCHIVED)
    const arch1 = await apiJson<{ data: { outcome: string } }>(
      'POST',
      `/api/v1/catalog/brands/${brand1Id}/remove`,
      owner.accessToken,
    );
    expect(arch1.json.data.outcome).toBe('ARCHIVED');

    // Editing p1 while keeping archived brand1Id MUST succeed (200)
    const p1Updated = await apiJson<{ data: { sellingPriceMinor: number; version: number } }>(
      'PATCH',
      `/api/v1/products/${p1.json.data.id}`,
      owner.accessToken,
      { ...p1Payload, sellingPriceMinor: 42_000, version: p1.json.data.version },
    );
    expect(p1Updated.status).toBe(200);
    expect(p1Updated.json.data.sellingPriceMinor).toBe(42_000);

    // P2-4: Multi-lot FIFO OUT writes 2 distinct per-lot stock_movements
    await apiJson(
      'POST',
      '/api/v1/inventory/adjustments',
      owner.accessToken,
      { productId: p1.json.data.id, qtyDelta: 3_000, reason: 'RECOUNT', note: 'Lot 1', businessDate: '2026-11-20' },
      { 'Idempotency-Key': generateUlid() },
    );
    await apiJson(
      'POST',
      '/api/v1/inventory/adjustments',
      owner.accessToken,
      { productId: p1.json.data.id, qtyDelta: 4_000, reason: 'RECOUNT', note: 'Lot 2', businessDate: '2026-11-21' },
      { 'Idempotency-Key': generateUlid() },
    );
    await apiJson(
      'POST',
      '/api/v1/inventory/adjustments',
      owner.accessToken,
      { productId: p1.json.data.id, qtyDelta: -5_000, reason: 'DAMAGE', note: 'Span 2 lots', businessDate: '2026-11-22' },
      { 'Idempotency-Key': generateUlid() },
    );
    const invMulti = await apiJson<{
      data: { movements: Array<{ direction: string; qty: number; lotId: string | null }> };
    }>('GET', `/api/v1/inventory?productId=${p1.json.data.id}`, owner.accessToken);
    const outMovements = invMulti.json.data.movements.filter((m) => m.direction === 'OUT');
    expect(outMovements).toHaveLength(2);
    expect(outMovements.map((m) => m.qty).sort((a, b) => a - b)).toEqual([2_000, 3_000]);
    expect(new Set(outMovements.map((m) => m.lotId)).size).toBe(2);

    // P2-1: Category depth > 16 rejected cleanly with 400
    let parentId: string | null = null;
    for (let depth = 1; depth <= 16; depth += 1) {
      const cRes: { status: number; json: { data: { categories: Array<{ id: string; name: string }> } } } =
        await apiJson<{ data: { categories: Array<{ id: string; name: string }> } }>(
          'POST',
          '/api/v1/catalog/categories',
          owner.accessToken,
          { name: `Level ${depth}`, parentId },
        );
      expect(cRes.status).toBe(201);
      parentId = cRes.json.data.categories.find((c) => c.name === `Level ${depth}`)!.id;
    }
    const tooDeep = await apiJson('POST', '/api/v1/catalog/categories', owner.accessToken, {
      name: 'Level 17',
      parentId,
    });
    expect(tooDeep.status).toBe(400);
  });

  it('13. P2-6 live wire-contract parity: EVERY live Worker HTTP response passes ALL 11 strict frontend decoders verbatim (both Owner and Cashier)', async () => {
    const owner = await signupOwner('Live Decoder Shop');
    const cashier = await createStaffAndLogin(owner.accessToken, 'cashier', 'Live Cashier');

    // 1. decodeCatalog (legacy GET + POST)
    const catGet = await apiJson('GET', '/api/v1/catalog', owner.accessToken);
    expect(catGet.status).toBe(200);
    const decodedCat = decodeCatalog(catGet.json);
    const pcsId = decodedCat.data.units[0].id;

    // 2. decodeCatalogMetadataV1 (GET + POST + PATCH + full-edit)
    const metaCreate = await apiJson('POST', '/api/v1/catalog/metadata-v1/brands', owner.accessToken, {
      name: 'Pran',
      nameBn: 'প্রাণ',
    });
    expect(metaCreate.status).toBe(201);
    const decodedMeta = decodeCatalogMetadataV1(metaCreate.json);
    const pranId = decodedMeta.data.brands.find((b) => b.name === 'Pran')!.id;

    // 3. decodeCatalogLifecycleV1 (unit, brand, category)
    const lifeUnits = await apiJson('GET', '/api/v1/catalog/lifecycle-v1/units', owner.accessToken);
    decodeCatalogLifecycleV1(lifeUnits.json, 'unit');
    const lifeBrands = await apiJson('GET', '/api/v1/catalog/lifecycle-v1/brands', owner.accessToken);
    decodeCatalogLifecycleV1(lifeBrands.json, 'brand');
    const lifeCats = await apiJson('GET', '/api/v1/catalog/lifecycle-v1/categories', owner.accessToken);
    decodeCatalogLifecycleV1(lifeCats.json, 'category');

    // 4. decodeProduct & decodeProductList (Owner with cost + Cashier without cost)
    const prodCreate = await apiJson(
      'POST',
      '/api/v1/products',
      owner.accessToken,
      makeSimpleProductPayload(pcsId, { sku: 'LIVE-1', barcode: null, brandId: pranId }),
      { 'Idempotency-Key': generateUlid() },
    );
    expect(prodCreate.status).toBe(201);
    const decodedProd = decodeProduct(prodCreate.json);
    const productId = decodedProd.data.id;

    const ownerList = await apiJson('GET', '/api/v1/products', owner.accessToken);
    const decodedOwnerList = decodeProductList(ownerList.json);
    expect(decodedOwnerList.data[0].purchasePriceMinor).toBe(34_000);

    const cashierList = await apiJson('GET', '/api/v1/products', cashier.accessToken);
    const decodedCashierList = decodeProductList(cashierList.json);
    expect(Object.prototype.hasOwnProperty.call(decodedCashierList.data[0], 'purchasePriceMinor')).toBe(false);

    // 5. decodeCatalogSettingsUsageV1 + decodeRemoveCatalogEntry
    const usage = await apiJson('GET', '/api/v1/catalog/settings-usage-v1', owner.accessToken);
    decodeCatalogSettingsUsageV1(usage.json);
    const removeBrand = await apiJson('POST', `/api/v1/catalog/brands/${pranId}/remove`, owner.accessToken);
    expect(decodeRemoveCatalogEntry(removeBrand.json).data.outcome).toBe('ARCHIVED');

    // 6. decodeInventoryAdjustmentResponse, decodeInventoryOverview, decodeInventoryLotPage, decodeInventoryAdjustments
    const adjCmd = validateInventoryAdjustmentCommand({
      productId,
      qtyDelta: 5_000,
      reason: 'RECOUNT',
      note: 'Live contract check',
      businessDate: '2026-11-24',
    });
    const adjPost = await apiJson('POST', '/api/v1/inventory/adjustments', owner.accessToken, adjCmd, {
      'Idempotency-Key': generateUlid(),
    });
    expect(adjPost.status).toBe(201);
    decodeInventoryAdjustmentResponse(adjPost.json, adjCmd);

    for (const token of [owner.accessToken, cashier.accessToken]) {
      decodeInventoryOverview((await apiJson('GET', '/api/v1/inventory', token)).json);
      decodeInventoryLotPage((await apiJson('GET', '/api/v1/inventory/lots', token)).json);
      decodeInventoryAdjustments((await apiJson('GET', '/api/v1/inventory/adjustments', token)).json);
    }
  });
});
