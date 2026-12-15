import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { generateUlid } from '../src/domain/ulid.ts';
import type { WorkerEnv } from '../src/env.ts';
import { TENANT_MIGRATIONS } from '../src/tenant/migrations.ts';
import type { TenantDO } from '../src/tenant/TenantDO.ts';
import {
  decodeAvailableSerialsEnvelope,
  decodeGlobalSearchEnvelope,
  decodePurchase,
  decodePurchaseSerialProgressEnvelope,
  decodeRecordPurchaseSerialsEnvelope,
  decodeReturnablePurchase,
  decodeReturnableSale,
  decodeSalesInvoiceDetail,
  decodeWarrantyClaimDetailEnvelope,
  decodeWarrantyClaimList,
  decodeWarrantyLookupEnvelope,
} from './liveFrontendDecoders.mjs';

const workerEnv = env as unknown as WorkerEnv;

let phoneSeq = 92000000;
function nextPhone(): string {
  phoneSeq += 1;
  return `018${String(phoneSeq).padStart(8, '0')}`;
}

interface SerialUnitShape {
  id: string;
  productId: string;
  serialNo: string;
  status: string;
  purchaseId: string | null;
  purchaseLineId: string | null;
  purchaseDate: string | null;
  saleId: string | null;
  saleLineId: string | null;
  saleDate: string | null;
  customerPartyId: string | null;
  customerWarrantyEnd: string | null;
  supplierWarrantyEnd: string | null;
  activeClaimId: string | null;
}

interface ClaimDetailShape {
  id: string;
  number: string;
  status: string;
  version: number;
  productId: string;
  productName: string;
  inventoryUnitId: string | null;
  serialNo: string | null;
  saleId: string | null;
  saleNumber: string | null;
  saleLineId: string | null;
  customerPartyId: string | null;
  customerName: string;
  customerPhone: string | null;
  claimDate: string;
  customerWarrantyEnd: string | null;
  supplierWarrantyEnd: string | null;
  customerWarrantyValid: boolean;
  supplierWarrantyValid: boolean;
  customerWarrantyLive: boolean;
  supplierWarrantyLive: boolean;
  issueDescription: string;
  handling: string;
  route: string;
  courierName: string | null;
  supplierPartyId: string | null;
  supplierName: string | null;
  supplierRef: string | null;
  expectedDate: string | null;
  loanerUnitId: string | null;
  loanerSerialNo: string | null;
  loanerReturnedAt: string | null;
  settlement: string | null;
  settlementNote: string | null;
  settledAt: string | null;
  replacementUnitId: string | null;
  replacementSerialNo: string | null;
  replacementCostMinor: number | null;
  replacementJournalEntryId: string | null;
  recoveryMinor: number;
  recoveryAccountCode: string | null;
  recoveryJournalEntryId: string | null;
  refundMinor: number;
  refundCreditMinor: number;
  refundAccountCode: string | null;
  refundJournalEntryId: string | null;
  nextStatuses: string[];
  events: Array<{
    id: string;
    eventType: string;
    fromStatus: string | null;
    toStatus: string | null;
    note: string | null;
    meta: Record<string, unknown>;
  }>;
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
  expect(roleRes.status, `create role ${displayName}: ${JSON.stringify(roleRes.json)}`).toBe(201);
  const phone = nextPhone();
  const password = 'StaffPassword#2026!';
  const userRes = await apiJson<{ data: { id: string } }>('POST', '/api/v1/users', ownerToken, {
    displayName,
    phone,
    password,
    roleId: roleRes.json.data.id,
  });
  expect(userRes.status, `create user ${displayName}: ${JSON.stringify(userRes.json)}`).toBe(201);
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

async function assertTrialBalanceBalanced(tenantId: string): Promise<void> {
  const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(tenantId));
  await runInDurableObject(stub, (_inst: TenantDO, state) => {
    const total = state.storage.sql
      .exec<{ s: number }>('SELECT COALESCE(SUM(amount_signed_minor), 0) AS s FROM journal_lines')
      .one().s;
    expect(total).toBe(0);
    const unbalanced = state.storage.sql
      .exec<{ entry_id: string; s: number }>(
        'SELECT entry_id, SUM(amount_signed_minor) AS s FROM journal_lines GROUP BY entry_id HAVING s != 0',
      )
      .toArray();
    expect(unbalanced).toHaveLength(0);
  });
}

