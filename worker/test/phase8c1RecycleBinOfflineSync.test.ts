import { env, runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { WorkerEnv } from '../src/env.ts';
import type { TenantDO } from '../src/tenant/TenantDO.ts';
import { generateUlid } from '../src/domain/ulid.ts';

const testEnv = env as unknown as WorkerEnv;

async function apiJson<T = Record<string, unknown>>(
  method: string,
  path: string,
  token?: string | null,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; json: T }> {
  const headers: Record<string, string> = {
    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extraHeaders,
  };
  const res = await SELF.fetch(`https://hisabiq.test${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, json };
}

async function signupShop(
  phone: string,
  businessName: string,
  password = 'OwnerPassword#2026!',
): Promise<{ tenantId: string; userId: string; token: string; businessName: string; password: string }> {
  const res = await apiJson<{
    data: { accessToken: string; user: { id: string }; tenant: { id: string } };
  }>('POST', '/api/v1/auth/signup', null, {
    phone,
    password,
    fullName: `${businessName} Owner`,
    businessName,
  });
  expect(res.status).toBe(201);
  return {
    tenantId: res.json.data.tenant.id,
    userId: res.json.data.user.id,
    token: res.json.data.accessToken,
    businessName,
    password,
  };
}

async function createStaffWithRole(
  ownerToken: string,
  roleCode: 'manager' | 'cashier' | 'viewer' | 'accountant',
  phone: string,
  displayName: string,
  password = 'StaffPassword#2026!',
): Promise<{ userId: string; token: string }> {
  const rolesRes = await apiJson<{ data: { roles: Array<{ id: string; code: string; name: string }> } }>(
    'GET',
    '/api/v1/roles',
    ownerToken,
  );
  expect(rolesRes.status).toBe(200);
  const role = rolesRes.json.data.roles.find(
    (r) => r.code?.toLowerCase() === roleCode || r.name.toLowerCase() === roleCode,
  );
  expect(role).toBeDefined();

  const createRes = await apiJson<{ data: { id: string } }>('POST', '/api/v1/users', ownerToken, {
    displayName,
    phone,
    password,
    roleId: role!.id,
  });
  expect(createRes.status).toBe(201);

  const loginRes = await apiJson<{ data: { accessToken: string; user: { id: string } } }>(
    'POST',
    '/api/v1/auth/login',
    null,
    { identifier: phone, password },
  );
  expect(loginRes.status).toBe(200);
  return { userId: loginRes.json.data.user.id, token: loginRes.json.data.accessToken };
}

async function seedProductAndCustomer(ownerToken: string): Promise<{
  productId: string;
  customerId: string;
  walkInId: string;
  unitId: string;
  categoryId: string;
  brandId: string;
}> {
  const cat = await apiJson('POST', '/api/v1/catalog/categories', ownerToken, {
    name: 'Offline Test Category',
  });
  expect(cat.status).toBe(201);

  const brand = await apiJson('POST', '/api/v1/catalog/brands', ownerToken, {
    name: 'Offline Test Brand',
  });
  expect(brand.status).toBe(201);

  const unit = await apiJson('POST', '/api/v1/catalog/units', ownerToken, {
    name: 'Carton8C',
  });
  expect(unit.status, `unit: ${JSON.stringify(unit.json)}`).toBe(201);

  const catalogRes = await apiJson<{
    data: {
      categories: Array<{ id: string; name: string }>;
      brands: Array<{ id: string; name: string }>;
      units: Array<{ id: string; name: string }>;
    };
  }>('GET', '/api/v1/catalog', ownerToken);
  expect(catalogRes.status).toBe(200);
  const categoryId = catalogRes.json.data.categories.find((c) => c.name === 'Offline Test Category')!.id;
  const brandId = catalogRes.json.data.brands.find((b) => b.name === 'Offline Test Brand')!.id;
  const unitId = catalogRes.json.data.units.find((u) => u.name === 'Carton8C')!.id;

  const prod = await apiJson<{ data: { id: string } }>('POST', '/api/v1/products/rich', ownerToken, {
    name: 'Premium Rice 5kg',
    nameBn: null,
    productType: 'STANDARD',
    sku: 'RICE-8C-001',
    barcode: null,
    description: null,
    baseUnitId: unitId,
    brandId,
    categoryId,
    sellingPriceMinor: 50000,
    purchasePriceMinor: 40000,
    minStockQty: 2000,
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
  expect(prod.status, `prod create: ${JSON.stringify(prod.json)}`).toBe(201);
  const productId = prod.json.data.id;

  // Add 10 units of stock via inventory adjustment
  const adj = await apiJson(
    'POST',
    '/api/v1/inventory/adjustments',
    ownerToken,
    {
      productId,
      qtyDelta: 10_000,
      reason: 'RECOUNT',
      note: 'Phase 8C seed stock',
    },
    { 'Idempotency-Key': generateUlid() },
  );
  expect(adj.status, `adj: ${JSON.stringify(adj.json)}`).toBe(201);

  const cust = await apiJson<{ data: { id: string } }>(
    'POST',
    '/api/v2/parties',
    ownerToken,
    {
      selectedRole: 'CUSTOMER',
      roles: ['CUSTOMER'],
      name: 'Rahim Store',
      phone: '01799001122',
      address: null,
      guardianName: null,
      nid: null,
      email: null,
      notes: null,
      customerGroupId: null,
      creditLimitMinor: null,
    },
    { 'Idempotency-Key': generateUlid() },
  );
  expect(cust.status, `cust: ${JSON.stringify(cust.json)}`).toBe(201);

  const partiesList = await apiJson<{ data: Array<{ id: string; isSystemReserved?: boolean; name: string }> }>(
    'GET',
    '/api/v2/parties?role=CUSTOMER',
    ownerToken,
  );
  expect(partiesList.status).toBe(200);
  const walkIn = partiesList.json.data.find((p) => p.isSystemReserved || /walk-?in/i.test(p.name));

  return {
    productId,
    customerId: cust.json.data.id,
    walkInId: walkIn?.id ?? cust.json.data.id,
    unitId,
    categoryId,
    brandId,
  };
}

describe('Phase 8C-1 (MOD-020): 30-Day Source-Specific Recycle Bin (D14)', () => {
  it('auto-captures sale/purchase drafts, archives/restores/purges eligible entities, enforces D14 immutability, RBAC, expiry & tenant isolation', async () => {
    const shopA = await signupShop('01789100001', 'Meghna Mart');
    const shopB = await signupShop('01789100002', 'Jamuna Mart');
    const manager = await createStaffWithRole(shopA.token, 'manager', '01789100003', 'Meghna Manager');
    const viewer = await createStaffWithRole(shopA.token, 'viewer', '01789100004', 'Meghna Viewer');
    const seeded = await seedProductAndCustomer(shopA.token);

    // 1. D14 Posted History Immutability Guard — NEVER allow posted docs in Recycle Bin
    for (const postedKind of ['SALE', 'PURCHASE', 'SALES_RETURN', 'EXPENSE', 'PAYMENT', 'JOURNAL_ENTRY']) {
      const rej = await apiJson<{ error: { code: string } }>('POST', '/api/v1/recycle-bin/archive', shopA.token, {
        entityKind: postedKind,
        sourceId: generateUlid(),
      });
      expect(rej.status).toBe(400);
      expect(rej.json.error.code).toBe('POSTED_HISTORY_IMMUTABLE');
    }

    // Invalid entityKind & invalid ULID & extra strict keys
    expect((await apiJson('POST', '/api/v1/recycle-bin/archive', shopA.token, { entityKind: 'BOGUS', sourceId: generateUlid() })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/recycle-bin/archive', shopA.token, { entityKind: 'PRODUCT', sourceId: 'bad-ulid' })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/recycle-bin/archive', shopA.token, { entityKind: 'PRODUCT', sourceId: seeded.productId, extra: 1 })).status).toBe(400);

    // 2. Auto-hooked Sale Draft delete -> Recycle Bin -> Detail -> Restore
    const saleDraft = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/sales/drafts',
      shopA.token,
      {
        label: 'Draft 100% Rice_Order',
        customerName: 'Rahim Store',
        itemCount: 1,
        grandTotalMinor: 50000,
        cart: { lines: [{ productId: seeded.productId, qty: 1 }] },
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(saleDraft.status, `saleDraft: ${JSON.stringify(saleDraft.json)}`).toBe(201);
    const delDraft = await apiJson('DELETE', `/api/v1/sales/drafts/${saleDraft.json.data.id}`, shopA.token);
    expect(delDraft.status).toBe(200);

    // Search with SQL LIKE wildcards (%, _) must escape properly
    const listWildcard = await apiJson<{
      data: { items: Array<{ id: string; entityKind: string; sourceId: string; daysRemaining: number }>; counts: { deleted: number } };
    }>('GET', '/api/v1/recycle-bin?state=DELETED&entityKind=SALE_DRAFT&module=SALES&search=100%25%20Rice_Order', shopA.token);
    expect(listWildcard.status).toBe(200);
    expect(listWildcard.json.data.items.length).toBe(1);
    expect(listWildcard.json.data.items[0].daysRemaining).toBe(30);
    const draftEntryId = listWildcard.json.data.items[0].id;

    // Detail includes snapshot
    const detailRes = await apiJson<{ data: { id: string; snapshot: Record<string, unknown> } }>(
      'GET',
      `/api/v1/recycle-bin/${draftEntryId}`,
      shopA.token,
    );
    expect(detailRes.status).toBe(200);
    expect(detailRes.json.data.snapshot.id).toBe(saleDraft.json.data.id);

    // Multi-tenant isolation: Shop B cannot read, restore, or purge Shop A's recycle entry
    expect((await apiJson('GET', `/api/v1/recycle-bin/${draftEntryId}`, shopB.token)).status).toBe(404);
    expect((await apiJson('POST', `/api/v1/recycle-bin/${draftEntryId}/restore`, shopB.token)).status).toBe(404);
    expect((await apiJson('DELETE', `/api/v1/recycle-bin/${draftEntryId}`, shopB.token)).status).toBe(404);

    // RBAC: Viewer denied on list, restore, purge
    expect((await apiJson('GET', '/api/v1/recycle-bin', viewer.token)).status).toBe(403);
    expect((await apiJson('POST', `/api/v1/recycle-bin/${draftEntryId}/restore`, viewer.token)).status).toBe(403);
    expect((await apiJson('DELETE', `/api/v1/recycle-bin/${draftEntryId}`, viewer.token)).status).toBe(403);

    // Manager can view & restore, but CANNOT permanently purge!
    expect((await apiJson('DELETE', `/api/v1/recycle-bin/${draftEntryId}`, manager.token)).status).toBe(403);
    expect((await apiJson('POST', '/api/v1/recycle-bin/purge-expired', manager.token)).status).toBe(403);
    const restoreSaleDraft = await apiJson<{ data: { state: string } }>(
      'POST',
      `/api/v1/recycle-bin/${draftEntryId}/restore`,
      manager.token,
    );
    expect(restoreSaleDraft.status).toBe(200);
    expect(restoreSaleDraft.json.data.state).toBe('RESTORED');

    // Cannot restore or purge an already RESTORED entry
    expect((await apiJson('POST', `/api/v1/recycle-bin/${draftEntryId}/restore`, shopA.token)).status).toBe(409);
    expect((await apiJson('DELETE', `/api/v1/recycle-bin/${draftEntryId}`, shopA.token)).status).toBe(409);

    // Verify restored sale draft is live again!
    const liveDraft = await apiJson<{ data: { id: string; label: string } }>(
      'GET',
      `/api/v1/sales/drafts/${saleDraft.json.data.id}`,
      shopA.token,
    );
    expect(liveDraft.status).toBe(200);
    expect(liveDraft.json.data.label).toBe('Draft 100% Rice_Order');

    // 3. Purchase draft auto-hook + source restore sync + permanent purge
    const pDraft = await apiJson<{ data: { id: string; version: number } }>('POST', '/api/v1/purchases/drafts', shopA.token, {
      label: 'PO Draft Rice',
      supplierName: 'Dhaka Mills',
      itemCount: 1,
      grandTotalMinor: 40000,
      cart: { lines: [] },
      operationId: generateUlid(),
    });
    expect(pDraft.status, `pDraft: ${JSON.stringify(pDraft.json)}`).toBe(201);
    const recyclePDraft = await apiJson<{ data: { version: number } }>(
      'DELETE',
      `/api/v1/purchases/drafts/${pDraft.json.data.id}`,
      shopA.token,
      { expectedVersion: pDraft.json.data.version },
    );
    expect(recyclePDraft.status).toBe(200);

    // Restoring via source endpoint syncs recycle_bin_entries to RESTORED
    const sourceRestore = await apiJson<{ data: { version: number } }>(
      'POST',
      `/api/v1/purchases/drafts/${pDraft.json.data.id}/restore`,
      shopA.token,
      { expectedVersion: recyclePDraft.json.data.version },
    );
    expect(sourceRestore.status).toBe(200);
    const pListRestored = await apiJson<{ data: { items: Array<{ state: string; sourceId: string }> } }>(
      'GET',
      '/api/v1/recycle-bin?state=RESTORED&entityKind=PURCHASE_DRAFT',
      shopA.token,
    );
    expect(pListRestored.json.data.items.some((i) => i.sourceId === pDraft.json.data.id)).toBe(true);

    // Archive via /recycle-bin/archive and permanently purge as Owner
    const archPDraft = await apiJson<{ data: { id: string } }>('POST', '/api/v1/recycle-bin/archive', shopA.token, {
      entityKind: 'PURCHASE_DRAFT',
      sourceId: pDraft.json.data.id,
      reason: 'Superseded quote',
    });
    expect(archPDraft.status).toBe(201);
    const purgePDraft = await apiJson<{ data: { entry: { state: string }; hardDeletedSource: boolean } }>(
      'DELETE',
      `/api/v1/recycle-bin/${archPDraft.json.data.id}`,
      shopA.token,
    );
    expect(purgePDraft.status).toBe(200);
    expect(purgePDraft.json.data.entry.state).toBe('PURGED');
    expect(purgePDraft.json.data.hardDeletedSource).toBe(true);
    expect((await apiJson('DELETE', `/api/v1/recycle-bin/${archPDraft.json.data.id}`, shopA.token)).status).toBe(409);

    // 4. Master records archive & restore (PRODUCT, PARTY, EXPENSE_CATEGORY, CATEGORY, BRAND, UNIT)
    // System-reserved expense category cannot be archived
    const sysExpCats = await apiJson<{ data: Array<{ id: string; isSystem: boolean }> }>(
      'GET',
      '/api/v1/expenses/categories',
      shopA.token,
    );
    expect(sysExpCats.status).toBe(200);
    const sysExpCat = sysExpCats.json.data.find((c) => c.isSystem)!;
    expect(sysExpCat).toBeDefined();
    const sysExpArch = await apiJson<{ error: { code: string } }>('POST', '/api/v1/recycle-bin/archive', shopA.token, {
      entityKind: 'EXPENSE_CATEGORY',
      sourceId: sysExpCat.id,
    });
    expect(sysExpArch.status).toBe(409);
    expect(sysExpArch.json.error.code).toBe('SYSTEM_RESERVED');

    // Archive & restore customer party
    const archParty = await apiJson<{ data: { id: string } }>('POST', '/api/v1/recycle-bin/archive', shopA.token, {
      entityKind: 'PARTY',
      sourceId: seeded.customerId,
      reason: 'Inactive customer',
    });
    expect(archParty.status).toBe(201);
    expect((await apiJson('POST', '/api/v1/recycle-bin/archive', shopA.token, { entityKind: 'PARTY', sourceId: seeded.customerId })).status).toBe(409);
    expect((await apiJson('POST', `/api/v1/recycle-bin/${archParty.json.data.id}/restore`, shopA.token)).status).toBe(200);

    // Create custom expense category -> archive -> restore -> re-archive -> purge (hard-deletes unreferenced)
    const expCat = await apiJson<{ data: { id: string } }>('POST', '/api/v1/expenses/categories', shopA.token, {
      name: 'Temp Promo Category',
    });
    expect(expCat.status).toBe(201);
    const archExpCat = await apiJson<{ data: { id: string } }>('POST', '/api/v1/recycle-bin/archive', shopA.token, {
      entityKind: 'EXPENSE_CATEGORY',
      sourceId: expCat.json.data.id,
    });
    expect(archExpCat.status).toBe(201);
    expect((await apiJson('POST', `/api/v1/recycle-bin/${archExpCat.json.data.id}/restore`, shopA.token)).status).toBe(200);
    const archExpCat2 = await apiJson<{ data: { id: string } }>('POST', '/api/v1/recycle-bin/archive', shopA.token, {
      entityKind: 'EXPENSE_CATEGORY',
      sourceId: expCat.json.data.id,
    });
    const purgeExpCat = await apiJson<{ data: { hardDeletedSource: boolean } }>(
      'DELETE',
      `/api/v1/recycle-bin/${archExpCat2.json.data.id}`,
      shopA.token,
    );
    expect(purgeExpCat.status).toBe(200);
    expect(purgeExpCat.json.data.hardDeletedSource).toBe(true);

    // Archive Category, Brand, Unit -> test duplicate-name restore conflict on Brand -> restore all
    const archCat = await apiJson<{ data: { id: string } }>('POST', '/api/v1/recycle-bin/archive', shopA.token, {
      entityKind: 'CATEGORY',
      sourceId: seeded.categoryId,
    });
    const archBrand = await apiJson<{ data: { id: string } }>('POST', '/api/v1/recycle-bin/archive', shopA.token, {
      entityKind: 'BRAND',
      sourceId: seeded.brandId,
    });
    const archUnit = await apiJson<{ data: { id: string } }>('POST', '/api/v1/recycle-bin/archive', shopA.token, {
      entityKind: 'UNIT',
      sourceId: seeded.unitId,
    });
    expect(archCat.status).toBe(201);
    expect(archBrand.status).toBe(201);
    expect(archUnit.status).toBe(201);

    // Create a brand with the same name while original is archived -> restore returns 409 RESTORE_CONFLICT
    const dupBrand = await apiJson<{ data: { id: string } }>('POST', '/api/v1/catalog/brands', shopA.token, {
      name: 'Offline Test Brand',
    });
    expect(dupBrand.status).toBe(201);
    const conflictBrand = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/recycle-bin/${archBrand.json.data.id}/restore`,
      shopA.token,
    );
    expect(conflictBrand.status).toBe(409);
    expect(conflictBrand.json.error.code).toBe('RESTORE_CONFLICT');

    expect((await apiJson('POST', `/api/v1/recycle-bin/${archCat.json.data.id}/restore`, shopA.token)).status).toBe(200);
    expect((await apiJson('POST', `/api/v1/recycle-bin/${archUnit.json.data.id}/restore`, shopA.token)).status).toBe(200);

    // Archive unreferenced product vs referenced product purge safety
    const unrefProd = await apiJson<{ data: { id: string } }>('POST', '/api/v1/products/rich', shopA.token, {
      name: 'Unused Item',
      nameBn: null,
      productType: 'STANDARD',
      sku: 'UNUSED-8C',
      barcode: null,
      description: null,
      baseUnitId: seeded.unitId,
      brandId: null,
      categoryId: null,
      sellingPriceMinor: 1000,
      purchasePriceMinor: 500,
      minStockQty: 0,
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
    expect(unrefProd.status, `unrefProd: ${JSON.stringify(unrefProd.json)}`).toBe(201);
    const archUnref = await apiJson<{ data: { id: string } }>('POST', '/api/v1/recycle-bin/archive', shopA.token, {
      entityKind: 'PRODUCT',
      sourceId: unrefProd.json.data.id,
    });
    expect(archUnref.status).toBe(201);
    const purgeUnref = await apiJson<{ data: { hardDeletedSource: boolean } }>(
      'DELETE',
      `/api/v1/recycle-bin/${archUnref.json.data.id}`,
      shopA.token,
    );
    expect(purgeUnref.status).toBe(200);
    expect(purgeUnref.json.data.hardDeletedSource).toBe(true);

    // Referenced product (has stock lot) -> archive -> purge keeps FK row (hardDeletedSource: false)
    const archRefProd = await apiJson<{ data: { id: string } }>('POST', '/api/v1/recycle-bin/archive', shopA.token, {
      entityKind: 'PRODUCT',
      sourceId: seeded.productId,
    });
    expect(archRefProd.status).toBe(201);
    const purgeRef = await apiJson<{ data: { hardDeletedSource: boolean } }>(
      'DELETE',
      `/api/v1/recycle-bin/${archRefProd.json.data.id}`,
      shopA.token,
    );
    expect(purgeRef.status).toBe(200);
    expect(purgeRef.json.data.hardDeletedSource).toBe(false);

    // 5. Automated 30-Day Expiry Purge via TenantDO RPC & API
    const stub = testEnv.TENANT.get(testEnv.TENANT.idFromName(shopA.tenantId));
    const futureMs = Date.now() + 31 * 86_400_000;
    const expiredRes = await stub.purgeExpiredRecycleBin(shopA.tenantId, shopA.userId, { nowMs: futureMs });
    expect(expiredRes.ok).toBe(true);
    if (expiredRes.ok) {
      expect(expiredRes.data.expiredCount).toBeGreaterThanOrEqual(1);
    }

    // List ALL & pagination & validation error checks
    const allList = await apiJson<{ data: { items: unknown[]; nextCursor: string | null; counts: { expired: number; purged: number; restored: number } } }>(
      'GET',
      '/api/v1/recycle-bin?state=ALL&limit=2',
      shopA.token,
    );
    expect(allList.status).toBe(200);
    expect(allList.json.data.items.length).toBe(2);
    expect(allList.json.data.nextCursor).toBeTruthy();
    expect(allList.json.data.counts.expired).toBeGreaterThanOrEqual(1);
    expect(allList.json.data.counts.purged).toBeGreaterThanOrEqual(3);
    expect(allList.json.data.counts.restored).toBeGreaterThanOrEqual(4);

    // Invalid query filters -> 400
    expect((await apiJson('GET', '/api/v1/recycle-bin?state=INVALID', shopA.token)).status).toBe(400);
    expect((await apiJson('GET', '/api/v1/recycle-bin?entityKind=INVALID', shopA.token)).status).toBe(400);
    expect((await apiJson('GET', '/api/v1/recycle-bin?module=INVALID', shopA.token)).status).toBe(400);
    expect((await apiJson('GET', '/api/v1/recycle-bin?cursor=not-a-ulid', shopA.token)).status).toBe(400);
    expect((await apiJson('GET', '/api/v1/recycle-bin/not-a-ulid', shopA.token)).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/recycle-bin/purge-expired', shopA.token)).status).toBe(200);
  });
});

describe('Phase 8C-1 (MOD-020): Single-Writer Offline Devices, Snapshot, Authoritative Sync Replay & Typed Conflicts', () => {
  it('enforces single-writer DB constraint, offline-user whitelist, cost withholding, replay idempotency, typed conflict resolution & force-revoke quarantine', async () => {
    const shopA = await signupShop('01789200001', 'Karnaphuli Traders');
    const shopB = await signupShop('01789200002', 'Surma Traders');
    const cashier = await createStaffWithRole(shopA.token, 'cashier', '01789200003', 'Counter Cashier');
    const manager = await createStaffWithRole(shopA.token, 'manager', '01789200004', 'Floor Manager');
    const seeded = await seedProductAndCustomer(shopA.token);

    const devAKey = 'devkey-counter-a-0123456789abcdef';
    const devBKey = 'devkey-counter-b-0123456789abcdef';

    // 1. Register Device A & Device B, report PWA storage gate, request approval
    const st0 = await apiJson<{ data: { device: unknown; activeDeviceId: string | null; canApprove: boolean } }>(
      'GET',
      '/api/v1/offline/status',
      shopA.token,
      undefined,
      { 'X-Device-Key': devAKey },
    );
    expect(st0.status).toBe(200);
    expect(st0.json.data.device).toBeNull();
    expect(st0.json.data.activeDeviceId).toBeNull();
    expect(st0.json.data.canApprove).toBe(true);

    const regA = await apiJson<{ data: { id: string; status: string; isThisDevice: boolean } }>(
      'POST',
      '/api/v1/offline/devices/register',
      shopA.token,
      {
        publicKey: `${devAKey}-pubkey-ecdsa-p256`,
        deviceKey: devAKey,
        name: 'Front Counter PC',
        platform: 'Chrome 126 / Windows 11',
      },
    );
    expect(regA.status).toBe(201);
    expect(regA.json.data.status).toBe('REGISTERED');
    const devAId = regA.json.data.id;

    // Idempotent re-register updates lastSeenAt
    const regA2 = await apiJson<{ data: { id: string } }>('POST', '/api/v1/offline/devices/register', shopA.token, {
      publicKey: `${devAKey}-pubkey-ecdsa-p256`,
      deviceKey: devAKey,
      name: 'Front Counter PC',
      platform: 'Chrome 127 / Windows 11',
    });
    expect(regA2.status).toBe(201);
    expect(regA2.json.data.id).toBe(devAId);

    const gateA = await apiJson<{ data: { gateInstalled: boolean; gatePersisted: boolean } }>(
      'POST',
      '/api/v1/offline/devices/gate',
      shopA.token,
      { deviceKey: devAKey, installed: true, persisted: true, availableBytes: 500_000_000 },
    );
    expect(gateA.status).toBe(200);
    expect(gateA.json.data.gateInstalled).toBe(true);
    expect(gateA.json.data.gatePersisted).toBe(true);

    const reqA = await apiJson<{ data: { status: string } }>('POST', '/api/v1/offline/devices/request', shopA.token, {
      deviceKey: devAKey,
    });
    expect(reqA.status).toBe(200);
    expect(reqA.json.data.status).toBe('PENDING_APPROVAL');

    const regB = await apiJson<{ data: { id: string } }>('POST', '/api/v1/offline/devices/register', shopA.token, {
      publicKey: `${devBKey}-pubkey-ecdsa-p256`,
      deviceKey: devBKey,
      name: 'Backup Tablet',
      platform: 'Chrome / Android',
    });
    expect(regB.status).toBe(201);
    const devBId = regB.json.data.id;

    // RBAC: Manager & Cashier CANNOT approve, rename, revoke, or set offline users
    expect((await apiJson('POST', '/api/v1/offline/devices/approve', manager.token, { deviceId: devAId })).status).toBe(403);
    expect((await apiJson('POST', '/api/v1/offline/devices/approve', cashier.token, { deviceId: devAId })).status).toBe(403);

    // Owner approves Device A -> ACTIVE, gets DEV-01 & 200-invoice block
    const appA = await apiJson<{
      data: { id: string; status: string; deviceCode: string; invoiceBlockStart: number; invoiceBlockSize: number };
    }>('POST', '/api/v1/offline/devices/approve', shopA.token, { deviceId: devAId, name: 'Main POS Terminal' });
    expect(appA.status).toBe(200);
    expect(appA.json.data.status).toBe('ACTIVE');
    expect(appA.json.data.deviceCode).toBe('DEV-01');
    expect(appA.json.data.invoiceBlockStart).toBe(1);
    expect(appA.json.data.invoiceBlockSize).toBe(200);

    // Single-Writer DB rule: Approving Device B while Device A is ACTIVE fails with 409 OFFLINE_WRITER_ALREADY_ACTIVE!
    const appB = await apiJson<{ error: { code: string } }>('POST', '/api/v1/offline/devices/approve', shopA.token, {
      deviceId: devBId,
    });
    expect(appB.status).toBe(409);
    expect(appB.json.error.code).toBe('OFFLINE_WRITER_ALREADY_ACTIVE');

    // Rename Device A
    const renA = await apiJson<{ data: { name: string } }>('POST', '/api/v1/offline/devices/rename', shopA.token, {
      deviceId: devAId,
      name: 'Main POS Counter 1',
    });
    expect(renA.status).toBe(200);
    expect(renA.json.data.name).toBe('Main POS Counter 1');

    // 2. Offline-user whitelist & Snapshot cost withholding
    // Cashier not yet whitelisted -> 403 OFFLINE_USER_NOT_AUTHORIZED on snapshot
    const snapDenied = await apiJson<{ error: { code: string } }>(
      'GET',
      '/api/v1/offline/snapshot',
      cashier.token,
      undefined,
      { 'X-Device-Key': devAKey },
    );
    expect(snapDenied.status).toBe(403);
    expect(snapDenied.json.error.code).toBe('OFFLINE_USER_NOT_AUTHORIZED');

    // Owner whitelists Cashier on Device A
    const usersBefore = await apiJson<{ data: { users: unknown[]; candidates: Array<{ userId: string }> } }>(
      'GET',
      `/api/v1/offline/${devAId}/offline-users`,
      shopA.token,
    );
    expect(usersBefore.status).toBe(200);
    expect(usersBefore.json.data.candidates.some((c) => c.userId === cashier.userId)).toBe(true);

    const setUsers = await apiJson<{ data: { users: Array<{ userId: string }> } }>(
      'PUT',
      `/api/v1/offline/${devAId}/offline-users`,
      shopA.token,
      { userIds: [shopA.userId, cashier.userId] },
    );
    expect(setUsers.status).toBe(200);
    expect(setUsers.json.data.users.length).toBe(2);

    // Cashier downloads snapshot -> succeeds, cost WITHHELD (unitCostSubminor === null), zero password/PIN hashes!
    const snapCashier = await apiJson<{
      data: {
        includes: { cost: boolean };
        products: Array<{ id: string; unitCostSubminor: number | null; stockQtyMilli: number }>;
        customers: Array<{ id: string }>;
        moneyAccounts: Array<{ code: string }>;
        users: Array<Record<string, unknown>>;
      };
    }>('GET', '/api/v1/offline/snapshot', cashier.token, undefined, { 'X-Device-Key': devAKey });
    expect(snapCashier.status).toBe(200);
    expect(snapCashier.json.data.includes.cost).toBe(false);
    const snapProd = snapCashier.json.data.products.find((p) => p.id === seeded.productId)!;
    expect(snapProd.unitCostSubminor).toBeNull();
    expect(snapProd.stockQtyMilli).toBe(10_000);
    expect(snapCashier.json.data.users[0]).not.toHaveProperty('pinHash');
    expect(snapCashier.json.data.users[0]).not.toHaveProperty('passwordHash');

    // Owner snapshot includes cost
    const snapOwner = await apiJson<{ data: { includes: { cost: boolean }; products: Array<{ id: string; unitCostSubminor: number | null }> } }>(
      'GET',
      '/api/v1/offline/snapshot',
      shopA.token,
      undefined,
      { 'X-Device-Key': devAKey },
    );
    expect(snapOwner.status).toBe(200);
    expect(snapOwner.json.data.includes.cost).toBe(true);
    expect(snapOwner.json.data.products.find((p) => p.id === seeded.productId)!.unitCostSubminor).toBe(4_000_000);

    // Report snapshot storage telemetry
    const repSnap = await apiJson<{ data: { storedSnapshotBytes: number; snapshotElapsedMs: number } }>(
      'POST',
      '/api/v1/offline/snapshot/report',
      cashier.token,
      { deviceKey: devAKey, storedBytes: 42000, usageBytes: 120000, quotaBytes: 500000000, elapsedMs: 145 },
    );
    expect(repSnap.status).toBe(200);
    expect(repSnap.json.data.storedSnapshotBytes).toBe(42000);

    // 3. Authoritative Sync Push: SALE_CREATE + CUSTOMER_RECEIPT_RECORD + Idempotent DUPLICATE + PAYLOAD_MISMATCH
    const saleOpId = generateUlid();
    const salePayload = {
      partyId: seeded.customerId,
      businessDate: '2026-12-01',
      lines: [
        {
          productId: seeded.productId,
          qtyMilli: 2_000,
          unitPriceMinor: 50000,
        },
      ],
      payments: [{ accountCode: 'CASH:MAIN', amountMinor: 60000 }],
      notes: 'Offline POS sale #1',
    };

    const receiptOpId = generateUlid();
    const receiptPayload = {
      customerPartyId: seeded.customerId,
      accountCode: 'CASH:MAIN',
      amountMinor: 20000,
      businessDate: '2026-12-01',
      note: 'Offline partial due collection',
    };

    const push1 = await apiJson<{
      data: {
        wireVersion: number;
        results: Array<{
          operationId: string;
          outcome: string;
          documentId: string | null;
          documentNumber: string | null;
          divergence: Record<string, number> | null;
        }>;
        openConflicts: number;
      };
    }>('POST', '/api/v1/sync/push', cashier.token, {
      wireVersion: 1,
      deviceKey: devAKey,
      operations: [
        {
          operationId: saleOpId,
          localSeq: 1,
          type: 'SALE_CREATE',
          payload: salePayload,
          context: { userId: cashier.userId, businessDate: '2026-12-01', deviceCreatedAt: '2026-12-01T10:00:00.000Z' },
          documentNumber: 'INV-OFF-0001',
          // Intentionally report slightly off client grandTotalMinor to verify divergence reporting!
          clientResultDigest: { grandTotalMinor: 99000, paidMinor: 60000, dueMinor: 39000 },
        },
        {
          operationId: receiptOpId,
          localSeq: 2,
          type: 'CUSTOMER_RECEIPT_RECORD',
          payload: receiptPayload,
          context: { userId: cashier.userId, businessDate: '2026-12-01', deviceCreatedAt: '2026-12-01T10:05:00.000Z' },
        },
      ],
    });
    expect(push1.status).toBe(200);
    expect(push1.json.data.results[0].outcome).toBe('APPLIED');
    expect(push1.json.data.results[0].documentNumber).toBeTruthy();
    expect(push1.json.data.results[0].divergence).toEqual({ grandTotalMinor: 1000, dueMinor: 1000 });
    expect(push1.json.data.results[1].outcome).toBe('APPLIED');
    expect(push1.json.data.openConflicts).toBe(0);

    // Exact retry with same operationId + same payload -> DUPLICATE (zero double stock deduction!)
    const pushDup = await apiJson<{ data: { results: Array<{ outcome: string; documentId: string }> } }>(
      'POST',
      '/api/v1/sync/push',
      cashier.token,
      {
        wireVersion: 1,
        deviceKey: devAKey,
        operations: [
          {
            operationId: saleOpId,
            localSeq: 1,
            type: 'SALE_CREATE',
            payload: salePayload,
            context: { userId: cashier.userId, businessDate: '2026-12-01', deviceCreatedAt: '2026-12-01T10:00:00.000Z' },
          },
        ],
      },
    );
    expect(pushDup.status).toBe(200);
    expect(pushDup.json.data.results[0].outcome).toBe('DUPLICATE');
    expect(pushDup.json.data.results[0].documentId).toBe(push1.json.data.results[0].documentId);

    // Tampered payload on same operationId -> CONFLICT (PAYLOAD_MISMATCH)
    const pushTamper = await apiJson<{ data: { results: Array<{ outcome: string; reasonCode: string }> } }>(
      'POST',
      '/api/v1/sync/push',
      cashier.token,
      {
        wireVersion: 1,
        deviceKey: devAKey,
        operations: [
          {
            operationId: saleOpId,
            localSeq: 1,
            type: 'SALE_CREATE',
            payload: { ...salePayload, notes: 'Altered payload' },
            context: { userId: cashier.userId, businessDate: '2026-12-01', deviceCreatedAt: '2026-12-01T10:00:00.000Z' },
          },
        ],
      },
    );
    expect(pushTamper.status).toBe(200);
    expect(pushTamper.json.data.results[0].outcome).toBe('CONFLICT');
    expect(pushTamper.json.data.results[0].reasonCode).toBe('PAYLOAD_MISMATCH');

    // Verify stock deducted ONCE (10 - 2 = 8 units)
    const prodCheck = await apiJson<{ data: { stockQty: number } }>(
      'GET',
      `/api/v1/products/${seeded.productId}`,
      shopA.token,
    );
    expect(prodCheck.status).toBe(200);
    expect(prodCheck.json.data.stockQty).toBe(8_000);

    // 4. Typed Conflicts & Resolution (INSUFFICIENT_STOCK -> RETRY_AS_IS, PERIOD_LOCKED -> RETRY_WITH_PATCH, CASH_SESSION_REQUIRED -> DISCARD)
    const stockConflictOpId = generateUlid();
    const pushStockConflict = await apiJson<{
      data: { results: Array<{ outcome: string; reasonCode: string; conflictId: string }> };
    }>('POST', '/api/v1/sync/push', cashier.token, {
      wireVersion: 1,
      deviceKey: devAKey,
      operations: [
        {
          operationId: stockConflictOpId,
          localSeq: 3,
          type: 'SALE_CREATE',
          payload: {
            partyId: seeded.customerId,
            businessDate: '2026-12-01',
            lines: [{ productId: seeded.productId, qtyMilli: 15_000, unitPriceMinor: 50000 }],
            payments: [{ accountCode: 'CASH:MAIN', amountMinor: 750000 }],
          },
          context: { userId: cashier.userId, businessDate: '2026-12-01', deviceCreatedAt: '2026-12-01T11:00:00.000Z' },
        },
      ],
    });
    expect(pushStockConflict.status).toBe(200);
    expect(pushStockConflict.json.data.results[0].outcome).toBe('CONFLICT');
    expect(pushStockConflict.json.data.results[0].reasonCode).toBe('INSUFFICIENT_STOCK');
    const stockConflictId = pushStockConflict.json.data.results[0].conflictId;

    // Retrying while stock is still short -> 409 CONFLICT_RETRY_FAILED (increments attempts!)
    const retryFail = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/sync/conflicts/${stockConflictId}/resolve`,
      manager.token,
      { resolution: 'RETRY_AS_IS' },
    );
    expect(retryFail.status).toBe(409);
    expect(retryFail.json.error.code).toBe('CONFLICT_RETRY_FAILED');

    // Replenish stock (+20 units -> 28 units) -> RETRY_AS_IS succeeds atomically!
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/inventory/adjustments',
          shopA.token,
          {
            productId: seeded.productId,
            qtyDelta: 20_000,
            reason: 'RECOUNT',
            note: 'Replenish stock',
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(201);

    const retryOk = await apiJson<{
      data: { status: string; resolution: string; resolvedDocumentNumber: string; attempts: number };
    }>('POST', `/api/v1/sync/conflicts/${stockConflictId}/resolve`, manager.token, {
      resolution: 'RETRY_AS_IS',
      reason: 'Stock received and posted',
    });
    expect(retryOk.status).toBe(200);
    expect(retryOk.json.data.status).toBe('RESOLVED');
    expect(retryOk.json.data.resolvedDocumentNumber).toBeTruthy();
    expect(retryOk.json.data.attempts).toBe(3);

    // Close period through 2026-11-30 -> push backdated sale -> PERIOD_LOCKED conflict -> RETRY_WITH_PATCH with open date!
    expect(
      (
        await apiJson('POST', '/api/v1/periods/close', shopA.token, {
          lockedThroughDate: '2026-11-30',
          note: 'Nov close',
        })
      ).status,
    ).toBe(201);

    const lockedOpId = generateUlid();
    const pushLocked = await apiJson<{ data: { results: Array<{ reasonCode: string; conflictId: string }> } }>(
      'POST',
      '/api/v1/sync/push',
      shopA.token,
      {
        wireVersion: 1,
        deviceKey: devAKey,
        operations: [
          {
            operationId: lockedOpId,
            localSeq: 4,
            type: 'SALE_CREATE',
            payload: {
              partyId: seeded.customerId,
              businessDate: '2026-11-15',
              lines: [{ productId: seeded.productId, qtyMilli: 1_000, unitPriceMinor: 50000 }],
              payments: [{ accountCode: 'CASH:MAIN', amountMinor: 50000 }],
            },
            context: { userId: shopA.userId, businessDate: '2026-11-15', deviceCreatedAt: '2026-11-15T10:00:00.000Z' },
          },
        ],
      },
    );
    expect(pushLocked.status).toBe(200);
    expect(pushLocked.json.data.results[0].reasonCode).toBe('PERIOD_LOCKED');
    const lockedConflictId = pushLocked.json.data.results[0].conflictId;

    // Cashier lacks offline.conflict.resolve -> 403
    expect(
      (
        await apiJson('POST', `/api/v1/sync/conflicts/${lockedConflictId}/resolve`, cashier.token, {
          resolution: 'DISCARD',
          reason: 'Not allowed',
        })
      ).status,
    ).toBe(403);

    // Manager resolves via RETRY_WITH_PATCH changing businessDate to 2026-12-02
    const patchOk = await apiJson<{ data: { status: string; resolvedDocumentId: string } }>(
      'POST',
      `/api/v1/sync/conflicts/${lockedConflictId}/resolve`,
      manager.token,
      {
        resolution: 'RETRY_WITH_PATCH',
        reason: 'Moved to open December period',
        patch: { businessDate: '2026-12-02' },
      },
    );
    expect(patchOk.status).toBe(200);
    expect(patchOk.json.data.status).toBe('RESOLVED');
    expect(patchOk.json.data.resolvedDocumentId).toBeTruthy();

    // Turn Cash Session feature ON (without opening a session) -> CASH_SESSION_REQUIRED -> DISCARD
    expect(
      (
        await apiJson('POST', '/api/v1/settings/value', shopA.token, {
          key: 'cash_session_enabled',
          value: 'on',
        })
      ).status,
    ).toBe(200);

    const sessionConflictPush = await apiJson<{ data: { results: Array<{ reasonCode: string; conflictId: string }> } }>(
      'POST',
      '/api/v1/sync/push',
      shopA.token,
      {
        wireVersion: 1,
        deviceKey: devAKey,
        operations: [
          {
            operationId: generateUlid(),
            localSeq: 5,
            type: 'CUSTOMER_RECEIPT_RECORD',
            payload: {
              customerPartyId: seeded.customerId,
              accountCode: 'CASH:MAIN',
              amountMinor: 5000,
              businessDate: '2026-12-02',
            },
            context: { userId: shopA.userId, businessDate: '2026-12-02', deviceCreatedAt: '2026-12-02T10:00:00.000Z' },
          },
        ],
      },
    );
    expect(sessionConflictPush.status).toBe(200);
    expect(sessionConflictPush.json.data.results[0].reasonCode).toBe('CASH_SESSION_REQUIRED');
    const sessConflictId = sessionConflictPush.json.data.results[0].conflictId;

    const discardRes = await apiJson<{ data: { status: string; resolution: string } }>(
      'POST',
      `/api/v1/sync/conflicts/${sessConflictId}/resolve`,
      manager.token,
      { resolution: 'DISCARD', reason: 'Duplicate manual collection already entered' },
    );
    expect(discardRes.status).toBe(200);
    expect(discardRes.json.data.status).toBe('DISCARDED');

    // 5. Incremental Pull + Sync Status + Conflicts list
    const pullRes = await apiJson<{ data: { changes: Array<{ entity: string; payload: { unitCostSubminor?: unknown } }>; nextCursor: string } }>(
      'GET',
      '/api/v1/sync/pull?limit=50',
      cashier.token,
      undefined,
      { 'X-Device-Key': devAKey },
    );
    expect(pullRes.status).toBe(200);
    expect(pullRes.json.data.changes.length).toBeGreaterThanOrEqual(2);
    const pulledProd = pullRes.json.data.changes.find((c) => c.entity === 'PRODUCT');
    expect(pulledProd?.payload.unitCostSubminor).toBeNull(); // cost withheld for Cashier

    const syncStat = await apiJson<{
      data: { appliedCount: number; openConflictCount: number; resolvedConflictCount: number; discardedCount: number };
    }>('GET', '/api/v1/sync/status', shopA.token, undefined, { 'X-Device-Key': devAKey });
    expect(syncStat.status).toBe(200);
    expect(syncStat.json.data.appliedCount).toBe(4);
    expect(syncStat.json.data.openConflictCount).toBe(0);
    expect(syncStat.json.data.resolvedConflictCount).toBe(2);
    expect(syncStat.json.data.discardedCount).toBe(1);

    const allConflicts = await apiJson<{ data: { items: unknown[] } }>(
      'GET',
      '/api/v1/sync/conflicts?status=ALL',
      shopA.token,
    );
    expect(allConflicts.status).toBe(200);
    expect(allConflicts.json.data.items.length).toBe(3);

    // 6. Graceful Drain -> Auto-Release Single-Writer Slot -> Approve Device B -> Force-Revoke Device B -> Quarantine Push!
    const drainA = await apiJson<{ data: { status: string } }>('POST', '/api/v1/offline/devices/revoke', shopA.token, {
      deviceId: devAId,
      drainFirst: true,
      reason: 'Handing over to Backup Tablet',
    });
    expect(drainA.status).toBe(200);
    expect(drainA.json.data.status).toBe('DRAINING');

    // While DRAINING, Device B still blocked by single-writer rule!
    expect((await apiJson('POST', '/api/v1/offline/devices/approve', shopA.token, { deviceId: devBId })).status).toBe(409);

    // Device A pushes empty queue with queueEmpty: true -> auto-transitions DRAINING -> REVOKED!
    const finishDrain = await apiJson<{ data: { deviceStatus: string } }>('POST', '/api/v1/sync/push', shopA.token, {
      wireVersion: 1,
      deviceKey: devAKey,
      operations: [],
      queueEmpty: true,
    });
    expect(finishDrain.status).toBe(200);
    expect(finishDrain.json.data.deviceStatus).toBe('REVOKED');

    // Now Device B can be approved!
    const appBOk = await apiJson<{ data: { status: string; deviceCode: string; invoiceBlockStart: number } }>(
      'POST',
      '/api/v1/offline/devices/approve',
      shopA.token,
      { deviceId: devBId },
    );
    expect(appBOk.status).toBe(200);
    expect(appBOk.json.data.status).toBe('ACTIVE');
    expect(appBOk.json.data.deviceCode).toBe('DEV-02');
    expect(appBOk.json.data.invoiceBlockStart).toBe(201);

    // Force-revoke Device B: wrong password -> 401; non-owner -> 403; correct Owner password -> REVOKED + quarantinesPushes=true
    expect(
      (
        await apiJson('POST', '/api/v1/offline/devices/force-revoke', shopA.token, {
          deviceId: devBId,
          password: 'WrongPassword#999',
          reason: 'Tablet stolen from counter',
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await apiJson('POST', '/api/v1/offline/devices/force-revoke', manager.token, {
          deviceId: devBId,
          password: 'StaffPassword#2026!',
          reason: 'Tablet stolen',
        })
      ).status,
    ).toBe(403);

    const forceRevB = await apiJson<{ data: { status: string; quarantinesPushes: boolean } }>(
      'POST',
      '/api/v1/offline/devices/force-revoke',
      shopA.token,
      {
        deviceId: devBId,
        password: shopA.password,
        reason: 'Tablet lost at market',
      },
    );
    expect(forceRevB.status).toBe(200);
    expect(forceRevB.json.data.status).toBe('REVOKED');
    expect(forceRevB.json.data.quarantinesPushes).toBe(true);

    // Force-revoked Device B CANNOT be re-approved or request write again
    expect((await apiJson('POST', '/api/v1/offline/devices/approve', shopA.token, { deviceId: devBId })).status).toBe(409);
    expect((await apiJson('POST', '/api/v1/offline/devices/request', shopA.token, { deviceKey: devBKey })).status).toBe(409);

    // Late push from force-revoked Device B is QUARANTINED (never hits sales/journals!)
    const qPush = await apiJson<{
      data: { results: Array<{ outcome: string; reasonCode: string; conflictId: string }>; openConflicts: number };
    }>('POST', '/api/v1/sync/push', shopA.token, {
      wireVersion: 1,
      deviceKey: devBKey,
      operations: [
        {
          operationId: generateUlid(),
          localSeq: 1,
          type: 'SALE_CREATE',
          payload: { ...salePayload, businessDate: '2026-12-02' },
          context: { userId: shopA.userId, businessDate: '2026-12-02', deviceCreatedAt: '2026-12-02T12:00:00.000Z' },
        },
      ],
    });
    expect(qPush.status).toBe(200);
    expect(qPush.json.data.results[0].outcome).toBe('QUARANTINED');
    expect(qPush.json.data.results[0].reasonCode).toBe('DEVICE_QUARANTINED');
    expect(qPush.json.data.openConflicts).toBe(1);

    // 7. Atomic Replace-Writer (re-approve Device A, then force-replace with Device C)
    expect((await apiJson('POST', '/api/v1/offline/devices/approve', shopA.token, { deviceId: devAId })).status).toBe(200);
    const devCKey = 'devkey-counter-c-0123456789abcdef';
    const regC = await apiJson<{ data: { id: string } }>('POST', '/api/v1/offline/devices/register', shopA.token, {
      publicKey: `${devCKey}-pubkey-ecdsa-p256`,
      deviceKey: devCKey,
      name: 'New POS Laptop',
      platform: 'Chrome / macOS',
    });
    expect(regC.status).toBe(201);
    const replaceOk = await apiJson<{ data: { id: string; status: string; deviceCode: string } }>(
      'POST',
      '/api/v1/offline/devices/replace-writer',
      shopA.token,
      {
        deviceId: regC.json.data.id,
        name: 'Primary Laptop POS',
        forceOldDevice: true,
        password: shopA.password,
        reason: 'Hardware upgrade',
      },
    );
    expect(replaceOk.status).toBe(200);
    expect(replaceOk.json.data.id).toBe(regC.json.data.id);
    expect(replaceOk.json.data.status).toBe('ACTIVE');

    // Cross-tenant isolation: Shop B cannot push using Shop A's device key or list Shop A's devices
    const crossPush = await apiJson<{ error: { code: string } }>('POST', '/api/v1/sync/push', shopB.token, {
      wireVersion: 1,
      deviceKey: devCKey,
      operations: [],
    });
    expect(crossPush.status).toBe(404);
    expect(crossPush.json.error.code).toBe('DEVICE_NOT_REGISTERED');

    const shopBDevices = await apiJson<{ data: { devices: unknown[] } }>('GET', '/api/v1/offline/devices', shopB.token);
    expect(shopBDevices.status).toBe(200);
    expect(shopBDevices.json.data.devices.length).toBe(0);

    // Validation bounds checks
    expect((await apiJson('POST', '/api/v1/sync/push', shopA.token, { wireVersion: 99, deviceKey: devCKey, operations: [] })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/sync/push', shopA.token, { wireVersion: 1, deviceKey: devCKey, operations: [{ operationId: 'bad' }] })).status).toBe(400);
    expect((await apiJson('GET', '/api/v1/sync/conflicts?status=BOGUS', shopA.token)).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/sync/conflicts/not-ulid/resolve', shopA.token, { resolution: 'DISCARD', reason: 'abc' })).status).toBe(400);
  });

  it('D20 exhaustive matrix: Recycle Bin archive/restore/purge edge branches, SKU/barcode/expense-category conflicts, expired recovery 409 & DO alarm() auto-purge', async () => {
    const shop = await signupShop('01789300001', 'Padma Recovery Mart');
    const viewer = await createStaffWithRole(shop.token, 'viewer', '01789300002', 'Padma Viewer');
    const seeded = await seedProductAndCustomer(shop.token);

    // 404 NOT_FOUND for every eligible entityKind
    for (const kind of ['PRODUCT', 'PARTY', 'EXPENSE_CATEGORY', 'CATEGORY', 'BRAND', 'UNIT', 'SALE_DRAFT', 'PURCHASE_DRAFT']) {
      const nf = await apiJson<{ error: { code: string } }>('POST', '/api/v1/recycle-bin/archive', shop.token, {
        entityKind: kind,
        sourceId: generateUlid(),
      });
      expect(nf.status, `404 ${kind}`).toBe(404);
    }

    // Viewer lacks party manage permission -> 403 on PARTY archive
    expect(
      (
        await apiJson('POST', '/api/v1/recycle-bin/archive', viewer.token, {
          entityKind: 'PARTY',
          sourceId: seeded.customerId,
        })
      ).status,
    ).toBe(403);

    // Post a walk-in sale so Walk-In Customer (is_system_reserved = 1) exists, then verify 409 SYSTEM_RESERVED
    const walkInSale = await apiJson('POST', '/api/v1/sales', shop.token, {
      partyId: null,
      businessDate: '2026-12-01',
      lines: [{ productId: seeded.productId, qtyMilli: 1_000, unitPriceMinor: 50000 }],
      payments: [{ accountCode: 'CASH:MAIN', amountMinor: 50000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(walkInSale.status, `walkInSale: ${JSON.stringify(walkInSale.json)}`).toBe(201);

    const stub = testEnv.TENANT.get(testEnv.TENANT.idFromName(shop.tenantId));
    const walkInId = await runInDurableObject(stub, (instance: TenantDO) => {
      const sql = (instance as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
      return sql.exec<{ id: string }>('SELECT id FROM parties WHERE is_system_reserved = 1 LIMIT 1').one().id;
    });
    const walkInArch = await apiJson<{ error: { code: string } }>('POST', '/api/v1/recycle-bin/archive', shop.token, {
      entityKind: 'PARTY',
      sourceId: walkInId,
    });
    expect(walkInArch.status).toBe(409);
    expect(walkInArch.json.error.code).toBe('SYSTEM_RESERVED');

    // Direct /recycle-bin/archive for SALE_DRAFT -> purge (hardDeletedSource: true)
    const sd = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/sales/drafts',
      shop.token,
      { label: 'Direct Archive Draft', customerName: null, itemCount: 1, grandTotalMinor: 1000, cart: { lines: [] } },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(sd.status).toBe(201);
    const archSd = await apiJson<{ data: { id: string } }>('POST', '/api/v1/recycle-bin/archive', shop.token, {
      entityKind: 'SALE_DRAFT',
      sourceId: sd.json.data.id,
      reason: 'Abandoned hold',
    });
    expect(archSd.status).toBe(201);
    const purgeSd = await apiJson<{ data: { hardDeletedSource: boolean } }>(
      'DELETE',
      `/api/v1/recycle-bin/${archSd.json.data.id}`,
      shop.token,
    );
    expect(purgeSd.status).toBe(200);
    expect(purgeSd.json.data.hardDeletedSource).toBe(true);

    // Direct /recycle-bin/archive for PURCHASE_DRAFT -> ALREADY_ARCHIVED 409 -> restore via Recycle Bin!
    const pd = await apiJson<{ data: { id: string } }>('POST', '/api/v1/purchases/drafts', shop.token, {
      label: 'Direct PO Draft',
      supplierName: 'Padma Mills',
      itemCount: 1,
      grandTotalMinor: 25000,
      cart: { lines: [] },
      operationId: generateUlid(),
    });
    expect(pd.status).toBe(201);
    const archPd = await apiJson<{ data: { id: string } }>('POST', '/api/v1/recycle-bin/archive', shop.token, {
      entityKind: 'PURCHASE_DRAFT',
      sourceId: pd.json.data.id,
    });
    expect(archPd.status).toBe(201);
    expect((await apiJson('POST', '/api/v1/recycle-bin/archive', shop.token, { entityKind: 'PURCHASE_DRAFT', sourceId: pd.json.data.id })).status).toBe(409);
    const restPd = await apiJson<{ data: { state: string } }>('POST', `/api/v1/recycle-bin/${archPd.json.data.id}/restore`, shop.token);
    expect(restPd.status).toBe(200);
    expect(restPd.json.data.state).toBe('RESTORED');

    // PRODUCT archive -> ALREADY_ARCHIVED -> restore -> re-archive -> duplicate SKU & barcode RESTORE_CONFLICT!
    const p1 = await apiJson<{ data: { id: string } }>('POST', '/api/v1/products/rich', shop.token, {
      name: 'Tea Pack 500g',
      nameBn: null,
      productType: 'STANDARD',
      sku: 'TEA-8C-500',
      barcode: '8901234567890',
      description: null,
      baseUnitId: seeded.unitId,
      brandId: null,
      categoryId: null,
      sellingPriceMinor: 25000,
      purchasePriceMinor: 20000,
      minStockQty: 0,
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
    expect(p1.status).toBe(201);
    const archP1 = await apiJson<{ data: { id: string } }>('POST', '/api/v1/recycle-bin/archive', shop.token, {
      entityKind: 'PRODUCT',
      sourceId: p1.json.data.id,
    });
    expect(archP1.status).toBe(201);
    expect((await apiJson('POST', '/api/v1/recycle-bin/archive', shop.token, { entityKind: 'PRODUCT', sourceId: p1.json.data.id })).status).toBe(409);
    expect((await apiJson('POST', `/api/v1/recycle-bin/${archP1.json.data.id}/restore`, shop.token)).status).toBe(200);

    // Re-archive p1, then create p2 with same SKU -> restore p1 fails 409 RESTORE_CONFLICT
    const archP1Again = await apiJson<{ data: { id: string } }>('POST', '/api/v1/recycle-bin/archive', shop.token, {
      entityKind: 'PRODUCT',
      sourceId: p1.json.data.id,
    });
    expect(archP1Again.status).toBe(201);
    const p2 = await apiJson<{ data: { id: string } }>('POST', '/api/v1/products/rich', shop.token, {
      name: 'Tea Pack Duplicate SKU',
      nameBn: null,
      productType: 'STANDARD',
      sku: 'TEA-8C-500',
      barcode: null,
      description: null,
      baseUnitId: seeded.unitId,
      brandId: null,
      categoryId: null,
      sellingPriceMinor: 25000,
      purchasePriceMinor: 20000,
      minStockQty: 0,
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
    expect(p2.status).toBe(201);
    const skuConflict = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/recycle-bin/${archP1Again.json.data.id}/restore`,
      shop.token,
    );
    expect(skuConflict.status).toBe(409);
    expect(skuConflict.json.error.code).toBe('RESTORE_CONFLICT');

    // EXPENSE_CATEGORY ALREADY_ARCHIVED 409 + restore
    const ec1 = await apiJson<{ data: { id: string } }>('POST', '/api/v1/expenses/categories', shop.token, { name: 'Courier Fee' });
    expect(ec1.status).toBe(201);
    const archEc1 = await apiJson<{ data: { id: string } }>('POST', '/api/v1/recycle-bin/archive', shop.token, {
      entityKind: 'EXPENSE_CATEGORY',
      sourceId: ec1.json.data.id,
    });
    expect(archEc1.status).toBe(201);
    expect((await apiJson('POST', '/api/v1/recycle-bin/archive', shop.token, { entityKind: 'EXPENSE_CATEGORY', sourceId: ec1.json.data.id })).status).toBe(409);
    expect((await apiJson('POST', `/api/v1/recycle-bin/${archEc1.json.data.id}/restore`, shop.token)).status).toBe(200);

    // CATEGORY already archived 409
    const archCat = await apiJson<{ data: { id: string } }>('POST', '/api/v1/recycle-bin/archive', shop.token, {
      entityKind: 'CATEGORY',
      sourceId: seeded.categoryId,
    });
    expect(archCat.status).toBe(201);
    expect((await apiJson('POST', '/api/v1/recycle-bin/archive', shop.token, { entityKind: 'CATEGORY', sourceId: seeded.categoryId })).status).toBe(409);

    // Invalid ULIDs on restore & delete -> 400
    expect((await apiJson('POST', '/api/v1/recycle-bin/not-a-ulid/restore', shop.token)).status).toBe(400);
    expect((await apiJson('DELETE', '/api/v1/recycle-bin/not-a-ulid', shop.token)).status).toBe(400);

    // 409 RECOVERY_EXPIRED on overdue entry + real DO alarm() automated expiry purge (including expired purchase_drafts!)
    const archPdExpire = await apiJson<{ data: { id: string } }>('POST', '/api/v1/recycle-bin/archive', shop.token, {
      entityKind: 'PURCHASE_DRAFT',
      sourceId: pd.json.data.id,
    });
    expect(archPdExpire.status).toBe(201);

    await runInDurableObject(stub, async (instance: TenantDO) => {
      const storage = (instance as unknown as { ctx: DurableObjectState }).ctx.storage;
      const pastMs = Date.now() - 10_000;
      storage.sql.exec('UPDATE recycle_bin_entries SET expires_epoch_ms = ? WHERE id = ?', pastMs, archPdExpire.json.data.id);
      storage.sql.exec('UPDATE purchase_drafts SET recoverable_until_epoch_ms = ? WHERE id = ?', pastMs, pd.json.data.id);
      await storage.setAlarm(Date.now() + 10);
    });

    // Attempting to restore overdue item returns 409 RECOVERY_EXPIRED
    const expiredRestore = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/recycle-bin/${archPdExpire.json.data.id}/restore`,
      shop.token,
    );
    expect(expiredRestore.status).toBe(409);
    expect(expiredRestore.json.error.code).toBe('RECOVERY_EXPIRED');

    // Run DO alarm() -> auto-purges expired recycle_bin_entries & expired purchase_drafts!
    const alarmRan = await runDurableObjectAlarm(stub);
    expect(alarmRan).toBe(true);
    const afterAlarm = await apiJson<{ data: { state: string } }>(
      'GET',
      `/api/v1/recycle-bin/${archPdExpire.json.data.id}`,
      shop.token,
    );
    expect(afterAlarm.status).toBe(200);
    expect(afterAlarm.json.data.state).toBe('EXPIRED');
    const deletedPdCheck = await apiJson('GET', `/api/v1/purchases/drafts/${pd.json.data.id}`, shop.token);
    expect(deletedPdCheck.status).toBe(404);
  });

  it('D20 exhaustive matrix: Offline Devices & Sync validation bounds, error classification, pull/conflict pagination, immediate revoke & non-force replace', async () => {
    const shop = await signupShop('01789400001', 'Teesta Offline Mart');
    const cashier = await createStaffWithRole(shop.token, 'cashier', '01789400002', 'Teesta Cashier');
    const seeded = await seedProductAndCustomer(shop.token);

    // Sync status before any device exists -> 404
    expect((await apiJson('GET', '/api/v1/sync/status', shop.token)).status).toBe(404);

    // Validation: whitespace deviceKey -> 400; invalid deviceId ULID -> 400; unknown deviceId -> 404
    expect(
      (
        await apiJson('POST', '/api/v1/offline/devices/register', shop.token, {
          publicKey: 'pubkey-with-valid-length-123456',
          deviceKey: 'bad key with spaces',
          name: 'Bad Key PC',
          platform: 'Chrome',
        })
      ).status,
    ).toBe(400);
    expect((await apiJson('POST', '/api/v1/offline/devices/approve', shop.token, { deviceId: 'bad-ulid' })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/offline/devices/approve', shop.token, { deviceId: generateUlid() })).status).toBe(404);

    // Register omitting deviceKey (derived from publicKey) + listOfflineDevices
    const pubKey1 = 'ecdsa-p256-teesta-device-001-key';
    const reg1 = await apiJson<{ data: { id: string } }>('POST', '/api/v1/offline/devices/register', shop.token, {
      publicKey: pubKey1,
      name: 'Teesta POS 1',
      platform: 'Chrome / Linux',
    });
    expect(reg1.status).toBe(201);
    const dev1Id = reg1.json.data.id;

    const list1 = await apiJson<{ data: { devices: Array<{ id: string; isThisDevice: boolean }>; activeDeviceId: string | null } }>(
      'GET',
      '/api/v1/offline/devices',
      shop.token,
      undefined,
      { 'X-Device-Key': pubKey1 },
    );
    expect(list1.status).toBe(200);
    expect(list1.json.data.devices.length).toBe(1);
    expect(list1.json.data.devices[0].isThisDevice).toBe(true);
    expect(list1.json.data.activeDeviceId).toBeNull();

    // Gate validation bounds
    expect((await apiJson('POST', '/api/v1/offline/devices/gate', shop.token, { deviceKey: pubKey1, installed: 'yes', persisted: true })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/offline/devices/gate', shop.token, { deviceKey: pubKey1, installed: true, persisted: 'no' })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/offline/devices/gate', shop.token, { deviceKey: pubKey1, installed: true, persisted: true, availableBytes: -5 })).status).toBe(400);

    // Snapshot & pull & push denied while REGISTERED (not ACTIVE) -> 403 DEVICE_NOT_ACTIVE
    expect((await apiJson('GET', '/api/v1/offline/snapshot', shop.token, undefined, { 'X-Device-Key': pubKey1 })).status).toBe(403);
    expect((await apiJson('GET', '/api/v1/sync/pull', shop.token, undefined, { 'X-Device-Key': pubKey1 })).status).toBe(403);
    expect(
      (
        await apiJson('POST', '/api/v1/sync/push', shop.token, {
          wireVersion: 1,
          deviceKey: pubKey1,
          operations: [],
        })
      ).status,
    ).toBe(403);

    // Approve Device 1 -> request on already ACTIVE -> 409
    expect((await apiJson('POST', '/api/v1/offline/devices/approve', shop.token, { deviceId: dev1Id })).status).toBe(200);
    expect((await apiJson('POST', '/api/v1/offline/devices/request', shop.token, { deviceKey: pubKey1 })).status).toBe(409);

    // offline-users validation errors
    expect((await apiJson('PUT', `/api/v1/offline/${dev1Id}/offline-users`, shop.token, { userIds: 'not-array' })).status).toBe(400);
    expect((await apiJson('PUT', `/api/v1/offline/${dev1Id}/offline-users`, shop.token, { userIds: ['bad-ulid'] })).status).toBe(400);
    expect((await apiJson('PUT', `/api/v1/offline/${dev1Id}/offline-users`, shop.token, { userIds: [generateUlid()] })).status).toBe(400);

    // snapshot/report validation errors
    expect((await apiJson('POST', '/api/v1/offline/snapshot/report', shop.token, { deviceKey: pubKey1, storedBytes: -1, elapsedMs: 10 })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/offline/snapshot/report', shop.token, { deviceKey: pubKey1, elapsedMs: 10 })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/offline/snapshot/report', shop.token, { deviceKey: pubKey1, storedBytes: 100, elapsedMs: -2 })).status).toBe(400);

    // Push validation bounds
    expect((await apiJson('POST', '/api/v1/sync/push', shop.token, { wireVersion: 1, deviceKey: pubKey1, operations: 'bad' })).status).toBe(400);
    expect(
      (
        await apiJson('POST', '/api/v1/sync/push', shop.token, {
          wireVersion: 1,
          deviceKey: pubKey1,
          operations: [{ operationId: generateUlid(), localSeq: 1, type: 'UNKNOWN_OP', payload: {}, context: { userId: shop.userId, businessDate: '2026-12-01', deviceCreatedAt: '2026-12-01T10:00:00Z' } }],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await apiJson('POST', '/api/v1/sync/push', shop.token, {
          wireVersion: 1,
          deviceKey: pubKey1,
          operations: [{ operationId: generateUlid(), localSeq: 1, type: 'SALE_CREATE', payload: 'bad', context: { userId: shop.userId, businessDate: '2026-12-01', deviceCreatedAt: '2026-12-01T10:00:00Z' } }],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await apiJson('POST', '/api/v1/sync/push', shop.token, {
          wireVersion: 1,
          deviceKey: pubKey1,
          operations: [{ operationId: generateUlid(), localSeq: 1, type: 'SALE_CREATE', payload: {}, context: null }],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await apiJson('POST', '/api/v1/sync/push', shop.token, {
          wireVersion: 1,
          deviceKey: pubKey1,
          operations: [{ operationId: generateUlid(), localSeq: 1, type: 'SALE_CREATE', payload: {}, context: { userId: 'bad', businessDate: '2026-12-01', deviceCreatedAt: '2026-12-01T10:00:00Z' } }],
        })
      ).status,
    ).toBe(400);

    // Non-whitelisted userId in operation context -> CONFLICT (PERMISSION_DENIED)
    const unauthOpPush = await apiJson<{ data: { results: Array<{ reasonCode: string }> } }>(
      'POST',
      '/api/v1/sync/push',
      shop.token,
      {
        wireVersion: 1,
        deviceKey: pubKey1,
        operations: [
          {
            operationId: generateUlid(),
            localSeq: 1,
            type: 'SALE_CREATE',
            payload: { partyId: seeded.customerId, businessDate: '2026-12-01', lines: [{ productId: seeded.productId, qtyMilli: 1_000, unitPriceMinor: 50000 }], payments: [] },
            context: { userId: cashier.userId, businessDate: '2026-12-01', deviceCreatedAt: '2026-12-01T10:00:00.000Z' },
          },
        ],
      },
    );
    expect(unauthOpPush.status).toBe(200);
    expect(unauthOpPush.json.data.results[0].reasonCode).toBe('PERMISSION_DENIED');

    // Error classification matrix: ENTITY_NOT_FOUND (unknown account), VALIDATION_ERROR (empty lines), REPLAY_FAILED (credit limit), ENTITY_INACTIVE (archived customer/product)
    const limitedCust = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v2/parties',
      shop.token,
      {
        selectedRole: 'CUSTOMER',
        roles: ['CUSTOMER'],
        name: 'Tight Credit Buyer',
        phone: '01799004455',
        address: null,
        guardianName: null,
        nid: null,
        email: null,
        notes: null,
        customerGroupId: null,
        creditLimitMinor: 1000,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(limitedCust.status).toBe(201);

    const classifyPush = await apiJson<{ data: { results: Array<{ reasonCode: string; conflictId: string }> } }>(
      'POST',
      '/api/v1/sync/push',
      shop.token,
      {
        wireVersion: 1,
        deviceKey: pubKey1,
        operations: [
          {
            operationId: generateUlid(),
            localSeq: 2,
            type: 'SALE_CREATE',
            payload: {
              partyId: seeded.customerId,
              businessDate: '2026-12-01',
              lines: [{ productId: generateUlid(), qtyMilli: 1_000, unitPriceMinor: 50000 }],
              payments: [{ accountCode: 'CASH:MAIN', amountMinor: 50000 }],
            },
            context: { userId: shop.userId, businessDate: '2026-12-01', deviceCreatedAt: '2026-12-01T10:01:00.000Z' },
          },
          {
            operationId: generateUlid(),
            localSeq: 3,
            type: 'SALE_CREATE',
            payload: {
              partyId: seeded.customerId,
              businessDate: '2026-12-01',
              lines: [],
              payments: [],
            },
            context: { userId: shop.userId, businessDate: '2026-12-01', deviceCreatedAt: '2026-12-01T10:02:00.000Z' },
          },
          {
            operationId: generateUlid(),
            localSeq: 4,
            type: 'SALE_CREATE',
            payload: {
              partyId: null,
              businessDate: '2026-12-01',
              lines: [{ productId: seeded.productId, qtyMilli: 1_000, unitPriceMinor: 50000 }],
              payments: [],
            },
            context: { userId: shop.userId, businessDate: '2026-12-01', deviceCreatedAt: '2026-12-01T10:03:00.000Z' },
          },
        ],
      },
    );
    expect(classifyPush.status).toBe(200);
    expect(classifyPush.json.data.results[0].reasonCode).toBe('ENTITY_NOT_FOUND');
    expect(classifyPush.json.data.results[1].reasonCode).toBe('VALIDATION_ERROR');
    expect(classifyPush.json.data.results[2].reasonCode).toBe('REPLAY_FAILED');

    // Archive customer -> ENTITY_INACTIVE; archive product -> ENTITY_INACTIVE
    expect((await apiJson('POST', '/api/v1/recycle-bin/archive', shop.token, { entityKind: 'PARTY', sourceId: limitedCust.json.data.id })).status).toBe(201);
    const inactCustPush = await apiJson<{ data: { results: Array<{ reasonCode: string }> } }>(
      'POST',
      '/api/v1/sync/push',
      shop.token,
      {
        wireVersion: 1,
        deviceKey: pubKey1,
        operations: [
          {
            operationId: generateUlid(),
            localSeq: 5,
            type: 'SALE_CREATE',
            payload: {
              partyId: limitedCust.json.data.id,
              businessDate: '2026-12-01',
              lines: [{ productId: seeded.productId, qtyMilli: 1_000, unitPriceMinor: 50000 }],
              payments: [{ accountCode: 'CASH:MAIN', amountMinor: 50000 }],
            },
            context: { userId: shop.userId, businessDate: '2026-12-01', deviceCreatedAt: '2026-12-01T10:04:00.000Z' },
          },
        ],
      },
    );
    expect(inactCustPush.status).toBe(200);
    expect(inactCustPush.json.data.results[0].reasonCode).toBe('ENTITY_INACTIVE');

    // Post a valid sale so recentSales is populated in snapshot, then archive product -> ENTITY_INACTIVE
    const okSale = await apiJson('POST', '/api/v1/sales', shop.token, {
      partyId: seeded.customerId,
      businessDate: '2026-12-01',
      lines: [{ productId: seeded.productId, qtyMilli: 1_000, unitPriceMinor: 50000 }],
      payments: [{ accountCode: 'CASH:MAIN', amountMinor: 50000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(okSale.status).toBe(201);

    const snapWithSales = await apiJson<{ data: { recentSales: Array<{ number: string }> } }>(
      'GET',
      '/api/v1/offline/snapshot',
      shop.token,
      undefined,
      { 'X-Device-Key': pubKey1 },
    );
    expect(snapWithSales.status).toBe(200);
    expect(snapWithSales.json.data.recentSales.length).toBeGreaterThanOrEqual(1);

    expect((await apiJson('POST', '/api/v1/recycle-bin/archive', shop.token, { entityKind: 'PRODUCT', sourceId: seeded.productId })).status).toBe(201);
    const inactProdPush = await apiJson<{ data: { results: Array<{ reasonCode: string }> } }>(
      'POST',
      '/api/v1/sync/push',
      shop.token,
      {
        wireVersion: 1,
        deviceKey: pubKey1,
        operations: [
          {
            operationId: generateUlid(),
            localSeq: 6,
            type: 'SALE_CREATE',
            payload: {
              partyId: seeded.customerId,
              businessDate: '2026-12-01',
              lines: [{ productId: seeded.productId, qtyMilli: 1_000, unitPriceMinor: 50000 }],
              payments: [{ accountCode: 'CASH:MAIN', amountMinor: 50000 }],
            },
            context: { userId: shop.userId, businessDate: '2026-12-01', deviceCreatedAt: '2026-12-01T10:05:00.000Z' },
          },
        ],
      },
    );
    expect(inactProdPush.status).toBe(200);
    expect(inactProdPush.json.data.results[0].reasonCode).toBe('ENTITY_NOT_FOUND');

    // Sync pull pagination (limit=1 -> hasMore true) + sync/status without X-Device-Key (active writer fallback)
    const pullPage1 = await apiJson<{ data: { changes: unknown[]; hasMore: boolean; nextCursor: string | null } }>(
      'GET',
      '/api/v1/sync/pull?limit=1',
      shop.token,
      undefined,
      { 'X-Device-Key': pubKey1 },
    );
    expect(pullPage1.status).toBe(200);
    expect(pullPage1.json.data.changes.length).toBe(1);
    expect(pullPage1.json.data.hasMore).toBe(true);
    expect(pullPage1.json.data.nextCursor).toBeTruthy();

    const statFallback = await apiJson<{ data: { deviceId: string; openConflictCount: number } }>(
      'GET',
      '/api/v1/sync/status',
      shop.token,
    );
    expect(statFallback.status).toBe(200);
    expect(statFallback.json.data.deviceId).toBe(dev1Id);
    expect(statFallback.json.data.openConflictCount).toBe(6);

    // Conflicts pagination + cursor validation + resolve error matrix
    const confPage1 = await apiJson<{ data: { items: Array<{ id: string }>; nextCursor: string | null } }>(
      'GET',
      '/api/v1/sync/conflicts?status=OPEN&limit=2',
      shop.token,
    );
    expect(confPage1.status).toBe(200);
    expect(confPage1.json.data.items.length).toBe(2);
    expect(confPage1.json.data.nextCursor).toBeTruthy();
    const confPage2 = await apiJson<{ data: { items: Array<{ id: string }> } }>(
      'GET',
      `/api/v1/sync/conflicts?status=OPEN&limit=2&cursor=${confPage1.json.data.nextCursor}`,
      shop.token,
    );
    expect(confPage2.status).toBe(200);
    expect(confPage2.json.data.items.length).toBe(2);
    expect((await apiJson('GET', '/api/v1/sync/conflicts?cursor=bad-ulid', shop.token)).status).toBe(400);

    const c0 = confPage1.json.data.items[0].id;
    expect((await apiJson('POST', `/api/v1/sync/conflicts/${generateUlid()}/resolve`, shop.token, { resolution: 'DISCARD', reason: 'Missing' })).status).toBe(404);
    expect((await apiJson('POST', `/api/v1/sync/conflicts/${c0}/resolve`, shop.token, { resolution: 'INVALID' })).status).toBe(400);
    expect((await apiJson('POST', `/api/v1/sync/conflicts/${c0}/resolve`, shop.token, { resolution: 'RETRY_WITH_PATCH' })).status).toBe(400);
    expect((await apiJson('POST', `/api/v1/sync/conflicts/${c0}/resolve`, shop.token, { resolution: 'DISCARD', reason: 'x' })).status).toBe(400);
    expect((await apiJson('POST', `/api/v1/sync/conflicts/${c0}/resolve`, shop.token, { resolution: 'DISCARD', reason: 'Valid discard reason' })).status).toBe(200);
    expect((await apiJson('POST', `/api/v1/sync/conflicts/${c0}/resolve`, shop.token, { resolution: 'DISCARD', reason: 'Already discarded' })).status).toBe(409);

    // P0-1: Non-force replace-writer while dev1 is ACTIVE MUST fail 409 OFFLINE_WRITER_ALREADY_ACTIVE (no silent stranding!)
    const pubKey2 = 'ecdsa-p256-teesta-device-002-key';
    const reg2 = await apiJson<{ data: { id: string } }>('POST', '/api/v1/offline/devices/register', shop.token, {
      publicKey: pubKey2,
      name: 'Teesta POS 2',
      platform: 'Chrome / Android',
    });
    expect(reg2.status).toBe(201);
    const nonForceReplace = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/offline/devices/replace-writer',
      shop.token,
      { deviceId: reg2.json.data.id, forceOldDevice: false },
    );
    expect(nonForceReplace.status).toBe(409);
    expect(nonForceReplace.json.error.code).toBe('OFFLINE_WRITER_ALREADY_ACTIVE');

    // P0-1: Truthy non-boolean forceOldDevice ("true" / 1) -> 400 (zero step-up password bypass!)
    expect(
      (
        await apiJson('POST', '/api/v1/offline/devices/replace-writer', shop.token, {
          deviceId: reg2.json.data.id,
          forceOldDevice: 1,
          reason: 'Hijack attempt',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await apiJson('POST', '/api/v1/offline/devices/replace-writer', shop.token, {
          deviceId: reg2.json.data.id,
          forceOldDevice: 'true',
          reason: 'Hijack attempt 2',
        })
      ).status,
    ).toBe(400);

    // P0-1: Revoking ACTIVE device with drainFirst: false -> 409 DRAIN_OR_FORCE_REVOKE_REQUIRED
    const unforcedRevoke = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/offline/devices/revoke',
      shop.token,
      { deviceId: dev1Id, drainFirst: false },
    );
    expect(unforcedRevoke.status).toBe(409);
    expect(unforcedRevoke.json.error.code).toBe('DRAIN_OR_FORCE_REVOKE_REQUIRED');

    // Revoking REGISTERED (non-active) device immediately -> REVOKED + double revoke 409
    const immRevoke = await apiJson<{ data: { status: string } }>('POST', '/api/v1/offline/devices/revoke', shop.token, {
      deviceId: reg2.json.data.id,
      drainFirst: false,
    });
    expect(immRevoke.status).toBe(200);
    expect(immRevoke.json.data.status).toBe('REVOKED');
    expect((await apiJson('POST', '/api/v1/offline/devices/revoke', shop.token, { deviceId: reg2.json.data.id })).status).toBe(409);
  });

  it('Adversarial regression suite: P0-1/P0-2/P0-3/P1/P2 fixes (quarantine RBAC, concurrent resolve, pull PII/cursor, case-insensitive SKU, read-only GET, source sync & reset)', async () => {
    const shop = await signupShop('01789500001', 'Brahmaputra Hardened Mart');
    const manager = await createStaffWithRole(shop.token, 'manager', '01789500002', 'Hardened Manager');
    const cashier = await createStaffWithRole(shop.token, 'cashier', '01789500003', 'Hardened Cashier');
    const viewer = await createStaffWithRole(shop.token, 'viewer', '01789500004', 'Hardened Viewer');
    const seeded = await seedProductAndCustomer(shop.token);

    // Create a pure SUPPLIER party to test P1-1 pull PII isolation
    const supplier = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v2/parties',
      shop.token,
      {
        selectedRole: 'SUPPLIER',
        roles: ['SUPPLIER'],
        name: 'Secret Wholesale Supplier',
        phone: '01799887766',
        address: null,
        guardianName: null,
        nid: null,
        email: null,
        notes: null,
        customerGroupId: null,
        creditLimitMinor: null,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(supplier.status).toBe(201);

    // Register & approve device
    const dKey = 'hardened-pos-device-key-00001';
    const reg = await apiJson<{ data: { id: string } }>('POST', '/api/v1/offline/devices/register', shop.token, {
      publicKey: `${dKey}-ecdsa-pub`,
      deviceKey: dKey,
      name: 'Hardened Terminal',
      platform: 'Chrome / Linux',
    });
    expect(reg.status).toBe(201);
    const devId = reg.json.data.id;

    // P2-3: Re-register with DIFFERENT publicKey -> 409 DEVICE_KEY_MISMATCH
    const hijackReg = await apiJson<{ error: { code: string } }>('POST', '/api/v1/offline/devices/register', shop.token, {
      publicKey: 'attacker-different-public-key-9999',
      deviceKey: dKey,
      name: 'Attacker Terminal',
      platform: 'Firefox',
    });
    expect(hijackReg.status).toBe(409);
    expect(hijackReg.json.error.code).toBe('DEVICE_KEY_MISMATCH');

    expect((await apiJson('POST', '/api/v1/offline/devices/approve', shop.token, { deviceId: devId })).status).toBe(200);

    // P2-3: Cannot whitelist Viewer (lacks offline.sync.push)
    expect((await apiJson('PUT', `/api/v1/offline/${devId}/offline-users`, shop.token, { userIds: [viewer.userId] })).status).toBe(400);

    // P1-1: Unwhitelisted Cashier DENIED on GET /api/v1/sync/pull (403)
    expect((await apiJson('GET', '/api/v1/sync/pull', cashier.token, undefined, { 'X-Device-Key': dKey })).status).toBe(403);

    // P1-3: Cashier calling GET /api/v1/offline/:id/offline-users gets empty candidates (zero staff roster harvest)
    const cashierUsersView = await apiJson<{ data: { candidates: unknown[] } }>(
      'GET',
      `/api/v1/offline/${devId}/offline-users`,
      cashier.token,
    );
    expect(cashierUsersView.status).toBe(200);
    expect(cashierUsersView.json.data.candidates).toEqual([]);

    // Whitelist Owner + Cashier
    expect((await apiJson('PUT', `/api/v1/offline/${devId}/offline-users`, shop.token, { userIds: [shop.userId, cashier.userId] })).status).toBe(200);

    // P1-1: Whitelisted Cashier pull NEVER leaks Supplier PII
    const cashierPull = await apiJson<{ data: { changes: Array<{ entity: string; id: string }>; nextCursor: string } }>(
      'GET',
      '/api/v1/sync/pull?limit=50',
      cashier.token,
      undefined,
      { 'X-Device-Key': dKey },
    );
    expect(cashierPull.status).toBe(200);
    expect(cashierPull.json.data.changes.some((c) => c.id === supplier.json.data.id)).toBe(false);
    expect(cashierPull.json.data.nextCursor).toContain('|');

    // P1-3: Cashier snapshot hides Owner's permissions[] array (only sees own permissions)
    const cashierSnap = await apiJson<{ data: { users: Array<{ id: string; permissions: string[] }> } }>(
      'GET',
      '/api/v1/offline/snapshot',
      cashier.token,
      undefined,
      { 'X-Device-Key': dKey },
    );
    expect(cashierSnap.status).toBe(200);
    const ownerInSnap = cashierSnap.json.data.users.find((u) => u.id === shop.userId)!;
    expect(ownerInSnap.permissions).toEqual([]);

    // P1-4 + P1-5 + P2-3: Strict validation on push (nested operationId stripped, businessDate mismatch 400, bad ISO deviceCreatedAt 400, NaN/float digest 400)
    expect(
      (
        await apiJson('POST', '/api/v1/sync/push', shop.token, {
          wireVersion: 1,
          deviceKey: dKey,
          operations: [
            {
              operationId: generateUlid(),
              localSeq: 1,
              type: 'SALE_CREATE',
              payload: { businessDate: '2026-12-05', lines: [], payments: [] },
              context: { userId: shop.userId, businessDate: '2026-12-01', deviceCreatedAt: '2026-12-01T10:00:00Z' },
            },
          ],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await apiJson('POST', '/api/v1/sync/push', shop.token, {
          wireVersion: 1,
          deviceKey: dKey,
          operations: [
            {
              operationId: generateUlid(),
              localSeq: 1,
              type: 'SALE_CREATE',
              payload: { lines: [], payments: [] },
              context: { userId: shop.userId, businessDate: '2026-12-01', deviceCreatedAt: 'not-a-timestamp' },
            },
          ],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await apiJson('POST', '/api/v1/sync/push', shop.token, {
          wireVersion: 1,
          deviceKey: dKey,
          operations: [
            {
              operationId: generateUlid(),
              localSeq: 1,
              type: 'SALE_CREATE',
              payload: { lines: [], payments: [] },
              context: { userId: shop.userId, businessDate: '2026-12-01', deviceCreatedAt: '2026-12-01T10:00:00Z' },
              clientResultDigest: { grandTotalMinor: 12.5 },
            },
          ],
        })
      ).status,
    ).toBe(400);

    // P0-3 + P1-4: Push a conflicting sale WITH nested payload.operationId -> retry returns CONFLICT (not DUPLICATE!), blocks DRAINING -> REVOKED, then concurrent resolve only posts ONCE!
    const nestedOpId = generateUlid();
    const conflictPush = await apiJson<{ data: { results: Array<{ outcome: string; conflictId: string }> } }>(
      'POST',
      '/api/v1/sync/push',
      shop.token,
      {
        wireVersion: 1,
        deviceKey: dKey,
        operations: [
          {
            operationId: nestedOpId,
            localSeq: 1,
            type: 'SALE_CREATE',
            payload: {
              operationId: nestedOpId,
              partyId: seeded.customerId,
              lines: [{ productId: seeded.productId, qtyMilli: 25_000, unitPriceMinor: 50000 }],
              payments: [{ accountCode: 'CASH:MAIN', amountMinor: 1_250_000 }],
            },
            context: { userId: shop.userId, businessDate: '2026-12-01', deviceCreatedAt: '2026-12-01T10:00:00Z' },
          },
        ],
      },
    );
    expect(conflictPush.status).toBe(200);
    expect(conflictPush.json.data.results[0].outcome).toBe('CONFLICT');
    const cId = conflictPush.json.data.results[0].conflictId;

    // Re-pushing SAME unresolved conflict opId returns CONFLICT (NOT false DUPLICATE!)
    const repushConflict = await apiJson<{ data: { results: Array<{ outcome: string; reasonCode: string }> } }>(
      'POST',
      '/api/v1/sync/push',
      shop.token,
      {
        wireVersion: 1,
        deviceKey: dKey,
        operations: [
          {
            operationId: nestedOpId,
            localSeq: 1,
            type: 'SALE_CREATE',
            payload: {
              operationId: nestedOpId,
              partyId: seeded.customerId,
              lines: [{ productId: seeded.productId, qtyMilli: 25_000, unitPriceMinor: 50000 }],
              payments: [{ accountCode: 'CASH:MAIN', amountMinor: 1_250_000 }],
            },
            context: { userId: shop.userId, businessDate: '2026-12-01', deviceCreatedAt: '2026-12-01T10:00:00Z' },
          },
        ],
      },
    );
    expect(repushConflict.json.data.results[0].outcome).toBe('CONFLICT');
    expect(repushConflict.json.data.results[0].reasonCode).toBe('INSUFFICIENT_STOCK');

    // P0-1: Start drain, call revoke drainFirst: true AGAIN -> idempotent (stays DRAINING, not REVOKED!)
    expect((await apiJson('POST', '/api/v1/offline/devices/revoke', shop.token, { deviceId: devId, drainFirst: true })).status).toBe(200);
    const drainIdem = await apiJson<{ data: { status: string } }>('POST', '/api/v1/offline/devices/revoke', shop.token, {
      deviceId: devId,
      drainFirst: true,
    });
    expect(drainIdem.status).toBe(200);
    expect(drainIdem.json.data.status).toBe('DRAINING');

    // P0-3: While open conflict exists on device, queueEmpty: true MUST NOT auto-revoke DRAINING device!
    const blockedDrain = await apiJson<{ data: { deviceStatus: string } }>('POST', '/api/v1/sync/push', shop.token, {
      wireVersion: 1,
      deviceKey: dKey,
      operations: [],
      queueEmpty: true,
    });
    expect(blockedDrain.json.data.deviceStatus).toBe('DRAINING');

    // P0-2 + P1-4: Replenish stock, forbid unknown patch keys (400), then race TWO concurrent resolves -> exactly ONE succeeds (200) and ONE gets 409 INVALID_STATE!
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/inventory/adjustments',
          shop.token,
          { productId: seeded.productId, qtyDelta: 30_000, reason: 'RECOUNT', note: 'Top up' },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await apiJson('POST', `/api/v1/sync/conflicts/${cId}/resolve`, shop.token, {
          resolution: 'RETRY_WITH_PATCH',
          patch: { operationId: generateUlid() },
        })
      ).status,
    ).toBe(400);

    const [r1, r2] = await Promise.all([
      apiJson<{ data?: { resolvedDocumentId: string } }>('POST', `/api/v1/sync/conflicts/${cId}/resolve`, shop.token, {
        resolution: 'RETRY_AS_IS',
      }),
      apiJson<{ data?: { resolvedDocumentId: string } }>('POST', `/api/v1/sync/conflicts/${cId}/resolve`, shop.token, {
        resolution: 'RETRY_AS_IS',
      }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);

    // NEW-2: Canonical 5-field clientResultDigest (itemsTotalMinor, discountMinor, grandTotalMinor, paidMinor, dueMinor) accepted!
    const digest5Push = await apiJson<{ data: { results: Array<{ outcome: string; divergence: unknown }> } }>(
      'POST',
      '/api/v1/sync/push',
      shop.token,
      {
        wireVersion: 1,
        deviceKey: dKey,
        operations: [
          {
            operationId: generateUlid(),
            localSeq: 2,
            type: 'SALE_CREATE',
            payload: {
              partyId: seeded.customerId,
              lines: [{ productId: seeded.productId, qtyMilli: 1_000, unitPriceMinor: 50000 }],
              payments: [{ accountCode: 'CASH:MAIN', amountMinor: 50000 }],
            },
            context: { userId: shop.userId, businessDate: '2026-12-01', deviceCreatedAt: '2026-12-01T10:30:00Z' },
            clientResultDigest: {
              itemsTotalMinor: 50000,
              discountMinor: 0,
              grandTotalMinor: 50000,
              paidMinor: 50000,
              dueMinor: 0,
            },
          },
        ],
      },
    );
    expect(digest5Push.status).toBe(200);
    expect(digest5Push.json.data.results[0].outcome).toBe('APPLIED');
    expect(digest5Push.json.data.results[0].divergence).toBeNull();

    // NEW-1 (part B): A custom role with offline.conflict.resolve ONLY (missing sale.invoice.create) gets 403 FORBIDDEN
    // without overwriting sync_conflicts.reason_code to PERMISSION_DENIED — so Owner can still resolve it!
    const lowStockOpId = generateUlid();
    const lowStockPush = await apiJson<{ data: { results: Array<{ conflictId: string }> } }>(
      'POST',
      '/api/v1/sync/push',
      shop.token,
      {
        wireVersion: 1,
        deviceKey: dKey,
        operations: [
          {
            operationId: lowStockOpId,
            localSeq: 3,
            type: 'SALE_CREATE',
            payload: {
              partyId: seeded.customerId,
              lines: [{ productId: seeded.productId, qtyMilli: 999_000, unitPriceMinor: 50000 }],
              payments: [{ accountCode: 'CASH:MAIN', amountMinor: 49_950_000 }],
            },
            context: { userId: shop.userId, businessDate: '2026-12-01', deviceCreatedAt: '2026-12-01T10:40:00Z' },
          },
        ],
      },
    );
    expect(lowStockPush.status).toBe(200);
    const lowStockConflictId = lowStockPush.json.data.results[0].conflictId;

    const limitedRoleRes = await apiJson<{ data: { id: string } }>('POST', '/api/v1/roles', shop.token, {
      name: 'Conflict Triage Only',
      permissions: ['offline.device.view', 'offline.conflict.resolve'],
    });
    expect(limitedRoleRes.status).toBe(201);
    const limitedUserRes = await apiJson('POST', '/api/v1/users', shop.token, {
      displayName: 'Triage Staff',
      phone: '01789500099',
      password: 'StaffPassword#2026!',
      roleId: limitedRoleRes.json.data.id,
    });
    expect(limitedUserRes.status).toBe(201);
    const limitedLogin = await apiJson<{ data: { accessToken: string } }>('POST', '/api/v1/auth/login', null, {
      identifier: '01789500099',
      password: 'StaffPassword#2026!',
    });
    expect(limitedLogin.status).toBe(200);

    const limitedRetry = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/sync/conflicts/${lowStockConflictId}/resolve`,
      limitedLogin.json.data.accessToken,
      { resolution: 'RETRY_AS_IS' },
    );
    expect(limitedRetry.status).toBe(403);
    expect(limitedRetry.json.error.code).toBe('FORBIDDEN');

    // Conflict reasonCode MUST still be INSUFFICIENT_STOCK (NOT poisoned to PERMISSION_DENIED), and Owner can patch+resolve!
    const lowStockList = await apiJson<{ data: { items: Array<{ id: string; reasonCode: string }> } }>(
      'GET',
      '/api/v1/sync/conflicts?status=OPEN',
      shop.token,
    );
    const stillOpen = lowStockList.json.data.items.find((x) => x.id === lowStockConflictId);
    expect(stillOpen?.reasonCode).toBe('INSUFFICIENT_STOCK');
    const ownerPatched = await apiJson<{ data: { status: string } }>(
      'POST',
      `/api/v1/sync/conflicts/${lowStockConflictId}/resolve`,
      shop.token,
      {
        resolution: 'RETRY_WITH_PATCH',
        patch: {
          lines: [{ productId: seeded.productId, qtyMilli: 1_000, unitPriceMinor: 50000 }],
          payments: [{ accountCode: 'CASH:MAIN', amountMinor: 50000 }],
          applyRounding: false,
          overpaymentMode: 'ADVANCE',
        },
      },
    );
    expect(ownerPatched.status).toBe(200);
    expect(ownerPatched.json.data.status).toBe('RESOLVED');

    // P0-3 + NEW-1 (part A) + NEW-3: Force-revoke device -> push quarantined op with excessive qty ->
    // Manager CANNOT retry DEVICE_QUARANTINED (403); Owner's failed retry keeps DEVICE_QUARANTINED sticky
    // so Manager STILL gets 403 afterward; Owner can then patch with canonical applyRounding & resolve!
    expect(
      (
        await apiJson('POST', '/api/v1/offline/devices/force-revoke', shop.token, {
          deviceId: devId,
          password: shop.password,
          reason: 'Lost terminal',
        })
      ).status,
    ).toBe(200);
    const qRes = await apiJson<{ data: { results: Array<{ conflictId: string }> } }>(
      'POST',
      '/api/v1/sync/push',
      shop.token,
      {
        wireVersion: 1,
        deviceKey: dKey,
        operations: [
          {
            operationId: generateUlid(),
            localSeq: 4,
            type: 'SALE_CREATE',
            payload: {
              partyId: seeded.customerId,
              lines: [{ productId: seeded.productId, qtyMilli: 999_000, unitPriceMinor: 50000 }],
              payments: [{ accountCode: 'CASH:MAIN', amountMinor: 49_950_000 }],
            },
            context: { userId: cashier.userId, businessDate: '2026-12-01', deviceCreatedAt: '2026-12-01T11:00:00Z' },
          },
        ],
      },
    );
    const qConflictId = qRes.json.data.results[0].conflictId;
    expect(
      (
        await apiJson('POST', `/api/v1/sync/conflicts/${qConflictId}/resolve`, manager.token, {
          resolution: 'RETRY_AS_IS',
        })
      ).status,
    ).toBe(403);
    // Owner retries as-is -> fails 409 CONFLICT_RETRY_FAILED (INSUFFICIENT_STOCK), but reason_code stays DEVICE_QUARANTINED!
    const qFailedRetry = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/sync/conflicts/${qConflictId}/resolve`,
      shop.token,
      { resolution: 'RETRY_AS_IS' },
    );
    expect(qFailedRetry.status).toBe(409);
    expect(qFailedRetry.json.error.code).toBe('CONFLICT_RETRY_FAILED');

    const qCheck = await apiJson<{ data: { items: Array<{ id: string; reasonCode: string }> } }>(
      'GET',
      '/api/v1/sync/conflicts?status=OPEN',
      shop.token,
    );
    expect(qCheck.json.data.items.find((x) => x.id === qConflictId)?.reasonCode).toBe('DEVICE_QUARANTINED');

    // Manager STILL denied 403 on the quarantined conflict after Owner's failed retry!
    expect(
      (
        await apiJson('POST', `/api/v1/sync/conflicts/${qConflictId}/resolve`, manager.token, {
          resolution: 'RETRY_WITH_PATCH',
          patch: {
            lines: [{ productId: seeded.productId, qtyMilli: 1_000, unitPriceMinor: 50000 }],
            payments: [{ accountCode: 'CASH:MAIN', amountMinor: 50000 }],
          },
        })
      ).status,
    ).toBe(403);

    // Owner resolves the quarantined conflict with canonical patch keys -> 200!
    expect(
      (
        await apiJson('POST', `/api/v1/sync/conflicts/${qConflictId}/resolve`, shop.token, {
          resolution: 'RETRY_WITH_PATCH',
          patch: {
            lines: [{ productId: seeded.productId, qtyMilli: 1_000, unitPriceMinor: 50000 }],
            payments: [{ accountCode: 'CASH:MAIN', amountMinor: 50000 }],
            applyRounding: false,
          },
        })
      ).status,
    ).toBe(200);

    // P1-8 + P2-1 + P2-2: Deactivated product can be archived; case-insensitive SKU conflict returns 409 (not 500); GET /recycle-bin performs ZERO writes; source party reactivation syncs Recycle Bin!
    const archParty = await apiJson<{ data: { id: string } }>('POST', '/api/v1/recycle-bin/archive', shop.token, {
      entityKind: 'PARTY',
      sourceId: seeded.customerId,
    });
    expect(archParty.status).toBe(201);
    const partyBefore = await apiJson<{ data: { version: number } }>(
      'GET',
      `/api/v2/parties/${seeded.customerId}?role=CUSTOMER`,
      shop.token,
    );
    expect(
      (
        await apiJson('POST', `/api/v2/parties/${seeded.customerId}/status`, shop.token, {
          selectedRole: 'CUSTOMER',
          status: 'ACTIVE',
          version: partyBefore.json.data.version,
        })
      ).status,
    ).toBe(200);
    const recyclePartyAfter = await apiJson<{ data: { state: string } }>(
      'GET',
      `/api/v1/recycle-bin/${archParty.json.data.id}`,
      shop.token,
    );
    expect(recyclePartyAfter.json.data.state).toBe('RESTORED');

    // Case-insensitive SKU conflict on restore -> 409 RESTORE_CONFLICT (never 500)
    expect((await apiJson('POST', `/api/v1/products/${seeded.productId}/status`, shop.token, { status: 'INACTIVE' })).status).toBe(200);
    const archDeactivatedProd = await apiJson<{ data: { id: string } }>('POST', '/api/v1/recycle-bin/archive', shop.token, {
      entityKind: 'PRODUCT',
      sourceId: seeded.productId,
    });
    expect(archDeactivatedProd.status).toBe(201);
    const lowerSkuProd = await apiJson('POST', '/api/v1/products/rich', shop.token, {
      name: 'Lowercase SKU Rice',
      nameBn: null,
      productType: 'STANDARD',
      sku: 'rice-8c-001',
      barcode: null,
      description: null,
      baseUnitId: seeded.unitId,
      brandId: null,
      categoryId: null,
      sellingPriceMinor: 50000,
      purchasePriceMinor: 40000,
      minStockQty: 0,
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
    expect(lowerSkuProd.status).toBe(201);
    const ciConflict = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/recycle-bin/${archDeactivatedProd.json.data.id}/restore`,
      shop.token,
    );
    expect(ciConflict.status).toBe(409);
    expect(ciConflict.json.error.code).toBe('RESTORE_CONFLICT');
  });
});
