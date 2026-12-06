import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { WorkerEnv } from '../src/env.ts';
import { generateUlid } from '../src/domain/ulid.ts';
import type { TenantDO } from '../src/tenant/TenantDO.ts';
import { TENANT_MIGRATIONS } from '../src/tenant/migrations.ts';
import { purgeExpiredRecycleBinTx } from '../src/tenant/recycleBinStore.ts';
import {
  decodeGlobalSearchEnvelope,
  decodeQuotationConversionPreviewEnvelope,
  decodeQuotationDeleteEnvelope,
  decodeQuotationDetailEnvelope,
  decodeQuotationList,
  decodeSalesInvoiceDetail,
} from './liveFrontendDecoders.mjs';

const workerEnv = env as unknown as WorkerEnv;

let phoneSeq = 88000000;
function nextPhone(): string {
  phoneSeq += 1;
  return `018${String(phoneSeq).padStart(8, '0')}`;
}

async function apiJson<T = Record<string, unknown>>(
  method: string,
  path: string,
  token?: string | null,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; json: T }> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...extraHeaders,
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await SELF.fetch(`https://hisabiq.test${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const json = (text ? JSON.parse(text) : null) as T;
  return { status: res.status, json };
}

async function signupOwner(businessName: string, password = 'OwnerPassword#2026!'): Promise<{
  tenantId: string;
  userId: string;
  token: string;
  phone: string;
  password: string;
}> {
  const phone = nextPhone();
  const res = await apiJson<{
    data: { accessToken: string; tenant: { id: string }; user: { id: string } };
  }>('POST', '/api/v1/auth/signup', null, {
    fullName: `${businessName} Owner`,
    phone,
    businessName,
    password,
  });
  expect(res.status, `signup ${businessName}: ${JSON.stringify(res.json)}`).toBe(201);
  return {
    tenantId: res.json.data.tenant.id,
    userId: res.json.data.user.id,
    token: res.json.data.accessToken,
    phone,
    password,
  };
}

async function createStaffWithPermissions(
  ownerToken: string,
  displayName: string,
  permissions: readonly string[],
): Promise<{ userId: string; token: string; roleId: string }> {
  const roleRes = await apiJson<{ data: { id: string } }>('POST', '/api/v1/roles', ownerToken, {
    name: `${displayName} Role`,
    permissions,
  });
  expect(roleRes.status, `create role: ${JSON.stringify(roleRes.json)}`).toBe(201);
  const phone = nextPhone();
  const password = 'StaffPassword#2026!';
  const userRes = await apiJson<{ data: { id: string } }>('POST', '/api/v1/users', ownerToken, {
    displayName,
    phone,
    password,
    roleId: roleRes.json.data.id,
  });
  expect(userRes.status).toBe(201);
  const login = await apiJson<{ data: { accessToken: string } }>('POST', '/api/v1/auth/login', null, {
    identifier: phone,
    password,
  });
  expect(login.status).toBe(200);
  return {
    userId: userRes.json.data.id,
    token: login.json.data.accessToken,
    roleId: roleRes.json.data.id,
  };
}

async function createStaffWithSystemRole(
  ownerToken: string,
  roleCode: 'manager' | 'cashier' | 'viewer' | 'accountant' | 'storekeeper',
  displayName: string,
): Promise<{ userId: string; token: string }> {
  const rolesRes = await apiJson<{ data: { roles: Array<{ id: string; code: string }> } }>(
    'GET',
    '/api/v1/roles',
    ownerToken,
  );
  expect(rolesRes.status).toBe(200);
  const role = rolesRes.json.data.roles.find((r) => r.code === roleCode);
  expect(role).toBeTruthy();
  if (!role) throw new Error(`Missing role ${roleCode}`);
  const phone = nextPhone();
  const password = 'StaffPassword#2026!';
  const userRes = await apiJson<{ data: { id: string } }>('POST', '/api/v1/users', ownerToken, {
    displayName,
    phone,
    password,
    roleId: role.id,
  });
  expect(userRes.status).toBe(201);
  const login = await apiJson<{ data: { accessToken: string } }>('POST', '/api/v1/auth/login', null, {
    identifier: phone,
    password,
  });
  expect(login.status).toBe(200);
  return { userId: userRes.json.data.id, token: login.json.data.accessToken };
}

async function seedShopData(ownerToken: string): Promise<{
  businessDate: string;
  baseUnitId: string;
  boxUnitId: string;
  productId: string;
  productBoxedId: string;
  customerId: string;
  customerPhone: string;
  inactiveProductId: string;
}> {
  const dayRes = await apiJson<{ businessDate: string }>('GET', '/api/v1/money/day', ownerToken);
  expect(dayRes.status).toBe(200);
  const businessDate = dayRes.json.businessDate;

  const uPcs = await apiJson('POST', '/api/v1/catalog/units', ownerToken, { name: 'Pcs7A' });
  expect(uPcs.status).toBe(201);
  const uBox = await apiJson('POST', '/api/v1/catalog/units', ownerToken, { name: 'Box7A' });
  expect(uBox.status).toBe(201);

  const catRes = await apiJson<{
    data: { units: Array<{ id: string; name: string }> };
  }>('GET', '/api/v1/catalog', ownerToken);
  const baseUnitId = catRes.json.data.units.find((u) => u.name === 'Pcs7A')?.id ?? '';
  const boxUnitId = catRes.json.data.units.find((u) => u.name === 'Box7A')?.id ?? '';
  expect(baseUnitId).toBeTruthy();
  expect(boxUnitId).toBeTruthy();

  const prod1 = await apiJson<{ data: { id: string } }>(
    'POST',
    '/api/v1/products/rich',
    ownerToken,
    {
      name: 'LED Bulb 12W মিনি',
      nameBn: 'এলইডি বাল্ব',
      productType: 'STANDARD',
      sku: 'LED-7A-01',
      barcode: null,
      description: null,
      baseUnitId,
      brandId: null,
      categoryId: null,
      sellingPriceMinor: 15_000, // 150 BDT / Pcs
      purchasePriceMinor: 10_000,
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
    },
    { 'Idempotency-Key': generateUlid() },
  );
  expect(prod1.status).toBe(201);
  const productId = prod1.json.data.id;

  const prod2 = await apiJson<{ data: { id: string } }>(
    'POST',
    '/api/v1/products/rich',
    ownerToken,
    {
      name: 'Wire Coil Box_50%',
      nameBn: 'তারের কয়েল',
      productType: 'STANDARD',
      sku: 'WIRE-7A-02',
      barcode: null,
      description: null,
      baseUnitId,
      brandId: null,
      categoryId: null,
      sellingPriceMinor: 10_000, // 100 BDT / Pcs
      purchasePriceMinor: 8_000,
      minStockQty: 0,
      defaultDiscountType: null,
      defaultDiscountValue: null,
      offerEnabled: false,
      offerPriceMinor: null,
      offerStartDate: null,
      offerEndDate: null,
      tracksExpiry: false,
      tracksSerial: false,
      conversionUnitId: boxUnitId,
      conversionFactorQty: 12000,
      usualSupplierId: null,
      minOrderQty: null,
      warrantyMonths: null,
      supplierWarrantyMonths: null,
    },
    { 'Idempotency-Key': generateUlid() },
  );
  expect(prod2.status).toBe(201);
  const productBoxedId = prod2.json.data.id;

  const unitProfileRes = await apiJson('PUT', `/api/v1/products/${productBoxedId}/unit-profiles`, ownerToken, {
    unitProfiles: [
      {
        unitId: baseUnitId,
        level: 0,
        conversionToBaseMilli: 1000,
        sellingPriceMinor: 10_000,
        purchasePriceMinor: 8_000,
        barcode: null,
        isDefaultSale: false,
        isDefaultPurchase: false,
      },
      {
        unitId: boxUnitId,
        level: 1,
        conversionToBaseMilli: 12_000, // 1 Box = 12 Pcs
        sellingPriceMinor: 114_000, // independent Box price (95 BDT/Pc * 12 = 1140 BDT)
        purchasePriceMinor: 90_000,
        barcode: null,
        isDefaultSale: true,
        isDefaultPurchase: true,
      },
    ],
  });
  expect(unitProfileRes.status, `profiles: ${JSON.stringify(unitProfileRes.json)}`).toBe(200);

  // Add stock to both products
  for (const [pid, qtyDelta] of [
    [productId, 10_000],
    [productBoxedId, 50_000],
  ] as const) {
    const adj = await apiJson(
      'POST',
      '/api/v1/inventory/adjustments',
      ownerToken,
      { productId: pid, qtyDelta, reason: 'RECOUNT', note: 'Seed 7A' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(adj.status).toBe(201);
  }

  // Inactive product for negative tests
  const inactiveRes = await apiJson<{ data: { id: string; version: number } }>(
    'POST',
    '/api/v1/products/rich',
    ownerToken,
    {
      name: 'Dormant Item',
      nameBn: null,
      productType: 'STANDARD',
      sku: 'DORMANT-7A',
      barcode: null,
      description: null,
      baseUnitId,
      brandId: null,
      categoryId: null,
      sellingPriceMinor: 5_000,
      purchasePriceMinor: 3_000,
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
    },
    { 'Idempotency-Key': generateUlid() },
  );
  expect(inactiveRes.status).toBe(201);
  const patchInactive = await apiJson('POST', `/api/v1/products/${inactiveRes.json.data.id}/status`, ownerToken, {
    status: 'INACTIVE',
  });
  expect(patchInactive.status).toBe(200);

  const customerPhone = '01755443322';
  const cust = await apiJson<{ data: { id: string } }>(
    'POST',
    '/api/v2/parties',
    ownerToken,
    {
      selectedRole: 'CUSTOMER',
      roles: ['CUSTOMER'],
      name: 'Rahim_Hardware 50%',
      phone: customerPhone,
      address: 'Dhaka',
      guardianName: null,
      nid: null,
      email: null,
      notes: null,
      customerGroupId: null,
      creditLimitMinor: null,
    },
    { 'Idempotency-Key': generateUlid() },
  );
  expect(cust.status).toBe(201);

  return {
    businessDate,
    baseUnitId,
    boxUnitId,
    productId,
    productBoxedId,
    customerId: cust.json.data.id,
    customerPhone,
    inactiveProductId: inactiveRes.json.data.id,
  };
}

describe('Phase 7A-1 (MOD-010): Quotations Backend, Atomic POS Conversion & D20 Exhaustive Checks', () => {
  it('supports full Quotation CRUD, compound multi-unit math, status/expiry transitions, duplication, non-posting in closed period, and cursor filters', async () => {
    const shop = await signupOwner('Dhaka Quotes Traders');
    const data = await seedShopData(shop.token);

    // Enable cash session lock AND close accounting period BEFORE creating quotations — quotations remain 100% non-posting!
    const cashSetting = await apiJson('POST', '/api/v1/settings/value', shop.token, {
      key: 'cash_session_enabled',
      value: 'on',
    });
    expect(cashSetting.status).toBe(200);
    const closePeriod = await apiJson('POST', '/api/v1/periods/close', shop.token, {
      lockedThroughDate: data.businessDate,
      note: 'Period closed',
    });
    expect(closePeriod.status).toBe(201);

    // 1. Create quotation with compound Box+Pcs + base unit + idempotency
    const createKey = generateUlid();
    const createPayload = {
      partyId: data.customerId,
      businessDate: data.businessDate,
      validUntil: data.businessDate,
      discountMinor: 5_000, // 50 BDT invoice discount
      note: 'দরপত্র ৭ দিনের জন্য প্রযোজ্য',
      lines: [
        {
          // 2 Box + 5 Pcs at Box price 114,000 -> (2*12 + 5) * (114,000/12) = 29 * 9,500 = 275,500 - 1,500 = 274,000
          productId: data.productBoxedId,
          unitId: data.boxUnitId,
          qtyMilli: 2000,
          secondaryQtyMilli: 5000,
          lineDiscountMinor: 1_500,
          displayName: 'তারের বক্স কাস্টম নাম',
        },
        {
          // 3 Pcs @ default 15,000 = 45,000
          productId: data.productId,
          qtyMilli: 3000,
        },
      ],
    };

    const q1Res = await apiJson<{
      data: {
        id: string;
        number: string;
        status: string;
        displayStatus: string;
        subtotalMinor: number;
        discountMinor: number;
        grandTotalMinor: number;
        version: number;
        customerPhone: string | null;
        lines: Array<{
          baseQtyMilli: number;
          unitFactorMilli: number;
          lineTotalMinor: number;
          netAmountMinor: number;
        }>;
      };
    }>('POST', '/api/v1/quotations', shop.token, createPayload, { 'Idempotency-Key': createKey });
    expect(q1Res.status, `create quotation: ${JSON.stringify(q1Res.json)}`).toBe(201);
    expect(decodeQuotationDetailEnvelope(q1Res.json).data.id).toBe(q1Res.json.data.id);
    const q1 = q1Res.json.data;
    expect(q1.number).toBe('QT-000001');
    expect(q1.status).toBe('DRAFT');
    expect(q1.displayStatus).toBe('DRAFT');
    expect(q1.customerPhone).toBe(data.customerPhone);
    expect(q1.lines[0].unitFactorMilli).toBe(12_000);
    expect(q1.lines[0].baseQtyMilli).toBe(29_000);
    expect(q1.lines[0].lineTotalMinor).toBe(275_500);
    expect(q1.lines[0].netAmountMinor).toBe(274_000);
    expect(q1.subtotalMinor).toBe(319_000);
    expect(q1.grandTotalMinor).toBe(314_000);

    // Idempotent replay vs altered payload 409
    const q1Replay = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/quotations',
      shop.token,
      createPayload,
      { 'Idempotency-Key': createKey },
    );
    expect(q1Replay.status).toBe(201);
    expect(q1Replay.json.data.id).toBe(q1.id);

    const q1Mismatch = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/quotations',
      shop.token,
      { ...createPayload, discountMinor: 0 },
      { 'Idempotency-Key': createKey },
    );
    expect(q1Mismatch.status).toBe(409);
    expect(q1Mismatch.json.error.code).toBe('IDEMPOTENCY_KEY_REUSED');

    // Non-posting invariant: 0 journal entries, 0 stock movements
    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(shop.tenantId));
    const postingCheck = await runInDurableObject(stub, async (_inst: TenantDO, state) => ({
      journals: state.storage.sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM journal_entries WHERE source_type != 'INVENTORY_ADJUSTMENT'")
        .one().c,
      movements: state.storage.sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM stock_movements WHERE source_type != 'ADJUSTMENT'")
        .one().c,
    }));
    expect(postingCheck.journals).toBe(0);
    expect(postingCheck.movements).toBe(0);

    // 2. Transitions: DRAFT -> SENT -> ACCEPTED -> DRAFT (via edit reset!) -> SENT -> DECLINED
    const sent1 = await apiJson<{ data: { status: string; version: number } }>(
      'POST',
      `/api/v1/quotations/${q1.id}/status`,
      shop.token,
      { status: 'SENT', expectedVersion: q1.version },
    );
    expect(sent1.status).toBe(200);
    expect(decodeQuotationDetailEnvelope(sent1.json).data.status).toBe('SENT');
    expect(sent1.json.data.status).toBe('SENT');

    // Stale version conflict -> 409
    const staleStatus = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/quotations/${q1.id}/status`,
      shop.token,
      { status: 'ACCEPTED', expectedVersion: q1.version },
    );
    expect(staleStatus.status).toBe(409);
    expect(staleStatus.json.error.code).toBe('VERSION_CONFLICT');

    const acc1 = await apiJson<{ data: { status: string; version: number } }>(
      'POST',
      `/api/v1/quotations/${q1.id}/status`,
      shop.token,
      { status: 'ACCEPTED', expectedVersion: sent1.json.data.version },
    );
    expect(acc1.status).toBe(200);
    expect(acc1.json.data.status).toBe('ACCEPTED');

    // Revising ACCEPTED quotation resets status to DRAFT and updates version & lines
    const revised = await apiJson<{ data: { status: string; version: number; grandTotalMinor: number } }>(
      'PUT',
      `/api/v1/quotations/${q1.id}`,
      shop.token,
      {
        expectedVersion: acc1.json.data.version,
        partyId: data.customerId,
        note: 'সংশোধিত প্রস্তাব',
        discountMinor: 0,
        lines: [{ productId: data.productId, qtyMilli: 2000, unitPriceMinor: 14_000 }],
      },
    );
    expect(revised.status).toBe(200);
    expect(decodeQuotationDetailEnvelope(revised.json).data.grandTotalMinor).toBe(28_000);
    expect(revised.json.data.status).toBe('DRAFT');
    expect(revised.json.data.grandTotalMinor).toBe(28_000);

    // Move to SENT -> DECLINED, then verify DECLINED cannot be edited or transitioned
    const sent2 = await apiJson<{ data: { version: number } }>(
      'POST',
      `/api/v1/quotations/${q1.id}/status`,
      shop.token,
      { status: 'SENT', expectedVersion: revised.json.data.version },
    );
    expect(sent2.status).toBe(200);
    const dec = await apiJson<{ data: { status: string; version: number } }>(
      'POST',
      `/api/v1/quotations/${q1.id}/status`,
      shop.token,
      { status: 'DECLINED', expectedVersion: sent2.json.data.version },
    );
    expect(dec.status).toBe(200);
    expect(dec.json.data.status).toBe('DECLINED');

    const editDeclined = await apiJson<{ error: { code: string } }>(
      'PUT',
      `/api/v1/quotations/${q1.id}`,
      shop.token,
      {
        expectedVersion: dec.json.data.version,
        customerName: 'Should fail',
        lines: [{ productId: data.productId, qtyMilli: 1000 }],
      },
    );
    expect(editDeclined.status).toBe(409);
    expect(editDeclined.json.error.code).toBe('INVALID_STATE');

    const transitionDeclined = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/quotations/${q1.id}/status`,
      shop.token,
      { status: 'DRAFT', expectedVersion: dec.json.data.version },
    );
    expect(transitionDeclined.status).toBe(409);

    // Duplicate DECLINED quote cleanly with empty body -> creates fresh DRAFT QT-000002
    const dupRes = await apiJson<{ data: { id: string; number: string; status: string; grandTotalMinor: number } }>(
      'POST',
      `/api/v1/quotations/${q1.id}/duplicate`,
      shop.token,
    );
    expect(dupRes.status).toBe(201);
    expect(decodeQuotationDetailEnvelope(dupRes.json).data.number).toBe('QT-000002');
    expect(dupRes.json.data.number).toBe('QT-000002');
    expect(dupRes.json.data.status).toBe('DRAFT');
    expect(dupRes.json.data.grandTotalMinor).toBe(28_000);

    // 3. Expired quotation: SENT with past validUntil computes EXPIRED and rejects transition to ACCEPTED
    const expQuoteRes = await apiJson<{ data: { id: string; version: number } }>(
      'POST',
      '/api/v1/quotations',
      shop.token,
      {
        customerName: 'Walk-in Late Prospect',
        businessDate: '2026-01-01',
        validUntil: '2026-01-05',
        lines: [{ productId: data.productId, qtyMilli: 1000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(expQuoteRes.status).toBe(201);
    const sentExp = await apiJson<{ data: { displayStatus: string; version: number } }>(
      'POST',
      `/api/v1/quotations/${expQuoteRes.json.data.id}/status`,
      shop.token,
      { status: 'SENT', expectedVersion: expQuoteRes.json.data.version },
    );
    expect(sentExp.status).toBe(200);
    expect(sentExp.json.data.displayStatus).toBe('EXPIRED');

    const acceptExpired = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/quotations/${expQuoteRes.json.data.id}/status`,
      shop.token,
      { status: 'ACCEPTED', expectedVersion: sentExp.json.data.version },
    );
    expect(acceptExpired.status).toBe(409);
    expect(acceptExpired.json.error.code).toBe('QUOTATION_EXPIRED');

    // 4. SQL LIKE escaping + status=EXPIRED + cursor pagination + summary counts
    const listExpired = await apiJson<{
      items: Array<{ id: string; displayStatus: string }>;
      summary: { totalCount: number; openCount: number; acceptedCount: number; convertedCount: number };
    }>('GET', '/api/v1/quotations?status=EXPIRED', shop.token);
    expect(listExpired.status).toBe(200);
    expect(decodeQuotationList(listExpired.json).items.map((x) => x.id)).toEqual([expQuoteRes.json.data.id]);
    expect(listExpired.json.summary.totalCount).toBe(3);

    const wildcardList = await apiJson<{ items: Array<{ id: string }> }>(
      'GET',
      `/api/v1/quotations?search=${encodeURIComponent('Rahim_Hardware 50%')}&partyId=${data.customerId}`,
      shop.token,
    );
    expect(wildcardList.status).toBe(200);
    expect(decodeQuotationList(wildcardList.json).items.length).toBe(2);

    const page1 = await apiJson<{ items: Array<{ id: string }>; nextCursor: string | null }>(
      'GET',
      '/api/v1/quotations?limit=2',
      shop.token,
    );
    expect(page1.status).toBe(200);
    expect(decodeQuotationList(page1.json).items).toHaveLength(2);
    expect(page1.json.nextCursor).toBeTruthy();

    const page2 = await apiJson<{ items: Array<{ id: string }>; nextCursor: string | null }>(
      'GET',
      `/api/v1/quotations?limit=2&cursor=${page1.json.nextCursor}`,
      shop.token,
    );
    expect(page2.status).toBe(200);
    expect(decodeQuotationList(page2.json).items).toHaveLength(1);
    expect(page2.json.nextCursor).toBeNull();
  });

  it('enforces conversion preview warnings, atomic sourceQuotationId POS conversion, idempotent retry vs double-convert 409, rollback on failure, and terminal CONVERTED after void', async () => {
    const shop = await signupOwner('Chattogram POS Convert Shop');
    const data = await seedShopData(shop.token);

    // Create quotation quoting 3 Pcs of productId @ 16,000 (custom quoted price != 15,000 catalog price)
    const qRes = await apiJson<{ data: { id: string; number: string; version: number } }>(
      'POST',
      '/api/v1/quotations',
      shop.token,
      {
        partyId: data.customerId,
        businessDate: data.businessDate,
        validUntil: data.businessDate,
        discountMinor: 1_000,
        lines: [{ productId: data.productId, qtyMilli: 3000, unitPriceMinor: 16_000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(qRes.status).toBe(201);
    const quoteId = qRes.json.data.id;

    // Preview/convert while DRAFT must fail 409 QUOTATION_NOT_ACCEPTED
    const draftPreview = await apiJson<{ error: { code: string } }>(
      'GET',
      `/api/v1/quotations/${quoteId}/conversion-preview`,
      shop.token,
    );
    expect(draftPreview.status).toBe(409);
    expect(draftPreview.json.error.code).toBe('QUOTATION_NOT_ACCEPTED');

    const convertDraftSale = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/sales',
      shop.token,
      {
        partyId: data.customerId,
        sourceQuotationId: quoteId,
        lines: [{ productId: data.productId, qtyMilli: 3000, unitPriceMinor: 16_000 }],
        payments: [],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(convertDraftSale.status).toBe(409);
    expect(convertDraftSale.json.error.code).toBe('QUOTATION_NOT_ACCEPTED');

    // Transition DRAFT -> SENT -> ACCEPTED
    const sRes = await apiJson<{ data: { version: number } }>(
      'POST',
      `/api/v1/quotations/${quoteId}/status`,
      shop.token,
      { status: 'SENT', expectedVersion: qRes.json.data.version },
    );
    expect(sRes.status).toBe(200);
    const aRes = await apiJson<{ data: { version: number } }>(
      'POST',
      `/api/v1/quotations/${quoteId}/status`,
      shop.token,
      { status: 'ACCEPTED', expectedVersion: sRes.json.data.version },
    );
    expect(aRes.status).toBe(200);

    // Check conversion-preview emits PRICE_CHANGED warning (quoted 16,000 vs catalog 15,000)
    const previewRes = await apiJson<{
      data: {
        canConvert: boolean;
        partyStatus: string;
        warnings: Array<{ code: string }>;
        lines: Array<{ quotedUnitPriceMinor: number; currentUnitPriceMinor: number; priceChanged: boolean }>;
      };
    }>('GET', `/api/v1/quotations/${quoteId}/conversion-preview`, shop.token);
    expect(previewRes.status).toBe(200);
    expect(decodeQuotationConversionPreviewEnvelope(previewRes.json).data.canConvert).toBe(true);
    expect(previewRes.json.data.canConvert).toBe(true);
    expect(previewRes.json.data.partyStatus).toBe('ACTIVE');
    expect(previewRes.json.data.lines[0].priceChanged).toBe(true);
    expect(previewRes.json.data.warnings.some((w) => w.code === 'PRICE_CHANGED')).toBe(true);

    // Simulated mid-transaction rollback via failAfterJournal hook MUST keep quotation ACCEPTED & unconverted
    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(shop.tenantId));
    const injectedFail = await stub.postSale(
      shop.tenantId,
      shop.userId,
      generateUlid(),
      {
        partyId: data.customerId,
        sourceQuotationId: quoteId,
        discountMinor: 1_000,
        lines: [{ productId: data.productId, qtyMilli: 3000, unitPriceMinor: 16_000 }],
        payments: [],
      },
      { failAfterJournal: true },
    );
    expect(injectedFail.ok).toBe(false);

    const afterRollbackQuote = await apiJson<{
      data: { status: string; convertedSaleId: string | null };
    }>('GET', `/api/v1/quotations/${quoteId}`, shop.token);
    expect(afterRollbackQuote.status).toBe(200);
    expect(afterRollbackQuote.json.data.status).toBe('ACCEPTED');
    expect(afterRollbackQuote.json.data.convertedSaleId).toBeNull();

    // Insufficient stock failure on POS conversion ALSO rolls back cleanly
    const oosConvert = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/sales',
      shop.token,
      {
        partyId: data.customerId,
        sourceQuotationId: quoteId,
        lines: [{ productId: data.productId, qtyMilli: 99_000, unitPriceMinor: 16_000 }],
        payments: [],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(oosConvert.status).toBe(409);
    expect(oosConvert.json.error.code).toBe('INSUFFICIENT_STOCK');

    // Successful atomic POS conversion (unpaid credit sale -> zero cash session required; cashier overrides price to 15,500)
    const convKey = generateUlid();
    const saleBody = {
      partyId: data.customerId,
      sourceQuotationId: quoteId,
      discountMinor: 500,
      applyRounding: false,
      lines: [{ productId: data.productId, qtyMilli: 3000, unitPriceMinor: 15_500 }],
      payments: [],
    };
    const saleRes = await apiJson<{
      data: { id: string; number: string; sourceQuotationId?: string; sourceQuotationNumber?: string; version: number };
    }>('POST', '/api/v1/sales', shop.token, saleBody, { 'Idempotency-Key': convKey });
    expect(saleRes.status, `convert sale: ${JSON.stringify(saleRes.json)}`).toBe(201);
    expect(saleRes.json.data.sourceQuotationId).toBe(quoteId);
    expect(saleRes.json.data.sourceQuotationNumber).toBe('QT-000001');
    // Live frontend decoder check (D19/D20)
    expect(decodeSalesInvoiceDetail(saleRes.json).data.sourceQuotationId).toBe(quoteId);

    // Same Idempotency-Key + same body returns 201 replay cleanly
    const saleReplay = await apiJson<{ data: { id: string } }>('POST', '/api/v1/sales', shop.token, saleBody, {
      'Idempotency-Key': convKey,
    });
    expect(saleReplay.status).toBe(201);
    expect(saleReplay.json.data.id).toBe(saleRes.json.data.id);

    // Different Idempotency-Key targeting the already-converted quotation MUST fail 409 QUOTATION_ALREADY_CONVERTED
    const secondConvert = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/sales',
      shop.token,
      saleBody,
      { 'Idempotency-Key': generateUlid() },
    );
    expect(secondConvert.status).toBe(409);
    expect(secondConvert.json.error.code).toBe('QUOTATION_ALREADY_CONVERTED');

    // Preview on CONVERTED quotation returns 409 QUOTATION_ALREADY_CONVERTED
    const convPreview = await apiJson<{ error: { code: string } }>(
      'GET',
      `/api/v1/quotations/${quoteId}/conversion-preview`,
      shop.token,
    );
    expect(convPreview.status).toBe(409);
    expect(convPreview.json.error.code).toBe('QUOTATION_ALREADY_CONVERTED');

    // Void the converted sale -> quotation stays terminal CONVERTED (per locked owner decision A3), duplicate still allowed
    const voidRes = await apiJson('POST', `/api/v1/sales/${saleRes.json.data.id}/void`, shop.token, {
      reason: 'Customer cancelled invoice',
      expectedVersion: saleRes.json.data.version,
    });
    expect(voidRes.status).toBe(200);

    const postVoidQuote = await apiJson<{
      data: { status: string; convertedSaleId: string; convertedSaleNumber: string };
    }>('GET', `/api/v1/quotations/${quoteId}`, shop.token);
    expect(postVoidQuote.status).toBe(200);
    expect(decodeQuotationDetailEnvelope(postVoidQuote.json).data.status).toBe('CONVERTED');
    expect(postVoidQuote.json.data.status).toBe('CONVERTED');
    expect(postVoidQuote.json.data.convertedSaleId).toBe(saleRes.json.data.id);

    const dupAfterVoid = await apiJson<{ data: { id: string; status: string } }>(
      'POST',
      `/api/v1/quotations/${quoteId}/duplicate`,
      shop.token,
      {},
    );
    expect(dupAfterVoid.status).toBe(201);
    expect(dupAfterVoid.json.data.status).toBe('DRAFT');

    // Also test global search & backup/restore/reset integrity on converted quotation + sale
    const searchRes = await apiJson<{
      data: { quotations?: Array<{ id: string; status: string }> };
    }>('GET', '/api/v1/search?q=QT-000', shop.token);
    expect(searchRes.status).toBe(200);
    expect(searchRes.json.data.quotations?.length).toBe(2);
    expect(decodeGlobalSearchEnvelope(searchRes.json).data.quotations?.length).toBe(2);

    const exportRes = await apiJson<{ data: { archive: unknown } }>('POST', '/api/v1/backup/export', shop.token, {});
    expect(exportRes.status).toBe(200);

    // Owner step-up reset must wipe quotations + quotation_lines + sales cleanly & reset qt_seq -> next quote is QT-000001
    const resetRes = await apiJson('POST', '/api/v1/backup/reset', shop.token, {
      currentPassword: shop.password,
      confirmationPhrase: 'RESET Chattogram POS Convert Shop',
      note: 'Reset with quotations',
    });
    expect(resetRes.status, `reset: ${JSON.stringify(resetRes.json)}`).toBe(200);

    const postResetList = await apiJson<{ items: unknown[] }>('GET', '/api/v1/quotations', shop.token);
    expect(postResetList.status).toBe(200);
    expect(postResetList.json.items).toHaveLength(0);

    // Restore exported archive containing linked converted quotation <-> sale under PRAGMA foreign_keys = ON
    const restoreRes = await apiJson('POST', '/api/v1/backup/restore', shop.token, {
      archive: exportRes.json.data.archive,
      currentPassword: shop.password,
      confirmationPhrase: 'RESTORE Chattogram POS Convert Shop',
      note: 'Restore with converted quotation',
    });
    expect(restoreRes.status, `restore: ${JSON.stringify(restoreRes.json)}`).toBe(200);

    const postRestoreQuote = await apiJson<{ data: { status: string; convertedSaleId: string } }>(
      'GET',
      `/api/v1/quotations/${quoteId}`,
      shop.token,
    );
    expect(postRestoreQuote.status).toBe(200);
    expect(postRestoreQuote.json.data.status).toBe('CONVERTED');
    expect(postRestoreQuote.json.data.convertedSaleId).toBe(saleRes.json.data.id);
  });

  it('integrates Recycle Bin delete/archive/restore/purge/expired-cleanup, FK-safe product purge, RBAC phone privacy, and multi-tenant isolation', async () => {
    const shopA = await signupOwner('Sylhet Recycle Quotes');
    const shopB = await signupOwner('Khulna Isolated Quotes');
    const dataA = await seedShopData(shopA.token);

    // Custom role with sale.invoice.view ONLY (no party.customer.view -> customerPhone MUST be redacted)
    const noPhoneRole = await createStaffWithPermissions(shopA.token, 'NoPhone Viewer', ['sale.invoice.view']);
    const cashier = await createStaffWithSystemRole(shopA.token, 'cashier', 'Sylhet Cashier');
    const storekeeper = await createStaffWithSystemRole(shopA.token, 'storekeeper', 'Sylhet Storekeeper');

    // Create draft quotation & check phone redaction for noPhoneRole
    const qtRes = await apiJson<{ data: { id: string; number: string; customerPhone: string | null; version: number } }>(
      'POST',
      '/api/v1/quotations',
      cashier.token,
      {
        partyId: dataA.customerId,
        lines: [{ productId: dataA.productId, qtyMilli: 2000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(qtRes.status).toBe(201);
    const qtId = qtRes.json.data.id;

    // Phone privacy: Cashier (has party.customer.view) sees phone; noPhoneRole gets null and cannot search by phone
    expect(qtRes.json.data.customerPhone).toBe(dataA.customerPhone);
    const noPhoneDetail = await apiJson<{ data: { customerPhone: string | null } }>(
      'GET',
      `/api/v1/quotations/${qtId}`,
      noPhoneRole.token,
    );
    expect(noPhoneDetail.status).toBe(200);
    expect(noPhoneDetail.json.data.customerPhone).toBeNull();

    const phoneProbe = await apiJson<{ items: unknown[] }>(
      'GET',
      `/api/v1/quotations?search=${encodeURIComponent(dataA.customerPhone)}`,
      noPhoneRole.token,
    );
    expect(phoneProbe.status).toBe(200);
    expect(phoneProbe.json.items).toHaveLength(0);

    const searchPhoneProbe = await apiJson<{ data: { quotations?: unknown[] } }>(
      'GET',
      `/api/v1/search?q=${encodeURIComponent(dataA.customerPhone)}`,
      noPhoneRole.token,
    );
    expect(searchPhoneProbe.status).toBe(200);
    expect(searchPhoneProbe.json.data.quotations).toHaveLength(0);

    // RBAC 403 checks: storekeeper lacks sale.invoice.view -> 403; noPhoneRole lacks sale.invoice.create -> 403
    expect((await apiJson('GET', '/api/v1/quotations', storekeeper.token)).status).toBe(403);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/quotations',
          noPhoneRole.token,
          { customerName: 'Denied', lines: [{ productId: dataA.productId, qtyMilli: 1000 }] },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(403);

    // Cross-tenant physical isolation: Tenant B receives 404 on every endpoint for Tenant A's quotation
    expect((await apiJson('GET', `/api/v1/quotations/${qtId}`, shopB.token)).status).toBe(404);
    expect(
      (
        await apiJson('PUT', `/api/v1/quotations/${qtId}`, shopB.token, {
          expectedVersion: 1,
          customerName: 'Cross',
          lines: [{ productId: dataA.productId, qtyMilli: 1000 }],
        })
      ).status,
    ).toBe(404);
    expect((await apiJson('DELETE', `/api/v1/quotations/${qtId}`, shopB.token)).status).toBe(404);

    // Non-DRAFT quotation CANNOT move to Recycle Bin
    const qtSent = await apiJson<{ data: { id: string; version: number } }>(
      'POST',
      '/api/v1/quotations',
      shopA.token,
      {
        customerName: 'Sent Quote',
        lines: [{ productId: dataA.productId, qtyMilli: 1000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(qtSent.status).toBe(201);
    const sendRes = await apiJson('POST', `/api/v1/quotations/${qtSent.json.data.id}/status`, shopA.token, {
      status: 'SENT',
      expectedVersion: qtSent.json.data.version,
    });
    expect(sendRes.status).toBe(200);
    const delSent = await apiJson<{ error: { code: string } }>(
      'DELETE',
      `/api/v1/quotations/${qtSent.json.data.id}`,
      shopA.token,
    );
    expect(delSent.status).toBe(409);
    expect(delSent.json.error.code).toBe('INVALID_STATE');

    // Delete DRAFT -> enters Recycle Bin (`QUOTATION`, `SALES`) & disappears from active list + search
    const delDraft = await apiJson<{ data: { deleted: true; id: string; recycleEntryId: string } }>(
      'DELETE',
      `/api/v1/quotations/${qtId}`,
      shopA.token,
    );
    expect(delDraft.status).toBe(200);
    expect(decodeQuotationDeleteEnvelope(delDraft.json, qtId).data.deleted).toBe(true);

    const searchAfterDel = await apiJson<{ data: { quotations?: unknown[] } }>(
      'GET',
      `/api/v1/search?q=${encodeURIComponent(qtRes.json.data.number)}`,
      shopA.token,
    );
    expect(searchAfterDel.status).toBe(200);
    expect(searchAfterDel.json.data.quotations).toHaveLength(0);

    // Archive product referenced by quotation line -> purge of PRODUCT skips hard-delete to preserve FK integrity
    const prodArchive = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/recycle-bin/archive',
      shopA.token,
      { entityKind: 'PRODUCT', sourceId: dataA.productId },
    );
    expect(prodArchive.status).toBe(201);

    // Restoring quotation while its product is archived fails 409 RESTORE_CONFLICT
    const blockedRestore = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/recycle-bin/${delDraft.json.data.recycleEntryId}/restore`,
      shopA.token,
    );
    expect(blockedRestore.status).toBe(409);
    expect(blockedRestore.json.error.code).toBe('RESTORE_CONFLICT');

    // Restore product first, then restore quotation cleanly
    expect(
      (await apiJson('POST', `/api/v1/recycle-bin/${prodArchive.json.data.id}/restore`, shopA.token)).status,
    ).toBe(200);
    expect(
      (await apiJson('POST', `/api/v1/recycle-bin/${delDraft.json.data.recycleEntryId}/restore`, shopA.token)).status,
    ).toBe(200);

    // Verify restored quotation is back in list
    expect((await apiJson('GET', `/api/v1/quotations/${qtId}`, shopA.token)).status).toBe(200);

    // Delete & Permanently Purge quotation
    const delAgain = await apiJson<{ data: { recycleEntryId: string } }>(
      'DELETE',
      `/api/v1/quotations/${qtId}`,
      shopA.token,
    );
    expect(delAgain.status).toBe(200);
    const purgeRes = await apiJson<{ data: { hardDeletedSource: boolean } }>(
      'DELETE',
      `/api/v1/recycle-bin/${delAgain.json.data.recycleEntryId}`,
      shopA.token,
    );
    expect(purgeRes.status).toBe(200);
    expect(purgeRes.json.data.hardDeletedSource).toBe(true);

    // Create another draft, delete into Recycle Bin, and verify 30-day expired purge removes underlying quotation cleanly
    const expDraft = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/quotations',
      shopA.token,
      { customerName: 'Expiring Draft', lines: [{ productId: dataA.productId, qtyMilli: 1000 }] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(expDraft.status).toBe(201);
    const expDel = await apiJson<{ data: { recycleEntryId: string } }>(
      'DELETE',
      `/api/v1/quotations/${expDraft.json.data.id}`,
      shopA.token,
    );
    expect(expDel.status).toBe(200);

    const stubA = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(shopA.tenantId));
    const expiredResult = await runInDurableObject(stubA, async (_inst: TenantDO, state) => {
      const futureMs = Date.now() + 31 * 86_400_000;
      const purged = purgeExpiredRecycleBinTx(state.storage.sql, futureMs, shopA.userId);
      const remaining = state.storage.sql
        .exec<{ c: number }>('SELECT COUNT(*) AS c FROM quotations WHERE id = ?', expDraft.json.data.id)
        .one().c;
      return { purged, remaining };
    });
    expect(expiredResult.purged.expiredCount).toBeGreaterThanOrEqual(1);
    expect(expiredResult.purged.purgedQuotations).toBeGreaterThanOrEqual(1);
    expect(expiredResult.remaining).toBe(0);
  });

  it('validates strict HTTP payload/query boundaries, offer prices, conversion-preview blocking/warning states, and direct recycle archive FK guards', async () => {
    const shop = await signupOwner('Rajshahi Boundary Quotes');
    const data = await seedShopData(shop.token);
    const otherCat = await apiJson('POST', '/api/v1/catalog/units', shop.token, { name: 'AlienUnit7A' });
    expect(otherCat.status).toBe(201);
    const catList = await apiJson<{ data: { units: Array<{ id: string; name: string }> } }>(
      'GET',
      '/api/v1/catalog',
      shop.token,
    );
    const alienUnitId = catList.json.data.units.find((u) => u.name === 'AlienUnit7A')?.id ?? '';
    expect(alienUnitId).toBeTruthy();

    // 1. Strict query & HTTP envelope validation
    expect((await apiJson('GET', '/api/v1/quotations?unknown=1', shop.token)).status).toBe(400);
    expect((await apiJson('GET', '/api/v1/quotations?status=SENT&status=DRAFT', shop.token)).status).toBe(400);
    expect((await apiJson('GET', `/api/v1/quotations?cursor=${generateUlid()}`, shop.token)).status).toBe(400);
    expect((await apiJson('GET', '/api/v1/quotations/not-a-ulid', shop.token)).status).toBe(400);
    expect((await apiJson('GET', '/api/v1/quotations/not-a-ulid/conversion-preview', shop.token)).status).toBe(400);

    // Raw malformed JSON, array body, and >160 KiB body (413) on create & duplicate
    const badJsonRes = await SELF.fetch('https://hisabiq.test/api/v1/quotations', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${shop.token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': generateUlid(),
      },
      body: '{not-valid-json',
    });
    expect(badJsonRes.status).toBe(400);

    const oversizedRes = await SELF.fetch('https://hisabiq.test/api/v1/quotations', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${shop.token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': generateUlid(),
      },
      body: JSON.stringify({ customerName: 'Big', note: 'x'.repeat(170 * 1024), lines: [] }),
    });
    expect(oversizedRes.status).toBe(413);

    // 2. Domain create rejections (missing key, inactive product, bad unitId, discount > subtotal, bad date order)
    expect(
      (
        await apiJson('POST', '/api/v1/quotations', shop.token, {
          customerName: 'MissingKey',
          lines: [{ productId: data.productId, qtyMilli: 1000 }],
        })
      ).status,
    ).toBe(400);

    const inactiveProdRes = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/quotations',
      shop.token,
      {
        customerName: 'Walk-in',
        lines: [{ productId: data.inactiveProductId, qtyMilli: 1000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(inactiveProdRes.status).toBe(409);
    expect(inactiveProdRes.json.error.code).toBe('PRODUCT_INACTIVE');

    const badUnitRes = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/quotations',
      shop.token,
      {
        customerName: 'Walk-in',
        lines: [{ productId: data.productId, unitId: alienUnitId, qtyMilli: 1000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(badUnitRes.status).toBe(400);

    const badDiscRes = await apiJson(
      'POST',
      '/api/v1/quotations',
      shop.token,
      {
        customerName: 'Walk-in',
        discountMinor: 50_000,
        lines: [{ productId: data.productId, qtyMilli: 1000 }], // 15,000 subtotal
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(badDiscRes.status).toBe(400);

    const badValidRes = await apiJson(
      'POST',
      '/api/v1/quotations',
      shop.token,
      {
        customerName: 'Walk-in',
        validUntil: '1999-01-01', // earlier than default today
        lines: [{ productId: data.productId, qtyMilli: 1000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(badValidRes.status).toBe(400);

    // 3. Create ACCEPTED quotation with party + boxed unit profile, then mutate underlying party/unit/stock to test all preview warnings
    const qAccRes = await apiJson<{ data: { id: string; version: number } }>(
      'POST',
      '/api/v1/quotations',
      shop.token,
      {
        partyId: data.customerId,
        lines: [
          { productId: data.productBoxedId, unitId: data.boxUnitId, qtyMilli: 6000 }, // 72 Pcs (stock is only 50 Pcs -> INSUFFICIENT_STOCK)
          { productId: data.productId, qtyMilli: 1000 },
        ],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(qAccRes.status).toBe(201);
    const qAccId = qAccRes.json.data.id;

    // Move DRAFT -> SENT -> ACCEPTED -> duplicate with idempotency header/body mismatch check
    const sRes = await apiJson<{ data: { version: number } }>(
      'POST',
      `/api/v1/quotations/${qAccId}/status`,
      shop.token,
      { status: 'SENT', expectedVersion: qAccRes.json.data.version },
    );
    expect(sRes.status).toBe(200);
    const aRes = await apiJson<{ data: { version: number } }>(
      'POST',
      `/api/v1/quotations/${qAccId}/status`,
      shop.token,
      { status: 'ACCEPTED', expectedVersion: sRes.json.data.version },
    );
    expect(aRes.status).toBe(200);

    // Remove box unit profile from productBoxedId (replacing with base only) -> conversion-preview detects UNIT_INVALID
    expect(
      (
        await apiJson('PUT', `/api/v1/products/${data.productBoxedId}/unit-profiles`, shop.token, {
          unitProfiles: [
            {
              unitId: data.baseUnitId,
              level: 0,
              conversionToBaseMilli: 1000,
              sellingPriceMinor: 10_000,
              purchasePriceMinor: 8_000,
              barcode: null,
              isDefaultSale: true,
              isDefaultPurchase: true,
            },
          ],
        })
      ).status,
    ).toBe(200);

    // Soft-archive productId into Recycle Bin -> conversion-preview detects PRODUCT_MISSING
    const prodArch = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/recycle-bin/archive',
      shop.token,
      { entityKind: 'PRODUCT', sourceId: data.productId },
    );
    expect(prodArch.status).toBe(201);

    // Archive customer party -> conversion-preview detects PARTY_INACTIVE
    const partyArch = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/recycle-bin/archive',
      shop.token,
      { entityKind: 'PARTY', sourceId: data.customerId },
    );
    expect(partyArch.status).toBe(201);

    const blockedPreview = await apiJson<{
      data: {
        canConvert: boolean;
        partyStatus: string;
        warnings: Array<{ code: string }>;
      };
    }>('GET', `/api/v1/quotations/${qAccId}/conversion-preview`, shop.token);
    expect(blockedPreview.status).toBe(200);
    const decodedBlockedPreview = decodeQuotationConversionPreviewEnvelope(blockedPreview.json);
    expect(decodedBlockedPreview.data.canConvert).toBe(false);
    expect(decodedBlockedPreview.data.partyStatus).toBe('INACTIVE');
    const warnCodes = decodedBlockedPreview.data.warnings.map((w) => w.code);
    expect(warnCodes).toContain('PARTY_INACTIVE');
    expect(warnCodes).toContain('UNIT_INVALID');
    expect(warnCodes).toContain('INSUFFICIENT_STOCK');
    expect(warnCodes).toContain('PRODUCT_MISSING');

    // Duplicate endpoint boundary checks (bad header ULID, mismatched body operationId, array body, oversized body)
    expect(
      (
        await apiJson(
          'POST',
          `/api/v1/quotations/${qAccId}/duplicate`,
          shop.token,
          {},
          { 'Idempotency-Key': 'not-a-ulid' },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await apiJson(
          'POST',
          `/api/v1/quotations/${qAccId}/duplicate`,
          shop.token,
          { operationId: generateUlid() },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);

    const dupArrRes = await SELF.fetch(
      `https://hisabiq.test/api/v1/quotations/${qAccId}/duplicate`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${shop.token}`, 'Content-Type': 'application/json' },
        body: '[]',
      },
    );
    expect(dupArrRes.status).toBe(400);

    // Direct Recycle Bin archive on DRAFT quotation vs ALREADY_ARCHIVED 409
    const directDraft = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/quotations',
      shop.token,
      {
        customerName: 'Direct Archive',
        lines: [{ productId: data.productBoxedId, qtyMilli: 1000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(directDraft.status).toBe(201);
    const archQuote = await apiJson('POST', '/api/v1/recycle-bin/archive', shop.token, {
      entityKind: 'QUOTATION',
      sourceId: directDraft.json.data.id,
      reason: 'Cleanup old draft',
    });
    expect(archQuote.status).toBe(201);
    const archDup = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/recycle-bin/archive',
      shop.token,
      { entityKind: 'QUOTATION', sourceId: directDraft.json.data.id },
    );
    expect(archDup.status).toBe(409);
    expect(archDup.json.error.code).toBe('ALREADY_ARCHIVED');

    // Duplicate malformed JSON & >160 KiB payload (413) & explicit Content-Length header check
    const dupBadJson = await SELF.fetch(
      `https://hisabiq.test/api/v1/quotations/${qAccId}/duplicate`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${shop.token}`, 'Content-Type': 'application/json' },
        body: '{broken',
      },
    );
    expect(dupBadJson.status).toBe(400);

    const dupBig = await SELF.fetch(
      `https://hisabiq.test/api/v1/quotations/${qAccId}/duplicate`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${shop.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ businessDate: '2026-12-04', validUntil: '2026-12-10', pad: 'z'.repeat(165 * 1024) }),
      },
    );
    expect(dupBig.status).toBe(413);

    // Update/delete/status/duplicate invalid ULID & missing quotation (404) & version conflict
    expect(
      (
        await apiJson('PUT', '/api/v1/quotations/not-ulid', shop.token, {
          expectedVersion: 1,
          customerName: 'X',
          lines: [{ productId: data.productBoxedId, qtyMilli: 1000 }],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await apiJson('PUT', `/api/v1/quotations/${generateUlid()}`, shop.token, {
          expectedVersion: 1,
          customerName: 'X',
          lines: [{ productId: data.productBoxedId, qtyMilli: 1000 }],
        })
      ).status,
    ).toBe(404);
    expect((await apiJson('DELETE', '/api/v1/quotations/not-ulid', shop.token)).status).toBe(400);
    expect((await apiJson('DELETE', `/api/v1/quotations/${generateUlid()}`, shop.token)).status).toBe(404);
    expect(
      (
        await apiJson('POST', '/api/v1/quotations/not-ulid/status', shop.token, {
          status: 'SENT',
          expectedVersion: 1,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await apiJson('POST', `/api/v1/quotations/${generateUlid()}/status`, shop.token, {
          status: 'SENT',
          expectedVersion: 1,
        })
      ).status,
    ).toBe(404);
    expect((await apiJson('POST', `/api/v1/quotations/${qAccId}/duplicate`, shop.token, { businessDate: '2026-12-10', validUntil: '2026-12-01' })).status).toBe(400);

    // Restore product & customer, enable Cash Session ON (with closed drawer) and test cash-session-required & closed-period conversion rollback
    expect((await apiJson('POST', `/api/v1/recycle-bin/${prodArch.json.data.id}/restore`, shop.token)).status).toBe(200);
    expect((await apiJson('POST', `/api/v1/recycle-bin/${partyArch.json.data.id}/restore`, shop.token)).status).toBe(200);
    expect(
      (await apiJson('POST', '/api/v1/settings/value', shop.token, { key: 'cash_session_enabled', value: 'on' })).status,
    ).toBe(200);

    const cashFailConvert = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/sales',
      shop.token,
      {
        partyId: data.customerId,
        sourceQuotationId: qAccId,
        lines: [{ productId: data.productId, qtyMilli: 1000 }],
        payments: [{ accountCode: 'CASH:MAIN', amountMinor: 15_000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(cashFailConvert.status).toBe(409);
    expect(cashFailConvert.json.error.code).toBe('CASH_SESSION_REQUIRED');

    // Close period -> closed period sale conversion fails PERIOD_LOCKED and leaves quotation ACCEPTED
    expect(
      (
        await apiJson('POST', '/api/v1/periods/close', shop.token, {
          lockedThroughDate: data.businessDate,
          note: 'Lock for conversion rollback check',
        })
      ).status,
    ).toBe(201);
    const periodFailConvert = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/sales',
      shop.token,
      {
        partyId: data.customerId,
        sourceQuotationId: qAccId,
        lines: [{ productId: data.productId, qtyMilli: 1000 }],
        payments: [],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(periodFailConvert.status).toBe(409);
    expect(periodFailConvert.json.error.code).toBe('PERIOD_LOCKED');

    // Invalid ULID or missing sourceQuotationId on POS sale
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          shop.token,
          {
            sourceQuotationId: 'bad-ulid',
            lines: [{ productId: data.productId, qtyMilli: 1000 }],
            payments: [{ accountCode: 'CASH:MAIN', amountMinor: 15_000 }],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);

    // Reopen period and verify qAccId is STILL ACCEPTED
    expect(
      (
        await apiJson('POST', '/api/v1/periods/reopen', shop.token, {
          newLockedThroughDate: null,
          reason: 'Reopen after conversion rollback check',
        })
      ).status,
    ).toBe(200);
    const stillAcc = await apiJson<{ data: { status: string; version: number } }>(
      'GET',
      `/api/v1/quotations/${qAccId}`,
      shop.token,
    );
    expect(stillAcc.status).toBe(200);
    expect(stillAcc.json.data.status).toBe('ACCEPTED');

    // Re-archive productId and purge -> keeps underlying DB row because quotation_lines references it (FK safe!)
    const prodReArch = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/recycle-bin/archive',
      shop.token,
      { entityKind: 'PRODUCT', sourceId: data.productId },
    );
    expect(prodReArch.status).toBe(201);
    const prodPurge = await apiJson<{ data: { hardDeletedSource: boolean } }>(
      'DELETE',
      `/api/v1/recycle-bin/${prodReArch.json.data.id}`,
      shop.token,
    );
    expect(prodPurge.status).toBe(200);
    expect(prodPurge.json.data.hardDeletedSource).toBe(false);
  });

  it('covers D20 query/body validation bounds, offer windows, status=SENT/date filters, duplicate idempotency/413 stream, preview PRODUCT_INACTIVE/PARTY_MISSING, and subscription guards', async () => {
    const shop = await signupOwner('Khulna D20 Edge Quotes');
    const data = await seedShopData(shop.token);
    const viewOnly = await createStaffWithPermissions(shop.token, 'NoPhone Edge', [
      'sale.invoice.view',
      'sale.invoice.create',
    ]);

    // Offer product with explicit window 2027-02-01..2027-02-10
    const offerProd = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/products/rich',
      shop.token,
      {
        name: 'Seasonal Pipe',
        nameBn: null,
        productType: 'STANDARD',
        sku: 'PIPE-7A-OFFER',
        barcode: null,
        description: null,
        baseUnitId: data.baseUnitId,
        brandId: null,
        categoryId: null,
        sellingPriceMinor: 20_000,
        purchasePriceMinor: 12_000,
        minStockQty: 0,
        defaultDiscountType: null,
        defaultDiscountValue: null,
        offerEnabled: true,
        offerPriceMinor: 15_000,
        offerStartDate: '2027-02-01',
        offerEndDate: '2027-02-10',
        tracksExpiry: false,
        tracksSerial: false,
        conversionUnitId: null,
        conversionFactorQty: null,
        usualSupplierId: null,
        minOrderQty: null,
        warrantyMonths: null,
        supplierWarrantyMonths: null,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(offerProd.status, `offerProd: ${JSON.stringify(offerProd.json)}`).toBe(201);
    const offerProdId = offerProd.json.data.id;
    const offerAdj = await apiJson(
      'POST',
      '/api/v1/inventory/adjustments',
      shop.token,
      { productId: offerProdId, qtyDelta: 5_000, reason: 'RECOUNT', note: 'Seed offer stock' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(offerAdj.status).toBe(201);

    // 1. Offer price window checks (before start, after end -> catalog 20,000; inside -> offer 15,000)
    const beforeOffer = await apiJson<{ data: { lines: Array<{ unitPriceMinor: number }> } }>(
      'POST',
      '/api/v1/quotations',
      shop.token,
      {
        customerName: 'Early Offer Quote',
        businessDate: '2027-01-15',
        validUntil: '2027-01-20',
        lines: [{ productId: offerProdId, qtyMilli: 1000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(beforeOffer.status).toBe(201);
    expect(beforeOffer.json.data.lines[0].unitPriceMinor).toBe(20_000);

    const afterOffer = await apiJson<{ data: { lines: Array<{ unitPriceMinor: number }> } }>(
      'POST',
      '/api/v1/quotations',
      shop.token,
      {
        customerName: 'Late Offer Quote',
        businessDate: '2027-02-20',
        validUntil: '2027-02-25',
        lines: [{ productId: offerProdId, qtyMilli: 1000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(afterOffer.status).toBe(201);
    expect(afterOffer.json.data.lines[0].unitPriceMinor).toBe(20_000);

    const inOffer = await apiJson<{
      data: { id: string; version: number; lines: Array<{ unitPriceMinor: number }> };
    }>(
      'POST',
      '/api/v1/quotations',
      shop.token,
      {
        partyId: data.customerId,
        businessDate: '2027-02-05',
        validUntil: '2099-12-31',
        lines: [{ productId: offerProdId, qtyMilli: 1000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(inOffer.status).toBe(201);
    expect(inOffer.json.data.lines[0].unitPriceMinor).toBe(15_000);

    // 2. Staff without party.customer.view transitioning status gets redacted customerPhone === null
    const sentByStaff = await apiJson<{ data: { id: string; version: number; customerPhone: string | null } }>(
      'POST',
      `/api/v1/quotations/${inOffer.json.data.id}/status`,
      viewOnly.token,
      { status: 'SENT', expectedVersion: inOffer.json.data.version },
    );
    expect(sentByStaff.status).toBe(200);
    expect(decodeQuotationDetailEnvelope(sentByStaff.json).data.customerPhone).toBeNull();

    // GET list with status=SENT, fromDate, toDate & search without party.customer.view
    const sentList = await apiJson<{ items: Array<{ id: string; customerPhone: string | null }> }>(
      'GET',
      `/api/v1/quotations?status=SENT&fromDate=2027-02-01&toDate=2027-02-10&search=${encodeURIComponent(data.customerPhone)}`,
      viewOnly.token,
    );
    expect(sentList.status).toBe(200);
    expect(sentList.json.items).toHaveLength(0);

    const sentByName = await apiJson<{ items: Array<{ id: string; customerPhone: string | null }> }>(
      'GET',
      '/api/v1/quotations?status=SENT&fromDate=2027-02-01&toDate=2027-02-10&search=QT-',
      viewOnly.token,
    );
    expect(sentByName.status).toBe(200);
    const decodedSentList = decodeQuotationList(sentByName.json);
    expect(decodedSentList.items.map((q) => q.id)).toContain(inOffer.json.data.id);
    expect(decodedSentList.items[0].customerPhone).toBeNull();

    // Walk-in phone preservation when revised without party.customer.view vs explicit clear by owner
    const walkInPhoneQuote = await apiJson<{ data: { id: string; version: number; customerPhone: string | null } }>(
      'POST',
      '/api/v1/quotations',
      shop.token,
      {
        customerName: 'Walk-in Protected',
        customerPhone: '01799887766',
        lines: [{ productId: offerProdId, qtyMilli: 1000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(walkInPhoneQuote.status).toBe(201);
    expect(walkInPhoneQuote.json.data.customerPhone).toBe('01799887766');

    const staffReviseWalkIn = await apiJson<{ data: { version: number; customerPhone: string | null } }>(
      'PUT',
      `/api/v1/quotations/${walkInPhoneQuote.json.data.id}`,
      viewOnly.token,
      {
        expectedVersion: walkInPhoneQuote.json.data.version,
        customerName: 'Walk-in Revised By Staff',
        lines: [{ productId: offerProdId, qtyMilli: 2000 }],
      },
    );
    expect(staffReviseWalkIn.status).toBe(200);
    expect(decodeQuotationDetailEnvelope(staffReviseWalkIn.json).data.customerPhone).toBeNull();

    const ownerCheckWalkIn = await apiJson<{ data: { version: number; customerPhone: string | null } }>(
      'GET',
      `/api/v1/quotations/${walkInPhoneQuote.json.data.id}`,
      shop.token,
    );
    expect(ownerCheckWalkIn.status).toBe(200);
    expect(ownerCheckWalkIn.json.data.customerPhone).toBe('01799887766');

    const ownerClearWalkInPhone = await apiJson<{ data: { customerPhone: string | null } }>(
      'PUT',
      `/api/v1/quotations/${walkInPhoneQuote.json.data.id}`,
      shop.token,
      {
        expectedVersion: ownerCheckWalkIn.json.data.version,
        customerName: 'Walk-in Phone Cleared',
        customerPhone: null,
        lines: [{ productId: offerProdId, qtyMilli: 2000 }],
      },
    );
    expect(ownerClearWalkInPhone.status).toBe(200);
    expect(decodeQuotationDetailEnvelope(ownerClearWalkInPhone.json).data.customerPhone).toBeNull();

    // 3. Query & body validation bounds (400 / 404 / 409)
    const badQueries = [
      `/api/v1/quotations?search=${'x'.repeat(121)}`,
      '/api/v1/quotations?status=BOGUS',
      '/api/v1/quotations?partyId=bad-ulid',
      '/api/v1/quotations?fromDate=2026-02-30',
      '/api/v1/quotations?toDate=not-a-date',
      '/api/v1/quotations?fromDate=2026-12-10&toDate=2026-12-01',
      '/api/v1/quotations?cursor=bad-cursor',
      '/api/v1/quotations?limit=abc',
      '/api/v1/quotations?limit=101',
    ];
    for (const qPath of badQueries) {
      expect((await apiJson('GET', qPath, shop.token)).status, qPath).toBe(400);
    }

    // Array body on create
    expect(
      (
        await SELF.fetch('https://hisabiq.test/api/v1/quotations', {
          method: 'POST',
          headers: { Authorization: `Bearer ${shop.token}`, 'Content-Type': 'application/json' },
          body: '[]',
        })
      ).status,
    ).toBe(400);

    const invalidCreatePayloads: Array<{ body: unknown; status: number }> = [
      { body: { customerName: 'X', extraKey: true, lines: [{ productId: data.productId, qtyMilli: 1000 }] }, status: 400 },
      { body: { partyId: 'bad', lines: [{ productId: data.productId, qtyMilli: 1000 }] }, status: 400 },
      { body: { customerName: 123, lines: [{ productId: data.productId, qtyMilli: 1000 }] }, status: 400 },
      { body: { customerName: 'a'.repeat(121), lines: [{ productId: data.productId, qtyMilli: 1000 }] }, status: 400 },
      { body: { partyId: null, lines: [{ productId: data.productId, qtyMilli: 1000 }] }, status: 400 },
      { body: { customerName: 'Bad Date', businessDate: '2026-02-30', lines: [{ productId: data.productId, qtyMilli: 1000 }] }, status: 400 },
      { body: { customerName: 'Bad ValidUntil', businessDate: '2026-12-10', validUntil: 'bad', lines: [{ productId: data.productId, qtyMilli: 1000 }] }, status: 400 },
      { body: { customerName: 'Reversed Dates', businessDate: '2026-12-10', validUntil: '2026-12-09', lines: [{ productId: data.productId, qtyMilli: 1000 }] }, status: 400 },
      { body: { customerName: 'Empty lines', lines: [] }, status: 400 },
      { body: { customerName: 'Bad line product', lines: [{ productId: 'bad-ulid', qtyMilli: 1000 }] }, status: 400 },
      { body: { customerName: 'Bad unitId', lines: [{ productId: data.productId, unitId: 'bad', qtyMilli: 1000 }] }, status: 400 },
      { body: { customerName: 'Bad qty', lines: [{ productId: data.productId, qtyMilli: 0 }] }, status: 400 },
      { body: { customerName: 'Bad secondary', lines: [{ productId: data.productId, qtyMilli: 1000, secondaryQtyMilli: 1000 }] }, status: 400 },
      { body: { customerName: 'Overflow qty', lines: [{ productId: data.productBoxedId, unitId: data.boxUnitId, qtyMilli: 100_000_000_000 }] }, status: 400 },
      { body: { customerName: 'Line overflow money', lines: [{ productId: data.productId, qtyMilli: 999_999_999, unitPriceMinor: 999_999_999 }] }, status: 400 },
      { body: { customerName: 'Discount > lineTotal', lines: [{ productId: data.productId, qtyMilli: 1000, unitPriceMinor: 100, lineDiscountMinor: 200 }] }, status: 400 },
      { body: { customerName: 'Bad operationId', operationId: 'not-ulid', lines: [{ productId: data.productId, qtyMilli: 1000 }] }, status: 400 },
      { body: { partyId: generateUlid(), lines: [{ productId: data.productId, qtyMilli: 1000 }] }, status: 404 },
      { body: { customerName: 'Missing Product', lines: [{ productId: generateUlid(), qtyMilli: 1000 }] }, status: 404 },
    ];
    for (const tc of invalidCreatePayloads) {
      const r = await apiJson('POST', '/api/v1/quotations', shop.token, tc.body, { 'Idempotency-Key': generateUlid() });
      expect(r.status, `payload ${JSON.stringify(tc.body)}: ${JSON.stringify(r.json)}`).toBe(tc.status);
    }

    // Create quotation with inactive product -> 409; archive party & create quotation -> 409 PARTY_INACTIVE
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/quotations',
          shop.token,
          { customerName: 'X', lines: [{ productId: data.inactiveProductId, qtyMilli: 1000 }] },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(409);

    const custArch = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/recycle-bin/archive',
      shop.token,
      { entityKind: 'PARTY', sourceId: data.customerId },
    );
    expect(custArch.status).toBe(201);
    const inactCustQuote = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/quotations',
      shop.token,
      { partyId: data.customerId, lines: [{ productId: data.productId, qtyMilli: 1000 }] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(inactCustQuote.status).toBe(409);
    expect(inactCustQuote.json.error.code).toBe('PARTY_INACTIVE');
    expect((await apiJson('POST', `/api/v1/recycle-bin/${custArch.json.data.id}/restore`, shop.token)).status).toBe(200);

    // Update & status validation + conflict guards
    const badStatusTarget = await apiJson('POST', `/api/v1/quotations/${inOffer.json.data.id}/status`, shop.token, {
      status: 'CONVERTED',
      expectedVersion: sentByStaff.json.data.version,
    });
    expect(badStatusTarget.status).toBe(400);

    const staleEdit = await apiJson<{ error: { code: string } }>(
      'PUT',
      `/api/v1/quotations/${inOffer.json.data.id}`,
      shop.token,
      {
        expectedVersion: 1,
        partyId: data.customerId,
        lines: [{ productId: offerProdId, qtyMilli: 1000 }],
      },
    );
    expect(staleEdit.status).toBe(409);
    expect(staleEdit.json.error.code).toBe('VERSION_CONFLICT');

    const badEditDates = await apiJson(
      'PUT',
      `/api/v1/quotations/${inOffer.json.data.id}`,
      shop.token,
      {
        expectedVersion: sentByStaff.json.data.version,
        partyId: data.customerId,
        validUntil: '2026-01-01',
        lines: [{ productId: offerProdId, qtyMilli: 1000 }],
      },
    );
    expect(badEditDates.status).toBe(400);

    const badEditDiscount = await apiJson(
      'PUT',
      `/api/v1/quotations/${inOffer.json.data.id}`,
      shop.token,
      {
        expectedVersion: sentByStaff.json.data.version,
        partyId: data.customerId,
        discountMinor: 999_999,
        lines: [{ productId: offerProdId, qtyMilli: 1000 }],
      },
    );
    expect(badEditDiscount.status).toBe(400);

    // Test PRODUCT_INACTIVE & PARTY_MISSING in conversion-preview, plus ACCEPTED -> CONVERTED lockouts
    expect((await apiJson('POST', `/api/v1/products/${data.inactiveProductId}/status`, shop.token, { status: 'ACTIVE' })).status).toBe(200);
    const inactPrevQuote = await apiJson<{ data: { id: string; version: number } }>(
      'POST',
      '/api/v1/quotations',
      shop.token,
      { partyId: data.customerId, lines: [{ productId: data.inactiveProductId, qtyMilli: 1000 }] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(inactPrevQuote.status).toBe(201);
    const s2 = await apiJson<{ data: { version: number } }>(
      'POST',
      `/api/v1/quotations/${inactPrevQuote.json.data.id}/status`,
      shop.token,
      { status: 'SENT', expectedVersion: inactPrevQuote.json.data.version },
    );
    const a2 = await apiJson<{ data: { version: number } }>(
      'POST',
      `/api/v1/quotations/${inactPrevQuote.json.data.id}/status`,
      shop.token,
      { status: 'ACCEPTED', expectedVersion: s2.json.data.version },
    );
    expect(a2.status).toBe(200);
    expect((await apiJson('POST', `/api/v1/products/${data.inactiveProductId}/status`, shop.token, { status: 'INACTIVE' })).status).toBe(200);

    // Also drop CUSTOMER role on customerId via DO SQL to exercise PARTY_MISSING preview branch
    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(shop.tenantId));
    await runInDurableObject(stub, async (_inst: TenantDO, state) => {
      state.storage.sql.exec("DELETE FROM party_roles WHERE party_id = ? AND role = 'CUSTOMER'", data.customerId);
    });
    const prevBlocked = await apiJson<{ data: { canConvert: boolean; partyStatus: string; warnings: Array<{ code: string }> } }>(
      'GET',
      `/api/v1/quotations/${inactPrevQuote.json.data.id}/conversion-preview`,
      shop.token,
    );
    expect(prevBlocked.status).toBe(200);
    const decodedPrevBlocked = decodeQuotationConversionPreviewEnvelope(prevBlocked.json);
    expect(decodedPrevBlocked.data.canConvert).toBe(false);
    expect(decodedPrevBlocked.data.partyStatus).toBe('MISSING');
    expect(decodedPrevBlocked.data.warnings.map((w) => w.code)).toContain('PRODUCT_INACTIVE');
    expect(decodedPrevBlocked.data.warnings.map((w) => w.code)).toContain('PARTY_MISSING');

    // Restore CUSTOMER role so subsequent duplicate on linked inOffer succeeds cleanly
    await runInDurableObject(stub, async (_inst: TenantDO, state) => {
      state.storage.sql.exec(
        "INSERT INTO party_roles (party_id, role, created_at) VALUES (?, 'CUSTOMER', ?)",
        data.customerId,
        new Date().toISOString(),
      );
    });

    // Accept & convert inOffer to test CONVERTED locks on PUT & POST /status, plus duplicate idempotency & stream 413
    const accOffer = await apiJson<{ data: { version: number } }>(
      'POST',
      `/api/v1/quotations/${inOffer.json.data.id}/status`,
      shop.token,
      { status: 'ACCEPTED', expectedVersion: sentByStaff.json.data.version },
    );
    expect(accOffer.status).toBe(200);

    const convSale = await apiJson(
      'POST',
      '/api/v1/sales',
      shop.token,
      {
        sourceQuotationId: inOffer.json.data.id,
        lines: [{ productId: offerProdId, qtyMilli: 1000, unitPriceMinor: 20_000 }],
        payments: [{ accountCode: 'CASH:MAIN', amountMinor: 20_000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(convSale.status, `convSale: ${JSON.stringify(convSale.json)}`).toBe(201);

    const editConverted = await apiJson<{ error: { code: string } }>(
      'PUT',
      `/api/v1/quotations/${inOffer.json.data.id}`,
      shop.token,
      { expectedVersion: accOffer.json.data.version + 1, customerName: 'No', lines: [{ productId: offerProdId, qtyMilli: 1000 }] },
    );
    expect(editConverted.status).toBe(409);
    expect(editConverted.json.error.code).toBe('QUOTATION_ALREADY_CONVERTED');

    const statusConverted = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/quotations/${inOffer.json.data.id}/status`,
      shop.token,
      { status: 'DRAFT', expectedVersion: accOffer.json.data.version + 1 },
    );
    expect(statusConverted.status).toBe(409);
    expect(statusConverted.json.error.code).toBe('QUOTATION_ALREADY_CONVERTED');

    // Duplicate boundary + idempotency replay + stream >160 KiB 413 (no declared Content-Length)
    expect((await apiJson('POST', '/api/v1/quotations/bad-ulid/duplicate', shop.token, {})).status).toBe(400);
    expect((await apiJson('POST', `/api/v1/quotations/${generateUlid()}/duplicate`, shop.token, {})).status).toBe(404);
    expect(
      (await apiJson('POST', `/api/v1/quotations/${beforeOffer.json.data ? inOffer.json.data.id : generateUlid()}/duplicate`, shop.token, { operationId: 'bad' })).status,
    ).toBe(400);

    const dupKey = generateUlid();
    const dup1 = await apiJson<{ data: { id: string } }>(
      'POST',
      `/api/v1/quotations/${inOffer.json.data.id}/duplicate`,
      shop.token,
      { businessDate: '2027-02-06', validUntil: '2027-02-20' },
      { 'Idempotency-Key': dupKey },
    );
    expect(dup1.status, `dup1: ${JSON.stringify(dup1.json)}`).toBe(201);
    const dupReplay = await apiJson<{ data: { id: string } }>(
      'POST',
      `/api/v1/quotations/${inOffer.json.data.id}/duplicate`,
      shop.token,
      { businessDate: '2027-02-06', validUntil: '2027-02-20' },
      { 'Idempotency-Key': dupKey },
    );
    expect(dupReplay.status).toBe(201);
    expect(dupReplay.json.data.id).toBe(dup1.json.data.id);

    const bigStream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`{"note":"${'x'.repeat(170 * 1024)}"}`));
        controller.close();
      },
    });
    const streamRes = await SELF.fetch(`https://hisabiq.test/api/v1/quotations/${inOffer.json.data.id}/duplicate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${shop.token}`, 'Content-Type': 'application/json' },
      body: bigStream,
      // @ts-expect-error workerd Fetch RequestInit supports duplex half for ReadableStream
      duplex: 'half',
    });
    expect(streamRes.status).toBe(413);

    // Subscription EXPIRED allows read (200) and blocks quotation writes (402 SUBSCRIPTION_EXPIRED)
    await workerEnv.CONTROL_DB.prepare("UPDATE subscriptions SET status = 'EXPIRED' WHERE tenant_id = ?")
      .bind(shop.tenantId)
      .run();
    expect((await apiJson('GET', '/api/v1/quotations', shop.token)).status).toBe(200);
    const expWrite = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/quotations',
      shop.token,
      { customerName: 'Blocked', lines: [{ productId: offerProdId, qtyMilli: 1000 }] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(expWrite.status).toBe(402);
    expect(expWrite.json.error.code).toBe('SUBSCRIPTION_EXPIRED');

    // Tenant SUSPENDED blocks reads too (403 TENANT_SUSPENDED)
    await workerEnv.CONTROL_DB.prepare("UPDATE tenants SET status = 'SUSPENDED' WHERE id = ?")
      .bind(shop.tenantId)
      .run();
    expect((await apiJson('GET', '/api/v1/quotations', shop.token)).status).toBe(403);
  });

  it('verifies adversarial P1/P2 fixes: unit FK archive, Recycle Bin RBAC, preview split-line stock, v11->v12 migration & archive restore, cross-role idempotency, delete/transition edges, offline patch, and converted sale decode', async () => {
    const shop = await signupOwner('Barishal Adversarial Quotes');
    const data = await seedShopData(shop.token);

    // Custom roles for Recycle Bin RBAC & phone/cost privacy checks
    const recycleNoInvoice = await createStaffWithPermissions(shop.token, 'Recycle NoInv', ['recovery.view']);
    const recycleViewNoCreate = await createStaffWithPermissions(shop.token, 'Recycle ViewOnly', [
      'recovery.view',
      'recovery.restore',
      'sale.invoice.view',
    ]);
    const noPhoneStaff = await createStaffWithPermissions(shop.token, 'Quote Staff NoPhone', [
      'sale.invoice.view',
      'sale.invoice.create',
    ]);
    const noCostViewer = await createStaffWithPermissions(shop.token, 'Sale Viewer NoCost', ['sale.invoice.view']);

    // 1. P1-1: Unit referenced by quotation_lines MUST archive (200 ARCHIVED) when detached from products, never 500 FK failure
    const boxQuote = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/quotations',
      shop.token,
      {
        customerName: 'Unit FK Customer',
        lines: [{ productId: data.productBoxedId, unitId: data.boxUnitId, qtyMilli: 1000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(boxQuote.status).toBe(201);

    // Detach boxUnitId from productBoxedId (replace unitProfiles with base only)
    expect(
      (
        await apiJson('PUT', `/api/v1/products/${data.productBoxedId}/unit-profiles`, shop.token, {
          unitProfiles: [
            {
              unitId: data.baseUnitId,
              level: 0,
              conversionToBaseMilli: 1000,
              sellingPriceMinor: 10_000,
              purchasePriceMinor: 8_000,
              barcode: null,
              isDefaultSale: true,
              isDefaultPurchase: true,
            },
          ],
        })
      ).status,
    ).toBe(200);

    const removeUnitRes = await apiJson<{ data: { outcome: string } }>(
      'POST',
      `/api/v1/catalog/units/${data.boxUnitId}/remove`,
      shop.token,
      {},
    );
    expect(removeUnitRes.status, `removeUnit: ${JSON.stringify(removeUnitRes.json)}`).toBe(200);
    expect(removeUnitRes.json.data.outcome).toBe('ARCHIVED');

    // Verify backup export -> reset -> restore preserves archived unit + referencing quotation cleanly under PRAGMA foreign_keys = ON
    const unitExport = await apiJson<{ data: { archive: unknown } }>('POST', '/api/v1/backup/export', shop.token, {});
    expect(unitExport.status).toBe(200);
    expect(
      (
        await apiJson('POST', '/api/v1/backup/restore', shop.token, {
          archive: unitExport.json.data.archive,
          currentPassword: shop.password,
          confirmationPhrase: 'RESTORE Barishal Adversarial Quotes',
          note: 'Restore with archived unit & quotation',
        })
      ).status,
    ).toBe(200);

    // 2. P1-2: Recycle Bin QUOTATION gating on sale.invoice.view & restore RBAC/RESTORE_CONFLICT
    const draftKey = generateUlid();
    const draftPayload = {
      partyId: data.customerId,
      lines: [{ productId: data.productId, qtyMilli: 1000 }],
    };
    const qLinked = await apiJson<{
      data: { id: string; customerPhone: string | null; version: number };
    }>('POST', '/api/v1/quotations', shop.token, draftPayload, { 'Idempotency-Key': draftKey });
    expect(qLinked.status).toBe(201);
    expect(qLinked.json.data.customerPhone).toBe(data.customerPhone);

    // P1-3: Cross-role idempotency replay by staff WITHOUT party.customer.view redacts customerPhone to null
    const crossReplayCreate = await apiJson<{ data: { id: string; customerPhone: string | null } }>(
      'POST',
      '/api/v1/quotations',
      noPhoneStaff.token,
      draftPayload,
      { 'Idempotency-Key': draftKey },
    );
    expect(crossReplayCreate.status).toBe(201);
    expect(crossReplayCreate.json.data.id).toBe(qLinked.json.data.id);
    expect(crossReplayCreate.json.data.customerPhone).toBeNull();

    // Duplicate idempotency mismatch (409 IDEMPOTENCY_KEY_REUSED) & cross-role duplicate replay phone redaction
    const dupKey = generateUlid();
    const dupOwner = await apiJson<{ data: { id: string; customerPhone: string | null } }>(
      'POST',
      `/api/v1/quotations/${qLinked.json.data.id}/duplicate`,
      shop.token,
      { businessDate: data.businessDate, validUntil: '2028-01-10' },
      { 'Idempotency-Key': dupKey },
    );
    expect(dupOwner.status).toBe(201);
    expect(dupOwner.json.data.customerPhone).toBe(data.customerPhone);

    const dupCrossReplay = await apiJson<{ data: { id: string; customerPhone: string | null } }>(
      'POST',
      `/api/v1/quotations/${qLinked.json.data.id}/duplicate`,
      noPhoneStaff.token,
      { businessDate: data.businessDate, validUntil: '2028-01-10' },
      { 'Idempotency-Key': dupKey },
    );
    expect(dupCrossReplay.status).toBe(201);
    expect(dupCrossReplay.json.data.id).toBe(dupOwner.json.data.id);
    expect(dupCrossReplay.json.data.customerPhone).toBeNull();

    const dupMismatch = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/quotations/${qLinked.json.data.id}/duplicate`,
      shop.token,
      { businessDate: data.businessDate, validUntil: '2028-01-11' },
      { 'Idempotency-Key': dupKey },
    );
    expect(dupMismatch.status).toBe(409);
    expect(dupMismatch.json.error.code).toBe('IDEMPOTENCY_KEY_REUSED');

    // Delete qLinked (DRAFT) into Recycle Bin
    const delLinked = await apiJson<{ data: { recycleEntryId: string } }>(
      'DELETE',
      `/api/v1/quotations/${qLinked.json.data.id}`,
      shop.token,
    );
    expect(delLinked.status).toBe(200);
    const quoteRecycleId = delLinked.json.data.recycleEntryId;

    // recovery.view WITHOUT sale.invoice.view MUST NOT see QUOTATION entries or counts & gets 403 on detail
    const rbHidden = await apiJson<{ data: { items: Array<{ id: string }>; counts: { deleted: number } } }>(
      'GET',
      '/api/v1/recycle-bin?entityKind=QUOTATION',
      recycleNoInvoice.token,
    );
    expect(rbHidden.status).toBe(200);
    expect(rbHidden.json.data.items).toHaveLength(0);
    expect(rbHidden.json.data.counts.deleted).toBe(0);
    expect((await apiJson('GET', `/api/v1/recycle-bin/${quoteRecycleId}`, recycleNoInvoice.token)).status).toBe(403);

    // recovery.view + recovery.restore + sale.invoice.view WITHOUT sale.invoice.create can view (200) but restore denied 403
    expect((await apiJson('GET', `/api/v1/recycle-bin/${quoteRecycleId}`, recycleViewNoCreate.token)).status).toBe(200);
    expect((await apiJson('POST', `/api/v1/recycle-bin/${quoteRecycleId}/restore`, recycleViewNoCreate.token)).status).toBe(403);

    // Archive linked customer -> restoring deleted quotation fails 409 RESTORE_CONFLICT; restore customer -> quotation restores 200
    const archCust = await apiJson<{ data: { id: string } }>('POST', '/api/v1/recycle-bin/archive', shop.token, {
      entityKind: 'PARTY',
      sourceId: data.customerId,
    });
    expect(archCust.status).toBe(201);
    const inactiveCustRestore = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/recycle-bin/${quoteRecycleId}/restore`,
      shop.token,
    );
    expect(inactiveCustRestore.status).toBe(409);
    expect(inactiveCustRestore.json.error.code).toBe('RESTORE_CONFLICT');

    expect((await apiJson('POST', `/api/v1/recycle-bin/${archCust.json.data.id}/restore`, shop.token)).status).toBe(200);
    expect((await apiJson('POST', `/api/v1/recycle-bin/${quoteRecycleId}/restore`, shop.token)).status).toBe(200);

    // 3. P2-2: Duplicate-product stock sum in conversion-preview (6 Pcs + 6 Pcs = 12 Pcs > 10 Pcs available)
    const splitQuote = await apiJson<{ data: { id: string; version: number } }>(
      'POST',
      '/api/v1/quotations',
      shop.token,
      {
        partyId: data.customerId,
        lines: [
          { productId: data.productId, qtyMilli: 6000 },
          { productId: data.productId, qtyMilli: 6000 },
        ],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(splitQuote.status).toBe(201);
    const splitSent = await apiJson<{ data: { version: number } }>(
      'POST',
      `/api/v1/quotations/${splitQuote.json.data.id}/status`,
      shop.token,
      { status: 'SENT', expectedVersion: splitQuote.json.data.version },
    );
    expect(splitSent.status).toBe(200);

    // Also verify direct SENT -> DRAFT & ACCEPTED -> DRAFT transitions (P1-3)
    const sentBackDraft = await apiJson<{ data: { status: string; version: number } }>(
      'POST',
      `/api/v1/quotations/${splitQuote.json.data.id}/status`,
      shop.token,
      { status: 'DRAFT', expectedVersion: splitSent.json.data.version },
    );
    expect(sentBackDraft.status).toBe(200);
    expect(sentBackDraft.json.data.status).toBe('DRAFT');
    const reSent = await apiJson<{ data: { version: number } }>(
      'POST',
      `/api/v1/quotations/${splitQuote.json.data.id}/status`,
      shop.token,
      { status: 'SENT', expectedVersion: sentBackDraft.json.data.version },
    );
    const splitAcc = await apiJson<{ data: { version: number } }>(
      'POST',
      `/api/v1/quotations/${splitQuote.json.data.id}/status`,
      shop.token,
      { status: 'ACCEPTED', expectedVersion: reSent.json.data.version },
    );
    expect(splitAcc.status).toBe(200);

    // Preview detects aggregated stock > 10_000!
    const splitPreview = await apiJson<{
      data: { warnings: Array<{ code: string }>; lines: Array<{ insufficientStock: boolean }> };
    }>('GET', `/api/v1/quotations/${splitQuote.json.data.id}/conversion-preview`, shop.token);
    expect(splitPreview.status).toBe(200);
    const decodedSplitPreview = decodeQuotationConversionPreviewEnvelope(splitPreview.json);
    expect(decodedSplitPreview.data.lines.every((l) => l.insufficientStock)).toBe(true);
    expect(decodedSplitPreview.data.warnings.some((w) => w.code === 'INSUFFICIENT_STOCK')).toBe(true);

    // DELETE on ACCEPTED must return 409 INVALID_STATE; then ACCEPTED -> DRAFT succeeds
    expect((await apiJson('DELETE', `/api/v1/quotations/${splitQuote.json.data.id}`, shop.token)).status).toBe(409);
    const accBackDraft = await apiJson<{ data: { status: string; version: number } }>(
      'POST',
      `/api/v1/quotations/${splitQuote.json.data.id}/status`,
      shop.token,
      { status: 'DRAFT', expectedVersion: splitAcc.json.data.version },
    );
    expect(accBackDraft.status).toBe(200);
    expect(accBackDraft.json.data.status).toBe('DRAFT');

    // DELETE on DECLINED must return 409 INVALID_STATE
    const sDec = await apiJson<{ data: { version: number } }>(
      'POST',
      `/api/v1/quotations/${splitQuote.json.data.id}/status`,
      shop.token,
      { status: 'SENT', expectedVersion: accBackDraft.json.data.version },
    );
    const decRes = await apiJson<{ data: { version: number } }>(
      'POST',
      `/api/v1/quotations/${splitQuote.json.data.id}/status`,
      shop.token,
      { status: 'DECLINED', expectedVersion: sDec.json.data.version },
    );
    expect(decRes.status).toBe(200);
    expect((await apiJson('DELETE', `/api/v1/quotations/${splitQuote.json.data.id}`, shop.token)).status).toBe(409);

    // 4. Malformed JSON (400) & oversized streamed payload (413) on PUT and POST /status
    for (const targetPath of [`/api/v1/quotations/${dupOwner.json.data.id}`, `/api/v1/quotations/${dupOwner.json.data.id}/status`]) {
      const method = targetPath.endsWith('/status') ? 'POST' : 'PUT';
      const badJson = await SELF.fetch(`https://hisabiq.test${targetPath}`, {
        method,
        headers: { Authorization: `Bearer ${shop.token}`, 'Content-Type': 'application/json' },
        body: '{invalid-json',
      });
      expect(badJson.status).toBe(400);

      const bigStream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`{"note":"${'z'.repeat(170 * 1024)}"}`));
          controller.close();
        },
      });
      const oversized = await SELF.fetch(`https://hisabiq.test${targetPath}`, {
        method,
        headers: { Authorization: `Bearer ${shop.token}`, 'Content-Type': 'application/json' },
        body: bigStream,
        // @ts-expect-error workerd Fetch RequestInit supports duplex half for ReadableStream
        duplex: 'half',
      });
      expect(oversized.status).toBe(413);
    }

    // 5. Convert dupOwner -> verify DELETE on CONVERTED = 409 -> decode GET /api/v1/sales/:id without cost view AND after void
    const ds1 = await apiJson<{ data: { version: number } }>(
      'POST',
      `/api/v1/quotations/${dupOwner.json.data.id}/status`,
      shop.token,
      { status: 'SENT', expectedVersion: 1 },
    );
    const da1 = await apiJson<{ data: { version: number } }>(
      'POST',
      `/api/v1/quotations/${dupOwner.json.data.id}/status`,
      shop.token,
      { status: 'ACCEPTED', expectedVersion: ds1.json.data.version },
    );
    expect(da1.status).toBe(200);

    const convSale = await apiJson<{ data: { id: string; version: number } }>(
      'POST',
      '/api/v1/sales',
      shop.token,
      {
        partyId: data.customerId,
        sourceQuotationId: dupOwner.json.data.id,
        lines: [{ productId: data.productId, qtyMilli: 1000, unitPriceMinor: 15_000 }],
        payments: [],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(convSale.status).toBe(201);
    expect((await apiJson('DELETE', `/api/v1/quotations/${dupOwner.json.data.id}`, shop.token)).status).toBe(409);

    const saleGetNoCost = await apiJson('GET', `/api/v1/sales/${convSale.json.data.id}`, noCostViewer.token);
    expect(saleGetNoCost.status).toBe(200);
    expect(decodeSalesInvoiceDetail(saleGetNoCost.json).data.sourceQuotationId).toBe(dupOwner.json.data.id);

    expect(
      (
        await apiJson('POST', `/api/v1/sales/${convSale.json.data.id}/void`, shop.token, {
          reason: 'Void check for decoder',
          expectedVersion: convSale.json.data.version,
        })
      ).status,
    ).toBe(200);
    const saleGetVoided = await apiJson('GET', `/api/v1/sales/${convSale.json.data.id}`, noCostViewer.token);
    expect(saleGetVoided.status).toBe(200);
    expect(decodeSalesInvoiceDetail(saleGetVoided.json).data.sourceQuotationId).toBe(dupOwner.json.data.id);

    // 6. P2-4: Offline sync SALE_CREATE with sourceQuotationId conflicts when quotation is DRAFT, resolved via RETRY_WITH_PATCH { sourceQuotationId: null }
    const devKey7a = `dev-7a1-${generateUlid()}`;
    const devReg = await apiJson<{ data: { id: string } }>('POST', '/api/v1/offline/devices/register', shop.token, {
      publicKey: 'ecdsa-p256-barishal-7a1-test-key',
      deviceKey: devKey7a,
      name: 'Barishal Offline POS',
      platform: 'Web',
    });
    expect(devReg.status).toBe(201);
    expect(
      (
        await apiJson('POST', '/api/v1/offline/devices/gate', shop.token, {
          deviceKey: devKey7a,
          installed: true,
          persisted: true,
          availableBytes: 500_000_000,
        })
      ).status,
    ).toBe(200);
    expect(
      (await apiJson('POST', '/api/v1/offline/devices/request', shop.token, { deviceKey: devKey7a })).status,
    ).toBe(200);
    expect(
      (
        await apiJson('POST', '/api/v1/offline/devices/approve', shop.token, {
          deviceId: devReg.json.data.id,
          name: 'Barishal Offline POS',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await apiJson('PUT', `/api/v1/offline/${devReg.json.data.id}/offline-users`, shop.token, {
          userIds: [shop.userId],
        })
      ).status,
    ).toBe(200);

    const offlineSaleOpId = generateUlid();
    const syncPush = await apiJson<{
      data: { results: Array<{ outcome: string; conflictId: string | null }> };
    }>('POST', '/api/v1/sync/push', shop.token, {
      wireVersion: 1,
      deviceKey: devKey7a,
      operations: [
        {
          operationId: offlineSaleOpId,
          localSeq: 1,
          type: 'SALE_CREATE',
          payload: {
            partyId: data.customerId,
            sourceQuotationId: boxQuote.json.data.id, // still DRAFT -> triggers conflict!
            lines: [{ productId: data.productId, qtyMilli: 1000, unitPriceMinor: 15_000 }],
            payments: [],
          },
          context: {
            userId: shop.userId,
            businessDate: data.businessDate,
            deviceCreatedAt: `${data.businessDate}T10:00:00.000Z`,
          },
        },
      ],
    });
    expect(syncPush.status, `syncPush: ${JSON.stringify(syncPush.json)}`).toBe(200);
    expect(syncPush.json.data.results[0].outcome).toBe('CONFLICT');
    const offConflictId = syncPush.json.data.results[0].conflictId ?? '';
    expect(offConflictId).toBeTruthy();

    const patchResolve = await apiJson<{ data: { status: string; resolvedDocumentId: string } }>(
      'POST',
      `/api/v1/sync/conflicts/${offConflictId}/resolve`,
      shop.token,
      {
        resolution: 'RETRY_WITH_PATCH',
        reason: 'Detach non-accepted quotation from offline sale',
        patch: { sourceQuotationId: null },
      },
    );
    expect(patchResolve.status, `patchResolve: ${JSON.stringify(patchResolve.json)}`).toBe(200);
    expect(patchResolve.json.data.status).toBe('RESOLVED');

    // 7. P1-3: Real v11 -> v12 live schema upgrade under PRAGMA foreign_keys = ON preserving v11 sales + recycle_bin_entries
    const v11MigTenantId = generateUlid();
    const v11Stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(v11MigTenantId));
    await runInDurableObject(v11Stub, async (_inst: TenantDO, state) => {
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
      for (const m of TENANT_MIGRATIONS.filter((x) => x.version <= 11)) {
        for (const stmt of m.statements) sql.exec(stmt);
        sql.exec(
          'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
          m.version,
          m.name,
          '2026-12-03T00:00:00.000Z',
        );
      }

      // Seed v11 sale and recycle_bin_entries rows
      const v11ProdId = generateUlid();
      const v11SaleId = generateUlid();
      const v11RecycleId = generateUlid();
      sql.exec(
        `INSERT INTO products (id, sku, name, stock_qty_milli, unit_cost_subminor, unit_price_minor, purchase_price_minor)
         VALUES (?, 'V11-SKU', 'V11 Product', 2000, 100000, 3000, 1000)`,
        v11ProdId,
      );
      sql.exec(
        `INSERT INTO sales (id, invoice_no, business_date, customer_id, subtotal_minor, paid_minor, due_minor, status, created_at)
         VALUES (?, 'INV-000001', '2026-12-03', NULL, 3000, 3000, 0, 'POSTED', '2026-12-03T10:00:00.000Z')`,
        v11SaleId,
      );
      sql.exec(
        `INSERT INTO recycle_bin_entries (
           id, entity_kind, module, source_id, label, snapshot_json,
           state, deleted_by_id, deleted_at, expires_at, expires_epoch_ms
         ) VALUES (?, 'PRODUCT', 'PRODUCTS', ?, 'V11 Item', '{}', 'DELETED', 'usr-1', '2026-12-03T10:00:00.000Z', '2027-01-02T10:00:00.000Z', 1798884000000)`,
        v11RecycleId,
        generateUlid(),
      );

      // Apply v12 migration under PRAGMA foreign_keys = ON
      const v12 = TENANT_MIGRATIONS.find((x) => x.version === 12);
      expect(v12).toBeDefined();
      for (const stmt of v12 ? v12.statements : []) sql.exec(stmt);
      sql.exec(
        'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
        12,
        v12 ? v12.name : '0012_quotations',
        '2026-12-04T00:00:00.000Z',
      );

      const keptSale = sql
        .exec<{ source_quotation_id: string | null }>('SELECT source_quotation_id FROM sales WHERE id = ?', v11SaleId)
        .one();
      expect(keptSale.source_quotation_id).toBeNull();
      const keptRb = sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM recycle_bin_entries WHERE id = ?', v11RecycleId).one().c;
      expect(keptRb).toBe(1);
      const qtSeq = sql.exec<{ value: string }>("SELECT value FROM tenant_meta WHERE key = 'qt_seq'").one().value;
      expect(qtSeq).toBe('0');

      // Rebuilt CHECK constraint now allows 'QUOTATION'
      sql.exec(
        `INSERT INTO recycle_bin_entries (
           id, entity_kind, module, source_id, label, snapshot_json,
           state, deleted_by_id, deleted_at, expires_at, expires_epoch_ms
         ) VALUES (?, 'QUOTATION', 'SALES', ?, 'QT-000001', '{}', 'DELETED', 'usr-1', '2026-12-04T10:00:00.000Z', '2027-01-03T10:00:00.000Z', 1798970400000)`,
        generateUlid(),
        generateUlid(),
      );
    });

    // 8. P1-3: v11 Backup Archive -> v12 Restore compatibility
    const exportedNow = await apiJson<{
      data: {
        archive: {
          checksumSha256: string;
          payload: {
            format: string;
            version: number;
            schemaVersion: number;
            tenantId: string;
            exportedAt: string;
            tables: Record<string, Array<Record<string, unknown>>>;
          };
        };
      };
    }>('POST', '/api/v1/backup/export', shop.token, {});
    expect(exportedNow.status).toBe(200);

    const v11Payload = JSON.parse(JSON.stringify(exportedNow.json.data.archive.payload)) as {
      format: string;
      version: number;
      schemaVersion: number;
      tenantId: string;
      exportedAt: string;
      tables: Record<string, Array<Record<string, unknown>>>;
    };
    v11Payload.schemaVersion = 11;
    delete v11Payload.tables.quotations;
    delete v11Payload.tables.quotation_lines;
    v11Payload.tables.tenant_meta = (v11Payload.tables.tenant_meta ?? []).filter((r) => r.key !== 'qt_seq');
    for (const sRow of v11Payload.tables.sales ?? []) {
      delete sRow.source_quotation_id;
      delete sRow.source_quotation_number;
    }
    const v11DigestBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(v11Payload)));
    const v11Checksum = Array.from(new Uint8Array(v11DigestBuf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');

    const restoreV11 = await apiJson('POST', '/api/v1/backup/restore', shop.token, {
      archive: { payload: v11Payload, checksumSha256: v11Checksum },
      currentPassword: shop.password,
      confirmationPhrase: 'RESTORE Barishal Adversarial Quotes',
      note: 'Legacy v11 archive restore check',
    });
    expect(restoreV11.status, `restoreV11: ${JSON.stringify(restoreV11.json)}`).toBe(200);

    const postV11Quote = await apiJson<{ data: { number: string } }>(
      'POST',
      '/api/v1/quotations',
      shop.token,
      { customerName: 'Post V11 Restore Customer', lines: [{ productId: data.productId, qtyMilli: 1000 }] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(postV11Quote.status).toBe(201);
    expect(postV11Quote.json.data.number).toBe('QT-000001');
  });
});


