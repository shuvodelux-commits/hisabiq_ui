import { env, exports } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  validateAddLandedCostInput,
  validateDraftVersionInput,
  validatePurchaseCreateInput,
  validatePurchaseDraftCreateInput,
  validatePurchaseDraftListQuery,
  validatePurchaseDraftUpdateInput,
  validatePurchaseListQuery,
  validatePurchaseReturnCreateInput,
  validatePurchaseReturnListQuery,
  validatePurchaseVoidInput,
} from '../src/domain/purchaseValidation.ts';
import { MAX_MONEY_MINOR } from '../src/domain/moneyValidation.ts';
import { MAX_QTY_MILLI } from '../src/domain/catalogValidation.ts';
import { generateUlid } from '../src/domain/ulid.ts';
import type { WorkerEnv } from '../src/env.ts';
import { TENANT_MIGRATIONS } from '../src/tenant/migrations.ts';
import type { TenantDO } from '../src/tenant/TenantDO.ts';
import {
  decodePurchase,
  decodePurchaseDraft,
  decodePurchaseDraftList,
  decodePurchaseList,
  decodePurchaseReturnHistory,
  decodeReturnablePurchase,
  decodeSupplierPaymentEnvelope,
  decodeSupplierPaymentList,
} from './liveFrontendDecoders.mjs';

const workerEnv = env as unknown as WorkerEnv;
const workerExports = exports as unknown as {
  default: { fetch(input: string | Request, init?: RequestInit): Promise<Response> };
};

let phoneSeq = 80000000;
function nextPhone(): string {
  phoneSeq += 1;
  return `018${String(phoneSeq).padStart(8, '0')}`;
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
}> {
  const phone = nextPhone();
  const res = await apiJson<{
    data: { accessToken: string; tenant: { id: string }; user: { id: string } };
  }>('POST', '/api/v1/auth/signup', undefined, {
    fullName: `${businessName} Owner`,
    phone,
    businessName,
    password: 'OwnerPassword#2026!',
  });
  expect(res.status).toBe(201);
  return {
    tenantId: res.json.data.tenant.id,
    userId: res.json.data.user.id,
    accessToken: res.json.data.accessToken,
    phone,
  };
}

async function createCustomStaff(
  ownerToken: string,
  roleName: string,
  permissions: string[],
  displayName: string,
): Promise<{ userId: string; accessToken: string; roleId: string }> {
  const roleRes = await apiJson<{ data: { id: string } }>('POST', '/api/v1/roles', ownerToken, {
    name: roleName,
    permissions,
  });
  expect(roleRes.status).toBe(201);
  const roleId = roleRes.json.data.id;
  const phone = nextPhone();
  const password = 'StaffPassword#2026!';
  const userRes = await apiJson<{ data: { id: string } }>('POST', '/api/v1/users', ownerToken, {
    displayName,
    phone,
    password,
    roleId,
  });
  expect(userRes.status).toBe(201);
  const login = await apiJson<{ data: { accessToken: string } }>('POST', '/api/v1/auth/login', undefined, {
    identifier: phone,
    password,
  });
  expect(login.status).toBe(200);
  return { userId: userRes.json.data.id, accessToken: login.json.data.accessToken, roleId };
}