async function seedShop(businessName: string): Promise<{
  tenantId: string;
  userId: string;
  token: string;
  password: string;
  businessDate: string;
  baseUnitId: string;
  serialProductId: string;
  nonSerialProductId: string;
  otherSerialProductId: string;
  supplierId: string;
  customerId: string;
  customerPhone: string;
  bankAccountId: string;
}> {
  const owner = await signupOwner(businessName);
  const dayRes = await apiJson<{ businessDate: string }>('GET', '/api/v1/money/day', owner.token);
  expect(dayRes.status).toBe(200);
  const businessDate = dayRes.json.businessDate;

  const uPcs = await apiJson('POST', '/api/v1/catalog/units', owner.token, { name: 'Pcs7C' });
  expect(uPcs.status).toBe(201);
  const catRes = await apiJson<{ data: { units: Array<{ id: string; name: string }> } }>(
    'GET',
    '/api/v1/catalog',
    owner.token,
  );
  const baseUnitId = catRes.json.data.units.find((u) => u.name === 'Pcs7C')?.id ?? '';
  expect(baseUnitId).toBeTruthy();

  const createProd = async (opts: {
    name: string;
    sku: string;
    tracksSerial: boolean;
    sellingPriceMinor: number;
    purchasePriceMinor: number;
    warrantyMonths: number | null;
    supplierWarrantyMonths: number | null;
  }) => {
    const res = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/products/rich',
      owner.token,
      {
        name: opts.name,
        nameBn: opts.name,
        productType: 'STANDARD',
        sku: opts.sku,
        barcode: null,
        description: null,
        baseUnitId,
        brandId: null,
        categoryId: null,
        sellingPriceMinor: opts.sellingPriceMinor,
        purchasePriceMinor: opts.purchasePriceMinor,
        minStockQty: 0,
        defaultDiscountType: null,
        defaultDiscountValue: null,
        offerEnabled: false,
        offerPriceMinor: null,
        offerStartDate: null,
        offerEndDate: null,
        tracksExpiry: false,
        tracksSerial: opts.tracksSerial,
        conversionUnitId: null,
        conversionFactorQty: null,
        usualSupplierId: null,
        minOrderQty: null,
        warrantyMonths: opts.warrantyMonths,
        supplierWarrantyMonths: opts.supplierWarrantyMonths,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(res.status, `product ${opts.sku}: ${JSON.stringify(res.json)}`).toBe(201);
    return res.json.data.id;
  };

  const serialProductId = await createProd({
    name: 'Walton Fridge 210L ওয়ালটন',
    sku: 'WAL-FR-210',
    tracksSerial: true,
    sellingPriceMinor: 3_500_000, // 35,000 BDT
    purchasePriceMinor: 2_800_000,
    warrantyMonths: 12,
    supplierWarrantyMonths: 24,
  });

  const nonSerialProductId = await createProd({
    name: 'Stabilizer 1000VA',
    sku: 'STB-1000',
    tracksSerial: false,
    sellingPriceMinor: 400_000, // 4,000 BDT
    purchasePriceMinor: 250_000,
    warrantyMonths: 6,
    supplierWarrantyMonths: 12,
  });

  const otherSerialProductId = await createProd({
    name: 'AC Compressor Unit',
    sku: 'AC-CMP-01',
    tracksSerial: true,
    sellingPriceMinor: 1_800_000,
    purchasePriceMinor: 1_200_000,
    warrantyMonths: 12,
    supplierWarrantyMonths: 12,
  });

  const supRes = await apiJson<{ data: { id: string } }>(
    'POST',
    '/api/v2/parties',
    owner.token,
    {
      selectedRole: 'SUPPLIER',
      roles: ['SUPPLIER'],
      name: 'Walton Distributor Ltd',
      phone: nextPhone(),
      address: 'Gazipur',
      guardianName: null,
      nid: null,
      email: null,
      notes: null,
      customerGroupId: null,
      creditLimitMinor: null,
    },
    { 'Idempotency-Key': generateUlid() },
  );
  expect(supRes.status, `supRes: ${JSON.stringify(supRes.json)}`).toBe(201);

  const customerPhone = '01788990011';
  const custRes = await apiJson<{ data: { id: string } }>(
    'POST',
    '/api/v2/parties',
    owner.token,
    {
      selectedRole: 'CUSTOMER',
      roles: ['CUSTOMER'],
      name: 'Tareq Electronics তারেক',
      phone: customerPhone,
      address: 'Mirpur, Dhaka',
      guardianName: null,
      nid: null,
      email: null,
      notes: null,
      customerGroupId: null,
      creditLimitMinor: 10_000_000,
    },
    { 'Idempotency-Key': generateUlid() },
  );
  expect(custRes.status, `custRes: ${JSON.stringify(custRes.json)}`).toBe(201);

  const bankRes = await apiJson<{ data: { id: string } }>(
    'POST',
    '/api/v1/money/accounts',
    owner.token,
    {
      name: 'Islami Bank Trade',
      type: 'BANK',
      holderName: businessName,
      openingAmountMinor: 20_000_000,
      openingDate: '2026-10-01',
    },
    { 'Idempotency-Key': generateUlid() },
  );
  expect(bankRes.status, `bankRes: ${JSON.stringify(bankRes.json)}`).toBe(201);

  return {
    tenantId: owner.tenantId,
    userId: owner.userId,
    token: owner.token,
    password: owner.password,
    businessDate,
    baseUnitId,
    serialProductId,
    nonSerialProductId,
    otherSerialProductId,
    supplierId: supRes.json.data.id,
    customerId: custRes.json.data.id,
    customerPhone,
    bankAccountId: bankRes.json.data.id,
  };
}

describe('Phase 7C-1 (MOD-013): Warranty Claims, Loaners, Permanent Replacement Accounting & Full Serial Lifecycle', () => {
  it('1. Full Serial Lifecycle across Purchases, Incremental Serials, Sales (lot FIFO), Returns & Voids', async () => {
    const fx = await seedShop('Dhaka Serial Motors');

    // Purchase A: 3 pcs SerialProduct without inline serials + 4 pcs NonSerialProduct
    const purARes = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-05',
      lines: [
        { productId: fx.serialProductId, qty: 3000, purchaseUnitId: fx.baseUnitId, unitPriceMinor: 2_800_000 },
        { productId: fx.nonSerialProductId, qty: 4000, purchaseUnitId: fx.baseUnitId, unitPriceMinor: 250_000 },
      ],
      payments: [{ accountCode: `BANK:${fx.bankAccountId}`, amountMinor: 9_400_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(purARes.status).toBe(201);
    const purA = decodePurchase(purARes.json).data;
    const purASerialLineId = String(purA.lines[0].id);
    const purANonSerialLineId = String(purA.lines[1].id);

    // Purchase progress initially 0 recorded / 3 remaining
    const prog0 = await apiJson<{
      data: { purchaseId: string; lines: Array<{ purchaseLineId: string; qty: number; recorded: number; remaining: number; serials: SerialUnitShape[] }> };
    }>('GET', `/api/v1/serials/progress/${purA.id}`, fx.token);
    expect(prog0.status).toBe(200);
    expect(prog0.json.data.lines[0].recorded).toBe(0);
    expect(prog0.json.data.lines[0].remaining).toBe(3);

    // Invalid purchaseId on /progress -> 400 / 404
    expect((await apiJson('GET', '/api/v1/serials/progress/bad-ulid', fx.token)).status).toBe(400);
    expect((await apiJson('GET', `/api/v1/serials/progress/${generateUlid()}`, fx.token)).status).toBe(404);

    // Incremental POST /api/v1/serials + idempotency replay & mismatch + duplicate & overflow guards
    const recOp1 = generateUlid();
    const rec1Body = { purchaseLineId: purASerialLineId, serials: ['WAL-A-01', 'wal_50%'] };
    const rec1 = await apiJson<{ data: { recorded: number; expected: number; remaining: number; units: SerialUnitShape[] } }>(
      'POST',
      '/api/v1/serials',
      fx.token,
      rec1Body,
      { 'Idempotency-Key': recOp1 },
    );
    expect(rec1.status, `rec1: ${JSON.stringify(rec1.json)}`).toBe(201);
    expect(rec1.json.data.recorded).toBe(2);
    expect(rec1.json.data.remaining).toBe(1);
    expect(rec1.json.data.units[0].supplierWarrantyEnd).toBe('2028-11-05');

    // Replay returns identical payload
    const rec1Replay = await apiJson<{ data: { recorded: number; units: SerialUnitShape[] } }>(
      'POST',
      '/api/v1/serials',
      fx.token,
      rec1Body,
      { 'Idempotency-Key': recOp1 },
    );
    expect(rec1Replay.status).toBe(201);
    expect(rec1Replay.json.data.units[0].id).toBe(rec1.json.data.units[0].id);

    // Same key with mismatched payload -> 409
    const rec1Mismatch = await apiJson(
      'POST',
      '/api/v1/serials',
      fx.token,
      { purchaseLineId: purASerialLineId, serials: ['WAL-OTHER'] },
      { 'Idempotency-Key': recOp1 },
    );
    expect(rec1Mismatch.status).toBe(409);

    // Case/whitespace-normalized duplicate serial -> 409
    const dupSerialRes = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/serials',
      fx.token,
      { purchaseLineId: purASerialLineId, serials: ['  wal-a-01 '] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(dupSerialRes.status).toBe(409);
    expect(dupSerialRes.json.error.code).toBe('DUPLICATE_SERIAL');

    // Over-remaining count -> 409
    const overQtyRes = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/serials',
      fx.token,
      { purchaseLineId: purASerialLineId, serials: ['WAL-EXTRA-1', 'WAL-EXTRA-2'] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(overQtyRes.status).toBe(409);
    expect(overQtyRes.json.error.code).toBe('SERIAL_COUNT_EXCEEDS_LINE_QTY');

    // Recording serials on a non-serialized purchase line or bad line ID -> 409 / 404
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/serials',
          fx.token,
          { purchaseLineId: purANonSerialLineId, serials: ['NS-1'] },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/serials',
          fx.token,
          { purchaseLineId: generateUlid(), serials: ['MISS-1'] },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(404);

    // Finish remaining 1 serial on Purchase A
    const rec2 = await apiJson<{ data: { recorded: number; remaining: number; units: SerialUnitShape[] } }>(
      'POST',
      '/api/v1/serials',
      fx.token,
      { purchaseLineId: purASerialLineId, serials: ['WAL-A-03'] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(rec2.status).toBe(201);
    expect(rec2.json.data.recorded).toBe(3);
    expect(rec2.json.data.remaining).toBe(0);

    // Verify GET /api/v1/serials/available/:productId + SQL LIKE wildcard escaping
    const availPct = await apiJson<{ data: { productId: string; items: SerialUnitShape[] } }>(
      'GET',
      `/api/v1/serials/available/${fx.serialProductId}?search=${encodeURIComponent('wal_50%')}&limit=10`,
      fx.token,
    );
    expect(availPct.status).toBe(200);
    expect(availPct.json.data.items.map((u) => u.serialNo)).toEqual(['wal_50%']);

    // Wildcard '%' in search must NOT match non-matching rows if escaped; '% ' won't match WAL-A-01
    expect((await apiJson('GET', '/api/v1/serials/available/bad-ulid', fx.token)).status).toBe(400);
    expect((await apiJson('GET', `/api/v1/serials/available/${generateUlid()}`, fx.token)).status).toBe(404);

    // Purchase B inline serial checks:
    // Partial inline serial batch (1 of 2) succeeds cleanly -> remaining can be added later (void it to keep fixture clean)
    const partialPurRes = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-08',
      lines: [{ productId: fx.serialProductId, qty: 2000, unitPriceMinor: 3_000_000, serials: ['ONLY-ONE'] }],
      payments: [],
    }, { 'Idempotency-Key': generateUlid() });
    expect(partialPurRes.status).toBe(201);
    const partialPur = decodePurchase(partialPurRes.json).data;
    expect(
      (
        await apiJson('POST', `/api/v1/purchases/${partialPur.id}/void`, fx.token, {
          expectedVersion: 1,
          reason: 'Clean partial batch check',
        })
      ).status,
    ).toBe(200);

    // Over-qty inline serials -> 409 SERIAL_COUNT_EXCEEDS_LINE_QTY
    const ovInline = await apiJson(
      'POST',
      '/api/v1/purchases',
      fx.token,
      {
        supplierPartyId: fx.supplierId,
        businessDate: '2026-11-08',
        lines: [{ productId: fx.serialProductId, qty: 1000, unitPriceMinor: 3_000_000, serials: ['OV-1', 'OV-2'] }],
        payments: [],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(ovInline.status, `ovInline: ${JSON.stringify(ovInline.json)}`).toBe(409);

    // Fractional qty with inline serials -> 400 NON_INTEGER_SERIAL_QTY
    const fracInline = await apiJson(
      'POST',
      '/api/v1/purchases',
      fx.token,
      {
        supplierPartyId: fx.supplierId,
        businessDate: '2026-11-08',
        lines: [{ productId: fx.serialProductId, qty: 1500, unitPriceMinor: 3_000_000, serials: ['S1'] }],
        payments: [],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(fracInline.status, `fracInline: ${JSON.stringify(fracInline.json)}`).toBe(400);

    // Inline serials on non-serialized product -> 400 PRODUCT_NOT_SERIALIZED
    const nsInline = await apiJson(
      'POST',
      '/api/v1/purchases',
      fx.token,
      {
        supplierPartyId: fx.supplierId,
        businessDate: '2026-11-08',
        lines: [{ productId: fx.nonSerialProductId, qty: 1000, unitPriceMinor: 250_000, serials: ['NOT-TRACKED'] }],
        payments: [],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(nsInline.status, `nsInline: ${JSON.stringify(nsInline.json)}`).toBe(400);

    const purBRes = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-08',
      lines: [
        {
          productId: fx.serialProductId,
          qty: 2000,
          purchaseUnitId: fx.baseUnitId,
          unitPriceMinor: 3_000_000,
          serials: ['WAL-B-01', 'WAL-B-02'],
        },
        {
          productId: fx.otherSerialProductId,
          qty: 1000,
          purchaseUnitId: fx.baseUnitId,
          unitPriceMinor: 1_200_000,
          serials: ['CMP-01'],
        },
      ],
      payments: [{ accountCode: `BANK:${fx.bankAccountId}`, amountMinor: 7_200_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(purBRes.status, `purB: ${JSON.stringify(purBRes.json)}`).toBe(201);
    const purB = decodePurchase(purBRes.json).data;

    // Fetch all available serials for serialProductId (should be 5)
    const allAvail = await apiJson<{ data: { items: SerialUnitShape[] } }>(
      'GET',
      `/api/v1/serials/available/${fx.serialProductId}`,
      fx.token,
    );
    expect(allAvail.status).toBe(200);
    expect(allAvail.json.data.items).toHaveLength(5);

    const unitA1 = rec1.json.data.units[0];
    const unitA2 = rec1.json.data.units[1];
    const unitA3 = rec2.json.data.units[0];
    expect(unitA3.serialNo).toBe('WAL-A-03');
    const unitB1 = allAvail.json.data.items.find((u) => u.serialNo === 'WAL-B-01')!;
    expect(unitB1.supplierWarrantyEnd).toBe('2028-11-08');

    const otherAvail = await apiJson<{ data: { items: SerialUnitShape[] } }>(
      'GET',
      `/api/v1/serials/available/${fx.otherSerialProductId}`,
      fx.token,
    );
    const otherUnit = otherAvail.json.data.items[0];

    // POS Sale guards on serialized products: missing serialUnitIds, fractional qty, wrong product
    const saleMiss = await apiJson(
      'POST',
      '/api/v1/sales',
      fx.token,
      {
        partyId: fx.customerId,
        businessDate: '2026-11-10',
        lines: [{ productId: fx.serialProductId, qtyMilli: 1000 }],
        payments: [{ accountCode: 'CASH:MAIN', amountMinor: 3_500_000 }],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(saleMiss.status, `saleMiss: ${JSON.stringify(saleMiss.json)}`).toBe(400);

    const saleFrac = await apiJson(
      'POST',
      '/api/v1/sales',
      fx.token,
      {
        partyId: fx.customerId,
        businessDate: '2026-11-10',
        lines: [{ productId: fx.serialProductId, qtyMilli: 1500, serialUnitIds: [unitA1.id] }],
        payments: [],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(saleFrac.status, `saleFrac: ${JSON.stringify(saleFrac.json)}`).toBe(400);

    const saleWrongProd = await apiJson(
      'POST',
      '/api/v1/sales',
      fx.token,
      {
        partyId: fx.customerId,
        businessDate: '2026-11-10',
        lines: [{ productId: fx.serialProductId, qtyMilli: 1000, serialUnitIds: [otherUnit.id] }],
        payments: [],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(saleWrongProd.status, `saleWrongProd: ${JSON.stringify(saleWrongProd.json)}`).toBe(409);

    // Valid POS Sale using unitA1 (Purchase A lot @ 2,800,000) + unitB1 (Purchase B lot @ 3,000,000)
    // Tests lot-preferred FIFO allocation + strict frontend decodeSalesInvoiceDetail!
    const sale1Res = await apiJson('POST', '/api/v1/sales', fx.token, {
      partyId: fx.customerId,
      businessDate: '2026-11-10',
      lines: [
        {
          productId: fx.serialProductId,
          qtyMilli: 2000,
          serialUnitIds: [unitA1.id, unitB1.id],
        },
      ],
      payments: [{ accountCode: 'CASH:MAIN', amountMinor: 7_000_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(sale1Res.status, `sale1: ${JSON.stringify(sale1Res.json)}`).toBe(201);
    const sale1 = decodeSalesInvoiceDetail(sale1Res.json).data;
    expect(sale1.cogsMinor).toBe(5_800_000); // exact lot-preferred cost: 2.8M + 3.0M
    const sale1Line = sale1.lines[0] as { id: string; allocations: Array<{ serialNo?: string; inventoryUnitId?: string }> };
    expect(sale1Line.allocations).toHaveLength(2);

    // Decode returnable sale -> live serials listed for both sold units
    const retSale1Raw = await apiJson('GET', `/api/v1/sales-returns/returnable/${sale1.id}`, fx.token);
    expect(retSale1Raw.status).toBe(200);
    const retSale1 = decodeReturnableSale(retSale1Raw.json).data;
    const retLine1 = retSale1.lines[0] as { serials?: Array<{ id: string; serialNo: string }> };
    expect(retLine1.serials?.map((s) => s.serialNo).sort()).toEqual(['WAL-A-01', 'WAL-B-01']);

    // Purchase void fails with PURCHASE_SERIALS_IN_USE while unitA1 is SOLD
    const blockedPurVoid = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/purchases/${purA.id}/void`,
      fx.token,
      { expectedVersion: 1, reason: 'Check serial guard' },
    );
    expect(blockedPurVoid.status, `blockedPurVoid: ${JSON.stringify(blockedPurVoid.json)}`).toBe(409);

    // Sale Void restores unitA1 and unitB1 back to AVAILABLE (clearing sale binding & customerWarrantyEnd)
    const voidSale1 = await apiJson('POST', `/api/v1/sales/${sale1.id}/void`, fx.token, {
      expectedVersion: 1,
      reason: 'Customer cancelled before pickup',
    });
    expect(voidSale1.status, `voidSale1: ${JSON.stringify(voidSale1.json)}`).toBe(200);
    const availAfterVoid = await apiJson<{ data: { items: SerialUnitShape[] } }>(
      'GET',
      `/api/v1/serials/available/${fx.serialProductId}`,
      fx.token,
    );
    expect(availAfterVoid.json.data.items).toHaveLength(5);

    // Re-sell unitA1 + unitA2, plus unitA3 in Sale 3 for return testing
    const sale2Res = await apiJson('POST', '/api/v1/sales', fx.token, {
      partyId: fx.customerId,
      businessDate: '2026-11-12',
      lines: [
        {
          productId: fx.serialProductId,
          qtyMilli: 2000,
          serialUnitIds: [unitA1.id, unitA2.id],
        },
        {
          productId: fx.nonSerialProductId,
          qtyMilli: 1000,
        },
      ],
      payments: [{ accountCode: 'CASH:MAIN', amountMinor: 5_000_000 }], // leaves 2,400,000 due!
    }, { 'Idempotency-Key': generateUlid() });
    expect(sale2Res.status).toBe(201);
    const sale2 = decodeSalesInvoiceDetail(sale2Res.json).data;
    const sale2SerialLineId = String(sale2.lines[0].id);

    // Double-selling ALREADY SOLD unitA1 fails
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          fx.token,
          {
            partyId: fx.customerId,
            businessDate: '2026-11-12',
            lines: [{ productId: fx.serialProductId, qtyMilli: 1000, serialUnitIds: [unitA1.id] }],
            payments: [],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(409);

    // Sales return explicitly returning unitA2 -> restores unitA2 to AVAILABLE on SALES_RETURN lot
    const sRetRes = await apiJson('POST', '/api/v1/sales-returns', fx.token, {
      saleId: sale2.id,
      businessDate: '2026-11-13',
      reason: 'DAMAGED',
      note: 'Returned unit A2',
      lines: [{ saleLineId: sale2SerialLineId, qty: 1000, serialUnitIds: [unitA2.id] }],
      refundMinor: 1_100_000,
      refundAccountCode: 'CASH:MAIN',
    }, { 'Idempotency-Key': generateUlid() });
    expect(sRetRes.status, `sales-return: ${JSON.stringify(sRetRes.json)}`).toBe(201);

    // Verify unitA2 is back in available pool and unitA1 remains SOLD (1 available + 3 remaining untouched = 4 available)
    const availPostSRet = await apiJson<{ data: { items: SerialUnitShape[] } }>(
      'GET',
      `/api/v1/serials/available/${fx.serialProductId}`,
      fx.token,
    );
    expect(availPostSRet.json.data.items.some((u) => u.id === unitA2.id && u.status === 'AVAILABLE')).toBe(true);
    expect(availPostSRet.json.data.items.some((u) => u.id === unitA1.id)).toBe(false);

    // Returnable Purchase check for Purchase B + Purchase Return removing unitB1 (RETURNED)
    const retPurBRaw = await apiJson('GET', `/api/v1/purchase-returns/returnable/${purB.id}`, fx.token);
    expect(retPurBRaw.status).toBe(200);
    const retPurB = decodeReturnablePurchase(retPurBRaw.json).data;
    const purBSerialLineId = String((retPurB.lines[0] as { purchaseLineId: string }).purchaseLineId);

    const pRetRes = await apiJson('POST', '/api/v1/purchase-returns', fx.token, {
      purchaseId: purB.id,
      businessDate: '2026-11-14',
      reason: 'DAMAGED',
      note: 'Return unit B1 to distributor',
      lines: [{ purchaseLineId: purBSerialLineId, qty: 1000, serialUnitIds: [unitB1.id] }],
      receivedMinor: 3_000_000,
      receiptAccountCode: `BANK:${fx.bankAccountId}`,
    }, { 'Idempotency-Key': generateUlid() });
    expect(pRetRes.status, `purchase-return: ${JSON.stringify(pRetRes.json)}`).toBe(201);

    const availPostPRet = await apiJson<{ data: { items: SerialUnitShape[] } }>(
      'GET',
      `/api/v1/serials/available/${fx.serialProductId}`,
      fx.token,
    );
    expect(availPostPRet.json.data.items.some((u) => u.id === unitB1.id)).toBe(false);

    // Untouched Purchase C with serial 'VOID-REUSE-1' -> void Purchase C -> unit becomes VOID -> new Purchase D re-records 'VOID-REUSE-1'!
    const purCRes = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-14',
      lines: [{ productId: fx.otherSerialProductId, qty: 1000, unitPriceMinor: 1_200_000, serials: ['VOID-REUSE-1'] }],
      payments: [],
    }, { 'Idempotency-Key': generateUlid() });
    expect(purCRes.status).toBe(201);
    const purC = decodePurchase(purCRes.json).data;

    expect(
      (
        await apiJson('POST', `/api/v1/purchases/${purC.id}/void`, fx.token, {
          expectedVersion: 1,
          reason: 'Wrong bill entered',
        })
      ).status,
    ).toBe(200);

    const purDRes = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-15',
      lines: [{ productId: fx.otherSerialProductId, qty: 1000, unitPriceMinor: 1_250_000, serials: ['VOID-REUSE-1'] }],
      payments: [],
    }, { 'Idempotency-Key': generateUlid() });
    expect(purDRes.status, `re-record voided serial: ${JSON.stringify(purDRes.json)}`).toBe(201);

    await assertTrialBalanceBalanced(fx.tenantId);
  });

  it('2. 4-Stage Warranty FSM, Loaners, Permanent Replacement FIFO, Supplier Recovery, Refunds, MOD-005 & Period Locks', async () => {
    const fx = await seedShop('Chattogram Warranty Center');

    // Seed 5 serialized units across 2 cost layers + 5 non-serialized units (4 sold + 1 replacement before hitting 0 stock)
    const pur1Res = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-01',
      lines: [
        {
          productId: fx.serialProductId,
          qty: 3000,
          unitPriceMinor: 2_600_000,
          serials: ['W-S1', 'W-LOAN-1', 'W-REP-1'],
        },
        {
          productId: fx.nonSerialProductId,
          qty: 5000,
          unitPriceMinor: 200_000,
        },
      ],
      payments: [{ accountCode: `BANK:${fx.bankAccountId}`, amountMinor: 8_800_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(pur1Res.status).toBe(201);

    const pur2Res = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-02',
      lines: [
        {
          productId: fx.serialProductId,
          qty: 2000,
          unitPriceMinor: 2_900_000,
          serials: ['W-S2', 'W-LOAN-2'],
        },
      ],
      payments: [{ accountCode: `BANK:${fx.bankAccountId}`, amountMinor: 5_800_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(pur2Res.status).toBe(201);

    const unitsRes = await apiJson<{ data: { items: SerialUnitShape[] } }>(
      'GET',
      `/api/v1/serials/available/${fx.serialProductId}`,
      fx.token,
    );
    const bySerial = new Map(unitsRes.json.data.items.map((u) => [u.serialNo, u]));
    const uSold1 = bySerial.get('W-S1')!;
    const uSold2 = bySerial.get('W-S2')!;
    const uLoan1 = bySerial.get('W-LOAN-1')!;
    const uLoan2 = bySerial.get('W-LOAN-2')!;
    const uRep1 = bySerial.get('W-REP-1')!;

    // Named customer credit sale (keeps AR live for REFUND cap testing)
    const custSaleRes = await apiJson('POST', '/api/v1/sales', fx.token, {
      partyId: fx.customerId,
      businessDate: '2026-11-05',
      lines: [
        { productId: fx.serialProductId, qtyMilli: 2000, serialUnitIds: [uSold1.id, uSold2.id] },
        { productId: fx.nonSerialProductId, qtyMilli: 2000 },
      ],
      payments: [{ accountCode: 'CASH:MAIN', amountMinor: 7_300_000 }], // total 7.8M -> 500,000 AR due
    }, { 'Idempotency-Key': generateUlid() });
    expect(custSaleRes.status).toBe(201);
    const custSale = decodeSalesInvoiceDetail(custSaleRes.json).data;
    const custNonSerialLineId = String(custSale.lines[1].id);

    // Walk-in sale (2 units) for testing walk-in REFUND credit rejection + Claim 4/5 non-serial quota
    const walkInSaleRes = await apiJson('POST', '/api/v1/sales', fx.token, {
      businessDate: '2026-11-05',
      lines: [{ productId: fx.nonSerialProductId, qtyMilli: 2000 }],
      payments: [{ accountCode: 'CASH:MAIN', amountMinor: 800_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(walkInSaleRes.status).toBe(201);
    const walkInSale = decodeSalesInvoiceDetail(walkInSaleRes.json).data;
    const walkInLineId = String(walkInSale.lines[0].id);

    // Lookup by serial, invoiceNumber, and phone
    const lSerial = await apiJson<{
      data: {
        serialMatches: Array<{ serialNo: string; customerWarrantyLive: boolean; supplierWarrantyLive: boolean }>;
        saleLineMatches: unknown[];
      };
    }>('GET', '/api/v1/warranty-claims/lookup?serial=W-S1', fx.token);
    expect(lSerial.status).toBe(200);
    expect(lSerial.json.data.serialMatches[0].serialNo).toBe('W-S1');
    expect(lSerial.json.data.serialMatches[0].customerWarrantyLive).toBe(true);
    expect(lSerial.json.data.serialMatches[0].supplierWarrantyLive).toBe(true);

    const lInv = await apiJson<{
      data: { serialMatches: Array<{ saleId: string }>; saleLineMatches: Array<{ saleId: string }> };
    }>(
      'GET',
      `/api/v1/warranty-claims/lookup?invoiceNumber=${encodeURIComponent(custSale.number)}`,
      fx.token,
    );
    expect(lInv.status).toBe(200);
    expect(lInv.json.data.serialMatches).toHaveLength(2);
    expect(lInv.json.data.saleLineMatches).toHaveLength(1);

    const lPhone = await apiJson<{ data: { saleLineMatches: Array<{ customerPhone: string | null }> } }>(
      'GET',
      `/api/v1/warranty-claims/lookup?phone=${encodeURIComponent(fx.customerPhone)}`,
      fx.token,
    );
    expect(lPhone.status).toBe(200);
    expect(lPhone.json.data.saleLineMatches[0].customerPhone).toBe(fx.customerPhone);

    // Claim 1 (Serialized + Initial Loaner uLoan1, COURIER -> SUPPLIER, REPAIR + Auto-Return Loaner)
    const c1Create = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      '/api/v1/warranty-claims',
      fx.token,
      {
        inventoryUnitId: uSold1.id,
        claimDate: '2026-11-10',
        issueDescription: 'কম্প্রেসার ঠাণ্ডা হচ্ছে না\nবিদ্যুৎ সংযোগ ঠিক আছে',
        handling: 'COURIER',
        route: 'SUPPLIER',
        courierName: 'Sundarban Courier',
        supplierPartyId: fx.supplierId,
        supplierRef: 'SC-7788',
        expectedDate: '2026-11-20',
        loanerUnitId: uLoan1.id,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(c1Create.status, `claim1 create: ${JSON.stringify(c1Create.json)}`).toBe(201);
    const claim1 = c1Create.json.data;
    expect(claim1.number).toBe('WRN-000001');
    expect(claim1.status).toBe('RECEIVED');
    expect(claim1.loanerUnitId).toBe(uLoan1.id);
    expect(claim1.loanerReturnedAt).toBeNull();
    expect(claim1.customerWarrantyValid).toBe(true);
    expect(claim1.nextStatuses).toEqual(['SENT_TO_SUPPLIER', 'SETTLED', 'REJECTED']);

    // While claim1 active: selling loaner uLoan1 or voiding/returning custSale on uSold1 or opening duplicate claim on uSold1 -> 409!
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales',
          fx.token,
          {
            partyId: fx.customerId,
            businessDate: '2026-11-11',
            lines: [{ productId: fx.serialProductId, qtyMilli: 1000, serialUnitIds: [uLoan1.id] }],
            payments: [],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await apiJson('POST', `/api/v1/sales/${custSale.id}/void`, fx.token, {
          expectedVersion: 1,
          reason: 'Blocked by active warranty',
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/warranty-claims',
          fx.token,
          { inventoryUnitId: uSold1.id, claimDate: '2026-11-11', issueDescription: 'Duplicate' },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(409);

    // Move Claim 1: RECEIVED -> SENT_TO_SUPPLIER & return loaner mid-claim -> Loaner AVAILABLE
    const c1Move1 = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      `/api/v1/warranty-claims/${claim1.id}/move`,
      fx.token,
      {
        toStatus: 'SENT_TO_SUPPLIER',
        version: claim1.version,
        courierName: 'SA Paribahan',
        supplierRef: 'SA-9911',
        expectedDate: '2026-11-22',
        loanerAction: 'RETURN',
        note: 'Sent to Gazipur factory',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(c1Move1.status, `c1Move1: ${JSON.stringify(c1Move1.json)}`).toBe(200);
    expect(c1Move1.json.data.status).toBe('SENT_TO_SUPPLIER');
    expect(c1Move1.json.data.loanerReturnedAt).toBeTruthy();
    expect(c1Move1.json.data.nextStatuses).toEqual(['SETTLED', 'REJECTED']);

    // Re-issue loaner uLoan1 during SENT_TO_SUPPLIER then SETTLE as REPAIR (auto-returns uLoan1 & restores uSold1 -> SOLD!)
    const c1ReIssue = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      `/api/v1/warranty-claims/${claim1.id}/move`,
      fx.token,
      {
        toStatus: 'SENT_TO_SUPPLIER',
        version: c1Move1.json.data.version,
        loanerAction: 'ISSUE',
        loanerUnitId: uLoan1.id,
        note: 'Re-issued loaner while repair delayed',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(c1ReIssue.status, `c1ReIssue: ${JSON.stringify(c1ReIssue.json)}`).toBe(200);
    expect(c1ReIssue.json.data.loanerUnitId).toBe(uLoan1.id);
    expect(c1ReIssue.json.data.loanerReturnedAt).toBeNull();

    const c1SettleRepair = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      `/api/v1/warranty-claims/${claim1.id}/move`,
      fx.token,
      {
        toStatus: 'SETTLED',
        version: c1ReIssue.json.data.version,
        businessDate: '2026-11-18',
        settlement: 'REPAIR',
        settlementNote: 'Compressor fan replaced & returned',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(c1SettleRepair.status, `c1SettleRepair: ${JSON.stringify(c1SettleRepair.json)}`).toBe(200);
    expect(c1SettleRepair.json.data.status).toBe('SETTLED');
    expect(c1SettleRepair.json.data.loanerReturnedAt).toBeTruthy();
    expect(c1SettleRepair.json.data.nextStatuses).toEqual([]);
    expect(c1SettleRepair.json.data.events.length).toBeGreaterThanOrEqual(4);

    // No GL entries created for REPAIR + LOANER ONLY! Verify uLoan1 is AVAILABLE again
    const availPostRepair = await apiJson<{ data: { items: SerialUnitShape[] } }>(
      'GET',
      `/api/v1/serials/available/${fx.serialProductId}`,
      fx.token,
    );
    expect(availPostRepair.json.data.items.some((u) => u.id === uLoan1.id)).toBe(true);

    // Claim 2: Serialized with Loaner uLoan1 -> direct loaner-to-replacement (REPLACE using loanerUnitId = uLoan1.id!) + supplier BANK recovery
    const c2Create = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      '/api/v1/warranty-claims',
      fx.token,
      {
        inventoryUnitId: uSold2.id,
        claimDate: '2026-11-18',
        issueDescription: 'Board burnt permanently',
        loanerUnitId: uLoan1.id,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(c2Create.status).toBe(201);
    const claim2 = c2Create.json.data;

    const c2SettleReplace = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      `/api/v1/warranty-claims/${claim2.id}/move`,
      fx.token,
      {
        toStatus: 'SETTLED',
        version: claim2.version,
        businessDate: '2026-11-19',
        settlement: 'REPLACE',
        settlementNote: 'Customer kept loaner unit permanently; supplier credited partial cost',
        replacementUnitId: uLoan1.id, // Direct LOANED -> REPLACED conversion!
        recoveryMinor: 1_500_000,
        recoveryAccountCode: `BANK:${fx.bankAccountId}`,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(c2SettleReplace.status, `replace+recovery: ${JSON.stringify(c2SettleReplace.json)}`).toBe(200);
    expect(c2SettleReplace.json.data.status).toBe('SETTLED');
    expect(c2SettleReplace.json.data.loanerReturnedAt).toBeTruthy();
    expect(c2SettleReplace.json.data.replacementUnitId).toBe(uLoan1.id);
    expect(c2SettleReplace.json.data.replacementCostMinor).toBe(2_600_000); // Pur1 lot FIFO cost
    expect(c2SettleReplace.json.data.replacementJournalEntryId).toBeTruthy();
    expect(c2SettleReplace.json.data.recoveryMinor).toBe(1_500_000);
    expect(c2SettleReplace.json.data.recoveryJournalEntryId).toBeTruthy();

    // Replaced unit uLoan1 CAN be re-claimed under warranty if it later malfunctions (REPLACED -> IN_WARRANTY)
    const c2bCreate = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      '/api/v1/warranty-claims',
      fx.token,
      {
        inventoryUnitId: uLoan1.id,
        claimDate: '2026-11-20',
        issueDescription: 'Replacement unit hinge issue',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(c2bCreate.status, `re-claim REPLACED: ${JSON.stringify(c2bCreate.json)}`).toBe(201);
    // Reject claim 2b -> uLoan1 goes back to REPLACED cleanly (not AVAILABLE)!
    const c2bReject = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      `/api/v1/warranty-claims/${c2bCreate.json.data.id}/move`,
      fx.token,
      {
        toStatus: 'REJECTED',
        version: c2bCreate.json.data.version,
        settlement: 'REJECTED',
        settlementNote: 'Physical external crack excluded from warranty',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(c2bReject.status, `c2bReject: ${JSON.stringify(c2bReject.json)}`).toBe(200);
    expect(c2bReject.json.data.status).toBe('REJECTED');

    // Claim 3 (Non-serialized on customer credit sale: REFUND split between CASH + AR credit + CUSTOMER_ADVANCE overflow!)
    // Customer AR is 500,000 minor. Settle REFUND with refundMinor = 100,000 + refundCreditMinor = 700,000 ->
    // AR settled = 500,000, Customer Advance = 200,000, Total DR WARRANTY_EXPENSE = 800,000!
    const c3Create = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      '/api/v1/warranty-claims',
      fx.token,
      {
        saleId: custSale.id,
        saleLineId: custNonSerialLineId,
        claimDate: '2026-11-20',
        issueDescription: 'Stabilizer relay burning smell',
        route: 'IN_HOUSE',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(c3Create.status).toBe(201);
    const claim3 = c3Create.json.data;

    // Also test MOD-005 ON enforcement + Period Lock BEFORE settling Claim 3!
    expect(
      (await apiJson('POST', '/api/v1/settings/value', fx.token, { key: 'cash_session_enabled', value: 'on' })).status,
    ).toBe(200);

    // Closed accounting period blocks REPLACE / recovery / REFUND with 409 PERIOD_LOCKED
    expect(
      (
        await apiJson('POST', '/api/v1/periods/close', fx.token, {
          lockedThroughDate: '2026-11-25',
          note: 'Lock period check',
        })
      ).status,
    ).toBe(201);
    const periodLocked = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/warranty-claims/${claim3.id}/move`,
      fx.token,
      {
        toStatus: 'SETTLED',
        version: claim3.version,
        businessDate: '2026-11-21',
        settlement: 'REFUND',
        refundMinor: 100_000,
        refundAccountCode: `BANK:${fx.bankAccountId}`,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(periodLocked.status).toBe(409);
    expect(periodLocked.json.error.code).toBe('PERIOD_LOCKED');

    expect(
      (
        await apiJson('POST', '/api/v1/periods/reopen', fx.token, {
          newLockedThroughDate: null,
          reason: 'Reopen for refund',
        })
      ).status,
    ).toBe(200);

    // CASH:MAIN without open cash session fails 409 CASH_SESSION_REQUIRED
    const cashBlocked = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/warranty-claims/${claim3.id}/move`,
      fx.token,
      {
        toStatus: 'SETTLED',
        version: claim3.version,
        businessDate: '2026-11-21',
        settlement: 'REFUND',
        refundMinor: 100_000,
        refundCreditMinor: 700_000,
        refundAccountCode: 'CASH:MAIN',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(cashBlocked.status).toBe(409);
    expect(cashBlocked.json.error.code).toBe('CASH_SESSION_REQUIRED');

    // Open Cash Session -> CASH:MAIN split refund succeeds!
    const cashStart = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/money/day/start',
      fx.token,
      { businessDate: '2026-11-21', openingAmountMinor: 1_000_000, counterpartAccountCode: 'OWNER_CAPITAL' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(cashStart.status).toBe(201);

    const c3SettleRefund = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      `/api/v1/warranty-claims/${claim3.id}/move`,
      fx.token,
      {
        toStatus: 'SETTLED',
        version: claim3.version,
        businessDate: '2026-11-21',
        settlement: 'REFUND',
        settlementNote: 'Cash + AR settlement + Customer Advance',
        refundMinor: 100_000,
        refundCreditMinor: 700_000,
        refundAccountCode: 'CASH:MAIN',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(c3SettleRefund.status, `refund: ${JSON.stringify(c3SettleRefund.json)}`).toBe(200);
    expect(c3SettleRefund.json.data.refundJournalEntryId).toBeTruthy();

    // Claim 4 (Walk-in non-serialized): test refundCreditMinor blocked + non-serialized REPLACE consumes last lot then blocks on zero stock!
    const c4Create = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      '/api/v1/warranty-claims',
      fx.token,
      {
        saleId: walkInSale.id,
        saleLineId: walkInLineId,
        claimDate: '2026-11-21',
        issueDescription: 'Walk-in stabilizer replacement',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(c4Create.status).toBe(201);
    const claim4 = c4Create.json.data;

    // Walk-in credit refund blocked
    expect(
      (
        await apiJson(
          'POST',
          `/api/v1/warranty-claims/${claim4.id}/move`,
          fx.token,
          {
            toStatus: 'SETTLED',
            version: claim4.version,
            businessDate: '2026-11-21',
            settlement: 'REFUND',
            refundCreditMinor: 50_000,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);

    // Non-serialized REPLACE -> consumes last 1000 milli non-serial stock @ 200,000 minor -> balanced GL!
    const c4Replace = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      `/api/v1/warranty-claims/${claim4.id}/move`,
      fx.token,
      {
        toStatus: 'SETTLED',
        version: claim4.version,
        businessDate: '2026-11-21',
        settlement: 'REPLACE',
        settlementNote: 'Non-serial FIFO replacement',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(c4Replace.status, `c4Replace: ${JSON.stringify(c4Replace.json)}`).toBe(200);
    expect(c4Replace.json.data.replacementCostMinor).toBe(200_000);
    expect(c4Replace.json.data.replacementJournalEntryId).toBeTruthy();

    // Sell remaining unit uRep1 so Claim 6 can test cross-claim loaner guard against uLoan2
    const purZeroCheck = await apiJson('POST', '/api/v1/sales', fx.token, {
      businessDate: '2026-11-21',
      lines: [{ productId: fx.serialProductId, qtyMilli: 1000, serialUnitIds: [uRep1.id] }],
      payments: [{ accountCode: 'CASH:MAIN', amountMinor: 3_500_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(purZeroCheck.status, `purZeroCheck: ${JSON.stringify(purZeroCheck.json)}`).toBe(201);

    // Non-serial Claim 5 with loaner uLoan2 -> attempting REPLACE when non-serial stock is 0 -> 409 INSUFFICIENT_STOCK
    const c5Create = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      '/api/v1/warranty-claims',
      fx.token,
      {
        saleId: walkInSale.id,
        saleLineId: walkInLineId,
        claimDate: '2026-11-21',
        issueDescription: 'Second stabilizer issue',
        loanerUnitId: uLoan2.id,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(c5Create.status).toBe(201);
    const emptyNonSerialReplace = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/warranty-claims/${c5Create.json.data.id}/move`,
      fx.token,
      {
        toStatus: 'SETTLED',
        version: c5Create.json.data.version,
        businessDate: '2026-11-21',
        settlement: 'REPLACE',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(emptyNonSerialReplace.status).toBe(409);
    expect(emptyNonSerialReplace.json.error.code).toBe('INSUFFICIENT_STOCK');

    // Opening a 3rd claim on 2-unit walkInLineId fails 409 UNIT_NOT_ELIGIBLE_FOR_CLAIM (P0 qty cap)
    const thirdWalkInClaim = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/warranty-claims',
      fx.token,
      {
        saleId: walkInSale.id,
        saleLineId: walkInLineId,
        claimDate: '2026-11-21',
        issueDescription: 'Third claim beyond sold qty',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(thirdWalkInClaim.status).toBe(409);
    expect(thirdWalkInClaim.json.error.code).toBe('UNIT_NOT_ELIGIBLE_FOR_CLAIM');

    // Opening Claim 6 on uRep1 trying to double-loan uLoan2 -> 409; using other claim's loaner as replacement -> 409
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/warranty-claims',
          fx.token,
          {
            inventoryUnitId: uRep1.id,
            claimDate: '2026-11-21',
            issueDescription: 'Double-loan attempt',
            loanerUnitId: uLoan2.id,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(409);

    const c6Create = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      '/api/v1/warranty-claims',
      fx.token,
      {
        inventoryUnitId: uRep1.id,
        claimDate: '2026-11-21',
        issueDescription: 'Cross-claim replacement block',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(c6Create.status).toBe(201);
    expect(
      (
        await apiJson(
          'POST',
          `/api/v1/warranty-claims/${c6Create.json.data.id}/move`,
          fx.token,
          {
            toStatus: 'SETTLED',
            version: c6Create.json.data.version,
            businessDate: '2026-11-21',
            settlement: 'REPLACE',
            replacementUnitId: uLoan2.id,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(409);

    // Assert exact GL split on Claim 3 refund journal lines
    await runInDurableObject(
      workerEnv.TENANT.get(workerEnv.TENANT.idFromName(fx.tenantId)),
      (_inst: TenantDO, state) => {
        const refEntryId = c3SettleRefund.json.data.refundJournalEntryId!;
        const lines = state.storage.sql
          .exec<{ account_code: string; amount_signed_minor: number }>(
            'SELECT account_code, amount_signed_minor FROM journal_lines WHERE entry_id = ?',
            refEntryId,
          )
          .toArray();
        const byAcct = new Map<string, number>();
        for (const l of lines) byAcct.set(l.account_code, (byAcct.get(l.account_code) ?? 0) + l.amount_signed_minor);
        expect(byAcct.get('WARRANTY_EXPENSE')).toBe(800_000);
        expect(byAcct.get('CASH:MAIN')).toBe(-100_000);
        expect(byAcct.get('AR')).toBe(-500_000);
        expect(byAcct.get('CUSTOMER_ADVANCE')).toBe(-200_000);
      },
    );

    await assertTrialBalanceBalanced(fx.tenantId);
  });

  it('3. D20 Security, RBAC Privacy, Concurrency, transactionSync Rollback, Control Guards, Global Search, Recycle Bin & v12->v13 Lifecycle', async () => {
    const fx = await seedShop('Sylhet Secure Warranty');
    const tenantB = await seedShop('Tenant B Isolated Shop');

    // Seed 2 purchases & 1 sale for Tenant A
    const purRes = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-05',
      lines: [
        {
          productId: fx.serialProductId,
          qty: 3000,
          unitPriceMinor: 2_700_000,
          serials: ['SYL-100', 'SYL_50%_LOAN', 'SYL-REP-3'],
        },
      ],
      payments: [{ accountCode: `BANK:${fx.bankAccountId}`, amountMinor: 8_100_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(purRes.status).toBe(201);
    const purA = decodePurchase(purRes.json).data;

    const availRes = await apiJson<{ data: { items: SerialUnitShape[] } }>(
      'GET',
      `/api/v1/serials/available/${fx.serialProductId}`,
      fx.token,
    );
    const u1 = availRes.json.data.items.find((u) => u.serialNo === 'SYL-100')!;
    const uLoan = availRes.json.data.items.find((u) => u.serialNo === 'SYL_50%_LOAN')!;
    const uRep = availRes.json.data.items.find((u) => u.serialNo === 'SYL-REP-3')!;

    const saleRes = await apiJson('POST', '/api/v1/sales', fx.token, {
      partyId: fx.customerId,
      businessDate: '2026-11-10',
      lines: [{ productId: fx.serialProductId, qtyMilli: 1000, serialUnitIds: [u1.id] }],
      payments: [{ accountCode: 'CASH:MAIN', amountMinor: 3_500_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(saleRes.status).toBe(201);

    // 1. Real transactionSync atomic rollback on ALL 3 warranty/serial write RPCs via failBeforeCommit
    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(fx.tenantId));
    const pur2NoSerialRes = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-11',
      lines: [{ productId: fx.serialProductId, qty: 1000, unitPriceMinor: 2_700_000 }],
      payments: [],
    }, { 'Idempotency-Key': generateUlid() });
    expect(pur2NoSerialRes.status).toBe(201);
    const pur2LineId = String(decodePurchase(pur2NoSerialRes.json).data.lines[0].id);

    const failSerialOp = generateUlid();
    const rbSerial = await stub.recordPurchaseSerials(
      fx.tenantId,
      fx.userId,
      failSerialOp,
      { purchaseLineId: pur2LineId, serials: ['ROLLBACK-SER'] },
      { failBeforeCommit: true },
    );
    expect(rbSerial.ok).toBe(false);
    if (!rbSerial.ok) expect(rbSerial.error.code).toBe('INJECTED_TX_FAILURE');

    const failCreateOp = generateUlid();
    const rbClaimCreate = await stub.createWarrantyClaim(
      fx.tenantId,
      fx.userId,
      failCreateOp,
      { inventoryUnitId: u1.id, claimDate: '2026-11-12', issueDescription: 'Should rollback', loanerUnitId: uLoan.id },
      { failBeforeCommit: true },
    );
    expect(rbClaimCreate.ok).toBe(false);
    if (!rbClaimCreate.ok) expect(rbClaimCreate.error.code).toBe('INJECTED_TX_FAILURE');

    await runInDurableObject(stub, (_inst: TenantDO, state) => {
      expect(
        state.storage.sql
          .exec<{ c: number }>("SELECT COUNT(*) AS c FROM inventory_units WHERE serial_no = 'ROLLBACK-SER'")
          .one().c,
      ).toBe(0);
      expect(state.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM warranty_claims').one().c).toBe(0);
      expect(state.storage.sql.exec<{ value: string }>("SELECT value FROM tenant_meta WHERE key = 'wrn_seq'").one().value).toBe('0');
      expect(
        state.storage.sql
          .exec<{ c: number }>(
            'SELECT COUNT(*) AS c FROM idempotency_keys WHERE operation_id IN (?, ?)',
            failSerialOp,
            failCreateOp,
          )
          .one().c,
      ).toBe(0);
    });

    // Create real claim with shared idempotency key for RBAC replay redaction check + test move rollback
    const claimOp = generateUlid();
    const realClaimBody = {
      inventoryUnitId: u1.id,
      claimDate: '2026-11-12',
      issueDescription: 'সার্ভিসিং প্রয়োজন',
      loanerUnitId: uLoan.id,
    };
    const claimRes = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      '/api/v1/warranty-claims',
      fx.token,
      realClaimBody,
      { 'Idempotency-Key': claimOp },
    );
    expect(claimRes.status).toBe(201);
    const claimId = claimRes.json.data.id;

    const failMoveOp = generateUlid();
    const rbMove = await stub.moveWarrantyClaim(
      fx.tenantId,
      fx.userId,
      claimId,
      failMoveOp,
      {
        toStatus: 'SETTLED',
        version: 1,
        businessDate: '2026-11-12',
        settlement: 'REPLACE',
        replacementUnitId: uRep.id,
      },
      { failBeforeCommit: true },
    );
    expect(rbMove.ok).toBe(false);

    // Move must not have mutated version, replacement, GL, or stock
    const stillReceived = await apiJson<{ data: ClaimDetailShape }>('GET', `/api/v1/warranty-claims/${claimId}`, fx.token);
    expect(stillReceived.status).toBe(200);
    expect(stillReceived.json.data.status).toBe('RECEIVED');
    expect(stillReceived.json.data.version).toBe(1);

    // Stale expected version -> 409 VERSION_CONFLICT
    const staleMove = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/warranty-claims/${claimId}/move`,
      fx.token,
      { toStatus: 'SENT_TO_SUPPLIER', version: 99 },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(staleMove.status).toBe(409);
    expect(staleMove.json.error.code).toBe('VERSION_CONFLICT');

    // Settle claim with REPLACE so replacementCostMinor is populated for cost-redaction RBAC check
    const moveSettle = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      `/api/v1/warranty-claims/${claimId}/move`,
      fx.token,
      {
        toStatus: 'SETTLED',
        version: 1,
        businessDate: '2026-11-12',
        settlement: 'REPLACE',
        replacementUnitId: uRep.id,
        recoveryMinor: 500_000,
        recoveryAccountCode: `BANK:${fx.bankAccountId}`,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(moveSettle.status).toBe(200);
    expect(moveSettle.json.data.replacementCostMinor).toBe(2_700_000);

    // Illegal transition SETTLED -> RECEIVED -> 409
    expect(
      (
        await apiJson(
          'POST',
          `/api/v1/warranty-claims/${claimId}/move`,
          fx.token,
          { toStatus: 'RECEIVED', version: moveSettle.json.data.version },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(409);

    // 2. RBAC, PII/Cost redaction & Anti-oracle 403
    const noPrivacyStaff = await createStaffWithPermissions(fx.token, 'Desk Clerk', [
      'sale.invoice.view',
      'sale.invoice.create',
      'inventory.stock.view',
    ]);
    // Staff has view & create warranty access (no party.customer.view, no inventory.cost.view, no sale.return.create)
    expect((await apiJson('GET', '/api/v1/warranty-claims/lookup?phone=01788', noPrivacyStaff.token)).status).toBe(403);

    const maskedDetail = await apiJson<{ data: ClaimDetailShape }>(
      'GET',
      `/api/v1/warranty-claims/${claimId}`,
      noPrivacyStaff.token,
    );
    expect(maskedDetail.status).toBe(200);
    expect(maskedDetail.json.data.customerPhone).toBeNull();
    expect(maskedDetail.json.data.replacementCostMinor).toBeNull();

    // Idempotency replay by non-privileged staff preserves redaction even when original op was created by owner!
    const maskedReplay = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      '/api/v1/warranty-claims',
      noPrivacyStaff.token,
      realClaimBody,
      { 'Idempotency-Key': claimOp },
    );
    expect(maskedReplay.status).toBe(201);
    expect(maskedReplay.json.data.customerPhone).toBeNull();

    // Viewer-only cannot POST/move warranty claims; unprivileged user gets 403 BEFORE 404 (anti-oracle!)
    const noPermStaff = await createStaffWithPermissions(fx.token, 'No Perm', ['recovery.view']);
    expect((await apiJson('GET', `/api/v1/warranty-claims/${generateUlid()}`, noPermStaff.token)).status).toBe(403);
    expect(
      (await apiJson('GET', `/api/v1/serials/progress/${generateUlid()}`, noPermStaff.token)).status,
    ).toBe(403);

    // 3. List filters, cursor, LIKE escaping, 400 malformed/duplicate params, streamed 413 without Content-Length
    const listAll = await apiJson<{
      items: Array<{ id: string; number: string }>;
      nextCursor: string | null;
      summary: { totalCount: number; openCount: number; settledCount: number };
    }>('GET', '/api/v1/warranty-claims?status=SETTLED&search=WRN-000001&limit=5', fx.token);
    expect(listAll.status).toBe(200);
    expect(listAll.json.items).toHaveLength(1);
    expect(listAll.json.items[0].number).toBe('WRN-000001');
    expect(listAll.json.summary.settledCount).toBe(1);

    // Malformed JSON, unknown query param, duplicate query param
    const malformedRes = await SELF.fetch('https://hisabiq.test/api/v1/warranty-claims', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fx.token}`, 'Content-Type': 'application/json' },
      body: '{bad',
    });
    expect(malformedRes.status).toBe(400);
    expect((await apiJson('GET', '/api/v1/warranty-claims?unknownParam=1', fx.token)).status).toBe(400);
    expect((await apiJson('GET', '/api/v1/warranty-claims?status=ALL&status=OPEN', fx.token)).status).toBe(400);

    // Streamed > 160 KiB body without declared Content-Length -> 413!
    const oversizedChunk = new TextEncoder().encode(
      JSON.stringify({ inventoryUnitId: u1.id, issueDescription: 'Z'.repeat(180 * 1024) }),
    );
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(oversizedChunk.subarray(0, 70_000));
        controller.enqueue(oversizedChunk.subarray(70_000));
        controller.close();
      },
    });
    const stream413 = await SELF.fetch('https://hisabiq.test/api/v1/warranty-claims', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${fx.token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': generateUlid(),
      },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    expect(stream413.status).toBe(413);

    // 4. Cross-tenant isolation (Tenant B cannot view Tenant A claim/serials)
    expect((await apiJson('GET', `/api/v1/warranty-claims/${claimId}`, tenantB.token)).status).toBe(404);
    expect((await apiJson('GET', `/api/v1/serials/progress/${purA.id}`, tenantB.token)).status).toBe(404);

    // 5. Global Search returns warrantyClaims & hides when missing sale.invoice.view
    const gSearch = await apiJson('GET', '/api/v1/search?q=WRN-000001', fx.token);
    expect(gSearch.status, `gSearch: ${JSON.stringify(gSearch.json)}`).toBe(200);
    const gDecoded = decodeGlobalSearchEnvelope(gSearch.json).data;
    expect(gDecoded.warrantyClaims?.[0]?.number).toBe('WRN-000001');
    const gHidden = await apiJson('GET', '/api/v1/search?q=WRN-000001', noPermStaff.token);
    expect(gHidden.status, `gHidden: ${JSON.stringify(gHidden.json)}`).toBe(200);
    expect(decodeGlobalSearchEnvelope(gHidden.json).data.warrantyClaims).toEqual([]);

    // 6. Recycle Bin PRODUCT hard-purge guard (inventory_units & warranty_claims prevent physical deletion)
    const archProd = await apiJson<{ data: { id: string } }>('POST', '/api/v1/recycle-bin/archive', fx.token, {
      entityKind: 'PRODUCT',
      sourceId: fx.serialProductId,
    });
    expect(archProd.status, `archProd: ${JSON.stringify(archProd.json)}`).toBe(201);
    const purgeProd = await apiJson<{ data: { hardDeletedSource: boolean } }>(
      'DELETE',
      `/api/v1/recycle-bin/${archProd.json.data.id}`,
      fx.token,
    );
    expect(purgeProd.status, `purgeProd: ${JSON.stringify(purgeProd.json)}`).toBe(200);
    expect(purgeProd.json.data.hardDeletedSource).toBe(false);
    // Product stays reachable for existing warranty claim detail queries!
    const afterPurgeClaim = await apiJson('GET', `/api/v1/warranty-claims/${claimId}`, fx.token);
    expect(afterPurgeClaim.status, `afterPurgeClaim: ${JSON.stringify(afterPurgeClaim.json)}`).toBe(200);

    // 7. Control D1 EXPIRED (402) & SUSPENDED (403)
    await workerEnv.CONTROL_DB.prepare("UPDATE subscriptions SET status = 'EXPIRED' WHERE tenant_id = ?")
      .bind(fx.tenantId)
      .run();
    const expRead = await apiJson('GET', '/api/v1/warranty-claims', fx.token);
    expect(expRead.status, `expRead: ${JSON.stringify(expRead.json)}`).toBe(200);
    const expWrite = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/warranty-claims',
      fx.token,
      { productId: fx.nonSerialProductId, issueDescription: 'Blocked when expired' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(expWrite.status, `expWrite: ${JSON.stringify(expWrite.json)}`).toBe(402);
    expect(expWrite.json.error.code).toBe('SUBSCRIPTION_EXPIRED');

    await workerEnv.CONTROL_DB.prepare("UPDATE tenants SET status = 'SUSPENDED' WHERE id = ?").bind(fx.tenantId).run();
    expect((await apiJson('GET', '/api/v1/warranty-claims', fx.token)).status).toBe(403);

    await workerEnv.CONTROL_DB.prepare("UPDATE subscriptions SET status = 'ACTIVE' WHERE tenant_id = ?")
      .bind(fx.tenantId)
      .run();
    await workerEnv.CONTROL_DB.prepare("UPDATE tenants SET status = 'ACTIVE' WHERE id = ?").bind(fx.tenantId).run();

    // 8. Backup Export -> Step-up Reset -> Restore v13 -> Restore synthetic v12 Archive (backfill WARRANTY_EXPENSE & wrn_seq)
    const exp13 = await apiJson<{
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
    }>('POST', '/api/v1/backup/export', fx.token, {});
    expect(exp13.status, `exp13: ${JSON.stringify(exp13.json)}`).toBe(200);
    expect(exp13.json.data.archive.payload.schemaVersion).toBe(TENANT_MIGRATIONS.length);

    const resetRes = await apiJson('POST', '/api/v1/backup/reset', fx.token, {
      currentPassword: fx.password,
      confirmationPhrase: 'RESET Sylhet Secure Warranty',
      note: 'Reset phase 7C-1 verification',
    });
    expect(resetRes.status, `resetRes: ${JSON.stringify(resetRes.json)}`).toBe(200);
    expect((await apiJson<{ items: unknown[] }>('GET', '/api/v1/warranty-claims', fx.token)).json.items).toHaveLength(0);

    const restoreV13 = await apiJson('POST', '/api/v1/backup/restore', fx.token, {
      archive: exp13.json.data.archive,
      currentPassword: fx.password,
      confirmationPhrase: 'RESTORE Sylhet Secure Warranty',
      note: 'Restore v13 archive',
    });
    expect(restoreV13.status, `restoreV13: ${JSON.stringify(restoreV13.json)}`).toBe(200);
    const postRestoreClaim = await apiJson('GET', `/api/v1/warranty-claims/${claimId}`, fx.token);
    expect(postRestoreClaim.status, `postRestoreClaim: ${JSON.stringify(postRestoreClaim.json)}`).toBe(200);

    // Synthetic v12 archive (drops v13 tables, WARRANTY_EXPENSE account, and wrn_seq)
    const v12Payload = JSON.parse(JSON.stringify(exp13.json.data.archive.payload)) as typeof exp13.json.data.archive.payload;
    v12Payload.schemaVersion = 12;
    delete v12Payload.tables.inventory_units;
    delete v12Payload.tables.warranty_claims;
    delete v12Payload.tables.warranty_claim_events;
    v12Payload.tables.tenant_meta = (v12Payload.tables.tenant_meta ?? []).filter((r) => r.key !== 'wrn_seq');
    v12Payload.tables.accounts_gl = (v12Payload.tables.accounts_gl ?? []).filter(
      (r) => r.code !== 'WARRANTY_EXPENSE',
    );
    // Keep journal lines consistent when stripping v13 entries referencing WARRANTY_EXPENSE
    const v13JournalIds = new Set(
      (v12Payload.tables.journal_lines ?? [])
        .filter((l) => l.account_code === 'WARRANTY_EXPENSE')
        .map((l) => String(l.entry_id)),
    );
    v12Payload.tables.journal_lines = (v12Payload.tables.journal_lines ?? []).filter(
      (l) => !v13JournalIds.has(String(l.entry_id)),
    );
    v12Payload.tables.journal_entries = (v12Payload.tables.journal_entries ?? []).filter(
      (e) => !v13JournalIds.has(String(e.id)),
    );
    const v12Buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(v12Payload)));
    const v12Checksum = Array.from(new Uint8Array(v12Buf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    const restoreV12 = await apiJson('POST', '/api/v1/backup/restore', fx.token, {
      archive: { payload: v12Payload, checksumSha256: v12Checksum },
      currentPassword: fx.password,
      confirmationPhrase: 'RESTORE Sylhet Secure Warranty',
      note: 'Legacy v12 archive backfill check',
    });
    expect(restoreV12.status, `restoreV12: ${JSON.stringify(restoreV12.json)}`).toBe(200);

    await runInDurableObject(stub, (_inst: TenantDO, state) => {
      const we = state.storage.sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM accounts_gl WHERE code = 'WARRANTY_EXPENSE'")
        .one().c;
      expect(we).toBe(1);
      const seq = state.storage.sql
        .exec<{ value: string }>("SELECT value FROM tenant_meta WHERE key = 'wrn_seq'")
        .one().value;
      expect(seq).toBe('0');
    });

    // 9. Live v12 -> v13 TenantDO Migration under PRAGMA foreign_keys = ON preserving legacy product_serials
    const v12MigTenantId = generateUlid();
    const v12Stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(v12MigTenantId));
    await runInDurableObject(v12Stub, (_inst: TenantDO, state) => {
      const sql = state.storage.sql;
      sql.exec('PRAGMA foreign_keys = OFF');
      const tables = sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
        )
        .toArray();
      for (const t of tables) sql.exec(`DROP TABLE IF EXISTS "${t.name}"`);
      sql.exec('PRAGMA foreign_keys = ON');
      for (const m of TENANT_MIGRATIONS.filter((x) => x.version <= 12)) {
        for (const stmt of m.statements) sql.exec(stmt);
        sql.exec(
          'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
          m.version,
          m.name,
          '2026-12-04T00:00:00.000Z',
        );
      }

      const legacyProdId = generateUlid();
      sql.exec(
        `INSERT INTO products (id, sku, name, stock_qty_milli, unit_cost_subminor, unit_price_minor, purchase_price_minor)
         VALUES (?, 'LEG-1', 'Legacy Item', 1000, 100000, 3000, 1000)`,
        legacyProdId,
      );
      sql.exec(
        `INSERT INTO product_serials (id, product_id, serial_number, status, created_at, updated_at)
         VALUES (?, ?, 'LEGACY-SER-99', 'IN_STOCK', '2026-12-04T00:00:00.000Z', '2026-12-04T00:00:00.000Z')`,
        generateUlid(),
        legacyProdId,
      );

      const v13 = TENANT_MIGRATIONS.find((x) => x.version === 13);
      expect(v13).toBeDefined();
      for (const stmt of v13 ? v13.statements : []) sql.exec(stmt);
      sql.exec(
        'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
        13,
        v13 ? v13.name : '0013_warranty_serials',
        '2026-12-06T00:00:00.000Z',
      );

      expect(
        sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM product_serials WHERE serial_number = 'LEGACY-SER-99'").one().c,
      ).toBe(1);
      expect(
        sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM accounts_gl WHERE code = 'WARRANTY_EXPENSE'").one().c,
      ).toBe(1);
      expect(sql.exec<{ value: string }>("SELECT value FROM tenant_meta WHERE key = 'wrn_seq'").one().value).toBe('0');
    });

    await assertTrialBalanceBalanced(fx.tenantId);
  });

  it('4. Exhaustive HTTP 400/403/404/409 boundaries, list filters/cursor pagination, LOAN account & supplier guards', async () => {
    const fx = await seedShop('Rajshahi Boundary Shop');

    // Create inactive supplier, LOAN account, serialized/non-serial purchases, voided purchase, voided sale, returned sale
    const sup2Res = await apiJson<{ data: { id: string; version: number } }>(
      'POST',
      '/api/v2/parties',
      fx.token,
      {
        selectedRole: 'SUPPLIER',
        roles: ['SUPPLIER'],
        name: 'Inactive Dist',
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
    expect(sup2Res.status).toBe(201);
    const inactiveSupId = sup2Res.json.data.id;
    const inactRes = await apiJson('POST', `/api/v2/parties/${inactiveSupId}/status`, fx.token, {
      status: 'INACTIVE',
      selectedRole: 'SUPPLIER',
      version: sup2Res.json.data.version,
    });
    expect(inactRes.status, `inactSup: ${JSON.stringify(inactRes.json)}`).toBe(200);

    const loanAcctRes = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/money/accounts',
      fx.token,
      {
        name: 'Owner Loan Acct',
        type: 'LOAN',
        holderName: 'Owner',
        openingAmountMinor: 500_000,
        openingDate: '2026-10-01',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(loanAcctRes.status, `loanAcct: ${JSON.stringify(loanAcctRes.json)}`).toBe(201);
    const loanWireCode = `LOAN:${loanAcctRes.json.data.id}`;

    // Purchase 1: fractional qty serialized + integer serialized + other serial + non-serial
    const purMainRes = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-02',
      lines: [
        {
          productId: fx.serialProductId,
          qty: 3000,
          unitPriceMinor: 2_500_000,
          serials: ['RAJ_50%', 'RAJ-S2', 'RAJ-L1'],
        },
        {
          productId: fx.otherSerialProductId,
          qty: 1000,
          unitPriceMinor: 1_100_000,
          serials: ['RAJ-OTH-1'],
        },
        {
          productId: fx.nonSerialProductId,
          qty: 2000,
          unitPriceMinor: 200_000,
        },
      ],
      payments: [{ accountCode: `BANK:${fx.bankAccountId}`, amountMinor: 9_000_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(purMainRes.status).toBe(201);

    const purFracRes = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-02',
      lines: [{ productId: fx.serialProductId, qty: 1500, unitPriceMinor: 2_500_000 }],
      payments: [],
    }, { 'Idempotency-Key': generateUlid() });
    expect(purFracRes.status).toBe(201);
    const purFracLineId = String(decodePurchase(purFracRes.json).data.lines[0].id);

    const purToVoidRes = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-02',
      lines: [{ productId: fx.serialProductId, qty: 1000, unitPriceMinor: 2_500_000 }],
      payments: [],
    }, { 'Idempotency-Key': generateUlid() });
    expect(purToVoidRes.status).toBe(201);
    const purToVoid = decodePurchase(purToVoidRes.json).data;
    const purToVoidLineId = String(purToVoid.lines[0].id);
    expect(
      (
        await apiJson('POST', `/api/v1/purchases/${purToVoid.id}/void`, fx.token, {
          expectedVersion: 1,
          reason: 'Voided for serial check',
        })
      ).status,
    ).toBe(200);

    // Purchase-serial error guards: voided purchase (409) & non-integer qty (409) & HTTP validation boundaries (400)
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/serials',
          fx.token,
          { purchaseLineId: purToVoidLineId, serials: ['VOIDED-P'] },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/serials',
          fx.token,
          { purchaseLineId: purFracLineId, serials: ['FRAC-1'] },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(409);
    expect((await apiJson('POST', '/api/v1/serials', fx.token, [])).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/serials', fx.token, { purchaseLineId: 'bad', serials: [] })).status).toBe(400);
    expect(
      (await apiJson('POST', '/api/v1/serials', fx.token, { purchaseLineId: purFracLineId, serials: ['A', 'a'], extra: 1 }))
        .status,
    ).toBe(400);
    expect(
      (
        await apiJson('POST', '/api/v1/serials', fx.token, {
          purchaseLineId: purFracLineId,
          serials: ['DUP-REQ', 'DUP-REQ'],
        })
      ).status,
    ).toBe(400);
    expect(
      (await apiJson('POST', '/api/v1/serials', fx.token, { purchaseLineId: purFracLineId, serials: ['bad\x07c'] })).status,
    ).toBe(400);

    expect((await apiJson('GET', `/api/v1/serials/available/${fx.serialProductId}?limit=0`, fx.token)).status).toBe(400);
    expect((await apiJson('GET', `/api/v1/serials/available/${fx.serialProductId}?limit=501`, fx.token)).status).toBe(400);
    expect((await apiJson('GET', `/api/v1/serials/available/${fx.serialProductId}?limit=abc`, fx.token)).status).toBe(400);
    expect(
      (await apiJson('GET', `/api/v1/serials/available/${fx.serialProductId}?search=${'x'.repeat(121)}`, fx.token)).status,
    ).toBe(400);

    const unitsRes = await apiJson<{ data: { items: SerialUnitShape[] } }>(
      'GET',
      `/api/v1/serials/available/${fx.serialProductId}`,
      fx.token,
    );
    const bySer = new Map(unitsRes.json.data.items.map((u) => [u.serialNo, u]));
    const uS1 = bySer.get('RAJ_50%')!;
    const uS2 = bySer.get('RAJ-S2')!;
    const uL1 = bySer.get('RAJ-L1')!;
    const otherRes = await apiJson<{ data: { items: SerialUnitShape[] } }>(
      'GET',
      `/api/v1/serials/available/${fx.otherSerialProductId}`,
      fx.token,
    );
    const uOther = otherRes.json.data.items[0];

    // Voided sale, returned non-serial sale, and active sale for boundary checks
    const saleVoidedRes = await apiJson('POST', '/api/v1/sales', fx.token, {
      partyId: fx.customerId,
      businessDate: '2026-11-05',
      lines: [{ productId: fx.nonSerialProductId, qtyMilli: 1000 }],
      payments: [],
    }, { 'Idempotency-Key': generateUlid() });
    const saleVoided = decodeSalesInvoiceDetail(saleVoidedRes.json).data;
    const saleVoidedLineId = String(saleVoided.lines[0].id);
    expect(
      (await apiJson('POST', `/api/v1/sales/${saleVoided.id}/void`, fx.token, { expectedVersion: 1, reason: 'Void' })).status,
    ).toBe(200);

    const saleActiveRes = await apiJson('POST', '/api/v1/sales', fx.token, {
      partyId: fx.customerId,
      businessDate: '2026-11-06',
      lines: [
        { productId: fx.serialProductId, qtyMilli: 2000, serialUnitIds: [uS1.id, uS2.id] },
        { productId: fx.nonSerialProductId, qtyMilli: 2000 },
      ],
      payments: [{ accountCode: 'CASH:MAIN', amountMinor: 7_000_000 }], // 800,000 AR due
    }, { 'Idempotency-Key': generateUlid() });
    expect(saleActiveRes.status).toBe(201);
    const saleActive = decodeSalesInvoiceDetail(saleActiveRes.json).data;
    const activeSerialLineId = String(saleActive.lines[0].id);
    const activeNonSerialLineId = String(saleActive.lines[1].id);

    // Return 1 non-serial unit, then keep 1 unit available to claim — and test full-return block on separate sale
    const saleRetAllRes = await apiJson('POST', '/api/v1/sales', fx.token, {
      partyId: fx.customerId,
      businessDate: '2026-11-06',
      lines: [{ productId: fx.otherSerialProductId, qtyMilli: 1000, serialUnitIds: [uOther.id] }],
      payments: [],
    }, { 'Idempotency-Key': generateUlid() });
    expect(saleRetAllRes.status).toBe(201);
    const saleRetAll = decodeSalesInvoiceDetail(saleRetAllRes.json).data;
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/sales-returns',
          fx.token,
          {
            saleId: saleRetAll.id,
            businessDate: '2026-11-06',
            reason: 'OTHER',
            lines: [{ saleLineId: String(saleRetAll.lines[0].id), qty: 1000, serialUnitIds: [uOther.id] }],
            refundMinor: 0,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(201);

    // Lookup & List 400 validation boundaries
    for (const badLookup of [
      '/api/v1/warranty-claims/lookup',
      '/api/v1/warranty-claims/lookup?serial=%20%20',
      '/api/v1/warranty-claims/lookup?serial=abc%0A',
      `/api/v1/warranty-claims/lookup?phone=${'9'.repeat(41)}`,
    ]) {
      expect((await apiJson('GET', badLookup, fx.token)).status, badLookup).toBe(400);
    }

    for (const badList of [
      '/api/v1/warranty-claims?status=NOPE',
      '/api/v1/warranty-claims?openOnly=maybe',
      `/api/v1/warranty-claims?search=${'a'.repeat(121)}`,
      '/api/v1/warranty-claims?fromDate=2026-99-01',
      '/api/v1/warranty-claims?fromDate=2026-11-10&toDate=2026-11-01',
      '/api/v1/warranty-claims?cursor=bad-ulid',
      `/api/v1/warranty-claims?cursor=${generateUlid()}`,
      '/api/v1/warranty-claims?limit=0',
      '/api/v1/warranty-claims?limit=101',
    ]) {
      expect((await apiJson('GET', badList, fx.token)).status, badList).toBe(400);
    }

    // Create 400 / 404 / 409 validation & store boundaries
    for (const [payload, expectedStatus, tag] of [
      [{ issueDescription: 'missing source' }, 400, 'no source'],
      [{ inventoryUnitId: uS1.id, issueDescription: '   ' }, 400, 'blank issue'],
      [{ inventoryUnitId: uS1.id, issueDescription: 'x', claimDate: '2026-02-31' }, 400, 'bad claimDate'],
      [{ inventoryUnitId: uS1.id, issueDescription: 'x', handling: 'AIR' }, 400, 'bad handling'],
      [{ inventoryUnitId: uS1.id, issueDescription: 'x', route: 'DIRECT' }, 400, 'bad route'],
      [{ inventoryUnitId: uS1.id, issueDescription: 'x', claimDate: '2026-11-10', expectedDate: '2026-11-01' }, 400, 'expected<claim'],
      [{ inventoryUnitId: uS1.id, issueDescription: 'x', claimDate: '2026-11-01' }, 400, 'claim<sold'],
      [{ inventoryUnitId: generateUlid(), issueDescription: 'x' }, 404, 'missing unit'],
      [{ inventoryUnitId: uS1.id, productId: fx.otherSerialProductId, issueDescription: 'x' }, 400, 'wrong prod'],
      [{ inventoryUnitId: uS1.id, saleId: generateUlid(), issueDescription: 'x' }, 400, 'wrong sale'],
      [{ inventoryUnitId: uS1.id, saleLineId: generateUlid(), issueDescription: 'x' }, 400, 'wrong saleLine'],
      [{ inventoryUnitId: uOther.id, issueDescription: 'x' }, 409, 'available/returned unit cannot be claimed'],
      [{ inventoryUnitId: uS1.id, issueDescription: 'x', supplierPartyId: generateUlid() }, 404, 'missing sup'],
      [{ inventoryUnitId: uS1.id, issueDescription: 'x', supplierPartyId: inactiveSupId }, 409, 'inactive sup'],
      [{ inventoryUnitId: uS1.id, issueDescription: 'x', loanerUnitId: generateUlid() }, 404, 'missing loaner'],
      [{ inventoryUnitId: uS1.id, issueDescription: 'x', loanerUnitId: uS1.id }, 400, 'self loaner'],
      [{ inventoryUnitId: uS1.id, issueDescription: 'x', loanerUnitId: uS2.id }, 409, 'sold loaner'],
      [{ saleId: generateUlid(), saleLineId: activeNonSerialLineId, issueDescription: 'x' }, 404, 'missing sale'],
      [{ saleId: saleVoided.id, saleLineId: saleVoidedLineId, issueDescription: 'x' }, 409, 'voided sale'],
      [{ saleId: saleActive.id, saleLineId: generateUlid(), issueDescription: 'x' }, 404, 'missing saleLine'],
      [{ saleId: saleActive.id, saleLineId: activeSerialLineId, issueDescription: 'x' }, 400, 'serial required on serialized line'],
    ] as const) {
      const r = await apiJson('POST', '/api/v1/warranty-claims', fx.token, payload, {
        'Idempotency-Key': generateUlid(),
      });
      expect(r.status, `${tag}: ${JSON.stringify(r.json)}`).toBe(expectedStatus);
    }

    // Create 2 real claims for pagination & move error matrix: Claim A (serialized uS1) + Claim B (non-serialized)
    const cARes = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      '/api/v1/warranty-claims',
      fx.token,
      { inventoryUnitId: uS1.id, claimDate: '2026-11-10', issueDescription: 'Fault A_50%' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(cARes.status).toBe(201);
    const cA = cARes.json.data;

    const cBRes = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      '/api/v1/warranty-claims',
      fx.token,
      { saleId: saleActive.id, saleLineId: activeNonSerialLineId, claimDate: '2026-11-12', issueDescription: 'Fault B' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(cBRes.status).toBe(201);
    const cB = cBRes.json.data;

    // Duplicate non-serial claim on same sale line blocked if qty <= open claims? Verify open non-serial claim works or moves
    // List filters + ESCAPED LIKE + cursor pagination across page 1 & page 2!
    const p1 = await apiJson<{ items: ClaimDetailShape[]; nextCursor: string | null; summary: { openCount: number } }>(
      'GET',
      '/api/v1/warranty-claims?openOnly=false&fromDate=2026-11-01&toDate=2026-11-30&limit=1',
      fx.token,
    );
    expect(p1.status).toBe(200);
    expect(p1.json.items).toHaveLength(1);
    expect(p1.json.nextCursor).toBeTruthy();

    const p2 = await apiJson<{ items: ClaimDetailShape[]; nextCursor: string | null }>(
      'GET',
      `/api/v1/warranty-claims?cursor=${p1.json.nextCursor}&limit=1`,
      fx.token,
    );
    expect(p2.status).toBe(200);
    expect(p2.json.items).toHaveLength(1);
    expect(p2.json.items[0].id).not.toBe(p1.json.items[0].id);

    const searchEsc = await apiJson<{ items: ClaimDetailShape[] }>(
      'GET',
      `/api/v1/warranty-claims?openOnly=true&search=${encodeURIComponent('RAJ_50%')}`,
      fx.token,
    );
    expect(searchEsc.json.items.map((x) => x.id)).toEqual([cA.id]);

    expect((await apiJson('GET', '/api/v1/warranty-claims/bad-ulid', fx.token)).status).toBe(400);
    expect((await apiJson('GET', `/api/v1/warranty-claims/${generateUlid()}`, fx.token)).status).toBe(404);

    // Exhaustive Move validation & store errors on Claim A and Claim B
    expect((await apiJson('POST', '/api/v1/warranty-claims/bad-ulid/move', fx.token, { toStatus: 'SETTLED', version: 1, settlement: 'REPAIR' }, { 'Idempotency-Key': generateUlid() })).status).toBe(400);
    expect((await apiJson('POST', `/api/v1/warranty-claims/${cA.id}/move`, fx.token, { toStatus: 'SENT_TO_SUPPLIER', version: 1 })).status).toBe(400);
    expect((await apiJson('POST', `/api/v1/warranty-claims/${generateUlid()}/move`, fx.token, { toStatus: 'SETTLED', version: 1, settlement: 'REPAIR' }, { 'Idempotency-Key': generateUlid() })).status).toBe(404);

    for (const [claimTarget, body, expectedStatus, tag] of [
      [cA, { toStatus: 'BAD', version: 1 }, 400, 'bad toStatus'],
      [cA, { toStatus: 'SETTLED', version: 1 }, 400, 'settled without settlement'],
      [cA, { toStatus: 'SENT_TO_SUPPLIER', version: 1, settlement: 'REPAIR' }, 400, 'settlement on non-terminal'],
      [cA, { toStatus: 'REJECTED', version: 1, settlement: 'REPAIR' }, 400, 'rejected with REPAIR'],
      [cA, { toStatus: 'SENT_TO_SUPPLIER', version: 1, loanerAction: 'ISSUE' }, 400, 'ISSUE without unit'],
      [cA, { toStatus: 'SENT_TO_SUPPLIER', version: 1, loanerAction: 'RETURN', loanerUnitId: uL1.id }, 400, 'RETURN with unit'],
      [cA, { toStatus: 'SENT_TO_SUPPLIER', version: 1, loanerAction: 'RETURN' }, 409, 'no active loaner'],
      [cA, { toStatus: 'SENT_TO_SUPPLIER', version: 1, loanerAction: 'ISSUE', loanerUnitId: generateUlid() }, 404, 'missing move loaner'],
      [cA, { toStatus: 'SENT_TO_SUPPLIER', version: 1, loanerAction: 'ISSUE', loanerUnitId: uS2.id }, 409, 'sold move loaner'],
      [cA, { toStatus: 'SENT_TO_SUPPLIER', version: 1, businessDate: '2026-11-01' }, 400, 'businessDate < claimDate'],
      [cA, { toStatus: 'SENT_TO_SUPPLIER', version: 1, expectedDate: '2026-11-01' }, 400, 'expectedDate < claimDate'],
      [cA, { toStatus: 'SETTLED', version: 1, settlement: 'REPLACE' }, 400, 'serialized REPLACE missing unit'],
      [cA, { toStatus: 'SETTLED', version: 1, settlement: 'REPLACE', replacementUnitId: generateUlid() }, 404, 'missing replace unit'],
      [cA, { toStatus: 'SETTLED', version: 1, settlement: 'REPLACE', replacementUnitId: uS2.id }, 409, 'sold replace unit'],
      [cA, { toStatus: 'SETTLED', version: 1, settlement: 'REPLACE', replacementUnitId: uS1.id }, 409, 'self replace unit'],
      [cB, { toStatus: 'SETTLED', version: 1, settlement: 'REPLACE', replacementUnitId: uL1.id }, 400, 'non-serial REPLACE with unitId'],
      [cB, { toStatus: 'SETTLED', version: 1, settlement: 'REFUND' }, 400, 'refund with 0 amounts'],
      [cB, { toStatus: 'SETTLED', version: 1, settlement: 'REPAIR', recoveryMinor: 1000 }, 400, 'recovery missing acct'],
      [cB, { toStatus: 'SETTLED', version: 1, settlement: 'REPAIR', recoveryMinor: 1000, recoveryAccountCode: loanWireCode }, 400, 'recovery LOAN acct'],
      [cB, { toStatus: 'SETTLED', version: 1, settlement: 'REFUND', refundMinor: 1000, refundAccountCode: loanWireCode }, 400, 'refund LOAN acct'],
    ] as const) {
      const r = await apiJson('POST', `/api/v1/warranty-claims/${claimTarget.id}/move`, fx.token, body, {
        'Idempotency-Key': generateUlid(),
      });
      expect(r.status, `${tag}: ${JSON.stringify(r.json)}`).toBe(expectedStatus);
    }

    // RBAC prefix & permission denials on move (no sale.return.create, no bank.account.view, no cash.account.view)
    const cashOnlyStaff = await createStaffWithPermissions(fx.token, 'Cash NoBank', [
      'sale.invoice.view',
      'sale.invoice.create',
      'sale.return.create',
      'cash.account.view',
    ]);
    expect(
      (
        await apiJson(
          'POST',
          `/api/v1/warranty-claims/${cB.id}/move`,
          cashOnlyStaff.token,
          { toStatus: 'SETTLED', version: 1, settlement: 'REFUND', refundMinor: 10_000, refundAccountCode: `BANK:${fx.bankAccountId}` },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(403);

    const noReturnStaff = await createStaffWithPermissions(fx.token, 'No Return Perm', [
      'sale.invoice.view',
      'sale.invoice.create',
    ]);
    expect(
      (
        await apiJson(
          'POST',
          `/api/v1/warranty-claims/${cB.id}/move`,
          noReturnStaff.token,
          { toStatus: 'SETTLED', version: 1, settlement: 'REFUND', refundCreditMinor: 10_000 },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(403);

    // Move Claim A: issue loaner uL1 + clear supplierPartyId: null + test LOANER_ALREADY_ISSUED + move idempotency replay
    const moveIssue = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      `/api/v1/warranty-claims/${cA.id}/move`,
      fx.token,
      {
        toStatus: 'SENT_TO_SUPPLIER',
        version: 1,
        supplierPartyId: null,
        loanerAction: 'ISSUE',
        loanerUnitId: uL1.id,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(moveIssue.status).toBe(200);
    expect(
      (
        await apiJson(
          'POST',
          `/api/v1/warranty-claims/${cA.id}/move`,
          fx.token,
          {
            toStatus: 'SENT_TO_SUPPLIER',
            version: moveIssue.json.data.version,
            loanerAction: 'ISSUE',
            loanerUnitId: uL1.id,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(409);

    // Credit-only refund (refundMinor: 0, refundCreditMinor: 100_000) with idempotency replay redaction check!
    const creditMoveOp = generateUlid();
    const creditRefundBody = {
      toStatus: 'SETTLED',
      version: cB.version,
      businessDate: '2026-11-15',
      settlement: 'REFUND',
      refundCreditMinor: 100_000,
    };
    const moveCredit = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      `/api/v1/warranty-claims/${cB.id}/move`,
      fx.token,
      creditRefundBody,
      { 'Idempotency-Key': creditMoveOp },
    );
    expect(moveCredit.status, `creditRefund: ${JSON.stringify(moveCredit.json)}`).toBe(200);

    // Replay move idempotently as cashOnlyStaff (no party.customer.view -> customerPhone redacted to null)
    const moveCreditReplay = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      `/api/v1/warranty-claims/${cB.id}/move`,
      cashOnlyStaff.token,
      creditRefundBody,
      { 'Idempotency-Key': creditMoveOp },
    );
    expect(moveCreditReplay.status).toBe(200);
    expect(moveCreditReplay.json.data.customerPhone).toBeNull();

    // Phone search in listWarrantyClaims matches only for callers with party.customer.view
    const ownerPhoneSearch = await apiJson<{ items: ClaimDetailShape[] }>(
      'GET',
      `/api/v1/warranty-claims?search=${encodeURIComponent(fx.customerPhone)}`,
      fx.token,
    );
    expect(ownerPhoneSearch.status).toBe(200);
    expect(ownerPhoneSearch.json.items).toHaveLength(2);
    const noPhoneSearch = await apiJson<{ items: ClaimDetailShape[] }>(
      'GET',
      `/api/v1/warranty-claims?search=${encodeURIComponent(fx.customerPhone)}`,
      noReturnStaff.token,
    );
    expect(noPhoneSearch.status).toBe(200);
    expect(noPhoneSearch.json.items).toHaveLength(0);

    await assertTrialBalanceBalanced(fx.tenantId);
  });

  it('5. Adversarial Audit Fixes: Double-Refund Cap, Purchase Return Lot/Deficit Guards, Track-Serial/Adjustment Locks, Daybook & Meta Redaction', async () => {
    const fx = await seedShop('Khulna Audit Verification');

    // Create a Box unit & multi-unit serialized product + zero-stock product for tracks_serial toggle check
    const uBoxRes = await apiJson('POST', '/api/v1/catalog/units', fx.token, { name: 'Box7C' });
    expect(uBoxRes.status).toBe(201);
    const catRes = await apiJson<{ data: { units: Array<{ id: string; name: string }> } }>(
      'GET',
      '/api/v1/catalog',
      fx.token,
    );
    const boxUnitId = catRes.json.data.units.find((u) => u.name === 'Box7C')?.id ?? '';
    expect(boxUnitId).toBeTruthy();

    const multiSerialProdRes = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/products/rich',
      fx.token,
      {
        name: 'LED Panel Pack (1 Box = 2 Pcs)',
        nameBn: null,
        productType: 'STANDARD',
        sku: 'LED-BOX-2',
        barcode: null,
        description: null,
        baseUnitId: fx.baseUnitId,
        brandId: null,
        categoryId: null,
        sellingPriceMinor: 50_000,
        purchasePriceMinor: 30_000,
        minStockQty: 0,
        defaultDiscountType: null,
        defaultDiscountValue: null,
        offerEnabled: false,
        offerPriceMinor: null,
        offerStartDate: null,
        offerEndDate: null,
        tracksExpiry: false,
        tracksSerial: true,
        conversionUnitId: boxUnitId,
        conversionFactorQty: 2000,
        usualSupplierId: fx.supplierId,
        minOrderQty: null,
        warrantyMonths: 12,
        supplierWarrantyMonths: 12,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(multiSerialProdRes.status).toBe(201);
    const multiSerialProdId = multiSerialProdRes.json.data.id;

    // 1. Purchase with Box unit (qty: 2000 Box -> 4000 base Pcs = 4 serials), duplicate inline serial check
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/purchases',
          fx.token,
          {
            supplierPartyId: fx.supplierId,
            businessDate: '2026-11-01',
            lines: [
              { productId: fx.serialProductId, qty: 2000, unitPriceMinor: 2_000_000, serials: ['DUP-1', 'DUP-2'] },
              { productId: fx.serialProductId, qty: 1000, unitPriceMinor: 2_000_000, serials: ['dup-1'] },
            ],
            payments: [],
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);

    const multiPurRes = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-01',
      lines: [
        {
          productId: multiSerialProdId,
          qty: 2000,
          purchaseUnitId: boxUnitId,
          unitPriceMinor: 60_000,
          serials: ['MB-1', 'MB-2', 'MB-3', 'MB-4'],
        },
        {
          productId: fx.nonSerialProductId,
          qty: 4000,
          unitPriceMinor: 200_000,
        },
      ],
      payments: [{ accountCode: `BANK:${fx.bankAccountId}`, amountMinor: 920_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(multiPurRes.status).toBe(201);
    const multiPur = decodePurchase(multiPurRes.json).data;
    expect(multiPur.lines[0].qty).toBe(4000);

    // Purchase 2 for fx.serialProductId with 3 serials: sell LOT-U1 & LOT-U2, return LOT-U1 via SALES_RETURN, keeping LOT-U3 in original lot to test Purchase Return lot scoping!
    const lotPurRes = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-02',
      lines: [
        { productId: fx.serialProductId, qty: 3000, unitPriceMinor: 2_400_000, serials: ['LOT-U1', 'LOT-U2', 'LOT-U3'] },
      ],
      payments: [],
    }, { 'Idempotency-Key': generateUlid() });
    expect(lotPurRes.status).toBe(201);
    const lotPur = decodePurchase(lotPurRes.json).data;
    const lotPurLineId = String(lotPur.lines[0].id);

    const availLotUnits = await apiJson<{ data: { items: SerialUnitShape[] } }>(
      'GET',
      `/api/v1/serials/available/${fx.serialProductId}`,
      fx.token,
    );
    const uLot1 = availLotUnits.json.data.items.find((u) => u.serialNo === 'LOT-U1')!;
    const uLot2 = availLotUnits.json.data.items.find((u) => u.serialNo === 'LOT-U2')!;
    const uLot3 = availLotUnits.json.data.items.find((u) => u.serialNo === 'LOT-U3')!;

    // Duplicate active serial on a separate new purchase rejected (409 DUPLICATE_SERIAL)
    const dupActivePur = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/purchases',
      fx.token,
      {
        supplierPartyId: fx.supplierId,
        businessDate: '2026-11-03',
        lines: [{ productId: fx.serialProductId, qty: 1000, unitPriceMinor: 2_400_000, serials: ['lot-u1'] }],
        payments: [],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(dupActivePur.status).toBe(409);
    expect(dupActivePur.json.error.code).toBe('DUPLICATE_SERIAL');

    // 2. P1 Finding #2: Unserialized Purchase + Partial Purchase Return reduces serial capacity in /serials & /progress
    const unSerPurRes = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-03',
      lines: [{ productId: fx.otherSerialProductId, qty: 3000, unitPriceMinor: 1_000_000 }],
      payments: [],
    }, { 'Idempotency-Key': generateUlid() });
    expect(unSerPurRes.status).toBe(201);
    const unSerPur = decodePurchase(unSerPurRes.json).data;
    const unSerLineId = String(unSerPur.lines[0].id);

    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/purchase-returns',
          fx.token,
          {
            purchaseId: unSerPur.id,
            businessDate: '2026-11-03',
            reason: 'OTHER',
            lines: [{ purchaseLineId: unSerLineId, qty: 1000 }],
            receivedMinor: 0,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(201);

    const progAfterRet = await apiJson<{ data: { lines: Array<{ qty: number; remaining: number }> } }>(
      'GET',
      `/api/v1/serials/progress/${unSerPur.id}`,
      fx.token,
    );
    expect(progAfterRet.status).toBe(200);
    expect(progAfterRet.json.data.lines[0].qty).toBe(2);
    expect(progAfterRet.json.data.lines[0].remaining).toBe(2);

    // Trying to record 3 serials (when 1 of 3 was returned) fails 409; recording 2 succeeds cleanly!
    const recThreeOver = await apiJson(
      'POST',
      '/api/v1/serials',
      fx.token,
      { purchaseLineId: unSerLineId, serials: ['PR-1', 'PR-2', 'PR-3'] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(recThreeOver.status, `recThreeOver: ${JSON.stringify(recThreeOver.json)}`).toBe(409);
    const recTwoOk = await apiJson(
      'POST',
      '/api/v1/serials',
      fx.token,
      { purchaseLineId: unSerLineId, serials: ['PR-1', 'PR-2'] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(recTwoOk.status).toBe(201);

    // P1 Purchase Return error paths & auto-attached full purchase return on remaining units of unSerPur
    const unSerAvail = await apiJson<{ data: { items: SerialUnitShape[] } }>(
      'GET',
      `/api/v1/serials/available/${fx.otherSerialProductId}`,
      fx.token,
    );
    const prUnit1 = unSerAvail.json.data.items.find((u) => u.serialNo === 'PR-1')!;
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/purchase-returns',
          fx.token,
          {
            purchaseId: unSerPur.id,
            businessDate: '2026-11-04',
            reason: 'OTHER',
            lines: [{ purchaseLineId: unSerLineId, qty: 1500, serialUnitIds: [prUnit1.id] }],
            receivedMinor: 0,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/purchase-returns',
          fx.token,
          {
            purchaseId: unSerPur.id,
            businessDate: '2026-11-04',
            reason: 'OTHER',
            lines: [{ purchaseLineId: unSerLineId, qty: 2000, serialUnitIds: [prUnit1.id] }],
            receivedMinor: 0,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/purchase-returns',
          fx.token,
          {
            purchaseId: unSerPur.id,
            businessDate: '2026-11-04',
            reason: 'OTHER',
            lines: [{ purchaseLineId: unSerLineId, qty: 1000 }], // missing serialUnitIds on partial return
            receivedMinor: 0,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);
    // Full auto-attached return of remaining 2000 milli retires both PR-1 & PR-2
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/purchase-returns',
          fx.token,
          {
            purchaseId: unSerPur.id,
            businessDate: '2026-11-04',
            reason: 'OTHER',
            lines: [{ purchaseLineId: unSerLineId, qty: 2000 }],
            receivedMinor: 0,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(201);

    // 3. P1 Finding #3: Sale + Sales Return moves uLot1 to SALES_RETURN lot -> Purchase Return of lotPurLine MUST reject uLot1 & accept uLot2!
    const saleLotRes = await apiJson('POST', '/api/v1/sales', fx.token, {
      partyId: fx.customerId,
      businessDate: '2026-11-05',
      lines: [
        { productId: fx.serialProductId, qtyMilli: 2000, serialUnitIds: [uLot1.id, uLot2.id] },
        { productId: fx.nonSerialProductId, qtyMilli: 2000 }, // 800,000 net value
      ],
      payments: [{ accountCode: 'CASH:MAIN', amountMinor: 7_000_000 }], // 800,000 AR due
    }, { 'Idempotency-Key': generateUlid() });
    expect(saleLotRes.status).toBe(201);
    const saleLot = decodeSalesInvoiceDetail(saleLotRes.json).data;
    const saleLotSerLineId = String(saleLot.lines[0].id);
    const saleLotNonSerLineId = String(saleLot.lines[1].id);

    // Open warranty claim on uLot2 so we test P2 readReturnableSale + SERIAL_IN_WARRANTY on sales-returns
    const wLot2Res = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      '/api/v1/warranty-claims',
      fx.token,
      {
        inventoryUnitId: uLot2.id,
        claimDate: '2026-11-06',
        issueDescription: 'Warranty check',
        loanerUnitId: null,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(wLot2Res.status).toBe(201);
    const wLot2 = wLot2Res.json.data;

    // P2 Finding #7: readReturnableSale reflects live SOLD serial count (1 unit returnable, not 2!)
    const retableDuringWarr = decodeReturnableSale(
      (await apiJson('GET', `/api/v1/sales-returns/returnable/${saleLot.id}`, fx.token)).json,
    ).data;
    const retableSerLine = retableDuringWarr.lines[0] as {
      qtyReturnable: number;
      returnable: boolean;
      serials: Array<{ id: string }>;
    };
    expect(retableSerLine.qtyReturnable).toBe(1000);
    expect(retableSerLine.serials).toHaveLength(1);
    expect(retableSerLine.serials[0].id).toBe(uLot1.id);

    // P2 Sales return serial errors: SERIAL_IN_WARRANTY, NON_INTEGER_SERIAL_QTY, SERIAL_COUNT_MISMATCH, SERIAL_UNIT_UNAVAILABLE, SERIAL_UNITS_REQUIRED_FOR_RETURN
    expect(
      (
        await apiJson<{ error: { code: string } }>(
          'POST',
          '/api/v1/sales-returns',
          fx.token,
          {
            saleId: saleLot.id,
            businessDate: '2026-11-06',
            reason: 'DAMAGED',
            lines: [{ saleLineId: saleLotSerLineId, qty: 1000, serialUnitIds: [uLot2.id] }],
            refundMinor: 0,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).json.error.code,
    ).toBe('SERIAL_IN_WARRANTY');

    expect(
      (
        await apiJson<{ error: { code: string } }>(
          'POST',
          '/api/v1/sales-returns',
          fx.token,
          {
            saleId: saleLot.id,
            businessDate: '2026-11-06',
            reason: 'DAMAGED',
            lines: [{ saleLineId: saleLotSerLineId, qty: 500, serialUnitIds: [uLot1.id] }],
            refundMinor: 0,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).json.error.code,
    ).toBe('NON_INTEGER_SERIAL_QTY');

    expect(
      (
        await apiJson<{ error: { code: string } }>(
          'POST',
          '/api/v1/sales-returns',
          fx.token,
          {
            saleId: saleLot.id,
            businessDate: '2026-11-06',
            reason: 'DAMAGED',
            lines: [{ saleLineId: saleLotSerLineId, qty: 2000, serialUnitIds: [uLot1.id] }],
            refundMinor: 0,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).json.error.code,
    ).toBe('SERIAL_COUNT_MISMATCH');

    expect(
      (
        await apiJson<{ error: { code: string } }>(
          'POST',
          '/api/v1/sales-returns',
          fx.token,
          {
            saleId: saleLot.id,
            businessDate: '2026-11-06',
            reason: 'DAMAGED',
            lines: [{ saleLineId: saleLotSerLineId, qty: 1000, serialUnitIds: [generateUlid()] }],
            refundMinor: 0,
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).json.error.code,
    ).toBe('SERIAL_UNIT_UNAVAILABLE');

    // Auto-select full remaining SOLD serial uLot1 (qty=1000 matches soldUnits.length=1) -> uLot1 moves to SALES_RETURN lot!
    const autoSRet = await apiJson(
      'POST',
      '/api/v1/sales-returns',
      fx.token,
      {
        saleId: saleLot.id,
        businessDate: '2026-11-06',
        reason: 'CHANGED_MIND',
        lines: [{ saleLineId: saleLotSerLineId, qty: 1000 }],
        refundMinor: 0,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(autoSRet.status).toBe(201);

    // P2 check: now 0 SOLD units remain -> readReturnableSale shows returnable: false, qtyReturnable: 0
    const retableAfterSRet = decodeReturnableSale(
      (await apiJson('GET', `/api/v1/sales-returns/returnable/${saleLot.id}`, fx.token)).json,
    ).data;
    expect((retableAfterSRet.lines[0] as { returnable: boolean; qtyReturnable: number }).returnable).toBe(false);
    expect((retableAfterSRet.lines[0] as { returnable: boolean; qtyReturnable: number }).qtyReturnable).toBe(0);

    // Verify uLot1 (in SALES_RETURN lot) CANNOT be returned via Purchase Return of lotPur (lot_id != pl.lot_id -> 409 SERIAL_UNIT_UNAVAILABLE)!
    const crossLotPurRet = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/purchase-returns',
      fx.token,
      {
        purchaseId: lotPur.id,
        businessDate: '2026-11-07',
        reason: 'OTHER',
        lines: [{ purchaseLineId: lotPurLineId, qty: 1000, serialUnitIds: [uLot1.id] }],
        receivedMinor: 0,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(crossLotPurRet.status).toBe(409);
    expect(crossLotPurRet.json.error.code).toBe('SERIAL_UNIT_UNAVAILABLE');

    const sameLotPurRet = await apiJson(
      'POST',
      '/api/v1/purchase-returns',
      fx.token,
      {
        purchaseId: lotPur.id,
        businessDate: '2026-11-07',
        reason: 'OTHER',
        lines: [{ purchaseLineId: lotPurLineId, qty: 1000, serialUnitIds: [uLot3.id] }],
        receivedMinor: 0,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(sameLotPurRet.status).toBe(201);

    // 4. P0 Non-Serialized Claim Quota + Warranty REFUND Cap + Sales Return Cross-Deduction
    // Create claim on non-serial line via { saleId, productId } (without explicit saleLineId) + test productId mismatch
    expect(
      (
        await apiJson(
          'POST',
          '/api/v1/warranty-claims',
          fx.token,
          { saleId: saleLot.id, saleLineId: saleLotNonSerLineId, productId: fx.otherSerialProductId, issueDescription: 'mismatch' },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);

    const wNonSer1Res = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      '/api/v1/warranty-claims',
      fx.token,
      {
        saleId: saleLot.id,
        productId: fx.nonSerialProductId,
        claimDate: '2026-11-07',
        issueDescription: 'Non-serial claim #1',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(wNonSer1Res.status).toBe(201);
    const wNonSer1 = wNonSer1Res.json.data;

    // Exceeding saleLine net value (800,000) -> 409 WARRANTY_REFUND_EXCEEDS_VALUE; exceeding MAX_MONEY_MINOR -> 400
    expect(
      (
        await apiJson(
          'POST',
          `/api/v1/warranty-claims/${wNonSer1.id}/move`,
          fx.token,
          {
            toStatus: 'SETTLED',
            version: 1,
            settlement: 'REFUND',
            refundMinor: 900_000_000_000,
            refundCreditMinor: 1,
            refundAccountCode: 'CASH:MAIN',
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);

    const overValRef = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/warranty-claims/${wNonSer1.id}/move`,
      fx.token,
      {
        toStatus: 'SETTLED',
        version: 1,
        businessDate: '2026-11-08',
        settlement: 'REFUND',
        refundMinor: 800_001,
        refundAccountCode: `BANK:${fx.bankAccountId}`,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(overValRef.status).toBe(409);
    expect(overValRef.json.error.code).toBe('WARRANTY_REFUND_EXCEEDS_VALUE');

    // Settle full line value 800,000 (1 unit warranty REFUND) -> readReturnableSale drops remainingVal to 0 & blocks sales-return double refund!
    expect(
      (
        await apiJson(
          'POST',
          `/api/v1/warranty-claims/${wNonSer1.id}/move`,
          fx.token,
          {
            toStatus: 'SETTLED',
            version: 1,
            businessDate: '2026-11-08',
            settlement: 'REFUND',
            refundMinor: 400_000,
            refundCreditMinor: 400_000,
            refundAccountCode: 'CASH:MAIN',
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(200);

    const retableAfterWarrRef = decodeReturnableSale(
      (await apiJson('GET', `/api/v1/sales-returns/returnable/${saleLot.id}`, fx.token)).json,
    ).data;
    const nsRetLine = retableAfterWarrRef.lines[1] as { qtyReturnable: number; returnable: boolean };
    expect(nsRetLine.qtyReturnable).toBe(1000);
    expect(nsRetLine.returnable).toBe(false);

    // Attempting sales-return on that line fails 409 RETURN_QTY_EXCEEDED (either > qtyReturnable or remainingVal = 0)
    const doubleRefundSRet = await apiJson(
      'POST',
      '/api/v1/sales-returns',
      fx.token,
      {
        saleId: saleLot.id,
        businessDate: '2026-11-08',
        reason: 'OTHER',
        lines: [{ saleLineId: saleLotNonSerLineId, qty: 1000 }],
        refundMinor: 0,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(doubleRefundSRet.status, `doubleRefundSRet: ${JSON.stringify(doubleRefundSRet.json)}`).toBe(409);

    // Lookup also subtracts wNonSer1 consumed qty -> only 1000 remains claimable
    const lookupAfter1 = await apiJson<{ data: { saleLineMatches: Array<{ qtySold: number }> } }>(
      'GET',
      `/api/v1/warranty-claims/lookup?invoiceNumber=${encodeURIComponent(saleLot.number)}`,
      fx.token,
    );
    expect(lookupAfter1.json.data.saleLineMatches[0].qtySold).toBe(1000);

    // 5. Close wLot2 with REPLACE (with MB-1? Use another serial product or unit) + supplier BANK recovery + MOD-005 CASH recovery + P1 Daybook & events[].meta redaction
    const mbAvail = await apiJson<{ data: { items: SerialUnitShape[] } }>(
      'GET',
      `/api/v1/serials/available/${fx.serialProductId}`,
      fx.token,
    );
    const anyAvailReplacement = mbAvail.json.data.items[0];
    // Enable MOD-005 cash session ON and test CASH recovery requires open cash session
    expect(
      (await apiJson('POST', '/api/v1/settings/value', fx.token, { key: 'cash_session_enabled', value: 'on' })).status,
    ).toBe(200);
    expect(
      (
        await apiJson<{ error: { code: string } }>(
          'POST',
          `/api/v1/warranty-claims/${wLot2.id}/move`,
          fx.token,
          {
            toStatus: 'SETTLED',
            version: 1,
            businessDate: '2026-11-09',
            settlement: 'REPLACE',
            replacementUnitId: anyAvailReplacement.id,
            recoveryMinor: 100_000,
            recoveryAccountCode: 'CASH:MAIN',
          },
          { 'Idempotency-Key': generateUlid() },
        )
      ).json.error.code,
    ).toBe('CASH_SESSION_REQUIRED');

    const settleWLot2 = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      `/api/v1/warranty-claims/${wLot2.id}/move`,
      fx.token,
      {
        toStatus: 'SETTLED',
        version: 1,
        businessDate: '2026-11-09',
        settlement: 'REPLACE',
        replacementUnitId: anyAvailReplacement.id,
        recoveryMinor: 500_000,
        recoveryAccountCode: `BANK:${fx.bankAccountId}`,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(settleWLot2.status).toBe(200);

    // Verify P1 Finding #6: caller lacking bank.account.view has recoveryAccountCode stripped from BOTH top-level AND events[].meta!
    const stockViewOnly = await createStaffWithPermissions(fx.token, 'Stock Only Viewer', [
      'sale.invoice.view',
      'inventory.stock.view',
    ]);
    expect(
      (await apiJson('GET', `/api/v1/serials/available/${fx.serialProductId}`, stockViewOnly.token)).status,
    ).toBe(200);
    const detailNoBank = await apiJson<{ data: ClaimDetailShape }>(
      'GET',
      `/api/v1/warranty-claims/${wLot2.id}`,
      stockViewOnly.token,
    );
    expect(detailNoBank.status).toBe(200);
    expect(detailNoBank.json.data.recoveryAccountCode).toBeNull();
    expect(detailNoBank.json.data.replacementCostMinor).toBeNull();
    for (const ev of detailNoBank.json.data.events) {
      expect(ev.meta.recoveryAccountCode).toBeUndefined();
    }

    // Verify P1 Finding #5: Daybook visibility & cost-redaction guard for WARRANTY_* postings
    const dbOwner = await apiJson<{
      data: Array<{ sourceType: string; totalDebitMinor: number; totalCreditMinor: number }>;
    }>('GET', '/api/v1/daybook?limit=50', fx.token);
    expect(dbOwner.status).toBe(200);
    expect(dbOwner.json.data.some((e) => e.sourceType === 'WARRANTY_REPLACEMENT')).toBe(true);
    expect(dbOwner.json.data.some((e) => e.sourceType === 'WARRANTY_RECOVERY')).toBe(true);
    expect(dbOwner.json.data.some((e) => e.sourceType === 'WARRANTY_REFUND')).toBe(true);

    const auditorNoCost = await createStaffWithPermissions(fx.token, 'Auditor No Cost', ['audit.event.view']);
    const dbAuditor = await apiJson<{
      data: Array<{ sourceType: string; totalDebitMinor: number; totalCreditMinor: number; lines: Array<{ accountCode: string }> }>;
    }>('GET', '/api/v1/daybook?limit=50', auditorNoCost.token);
    expect(dbAuditor.status).toBe(200);
    expect(dbAuditor.json.data.some((e) => e.sourceType === 'WARRANTY_REPLACEMENT')).toBe(false);
    for (const entry of dbAuditor.json.data) {
      expect(entry.totalDebitMinor).toBe(entry.totalCreditMinor);
      expect(entry.lines.some((l) => l.accountCode === 'INVENTORY')).toBe(false);
    }

    const cashierCashDay = await createStaffWithPermissions(fx.token, 'Cashier Daybook', [
      'cash.daily.view',
      'sale.invoice.view',
      'cash.account.view',
    ]);
    const dbCashier = await apiJson<{
      data: Array<{ sourceType: string }>;
    }>('GET', '/api/v1/daybook?limit=50', cashierCashDay.token);
    expect(dbCashier.status).toBe(200);
    expect(dbCashier.json.data.some((e) => e.sourceType === 'WARRANTY_REFUND')).toBe(true);
    expect(dbCashier.json.data.some((e) => e.sourceType === 'WARRANTY_RECOVERY')).toBe(false); // BANK hidden without bank.account.view
    expect(dbCashier.json.data.some((e) => e.sourceType === 'WARRANTY_REPLACEMENT')).toBe(false);

    // 6. P1 Finding #4: Block toggling tracks_serial with non-zero stock/units & block manual stock adjustments on tracks_serial = 1
    const adjBlocked = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/inventory/adjustments',
      fx.token,
      { productId: fx.serialProductId, qtyDelta: 1000, reason: 'RECOUNT', note: 'Should block' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(adjBlocked.status).toBe(409);
    expect(adjBlocked.json.error.code).toBe('SERIALIZED_ADJUSTMENT_UNSUPPORTED');

    const toggleRichBlocked = await apiJson<{ error: { code: string } }>(
      'PATCH',
      `/api/v1/products/${multiSerialProdId}/rich`,
      fx.token,
      {
        version: 1,
        name: 'LED Panel Pack (1 Box = 2 Pcs)',
        nameBn: null,
        productType: 'STANDARD',
        sku: 'LED-BOX-2',
        barcode: null,
        description: null,
        baseUnitId: fx.baseUnitId,
        brandId: null,
        categoryId: null,
        sellingPriceMinor: 50_000,
        purchasePriceMinor: 30_000,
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
        conversionFactorQty: 2000,
        usualSupplierId: fx.supplierId,
        minOrderQty: null,
        warrantyMonths: 12,
        supplierWarrantyMonths: 12,
      },
    );
    expect(toggleRichBlocked.status, `toggleRichBlocked: ${JSON.stringify(toggleRichBlocked.json)}`).toBe(409);
    expect(toggleRichBlocked.json.error.code).toBe('SERIAL_TRACKING_LOCKED');

    // Simple PATCH product with units/stock fails SERIAL_TRACKING_LOCKED
    const simpleToggleFail = await apiJson<{ error: { code: string } }>(
      'PATCH',
      `/api/v1/products/${multiSerialProdId}`,
      fx.token,
      {
        version: 1,
        name: 'LED Panel Pack (1 Box = 2 Pcs)',
        baseUnitId: fx.baseUnitId,
        purchasePriceMinor: 30_000,
        sellingPriceMinor: 50_000,
        minStockQty: 0,
        brandId: null,
        categoryId: null,
        sku: 'LED-BOX-2',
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
        conversionUnitId: boxUnitId,
        conversionFactorQty: 2000,
        usualSupplierId: fx.supplierId,
        minOrderQty: null,
        warrantyMonths: 12,
        supplierWarrantyMonths: 12,
      },
    );
    expect(simpleToggleFail.status, `simpleToggleFail: ${JSON.stringify(simpleToggleFail.json)}`).toBe(409);
    expect(simpleToggleFail.json.error.code).toBe('SERIAL_TRACKING_LOCKED');

    // Negative stock (stock_qty_milli < 0) also blocks toggling tracksSerial (`409 SERIAL_TRACKING_LOCKED`)
    expect(
      (await apiJson('POST', '/api/v1/settings/value', fx.token, { key: 'allow_negative_stock', value: 'on' })).status,
    ).toBe(200);
    const negProdBase = {
      name: 'Negative Stock Toggle Item',
      baseUnitId: fx.baseUnitId,
      purchasePriceMinor: 60_000,
      sellingPriceMinor: 100_000,
      minStockQty: 0,
      brandId: null,
      categoryId: null,
      sku: 'Z-TOG-1',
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
    };
    const negProdRes = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/products',
      fx.token,
      negProdBase,
      { 'Idempotency-Key': generateUlid() },
    );
    expect(negProdRes.status).toBe(201);
    const negProdId = negProdRes.json.data.id;
    // Sell 1000 milli negative while tracksSerial=false -> stock = -1000
    const negProdSale = await apiJson(
      'POST',
      '/api/v1/sales',
      fx.token,
      { partyId: fx.customerId, businessDate: '2026-11-10', lines: [{ productId: negProdId, qtyMilli: 1000 }], payments: [] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(negProdSale.status, `negProdSale: ${JSON.stringify(negProdSale.json)}`).toBe(201);
    const negToggleBlocked = await apiJson<{ error: { code: string } }>(
      'PATCH',
      `/api/v1/products/${negProdId}`,
      fx.token,
      { version: 1, ...negProdBase, tracksSerial: true },
    );
    expect(negToggleBlocked.status, `negToggleBlocked: ${JSON.stringify(negToggleBlocked.json)}`).toBe(409);
    expect(negToggleBlocked.json.error.code).toBe('SERIAL_TRACKING_LOCKED');

    // Clean 0-stock toggle of tracksSerial succeeds on fresh zero-stock product!
    const cleanProdBase = {
      name: 'Clean Zero Serial Toggle',
      baseUnitId: fx.baseUnitId,
      purchasePriceMinor: 30_000,
      sellingPriceMinor: 50_000,
      minStockQty: 0,
      brandId: null,
      categoryId: null,
      sku: 'CLN-0',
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
    };
    const cleanToggleProd = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/products',
      fx.token,
      cleanProdBase,
      { 'Idempotency-Key': generateUlid() },
    );
    expect(cleanToggleProd.status).toBe(201);
    expect(
      (
        await apiJson('PATCH', `/api/v1/products/${cleanToggleProd.json.data.id}`, fx.token, {
          version: 1,
          ...cleanProdBase,
          tracksSerial: true,
        })
      ).status,
    ).toBe(200);

    // Extra validation & idempotency mismatch checks inside worker test runtime
    const createKey = generateUlid();
    const createOk = await apiJson(
      'POST',
      '/api/v1/warranty-claims',
      fx.token,
      { saleId: saleLot.id, productId: fx.nonSerialProductId, issueDescription: 'Second unit claim' },
      { 'Idempotency-Key': createKey },
    );
    expect(createOk.status).toBe(201);
    const dupClaimMismatch = await apiJson(
      'POST',
      '/api/v1/warranty-claims',
      fx.token,
      { saleId: saleLot.id, productId: fx.nonSerialProductId, issueDescription: 'Mismatch body' },
      { 'Idempotency-Key': createKey },
    );
    expect(dupClaimMismatch.status, `dupClaimMismatch: ${JSON.stringify(dupClaimMismatch.json)}`).toBe(409);

    expect(
      (
        await apiJson(
          'POST',
          `/api/v1/warranty-claims/${(createOk.json as { data: ClaimDetailShape }).data.id}/move`,
          fx.token,
          { toStatus: 'SETTLED', version: 1, settlement: 'REPAIR', recoveryMinor: 0, recoveryAccountCode: 'CASH:MAIN' },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await apiJson(
          'POST',
          `/api/v1/warranty-claims/${(createOk.json as { data: ClaimDetailShape }).data.id}/move`,
          fx.token,
          { toStatus: 'SETTLED', version: 1, settlement: 'REFUND', refundMinor: 0, refundCreditMinor: 1000, refundAccountCode: 'CASH:MAIN' },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(400);

    // Disable MOD-005 cash session gate so CASH:MAIN test dates below run smoothly
    expect(
      (await apiJson('POST', '/api/v1/settings/value', fx.token, { key: 'cash_session_enabled', value: 'off' })).status,
    ).toBe(200);

    // 7. Closing Verifier Bug #2 regression: warranty REPLACE & REFUND set status='RETURNED' with sale_id!=NULL; must NOT inflate serial capacity!
    // Check lotPur after wLot2 REPLACE (LOT-U2 is warranty RETURNED, LOT-U3 was purchase-returned -> qty must stay 3, remaining 0)
    const lotProgAfterReplace = await apiJson<{
      data: { lines: Array<{ qty: number; recorded: number; remaining: number }> };
    }>('GET', `/api/v1/serials/progress/${lotPur.id}`, fx.token);
    expect(lotProgAfterReplace.status).toBe(200);
    expect(lotProgAfterReplace.json.data.lines[0].qty).toBe(3);
    expect(lotProgAfterReplace.json.data.lines[0].recorded).toBe(3);
    expect(lotProgAfterReplace.json.data.lines[0].remaining).toBe(0);

    const phantomReplaceSerial = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/serials',
      fx.token,
      { purchaseLineId: lotPurLineId, serials: ['PHANTOM-4'] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(phantomReplaceSerial.status).toBe(409);
    expect(phantomReplaceSerial.json.error.code).toBe('SERIAL_COUNT_EXCEEDS_LINE_QTY');

    // Also verify warranty REFUND (status='RETURNED', sale_id!=NULL) does not inflate serial capacity on a fresh purchase
    const refSerPurRes = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-11',
      lines: [{ productId: fx.serialProductId, qty: 1000, unitPriceMinor: 2_400_000, serials: ['REF-SER-1'] }],
      payments: [],
    }, { 'Idempotency-Key': generateUlid() });
    expect(refSerPurRes.status).toBe(201);
    const refSerPur = decodePurchase(refSerPurRes.json).data;
    const refSerPurLineId = String(refSerPur.lines[0].id);
    const refSerAvail = await apiJson<{ data: { items: SerialUnitShape[] } }>(
      'GET',
      `/api/v1/serials/available/${fx.serialProductId}`,
      fx.token,
    );
    const refSerUnit = refSerAvail.json.data.items.find((u) => u.serialNo === 'REF-SER-1')!;
    const refSerSaleRes = await apiJson(
      'POST',
      '/api/v1/sales',
      fx.token,
      {
        partyId: fx.customerId,
        businessDate: '2026-11-11',
        lines: [{ productId: fx.serialProductId, qtyMilli: 1000, serialUnitIds: [refSerUnit.id] }],
        payments: [],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(refSerSaleRes.status).toBe(201);
    const refClaimRes = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      '/api/v1/warranty-claims',
      fx.token,
      { inventoryUnitId: refSerUnit.id, claimDate: '2026-11-12', issueDescription: 'Refund capacity check' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(refClaimRes.status).toBe(201);
    expect(
      (
        await apiJson(
          'POST',
          `/api/v1/warranty-claims/${refClaimRes.json.data.id}/move`,
          fx.token,
          { toStatus: 'SETTLED', version: 1, businessDate: '2026-11-12', settlement: 'REFUND', refundMinor: 100_000, refundAccountCode: 'CASH:MAIN' },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(200);

    const refProg = await apiJson<{
      data: { lines: Array<{ qty: number; recorded: number; remaining: number }> };
    }>('GET', `/api/v1/serials/progress/${refSerPur.id}`, fx.token);
    expect(refProg.status).toBe(200);
    expect(refProg.json.data.lines[0].qty).toBe(1);
    expect(refProg.json.data.lines[0].recorded).toBe(1);
    expect(refProg.json.data.lines[0].remaining).toBe(0);
    const phantomRefundSerial = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/serials',
      fx.token,
      { purchaseLineId: refSerPurLineId, serials: ['PHANTOM-REF'] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(phantomRefundSerial.status).toBe(409);
    expect(phantomRefundSerial.json.error.code).toBe('SERIAL_COUNT_EXCEEDS_LINE_QTY');

    // 8. Closing Verifier Bug #1 regression: non-serial partial sales return alongside active & partial warranty claims must prorate value, not drain remainingVal!
    expect(
      (
        await apiJson('POST', '/api/v1/purchases', fx.token, {
          supplierPartyId: fx.supplierId,
          businessDate: '2026-11-11',
          lines: [{ productId: fx.nonSerialProductId, qty: 4000, unitPriceMinor: 250_000 }],
          payments: [],
        }, { 'Idempotency-Key': generateUlid() })
      ).status,
    ).toBe(201);

    // Subcase A: active RECEIVED warranty claim on 1 of 2 non-serial units -> returning the other 1 unit returns 400,000 (not 800,000!)
    const saleActRes = await apiJson('POST', '/api/v1/sales', fx.token, {
      partyId: fx.customerId,
      businessDate: '2026-11-12',
      lines: [{ productId: fx.nonSerialProductId, qtyMilli: 2000 }],
      payments: [{ accountCode: 'CASH:MAIN', amountMinor: 800_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(saleActRes.status).toBe(201);
    const saleAct = decodeSalesInvoiceDetail(saleActRes.json).data;
    const saleActLineId = String(saleAct.lines[0].id);

    const wActRes = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      '/api/v1/warranty-claims',
      fx.token,
      { saleId: saleAct.id, productId: fx.nonSerialProductId, claimDate: '2026-11-13', issueDescription: 'Subcase A active claim' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(wActRes.status).toBe(201);

    const retableSubA = decodeReturnableSale(
      (await apiJson('GET', `/api/v1/sales-returns/returnable/${saleAct.id}`, fx.token)).json,
    ).data;
    expect(retableSubA.lines[0].qtyReturnable).toBe(1000);
    expect(retableSubA.lines[0].returnable).toBe(true);

    const sretSubA = await apiJson<{ data: { id: string; returnValueMinor: number } }>(
      'POST',
      '/api/v1/sales-returns',
      fx.token,
      {
        saleId: saleAct.id,
        businessDate: '2026-11-13',
        reason: 'OTHER',
        lines: [{ saleLineId: saleActLineId, qty: 1000 }],
        refundMinor: 400_000,
        refundAccountCode: 'CASH:MAIN',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(sretSubA.status).toBe(201);
    expect(sretSubA.json.data.returnValueMinor).toBe(400_000);

    const overSettleSubA = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/warranty-claims/${wActRes.json.data.id}/move`,
      fx.token,
      { toStatus: 'SETTLED', version: 1, businessDate: '2026-11-14', settlement: 'REFUND', refundMinor: 400_001, refundAccountCode: 'CASH:MAIN' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(overSettleSubA.status).toBe(409);
    expect(overSettleSubA.json.error.code).toBe('WARRANTY_REFUND_EXCEEDS_VALUE');

    expect(
      (
        await apiJson(
          'POST',
          `/api/v1/warranty-claims/${wActRes.json.data.id}/move`,
          fx.token,
          { toStatus: 'SETTLED', version: 1, businessDate: '2026-11-14', settlement: 'REFUND', refundMinor: 400_000, refundAccountCode: 'CASH:MAIN' },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(200);

    // Subcase B: partial warranty REFUND (100,000 of 800,000) -> returning remaining 1 unit returns prorated 400,000 (not 700,000!)
    const salePartRes = await apiJson('POST', '/api/v1/sales', fx.token, {
      partyId: fx.customerId,
      businessDate: '2026-11-12',
      lines: [{ productId: fx.nonSerialProductId, qtyMilli: 2000 }],
      payments: [{ accountCode: 'CASH:MAIN', amountMinor: 800_000 }],
    }, { 'Idempotency-Key': generateUlid() });
    expect(salePartRes.status).toBe(201);
    const salePart = decodeSalesInvoiceDetail(salePartRes.json).data;
    const salePartLineId = String(salePart.lines[0].id);

    const wPartRes = await apiJson<{ data: ClaimDetailShape }>(
      'POST',
      '/api/v1/warranty-claims',
      fx.token,
      { saleId: salePart.id, productId: fx.nonSerialProductId, claimDate: '2026-11-13', issueDescription: 'Subcase B partial refund' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(wPartRes.status).toBe(201);
    expect(
      (
        await apiJson(
          'POST',
          `/api/v1/warranty-claims/${wPartRes.json.data.id}/move`,
          fx.token,
          { toStatus: 'SETTLED', version: 1, businessDate: '2026-11-13', settlement: 'REFUND', refundMinor: 100_000, refundAccountCode: 'CASH:MAIN' },
          { 'Idempotency-Key': generateUlid() },
        )
      ).status,
    ).toBe(200);

    const sretSubB = await apiJson<{ data: { id: string; returnValueMinor: number } }>(
      'POST',
      '/api/v1/sales-returns',
      fx.token,
      {
        saleId: salePart.id,
        businessDate: '2026-11-14',
        reason: 'OTHER',
        lines: [{ saleLineId: salePartLineId, qty: 1000 }],
        refundMinor: 400_000,
        refundAccountCode: 'CASH:MAIN',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(sretSubB.status).toBe(201);
    expect(sretSubB.json.data.returnValueMinor).toBe(400_000);

    // 9. Deficit settlement (`deficit_settled_milli > 0`) serial capacity enforcement across inline purchase, /serials, and /progress
    const cleanProdId = cleanToggleProd.json.data.id;
    await runInDurableObject(workerEnv.TENANT.get(workerEnv.TENANT.idFromName(fx.tenantId)), (_inst: TenantDO, state) => {
      state.storage.sql.exec('UPDATE products SET stock_qty_milli = -1000 WHERE id = ?', cleanProdId);
    });
    const inlineOverDeficit = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/purchases',
      fx.token,
      {
        supplierPartyId: fx.supplierId,
        businessDate: '2026-11-14',
        lines: [{ productId: cleanProdId, qty: 2000, unitPriceMinor: 30_000, serials: ['DEF-1', 'DEF-2'] }],
        payments: [],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(inlineOverDeficit.status).toBe(409);
    expect(inlineOverDeficit.json.error.code).toBe('SERIAL_COUNT_EXCEEDS_LINE_QTY');

    const defPurRes = await apiJson('POST', '/api/v1/purchases', fx.token, {
      supplierPartyId: fx.supplierId,
      businessDate: '2026-11-14',
      lines: [{ productId: cleanProdId, qty: 2000, unitPriceMinor: 30_000 }],
      payments: [],
    }, { 'Idempotency-Key': generateUlid() });
    expect(defPurRes.status).toBe(201);
    const defPur = decodePurchase(defPurRes.json).data;
    const defPurLineId = String(defPur.lines[0].id);

    const defProg1 = await apiJson<{
      data: { lines: Array<{ qty: number; recorded: number; remaining: number }> };
    }>('GET', `/api/v1/serials/progress/${defPur.id}`, fx.token);
    expect(defProg1.status).toBe(200);
    expect(defProg1.json.data.lines[0].qty).toBe(1);
    expect(defProg1.json.data.lines[0].recorded).toBe(0);
    expect(defProg1.json.data.lines[0].remaining).toBe(1);

    const recOverDeficit = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/serials',
      fx.token,
      { purchaseLineId: defPurLineId, serials: ['DEF-1', 'DEF-2'] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(recOverDeficit.status).toBe(409);
    expect(recOverDeficit.json.error.code).toBe('SERIAL_COUNT_EXCEEDS_LINE_QTY');

    const recDefOk = await apiJson(
      'POST',
      '/api/v1/serials',
      fx.token,
      { purchaseLineId: defPurLineId, serials: ['DEF-1'] },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(recDefOk.status).toBe(201);
    const decodedRecDef = decodeRecordPurchaseSerialsEnvelope(recDefOk.json).data;
    expect(decodedRecDef.recorded).toBe(1);
    expect(decodedRecDef.remaining).toBe(0);

    const defProg2 = await apiJson('GET', `/api/v1/serials/progress/${defPur.id}`, fx.token);
    expect(defProg2.status).toBe(200);
    const decodedProg2 = decodePurchaseSerialProgressEnvelope(defProg2.json).data;
    expect(decodedProg2.lines[0].qty).toBe(1);
    expect(decodedProg2.lines[0].recorded).toBe(1);
    expect(decodedProg2.lines[0].remaining).toBe(0);

    const availLive = await apiJson('GET', `/api/v1/serials/available/${cleanProdId}`, fx.token);
    expect(availLive.status).toBe(200);
    expect(decodeAvailableSerialsEnvelope(availLive.json).data.items.map((i) => i.serialNo)).toEqual(['DEF-1']);

    const lookupLive = await apiJson(
      'GET',
      `/api/v1/warranty-claims/lookup?invoiceNumber=${encodeURIComponent(saleLot.number)}`,
      fx.token,
    );
    expect(lookupLive.status).toBe(200);
    expect(decodeWarrantyLookupEnvelope(lookupLive.json).data.serialMatches.length).toBeGreaterThanOrEqual(0);

    const listLive = await apiJson('GET', '/api/v1/warranty-claims?limit=20', fx.token);
    expect(listLive.status).toBe(200);
    const decodedList = decodeWarrantyClaimList(listLive.json);
    expect(decodedList.items.length).toBeGreaterThanOrEqual(1);

    const detailLive = await apiJson('GET', `/api/v1/warranty-claims/${wLot2.id}`, fx.token);
    expect(detailLive.status).toBe(200);
    expect(decodeWarrantyClaimDetailEnvelope(detailLive.json).data.id).toBe(wLot2.id);

    await assertTrialBalanceBalanced(fx.tenantId);
  });
});
