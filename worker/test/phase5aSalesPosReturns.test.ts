import { env, exports } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  assertExactQueryParams,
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
} from '../src/domain/salesValidation.ts';
import { MAX_MONEY_MINOR } from '../src/domain/moneyValidation.ts';
import { generateUlid } from '../src/domain/ulid.ts';
import type { WorkerEnv } from '../src/env.ts';
import { TENANT_MIGRATIONS } from '../src/tenant/migrations.ts';
import type { TenantDO } from '../src/tenant/TenantDO.ts';
import {
  decodeCustomerStanding,
  decodePosProductsForMode,
  decodeReturnableSale,
  decodeSaleDraftDetail,
  decodeSaleDrafts,
  decodeSalesInvoiceDetail,
  decodeSalesInvoices,
  decodeSalesReturnHistory,
  decodeSavedSaleDraft,
} from './liveFrontendDecoders.mjs';

const workerEnv = env as unknown as WorkerEnv;
const workerExports = exports as unknown as {
  default: { fetch(input: string | Request, init?: RequestInit): Promise<Response> };
};

let phoneSeq = 70000000;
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
): Promise<{ status: number; json: T }> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...extraHeaders,
  };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await workerExports.default.fetch(`https://hisabiq.local${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const json = (text ? JSON.parse(text) : null) as T;
  return { status: res.status, json };
}

async function signupOwner(businessName: string): Promise<{
  tenantId: string;
  userId: string;
  accessToken: string;
  phone: string;
  password: string;
}> {
  const phone = nextPhone();
  const password = 'OwnerPassword#2026!';
  const res = await apiJson<{
    data: { accessToken: string; tenant: { id: string }; user: { id: string } };
  }>('POST', '/api/v1/auth/signup', undefined, {
    fullName: `${businessName} Owner`,
    phone,
    businessName,
    password,
  });
  expect(res.status).toBe(201);
  return {
    tenantId: res.json.data.tenant.id,
    userId: res.json.data.user.id,
    accessToken: res.json.data.accessToken,
    phone,
    password,
  };
}

async function createStaffAndLogin(
  ownerToken: string,
  roleId: string,
  displayName: string,
): Promise<{ userId: string; accessToken: string; phone: string }> {
  const phone = nextPhone();
  const password = 'StaffPassword#2026!';
  const create = await apiJson<{ data: { id: string } }>('POST', '/api/v1/users', ownerToken, {
    displayName,
    phone,
    password,
    roleId,
  });
  expect(create.status).toBe(201);
  const login = await apiJson<{ data: { accessToken: string } }>('POST', '/api/v1/auth/login', undefined, {
    identifier: phone,
    password,
  });
  expect(login.status).toBe(200);
  return {
    userId: create.json.data.id,
    accessToken: login.json.data.accessToken,
    phone,
  };
}

async function getRoleMap(ownerToken: string): Promise<Record<string, string>> {
  const res = await apiJson<{ data: { roles: Array<{ id: string; code: string }> } }>('GET', '/api/v1/roles', ownerToken);
  expect(res.status).toBe(200);
  const map: Record<string, string> = {};
  for (const r of res.json.data.roles) map[r.code] = r.id;
  return map;
}

async function createCustomer(
  token: string,
  name: string,
  opts?: { phone?: string; creditLimitMinor?: number | null },
): Promise<string> {
  const res = await apiJson<{ data: { id: string } }>(
    'POST',
    '/api/v2/parties',
    token,
    {
      selectedRole: 'CUSTOMER',
      name,
      roles: ['CUSTOMER'],
      phone: opts?.phone ?? nextPhone(),
      address: null,
      guardianName: null,
      nid: null,
      email: null,
      notes: null,
      customerGroupId: null,
      creditLimitMinor: opts?.creditLimitMinor ?? null,
    },
    { 'Idempotency-Key': generateUlid() },
  );
  expect(res.status).toBe(201);
  return res.json.data.id;
}

async function createBankAccount(token: string, name: string, type: 'BANK' | 'MFS' = 'MFS'): Promise<string> {
  const res = await apiJson<{ data: { id: string } }>(
    'POST',
    '/api/v1/money/accounts',
    token,
    { name, type, openingAmountMinor: 0 },
    { 'Idempotency-Key': generateUlid() },
  );
  expect(res.status).toBe(201);
  return res.json.data.id;
}

async function createProductWithStock(
  token: string,
  input: {
    name: string;
    nameBn?: string;
    sku?: string;
    barcode?: string;
    sellingPriceMinor: number;
    purchasePriceMinor: number;
    openingStockMilli?: number;
    minStockMilli?: number;
    brandId?: string;
    categoryId?: string;
    offerEnabled?: boolean;
    offerPriceMinor?: number | null;
    offerStartDate?: string | null;
    offerEndDate?: string | null;
  },
): Promise<{ id: string; baseUnitId: string }> {
  const catalog = await apiJson<{ data: { units: Array<{ id: string; name: string }> } }>(
    'GET',
    '/api/v1/catalog',
    token,
  );
  expect(catalog.status).toBe(200);
  const pcsUnit =
    catalog.json.data.units.find((u) => u.name === 'Piece' || u.name === 'Pcs') ?? catalog.json.data.units[0];

  const created = await apiJson<{ data: { id: string } }>('POST', '/api/v1/products/rich', token, {
    name: input.name,
    nameBn: input.nameBn ?? null,
    productType: 'STANDARD',
    sku: input.sku ?? null,
    barcode: input.barcode ?? null,
    description: null,
    baseUnitId: pcsUnit.id,
    brandId: input.brandId ?? null,
    categoryId: input.categoryId ?? null,
    sellingPriceMinor: input.sellingPriceMinor,
    purchasePriceMinor: input.purchasePriceMinor,
    minStockQty: input.minStockMilli ?? 2000,
    defaultDiscountType: null,
    defaultDiscountValue: null,
    offerEnabled: input.offerEnabled ?? false,
    offerPriceMinor: input.offerPriceMinor ?? null,
    offerStartDate: input.offerStartDate ?? null,
    offerEndDate: input.offerEndDate ?? null,
    tracksExpiry: false,
    tracksSerial: false,
    conversionUnitId: null,
    conversionFactorQty: null,
    usualSupplierId: null,
    minOrderQty: null,
    warrantyMonths: null,
    supplierWarrantyMonths: null,
  });
  expect(created.status).toBe(201);
  const productId = created.json.data.id;

  if (input.openingStockMilli && input.openingStockMilli > 0) {
    const adj = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/inventory/adjustments',
      token,
      {
        productId,
        qtyDelta: input.openingStockMilli,
        reason: 'RECOUNT',
        note: 'Opening seed',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(adj.status).toBe(201);
  }

  return { id: productId, baseUnitId: pcsUnit.id };
}

async function assertTrialBalanceZero(tenantId: string): Promise<number> {
  const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(tenantId));
  return runInDurableObject(stub, async (_instance: TenantDO, state) => {
    const sum = state.storage.sql
      .exec<{ s: number }>('SELECT COALESCE(SUM(amount_signed_minor), 0) AS s FROM journal_lines')
      .one().s;
    expect(sum).toBe(0);
    return sum;
  });
}

describe('Phase 5A (D19 / D20 / MOD-007 & MOD-009): POS, Sale Drafts, Atomic Posted Sales, Void & Sales Returns', () => {
  it('1. POS Products search, LEGACY & GLOBAL_V2 ranked pagination, unit barcode, LIKE escape, offer pricing, cost redaction & negative stock policy', async () => {
    const owner = await signupOwner('POS Search Mart');
    const roles = await getRoleMap(owner.accessToken);
    const cashier = await createStaffAndLogin(owner.accessToken, roles.cashier, 'POS Cashier');

    // Create brand, category, Box unit
    const brandRes = await apiJson<{ data: { brands: Array<{ id: string; name: string }> } }>(
      'POST',
      '/api/v1/catalog/brands',
      owner.accessToken,
      { name: 'Pran' },
    );
    expect(brandRes.status).toBe(201);
    const brandId = brandRes.json.data.brands.find((b) => b.name === 'Pran')!.id;

    const catRes = await apiJson<{ data: { categories: Array<{ id: string; name: string }> } }>(
      'POST',
      '/api/v1/catalog/categories',
      owner.accessToken,
      { name: 'Grocery', parentId: null },
    );
    expect(catRes.status).toBe(201);
    const catId = catRes.json.data.categories.find((c) => c.name === 'Grocery')!.id;

    const boxUnitRes = await apiJson<{ data: { units: Array<{ id: string; name: string }> } }>(
      'POST',
      '/api/v1/catalog/units',
      owner.accessToken,
      { name: 'Box' },
    );
    expect(boxUnitRes.status).toBe(201);
    const boxUnitId = boxUnitRes.json.data.units.find((u) => u.name === 'Box')!.id;

    const p1 = await createProductWithStock(owner.accessToken, {
      name: 'Miniket Rice 5kg',
      nameBn: 'মিনিকেট চাল',
      sku: 'RICE-5K',
      barcode: '894000100001',
      sellingPriceMinor: 42000,
      purchasePriceMinor: 35000,
      openingStockMilli: 10000,
      minStockMilli: 2000,
      brandId,
      categoryId: catId,
    });
    // Add Box multi-unit profile with its own barcode
    const profRes = await apiJson('PUT', `/api/v1/products/${p1.id}/unit-profiles`, owner.accessToken, {
      unitProfiles: [
        {
          unitId: p1.baseUnitId,
          level: 0,
          conversionToBaseMilli: 1000,
          sellingPriceMinor: 42000,
          purchasePriceMinor: 35000,
          barcode: null,
          isDefaultSale: true,
          isDefaultPurchase: true,
        },
        {
          unitId: boxUnitId,
          level: 1,
          conversionToBaseMilli: 12000,
          sellingPriceMinor: 480000,
          purchasePriceMinor: 400000,
          barcode: 'BOX-RICE-12',
          isDefaultSale: false,
          isDefaultPurchase: false,
        },
      ],
    });
    expect(profRes.status, `profRes: ${JSON.stringify(profRes.json)}`).toBe(200);

    const p2 = await createProductWithStock(owner.accessToken, {
      name: 'Soybean Oil 100% Pure',
      sku: 'OIL-1L',
      barcode: '894000100002',
      sellingPriceMinor: 19000,
      purchasePriceMinor: 16500,
      openingStockMilli: 0,
      minStockMilli: 5000,
      offerEnabled: true,
      offerPriceMinor: 17500,
      offerStartDate: '2020-01-01',
      offerEndDate: '2099-12-31',
    });

    const p3 = await createProductWithStock(owner.accessToken, {
      name: 'Rice Bran Oil',
      sku: 'RBO-1L',
      sellingPriceMinor: 25000,
      purchasePriceMinor: 20000,
      openingStockMilli: 1000,
      minStockMilli: 3000,
    });

    // Inactive product must never appear in POS products
    const pInactive = await createProductWithStock(owner.accessToken, {
      name: 'Discontinued Rice',
      sellingPriceMinor: 10000,
      purchasePriceMinor: 8000,
    });
    const inactRes = await apiJson('POST', `/api/v1/products/${pInactive.id}/status`, owner.accessToken, {
      status: 'INACTIVE',
    });
    expect(inactRes.status, `inactRes: ${JSON.stringify(inactRes.json)}`).toBe(200);

    // LEGACY pagination + live frontend strict decoder
    const leg1 = await apiJson('GET', '/api/v1/sales/pos-products?limit=2', owner.accessToken);
    expect(leg1.status, `leg1: ${JSON.stringify(leg1.json)}`).toBe(200);
    const decodedLeg1 = decodePosProductsForMode(leg1.json, 'LEGACY');
    expect(decodedLeg1.items).toHaveLength(2);
    expect(decodedLeg1.nextCursor).not.toBeNull();
    expect(decodedLeg1.negativeStockPolicy).toBe('BLOCK');
    // Owner has inventory.cost.view => purchasePriceMinor present
    expect(typeof decodedLeg1.items[0].purchasePriceMinor).toBe('number');

    const leg2 = await apiJson(
      'GET',
      `/api/v1/sales/pos-products?limit=2&cursor=${decodedLeg1.nextCursor}`,
      owner.accessToken,
    );
    expect(leg2.status, `leg2: ${JSON.stringify(leg2.json)}`).toBe(200);
    const decodedLeg2 = decodePosProductsForMode(leg2.json, 'LEGACY');
    expect(decodedLeg2.items).toHaveLength(1);
    expect(decodedLeg2.nextCursor).toBeNull();
    const allIds = [...decodedLeg1.items, ...decodedLeg2.items].map((x) => x.id);
    expect(allIds).toContain(p1.id);
    expect(allIds).toContain(p2.id);
    expect(allIds).toContain(p3.id);
    expect(allIds).not.toContain(pInactive.id);
    // Offer price active for p2
    const p2Item = [...decodedLeg1.items, ...decodedLeg2.items].find((x) => x.id === p2.id)!;
    expect(p2Item.sellingPriceMinor).toBe(17500);
    expect(p2Item.stockStatus).toBe('ZERO_STOCK');

    // GLOBAL_V2 ranked pagination + live frontend decoder
    const v2p1 = await apiJson(
      'GET',
      '/api/v1/sales/pos-products?rankingMode=GLOBAL_V2&search=Rice&limit=1',
      owner.accessToken,
    );
    expect(v2p1.status, `v2p1: ${JSON.stringify(v2p1.json)}`).toBe(200);
    const decodedV2p1 = decodePosProductsForMode(v2p1.json, 'GLOBAL_V2');
    expect(decodedV2p1.items).toHaveLength(1);
    expect(decodedV2p1.items[0].id).toBe(p3.id); // Prefix match 'Rice Bran Oil' beats substring 'Miniket Rice'
    expect(decodedV2p1.nextCursor).toMatch(/^v2\./);

    const v2p2 = await apiJson(
      'GET',
      `/api/v1/sales/pos-products?rankingMode=GLOBAL_V2&search=Rice&limit=1&cursor=${encodeURIComponent(decodedV2p1.nextCursor!)}`,
      owner.accessToken,
    );
    expect(v2p2.status, `v2p2: ${JSON.stringify(v2p2.json)}`).toBe(200);
    const decodedV2p2 = decodePosProductsForMode(v2p2.json, 'GLOBAL_V2');
    expect(decodedV2p2.items).toHaveLength(1);
    expect(decodedV2p2.items[0].id).toBe(p1.id);
    expect(decodedV2p2.nextCursor).toBeNull();

    // Fingerprint mismatch on GLOBAL_V2 cursor => 400
    const badFp = await apiJson(
      'GET',
      `/api/v1/sales/pos-products?rankingMode=GLOBAL_V2&search=Oil&cursor=${encodeURIComponent(decodedV2p1.nextCursor!)}`,
      owner.accessToken,
    );
    expect(badFp.status).toBe(400);

    // Barcode lookup via multi-unit profile barcode + Bangla search + SQL LIKE wildcard '%' escape
    const byUnitBarcode = await apiJson('GET', '/api/v1/sales/pos-products?barcode=BOX-RICE-12', owner.accessToken);
    expect(byUnitBarcode.status, `byUnitBarcode: ${JSON.stringify(byUnitBarcode.json)}`).toBe(200);
    expect(decodePosProductsForMode(byUnitBarcode.json, 'LEGACY').items.map((x) => x.id)).toEqual([p1.id]);

    const byBangla = await apiJson(
      'GET',
      `/api/v1/sales/pos-products?search=${encodeURIComponent('মিনিকেট')}`,
      owner.accessToken,
    );
    expect(decodePosProductsForMode(byBangla.json, 'LEGACY').items.map((x) => x.id)).toEqual([p1.id]);

    const byPercent = await apiJson(
      'GET',
      `/api/v1/sales/pos-products?search=${encodeURIComponent('100%')}`,
      owner.accessToken,
    );
    expect(decodePosProductsForMode(byPercent.json, 'LEGACY').items.map((x) => x.id)).toEqual([p2.id]);

    // Category, Brand, stockStatus filters
    const byFilters = await apiJson(
      'GET',
      `/api/v1/sales/pos-products?brandId=${brandId}&categoryId=${catId}&stockStatus=IN_STOCK`,
      owner.accessToken,
    );
    expect(decodePosProductsForMode(byFilters.json, 'LEGACY').items.map((x) => x.id)).toEqual([p1.id]);

    // Cashier lacks inventory.cost.view => purchasePriceMinor key MUST BE STRICTLY OMITTED
    const cashierPos = await apiJson('GET', '/api/v1/sales/pos-products', cashier.accessToken);
    expect(cashierPos.status, `cashierPos: ${JSON.stringify(cashierPos.json)}`).toBe(200);
    const decodedCashier = decodePosProductsForMode(cashierPos.json, 'LEGACY');
    expect(decodedCashier.items.length).toBe(3);
    for (const item of decodedCashier.items) {
      expect(Object.prototype.hasOwnProperty.call(item, 'purchasePriceMinor')).toBe(false);
    }

    // Toggle allow_negative_stock ON => negativeStockPolicy becomes ALLOW
    const toggleNeg = await apiJson('POST', '/api/v1/settings/value', owner.accessToken, {
      key: 'allow_negative_stock',
      value: 'on',
    });
    expect(toggleNeg.status, `toggleNeg: ${JSON.stringify(toggleNeg.json)}`).toBe(200);
    const allowRes = await apiJson('GET', '/api/v1/sales/pos-products', owner.accessToken);
    expect(decodePosProductsForMode(allowRes.json, 'LEGACY').negativeStockPolicy).toBe('ALLOW');

    // Unknown & duplicate query params => 400
    expect((await apiJson('GET', '/api/v1/sales/pos-products?bogus=1', owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', '/api/v1/sales/pos-products?limit=1&limit=2', owner.accessToken)).status).toBe(400);
  });

  it('2. Non-posting Sale Drafts full lifecycle (8-key POST, 10-key GET/PUT CAS, idempotency, cart guards, zero ledger/stock posting)', async () => {
    const owner = await signupOwner('Draft Store');
    const opId = generateUlid();

    // Missing Idempotency-Key => 400
    const noKey = await apiJson('POST', '/api/v1/sales/drafts', owner.accessToken, {
      label: 'Hold #1',
      customerName: null,
      itemCount: 1,
      grandTotalMinor: 10000,
      cart: { items: [] },
    });
    expect(noKey.status).toBe(400);

    // Create draft => exact 8-key 201 envelope
    const createPayload = {
      label: 'Counter Hold #1',
      customerName: 'Karim Bhai',
      itemCount: 2,
      grandTotalMinor: 55000,
      cart: { lines: [{ sku: 'RICE-5K', qty: 2, note: 'ব্যাগ সহ' }] },
    };
    const created = await apiJson('POST', '/api/v1/sales/drafts', owner.accessToken, createPayload, {
      'Idempotency-Key': opId,
    });
    expect(created.status).toBe(201);
    const saved = decodeSavedSaleDraft(created.json);
    expect(Object.keys(saved.data).sort()).toEqual([
      'businessDate',
      'cart',
      'customerName',
      'grandTotalMinor',
      'id',
      'itemCount',
      'label',
      'savedAt',
    ]);
    const draftId = String(saved.data.id);

    // Idempotent replay with same key & payload returns identical draft
    const replay = await apiJson('POST', '/api/v1/sales/drafts', owner.accessToken, createPayload, {
      'Idempotency-Key': opId,
    });
    expect(replay.status).toBe(201);
    expect(decodeSavedSaleDraft(replay.json).data.id).toBe(draftId);

    // Same key + mutated payload => 409 IDEMPOTENCY_KEY_REUSED
    const mismatch = await apiJson(
      'POST',
      '/api/v1/sales/drafts',
      owner.accessToken,
      { ...createPayload, label: 'Altered Label' },
      { 'Idempotency-Key': opId },
    );
    expect(mismatch.status).toBe(409);

    // List drafts => strict decodeSaleDrafts
    const listed = await apiJson('GET', '/api/v1/sales/drafts', owner.accessToken);
    expect(listed.status).toBe(200);
    expect(decodeSaleDrafts(listed.json).data).toHaveLength(1);

    // GET :id => strict 10-key decodeSaleDraftDetail (version: 1)
    const detail = await apiJson('GET', `/api/v1/sales/drafts/${draftId}`, owner.accessToken);
    expect(detail.status).toBe(200);
    const decodedDetail = decodeSaleDraftDetail(detail.json);
    expect(decodedDetail.data.version).toBe(1);
    expect(Object.keys(decodedDetail.data)).toHaveLength(10);

    // PUT :id CAS success => version 2
    const updated = await apiJson('PUT', `/api/v1/sales/drafts/${draftId}`, owner.accessToken, {
      label: 'Counter Hold #1 Updated',
      customerName: null,
      itemCount: 3,
      grandTotalMinor: 75000,
      cart: { lines: [{ sku: 'RICE-5K', qty: 3 }] },
      expectedVersion: 1,
    });
    expect(updated.status).toBe(200);
    const decodedUpd = decodeSaleDraftDetail(updated.json);
    expect(decodedUpd.data.version).toBe(2);

    // PUT :id stale expectedVersion => 409 VERSION_CONFLICT
    const conflict = await apiJson('PUT', `/api/v1/sales/drafts/${draftId}`, owner.accessToken, {
      label: 'Stale',
      customerName: null,
      itemCount: 1,
      grandTotalMinor: 1000,
      cart: {},
      expectedVersion: 1,
    });
    expect(conflict.status).toBe(409);

    // Cart security guards: data: URI, oversized >160KB (413)
    const badDataUri = await apiJson(
      'POST',
      '/api/v1/sales/drafts',
      owner.accessToken,
      {
        label: 'Bad',
        customerName: null,
        itemCount: 1,
        grandTotalMinor: 0,
        cart: { bad: 'data:text/html,<script>alert(1)</script>' },
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(badDataUri.status).toBe(400);

    const tooBig = await apiJson(
      'POST',
      '/api/v1/sales/drafts',
      owner.accessToken,
      {
        label: 'Huge',
        customerName: null,
        itemCount: 1,
        grandTotalMinor: 0,
        cart: { blob: 'x'.repeat(170_000) },
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(tooBig.status).toBe(413);

    // Verify ZERO ledger / stock / sales rows created by drafts
    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(owner.tenantId));
    await runInDurableObject(stub, async (_instance: TenantDO, state) => {
      expect(state.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM sales').one().c).toBe(0);
      expect(state.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM journal_entries').one().c).toBe(0);
      expect(state.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM stock_movements').one().c).toBe(0);
    });

    // Delete draft + 404 on missing/invalid IDs
    const del = await apiJson<{ data: { deleted: boolean; id: string } }>(
      'DELETE',
      `/api/v1/sales/drafts/${draftId}`,
      owner.accessToken,
    );
    expect(del.status).toBe(200);
    expect(del.json.data).toEqual({ deleted: true, id: draftId });
    expect((await apiJson('GET', `/api/v1/sales/drafts/${draftId}`, owner.accessToken)).status).toBe(404);
    expect((await apiJson('DELETE', `/api/v1/sales/drafts/${draftId}`, owner.accessToken)).status).toBe(404);
    expect((await apiJson('GET', '/api/v1/sales/drafts/not-a-ulid', owner.accessToken)).status).toBe(400);
    expect((await apiJson('PUT', `/api/v1/sales/drafts/${generateUlid()}`, owner.accessToken, {
      label: 'Missing',
      customerName: null,
      itemCount: 0,
      grandTotalMinor: 0,
      cart: {},
      expectedVersion: 1,
    })).status).toBe(404);
  });

  it('3. Atomic Posted Sales: Walk-in FIFO multi-lot + change, multi-unit pricing, discounts/rounding, draft consumption, split tender, advance, standing & Phase 4C receipts', async () => {
    const owner = await signupOwner('Super POS Shop');
    const bkashId = await createBankAccount(owner.accessToken, 'bKash Merchant', 'MFS');
    const customerId = await createCustomer(owner.accessToken, 'Rahman Enterprise', {
      creditLimitMinor: 50000,
    });

    // Seed product with 2 distinct FIFO cost layers (Layer 1: 5 Pcs @ ৳80, Layer 2: 10 Pcs @ ৳100)
    const prod = await createProductWithStock(owner.accessToken, {
      name: 'Tea Pack',
      sku: 'TEA-100',
      sellingPriceMinor: 12000, // ৳120 / Pcs
      purchasePriceMinor: 8000, // ৳80 / Pcs
      openingStockMilli: 5000,
    });
    // Raise unit cost to ৳100 and add 10 more Pcs as Layer 2
    expect(
      (
        await apiJson('PATCH', `/api/v1/products/${prod.id}`, owner.accessToken, {
          version: 1,
          name: 'Tea Pack',
          sku: 'TEA-100',
          barcode: null,
          description: null,
          baseUnitId: prod.baseUnitId,
          brandId: null,
          categoryId: null,
          sellingPriceMinor: 12000,
          purchasePriceMinor: 10000,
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
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/inventory/adjustments',
          owner.accessToken,
          { productId: prod.id, qtyDelta: 10000, reason: 'RECOUNT', note: 'Layer 2 @ 100' },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(201);

    // Add Carton multi-unit (6 Pcs @ ৳660 independent price)
    const cartonUnitRes = await apiJson<{ data: { units: Array<{ id: string; name: string }> } }>(
      'POST',
      '/api/v1/catalog/units',
      owner.accessToken,
      { name: 'Carton' },
    );
    expect(cartonUnitRes.status).toBe(201);
    const cartonUnitId = cartonUnitRes.json.data.units.find((u) => u.name === 'Carton')!.id;
    expect(
      (
        await apiJson('PUT', `/api/v1/products/${prod.id}/unit-profiles`, owner.accessToken, {
          unitProfiles: [
            {
              unitId: prod.baseUnitId,
              level: 0,
              conversionToBaseMilli: 1000,
              sellingPriceMinor: 12000,
              purchasePriceMinor: 10000,
              barcode: null,
              isDefaultSale: true,
              isDefaultPurchase: true,
            },
            {
              unitId: cartonUnitId,
              level: 1,
              conversionToBaseMilli: 6000,
              sellingPriceMinor: 66000,
              purchasePriceMinor: 54000,
              barcode: null,
              isDefaultSale: false,
              isDefaultPurchase: false,
            },
          ],
        })
      ).status,
    ).toBe(200);

    // Walk-in guards: due rejected, dueDate rejected, ADVANCE rejected, non-cash overpayment as change rejected
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          {
            lines: [{ productId: prod.id, qtyMilli: 1000 }],
            payments: [{ accountCode: 'CASH:MAIN', amountMinor: 5000 }],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          {
            dueDate: '2026-12-30',
            lines: [{ productId: prod.id, qtyMilli: 1000 }],
            payments: [{ accountCode: 'CASH:MAIN', amountMinor: 12000 }],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          {
            overpaymentMode: 'ADVANCE',
            lines: [{ productId: prod.id, qtyMilli: 1000 }],
            payments: [{ accountCode: 'CASH:MAIN', amountMinor: 15000 }],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          {
            lines: [{ productId: prod.id, qtyMilli: 1000 }],
            payments: [{ accountCode: `BANK:${bkashId}`, amountMinor: 15000 }],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);

    // 1) Walk-in sale consuming 1 Carton (6 Pcs) => crosses FIFO Layer 1 (5 @ ৳80 = ৳400) + Layer 2 (1 @ ৳100 = ৳100) => exact COGS ৳500 (50000)!
    // Tender ৳700 CASH => changeMinor = ৳40 (4000), net cash retained = ৳660 (66000)
    const walkInOp = generateUlid();
    const walkInRes = await apiJson('POST', '/api/v1/sales', owner.accessToken, {
      lines: [{ productId: prod.id, qtyMilli: 1000, unitId: cartonUnitId, displayName: 'Tea Carton' }],
      payments: [{ accountCode: 'CASH:MAIN', amountMinor: 70000 }],
    }, { 'Idempotency-Key': walkInOp });
    expect(walkInRes.status).toBe(201);
    const walkIn = decodeSalesInvoiceDetail(walkInRes.json);
    expect(walkIn.data.isWalkIn).toBe(true);
    expect(walkIn.data.grandTotalMinor).toBe(66000);
    expect(walkIn.data.paidMinor).toBe(66000);
    expect(walkIn.data.dueMinor).toBe(0);
    expect(walkIn.data.changeMinor).toBe(4000);
    expect(walkIn.data.cogsMinor).toBe(50000);
    expect(walkIn.data.profitMinor).toBe(16000);
    expect(walkIn.data.lines[0].qty).toBe(6000);
    expect((walkIn.data.lines[0].allocations as unknown[]).length).toBe(2);
    expect(walkIn.data.payments[0].amountMinor).toBe(66000);

    // Idempotent replay returns identical invoice; payload mismatch => 409
    const walkInReplay = await apiJson('POST', '/api/v1/sales', owner.accessToken, {
      lines: [{ productId: prod.id, qtyMilli: 1000, unitId: cartonUnitId, displayName: 'Tea Carton' }],
      payments: [{ accountCode: 'CASH:MAIN', amountMinor: 70000 }],
    }, { 'Idempotency-Key': walkInOp });
    expect(walkInReplay.status).toBe(201);
    expect(decodeSalesInvoiceDetail(walkInReplay.json).data.id).toBe(walkIn.data.id);

    // 2) Named customer sale with draftId consumption, line discount, invoice discount, whole-taka rounding, split CASH+MFS+DUE, credit limit warning
    const draft = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/sales/drafts',
      owner.accessToken,
      { label: 'Rahman Order', customerName: 'Rahman Enterprise', itemCount: 1, grandTotalMinor: 70000, cart: {} },
      { 'Idempotency-Key': generateUlid() },
    );
    const draftId = draft.json.data.id;

    // 6 Pcs @ ৳120 = 72000; lineDiscount = 155; itemsTotal = 71845; invoiceDiscount = 100; netBeforeRounding = 71745 => nearest_1 rounds to 71700 (-45 roundingMinor)
    // Split payment: 10000 CASH + 10000 MFS = 20000 paid, 51700 due (> 50000 credit limit => warning!)
    const namedRes = await apiJson(
      'POST',
      '/api/v1/sales',
      owner.accessToken,
      {
        partyId: customerId,
        draftId,
        discountMinor: 100,
        applyRounding: true,
        notes: 'Deliver by evening',
        presentation: {
          customerDisplayName: 'Rahman Ent.',
          deliveryAddress: 'Mirpur-10, Dhaka',
        },
        lines: [{ productId: prod.id, qtyMilli: 6000, lineDiscountMinor: 155 }],
        payments: [
          { accountCode: 'CASH:MAIN', amountMinor: 10000 },
          { accountCode: `BANK:${bkashId}`, amountMinor: 10000 },
        ],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(namedRes.status).toBe(201);
    const named = decodeSalesInvoiceDetail(namedRes.json);
    expect(named.data.isWalkIn).toBe(false);
    expect(named.data.grandTotalMinor).toBe(71700);
    expect(named.data.paidMinor).toBe(20000);
    expect(named.data.dueMinor).toBe(51700);
    expect(named.data.warnings).toEqual(expect.arrayContaining([expect.stringContaining('credit limit exceeded')]));
    expect(named.data.payments).toHaveLength(2);
    expect(named.data.payments[1].accountType).toBe('BANK');
    // Draft atomically deleted!
    expect((await apiJson('GET', `/api/v1/sales/drafts/${draftId}`, owner.accessToken)).status).toBe(404);

    // 3) Named customer overpayment => customer advance (MFS overpayment defaults to ADVANCE)
    const advSaleRes = await apiJson(
      'POST',
      '/api/v1/sales',
      owner.accessToken,
      {
        partyId: customerId,
        applyRounding: false,
        lines: [{ productId: prod.id, qtyMilli: 1000 }], // 12000
        payments: [{ accountCode: `BANK:${bkashId}`, amountMinor: 15000 }], // 3000 advance
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(advSaleRes.status).toBe(201);
    const advSale = decodeSalesInvoiceDetail(advSaleRes.json);
    expect(advSale.data.advanceMinor).toBe(3000);
    expect(advSale.data.dueMinor).toBe(0);

    // Customer standing shows independent journal-derived dueMinor (51700) & advanceMinor (3000) + openInvoices!
    const standingRes = await apiJson('GET', `/api/v1/customers/${customerId}/standing`, owner.accessToken);
    expect(standingRes.status).toBe(200);
    const standing = decodeCustomerStanding(standingRes.json);
    expect(standing.data.dueMinor).toBe(51700);
    expect(standing.data.advanceMinor).toBe(3000);
    expect(standing.data.creditLimitMinor).toBe(50000);
    expect(standing.data.openInvoices).toHaveLength(1);
    expect(standing.data.openInvoices[0].id).toBe(named.data.id);

    // Phase 4C Counter Customer Payment settles ৳200 (20000) against named invoice => appears in GET /api/v1/sales/:id receipts[]!
    const rcp = await apiJson(
      'POST',
      '/api/v1/customer-payments',
      owner.accessToken,
      {
        customerPartyId: customerId,
        accountCode: 'CASH:MAIN',
        amountMinor: 20000,
        saleIds: [named.data.id],
        note: 'Partial counter receipt',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(rcp.status).toBe(201);

    const refreshedNamed = decodeSalesInvoiceDetail(
      (await apiJson('GET', `/api/v1/sales/${named.data.id}`, owner.accessToken)).json,
    );
    expect(refreshedNamed.data.dueMinor).toBe(31700);
    expect(refreshedNamed.data.paidMinor).toBe(40000);
    expect(refreshedNamed.data.receipts).toHaveLength(1);
    expect(refreshedNamed.data.receipts[0].amountMinor).toBe(20000);

    // GET /api/v1/sales unwrapped list + filters + cursor pagination
    const list1 = await apiJson('GET', '/api/v1/sales?limit=2', owner.accessToken);
    expect(list1.status).toBe(200);
    const decodedList1 = decodeSalesInvoices(list1.json);
    expect(decodedList1.items).toHaveLength(2);
    expect(decodedList1.nextCursor).not.toBeNull();
    expect(decodedList1.totals.invoiceCount).toBe(3);
    expect(decodedList1.totals.salesMinor).toBe(66000 + 71700 + 12000);

    const list2 = await apiJson(
      'GET',
      `/api/v1/sales?limit=2&cursor=${decodedList1.nextCursor}`,
      owner.accessToken,
    );
    expect(decodeSalesInvoices(list2.json).items).toHaveLength(1);

    const unpaidOnly = decodeSalesInvoices(
      (await apiJson('GET', `/api/v1/sales?partyId=${customerId}&unpaidOnly=true&origin=ONLINE&search=Rahman`, owner.accessToken)).json,
    );
    expect(unpaidOnly.items).toHaveLength(1);
    expect(unpaidOnly.items[0].id).toBe(named.data.id);

    // Exact global trial balance = 0
    await assertTrialBalanceZero(owner.tenantId);
  });

  it('4. Negative Stock Policy ON/OFF + inactive/missing product, customer, unit, draft & discount bounds', async () => {
    const owner = await signupOwner('Stock Policy Shop');
    const prod = await createProductWithStock(owner.accessToken, {
      name: 'Sugar 1kg',
      sellingPriceMinor: 14000,
      purchasePriceMinor: 11000,
      openingStockMilli: 2000, // 2 kg
    });

    // Default allow_negative_stock = OFF => selling 3 kg fails 409 INSUFFICIENT_STOCK
    const blocked = await apiJson(
      'POST',
      '/api/v1/sales',
      owner.accessToken,
      {
        lines: [{ productId: prod.id, qtyMilli: 3000 }],
        payments: [{ accountCode: 'CASH:MAIN', amountMinor: 42000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(blocked.status).toBe(409);

    // Turn allow_negative_stock ON => selling 3 kg succeeds with NEGATIVE allocation & provisional cost
    expect(
      (await apiJson('POST', '/api/v1/settings/value', owner.accessToken, { key: 'allow_negative_stock', value: 'on' })).status,
    ).toBe(200);
    const negRes = await apiJson(
      'POST',
      '/api/v1/sales',
      owner.accessToken,
      {
        lines: [{ productId: prod.id, qtyMilli: 3000 }],
        payments: [{ accountCode: 'CASH:MAIN', amountMinor: 42000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(negRes.status).toBe(201);
    const negSale = decodeSalesInvoiceDetail(negRes.json);
    expect(negSale.data.lines[0].isProvisionalCost).toBe(true);
    expect(negSale.data.warnings).toEqual(expect.arrayContaining([expect.stringContaining('Negative stock')]));
    const allocs = negSale.data.lines[0].allocations as Array<{ sourceType: string; qty: number }>;
    expect(allocs.map((a) => `${a.sourceType}:${a.qty}`)).toEqual(['OWNED:2000', 'NEGATIVE:1000']);

    // Returning 2 kg nets the -1 kg deficit before leaving 1 kg open lot
    const retNeg = await apiJson(
      'POST',
      '/api/v1/sales-returns',
      owner.accessToken,
      {
        saleId: negSale.data.id,
        reason: 'EXTRA_QUANTITY',
        lines: [{ saleLineId: String(negSale.data.lines[0].id), qty: 2000 }],
        refundMinor: 28000,
        refundAccountCode: 'CASH:MAIN',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(retNeg.status).toBe(201);

    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(owner.tenantId));
    await runInDurableObject(stub, async (_instance: TenantDO, state) => {
      const stock = state.storage.sql
        .exec<{ stock_qty_milli: number }>('SELECT stock_qty_milli FROM products WHERE id = ?', prod.id)
        .one().stock_qty_milli;
      expect(stock).toBe(1000);
      const lotRem = state.storage.sql
        .exec<{ qty_remaining_milli: number }>(
          "SELECT qty_remaining_milli FROM stock_lots WHERE product_id = ? AND source_type = 'SALES_RETURN'",
          prod.id,
        )
        .one().qty_remaining_milli;
      expect(lotRem).toBe(1000);
    });

    // Inactive product => 409; Inactive customer => 409; unknown product/draft/unit => 404/400; discount > total => 400
    expect(
      (
        await apiJson('POST', `/api/v1/products/${prod.id}/status`, owner.accessToken, {
          status: 'INACTIVE',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          { lines: [{ productId: prod.id, qtyMilli: 1000 }], payments: [{ accountCode: 'CASH:MAIN', amountMinor: 14000 }] },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(409);

    const custId = await createCustomer(owner.accessToken, 'Inactive Buyer');
    expect(
      (
        await apiJson('POST', `/api/v2/parties/${custId}/status`, owner.accessToken, {
          selectedRole: 'CUSTOMER',
          status: 'INACTIVE',
          version: 1,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          { partyId: custId, lines: [{ productId: prod.id, qtyMilli: 1000 }] },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(409);

    // Re-activate product to test bad unitId, bad draftId, bad discountMinor, bad dueDate < businessDate
    expect(
      (
        await apiJson('POST', `/api/v1/products/${prod.id}/status`, owner.accessToken, {
          status: 'ACTIVE',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          { lines: [{ productId: generateUlid(), qtyMilli: 1000 }] },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          { lines: [{ productId: prod.id, qtyMilli: 1000, unitId: generateUlid() }] },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          { draftId: generateUlid(), lines: [{ productId: prod.id, qtyMilli: 1000 }] },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          {
            lines: [{ productId: prod.id, qtyMilli: 1000, lineDiscountMinor: 20000 }],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          {
            discountMinor: 20000,
            lines: [{ productId: prod.id, qtyMilli: 1000 }],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          {
            businessDate: '2026-11-27',
            dueDate: '2026-11-26',
            lines: [{ productId: prod.id, qtyMilli: 1000 }],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);

    await assertTrialBalanceZero(owner.tenantId);
  });

  it('5. MOD-005 Cash Session ON/OFF & closed-date enforcement on Sales, Void & Sales Returns', async () => {
    const owner = await signupOwner('Cash Session POS');
    const bankId = await createBankAccount(owner.accessToken, 'DBBL Bank', 'BANK');
    const custId = await createCustomer(owner.accessToken, 'Credit Customer');
    const prod = await createProductWithStock(owner.accessToken, {
      name: 'Soap Bar',
      sellingPriceMinor: 5000,
      purchasePriceMinor: 3500,
      openingStockMilli: 20000,
    });

    // Enable MOD-005 daily cash session tracking
    expect(
      (await apiJson('POST', '/api/v1/settings/value', owner.accessToken, { key: 'cash_session_enabled', value: 'on' })).status,
    ).toBe(200);

    // Cash sale WITHOUT open session => 409 CASH_SESSION_REQUIRED
    const cashNoSess = await apiJson(
      'POST',
      '/api/v1/sales',
      owner.accessToken,
      {
        lines: [{ productId: prod.id, qtyMilli: 1000 }],
        payments: [{ accountCode: 'CASH:MAIN', amountMinor: 5000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(cashNoSess.status).toBe(409);

    // Bank-only sale and unpaid credit sale WITHOUT open cash session => SUCCEED!
    const bankSale = await apiJson(
      'POST',
      '/api/v1/sales',
      owner.accessToken,
      {
        lines: [{ productId: prod.id, qtyMilli: 1000 }],
        payments: [{ accountCode: `BANK:${bankId}`, amountMinor: 5000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(bankSale.status).toBe(201);

    const creditSale = await apiJson(
      'POST',
      '/api/v1/sales',
      owner.accessToken,
      {
        partyId: custId,
        lines: [{ productId: prod.id, qtyMilli: 1000 }],
        payments: [],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(creditSale.status).toBe(201);

    // Start today's cash session using server's businessDate
    const preDay = await apiJson<{ businessDate: string }>('GET', '/api/v1/money/day', owner.accessToken);
    expect(preDay.status).toBe(200);
    const todayDate = preDay.json.businessDate;

    const sess = await apiJson<{ data: { id: string; businessDate: string; version: number } }>(
      'POST',
      '/api/v1/money/day/start',
      owner.accessToken,
      {
        businessDate: todayDate,
        openingAmountMinor: 10000,
        counterpartAccountCode: 'OWNER_CURRENT_ACCOUNT',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(sess.status).toBe(201);
    const sessionId = sess.json.data.id;

    // Cash sale NOW succeeds & increases cashInMinor in /api/v1/money/day
    const cashSaleRes = await apiJson(
      'POST',
      '/api/v1/sales',
      owner.accessToken,
      {
        businessDate: todayDate,
        lines: [{ productId: prod.id, qtyMilli: 2000 }],
        payments: [{ accountCode: 'CASH:MAIN', amountMinor: 10000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(cashSaleRes.status).toBe(201);
    const cashSale = decodeSalesInvoiceDetail(cashSaleRes.json);

    const dayStatus = await apiJson<{ todaySession: { cashInMinor: number; expectedClosingMinor: number } }>(
      'GET',
      '/api/v1/money/day',
      owner.accessToken,
    );
    expect(dayStatus.json.todaySession.cashInMinor).toBe(10000);
    expect(dayStatus.json.todaySession.expectedClosingMinor).toBe(20000);

    // Close cash session => cash sale, cash void, and cash return on closed date are ALL blocked 409!
    const closeRes = await apiJson<{ data: { version: number } }>(
      'POST',
      `/api/v1/money/day/${sessionId}/close`,
      owner.accessToken,
      { countedClosingMinor: 20000 },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(closeRes.status).toBe(200);

    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          {
            businessDate: todayDate,
            lines: [{ productId: prod.id, qtyMilli: 1000 }],
            payments: [{ accountCode: 'CASH:MAIN', amountMinor: 5000 }],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(409);

    expect(
      (
        await apiJson('POST', `/api/v1/sales/${cashSale.data.id}/void`, owner.accessToken, {
          expectedVersion: 1,
          reason: 'Try void on closed day',
        })
      ).status,
    ).toBe(409);

    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales-returns',
          owner.accessToken,
          {
            saleId: cashSale.data.id,
            businessDate: todayDate,
            reason: 'DAMAGED',
            lines: [{ saleLineId: String(cashSale.data.lines[0].id), qty: 1000 }],
            refundMinor: 5000,
            refundAccountCode: 'CASH:MAIN',
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(409);

    // Reopen session => cash void succeeds!
    const reopen = await apiJson(
      'POST',
      `/api/v1/money/day/${sessionId}/reopen`,
      owner.accessToken,
      { reason: 'Correcting walk-in sale' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(reopen.status).toBe(200);

    const voidOk = await apiJson('POST', `/api/v1/sales/${cashSale.data.id}/void`, owner.accessToken, {
      expectedVersion: 1,
      reason: 'Customer cancelled',
    });
    expect(voidOk.status).toBe(200);
    expect(decodeSalesInvoiceDetail(voidOk.json).data.status).toBe('VOIDED');

    await assertTrialBalanceZero(owner.tenantId);
  });

  it('6. Invoice Void CAS, receipts/returns guards, full lot & stock restoration, and Sales Returns partial/final/refund-caps lifecycle', async () => {
    const owner = await signupOwner('Returns & Void Mart');
    const roles = await getRoleMap(owner.accessToken);
    const bankId = await createBankAccount(owner.accessToken, 'City Bank', 'BANK');
    const custId = await createCustomer(owner.accessToken, 'Jamal Store');
    const prod = await createProductWithStock(owner.accessToken, {
      name: 'Coffee Jar',
      sellingPriceMinor: 30000, // ৳300
      purchasePriceMinor: 20000, // ৳200
      openingStockMilli: 10000, // 10 Pcs
    });

    // Sale #1 (for void + receipt guard test): 3 Pcs = ৳900, paid ৳300 CASH, due ৳600
    const s1 = decodeSalesInvoiceDetail(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          {
            partyId: custId,
            lines: [{ productId: prod.id, qtyMilli: 3000 }],
            payments: [{ accountCode: 'CASH:MAIN', amountMinor: 30000 }],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).json,
    );
    const rcp = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/customer-payments',
      owner.accessToken,
      { customerPartyId: custId, accountCode: 'CASH:MAIN', amountMinor: 20000, saleIds: [s1.data.id] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(rcp.status).toBe(201);

    // Void blocked while active receipt exists => 409 SALE_HAS_RECEIPTS
    expect(
      (
        await apiJson('POST', `/api/v1/sales/${s1.data.id}/void`, owner.accessToken, {
          expectedVersion: 1,
          reason: 'Blocked by receipt',
        })
      ).status,
    ).toBe(409);

    // Void receipt first, then test stale version conflict (409), then valid void (200), then double-void (409)
    expect(
      (
        await apiJson('POST', `/api/v1/customer-payments/${rcp.json.data.id}/void`, owner.accessToken, {
          expectedVersion: 1,
          reason: 'Undo receipt before invoice void',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await apiJson('POST', `/api/v1/sales/${s1.data.id}/void`, owner.accessToken, {
          expectedVersion: 99,
          reason: 'Stale version',
        })
      ).status,
    ).toBe(409);

    const voidS1 = await apiJson('POST', `/api/v1/sales/${s1.data.id}/void`, owner.accessToken, {
      expectedVersion: 1,
      reason: 'Wrong item billed',
    });
    expect(voidS1.status).toBe(200);
    expect(decodeSalesInvoiceDetail(voidS1.json).data.version).toBe(2);
    expect(
      (
        await apiJson('POST', `/api/v1/sales/${s1.data.id}/void`, owner.accessToken, {
          expectedVersion: 2,
          reason: 'Already voided',
        })
      ).status,
    ).toBe(409);
    // Voided sale cannot be queried for returnable or returned => 409
    expect((await apiJson('GET', `/api/v1/sales-returns/returnable/${s1.data.id}`, owner.accessToken)).status).toBe(409);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales-returns',
          owner.accessToken,
          { saleId: s1.data.id, reason: 'OTHER', lines: [{ saleLineId: String(s1.data.lines[0].id), qty: 1000 }] },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(409);

    // Stock fully restored back to 10 Pcs!
    const stockCheck = decodePosProductsForMode(
      (await apiJson('GET', '/api/v1/sales/pos-products', owner.accessToken)).json,
      'LEGACY',
    );
    expect(stockCheck.items[0].qtyOnHand).toBe(10000);

    // Sale #2 (for partial + final sales returns): 4 Pcs = ৳1,200, paid ৳900 CASH, due ৳300
    const s2 = decodeSalesInvoiceDetail(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          {
            partyId: custId,
            businessDate: '2026-11-20',
            lines: [{ productId: prod.id, qtyMilli: 4000 }],
            payments: [{ accountCode: 'CASH:MAIN', amountMinor: 90000 }],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).json,
    );
    const s2LineId = String(s2.data.lines[0].id);

    // Check returnable facts via strict decoder
    const retable1 = decodeReturnableSale(
      (await apiJson('GET', `/api/v1/sales-returns/returnable/${s2.data.id}`, owner.accessToken)).json,
    );
    expect(retable1.data.lines[0].qtyReturnable).toBe(4000);
    expect(retable1.data.refundLimit.perReturnMinor).toBeNull();

    // Return date before sale date => 400
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales-returns',
          owner.accessToken,
          {
            saleId: s2.data.id,
            businessDate: '2026-11-19',
            reason: 'DAMAGED',
            lines: [{ saleLineId: s2LineId, qty: 1000 }],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);

    // Partial Return #1: 2 Pcs (৳600) pure credit => settles ৳300 due + creates ৳300 customer advance!
    const ret1Op = generateUlid();
    const ret1Res = await apiJson<{ data: { id: string; creditMinor: number; refundMinor: number } }>(
      'POST',
      '/api/v1/sales-returns',
      owner.accessToken,
      {
        saleId: s2.data.id,
        businessDate: '2026-11-27',
        reason: 'DAMAGED',
        note: '2 jars broken',
        lines: [{ saleLineId: s2LineId, qty: 2000 }],
        refundMinor: 0,
      },
      { 'Idempotency-Key': ret1Op },
    );
    expect(ret1Res.status).toBe(201);
    expect(ret1Res.json.data.creditMinor).toBe(60000);
    expect(ret1Res.json.data.refundMinor).toBe(0);

    // Idempotent replay of Return #1
    const ret1Replay = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/sales-returns',
      owner.accessToken,
      {
        saleId: s2.data.id,
        businessDate: '2026-11-27',
        reason: 'DAMAGED',
        note: '2 jars broken',
        lines: [{ saleLineId: s2LineId, qty: 2000 }],
        refundMinor: 0,
      },
      { 'Idempotency-Key': ret1Op },
    );
    expect(ret1Replay.json.data.id).toBe(ret1Res.json.data.id);

    // Customer standing: due = 0, advance = 30000!
    const standAfterRet1 = decodeCustomerStanding(
      (await apiJson('GET', `/api/v1/customers/${custId}/standing`, owner.accessToken)).json,
    );
    expect(standAfterRet1.data.dueMinor).toBe(0);
    expect(standAfterRet1.data.advanceMinor).toBe(30000);

    // Voiding s2 is now blocked because sales returns exist => 409 SALE_HAS_RETURNS
    expect(
      (
        await apiJson('POST', `/api/v1/sales/${s2.data.id}/void`, owner.accessToken, {
          expectedVersion: 1,
          reason: 'Cannot void after return',
        })
      ).status,
    ).toBe(409);

    // Create custom role with cash refund caps: perReturn = 20000 (৳200), perDay = 25000 (৳250)
    const capRole = await apiJson<{ data: { id: string } }>('POST', '/api/v1/roles', owner.accessToken, {
      name: 'Capped Returns Clerk',
      permissions: ['sale.invoice.view', 'sale.return.create', 'cash.account.view', 'bank.account.view'],
      cashRefundPerReturnMinor: 20000,
      cashRefundPerDayMinor: 25000,
    });
    expect(capRole.status).toBe(201);
    const clerk = await createStaffAndLogin(owner.accessToken, capRole.json.data.id, 'Capped Clerk');

    // Clerk tries ৳250 cash refund (> 20000 perReturn cap) => 403 CASH_REFUND_LIMIT_EXCEEDED
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales-returns',
          clerk.accessToken,
          {
            saleId: s2.data.id,
            businessDate: '2026-11-27',
            reason: 'CHANGED_MIND',
            lines: [{ saleLineId: s2LineId, qty: 1000 }],
            refundMinor: 25000,
            refundAccountCode: 'CASH:MAIN',
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(403);

    // Clerk does 1 Pc (৳300) with ৳150 cash refund + ৳150 credit => SUCCEEDS (15000 <= 20000)
    const ret2Res = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/sales-returns',
      clerk.accessToken,
      {
        saleId: s2.data.id,
        businessDate: '2026-11-27',
        reason: 'CHANGED_MIND',
        lines: [{ saleLineId: s2LineId, qty: 1000 }],
        refundMinor: 15000,
        refundAccountCode: 'CASH:MAIN',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(ret2Res.status).toBe(201);

    // Clerk tries another ৳150 cash refund same day (15000 + 15000 = 30000 > 25000 daily cap) => 403 CASH_REFUND_DAILY_LIMIT_EXCEEDED!
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales-returns',
          clerk.accessToken,
          {
            saleId: s2.data.id,
            businessDate: '2026-11-27',
            reason: 'WRONG_ITEM',
            lines: [{ saleLineId: s2LineId, qty: 1000 }],
            refundMinor: 15000,
            refundAccountCode: 'CASH:MAIN',
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(403);

    // Same clerk CAN refund via BANK account (cash cap only governs CASH drawer refunds) + final remaining 1 Pc!
    const ret3Res = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/sales-returns',
      clerk.accessToken,
      {
        saleId: s2.data.id,
        businessDate: '2026-11-27',
        reason: 'WRONG_ITEM',
        lines: [{ saleLineId: s2LineId, qty: 1000 }],
        refundMinor: 30000,
        refundAccountCode: `BANK:${bankId}`,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(ret3Res.status).toBe(201);

    // Over-returning when qtyReturnable === 0 => 409 RETURN_QTY_EXCEEDED
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales-returns',
          owner.accessToken,
          {
            saleId: s2.data.id,
            reason: 'OTHER',
            lines: [{ saleLineId: s2LineId, qty: 1000 }],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(409);

    // Walk-in return with creditMinor > 0 => 400 WALK_IN_CREDIT_NOT_ALLOWED
    const walkSale = decodeSalesInvoiceDetail(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          {
            lines: [{ productId: prod.id, qtyMilli: 1000 }],
            payments: [{ accountCode: 'CASH:MAIN', amountMinor: 30000 }],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).json,
    );
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales-returns',
          owner.accessToken,
          {
            saleId: walkSale.data.id,
            reason: 'OTHER',
            lines: [{ saleLineId: String(walkSale.data.lines[0].id), qty: 1000 }],
            refundMinor: 0,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);

    // Sales return history unwrapped pagination & detail
    const hist1 = decodeSalesReturnHistory(
      (await apiJson('GET', '/api/v1/sales-returns?limit=2', owner.accessToken)).json,
    );
    expect(hist1.returns).toHaveLength(2);
    expect(hist1.nextCursor).not.toBeNull();
    expect(hist1.totalValueMinor).toBe(120000);
    expect(hist1.totalRefundMinor).toBe(45000);

    const hist2 = decodeSalesReturnHistory(
      (await apiJson('GET', `/api/v1/sales-returns?limit=2&cursor=${hist1.nextCursor}`, owner.accessToken)).json,
    );
    expect(hist2.returns).toHaveLength(1);
    expect(hist2.nextCursor).toBeNull();

    const retDetail = await apiJson<{ data: { id: string } }>(
      'GET',
      `/api/v1/sales-returns/${ret1Res.json.data.id}`,
      owner.accessToken,
    );
    expect(retDetail.status).toBe(200);
    expect(retDetail.json.data.id).toBe(ret1Res.json.data.id);
    expect((await apiJson('GET', `/api/v1/sales-returns/${generateUlid()}`, owner.accessToken)).status).toBe(404);
    expect((await apiJson('GET', '/api/v1/sales-returns/bad-id', owner.accessToken)).status).toBe(400);

    // Ensure cashier role exists in roleMap for coverage parity
    expect(roles.cashier).toBeTruthy();
    await assertTrialBalanceZero(owner.tenantId);
  });

  it('7. RBAC, non-disclosing account visibility, cost redaction on replay, two-tenant isolation, mid-tx rollback & v6->v7 migration', async () => {
    const tenantA = await signupOwner('Tenant A Sales');
    const tenantB = await signupOwner('Tenant B Sales');
    const rolesA = await getRoleMap(tenantA.accessToken);

    const cashierA = await createStaffAndLogin(tenantA.accessToken, rolesA.cashier, 'Cashier A');
    const storekeeperA = await createStaffAndLogin(tenantA.accessToken, rolesA.storekeeper, 'Storekeeper A');

    // Custom role with sale.invoice.create + sale.return.create + cash.account.view ONLY (NO bank.account.view)
    const cashOnlyRole = await apiJson<{ data: { id: string } }>('POST', '/api/v1/roles', tenantA.accessToken, {
      name: 'Cash Only Seller',
      permissions: ['sale.invoice.view', 'sale.invoice.create', 'sale.return.create', 'cash.account.view'],
      cashRefundPerReturnMinor: 50000,
      cashRefundPerDayMinor: 100000,
    });
    const cashOnlyStaff = await createStaffAndLogin(tenantA.accessToken, cashOnlyRole.json.data.id, 'Cash Only');

    const bankA = await createBankAccount(tenantA.accessToken, 'Secret Bank A', 'BANK');
    const custA = await createCustomer(tenantA.accessToken, 'Customer A');
    const prodA = await createProductWithStock(tenantA.accessToken, {
      name: 'Widget A',
      sellingPriceMinor: 20000,
      purchasePriceMinor: 12000,
      openingStockMilli: 10000,
    });

    // Storekeeper denied 403 across all sales/draft/return endpoints
    expect((await apiJson('GET', '/api/v1/sales/pos-products', storekeeperA.accessToken)).status).toBe(403);
    expect((await apiJson('GET', '/api/v1/sales/drafts', storekeeperA.accessToken)).status).toBe(403);
    expect((await apiJson('GET', '/api/v1/sales', storekeeperA.accessToken)).status).toBe(403);
    expect((await apiJson('GET', `/api/v1/customers/${custA}/standing`, storekeeperA.accessToken)).status).toBe(403);
    expect((await apiJson('GET', '/api/v1/sales-returns', storekeeperA.accessToken)).status).toBe(403);

    // Cash-only staff denied 403 BEFORE DB lookup when trying BANK payment (non-disclosing!)
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          cashOnlyStaff.accessToken,
          {
            lines: [{ productId: prodA.id, qtyMilli: 1000 }],
            payments: [{ accountCode: `BANK:${generateUlid()}`, amountMinor: 20000 }],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(403);

    // Owner posts a bank-paid sale => cash-only staff CANNOT void it or refund via bank (403)
    const bankSale = decodeSalesInvoiceDetail(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          tenantA.accessToken,
          {
            partyId: custA,
            lines: [{ productId: prodA.id, qtyMilli: 2000 }],
            payments: [{ accountCode: `BANK:${bankA}`, amountMinor: 40000 }],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).json,
    );
    expect(
      (
        await apiJson('POST', `/api/v1/sales/${bankSale.data.id}/void`, cashOnlyStaff.accessToken, {
          expectedVersion: 1,
          reason: 'No bank perm',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales-returns',
          cashOnlyStaff.accessToken,
          {
            saleId: bankSale.data.id,
            reason: 'OTHER',
            lines: [{ saleLineId: String(bankSale.data.lines[0].id), qty: 1000 }],
            refundMinor: 20000,
            refundAccountCode: `BANK:${bankA}`,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(403);

    // Cashier (no inventory.cost.view): POST sale + idempotent replay + GET :id MUST strictly omit cost fields!
    const cashierOp = generateUlid();
    const cashierPost = await apiJson(
      'POST',
      '/api/v1/sales',
      cashierA.accessToken,
      {
        lines: [{ productId: prodA.id, qtyMilli: 1000 }],
        payments: [{ accountCode: 'CASH:MAIN', amountMinor: 20000 }],
      },
      { 'Idempotency-Key': cashierOp },
    );
    expect(cashierPost.status).toBe(201);
    const decodedCashierPost = decodeSalesInvoiceDetail(cashierPost.json);
    expect('cogsMinor' in decodedCashierPost.data).toBe(false);
    expect('profitMinor' in decodedCashierPost.data).toBe(false);
    expect('costMinor' in decodedCashierPost.data.lines[0]).toBe(false);
    expect((decodedCashierPost.data.lines[0].allocations as Array<{ unitCostUsed: unknown }>)[0].unitCostUsed).toBeNull();

    const cashierReplay = decodeSalesInvoiceDetail(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          cashierA.accessToken,
          {
            lines: [{ productId: prodA.id, qtyMilli: 1000 }],
            payments: [{ accountCode: 'CASH:MAIN', amountMinor: 20000 }],
          },
          { 'Idempotency-Key': cashierOp },
        )
      ).json,
    );
    expect('cogsMinor' in cashierReplay.data).toBe(false);

    // Two-tenant physical isolation: Tenant B gets 404 on Tenant A's sale, draft, customer, returnable
    const draftA = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/sales/drafts',
      tenantA.accessToken,
      { label: 'Draft A', customerName: null, itemCount: 1, grandTotalMinor: 20000, cart: {} },
      { 'Idempotency-Key': generateUlid() },
    );
    expect((await apiJson('GET', `/api/v1/sales/${bankSale.data.id}`, tenantB.accessToken)).status).toBe(404);
    expect((await apiJson('GET', `/api/v1/sales/drafts/${draftA.json.data.id}`, tenantB.accessToken)).status).toBe(404);
    expect((await apiJson('GET', `/api/v1/customers/${custA}/standing`, tenantB.accessToken)).status).toBe(404);
    expect((await apiJson('GET', `/api/v1/sales-returns/returnable/${bankSale.data.id}`, tenantB.accessToken)).status).toBe(404);

    // Real mid-transaction transactionSync rollback via DO RPC testHook!
    const stubA = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(tenantA.tenantId));
    const beforeCounts = await runInDurableObject(stubA, async (_inst: TenantDO, state) => ({
      sales: state.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM sales').one().c,
      journal: state.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM journal_entries').one().c,
      stock: state.storage.sql
        .exec<{ s: number }>('SELECT stock_qty_milli AS s FROM products WHERE id = ?', prodA.id)
        .one().s,
      drafts: state.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM sale_drafts').one().c,
    }));

    const failedRpc = await stubA.postSale(
      tenantA.tenantId,
      tenantA.userId,
      generateUlid(),
      {
        draftId: draftA.json.data.id,
        lines: [{ productId: prodA.id, qtyMilli: 2000 }],
        payments: [{ accountCode: 'CASH:MAIN', amountMinor: 40000 }],
      },
      { failAfterJournal: true },
    );
    expect(failedRpc.ok).toBe(false);

    const afterCounts = await runInDurableObject(stubA, async (_inst: TenantDO, state) => ({
      sales: state.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM sales').one().c,
      journal: state.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM journal_entries').one().c,
      stock: state.storage.sql
        .exec<{ s: number }>('SELECT stock_qty_milli AS s FROM products WHERE id = ?', prodA.id)
        .one().s,
      drafts: state.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM sale_drafts').one().c,
    }));
    expect(afterCounts).toEqual(beforeCounts);

    // Real v6 -> v7 schema migration under PRAGMA foreign_keys = ON with pre-existing v6 sales & sale_lines rows
    const migTenantId = generateUlid();
    const migStub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(migTenantId));
    await runInDurableObject(migStub, async (_inst: TenantDO, state) => {
      const sql = state.storage.sql;
      sql.exec('PRAGMA foreign_keys = OFF');
      const existingTables = sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
        )
        .toArray();
      for (const t of existingTables) {
        sql.exec(`DROP TABLE IF EXISTS "${t.name}"`);
      }
      sql.exec('PRAGMA foreign_keys = ON');
      // Apply v1..v6 manually
      for (const m of TENANT_MIGRATIONS.filter((x) => x.version <= 6)) {
        for (const stmt of m.statements) sql.exec(stmt);
        sql.exec(
          'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
          m.version,
          m.name,
          '2026-11-20T00:00:00.000Z',
        );
      }
      // Insert pre-v7 legacy product, sale & sale_line
      const legacyProdId = generateUlid();
      const legacySaleId = generateUlid();
      const legacyLineId = generateUlid();
      sql.exec(
        `INSERT INTO products (id, sku, name, stock_qty_milli, unit_cost_subminor, unit_price_minor, purchase_price_minor)
         VALUES (?, 'LEG-1', 'Legacy Item', 5000, 100000, 2000, 1000)`,
        legacyProdId,
      );
      sql.exec(
        `INSERT INTO sales (id, invoice_no, business_date, customer_id, subtotal_minor, paid_minor, due_minor, status, created_at)
         VALUES (?, 'INV-LEGACY-1', '2026-11-15', NULL, 4000, 4000, 0, 'POSTED', '2026-11-15T10:00:00.000Z')`,
        legacySaleId,
      );
      sql.exec(
        `INSERT INTO sale_lines (id, sale_id, line_no, product_id, qty_milli, unit_price_minor, line_total_minor, unit_cost_subminor)
         VALUES (?, ?, 1, ?, 2000, 2000, 4000, 100000)`,
        legacyLineId,
        legacySaleId,
        legacyProdId,
      );

      sql.exec("INSERT OR REPLACE INTO tenant_meta (key, value) VALUES ('sale_seq', '5')");

      // Apply v7 under PRAGMA foreign_keys = ON
      const v7 = TENANT_MIGRATIONS.find((x) => x.version === 7);
      expect(v7).toBeDefined();
      for (const stmt of v7 ? v7.statements : []) sql.exec(stmt);
      sql.exec(
        'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
        v7 ? v7.version : 7,
        v7 ? v7.name : '0007',
        '2026-11-27T00:00:00.000Z',
      );

      const migratedSale = sql
        .exec<{ grand_total_minor: number; version: number; origin_mode: string }>(
          'SELECT grand_total_minor, version, origin_mode FROM sales WHERE id = ?',
          legacySaleId,
        )
        .one();
      expect(migratedSale).toEqual({ grand_total_minor: 4000, version: 1, origin_mode: 'ONLINE' });
      const migratedLine = sql
        .exec<{ net_amount_minor: number }>('SELECT net_amount_minor FROM sale_lines WHERE id = ?', legacyLineId)
        .one();
      expect(migratedLine.net_amount_minor).toBe(4000);
      // P2-7: inv_seq inherits pre-existing sale_seq so INV numbers never collide
      const invSeq = sql.exec<{ value: string }>("SELECT value FROM tenant_meta WHERE key = 'inv_seq'").one().value;
      expect(invSeq).toBe('5');
    });

    await assertTrialBalanceZero(tenantA.tenantId);
    await assertTrialBalanceZero(tenantB.tenantId);
  });

  it('8. Adversarial Review Regression Suite (P0-1 rounding returns, P0-2 void lot/negative netting, P0-3 daily cap backdate/future, P1-4 100% discount, P1-5 void anti-oracle, P1-6 safe-int bounds)', async () => {
    const owner = await signupOwner('Adversarial Proof Mart');
    const custId = await createCustomer(owner.accessToken, 'Audit Customer');
    expect(
      (await apiJson('POST', '/api/v1/settings/value', owner.accessToken, { key: 'allow_negative_stock', value: 'on' })).status,
    ).toBe(200);

    // P0-1a: Rounded-down walk-in sale (1049 -> 1000, roundingMinor = -49) cannot extract 1049 on return!
    const pRoundDown = await createProductWithStock(owner.accessToken, {
      name: 'Round Down Item',
      sellingPriceMinor: 1049,
      purchasePriceMinor: 700,
      openingStockMilli: 5000,
    });
    const downSale = decodeSalesInvoiceDetail(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          {
            applyRounding: true,
            lines: [{ productId: pRoundDown.id, qtyMilli: 1000 }],
            payments: [{ accountCode: 'CASH:MAIN', amountMinor: 1000 }],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).json,
    );
    expect(downSale.data.grandTotalMinor).toBe(1000);
    expect(downSale.data.lines[0].netAmountMinor).toBe(1000);
    // Attempting to refund 1049 MUST fail 400 (cannot exceed returnValueMinor = 1000)
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales-returns',
          owner.accessToken,
          {
            saleId: downSale.data.id,
            reason: 'CHANGED_MIND',
            lines: [{ saleLineId: String(downSale.data.lines[0].id), qty: 1000 }],
            refundMinor: 1049,
            refundAccountCode: 'CASH:MAIN',
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);
    // Refunding exact 1000 succeeds
    const downRet = await apiJson<{ data: { returnValueMinor: number; refundMinor: number } }>(
      'POST',
      '/api/v1/sales-returns',
      owner.accessToken,
      {
        saleId: downSale.data.id,
        reason: 'CHANGED_MIND',
        lines: [{ saleLineId: String(downSale.data.lines[0].id), qty: 1000 }],
        refundMinor: 1000,
        refundAccountCode: 'CASH:MAIN',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(downRet.status).toBe(201);
    expect(downRet.json.data.returnValueMinor).toBe(1000);
    expect(downRet.json.data.refundMinor).toBe(1000);

    // P0-1b: Rounded-up credit sale (1051 -> 1100, roundingMinor = +49) settles 100% of dueMinor to 0 on full return!
    const pRoundUp = await createProductWithStock(owner.accessToken, {
      name: 'Round Up Item',
      sellingPriceMinor: 1051,
      purchasePriceMinor: 700,
      openingStockMilli: 5000,
    });
    const upSale = decodeSalesInvoiceDetail(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          {
            partyId: custId,
            applyRounding: true,
            lines: [{ productId: pRoundUp.id, qtyMilli: 1000 }],
            payments: [],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).json,
    );
    expect(upSale.data.grandTotalMinor).toBe(1100);
    expect(upSale.data.dueMinor).toBe(1100);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales-returns',
          owner.accessToken,
          {
            saleId: upSale.data.id,
            reason: 'DAMAGED',
            lines: [{ saleLineId: String(upSale.data.lines[0].id), qty: 1000 }],
            refundMinor: 0,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(201);
    const upAfter = decodeSalesInvoiceDetail(
      (await apiJson('GET', `/api/v1/sales/${upSale.data.id}`, owner.accessToken)).json,
    );
    expect(upAfter.data.dueMinor).toBe(0);

    // P0-2 Scenario A: Voiding OWNED-lot sale after intervening NEGATIVE sale keeps SUM(open lots) == max(0, stock_qty_milli)
    const pVoidA = await createProductWithStock(owner.accessToken, {
      name: 'Void Lot Scenario A',
      sellingPriceMinor: 1000,
      purchasePriceMinor: 600,
      openingStockMilli: 10000,
    });
    const sA1 = decodeSalesInvoiceDetail(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          { lines: [{ productId: pVoidA.id, qtyMilli: 10000 }], payments: [{ accountCode: 'CASH:MAIN', amountMinor: 10000 }] },
          { 'Idempotency-Key': generateUlid() },
        )
      ).json,
    );
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          { lines: [{ productId: pVoidA.id, qtyMilli: 4000 }], payments: [{ accountCode: 'CASH:MAIN', amountMinor: 4000 }] },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await apiJson('POST', `/api/v1/sales/${sA1.data.id}/void`, owner.accessToken, {
          expectedVersion: 1,
          reason: 'Void S1 after negative S2',
        })
      ).status,
    ).toBe(200);

    // P0-2 Scenario B: Voiding NEGATIVE sale after intervening stock-IN lot creates tracked OWNED lot for restored positive stock
    const pVoidB = await createProductWithStock(owner.accessToken, {
      name: 'Void Lot Scenario B',
      sellingPriceMinor: 1000,
      purchasePriceMinor: 600,
      openingStockMilli: 0,
    });
    const sB1 = decodeSalesInvoiceDetail(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          { lines: [{ productId: pVoidB.id, qtyMilli: 10000 }], payments: [{ accountCode: 'CASH:MAIN', amountMinor: 10000 }] },
          { 'Idempotency-Key': generateUlid() },
        )
      ).json,
    );
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/inventory/adjustments',
          owner.accessToken,
          { productId: pVoidB.id, qtyDelta: 15000, reason: 'RECOUNT', note: 'Restock +15' },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await apiJson('POST', `/api/v1/sales/${sB1.data.id}/void`, owner.accessToken, {
          expectedVersion: 1,
          reason: 'Void negative sale after restock',
        })
      ).status,
    ).toBe(200);

    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(owner.tenantId));
    await runInDurableObject(stub, async (_inst: TenantDO, state) => {
      for (const [pid, expectedQty] of [
        [pVoidA.id, 6000],
        [pVoidB.id, 15000],
      ] as const) {
        const stock = state.storage.sql
          .exec<{ s: number }>('SELECT stock_qty_milli AS s FROM products WHERE id = ?', pid)
          .one().s;
        const openLotSum = state.storage.sql
          .exec<{ s: number }>(
            "SELECT COALESCE(SUM(qty_remaining_milli), 0) AS s FROM stock_lots WHERE product_id = ? AND owner_type = 'OWNED' AND status = 'OPEN'",
            pid,
          )
          .one().s;
        expect(stock).toBe(expectedQty);
        expect(openLotSum).toBe(expectedQty);
      }
    });

    // P0-3: Daily cash refund cap CANNOT be bypassed by backdating or future-dating businessDate!
    const capRole = await apiJson<{ data: { id: string } }>('POST', '/api/v1/roles', owner.accessToken, {
      name: 'AntiBypass Clerk',
      permissions: ['sale.invoice.view', 'sale.invoice.create', 'sale.return.create', 'cash.account.view'],
      cashRefundPerReturnMinor: 20000,
      cashRefundPerDayMinor: 25000,
    });
    const clerk = await createStaffAndLogin(owner.accessToken, capRole.json.data.id, 'AntiBypass Clerk');
    const preDay = await apiJson<{ businessDate: string }>('GET', '/api/v1/money/day', owner.accessToken);
    const today = preDay.json.businessDate;
    const dObj = new Date(`${today}T00:00:00.000Z`);
    const yestObj = new Date(dObj.getTime() - 86_400_000);
    const tomObj = new Date(dObj.getTime() + 86_400_000);
    const yesterday = yestObj.toISOString().slice(0, 10);
    const tomorrow = tomObj.toISOString().slice(0, 10);

    const oldSale = decodeSalesInvoiceDetail(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          {
            partyId: custId,
            businessDate: yesterday,
            lines: [{ productId: pRoundUp.id, qtyMilli: 4000, unitPriceMinor: 10000 }],
            payments: [{ accountCode: 'CASH:MAIN', amountMinor: 40000 }],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).json,
    );
    const oldLineId = String(oldSale.data.lines[0].id);
    // Refund #1 on today (15000) succeeds
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales-returns',
          clerk.accessToken,
          {
            saleId: oldSale.data.id,
            businessDate: today,
            reason: 'OTHER',
            lines: [{ saleLineId: oldLineId, qty: 2000 }],
            refundMinor: 15000,
            refundAccountCode: 'CASH:MAIN',
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(201);
    // Refund #2 backdated to yesterday (15000) MUST BE BLOCKED 403 because operational_date = today already used 15000!
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales-returns',
          clerk.accessToken,
          {
            saleId: oldSale.data.id,
            businessDate: yesterday,
            reason: 'OTHER',
            lines: [{ saleLineId: oldLineId, qty: 2000 }],
            refundMinor: 15000,
            refundAccountCode: 'CASH:MAIN',
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(403);
    // Future return businessDate => 400 VALIDATION_ERROR
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales-returns',
          clerk.accessToken,
          {
            saleId: oldSale.data.id,
            businessDate: tomorrow,
            reason: 'OTHER',
            lines: [{ saleLineId: oldLineId, qty: 1000 }],
            refundMinor: 5000,
            refundAccountCode: 'CASH:MAIN',
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);

    // P1-4 & P2-7: 100%-discounted sale reports grandTotalMinor === 0, negative profitMinor, and returnable === false
    const freeSale = decodeSalesInvoiceDetail(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          {
            discountMinor: 10000,
            lines: [{ productId: pRoundUp.id, qtyMilli: 1000, unitPriceMinor: 10000 }],
            payments: [],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).json,
    );
    expect(freeSale.data.grandTotalMinor).toBe(0);
    expect(freeSale.data.profitMinor).toBe(-(freeSale.data.cogsMinor as number));
    const freeList = decodeSalesInvoices(
      (await apiJson('GET', `/api/v1/sales?search=${freeSale.data.number}`, owner.accessToken)).json,
    );
    expect(freeList.items[0].grandTotalMinor).toBe(0);
    expect(freeList.totals.salesMinor).toBe(0);
    const freeRetable = decodeReturnableSale(
      (await apiJson('GET', `/api/v1/sales-returns/returnable/${freeSale.data.id}`, owner.accessToken)).json,
    );
    expect(freeRetable.data.grandTotalMinor).toBe(0);
    expect(freeRetable.data.lines[0].returnable).toBe(false);

    // P1-5: Anti-oracle on voidSaleTx — cash-only clerk gets 403 (NOT 404) on non-existent sale ULID!
    const nonExistVoid = await apiJson('POST', `/api/v1/sales/${generateUlid()}/void`, clerk.accessToken, {
      expectedVersion: 1,
      reason: 'Probe existence',
    });
    expect(nonExistVoid.status).toBe(403);

    // P1-6 + Closing P1/P2: Safe-integer overflow bounds on line totals, COGS, and stock quantities rejected cleanly with 400 (never 500)
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          {
            lines: [
              { productId: pRoundUp.id, qtyMilli: 1000, unitPriceMinor: MAX_MONEY_MINOR },
              { productId: pRoundUp.id, qtyMilli: 1000, unitPriceMinor: 1 },
            ],
            payments: [],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);
    // Closing P1: High-cost item sold at qty that overflows MAX_MONEY_MINOR in COGS must return 400 (not 500)
    const highCostProd = await createProductWithStock(owner.accessToken, {
      name: 'High Cost Bar',
      sellingPriceMinor: 100,
      purchasePriceMinor: MAX_MONEY_MINOR,
      openingStockMilli: 0,
    });
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          {
            lines: [{ productId: highCostProd.id, qtyMilli: 2000, unitPriceMinor: 0 }],
            payments: [],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);
    // Closing P2: Repeated MAX_QTY_MILLI negative lines overflowing stock_qty_milli ceiling must return 400
    const zeroCostProd = await createProductWithStock(owner.accessToken, {
      name: 'Zero Cost Bulk',
      sellingPriceMinor: 0,
      purchasePriceMinor: 0,
      openingStockMilli: 0,
    });
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          {
            lines: [
              { productId: zeroCostProd.id, qtyMilli: 90_000_000_000_000, unitPriceMinor: 0 },
              { productId: zeroCostProd.id, qtyMilli: 1000, unitPriceMinor: 0 },
            ],
            payments: [],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);

    await assertTrialBalanceZero(owner.tenantId);
  });

  it('9. Exhaustive D20 validation, route error-branch & domain helper coverage in workerd', async () => {
    const owner = await signupOwner('Exhaustive Branch Mart');
    const prod = await createProductWithStock(owner.accessToken, {
      name: 'Branch Item',
      sellingPriceMinor: 5000,
      purchasePriceMinor: 3000,
      openingStockMilli: 5000,
    });
    const loanAcct = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/money/accounts',
      owner.accessToken,
      { name: 'Bank Loan', type: 'LOAN', openingAmountMinor: 0 },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(loanAcct.status).toBe(201);

    // LOAN account rejected on sale payment & return refund (400)
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          {
            lines: [{ productId: prod.id, qtyMilli: 1000 }],
            payments: [{ accountCode: `LOAN:${loanAcct.json.data.id}`, amountMinor: 5000 }],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);

    const posted = decodeSalesInvoiceDetail(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          owner.accessToken,
          {
            lines: [{ productId: prod.id, qtyMilli: 1000 }],
            payments: [{ accountCode: 'CASH:MAIN', amountMinor: 5000 }],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).json,
    );

    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales-returns',
          owner.accessToken,
          {
            saleId: posted.data.id,
            reason: 'OTHER',
            lines: [{ saleLineId: String(posted.data.lines[0].id), qty: 1000 }],
            refundMinor: 5000,
            refundAccountCode: `LOAN:${loanAcct.json.data.id}`,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);

    // Invalid ULIDs, missing records & invalid cursors across all endpoints
    expect((await apiJson('GET', '/api/v1/customers/bad-id/standing', owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', `/api/v1/customers/${generateUlid()}/standing`, owner.accessToken)).status).toBe(404);
    expect((await apiJson('GET', '/api/v1/sales/bad-id', owner.accessToken)).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/sales/bad-id/void', owner.accessToken, { expectedVersion: 1, reason: 'x' })).status).toBe(400);
    expect((await apiJson('POST', `/api/v1/sales/${generateUlid()}/void`, owner.accessToken, { expectedVersion: 1, reason: 'x' })).status).toBe(404);
    expect((await apiJson('GET', '/api/v1/sales-returns/returnable/bad-id', owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', `/api/v1/sales-returns/returnable/${generateUlid()}`, owner.accessToken)).status).toBe(404);
    expect((await apiJson('GET', `/api/v1/sales?cursor=${generateUlid()}`, owner.accessToken)).status).toBe(400);
    expect((await apiJson('GET', `/api/v1/sales-returns?cursor=${generateUlid()}`, owner.accessToken)).status).toBe(400);
    expect((await apiJson('DELETE', '/api/v1/sales/drafts/bad-id', owner.accessToken)).status).toBe(400);
    expect((await apiJson('PUT', '/api/v1/sales/drafts/bad-id', owner.accessToken, { label: 'A', customerName: null, itemCount: 0, grandTotalMinor: 0, cart: {}, expectedVersion: 1 })).status).toBe(400);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales-returns',
          owner.accessToken,
          { saleId: generateUlid(), reason: 'OTHER', lines: [{ saleLineId: generateUlid(), qty: 1000 }] },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales-returns',
          owner.accessToken,
          { saleId: posted.data.id, reason: 'OTHER', lines: [{ saleLineId: generateUlid(), qty: 1000 }] },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(404);

    // Direct validation branch matrix inside workerd for complete D20 Istanbul branch parity
    const idA = generateUlid();
    const idB = generateUlid();
    const hex24 = '0123456789abcdef01234567';
    expect(() => assertExactQueryParams(new URL('https://x.local?a=1'), ['b'])).toThrow();
    expect(() => assertExactQueryParams(new URL('https://x.local?a=1&a=2'), ['a'])).toThrow();
    expect(() => validatePosProductQuery({ search: 'x'.repeat(121) })).toThrow();
    expect(() => validatePosProductQuery({ barcode: 'x'.repeat(65) })).toThrow();
    expect(() => validatePosProductQuery({ categoryId: 'bad' })).toThrow();
    expect(() => validatePosProductQuery({ brandId: 'bad' })).toThrow();
    expect(() => validatePosProductQuery({ stockStatus: 'BAD' })).toThrow();
    expect(() => validatePosProductQuery({ customerPartyId: 'bad' })).toThrow();
    expect(() => validatePosProductQuery({ rankingMode: 'V9' })).toThrow();
    expect(() => validatePosProductQuery({ cursor: 'a'.repeat(121) })).toThrow();
    expect(() => validatePosProductQuery({ cursor: 'bad' })).toThrow();
    expect(() => validatePosProductQuery({ rankingMode: 'GLOBAL_V2', cursor: idA })).toThrow();
    expect(() => validatePosProductQuery({ rankingMode: 'GLOBAL_V2', cursor: `v2.1011.${idA}.${hex24}` })).toThrow();
    expect(() => validatePosProductQuery({ limit: 'abc' })).toThrow();
    expect(() => validatePosProductQuery({ limit: '101' })).toThrow();
    expect(validatePosProductQuery({ customerPartyId: idA, limit: '10' }).limit).toBe(10);

    expect(() => validateSaleDraftCreateInput(null)).toThrow();
    expect(() => validateSaleDraftCreateInput({ label: 'A', customerName: null, itemCount: 0, grandTotalMinor: 0, cart: {}, x: 1 })).toThrow();
    expect(() => validateSaleDraftCreateInput({ label: 1, customerName: null, itemCount: 0, grandTotalMinor: 0, cart: {} })).toThrow();
    expect(() => validateSaleDraftCreateInput({ label: ' A ', customerName: null, itemCount: 0, grandTotalMinor: 0, cart: {} })).toThrow();
    expect(() => validateSaleDraftCreateInput({ label: 'A', customerName: ' B ', itemCount: 0, grandTotalMinor: 0, cart: {} })).toThrow();
    expect(() => validateSaleDraftCreateInput({ label: 'A', customerName: null, itemCount: 0, grandTotalMinor: 0, cart: [] })).toThrow();
    expect(() => validateSaleDraftCreateInput({ label: 'A', customerName: null, itemCount: 0, grandTotalMinor: 0, cart: { constructor: 1 } })).toThrow();
    expect(() => validateSaleDraftCreateInput({ label: 'A', customerName: null, itemCount: 0, grandTotalMinor: 0, cart: { n: Number.NaN } })).toThrow();
    expect(() => validateSaleDraftCreateInput({ label: 'A', customerName: null, itemCount: 0, grandTotalMinor: 0, cart: { big: 'a'.repeat(121_000) } })).toThrow();
    let deep: Record<string, unknown> = { ok: true };
    for (let i = 0; i < 42; i += 1) deep = { child: deep };
    expect(() => validateSaleDraftCreateInput({ label: 'A', customerName: null, itemCount: 0, grandTotalMinor: 0, cart: deep })).toThrow();
    expect(() => validateSaleDraftUpdateInput({ label: 'A', customerName: null, itemCount: 0, grandTotalMinor: 0, cart: {}, expectedVersion: 0 })).toThrow();

    expect(() => validateSaleCreateInput({ lines: [] })).toThrow();
    expect(() => validateSaleCreateInput({ partyId: 'bad', lines: [{ productId: idA, qtyMilli: 1000 }] })).toThrow();
    expect(() => validateSaleCreateInput({ businessDate: '2026-02-31', lines: [{ productId: idA, qtyMilli: 1000 }] })).toThrow();
    expect(() => validateSaleCreateInput({ dueDate: 'bad', lines: [{ productId: idA, qtyMilli: 1000 }] })).toThrow();
    expect(() => validateSaleCreateInput({ applyRounding: 'no', lines: [{ productId: idA, qtyMilli: 1000 }] })).toThrow();
    expect(() => validateSaleCreateInput({ overpaymentMode: 'X', lines: [{ productId: idA, qtyMilli: 1000 }] })).toThrow();
    expect(() => validateSaleCreateInput({ draftId: 'bad', lines: [{ productId: idA, qtyMilli: 1000 }] })).toThrow();
    expect(() => validateSaleCreateInput({ originMode: 'X', lines: [{ productId: idA, qtyMilli: 1000 }] })).toThrow();
    expect(() => validateSaleCreateInput({ deviceCreatedAt: 'bad', lines: [{ productId: idA, qtyMilli: 1000 }] })).toThrow();
    expect(() => validateSaleCreateInput({ notes: 42, lines: [{ productId: idA, qtyMilli: 1000 }] })).toThrow();
    expect(() => validateSaleCreateInput({ notes: 'a'.repeat(501), lines: [{ productId: idA, qtyMilli: 1000 }] })).toThrow();
    expect(() => validateSaleCreateInput({ lines: [{ productId: 'bad', qtyMilli: 1000 }] })).toThrow();
    expect(() => validateSaleCreateInput({ lines: [{ productId: idA, qtyMilli: 1000, unitId: 'bad' }] })).toThrow();
    expect(() => validateSaleCreateInput({ lines: [{ productId: idA, qtyMilli: 1000 }], payments: 'bad' })).toThrow();
    expect(() => validateSaleCreateInput({ lines: [{ productId: idA, qtyMilli: 1000 }], operationId: 'bad' })).toThrow();
    expect(validateSaleCreateInput({ originMode: 'OFFLINE', deviceCreatedAt: '2026-11-27T10:00:00.000Z', lines: [{ productId: idA, qtyMilli: 1000 }], operationId: idB }).originMode).toBe('OFFLINE');

    expect(() => validateSalesListQuery({ search: 'a'.repeat(65) })).toThrow();
    expect(() => validateSalesListQuery({ partyId: 'bad' })).toThrow();
    expect(() => validateSalesListQuery({ fromDate: 'bad' })).toThrow();
    expect(() => validateSalesListQuery({ toDate: 'bad' })).toThrow();
    expect(() => validateSalesListQuery({ fromDate: '2026-12-01', toDate: '2026-11-01' })).toThrow();
    expect(() => validateSalesListQuery({ unpaidOnly: 'maybe' })).toThrow();
    expect(() => validateSalesListQuery({ origin: 'WEB' })).toThrow();
    expect(() => validateSalesListQuery({ cursor: 'bad' })).toThrow();
    expect(() => validateSalesListQuery({ limit: 'abc' })).toThrow();
    expect(() => validateSalesListQuery({ limit: '201' })).toThrow();
    expect(validateSalesListQuery({ fromDate: '2026-11-01', toDate: '2026-11-30', unpaidOnly: 'false' }).unpaidOnly).toBe(false);

    expect(() => validateSaleVoidInput({ expectedVersion: 1, reason: 9 })).toThrow();
    expect(() => validateSaleVoidInput({ expectedVersion: 1, reason: '   ' })).toThrow();

    expect(() => validateSalesReturnCreateInput({ saleId: 'bad', reason: 'OTHER', lines: [{ saleLineId: idA, qty: 1000 }] })).toThrow();
    expect(() => validateSalesReturnCreateInput({ saleId: idA, businessDate: 'bad', reason: 'OTHER', lines: [{ saleLineId: idA, qty: 1000 }] })).toThrow();
    expect(() => validateSalesReturnCreateInput({ saleId: idA, reason: 'BAD', lines: [{ saleLineId: idA, qty: 1000 }] })).toThrow();
    expect(() => validateSalesReturnCreateInput({ saleId: idA, reason: 'OTHER', lines: [] })).toThrow();
    expect(() => validateSalesReturnCreateInput({ saleId: idA, reason: 'OTHER', lines: [{ saleLineId: 'bad', qty: 1000 }] })).toThrow();
    expect(() => validateSalesReturnCreateInput({ saleId: idA, reason: 'OTHER', lines: [{ saleLineId: idA, qty: 1000 }, { saleLineId: idA, qty: 500 }] })).toThrow();
    expect(() => validateSalesReturnCreateInput({ saleId: idA, reason: 'OTHER', lines: [{ saleLineId: idA, qty: 1000 }], refundMinor: 100 })).toThrow();
    expect(() => validateSalesReturnCreateInput({ saleId: idA, reason: 'OTHER', lines: [{ saleLineId: idA, qty: 1000 }], refundMinor: 0, refundAccountCode: 'CASH:MAIN' })).toThrow();
    expect(() => validateSalesReturnCreateInput({ saleId: idA, reason: 'OTHER', lines: [{ saleLineId: idA, qty: 1000 }], operationId: 'bad' })).toThrow();
    expect(validateSalesReturnCreateInput({ saleId: idA, reason: 'OTHER', lines: [{ saleLineId: idA, qty: 1000 }], operationId: idB }).operationId).toBe(idB);

    expect(() => validateSalesReturnListQuery({ cursor: 'bad' })).toThrow();
    expect(() => validateSalesReturnListQuery({ limit: 'abc' })).toThrow();
    expect(() => validateSalesReturnListQuery({ limit: '101' })).toThrow();

    expect(computeSaleAgeing('2026-11-10', '2026-11-01', 'POSTED', 100, '2026-11-27')).toBe('D1_30');
    expect(computeSaleAgeing('2026-10-15', '2026-10-01', 'POSTED', 100, '2026-11-27')).toBe('D31_60');
    expect(computeSaleAgeing('2026-09-10', '2026-09-01', 'POSTED', 100, '2026-11-27')).toBe('D61_90');
    expect(computeSaleAgeing('2026-07-01', '2026-07-01', 'POSTED', 100, '2026-11-27')).toBe('D90_PLUS');
    expect(prorateInvoiceDiscount([1000, 1000, 1000], 100)).toEqual([34, 33, 33]);
    expect(prorateInvoiceDiscount([0, 0], 100)).toEqual([0, 0]);
  });
});