async function setupBaseFixture(businessName: string): Promise<{
  tenantId: string;
  userId: string;
  token: string;
  supplierId: string;
  supplier2Id: string;
  customerId: string;
  productAId: string;
  productBId: string;
  baseUnitId: string;
  boxUnitId: string;
  bankAccountId: string;
  cashAccountId: string;
}> {
  const owner = await signupOwner(businessName);
  const token = owner.accessToken;

  // Read seeded base unit ('Piece') and add 'Box' unit
  const catalog = await apiJson<{ data: { units: Array<{ id: string; name: string }> } }>(
    'GET',
    '/api/v1/catalog',
    token,
  );
  expect(catalog.status).toBe(200);
  const pieceUnit = catalog.json.data.units.find((u) => u.name === 'Piece')!;
  expect(pieceUnit).toBeTruthy();

  const existingBox = catalog.json.data.units.find((u) => u.name === 'Box');
  let boxUnit = existingBox;
  if (!boxUnit) {
    const boxRes = await apiJson<{ data: { units: Array<{ id: string; name: string }> } }>(
      'POST',
      '/api/v1/catalog/units',
      token,
      { name: 'Box' },
    );
    expect(boxRes.status).toBe(201);
    boxUnit = boxRes.json.data.units.find((u) => u.name === 'Box')!;
  }

  // Create two active suppliers + one customer (for negative-role checks & sales-then-returnable checks)
  const makeParty = async (name: string, role: 'SUPPLIER' | 'CUSTOMER'): Promise<string> => {
    const res = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v2/parties',
      token,
      {
        selectedRole: role,
        name,
        roles: [role],
        phone: nextPhone(),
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
    expect(res.status).toBe(201);
    return res.json.data.id;
  };

  const supplierId = await makeParty('Rahim Wholesale Supply', 'SUPPLIER');
  const supplier2Id = await makeParty('রফিক ইমপোর্ট হাউস', 'SUPPLIER');
  const customerId = await makeParty('Karim Retail', 'CUSTOMER');

  // Create two active products: Product A (tracks expiry + Box=12 Piece unit profile), Product B (plain)
  const prodA = await apiJson<{ data: { id: string } }>('POST', '/api/v1/products/rich', token, {
    name: 'Miniket Rice 1kg',
    nameBn: null,
    productType: 'STANDARD',
    sku: null,
    barcode: null,
    description: null,
    baseUnitId: pieceUnit.id,
    brandId: null,
    categoryId: null,
    sellingPriceMinor: 8_000,
    purchasePriceMinor: 6_000,
    minStockQty: 2000,
    defaultDiscountType: null,
    defaultDiscountValue: null,
    offerEnabled: false,
    offerPriceMinor: null,
    offerStartDate: null,
    offerEndDate: null,
    tracksExpiry: true,
    tracksSerial: false,
    conversionUnitId: boxUnit.id,
    conversionFactorQty: 12_000,
    usualSupplierId: null,
    minOrderQty: null,
    warrantyMonths: null,
    supplierWarrantyMonths: null,
  });
  expect(prodA.status).toBe(201);

  const prodB = await apiJson<{ data: { id: string } }>('POST', '/api/v1/products/rich', token, {
    name: 'Soybean Oil 1L',
    nameBn: null,
    productType: 'STANDARD',
    sku: null,
    barcode: null,
    description: null,
    baseUnitId: pieceUnit.id,
    brandId: null,
    categoryId: null,
    sellingPriceMinor: 20_000,
    purchasePriceMinor: 16_000,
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
  expect(prodB.status).toBe(201);

  // Read seeded CASH:MAIN and create a BANK account
  const accts = await apiJson<{ accounts: Array<{ id: string; type: string }> }>('GET', '/api/v1/money/accounts', token);
  expect(accts.status).toBe(200);
  const cashAccountId = accts.json.accounts.find((a) => a.type === 'CASH')!.id;

  const bankRes = await apiJson<{ data: { id: string } }>(
    'POST',
    '/api/v1/money/accounts',
    token,
    {
      name: 'DBBL Corporate',
      type: 'BANK',
      holderName: businessName,
      openingAmountMinor: 5_000_000,
      openingDate: '2026-11-01',
    },
    { 'Idempotency-Key': generateUlid() },
  );
  expect(bankRes.status).toBe(201);

  return {
    tenantId: owner.tenantId,
    userId: owner.userId,
    token,
    supplierId,
    supplier2Id,
    customerId,
    productAId: prodA.json.data.id,
    productBId: prodB.json.data.id,
    baseUnitId: pieceUnit.id,
    boxUnitId: boxUnit.id,
    bankAccountId: bankRes.json.data.id,
    cashAccountId,
  };
}

async function assertTrialBalanceZero(tenantId: string): Promise<void> {
  const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(tenantId));
  await runInDurableObject(stub, async (instance: TenantDO, state) => {
    void instance;
    const sum = state.storage.sql
      .exec<{ s: number }>('SELECT COALESCE(SUM(amount_signed_minor), 0) AS s FROM journal_lines')
      .one().s;
    expect(sum).toBe(0);
    // Verify every individual journal entry is balanced
    const unbalanced = state.storage.sql
      .exec<{ entry_id: string; s: number }>(
        'SELECT entry_id, SUM(amount_signed_minor) AS s FROM journal_lines GROUP BY entry_id HAVING s != 0',
      )
      .toArray();
    expect(unbalanced).toEqual([]);
  });
}

describe('Phase 5B — MOD-008 Purchases, Drafts (30d Recycle/Restore), Landed Costs, Void, MOD-009 Purchase Returns & Supplier Bill Settlement', () => {
  it('1. Non-posting purchase drafts: create (body operationId idempotency), list active/deleted, update CAS, 30-day recycle/restore, expired recovery guard & zero GL/stock posting', async () => {
    const fx = await setupBaseFixture('Drafts Mart');
    const opId = generateUlid();

    const createPayload = {
      label: 'Weekly Grocery PO',
      supplierName: 'রফিক ইমপোর্ট হাউস',
      itemCount: 2,
      grandTotalMinor: 150_000,
      cart: {
        supplierId: fx.supplier2Id,
        lines: [{ productId: fx.productAId, qty: 2000, note: 'বক্স প্যাক' }],
      },
      operationId: opId,
    };

    // Header mismatch against body operationId -> 400
    const badHeader = await apiJson('POST', '/api/v1/purchases/drafts', fx.token, createPayload, {
      'Idempotency-Key': generateUlid(),
    });
    expect(badHeader.status).toBe(400);

    // Create with matching Idempotency-Key (and verify live decoder!)
    const created = await apiJson('POST', '/api/v1/purchases/drafts', fx.token, createPayload, {
      'Idempotency-Key': opId,
    });
    expect(created.status).toBe(201);
    const decodedCreate = decodePurchaseDraft(created.json);
    const draftId = decodedCreate.data.id;
    expect(decodedCreate.data.version).toBe(1);
    expect(decodedCreate.data.deletedAt).toBeNull();
    expect(decodedCreate.data.recoverableUntilEpochMs).toBeNull();

    // Exact replay with same operationId -> same draftId, no duplicate row
    const replay = await apiJson('POST', '/api/v1/purchases/drafts', fx.token, createPayload);
    expect(replay.status).toBe(201);
    expect(decodePurchaseDraft(replay.json).data.id).toBe(draftId);

    // Same operationId with different payload -> 409 IDEMPOTENCY_CONFLICT
    const mismatch = await apiJson('POST', '/api/v1/purchases/drafts', fx.token, {
      ...createPayload,
      label: 'Changed Label',
    });
    expect(mismatch.status).toBe(409);

    // GET list active + detail
    const activeList = await apiJson('GET', '/api/v1/purchases/drafts', fx.token);
    expect(activeList.status).toBe(200);
    expect(decodePurchaseDraftList(activeList.json).data.length).toBe(1);

    const detail = await apiJson('GET', `/api/v1/purchases/drafts/${draftId}`, fx.token);
    expect(detail.status).toBe(200);
    expect(decodePurchaseDraft(detail.json).data.id).toBe(draftId);

    // Invalid draftId -> 400; missing draftId -> 404
    expect((await apiJson('GET', '/api/v1/purchases/drafts/not-a-ulid', fx.token)).status).toBe(400);
    expect((await apiJson('GET', `/api/v1/purchases/drafts/${generateUlid()}`, fx.token)).status).toBe(404);

    // PUT update with stale expectedVersion -> 409; valid expectedVersion=1 -> version=2
    const staleUpd = await apiJson('PUT', `/api/v1/purchases/drafts/${draftId}`, fx.token, {
      label: 'Stale',
      supplierName: null,
      itemCount: 1,
      grandTotalMinor: 10_000,
      cart: { lines: [] },
      expectedVersion: 9,
    });
    expect(staleUpd.status).toBe(409);

    const updated = await apiJson('PUT', `/api/v1/purchases/drafts/${draftId}`, fx.token, {
      label: 'Weekly Grocery PO v2',
      supplierName: 'Rahim Wholesale Supply',
      itemCount: 3,
      grandTotalMinor: 210_000,
      cart: { lines: [{ productId: fx.productAId, qty: 3000 }] },
      expectedVersion: 1,
    });
    expect(updated.status).toBe(200);
    expect(decodePurchaseDraft(updated.json).data.version).toBe(2);

    // Restoring an already active draft -> 409
    const restoreActive = await apiJson('POST', `/api/v1/purchases/drafts/${draftId}/restore`, fx.token, {
      expectedVersion: 2,
    });
    expect(restoreActive.status).toBe(409);

    // Soft-delete (recycle) with stale version -> 409; valid version=2 -> deletedAt + recoverableUntilEpochMs (+30d)
    expect(
      (await apiJson('DELETE', `/api/v1/purchases/drafts/${draftId}`, fx.token, { expectedVersion: 1 })).status,
    ).toBe(409);

    const recycled = await apiJson('DELETE', `/api/v1/purchases/drafts/${draftId}`, fx.token, { expectedVersion: 2 });
    expect(recycled.status).toBe(200);
    const decodedRecycled = decodePurchaseDraft(recycled.json);
    expect(decodedRecycled.data.version).toBe(3);
    expect(decodedRecycled.data.deletedAt).not.toBeNull();
    expect(decodedRecycled.data.recoverableUntilEpochMs).toBe(
      Date.parse(decodedRecycled.data.deletedAt!) + 30 * 86_400_000,
    );

    // Active list now 0; deleted list now 1
    expect(decodePurchaseDraftList((await apiJson('GET', '/api/v1/purchases/drafts?state=active', fx.token)).json).data.length).toBe(0);
    expect(decodePurchaseDraftList((await apiJson('GET', '/api/v1/purchases/drafts?state=deleted', fx.token)).json).data.length).toBe(1);

    // Updating or re-recycling a deleted draft -> 409
    expect(
      (
        await apiJson('PUT', `/api/v1/purchases/drafts/${draftId}`, fx.token, {
          label: 'Blocked',
          supplierName: null,
          itemCount: 0,
          grandTotalMinor: 0,
          cart: {},
          expectedVersion: 3,
        })
      ).status,
    ).toBe(409);
    expect(
      (await apiJson('DELETE', `/api/v1/purchases/drafts/${draftId}`, fx.token, { expectedVersion: 3 })).status,
    ).toBe(409);

    // Restore from recycle bin -> version=4, deletedAt=null, active list=1
    const restored = await apiJson('POST', `/api/v1/purchases/drafts/${draftId}/restore`, fx.token, {
      expectedVersion: 3,
    });
    expect(restored.status).toBe(200);
    const decodedRestored = decodePurchaseDraft(restored.json);
    expect(decodedRestored.data.version).toBe(4);
    expect(decodedRestored.data.deletedAt).toBeNull();

    // Simulate expired 30-day recovery window on a second draft -> 409 DRAFT_RECOVERY_EXPIRED
    const d2 = await apiJson<{ data: { id: string } }>('POST', '/api/v1/purchases/drafts', fx.token, {
      label: 'Expired Draft',
      supplierName: null,
      itemCount: 0,
      grandTotalMinor: 0,
      cart: {},
      operationId: generateUlid(),
    });
    expect(d2.status).toBe(201);
    const d2Id = d2.json.data.id;
    expect((await apiJson('DELETE', `/api/v1/purchases/drafts/${d2Id}`, fx.token, { expectedVersion: 1 })).status).toBe(200);

    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(fx.tenantId));
    await runInDurableObject(stub, async (_inst: TenantDO, state) => {
      state.storage.sql.exec(
        'UPDATE purchase_drafts SET recoverable_until_epoch_ms = ? WHERE id = ?',
        Date.now() - 10_000,
        d2Id,
      );
      // Also confirm ZERO purchase journals or stock movements were created by drafts!
      expect(
        state.storage.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM journal_entries WHERE source_type LIKE 'PURCHASE%'").one().c,
      ).toBe(0);
      expect(
        state.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM stock_lots').one().c,
      ).toBe(0);
    });

    const expiredRestore = await apiJson('POST', `/api/v1/purchases/drafts/${d2Id}/restore`, fx.token, {
      expectedVersion: 2,
    });
    expect(expiredRestore.status).toBe(409);
    // Expired draft also hidden from ?state=deleted
    expect(decodePurchaseDraftList((await apiJson('GET', '/api/v1/purchases/drafts?state=deleted', fx.token)).json).data.length).toBe(0);
  });

  it('2. Atomic posted purchase: multi-unit Box->Piece conversion, expiry tracking warnings, invoice discount, inline landed costs (BY_VALUE + separately paid MANUAL), split CASH/BANK payments, draft cleanup, idempotency, list filters & pagination', async () => {
    const fx = await setupBaseFixture('Atomic Purchase Co');

    // Create a draft to verify automatic cleanup when draftId is passed to POST /api/v1/purchases
    const draftRes = await apiJson<{ data: { id: string } }>('POST', '/api/v1/purchases/drafts', fx.token, {
      label: 'PO Draft To Consume',
      supplierName: 'Rahim Wholesale Supply',
      itemCount: 2,
      grandTotalMinor: 200_000,
      cart: { lines: [] },
      operationId: generateUlid(),
    });
    expect(draftRes.status).toBe(201);
    const draftId = draftRes.json.data.id;

    // Purchase 1:
    // - Line 0: 2 Boxes of Miniket Rice (= 24 Pieces = 24,000 milli) @ 60,000/Box => 120,000 minor, NO expiryDate (triggers missing-expiry warning!)
    // - Line 1: 10 Pieces of Soybean Oil (10,000 milli) @ 15,000/Piece => 150,000 minor, expiryDate = '2027-03-15'
    // - itemsTotalMinor = 270,000; discountMinor = 20,000; net items = 250,000
    // - Landed cost 0: TRANSPORT 6,000 BY_VALUE (rolled into supplier bill -> supplierGrandTotal = 256,000)
    // - Landed cost 1: LABOUR 4,000 MANUAL (3,000 line 0 / 1,000 line 1) paid separately via CASH:MAIN (inventory cost = 260,000!)
    // - Split supplier payments: 100,000 CASH:MAIN + 56,000 BANK -> paidMinor = 156,000, dueMinor = 100,000
    const op1 = generateUlid();
    const p1Body = {
      supplierPartyId: fx.supplierId,
      supplierBillRef: 'SUP-CHALLAN-77',
      businessDate: '2026-11-10',
      dueDate: '2026-11-15',
      notes: 'Bulk stock arrival',
      discountMinor: 20_000,
      lines: [
        {
          productId: fx.productAId,
          qty: 2000,
          purchaseUnitId: fx.boxUnitId,
          unitPriceMinor: 60_000,
          expiryDate: null,
        },
        {
          productId: fx.productBId,
          qty: 10_000,
          purchaseUnitId: fx.baseUnitId,
          unitPriceMinor: 15_000,
          expiryDate: '2027-03-15',
        },
      ],
      landedCosts: [
        { category: 'TRANSPORT', method: 'BY_VALUE', amountMinor: 6_000, description: 'Truck' },
        {
          category: 'LABOUR',
          method: 'MANUAL',
          amountMinor: 4_000,
          paidAccountCode: 'CASH:MAIN',
          allocations: [
            { lineIndex: 0, amountMinor: 3_000 },
            { lineIndex: 1, amountMinor: 1_000 },
          ],
        },
      ],
      payments: [
        { accountCode: 'CASH:MAIN', amountMinor: 100_000 },
        { accountCode: `BANK:${fx.bankAccountId}`, amountMinor: 56_000 },
      ],
      draftId,
    };

    const p1Res = await apiJson('POST', '/api/v1/purchases', fx.token, p1Body, { 'Idempotency-Key': op1 });
    expect(p1Res.status).toBe(201);
    const p1 = decodePurchase(p1Res.json).data;

    expect(p1.number).toBe('PUR-000001');
    expect(p1.status).toBe('POSTED');
    expect(p1.itemsTotalMinor).toBe(270_000);
    expect(p1.discountMinor).toBe(20_000);
    expect(p1.extraCostMinor).toBe(10_000);
    expect(p1.grandTotalMinor).toBe(256_000);
    expect(p1.paidMinor).toBe(156_000);
    expect(p1.dueMinor).toBe(100_000);
    expect(p1.warnings.some((w) => w.includes('Expiry date missing'))).toBe(true);
    expect(p1.lines[0].qty).toBe(24_000); // 2 Box * 12 Pieces
    expect(p1.lines[1].qty).toBe(10_000);
    expect((p1.landedCosts as unknown[]).length).toBe(2);
    expect((p1.payments as unknown[]).length).toBe(2);

    // Verify draft was automatically deleted
    expect(decodePurchaseDraftList((await apiJson('GET', '/api/v1/purchases/drafts', fx.token)).json).data.length).toBe(0);

    // Idempotent replay returns exact same purchase; mismatch -> 409
    const p1Replay = await apiJson('POST', '/api/v1/purchases', fx.token, p1Body, { 'Idempotency-Key': op1 });
    expect(p1Replay.status).toBe(201);
    expect(decodePurchase(p1Replay.json).data.id).toBe(p1.id);

    const p1Conflict = await apiJson('POST', '/api/v1/purchases', fx.token, { ...p1Body, notes: 'Tampered' }, {
      'Idempotency-Key': op1,
    });
    expect(p1Conflict.status).toBe(409);

    // Purchase 2: Paid fully via shorthand paidMinor + paidAccountCode + BY_QTY landed cost + expired batch warning + Bangla supplier
    const p2Res = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplier2Id,
      supplierBillRef: 'CHALLAN_100%_BN',
      businessDate: '2026-11-25',
      lines: [
        { productId: fx.productAId, qty: 5_000, unitPriceMinor: 6_000, expiryDate: '2026-10-01' },
      ],
      landedCosts: [{ category: 'DELIVERY', method: 'BY_QTY', amountMinor: 2_500 }],
      paidMinor: 40_000, // Overpayment: bill is 32,500 -> 7,500 SUPPLIER_ADVANCE!
      paidAccountCode: `BANK:${fx.bankAccountId}`,
    }, { 'Idempotency-Key': generateUlid() });
    expect(p2Res.status).toBe(201);
    const p2 = decodePurchase(p2Res.json).data;
    expect(p2.dueMinor).toBe(0);
    expect(p2.warnings.some((w) => w.includes('Expired batch received'))).toBe(true);

    // List filters: search with LIKE wildcards ('100%'), supplierPartyId, settlement=UNPAID/PAID, date range, cursor pagination
    const allList = decodePurchaseList((await apiJson('GET', '/api/v1/purchases?limit=1', fx.token)).json);
    expect(allList.data.length).toBe(1);
    expect(allList.page.nextCursor).toBeTruthy();
    expect(allList.summary.purchaseCount).toBe(2);

    const page2 = decodePurchaseList(
      (await apiJson('GET', `/api/v1/purchases?limit=1&cursor=${allList.page.nextCursor}`, fx.token)).json,
    );
    expect(page2.data.length).toBe(1);
    expect(page2.page.nextCursor).toBeNull();

    // Invalid cursor -> 400
    expect((await apiJson('GET', `/api/v1/purchases?cursor=${generateUlid()}`, fx.token)).status).toBe(400);

    // Search escaping SQL LIKE wildcards
    const searchWild = decodePurchaseList(
      (await apiJson('GET', '/api/v1/purchases?search=100%25', fx.token)).json,
    );
    expect(searchWild.data.length).toBe(1);
    expect(searchWild.data[0].id).toBe(p2.id);

    const unpaidList = decodePurchaseList(
      (await apiJson('GET', `/api/v1/purchases?settlement=UNPAID&supplierPartyId=${fx.supplierId}`, fx.token)).json,
    );
    expect(unpaidList.data.length).toBe(1);
    expect(unpaidList.data[0].id).toBe(p1.id);
    expect(unpaidList.data[0].overdue).toBe(true); // dueDate 2026-11-15 < today

    const paidList = decodePurchaseList(
      (await apiJson('GET', '/api/v1/purchases?settlement=PAID&fromDate=2026-11-20&toDate=2026-11-30', fx.token)).json,
    );
    expect(paidList.data.length).toBe(1);
    expect(paidList.data[0].id).toBe(p2.id);

    // Verify GET detail + Trial balance = 0
    const detail1 = decodePurchase((await apiJson('GET', `/api/v1/purchases/${p1.id}`, fx.token)).json).data;
    expect(detail1.id).toBe(p1.id);
    await assertTrialBalanceZero(fx.tenantId);
  });

  it('3. Supplier payment purchaseId settlement unlock + live join on purchase detail + void reversal & purchase void guard', async () => {
    const fx = await setupBaseFixture('Supplier Settlement Co');

    // Create unpaid purchase of 100,000 minor
    const pRes = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-20',
      lines: [{ productId: fx.productBId, qty: 5_000, unitPriceMinor: 20_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(pRes.status).toBe(201);
    const p = decodePurchase(pRes.json).data;
    expect(p.dueMinor).toBe(100_000);

    // Wrong supplier for purchaseId -> 400
    const wrongSupp = await apiJson('POST', '/api/v1/suppliers/payments', fx.token, {
      supplierPartyId: fx.supplier2Id,
      accountCode: `BANK:${fx.bankAccountId}`,
      amountMinor: 10_000,
      purchaseId: p.id,
      businessDate: '2026-11-21',
    }, { 'Idempotency-Key': generateUlid() });
    expect(wrongSupp.status).toBe(400);

    // Partial bill-targeted supplier payment of 60,000 minor
    const spRes = await apiJson('POST', '/api/v1/suppliers/payments', fx.token, {
      supplierPartyId: fx.supplierId,
      accountCode: `BANK:${fx.bankAccountId}`,
      amountMinor: 60_000,
      purchaseId: p.id,
      businessDate: '2026-11-21',
      note: 'First installment',
    }, { 'Idempotency-Key': generateUlid() });
    expect(spRes.status).toBe(201);
    const sp = decodeSupplierPaymentEnvelope(spRes.json);
    expect(sp.allocations).toEqual([{ purchaseId: p.id, purchaseNumber: p.number, amountMinor: 60_000 }]);

    // Verify listSupplierPayments returns allocations too
    const spList = decodeSupplierPaymentList(
      (await apiJson('GET', `/api/v1/suppliers/payments?partyId=${fx.supplierId}`, fx.token)).json,
    );
    expect(spList.data[0].allocations).toEqual([{ purchaseId: p.id, purchaseNumber: p.number, amountMinor: 60_000 }]);

    // Verify purchase detail shows paidMinor=60,000, dueMinor=40,000 AND joined payment in payments[]!
    const pAfterPay = decodePurchase((await apiJson('GET', `/api/v1/purchases/${p.id}`, fx.token)).json).data;
    expect(pAfterPay.paidMinor).toBe(60_000);
    expect(pAfterPay.dueMinor).toBe(40_000);
    expect((pAfterPay.payments as Array<{ id: string; amountMinor: number }>).some((x) => x.id === sp.id && x.amountMinor === 60_000)).toBe(true);

    // Attempt to void purchase while active supplier payment is linked -> 409 PURCHASE_HAS_PAYMENTS
    const blockedVoid = await apiJson('POST', `/api/v1/purchases/${p.id}/void`, fx.token, {
      expectedVersion: 1,
      reason: 'Should fail while payment active',
    });
    expect(blockedVoid.status).toBe(409);

    // Void the supplier payment -> restores purchase paidMinor=0, dueMinor=100,000
    const voidSpRes = await apiJson('POST', `/api/v1/suppliers/payments/${sp.id}/void`, fx.token, {
      expectedVersion: 1,
      reason: 'Cheque bounced',
    });
    expect(voidSpRes.status).toBe(200);
    const voidedSp = decodeSupplierPaymentEnvelope(voidSpRes.json);
    expect(voidedSp.allocations).toEqual([{ purchaseId: p.id, purchaseNumber: p.number, amountMinor: 60_000 }]);

    const pAfterVoidPay = decodePurchase((await apiJson('GET', `/api/v1/purchases/${p.id}`, fx.token)).json).data;
    expect(pAfterVoidPay.paidMinor).toBe(0);
    expect(pAfterVoidPay.dueMinor).toBe(100_000);
    expect((pAfterVoidPay.payments as unknown[]).length).toBe(0);

    // Now pay full 100,000, then verify paying an ALREADY_PAID purchase -> 409
    const fullPay = await apiJson('POST', '/api/v1/suppliers/payments', fx.token, {
      supplierPartyId: fx.supplierId,
      accountCode: `BANK:${fx.bankAccountId}`,
      amountMinor: 100_000,
      purchaseId: p.id,
      businessDate: '2026-11-22',
    }, { 'Idempotency-Key': generateUlid() });
    expect(fullPay.status).toBe(201);

    const overPay = await apiJson('POST', '/api/v1/suppliers/payments', fx.token, {
      supplierPartyId: fx.supplierId,
      accountCode: `BANK:${fx.bankAccountId}`,
      amountMinor: 5_000,
      purchaseId: p.id,
      businessDate: '2026-11-22',
    }, { 'Idempotency-Key': generateUlid() });
    expect(overPay.status).toBe(409);

    await assertTrialBalanceZero(fx.tenantId);
  });

  it('4. Added-later landed costs (partial lot sold -> exact INVENTORY / COGS split), Purchase Returns (lot remaining cap, landed-cost variance GL, due-before-advance, CASH receipt), and Purchase Void guards', async () => {
    const fx = await setupBaseFixture('Landed & Return Co');

    // Purchase 10 Pieces of Product B @ 10,000 = 100,000 (unpaid -> dueMinor = 100,000)
    const pRes = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-20',
      lines: [{ productId: fx.productBId, qty: 10_000, unitPriceMinor: 10_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(pRes.status).toBe(201);
    const p = decodePurchase(pRes.json).data;
    const lineId = (p.lines[0] as { id: string }).id;
    const lotId = (p.lines[0] as { lotId: string }).lotId;

    // Sell 4 Pieces of Product B via POS so lot has 6 remaining out of 10!
    const saleRes = await apiJson('POST', '/api/v1/sales', fx.token, {
      partyId: fx.customerId,
      businessDate: '2026-11-21',
      lines: [{ productId: fx.productBId, qtyMilli: 4_000, unitPriceMinor: 18_000 }],
      payments: [{ accountCode: 'CASH:MAIN', amountMinor: 72_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(saleRes.status).toBe(201);

    // Attempt to void purchase after partial lot consumption -> 409 PURCHASE_LOT_CONSUMED
    const voidConsumed = await apiJson('POST', `/api/v1/purchases/${p.id}/void`, fx.token, {
      expectedVersion: 1,
      reason: 'Lot partially sold',
    });
    expect(voidConsumed.status).toBe(409);

    // Add later landed cost of 10,000 (CUSTOMS, MANUAL, paid via BANK) -> 60% INVENTORY (6,000) + 40% COGS (4,000)!
    const lcOp = generateUlid();
    const lcBody = {
      category: 'CUSTOMS',
      method: 'MANUAL',
      amountMinor: 10_000,
      businessDate: '2026-11-22',
      description: 'Port customs clearance',
      paidAccountCode: `BANK:${fx.bankAccountId}`,
      allocations: [{ purchaseLineId: lineId, amountMinor: 10_000 }],
    };
    const lcRes = await apiJson('POST', `/api/v1/purchases/${p.id}/landed-costs`, fx.token, lcBody, {
      'Idempotency-Key': lcOp,
    });
    expect(lcRes.status).toBe(201);
    const pWithLc = decodePurchase(lcRes.json).data;
    expect(pWithLc.version).toBe(2);
    expect(pWithLc.extraCostMinor).toBe(10_000);
    const addedLc = (pWithLc.landedCosts as Array<{
      addedLater: boolean;
      inventoryShareMinor: number;
      cogsShareMinor: number;
    }>)[0];
    expect(addedLc.addedLater).toBe(true);
    expect(addedLc.inventoryShareMinor).toBe(6_000);
    expect(addedLc.cogsShareMinor).toBe(4_000);

    // Replay same landed cost idempotency key -> exact same version & landed cost count
    const lcReplay = await apiJson('POST', `/api/v1/purchases/${p.id}/landed-costs`, fx.token, lcBody, {
      'Idempotency-Key': lcOp,
    });
    expect(lcReplay.status).toBe(201);
    expect((decodePurchase(lcReplay.json).data.landedCosts as unknown[]).length).toBe(1);

    // Also add an UNPAID (AP) later landed cost using BY_VALUE -> increases grandTotalMinor & dueMinor!
    const lcApRes = await apiJson('POST', `/api/v1/purchases/${p.id}/landed-costs`, fx.token, {
      category: 'OTHER',
      method: 'BY_VALUE',
      amountMinor: 5_000,
      businessDate: '2026-11-22',
    }, { 'Idempotency-Key': generateUlid() });
    expect(lcApRes.status).toBe(201);
    const pWithApLc = decodePurchase(lcApRes.json).data;
    expect(pWithApLc.grandTotalMinor).toBe(105_000);
    expect(pWithApLc.dueMinor).toBe(105_000);

    // Inspect GET /api/v1/purchase-returns/returnable/:purchaseId with live decoder!
    const retInfoRes = await apiJson('GET', `/api/v1/purchase-returns/returnable/${p.id}`, fx.token);
    expect(retInfoRes.status).toBe(200);
    const retInfo = decodeReturnablePurchase(retInfoRes.json).data;
    expect(retInfo.outstandingMinor).toBe(105_000);
    expect(retInfo.lines[0].qtyReceived).toBe(10_000);
    expect(retInfo.lines[0].qtyReturnable).toBe(10_000);
    expect(retInfo.lines[0].qtyRemainingInLot).toBe(6_000);
    // Unit cost rose from 1,000,000 (10,000 poisha * 100) by +1,500 poisha/pc (9,000 inv share / 6 pcs) = 1,150,000!
    expect(retInfo.lines[0].actualUnitCost).toBe(1_150_000);

    // Try returning 7 Pieces (exceeds remaining 6 in lot!) -> 409 RETURN_QTY_EXCEEDS_LOT_STOCK
    const tooMuchLot = await apiJson('POST', '/api/v1/purchase-returns', fx.token, {
      purchaseId: p.id,
      reason: 'DAMAGED',
      lines: [{ purchaseLineId: lineId, qty: 7_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(tooMuchLot.status).toBe(409);

    // Return 3 Pieces (billed value = 30,000; inventory cost = 3 * 11,500 = 34,500 -> +4,500 INVENTORY_ADJUSTMENT variance!)
    // Supplier refunds 10,000 in CASH:MAIN and credits 20,000 against purchase dueMinor!
    const prOp = generateUlid();
    const prBody = {
      purchaseId: p.id,
      businessDate: '2026-11-23',
      reason: 'DAMAGED',
      note: 'Leaking tins',
      receivedMinor: 10_000,
      receiptAccountCode: 'CASH:MAIN',
      lines: [{ purchaseLineId: lineId, qty: 3_000 }],
    };
    const prRes = await apiJson<{ data: { id: string; returnValueMinor: number; receivedMinor: number; creditMinor: number } }>(
      'POST',
      '/api/v1/purchase-returns',
      fx.token,
      prBody,
      { 'Idempotency-Key': prOp },
    );
    expect(prRes.status).toBe(201);
    expect(prRes.json.data.returnValueMinor).toBe(30_000);
    expect(prRes.json.data.receivedMinor).toBe(10_000);
    expect(prRes.json.data.creditMinor).toBe(20_000);

    // Replay returns identical return ID
    const prReplay = await apiJson<{ data: { id: string } }>('POST', '/api/v1/purchase-returns', fx.token, prBody, {
      'Idempotency-Key': prOp,
    });
    expect(prReplay.status).toBe(201);
    expect(prReplay.json.data.id).toBe(prRes.json.data.id);

    // Check history via live frontend decoder decodePurchaseReturnHistory + detail endpoint!
    const histRes = await apiJson('GET', '/api/v1/purchase-returns?limit=10', fx.token);
    expect(histRes.status).toBe(200);
    const hist = decodePurchaseReturnHistory(histRes.json);
    expect(hist.returns.length).toBe(1);
    expect(hist.totalValueMinor).toBe(30_000);
    expect(hist.totalReceivedMinor).toBe(10_000);

    const prDetail = await apiJson<{ data: { id: string } }>(
      'GET',
      `/api/v1/purchase-returns/${prRes.json.data.id}`,
      fx.token,
    );
    expect(prDetail.status).toBe(200);
    expect(prDetail.json.data.id).toBe(prRes.json.data.id);

    // Verify lot remaining dropped to 3,000 and purchase dueMinor dropped to 85,000!
    const retInfoAfter = decodeReturnablePurchase(
      (await apiJson('GET', `/api/v1/purchase-returns/returnable/${p.id}`, fx.token)).json,
    ).data;
    expect(retInfoAfter.outstandingMinor).toBe(85_000);
    expect(retInfoAfter.lines[0].qtyReturned).toBe(3_000);
    expect(retInfoAfter.lines[0].qtyRemainingInLot).toBe(3_000);

    // Verify exact GL trial balance = 0 even with landed-cost valuation delta!
    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(fx.tenantId));
    await runInDurableObject(stub, async (_inst: TenantDO, state) => {
      const lot = state.storage.sql
        .exec<{ qty_remaining_milli: number }>('SELECT qty_remaining_milli FROM stock_lots WHERE id = ?', lotId)
        .one();
      expect(lot.qty_remaining_milli).toBe(3_000);
      const adjSum = state.storage.sql
        .exec<{ s: number }>("SELECT COALESCE(SUM(amount_signed_minor), 0) AS s FROM journal_lines WHERE account_code = 'INVENTORY_ADJUSTMENT'")
        .one().s;
      expect(adjSum).toBe(4_500); // 34,500 cost returned - 30,000 billed returned
    });
    await assertTrialBalanceZero(fx.tenantId);
  });

  it('5. Purchase void happy path, negative-stock deficit netting on purchase, MOD-005 cash session ON/OFF enforcement, and SUPPLIER_ADVANCE credit on fully-paid purchase return', async () => {
    const fx = await setupBaseFixture('CashSession & NegativeStock Co');

    // Enable allow-negative stock so we can test negative-stock deficit netting when receiving a purchase!
    const allowNeg = await apiJson('POST', '/api/v1/settings/value', fx.token, {
      key: 'allow_negative_stock',
      value: 'on',
    });
    expect(allowNeg.status).toBe(200);

    // Sell 3 Pieces of Product B from 0 stock -> stock becomes -3,000
    const negSale = await apiJson('POST', '/api/v1/sales', fx.token, {
      partyId: fx.customerId,
      businessDate: '2026-11-20',
      lines: [{ productId: fx.productBId, qtyMilli: 3_000, unitPriceMinor: 20_000 }],
      payments: [{ accountCode: 'CASH:MAIN', amountMinor: 60_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(negSale.status).toBe(201);

    // Receive 5 Pieces of Product B -> deficitSettled = 3,000, lot.qty_remaining_milli = 2,000, product.stock = +2,000!
    const netPurRes = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-21',
      lines: [{ productId: fx.productBId, qty: 5_000, unitPriceMinor: 15_000 }],
      payments: [{ accountCode: `BANK:${fx.bankAccountId}`, amountMinor: 75_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(netPurRes.status).toBe(201);
    const netPur = decodePurchase(netPurRes.json).data;
    const netLineId = (netPur.lines[0] as { id: string }).id;
    const netLotId = (netPur.lines[0] as { lotId: string }).lotId;

    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(fx.tenantId));
    await runInDurableObject(stub, async (_inst: TenantDO, state) => {
      const prod = state.storage.sql
        .exec<{ stock_qty_milli: number }>('SELECT stock_qty_milli FROM products WHERE id = ?', fx.productBId)
        .one();
      const lot = state.storage.sql
        .exec<{ qty_remaining_milli: number; status: string }>(
          'SELECT qty_remaining_milli, status FROM stock_lots WHERE id = ?',
          netLotId,
        )
        .one();
      expect(prod.stock_qty_milli).toBe(2_000);
      expect(lot.qty_remaining_milli).toBe(2_000);
      expect(lot.status).toBe('OPEN');
    });

    // Return 1 Piece from this fully-paid purchase (dueMinor = 0) with receivedMinor = 0 -> creates 15,000 SUPPLIER_ADVANCE!
    const advRet = await apiJson<{ data: { id: string; creditMinor: number } }>(
      'POST',
      '/api/v1/purchase-returns',
      fx.token,
      {
        purchaseId: netPur.id,
        businessDate: '2026-11-21',
        reason: 'EXTRA_QUANTITY',
        lines: [{ purchaseLineId: netLineId, qty: 1_000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(advRet.status).toBe(201);
    expect(advRet.json.data.creditMinor).toBe(15_000);

    // Attempt to void a purchase with purchase_returns -> 409 PURCHASE_HAS_RETURNS
    expect(
      (
        await apiJson('POST', `/api/v1/purchases/${netPur.id}/void`, fx.token, {
          expectedVersion: 1,
          reason: 'Has return',
        })
      ).status,
    ).toBe(409);

    // Enable MOD-005 Cash Session feature ON!
    const enableCash = await apiJson('POST', '/api/v1/settings/value', fx.token, {
      key: 'cash_session_enabled',
      value: 'on',
    });
    expect(enableCash.status).toBe(200);

    // Purchase paid via CASH:MAIN without open cash session -> 409 CASH_SESSION_REQUIRED!
    const blockedCashPur = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-24',
      lines: [{ productId: fx.productBId, qty: 1_000, unitPriceMinor: 10_000 }],
      payments: [{ accountCode: 'CASH:MAIN', amountMinor: 10_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(blockedCashPur.status).toBe(409);

    // Unpaid / BANK purchase still succeeds WITHOUT a cash session!
    const bankOkPur = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-24',
      lines: [{ productId: fx.productBId, qty: 1_000, unitPriceMinor: 10_000 }],
      payments: [{ accountCode: `BANK:${fx.bankAccountId}`, amountMinor: 10_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(bankOkPur.status).toBe(201);

    // Start cash session for 2026-11-24 -> CASH purchase succeeds!
    const startCash = await apiJson<{ data: { id: string } }>('POST', '/api/v1/money/day/start', fx.token, {
      businessDate: '2026-11-24',
      openingAmountMinor: 500_000,
      counterpartAccountCode: 'OWNER_CAPITAL',
    }, { 'Idempotency-Key': generateUlid() });
    expect(startCash.status).toBe(201);
    const cashSessionId = startCash.json.data.id;

    const cashPurRes = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-24',
      lines: [{ productId: fx.productBId, qty: 2_000, unitPriceMinor: 12_000 }],
      payments: [{ accountCode: 'CASH:MAIN', amountMinor: 24_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(cashPurRes.status).toBe(201);
    const cashPur = decodePurchase(cashPurRes.json).data;

    // Close cash session -> voiding cashPur on closed date 2026-11-24 -> 409!
    const closeCash = await apiJson('POST', `/api/v1/money/day/${cashSessionId}/close`, fx.token, {
      countedClosingMinor: 476_000,
    }, { 'Idempotency-Key': generateUlid() });
    expect(closeCash.status).toBe(200);

    expect(
      (
        await apiJson('POST', `/api/v1/purchases/${cashPur.id}/void`, fx.token, {
          expectedVersion: 1,
          reason: 'Closed drawer block',
        })
      ).status,
    ).toBe(409);

    // Reopen cash session -> voiding cashPur succeeds, reverses stock/lot/GL, increments version!
    expect(
      (
        await apiJson('POST', `/api/v1/money/day/${cashSessionId}/reopen`, fx.token, {
          reason: 'Correction needed',
        }, { 'Idempotency-Key': generateUlid() })
      ).status,
    ).toBe(200);

    // Wrong version -> 409; correct version=1 -> 200 VOIDED
    expect(
      (
        await apiJson('POST', `/api/v1/purchases/${cashPur.id}/void`, fx.token, {
          expectedVersion: 99,
          reason: 'Stale',
        })
      ).status,
    ).toBe(409);

    const voidOk = await apiJson('POST', `/api/v1/purchases/${cashPur.id}/void`, fx.token, {
      expectedVersion: 1,
      reason: 'Wrong bill posted',
    });
    expect(voidOk.status).toBe(200);
    const voidedPur = decodePurchase(voidOk.json).data;
    expect(voidedPur.status).toBe('VOIDED');
    expect(voidedPur.version).toBe(2);
    expect(voidedPur.dueMinor).toBe(0);

    // Second void -> 409 ALREADY_VOIDED; returnable/return/landed-cost/supplier-pay on voided -> 409!
    expect(
      (await apiJson('POST', `/api/v1/purchases/${cashPur.id}/void`, fx.token, { expectedVersion: 2, reason: 'Again' })).status,
    ).toBe(409);
    expect((await apiJson('GET', `/api/v1/purchase-returns/returnable/${cashPur.id}`, fx.token)).status).toBe(409);
    expect(
      (
        await apiJson('POST', `/api/v1/purchases/${cashPur.id}/landed-costs`, fx.token, {
          category: 'OTHER',
          method: 'BY_QTY',
          amountMinor: 1000,
        }, { 'Idempotency-Key': generateUlid() })
      ).status,
    ).toBe(409);
    expect(
      (
        await apiJson('POST', '/api/v1/suppliers/payments', fx.token, {
          supplierPartyId: fx.supplierId,
          accountCode: `BANK:${fx.bankAccountId}`,
          amountMinor: 1000,
          purchaseId: cashPur.id,
          businessDate: '2026-11-24',
        }, { 'Idempotency-Key': generateUlid() })
      ).status,
    ).toBe(409);

    await assertTrialBalanceZero(fx.tenantId);
  });

  it('6. RBAC, inventory.cost.view redaction (list, detail, create, replay, void), anti-oracle 403, two-tenant physical isolation, real transactionSync rollback, and v7 -> v8 migration under PRAGMA foreign_keys = ON', async () => {
    const fxA = await setupBaseFixture('Tenant A Purchases');
    const fxB = await setupBaseFixture('Tenant B Purchases');

    // Staff 1: purchase.bill.view + purchase.bill.create + party.supplier.view + cash.account.view, NO inventory.cost.view, NO bank.account.view!
    const noCostStaff = await createCustomStaff(
      fxA.token,
      'Receiving Clerk',
      ['purchase.bill.view', 'purchase.bill.create', 'party.supplier.view', 'cash.account.view'],
      'Clerk NoCost',
    );

    // Staff 2: zero purchase permissions
    const noPermStaff = await createCustomStaff(
      fxA.token,
      'Catalog Only',
      ['catalog.product.view'],
      'Catalog Only',
    );

    // Denied routes for noPermStaff -> 403
    expect((await apiJson('GET', '/api/v1/purchases', noPermStaff.accessToken)).status).toBe(403);
    expect((await apiJson('GET', '/api/v1/purchases/drafts', noPermStaff.accessToken)).status).toBe(403);
    expect((await apiJson('GET', '/api/v1/purchase-returns', noPermStaff.accessToken)).status).toBe(403);
    expect((await apiJson('GET', `/api/v1/purchase-returns/returnable/${generateUlid()}`, noPermStaff.accessToken)).status).toBe(403);
    expect((await apiJson('POST', '/api/v1/purchases', noPermStaff.accessToken, {
      supplierPartyId: fxA.supplierId,
      lines: [{ productId: fxA.productBId, qty: 1000, unitPriceMinor: 1000 }],
    }, { 'Idempotency-Key': generateUlid() })).status).toBe(403);

    // noCostStaff cannot post a BANK-paid purchase -> 403 (account-type visibility!)
    expect(
      (
        await apiJson('POST', '/api/v1/purchases', noCostStaff.accessToken, {
          supplierPartyId: fxA.supplierId,
          lines: [{ productId: fxA.productBId, qty: 1000, unitPriceMinor: 5000 }],
          payments: [{ accountCode: `BANK:${fxA.bankAccountId}`, amountMinor: 5000 }],
        }, { 'Idempotency-Key': generateUlid() })
      ).status,
    ).toBe(403);

    // Owner creates a BANK-paid purchase
    const ownerBankPur = await apiJson('POST', '/api/v1/purchases', fxA.token, {
      supplierPartyId: fxA.supplierId,
      businessDate: '2026-11-25',
      lines: [{ productId: fxA.productBId, qty: 2000, unitPriceMinor: 10_000 }],
      payments: [{ accountCode: `BANK:${fxA.bankAccountId}`, amountMinor: 20_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(ownerBankPur.status).toBe(201);
    const bankPurId = decodePurchase(ownerBankPur.json).data.id;

    // Anti-oracle on void: noCostStaff lacks bank.account.view -> gets 403 for BOTH bankPurId AND a random non-existent ULID!
    expect(
      (
        await apiJson('POST', `/api/v1/purchases/${bankPurId}/void`, noCostStaff.accessToken, {
          expectedVersion: 1,
          reason: 'Try bank void',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiJson('POST', `/api/v1/purchases/${generateUlid()}/void`, noCostStaff.accessToken, {
          expectedVersion: 1,
          reason: 'Anti-oracle probe',
        })
      ).status,
    ).toBe(403);

    // noCostStaff creates a CASH-paid purchase -> response MUST be cost-redacted AND pass strict decodePurchase!
    const clerkOp = generateUlid();
    const clerkBody = {
      supplierPartyId: fxA.supplierId,
      businessDate: '2026-11-25',
      lines: [{ productId: fxA.productBId, qty: 1000, unitPriceMinor: 10_000 }],
      payments: [{ accountCode: 'CASH:MAIN', amountMinor: 10_000 }],
    };
    const clerkCreate = await apiJson('POST', '/api/v1/purchases', noCostStaff.accessToken, clerkBody, {
      'Idempotency-Key': clerkOp,
    });
    expect(clerkCreate.status).toBe(201);
    const clerkPur = decodePurchase(clerkCreate.json).data;
    expect('grandTotalMinor' in clerkPur).toBe(false);
    expect('payments' in clerkPur).toBe(false);
    expect('unitPriceMinor' in clerkPur.lines[0]).toBe(false);

    // Replay by noCostStaff is STILL redacted!
    const clerkReplay = await apiJson('POST', '/api/v1/purchases', noCostStaff.accessToken, clerkBody, {
      'Idempotency-Key': clerkOp,
    });
    expect(clerkReplay.status).toBe(201);
    expect('grandTotalMinor' in decodePurchase(clerkReplay.json).data).toBe(false);

    // List & Detail by noCostStaff are strictly redacted and decode cleanly!
    const clerkList = decodePurchaseList((await apiJson('GET', '/api/v1/purchases', noCostStaff.accessToken)).json);
    expect(clerkList.data.length).toBe(2);
    expect('grandTotalMinor' in clerkList.data[0]).toBe(false);
    expect('periodTotalMinor' in clerkList.summary).toBe(false);

    const clerkDetail = decodePurchase(
      (await apiJson('GET', `/api/v1/purchases/${clerkPur.id}`, noCostStaff.accessToken)).json,
    ).data;
    expect('itemsTotalMinor' in clerkDetail).toBe(false);

    // Void by noCostStaff returns redacted VOIDED purchase!
    const clerkVoid = await apiJson('POST', `/api/v1/purchases/${clerkPur.id}/void`, noCostStaff.accessToken, {
      expectedVersion: 1,
      reason: 'Clerk void',
    });
    expect(clerkVoid.status).toBe(200);
    const clerkVoided = decodePurchase(clerkVoid.json).data;
    expect(clerkVoided.status).toBe('VOIDED');
    expect('grandTotalMinor' in clerkVoided).toBe(false);

    // Two-tenant physical isolation: Tenant B cannot see Tenant A's purchases, drafts, or returns!
    expect((await apiJson('GET', `/api/v1/purchases/${bankPurId}`, fxB.token)).status).toBe(404);
    expect(decodePurchaseList((await apiJson('GET', '/api/v1/purchases', fxB.token)).json).data.length).toBe(0);
    expect((await apiJson('GET', `/api/v1/purchase-returns/returnable/${bankPurId}`, fxB.token)).status).toBe(404);

    // Real mid-transaction transactionSync rollback proof (failAfterJournal: true -> zero partial rows!)
    const stubA = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(fxA.tenantId));
    const beforeCounts = await runInDurableObject(stubA, async (_inst: TenantDO, state) => ({
      purchases: state.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM purchases').one().c,
      lots: state.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM stock_lots').one().c,
      journals: state.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM journal_entries').one().c,
      audits: state.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM audit_events').one().c,
      poSeq: state.storage.sql.exec<{ value: string }>("SELECT value FROM tenant_meta WHERE key = 'po_seq'").one().value,
      stock: state.storage.sql
        .exec<{ stock_qty_milli: number }>('SELECT stock_qty_milli FROM products WHERE id = ?', fxA.productBId)
        .one().stock_qty_milli,
    }));

    const failedRpc = await stubA.postPurchase(
      fxA.tenantId,
      fxA.userId,
      generateUlid(),
      {
        supplierPartyId: fxA.supplierId,
        lines: [{ productId: fxA.productBId, qty: 5_000, unitPriceMinor: 10_000 }],
        payments: [{ accountCode: 'CASH:MAIN', amountMinor: 50_000 }],
      },
      { failAfterJournal: true },
    );
    expect(failedRpc.ok).toBe(false);

    const afterCounts = await runInDurableObject(stubA, async (_inst: TenantDO, state) => ({
      purchases: state.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM purchases').one().c,
      lots: state.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM stock_lots').one().c,
      journals: state.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM journal_entries').one().c,
      audits: state.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM audit_events').one().c,
      poSeq: state.storage.sql.exec<{ value: string }>("SELECT value FROM tenant_meta WHERE key = 'po_seq'").one().value,
      stock: state.storage.sql
        .exec<{ stock_qty_milli: number }>('SELECT stock_qty_milli FROM products WHERE id = ?', fxA.productBId)
        .one().stock_qty_milli,
    }));
    expect(afterCounts).toEqual(beforeCounts);

    // Disposable v1..v7 -> v8 schema migration test under PRAGMA foreign_keys = ON
    const migTenantId = generateUlid();
    const migStub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(migTenantId));
    await runInDurableObject(migStub, async (_inst: TenantDO, state) => {
      const sql = state.storage.sql;
      sql.exec('PRAGMA foreign_keys = OFF');
      const tables = sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .toArray();
      for (const t of tables) sql.exec(`DROP TABLE IF EXISTS "${t.name}"`);
      sql.exec('PRAGMA foreign_keys = ON');

      for (const m of TENANT_MIGRATIONS.filter((x) => x.version <= 7)) {
        for (const stmt of m.statements) sql.exec(stmt);
      }
      const m8 = TENANT_MIGRATIONS.find((x) => x.version === 8)!;
      for (const stmt of m8.statements) sql.exec(stmt);

      const fkErrors = sql.exec('PRAGMA foreign_key_check').toArray();
      expect(fkErrors).toEqual([]);
      const poSeq = sql.exec<{ value: string }>("SELECT value FROM tenant_meta WHERE key = 'po_seq'").one().value;
      const prSeq = sql.exec<{ value: string }>("SELECT value FROM tenant_meta WHERE key = 'pr_seq'").one().value;
      expect(poSeq).toBe('0');
      expect(prSeq).toBe('0');
    });

    await assertTrialBalanceZero(fxA.tenantId);
  });

  it('7. Direct domain validation branch coverage parity in workerd (purchaseValidation.ts)', () => {
    const id1 = generateUlid();
    const id2 = generateUlid();

    // Draft query & payloads
    expect(validatePurchaseDraftListQuery({ state: 'active' }).state).toBe('active');
    expect(validatePurchaseDraftListQuery({ state: 'deleted' }).state).toBe('deleted');
    expect(() => validatePurchaseDraftListQuery({ state: 'invalid' })).toThrow();

    expect(() => validatePurchaseDraftCreateInput(null)).toThrow();
    expect(() => validatePurchaseDraftCreateInput({ extra: 1 })).toThrow();
    expect(() =>
      validatePurchaseDraftCreateInput({
        label: 123,
        supplierName: null,
        itemCount: 0,
        grandTotalMinor: 0,
        cart: {},
        operationId: id1,
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseDraftCreateInput({
        label: 'Valid',
        supplierName: 123,
        itemCount: 0,
        grandTotalMinor: 0,
        cart: {},
        operationId: id1,
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseDraftCreateInput({
        label: 'Valid',
        supplierName: ' Space ',
        itemCount: 0,
        grandTotalMinor: 0,
        cart: {},
        operationId: id1,
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseDraftCreateInput({
        label: 'Valid',
        supplierName: null,
        itemCount: 0,
        grandTotalMinor: 0,
        cart: [],
        operationId: id1,
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseDraftCreateInput({
        label: 'Valid',
        supplierName: null,
        itemCount: 0,
        grandTotalMinor: 0,
        cart: { n: Number.POSITIVE_INFINITY },
        operationId: id1,
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseDraftCreateInput({
        label: 'Valid',
        supplierName: null,
        itemCount: 0,
        grandTotalMinor: 0,
        cart: { img: 'data:text/html,boom' },
        operationId: id1,
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseDraftCreateInput({
        label: 'Valid',
        supplierName: null,
        itemCount: 0,
        grandTotalMinor: 0,
        cart: JSON.parse('{"constructor":{}}'),
        operationId: id1,
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseDraftCreateInput({
        label: 'Valid',
        supplierName: null,
        itemCount: 0,
        grandTotalMinor: 0,
        cart: { big: 'a'.repeat(120_005) },
        operationId: id1,
      }),
    ).toThrow();
    // Deep cart & cyclic cart
    let deep: Record<string, unknown> = { ok: true };
    for (let i = 0; i < 45; i += 1) deep = { child: deep };
    expect(() =>
      validatePurchaseDraftCreateInput({
        label: 'Deep',
        supplierName: null,
        itemCount: 0,
        grandTotalMinor: 0,
        cart: deep,
        operationId: id1,
      }),
    ).toThrow();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() =>
      validatePurchaseDraftCreateInput({
        label: 'Cyclic',
        supplierName: null,
        itemCount: 0,
        grandTotalMinor: 0,
        cart: cyclic,
        operationId: id1,
      }),
    ).toThrow();

    expect(
      validatePurchaseDraftUpdateInput({
        label: 'Upd',
        supplierName: null,
        itemCount: 1,
        grandTotalMinor: 100,
        cart: { arr: [1, true, null, 'ok'] },
        expectedVersion: 1,
      }).expectedVersion,
    ).toBe(1);
    expect(validateDraftVersionInput({ expectedVersion: 2 }).expectedVersion).toBe(2);

    // Purchase list query branches
    expect(validatePurchaseListQuery({ search: '   ', settlement: 'ALL', limit: '25' }).search).toBeNull();
    expect(() => validatePurchaseListQuery({ search: 'x'.repeat(81) })).toThrow();
    expect(() => validatePurchaseListQuery({ fromDate: '2026-12-01', toDate: '2026-11-01' })).toThrow();
    expect(() => validatePurchaseListQuery({ toDate: '2026-02-30' })).toThrow();
    expect(() => validatePurchaseListQuery({ settlement: 'BAD' })).toThrow();
    expect(() => validatePurchaseListQuery({ limit: '0' })).toThrow();
    expect(() => validatePurchaseListQuery({ limit: 'NaN' })).toThrow();

    // Purchase create branches
    expect(() =>
      validatePurchaseCreateInput({
        supplierPartyId: id1,
        lines: [],
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseCreateInput({
        supplierPartyId: id1,
        supplierBillRef: 123,
        lines: [{ productId: id2, qty: 1000, unitPriceMinor: 100 }],
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseCreateInput({
        supplierPartyId: id1,
        notes: 'x'.repeat(1001),
        lines: [{ productId: id2, qty: 1000, unitPriceMinor: 100 }],
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseCreateInput({
        supplierPartyId: id1,
        lines: [{ productId: id2, qty: MAX_QTY_MILLI + 1, unitPriceMinor: 100 }],
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseCreateInput({
        supplierPartyId: id1,
        lines: [{ productId: id2, qty: 1000, unitPriceMinor: 100 }],
        landedCosts: 'bad',
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseCreateInput({
        supplierPartyId: id1,
        lines: [{ productId: id2, qty: 1000, unitPriceMinor: 100 }],
        landedCosts: [{ category: 'BAD', method: 'BY_VALUE', amountMinor: 100 }],
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseCreateInput({
        supplierPartyId: id1,
        lines: [{ productId: id2, qty: 1000, unitPriceMinor: 100 }],
        landedCosts: [{ category: 'OTHER', method: 'BAD', amountMinor: 100 }],
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseCreateInput({
        supplierPartyId: id1,
        lines: [{ productId: id2, qty: 1000, unitPriceMinor: 100 }],
        landedCosts: [{ category: 'OTHER', method: 'BY_VALUE', amountMinor: 100, allocations: [] }],
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseCreateInput({
        supplierPartyId: id1,
        lines: [{ productId: id2, qty: 1000, unitPriceMinor: 100 }],
        landedCosts: [{ category: 'OTHER', method: 'MANUAL', amountMinor: 100, allocations: [] }],
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseCreateInput({
        supplierPartyId: id1,
        lines: [
          { productId: id2, qty: 1000, unitPriceMinor: 100 },
          { productId: id2, qty: 1000, unitPriceMinor: 100 },
        ],
        landedCosts: [
          {
            category: 'OTHER',
            method: 'MANUAL',
            amountMinor: 100,
            allocations: [
              { lineIndex: 0, amountMinor: 50 },
              { lineIndex: 0, amountMinor: 50 },
            ],
          },
        ],
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseCreateInput({
        supplierPartyId: id1,
        lines: [{ productId: id2, qty: 1000, unitPriceMinor: 100 }],
        landedCosts: [
          {
            category: 'OTHER',
            method: 'MANUAL',
            amountMinor: 100,
            allocations: [{ lineIndex: 0, amountMinor: 50 }],
          },
        ],
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseCreateInput({
        supplierPartyId: id1,
        lines: [{ productId: id2, qty: 1000, unitPriceMinor: 100 }],
        payments: 'bad',
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseCreateInput({
        supplierPartyId: id1,
        lines: [{ productId: id2, qty: 1000, unitPriceMinor: 100 }],
        payments: [{ accountCode: `LOAN:${id1}`, amountMinor: 100 }],
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseCreateInput({
        supplierPartyId: id1,
        lines: [{ productId: id2, qty: 1000, unitPriceMinor: 100 }],
        paidMinor: 0,
        paidAccountCode: 'CASH:MAIN',
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseCreateInput({
        supplierPartyId: id1,
        lines: [{ productId: id2, qty: 1000, unitPriceMinor: 100 }],
        payments: [{ accountCode: 'CASH:MAIN', amountMinor: 100 }],
        paidMinor: 100,
      }),
    ).toThrow();

    // Add landed cost, void, and return validators
    expect(() => validateAddLandedCostInput({ category: 'BAD', method: 'BY_QTY', amountMinor: 100 })).toThrow();
    expect(() => validateAddLandedCostInput({ category: 'OTHER', method: 'BAD', amountMinor: 100 })).toThrow();
    expect(() =>
      validateAddLandedCostInput({ category: 'OTHER', method: 'BY_QTY', amountMinor: 100, allocations: [] }),
    ).toThrow();
    expect(() => validateAddLandedCostInput({ category: 'OTHER', method: 'MANUAL', amountMinor: 100 })).toThrow();
    expect(() =>
      validateAddLandedCostInput({
        category: 'OTHER',
        method: 'MANUAL',
        amountMinor: 100,
        allocations: [
          { purchaseLineId: id1, amountMinor: 50 },
          { purchaseLineId: id1, amountMinor: 50 },
        ],
      }),
    ).toThrow();
    expect(() =>
      validateAddLandedCostInput({
        category: 'OTHER',
        method: 'MANUAL',
        amountMinor: 100,
        allocations: [{ purchaseLineId: id1, amountMinor: 50 }],
      }),
    ).toThrow();

    expect(() => validatePurchaseVoidInput({ expectedVersion: 1, reason: 123 })).toThrow();
    expect(() => validatePurchaseVoidInput({ expectedVersion: 1, reason: '' })).toThrow();
    expect(validatePurchaseReturnListQuery({ limit: '50' }).limit).toBe(50);
    expect(() => validatePurchaseReturnListQuery({ limit: '101' })).toThrow();
    expect(() => validatePurchaseReturnListQuery({ limit: 'x' })).toThrow();

    expect(() =>
      validatePurchaseReturnCreateInput({
        purchaseId: id1,
        reason: 'BAD',
        lines: [{ purchaseLineId: id2, qty: 1000 }],
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseReturnCreateInput({
        purchaseId: id1,
        reason: 'OTHER',
        receivedMinor: 0,
        receiptAccountCode: 'CASH:MAIN',
        lines: [{ purchaseLineId: id2, qty: 1000 }],
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseReturnCreateInput({
        purchaseId: id1,
        reason: 'OTHER',
        lines: [],
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseReturnCreateInput({
        purchaseId: id1,
        reason: 'OTHER',
        lines: [
          { purchaseLineId: id2, qty: 1000 },
          { purchaseLineId: id2, qty: 1000 },
        ],
      }),
    ).toThrow();
    expect(() =>
      validatePurchaseReturnCreateInput({
        purchaseId: id1,
        reason: 'OTHER',
        receivedMinor: MAX_MONEY_MINOR + 1,
        receiptAccountCode: 'CASH:MAIN',
        lines: [{ purchaseLineId: id2, qty: 1000 }],
      }),
    ).toThrow();
  });

  it('8. Adversarial hardening regressions (P0-1 deficit void with subsequent open lot, P1-1 cost.view on drafts/returns, P1-2 account-type redaction on detail/returns, P1-3 GL AP clamp after unallocated payment, P2-1 final-lot cost plug, plus store edge guards)', async () => {
    const fx = await setupBaseFixture('Hardening Regressions Co');

    // --- P0-1: Deficit-netted purchase CANNOT be voided while a subsequent open lot exists; CAN be voided if alone ---
    expect(
      (await apiJson('POST', '/api/v1/settings/value', fx.token, { key: 'allow_negative_stock', value: 'on' })).status,
    ).toBe(200);
    // Sell 5 pcs from 0 stock -> stock = -5,000
    expect(
      (
        await apiJson('POST', '/api/v1/sales', fx.token, {
          partyId: fx.customerId,
          businessDate: '2026-11-20',
          lines: [{ productId: fx.productBId, qtyMilli: 5_000, unitPriceMinor: 10_000 }],
          payments: [{ accountCode: 'CASH:MAIN', amountMinor: 50_000 }],
        }, { 'Idempotency-Key': generateUlid() })
      ).status,
    ).toBe(201);

    // P1 buys 10 pcs -> deficitSettled = 5,000, lot1 remaining = 5,000, stock = +5,000
    const p1Res = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-21',
      lines: [{ productId: fx.productBId, qty: 10_000, unitPriceMinor: 8_000 }],
      payments: [{ accountCode: `BANK:${fx.bankAccountId}`, amountMinor: 80_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(p1Res.status).toBe(201);
    const p1 = decodePurchase(p1Res.json).data;

    // P2 buys 3 pcs -> lot2 remaining = 3,000, stock = +8,000
    const p2Res = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-21',
      lines: [{ productId: fx.productBId, qty: 3_000, unitPriceMinor: 8_000 }],
      payments: [{ accountCode: `BANK:${fx.bankAccountId}`, amountMinor: 24_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(p2Res.status).toBe(201);
    const p2 = decodePurchase(p2Res.json).data;

    // Voiding P1 while P2's open lot exists MUST fail with 409 PURCHASE_LOT_CONSUMED!
    const blockedDeficitVoid = await apiJson('POST', `/api/v1/purchases/${p1.id}/void`, fx.token, {
      expectedVersion: 1,
      reason: 'Would corrupt stock vs open lots invariant',
    });
    expect(blockedDeficitVoid.status).toBe(409);

    // Void P2 first, then P1 CAN be voided cleanly -> stock back to -5,000 and open lots = 0!
    expect(
      (await apiJson('POST', `/api/v1/purchases/${p2.id}/void`, fx.token, { expectedVersion: 1, reason: 'Void P2' })).status,
    ).toBe(200);
    expect(
      (await apiJson('POST', `/api/v1/purchases/${p1.id}/void`, fx.token, { expectedVersion: 1, reason: 'Void P1' })).status,
    ).toBe(200);

    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(fx.tenantId));
    await runInDurableObject(stub, async (_inst: TenantDO, state) => {
      const stock = state.storage.sql
        .exec<{ stock_qty_milli: number }>('SELECT stock_qty_milli FROM products WHERE id = ?', fx.productBId)
        .one().stock_qty_milli;
      const openSum = state.storage.sql
        .exec<{ s: number }>(
          "SELECT COALESCE(SUM(qty_remaining_milli), 0) AS s FROM stock_lots WHERE product_id = ? AND owner_type = 'OWNED' AND status = 'OPEN'",
          fx.productBId,
        )
        .one().s;
      expect(stock).toBe(-5_000);
      expect(openSum).toBe(0);
    });

    // --- P1-1 & P1-2: Strict inventory.cost.view on drafts/returns + money-account redaction on detail/returns ---
    const noCostBuyer = await createCustomStaff(
      fx.token,
      'NoCost Buyer',
      ['purchase.bill.view', 'purchase.bill.create', 'purchase.return.create', 'party.supplier.view', 'cash.account.view'],
      'NoCost Buyer',
    );
    const storekeeperNoMoney = await createCustomStaff(
      fx.token,
      'Storekeeper NoMoney',
      ['purchase.bill.view', 'purchase.bill.create', 'purchase.return.create', 'inventory.cost.view', 'party.supplier.view'],
      'Storekeeper NoMoney',
    );

    // Owner creates a draft, a split CASH+BANK purchase, and a CASH-refunded purchase return
    const ownerDraft = await apiJson<{ data: { id: string } }>('POST', '/api/v1/purchases/drafts', fx.token, {
      label: 'Costly Draft',
      supplierName: 'Rahim Wholesale Supply',
      itemCount: 1,
      grandTotalMinor: 50_000,
      cart: { unitPriceMinor: 50_000 },
      operationId: generateUlid(),
    });
    expect(ownerDraft.status).toBe(201);
    const ownerDraftId = ownerDraft.json.data.id;

    // P1-1: User WITHOUT inventory.cost.view gets 403 on ALL draft endpoints AND ALL purchase-return endpoints!
    expect((await apiJson('GET', '/api/v1/purchases/drafts', noCostBuyer.accessToken)).status).toBe(403);
    expect((await apiJson('GET', `/api/v1/purchases/drafts/${ownerDraftId}`, noCostBuyer.accessToken)).status).toBe(403);
    expect(
      (
        await apiJson('POST', '/api/v1/purchases/drafts', noCostBuyer.accessToken, {
          label: 'Blocked',
          supplierName: null,
          itemCount: 0,
          grandTotalMinor: 0,
          cart: {},
          operationId: generateUlid(),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiJson('PUT', `/api/v1/purchases/drafts/${ownerDraftId}`, noCostBuyer.accessToken, {
          label: 'Blocked',
          supplierName: null,
          itemCount: 0,
          grandTotalMinor: 0,
          cart: {},
          expectedVersion: 1,
        })
      ).status,
    ).toBe(403);
    expect(
      (await apiJson('DELETE', `/api/v1/purchases/drafts/${ownerDraftId}`, noCostBuyer.accessToken, { expectedVersion: 1 })).status,
    ).toBe(403);
    expect(
      (await apiJson('POST', `/api/v1/purchases/drafts/${ownerDraftId}/restore`, noCostBuyer.accessToken, { expectedVersion: 1 })).status,
    ).toBe(403);
    expect((await apiJson('GET', '/api/v1/purchase-returns', noCostBuyer.accessToken)).status).toBe(403);

    // Owner creates split-paid purchase P3 (BANK + CASH) on Product A (stock 0 -> 3,000)
    const p3Res = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-22',
      lines: [{ productId: fx.productAId, qty: 3_000, unitPriceMinor: 333, expiryDate: '2027-08-01' }],
      payments: [
        { accountCode: `BANK:${fx.bankAccountId}`, amountMinor: 400 },
        { accountCode: 'CASH:MAIN', amountMinor: 300 },
      ],
    }, { 'Idempotency-Key': generateUlid() });
    expect(p3Res.status).toBe(201);
    const p3 = decodePurchase(p3Res.json).data;
    const p3LineId = (p3.lines[0] as { id: string }).id;

    // P1-1: noCostBuyer cannot read returnable or post purchase return -> 403
    expect((await apiJson('GET', `/api/v1/purchase-returns/returnable/${p3.id}`, noCostBuyer.accessToken)).status).toBe(403);
    expect(
      (
        await apiJson('POST', '/api/v1/purchase-returns', noCostBuyer.accessToken, {
          purchaseId: p3.id,
          reason: 'DAMAGED',
          lines: [{ purchaseLineId: p3LineId, qty: 1_000 }],
        }, { 'Idempotency-Key': generateUlid() })
      ).status,
    ).toBe(403);

    // P1-2: storekeeperNoMoney HAS inventory.cost.view, NO cash/bank view -> sees costs, but paidAccountCode/Name=null and payments=[]!
    const skDetail = decodePurchase(
      (await apiJson('GET', `/api/v1/purchases/${p3.id}`, storekeeperNoMoney.accessToken)).json,
    ).data;
    expect(skDetail.grandTotalMinor).toBe(999);
    expect(skDetail.paidAccountCode).toBeNull();
    expect(skDetail.paidAccountName).toBeNull();
    expect((skDetail.payments as unknown[]).length).toBe(0);

    // Cash-only staff WITH inventory.cost.view sees ONLY the CASH payment (not BANK)!
    const cashOnlyCost = await createCustomStaff(
      fx.token,
      'CashOnly Cost',
      ['purchase.bill.view', 'inventory.cost.view', 'cash.account.view'],
      'CashOnly Cost',
    );
    const cashDetail = decodePurchase(
      (await apiJson('GET', `/api/v1/purchases/${p3.id}`, cashOnlyCost.accessToken)).json,
    ).data;
    expect(cashDetail.paidAccountCode).toBeNull(); // primary was BANK -> redacted!
    expect((cashDetail.payments as Array<{ amountMinor: number }>)).toHaveLength(1);
    expect((cashDetail.payments as Array<{ amountMinor: number }>)[0].amountMinor).toBe(300);

    // --- P2-1: Final-lot cost plug across 3 partial returns (zero +/-1 poisha residue in GL INVENTORY!) ---
    // P4: 3 Pieces of Product A @ 1,000 total (unitPriceMinor 333 * 3 = 999? Use 3 Pieces total 1000 via 1000/3: buy 3000 milli @ 333 + landed cost 1 => 1000!)
    // Actually: 3 pcs (qty=3000) @ 334 = 1002 minor? Better: buy 3000 milli @ 333 = 999 + discount 0 + inline landed cost 1 = 1000 minor!
    // Wait: 1000 / 3 = 333.3333 -> actualUnitCostSubminor = 33,333. 3 partial returns of 1,000 each -> 333 + 333 + 334 = 1000 EXACT!
    const p4Res = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplier2Id,
      businessDate: '2026-11-23',
      lines: [{ productId: fx.productAId, qty: 3_000, unitPriceMinor: 333, expiryDate: '2027-09-01' }],
      landedCosts: [{ category: 'OTHER', method: 'BY_QTY', amountMinor: 1 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(p4Res.status).toBe(201);
    const p4 = decodePurchase(p4Res.json).data;
    const p4LineId = (p4.lines[0] as { id: string }).id;

    // P1-3: Pay supplier2 an unallocated counter payment of 1,000 minor (clearing GL AP to 0 while P4.due_minor stays 1,000!)
    const unallocPay = await apiJson('POST', '/api/v1/suppliers/payments', fx.token, {
      supplierPartyId: fx.supplier2Id,
      accountCode: 'CASH:MAIN',
      amountMinor: 1_000,
      businessDate: '2026-11-23',
    }, { 'Idempotency-Key': generateUlid() });
    expect(unallocPay.status).toBe(201);

    // Now return 1 pc x 3 against P4 (first return receives 100 in BANK to also test P1-2 return account redaction!)
    const r1 = await apiJson<{ data: { id: string } }>('POST', '/api/v1/purchase-returns', fx.token, {
      purchaseId: p4.id,
      businessDate: '2026-11-23',
      reason: 'DAMAGED',
      receivedMinor: 100,
      receiptAccountCode: `BANK:${fx.bankAccountId}`,
      lines: [{ purchaseLineId: p4LineId, qty: 1_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(r1.status).toBe(201);
    const r2 = await apiJson<{ data: { id: string } }>('POST', '/api/v1/purchase-returns', fx.token, {
      purchaseId: p4.id,
      businessDate: '2026-11-23',
      reason: 'WRONG_ITEM',
      lines: [{ purchaseLineId: p4LineId, qty: 1_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(r2.status).toBe(201);
    const r3 = await apiJson<{ data: { id: string } }>('POST', '/api/v1/purchase-returns', fx.token, {
      purchaseId: p4.id,
      businessDate: '2026-11-23',
      reason: 'CHANGED_MIND',
      lines: [{ purchaseLineId: p4LineId, qty: 1_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(r3.status).toBe(201);

    // Verify P1-2 redaction on purchase return history & detail for cashOnlyCost (cannot see BANK receiptAccountCode!)
    const redactedRetHist = decodePurchaseReturnHistory(
      (await apiJson('GET', '/api/v1/purchase-returns?limit=2', cashOnlyCost.accessToken)).json,
    );
    expect(redactedRetHist.returns.length).toBe(2);
    expect(redactedRetHist.nextCursor).toBeTruthy();
    const redactedRetPage2 = decodePurchaseReturnHistory(
      (await apiJson('GET', `/api/v1/purchase-returns?limit=2&cursor=${redactedRetHist.nextCursor}`, cashOnlyCost.accessToken)).json,
    );
    expect(redactedRetPage2.returns.length).toBe(1);
    expect(redactedRetPage2.returns[0].receiptAccountCode).toBeNull();
    expect(redactedRetPage2.returns[0].receiptAccountName).toBeNull();

    const redactedRetDetail = await apiJson<{ data: { receiptAccountCode: string | null; receiptAccountName: string | null } }>(
      'GET',
      `/api/v1/purchase-returns/${r1.json.data.id}`,
      cashOnlyCost.accessToken,
    );
    expect(redactedRetDetail.status).toBe(200);
    expect(redactedRetDetail.json.data.receiptAccountCode).toBeNull();
    expect(redactedRetDetail.json.data.receiptAccountName).toBeNull();

    // Verify P1-3 (supplier2 GL AP <= 0, NEVER positive!) AND P2-1 (total cost returned across 3 returns === EXACT 1,000!)
    await runInDurableObject(stub, async (_inst: TenantDO, state) => {
      const sup2Ap = state.storage.sql
        .exec<{ s: number }>(
          "SELECT COALESCE(SUM(amount_signed_minor), 0) AS s FROM journal_lines WHERE party_id = ? AND account_code = 'AP'",
          fx.supplier2Id,
        )
        .one().s;
      expect(sup2Ap).toBeLessThanOrEqual(0); // Never flips positive!
      const sup2Adv = state.storage.sql
        .exec<{ s: number }>(
          "SELECT COALESCE(SUM(amount_signed_minor), 0) AS s FROM journal_lines WHERE party_id = ? AND account_code = 'SUPPLIER_ADVANCE'",
          fx.supplier2Id,
        )
        .one().s;
      expect(sup2Adv).toBe(899); // 999 billed - 100 cash received = 899 credit -> all went to SUPPLIER_ADVANCE!
      const totalCostReturned = state.storage.sql
        .exec<{ s: number }>(
          'SELECT COALESCE(SUM(cost_minor), 0) AS s FROM purchase_return_lines WHERE purchase_line_id = ?',
          p4LineId,
        )
        .one().s;
      expect(totalCostReturned).toBe(1_000); // Exact 1,000 with final-lot plug (zero +/-1 residue!)
    });

    // --- Extra store guard & edge-case coverage ---
    // Zero-cost promotional purchase & zero-value return (nullable journal_entry_id path)
    const zeroPur = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-24',
      lines: [{ productId: fx.productAId, qty: 1_000, unitPriceMinor: 0, expiryDate: '2027-12-01' }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(zeroPur.status).toBe(201);
    const zp = decodePurchase(zeroPur.json).data;
    const zpLineId = (zp.lines[0] as { id: string }).id;
    const zeroRet = await apiJson('POST', '/api/v1/purchase-returns', fx.token, {
      purchaseId: zp.id,
      reason: 'OTHER',
      lines: [{ purchaseLineId: zpLineId, qty: 1_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(zeroRet.status).toBe(201);

    // Void blocked when added-later landed cost exists (Guard 3)
    const lcPur = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-24',
      lines: [{ productId: fx.productAId, qty: 2_000, unitPriceMinor: 5_000, expiryDate: '2027-12-01' }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(lcPur.status).toBe(201);
    const lcp = decodePurchase(lcPur.json).data;
    expect(
      (
        await apiJson('POST', `/api/v1/purchases/${lcp.id}/landed-costs`, fx.token, {
          category: 'LOADING',
          method: 'BY_QTY',
          amountMinor: 500,
        }, { 'Idempotency-Key': generateUlid() })
      ).status,
    ).toBe(201);
    expect(
      (await apiJson('POST', `/api/v1/purchases/${lcp.id}/void`, fx.token, { expectedVersion: 2, reason: 'Blocked' })).status,
    ).toBe(409);

    // Invalid IDs, missing records, non-supplier party, discount > itemsTotal, unknown purchaseLineId, invalid cursor
    expect((await apiJson('GET', '/api/v1/purchases/bad-id', fx.token)).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/purchases/bad-id/void', fx.token, { expectedVersion: 1, reason: 'x' })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/purchases/bad-id/landed-costs', fx.token, { category: 'OTHER', method: 'BY_QTY', amountMinor: 10 }, { 'Idempotency-Key': generateUlid() })).status).toBe(400);
    expect((await apiJson('POST', `/api/v1/purchases/${generateUlid()}/landed-costs`, fx.token, { category: 'OTHER', method: 'BY_QTY', amountMinor: 10 }, { 'Idempotency-Key': generateUlid() })).status).toBe(404);
    expect((await apiJson('POST', `/api/v1/purchases/${lcp.id}/landed-costs`, fx.token, { category: 'OTHER', method: 'MANUAL', amountMinor: 10, allocations: [{ purchaseLineId: generateUlid(), amountMinor: 10 }] }, { 'Idempotency-Key': generateUlid() })).status).toBe(400);
    expect((await apiJson('GET', '/api/v1/purchase-returns/returnable/bad-id', fx.token)).status).toBe(400);
    expect((await apiJson('GET', '/api/v1/purchase-returns/bad-id', fx.token)).status).toBe(400);
    expect((await apiJson('GET', `/api/v1/purchase-returns/${generateUlid()}`, fx.token)).status).toBe(404);
    expect((await apiJson('GET', `/api/v1/purchase-returns?cursor=${generateUlid()}`, fx.token)).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/purchases', fx.token, { supplierPartyId: fx.customerId, lines: [{ productId: fx.productAId, qty: 1000, unitPriceMinor: 100 }] }, { 'Idempotency-Key': generateUlid() })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/purchases', fx.token, { supplierPartyId: generateUlid(), lines: [{ productId: fx.productAId, qty: 1000, unitPriceMinor: 100 }] }, { 'Idempotency-Key': generateUlid() })).status).toBe(404);
    expect((await apiJson('POST', '/api/v1/purchases', fx.token, { supplierPartyId: fx.supplierId, discountMinor: 9999, lines: [{ productId: fx.productAId, qty: 1000, unitPriceMinor: 100 }] }, { 'Idempotency-Key': generateUlid() })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/purchases', fx.token, { supplierPartyId: fx.supplierId, lines: [{ productId: generateUlid(), qty: 1000, unitPriceMinor: 100 }] }, { 'Idempotency-Key': generateUlid() })).status).toBe(404);
    expect((await apiJson('POST', '/api/v1/purchases', fx.token, { supplierPartyId: fx.supplierId, lines: [{ productId: fx.productAId, qty: 1000, purchaseUnitId: generateUlid(), unitPriceMinor: 100 }] }, { 'Idempotency-Key': generateUlid() })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/purchase-returns', fx.token, { purchaseId: generateUlid(), reason: 'OTHER', lines: [{ purchaseLineId: p4LineId, qty: 1000 }] }, { 'Idempotency-Key': generateUlid() })).status).toBe(404);
    expect((await apiJson('POST', '/api/v1/purchase-returns', fx.token, { purchaseId: lcp.id, reason: 'OTHER', lines: [{ purchaseLineId: generateUlid(), qty: 1000 }] }, { 'Idempotency-Key': generateUlid() })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/purchase-returns', fx.token, { purchaseId: lcp.id, reason: 'OTHER', receivedMinor: 999_999, receiptAccountCode: 'CASH:MAIN', lines: [{ purchaseLineId: (lcp.lines[0] as { id: string }).id, qty: 1000 }] }, { 'Idempotency-Key': generateUlid() })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/purchase-returns', fx.token, { purchaseId: p4.id, reason: 'OTHER', lines: [{ purchaseLineId: p4LineId, qty: 1000 }] }, { 'Idempotency-Key': generateUlid() })).status).toBe(409);

    await assertTrialBalanceZero(fx.tenantId);
  });
});
