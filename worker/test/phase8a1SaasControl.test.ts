import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  ALL_SAAS_PERMISSIONS,
  hasStaffPermission,
  parseScopeJson,
  resolveScopedTenants,
} from '../src/domain/saasRbac.ts';
import { signOperatorToken, verifyAccessToken, verifyOperatorToken } from '../src/auth/jwt.ts';
import { generateUlid } from '../src/domain/ulid.ts';

const BOOTSTRAP_SECRET = 'test-only-saas-bootstrap-secret-min-32-bytes-2026';
const JWT_SECRET = 'test-only-hisabiq-jwt-secret-min-32-bytes-length-2026';

async function apiJson<T = Record<string, unknown>>(
  method: string,
  path: string,
  token?: string | null,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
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
  const text = await res.text();
  const json = text ? (JSON.parse(text) as T) : ({} as T);
  return { status: res.status, json };
}

async function signupShop(phone: string, businessName: string) {
  const res = await apiJson<{
    data: { accessToken: string; refreshToken: string; user: { id: string }; tenant: { id: string } };
  }>('POST', '/api/v1/auth/signup', null, {
    fullName: `${businessName} Owner`,
    phone,
    businessName,
    password: 'ShopOwner#2026!',
  });
  expect(res.status).toBe(201);
  return {
    token: res.json.data.accessToken,
    tenantId: res.json.data.tenant.id,
    userId: res.json.data.user.id,
  };
}

describe('Phase 8A-1 (MOD-021): SaaS Control Center, Operator Auth, RBAC, Billing, Lifecycle & Dual-Audited Support Access', () => {
  it('1. Isolated operator auth: bootstrap secret guard, audience isolation, lockout, rotating refresh reuse family wipe & logout', async () => {
    // Missing/wrong bootstrap secret rejected
    const badSecret = await apiJson('POST', '/api/v1/saas/auth/bootstrap', null, {
      displayName: 'Tanvir Super',
      email: 'tanvir@hisabiq.com',
      phone: '01700000001',
      password: 'SuperAdmin#2026!',
    });
    expect(badSecret.status).toBe(403);

    // Valid one-time bootstrap succeeds
    const boot = await apiJson<{
      data: { accessToken: string; refreshToken: string; operator: { id: string; isSuperAdmin: boolean } };
    }>(
      'POST',
      '/api/v1/saas/auth/bootstrap',
      null,
      {
        displayName: 'Tanvir Super',
        email: 'tanvir@hisabiq.com',
        phone: '01700000001',
        password: 'SuperAdmin#2026!',
        staffCode: 'HQ-001',
      },
      { 'X-Bootstrap-Secret': BOOTSTRAP_SECRET },
    );
    expect(boot.status).toBe(201);
    expect(boot.json.data.operator.isSuperAdmin).toBe(true);
    const superToken = boot.json.data.accessToken;
    const superRefresh1 = boot.json.data.refreshToken;

    // Second bootstrap fails closed (409 ALREADY_BOOTSTRAPPED)
    const bootAgain = await apiJson(
      'POST',
      '/api/v1/saas/auth/bootstrap',
      null,
      {
        displayName: 'Second Super',
        email: 'second@hisabiq.com',
        phone: '01700000099',
        password: 'SuperAdmin#2026!',
      },
      { 'X-Bootstrap-Secret': BOOTSTRAP_SECRET },
    );
    expect(bootAgain.status).toBe(409);

    // Audience isolation: operator token rejected on shop ERP, shop token rejected on /api/v1/saas/*
    const shop = await signupShop('01788000001', 'Alpha Mart');
    expect((await apiJson('GET', '/api/v1/dashboard/summary', superToken)).status).toBe(401);
    expect((await apiJson('GET', '/api/v1/saas/auth/me', shop.token)).status).toBe(401);
    expect((await apiJson('GET', '/api/v1/saas/auth/me', null)).status).toBe(401);
    expect((await apiJson('GET', '/api/v1/saas/auth/me', superToken)).status).toBe(200);

    // Verify JWT helpers directly (bad inputs & audience checks)
    const opVerified = await verifyOperatorToken(superToken, JWT_SECRET);
    expect(opVerified?.aud).toBe('saas-operator');
    expect(await verifyAccessToken(superToken, JWT_SECRET)).toBeNull();
    expect(await verifyOperatorToken(shop.token, JWT_SECRET)).toBeNull();
    await expect(
      signOperatorToken({ sub: 'bad', sid: generateUlid(), email: 'a@b.c', code: 'X' }, JWT_SECRET),
    ).rejects.toThrow();
    await expect(
      signOperatorToken({ sub: generateUlid(), sid: generateUlid(), email: 'a@b.c', code: 'X' }, JWT_SECRET, 0),
    ).rejects.toThrow();

    // Rotating refresh + reuse family wipe
    const ref2 = await apiJson<{ data: { accessToken: string; refreshToken: string } }>(
      'POST',
      '/api/v1/saas/auth/refresh',
      null,
      { refreshToken: superRefresh1 },
    );
    expect(ref2.status).toBe(200);
    const superRefresh2 = ref2.json.data.refreshToken;

    // Reusing old refresh1 triggers TOKEN_REUSE_DETECTED and revokes family
    const reuse = await apiJson<{ error: { code: string } }>('POST', '/api/v1/saas/auth/refresh', null, {
      refreshToken: superRefresh1,
    });
    expect(reuse.status).toBe(401);
    expect(reuse.json.error.code).toBe('TOKEN_REUSE_DETECTED');

    // Newly rotated refresh2 in same family is now also revoked
    const revokedRef2 = await apiJson('POST', '/api/v1/saas/auth/refresh', null, {
      refreshToken: superRefresh2,
    });
    expect(revokedRef2.status).toBe(401);

    // Login wrong password lockout (5 attempts -> 429)
    for (let i = 0; i < 4; i += 1) {
      const bad = await apiJson('POST', '/api/v1/saas/auth/login', null, {
        email: 'tanvir@hisabiq.com',
        password: 'WrongPassword!',
      });
      expect(bad.status).toBe(401);
    }
    const locked = await apiJson('POST', '/api/v1/saas/auth/login', null, {
      email: 'tanvir@hisabiq.com',
      password: 'WrongPassword!',
    });
    expect(locked.status).toBe(429);

    // Clear lockout row and verify login + logout
    await (env as unknown as { CONTROL_DB: D1Database }).CONTROL_DB.prepare('DELETE FROM platform_login_attempts').run();
    const okLogin = await apiJson<{ data: { accessToken: string; refreshToken: string } }>(
      'POST',
      '/api/v1/saas/auth/login',
      null,
      { email: 'tanvir@hisabiq.com', password: 'SuperAdmin#2026!' },
    );
    expect(okLogin.status).toBe(200);
    const logoutRes = await apiJson('POST', '/api/v1/saas/auth/logout', okLogin.json.data.accessToken);
    expect(logoutRes.status).toBe(204);
    expect(
      (await apiJson('POST', '/api/v1/saas/auth/refresh', null, { refreshToken: okLogin.json.data.refreshToken }))
        .status,
    ).toBe(401);
  });

  async function loginSuper(): Promise<{ token: string; id: string }> {
    const res = await apiJson<{ data: { accessToken: string; operator: { id: string } } }>(
      'POST',
      '/api/v1/saas/auth/login',
      null,
      { email: 'tanvir@hisabiq.com', password: 'SuperAdmin#2026!' },
    );
    expect(res.status).toBe(200);
    return { token: res.json.data.accessToken, id: res.json.data.operator.id };
  }

  it('2. 9-role scoped RBAC, globalOnlyAreas, last SUPER_ADMIN guard, manual payment verification, refunds & SMS ledger', async () => {
    const { token: superToken, id: superId } = await loginSuper();

    // Seed two shops
    const shopA = await signupShop('01788000011', 'Dhaka Traders');
    const shopB = await signupShop('01788000012', 'Chattogram Stores');

    // Pure RBAC helper checks (corrupt scope JSON fails closed, globalOnlyAreas rejected for scoped)
    expect(parseScopeJson('invalid-json')).toEqual([]);
    expect(hasStaffPermission([{ roleId: 'OPS_ADMIN', scope: [shopA.tenantId] }], 'plans.view', null)).toBe(false);
    expect(resolveScopedTenants([{ roleId: 'OPS_ADMIN', scope: [shopA.tenantId] }], 'settings.view')).toEqual([]);
    expect(ALL_SAAS_PERMISSIONS.length).toBeGreaterThanOrEqual(37);

    // Last SUPER_ADMIN cannot be stripped or self-disabled
    const selfDisable = await apiJson('PATCH', `/api/v1/saas/team/${superId}`, superToken, { status: 'DISABLED' });
    expect(selfDisable.status).toBe(400);
    const stripLastSuper = await apiJson('PATCH', `/api/v1/saas/team/${superId}`, superToken, {
      assignments: [{ roleId: 'ANALYST', scope: 'ALL' }],
    });
    expect(stripLastSuper.status).toBe(409);

    // Provision scoped SUPPORT_ENGINEER (Tenant A only), PAYMENT_VERIFIER (ALL), FINANCE_MANAGER (ALL), MESSAGING_OPERATOR (ALL)
    const createEng = await apiJson<{ data: { id: string } }>('POST', '/api/v1/saas/team', superToken, {
      displayName: 'Rafiq Support',
      email: 'rafiq@hisabiq.com',
      phone: '01700000021',
      password: 'StaffPass#2026!',
      staffCode: 'HQ-021',
      assignments: [{ roleId: 'SUPPORT_ENGINEER', scope: [shopA.tenantId] }],
    });
    expect(createEng.status).toBe(201);

    const createVerifier = await apiJson<{ data: { id: string } }>('POST', '/api/v1/saas/team', superToken, {
      displayName: 'Tania Verifier',
      email: 'tania@hisabiq.com',
      phone: '01700000014',
      password: 'StaffPass#2026!',
      staffCode: 'HQ-014',
      assignments: [{ roleId: 'PAYMENT_VERIFIER', scope: 'ALL' }],
    });
    expect(createVerifier.status).toBe(201);

    const createFin = await apiJson<{ data: { id: string } }>('POST', '/api/v1/saas/team', superToken, {
      displayName: 'Farhana Finance',
      email: 'farhana@hisabiq.com',
      phone: '01700000010',
      password: 'StaffPass#2026!',
      staffCode: 'HQ-010',
      assignments: [{ roleId: 'FINANCE_MANAGER', scope: 'ALL' }],
    });
    expect(createFin.status).toBe(201);

    const createMsg = await apiJson<{ data: { id: string } }>('POST', '/api/v1/saas/team', superToken, {
      displayName: 'Mehedi SMS',
      email: 'mehedi@hisabiq.com',
      phone: '01700000040',
      password: 'StaffPass#2026!',
      staffCode: 'HQ-040',
      assignments: [{ roleId: 'MESSAGING_OPERATOR', scope: 'ALL' }],
    });
    expect(createMsg.status).toBe(201);

    const engLogin = await apiJson<{ data: { accessToken: string } }>('POST', '/api/v1/saas/auth/login', null, {
      email: 'rafiq@hisabiq.com',
      password: 'StaffPass#2026!',
    });
    const verLogin = await apiJson<{ data: { accessToken: string } }>('POST', '/api/v1/saas/auth/login', null, {
      email: 'tania@hisabiq.com',
      password: 'StaffPass#2026!',
    });
    const finLogin = await apiJson<{ data: { accessToken: string } }>('POST', '/api/v1/saas/auth/login', null, {
      email: 'farhana@hisabiq.com',
      password: 'StaffPass#2026!',
    });
    const msgLogin = await apiJson<{ data: { accessToken: string } }>('POST', '/api/v1/saas/auth/login', null, {
      email: 'mehedi@hisabiq.com',
      password: 'StaffPass#2026!',
    });

    // Scoped engineer sees Tenant A, denied on Tenant B and global-only endpoints
    const engTenants = await apiJson<{ data: Array<{ id: string }> }>('GET', '/api/v1/saas/tenants', engLogin.json.data.accessToken);
    expect(engTenants.status).toBe(200);
    expect(engTenants.json.data.map((t) => t.id)).toEqual([shopA.tenantId]);
    expect((await apiJson('GET', `/api/v1/saas/tenants/${shopA.tenantId}`, engLogin.json.data.accessToken)).status).toBe(200);
    expect((await apiJson('GET', `/api/v1/saas/tenants/${shopB.tenantId}`, engLogin.json.data.accessToken)).status).toBe(403);
    expect((await apiJson('GET', '/api/v1/saas/plans', engLogin.json.data.accessToken)).status).toBe(403);
    expect((await apiJson('GET', '/api/v1/saas/team', engLogin.json.data.accessToken)).status).toBe(403);

    // Create custom offer (20% off) + custom plan + custom add-on
    const offerRes = await apiJson('POST', '/api/v1/saas/offers', superToken, {
      code: 'LAUNCH20',
      name: 'Launch 20% Off',
      discountType: 'PERCENT',
      discountValue: 20,
      validFrom: '2026-01-01',
      validTo: '2027-12-31',
      maxRedemptions: 100,
    });
    expect(offerRes.status).toBe(201);

    const customPlan = await apiJson('POST', '/api/v1/saas/plans', superToken, {
      code: 'ENTERPRISE',
      name: 'Enterprise',
      priceMinor: 199900,
      maxUsers: 25,
      features: ['core.erp', 'reports.premium'],
    });
    expect(customPlan.status).toBe(201);

    const customAddon = await apiJson('POST', '/api/v1/saas/addons', superToken, {
      code: 'EXTRA_SEAT',
      name: 'Extra Staff Seat',
      kind: 'USERS',
      priceMinor: 9900,
      payload: { seats: 1 },
    });
    expect(customAddon.status).toBe(201);

    // Shop A Owner creates PRO subscription invoice with LAUNCH20 (39900 * 0.8 = 31920)
    const invRes = await apiJson<{ data: { id: string; amountMinor: number } }>(
      'POST',
      '/api/v1/tenant-portal/invoices',
      shopA.token,
      { kind: 'SUBSCRIPTION', planCode: 'PRO', months: 1, offerCode: 'LAUNCH20' },
    );
    expect(invRes.status).toBe(201);
    expect(invRes.json.data.amountMinor).toBe(31920);

    // Wrong amount rejected (400)
    const badPay = await apiJson('POST', '/api/v1/tenant-portal/payments', shopA.token, {
      invoiceId: invRes.json.data.id,
      method: 'BKASH',
      senderNumber: '01788000011',
      trxId: 'BKX00001',
      amountMinor: 1000,
    });
    expect(badPay.status).toBe(400);

    // Valid bKash payment submitted -> VERIFICATION_PENDING
    const pay1 = await apiJson<{ data: { id: string } }>('POST', '/api/v1/tenant-portal/payments', shopA.token, {
      invoiceId: invRes.json.data.id,
      method: 'BKASH',
      senderNumber: '01788000011',
      trxId: 'BKX10001',
      amountMinor: 31920,
      referenceNote: 'PRO renewal',
    });
    expect(pay1.status).toBe(201);

    // Payment Verifier rejects first payment -> invoice returns to UNPAID
    const rej = await apiJson('POST', `/api/v1/saas/payments/${pay1.json.data.id}/verify`, verLogin.json.data.accessToken, {
      decision: 'REJECT',
      rejectionReason: 'TrxID not matched in statement',
    });
    expect(rej.status).toBe(200);

    // Owner resubmits with corrected TrxID -> Payment Verifier approves -> atomically activates PRO
    const pay2 = await apiJson<{ data: { id: string } }>('POST', '/api/v1/tenant-portal/payments', shopA.token, {
      invoiceId: invRes.json.data.id,
      method: 'NAGAD',
      senderNumber: '01788000011',
      trxId: 'NGD998877',
      amountMinor: 31920,
    });
    expect(pay2.status).toBe(201);

    const appPay = await apiJson<{ data: { status: string; activated: { subscriptionStatus: string } } }>(
      'POST',
      `/api/v1/saas/payments/${pay2.json.data.id}/verify`,
      verLogin.json.data.accessToken,
      { decision: 'APPROVE' },
    );
    expect(appPay.status).toBe(200);
    expect(appPay.json.data.activated.subscriptionStatus).toBe('ACTIVE');

    // SMS pack + Feature Add-on purchase & atomic activation
    const smsInv = await apiJson<{ data: { id: string; amountMinor: number } }>(
      'POST',
      '/api/v1/tenant-portal/invoices',
      shopA.token,
      { kind: 'SMS_PACK', addonCode: 'SMS_500' },
    );
    expect(smsInv.status).toBe(201);
    const smsPay = await apiJson<{ data: { id: string } }>('POST', '/api/v1/tenant-portal/payments', shopA.token, {
      invoiceId: smsInv.json.data.id,
      method: 'ROCKET',
      senderNumber: '01788000011',
      trxId: 'RKT50001',
      amountMinor: smsInv.json.data.amountMinor,
    });
    expect(smsPay.status).toBe(201);
    const smsVerify = await apiJson<{ data: { activated: { smsCreditsAdded: number; smsBalanceAfter: number } } }>(
      'POST',
      `/api/v1/saas/payments/${smsPay.json.data.id}/verify`,
      verLogin.json.data.accessToken,
      { decision: 'APPROVE' },
    );
    expect(smsVerify.status).toBe(200);
    expect(smsVerify.json.data.activated.smsCreditsAdded).toBe(500);
    expect(smsVerify.json.data.activated.smsBalanceAfter).toBe(500);

    const addonInv = await apiJson<{ data: { id: string; amountMinor: number } }>(
      'POST',
      '/api/v1/tenant-portal/invoices',
      shopA.token,
      { kind: 'ADDON', addonCode: 'REPORTS_PLUS' },
    );
    expect(addonInv.status).toBe(201);
    const addonPay = await apiJson<{ data: { id: string } }>('POST', '/api/v1/tenant-portal/payments', shopA.token, {
      invoiceId: addonInv.json.data.id,
      method: 'BANK',
      senderNumber: 'DBBL-123456',
      trxId: 'BNK777111',
      amountMinor: addonInv.json.data.amountMinor,
    });
    expect(addonPay.status).toBe(201);
    const addonVerify = await apiJson('POST', `/api/v1/saas/payments/${addonPay.json.data.id}/verify`, verLogin.json.data.accessToken, {
      decision: 'APPROVE',
    });
    expect(addonVerify.status).toBe(200);

    // Finance Manager creates & completes a refund
    const refCreate = await apiJson<{ data: { id: string } }>('POST', '/api/v1/saas/refunds', finLogin.json.data.accessToken, {
      paymentId: addonPay.json.data.id,
      amountMinor: addonInv.json.data.amountMinor,
      method: 'BANK',
      reason: 'Customer switched to Plus',
    });
    expect(refCreate.status).toBe(201);
    const refProc = await apiJson(
      'POST',
      `/api/v1/saas/refunds/${refCreate.json.data.id}/process`,
      finLogin.json.data.accessToken,
      { decision: 'COMPLETE' },
    );
    expect(refProc.status).toBe(200);

    // Messaging Operator adjusts SMS credits & approves sender ID
    const smsAdj = await apiJson<{ data: { balanceAfter: number } }>('POST', '/api/v1/saas/sms/adjust', msgLogin.json.data.accessToken, {
      tenantId: shopA.tenantId,
      deltaCredits: 100,
      kind: 'GRANT',
      note: 'Goodwill bonus credits',
    });
    expect(smsAdj.status).toBe(201);
    expect(smsAdj.json.data.balanceAfter).toBe(600);

    const smsUnderflow = await apiJson('POST', '/api/v1/saas/sms/adjust', msgLogin.json.data.accessToken, {
      tenantId: shopA.tenantId,
      deltaCredits: -9999,
      kind: 'ADJUSTMENT',
      note: 'Too big',
    });
    expect(smsUnderflow.status).toBe(400);

    const senderReq = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/saas/sms/sender-requests',
      msgLogin.json.data.accessToken,
      { tenantId: shopA.tenantId, senderId: 'DHAKATRD' },
    );
    expect(senderReq.status).toBe(201);
    expect(
      (
        await apiJson(
          'PATCH',
          `/api/v1/saas/sms/sender-requests/${senderReq.json.data.id}`,
          msgLogin.json.data.accessToken,
          { status: 'APPROVED', note: 'BTRC approved' },
        )
      ).status,
    ).toBe(200);

    // Tenant portal subscription view shows PRO + 600 SMS + entitlement + invoices
    const portalSub = await apiJson<{
      data: { subscription: { plan: { code: string } }; usage: { smsAvailable: number }; entitlements: unknown[] };
    }>('GET', '/api/v1/tenant-portal/subscription', shopA.token);
    expect(portalSub.status).toBe(200);
    expect(portalSub.json.data.subscription.plan.code).toBe('PRO');
    expect(portalSub.json.data.usage.smsAvailable).toBe(600);
    expect(portalSub.json.data.entitlements.length).toBeGreaterThanOrEqual(1);

    // Platform reports & work queue & SMS overview & invoices & refunds
    expect((await apiJson('GET', '/api/v1/saas/work-queue', superToken)).status).toBe(200);
    expect((await apiJson('GET', '/api/v1/saas/subscriptions', superToken)).status).toBe(200);
    expect((await apiJson('GET', '/api/v1/saas/invoices', superToken)).status).toBe(200);
    expect((await apiJson('GET', '/api/v1/saas/payments?status=APPROVED', superToken)).status).toBe(200);
    expect((await apiJson('GET', '/api/v1/saas/refunds', superToken)).status).toBe(200);
    expect((await apiJson('GET', '/api/v1/saas/sms/overview', msgLogin.json.data.accessToken)).status).toBe(200);
    const rep = await apiJson<{ data: { grossCollectedMinor: number; refundedMinor: number; netRevenueMinor: number } }>(
      'GET',
      '/api/v1/saas/reports/summary',
      finLogin.json.data.accessToken,
    );
    expect(rep.status).toBe(200);
    expect(rep.json.data.netRevenueMinor).toBe(rep.json.data.grossCollectedMinor - rep.json.data.refundedMinor);
  });

  it('3. Tiered subscription lifecycle (max_users hard cap, EXPIRED read-only 402 + portal open, SUSPENDED 403)', async () => {
    const { token: superToken } = await loginSuper();
    const shop = await signupShop('01788000021', 'Lifecycle Mart');

    // Switch shop to FREE plan (max_users = 1) -> adding 2nd staff must fail with 403 PLAN_LIMIT_EXCEEDED
    const setFree = await apiJson('PATCH', `/api/v1/saas/subscriptions/${shop.tenantId}`, superToken, {
      planCode: 'FREE',
      status: 'ACTIVE',
    });
    expect(setFree.status).toBe(200);

    const roleRes = await apiJson<{ data: { id: string } }>('POST', '/api/v1/roles', shop.token, {
      name: 'Custom Counter Staff',
      permissions: ['sale.invoice.view'],
    });
    expect(roleRes.status).toBe(201);

    const blockedStaff = await apiJson<{ error: { code: string } }>('POST', '/api/v1/users', shop.token, {
      displayName: 'Extra Staff',
      phone: '01788000022',
      password: 'StaffPassword#2026',
      roleId: roleRes.json.data.id,
    });
    expect(blockedStaff.status).toBe(403);
    expect(blockedStaff.json.error.code).toBe('PLAN_LIMIT_EXCEEDED');

    // Set subscription EXPIRED -> ERP GET reads succeed, ERP writes fail 402 SUBSCRIPTION_EXPIRED, Tenant Portal writes succeed!
    const setExpired = await apiJson('PATCH', `/api/v1/saas/subscriptions/${shop.tenantId}`, superToken, {
      status: 'EXPIRED',
      expiryNote: 'Plan expired — read-only mode',
    });
    expect(setExpired.status).toBe(200);

    expect((await apiJson('GET', '/api/v1/dashboard/summary', shop.token)).status).toBe(200);
    const blockedWrite = await apiJson<{ error: { code: string } }>('POST', '/api/v1/expenses/categories', shop.token, {
      name: 'Should Block',
    });
    expect(blockedWrite.status).toBe(402);
    expect(blockedWrite.json.error.code).toBe('SUBSCRIPTION_EXPIRED');

    // Renewal invoice via Tenant Portal remains writable while EXPIRED!
    const renewInv = await apiJson('POST', '/api/v1/tenant-portal/invoices', shop.token, {
      kind: 'SUBSCRIPTION',
      planCode: 'COUNTER',
      months: 1,
    });
    expect(renewInv.status).toBe(201);

    // Suspend tenant account -> full 403 TENANT_SUSPENDED lockout
    const suspendTenant = await apiJson('PATCH', `/api/v1/saas/tenants/${shop.tenantId}`, superToken, {
      accountStatus: 'SUSPENDED',
      reason: 'Policy review',
    });
    expect(suspendTenant.status).toBe(200);
    const lockedRead = await apiJson<{ error: { code: string } }>('GET', '/api/v1/dashboard/summary', shop.token);
    expect(lockedRead.status).toBe(403);
    expect(lockedRead.json.error.code).toBe('TENANT_SUSPENDED');
  });

  it('4. Dual-audited Support Access (tenant-consented Read-Only vs SUPER_ADMIN Read/Write override) & full ops screens', async () => {
    const { token: superToken } = await loginSuper();
    const shop = await signupShop('01788000031', 'Support Shop');

    // Provision SUPPORT_LEAD operator
    const leadCreate = await apiJson<{ data: { id: string } }>('POST', '/api/v1/saas/team', superToken, {
      displayName: 'Shakil Lead',
      email: 'shakil@hisabiq.com',
      phone: '01700000020',
      password: 'StaffPass#2026!',
      staffCode: 'HQ-020',
      assignments: [{ roleId: 'SUPPORT_LEAD', scope: 'ALL' }],
    });
    expect(leadCreate.status).toBe(201);
    const leadLogin = await apiJson<{ data: { accessToken: string } }>('POST', '/api/v1/saas/auth/login', null, {
      email: 'shakil@hisabiq.com',
      password: 'StaffPass#2026!',
    });
    const leadToken = leadLogin.json.data.accessToken;

    // Non-SUPER_ADMIN cannot invoke super-admin-override
    const deniedOverride = await apiJson('POST', '/api/v1/saas/support-access/super-admin-override', leadToken, {
      tenantId: shop.tenantId,
      mode: 'READ_WRITE',
      reason: 'Not allowed',
    });
    expect(deniedOverride.status).toBe(403);

    // Support Lead requests tenant-consented Read-Only access
    const reqAccess = await apiJson<{ data: { id: string } }>('POST', '/api/v1/saas/support-access', leadToken, {
      tenantId: shop.tenantId,
      reason: 'Investigating invoice numbering ticket',
      ttlMinutes: 60,
    });
    expect(reqAccess.status).toBe(201);
    const grantId = reqAccess.json.data.id;

    // Cannot mint before owner approves
    expect((await apiJson('POST', `/api/v1/saas/support-access/${grantId}/mint-token`, leadToken)).status).toBe(403);

    // Owner views & approves support access
    const ownerList = await apiJson<{ data: Array<{ id: string }> }>('GET', '/api/v1/tenant-portal/support-access', shop.token);
    expect(ownerList.status).toBe(200);
    expect(ownerList.json.data.some((r) => r.id === grantId)).toBe(true);

    const approve = await apiJson('POST', `/api/v1/tenant-portal/support-access/${grantId}/decide`, shop.token, {
      decision: 'APPROVE',
    });
    expect(approve.status).toBe(200);

    // Support Lead mints Read-Only ERP token -> GET succeeds, POST blocked with 403 SUPPORT_READ_ONLY
    const minted = await apiJson<{ data: { accessToken: string; mode: string } }>(
      'POST',
      `/api/v1/saas/support-access/${grantId}/mint-token`,
      leadToken,
    );
    expect(minted.status).toBe(200);
    expect(minted.json.data.mode).toBe('READ_ONLY');

    expect((await apiJson('GET', '/api/v1/dashboard/summary', minted.json.data.accessToken)).status).toBe(200);
    const blockedMut = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/expenses/categories',
      minted.json.data.accessToken,
      { name: 'ReadOnly Must Fail' },
    );
    expect(blockedMut.status).toBe(403);
    expect(blockedMut.json.error.code).toBe('SUPPORT_READ_ONLY');

    // Owner revokes -> Read-Only token immediately fails 403
    expect(
      (await apiJson('POST', `/api/v1/tenant-portal/support-access/${grantId}/decide`, shop.token, { decision: 'REVOKE' }))
        .status,
    ).toBe(200);
    expect((await apiJson('GET', '/api/v1/dashboard/summary', minted.json.data.accessToken)).status).toBe(403);

    // SUPER_ADMIN direct READ_WRITE override without waiting for owner consent -> succeeds & DUAL-AUDITED
    const override = await apiJson<{ data: { grantId: string; accessToken: string } }>(
      'POST',
      '/api/v1/saas/support-access/super-admin-override',
      superToken,
      {
        tenantId: shop.tenantId,
        mode: 'READ_WRITE',
        reason: 'Emergency expense category recovery',
        ttlMinutes: 30,
      },
    );
    expect(override.status).toBe(201);

    const overrideWrite = await apiJson(
      'POST',
      '/api/v1/expenses/categories',
      override.json.data.accessToken,
      { name: 'Recovered By SuperAdmin' },
    );
    expect(overrideWrite.status).toBe(201);

    // Verify dual audit: Control D1 saas_audit_log AND TenantDO audit_events both recorded the override & write!
    const saasAudit = await apiJson<{ data: Array<{ action: string }> }>(
      'GET',
      `/api/v1/saas/audit?tenantId=${shop.tenantId}`,
      superToken,
    );
    expect(saasAudit.status).toBe(200);
    const saasActions = saasAudit.json.data.map((a) => a.action);
    expect(saasActions).toContain('SUPER_ADMIN_OVERRIDE_STARTED');
    expect(saasActions).toContain('SUPER_ADMIN_TENANT_WRITE');

    const tenantAudit = await apiJson<{ data: Array<{ eventType: string }> }>(
      'GET',
      '/api/v1/audit-ledger',
      shop.token,
    );
    expect(tenantAudit.status).toBe(200);
    const tenantEvents = tenantAudit.json.data.map((e) => e.eventType);
    expect(tenantEvents).toContain('SAAS_SUPPORT_ACCESS_APPROVED');
    expect(tenantEvents).toContain('SAAS_SUPER_ADMIN_OVERRIDE_STARTED');
    expect(tenantEvents).toContain('SUPER_ADMIN_OVERRIDE_WRITE');

    // Remaining ops screens: Tickets, Services, KB, Announcements, Data Requests, Settings, Grants
    const tkt = await apiJson<{ data: { id: string } }>('POST', '/api/v1/tenant-portal/tickets', shop.token, {
      subject: 'Printer setup help',
      category: 'POS',
      priority: 'HIGH',
      message: 'Need 80mm thermal printer configuration',
    });
    expect(tkt.status).toBe(201);
    expect((await apiJson('GET', '/api/v1/tenant-portal/tickets', shop.token)).status).toBe(200);
    expect(
      (await apiJson('POST', `/api/v1/tenant-portal/tickets/${tkt.json.data.id}/messages`, shop.token, { message: 'Model is Xprinter' }))
        .status,
    ).toBe(201);
    expect((await apiJson('GET', '/api/v1/saas/tickets', leadToken)).status).toBe(200);
    expect(
      (await apiJson('PATCH', `/api/v1/saas/tickets/${tkt.json.data.id}`, leadToken, { status: 'IN_PROGRESS', assignedStaffId: leadCreate.json.data.id }))
        .status,
    ).toBe(200);
    expect(
      (await apiJson('POST', `/api/v1/saas/tickets/${tkt.json.data.id}/messages`, leadToken, { message: 'Checking thermal setup', isInternal: true }))
        .status,
    ).toBe(201);

    const svc = await apiJson<{ data: { id: string } }>('POST', '/api/v1/saas/services', superToken, {
      tenantId: shop.tenantId,
      serviceType: 'DATA_IMPORT',
      title: 'Import 500 products',
    });
    expect(svc.status).toBe(201);
    expect((await apiJson('GET', '/api/v1/saas/services', superToken)).status).toBe(200);
    expect((await apiJson('PATCH', `/api/v1/saas/services/${svc.json.data.id}`, superToken, { status: 'COMPLETED' })).status).toBe(200);

    const kb = await apiJson('POST', '/api/v1/saas/kb', leadToken, {
      slug: 'thermal-printer-setup',
      title: 'Thermal Printer Setup',
      titleBn: 'থার্মাল প্রিন্টার সেটআপ',
      category: 'POS',
      body: 'Connect USB and select 80mm layout in Invoice Settings.',
      published: true,
    });
    expect(kb.status).toBe(201);
    expect((await apiJson('GET', '/api/v1/saas/kb', leadToken)).status).toBe(200);
    const tenantKb = await apiJson<{ data: Array<{ slug: string }> }>('GET', '/api/v1/tenant-portal/kb', shop.token);
    expect(tenantKb.status).toBe(200);
    expect(tenantKb.json.data.some((a) => a.slug === 'thermal-printer-setup')).toBe(true);

    const ann = await apiJson('POST', '/api/v1/saas/announcements', superToken, {
      title: 'Eid Maintenance Window',
      body: 'Scheduled 10 minute maintenance at 3 AM.',
      severity: 'INFO',
      published: true,
    });
    expect(ann.status).toBe(201);
    expect((await apiJson('GET', '/api/v1/saas/announcements', superToken)).status).toBe(200);

    const dr = await apiJson<{ data: { id: string } }>('POST', '/api/v1/saas/data-requests', leadToken, {
      tenantId: shop.tenantId,
      kind: 'EXPORT',
      requestedBy: 'Shop Owner',
    });
    expect(dr.status).toBe(201);
    expect((await apiJson('GET', '/api/v1/saas/data-requests', leadToken)).status).toBe(200);
    expect((await apiJson('PATCH', `/api/v1/saas/data-requests/${dr.json.data.id}`, leadToken, { status: 'COMPLETED' })).status).toBe(200);

    expect((await apiJson('GET', '/api/v1/saas/settings', superToken)).status).toBe(200);
    expect(
      (await apiJson('PATCH', '/api/v1/saas/settings', superToken, { key: 'grace_days_default', value: 10 })).status,
    ).toBe(200);

    expect(
      (
        await apiJson('POST', '/api/v1/saas/grants', superToken, {
          tenantId: shop.tenantId,
          featureKey: 'warranty.claims',
          source: 'TRIAL',
          reason: '14-day warranty trial',
        })
      ).status,
    ).toBe(201);

    expect((await apiJson('POST', `/api/v1/saas/support-access/${override.json.data.grantId}/revoke`, superToken)).status).toBe(200);
    expect((await apiJson('GET', '/api/v1/saas/support-access', leadToken)).status).toBe(200);
    expect((await apiJson('GET', '/api/v1/saas/team', superToken)).status).toBe(200);
  });

  it('5. Exhaustive validation, boundary, GRACE expiry, duplicate trxId, refund rejection, staff disable & non-owner portal guards', async () => {
    const { token: superToken } = await loginSuper();
    const shop = await signupShop('01788000041', 'Boundary Traders');

    // Validation & boundary checks (saasValidation.ts)
    // Extra unknown key -> 400
    expect(
      (
        await apiJson('POST', '/api/v1/saas/plans', superToken, {
          code: 'BAD_EXTRA',
          name: 'Bad',
          priceMinor: 100,
          maxUsers: 1,
          unexpectedKey: true,
        })
      ).status,
    ).toBe(400);

    // Invalid ULID -> 400
    expect((await apiJson('GET', '/api/v1/saas/tenants/not-a-ulid', superToken)).status).toBe(400);

    // Invalid email & empty assignments -> 400
    expect(
      (
        await apiJson('POST', '/api/v1/saas/team', superToken, {
          displayName: 'Bad Email',
          email: 'not-an-email',
          password: 'StaffPass#2026!',
          staffCode: 'HQ-BAD1',
          assignments: [{ roleId: 'ANALYST', scope: 'ALL' }],
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await apiJson('POST', '/api/v1/saas/team', superToken, {
          displayName: 'Bad Assignments',
          email: 'badassign@hisabiq.com',
          password: 'StaffPass#2026!',
          staffCode: 'HQ-BAD2',
          assignments: [],
        })
      ).status,
    ).toBe(400);

    // Invalid calendar date (2026-02-30) & invalid enum on offer -> 400
    expect(
      (
        await apiJson('POST', '/api/v1/saas/offers', superToken, {
          code: 'BADDATE',
          name: 'Bad Date',
          discountType: 'PERCENT',
          discountValue: 10,
          validFrom: '2026-02-30',
          validTo: '2026-12-31',
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await apiJson('POST', '/api/v1/saas/offers', superToken, {
          code: 'BADENUM',
          name: 'Bad Enum',
          discountType: 'CRYPTO',
          discountValue: 10,
        })
      ).status,
    ).toBe(400);

    // Invalid safe int (negative priceMinor) -> 400
    expect(
      (
        await apiJson('POST', '/api/v1/saas/plans', superToken, {
          code: 'NEGPLAN',
          name: 'Neg',
          priceMinor: -50,
          maxUsers: 1,
        })
      ).status,
    ).toBe(400);

    // SQL LIKE wildcard search does not leak unrelated tenants
    const likeRes = await apiJson<{ data: unknown[] }>('GET', '/api/v1/saas/tenants?search=%25_%25', superToken);
    expect(likeRes.status).toBe(200);
    expect(likeRes.json.data).toEqual([]);

    // Tenant detail includes live TenantDO diagnostics + profile update
    const detail = await apiJson<{ data: { tenant: { id: string }; diagnostics: unknown } }>(
      'GET',
      `/api/v1/saas/tenants/${shop.tenantId}`,
      superToken,
    );
    expect(detail.status).toBe(200);
    expect(detail.json.data.diagnostics).toBeTruthy();

    expect(
      (
        await apiJson('PATCH', `/api/v1/saas/tenants/${shop.tenantId}`, superToken, {
          district: 'Chattogram',
          businessType: 'Electronics',
          storageLimitMb: 2048,
        })
      ).status,
    ).toBe(200);

    // Manual platform invoice creation + duplicate trxId 409 + already-verified 409 + refund reject
    const manualInv = await apiJson<{ data: { id: string; amountMinor: number } }>(
      'POST',
      '/api/v1/saas/invoices',
      superToken,
      {
        tenantId: shop.tenantId,
        kind: 'SERVICE',
        amountMinor: 25000,
        description: 'Custom onboarding service',
        dueDate: '2026-12-31',
      },
    );
    expect(manualInv.status).toBe(201);

    const payA = await apiJson<{ data: { id: string } }>('POST', '/api/v1/tenant-portal/payments', shop.token, {
      invoiceId: manualInv.json.data.id,
      method: 'BKASH',
      senderNumber: '01788000041',
      trxId: 'DUPTRX999',
      amountMinor: 25000,
    });
    expect(payA.status).toBe(201);

    // Second invoice trying same trxId -> 409
    const manualInv2 = await apiJson<{ data: { id: string } }>('POST', '/api/v1/saas/invoices', superToken, {
      tenantId: shop.tenantId,
      kind: 'SERVICE',
      amountMinor: 10000,
      description: 'Second service',
      dueDate: '2026-12-31',
    });
    expect(manualInv2.status).toBe(201);
    const dupTrx = await apiJson('POST', '/api/v1/tenant-portal/payments', shop.token, {
      invoiceId: manualInv2.json.data.id,
      method: 'BKASH',
      senderNumber: '01788000041',
      trxId: 'DUPTRX999',
      amountMinor: 10000,
    });
    expect(dupTrx.status).toBe(409);

    // Approve payA, then re-verify -> 409
    expect((await apiJson('POST', `/api/v1/saas/payments/${payA.json.data.id}/verify`, superToken, { decision: 'APPROVE' })).status).toBe(200);
    expect((await apiJson('POST', `/api/v1/saas/payments/${payA.json.data.id}/verify`, superToken, { decision: 'APPROVE' })).status).toBe(409);

    // Over-refund rejected (400), valid refund rejected by Finance
    expect(
      (
        await apiJson('POST', '/api/v1/saas/refunds', superToken, {
          paymentId: payA.json.data.id,
          amountMinor: 999999,
          method: 'BKASH',
          reason: 'Too much',
        })
      ).status,
    ).toBe(400);

    const ref2 = await apiJson<{ data: { id: string } }>('POST', '/api/v1/saas/refunds', superToken, {
      paymentId: payA.json.data.id,
      amountMinor: 5000,
      method: 'BKASH',
      reason: 'Partial refund request',
    });
    expect(ref2.status).toBe(201);
    expect(
      (
        await apiJson('POST', `/api/v1/saas/refunds/${ref2.json.data.id}/process`, superToken, {
          decision: 'REJECT',
        })
      ).status,
    ).toBe(200);

    // GRACE status with past graceEndsAt -> automatic 402 SUBSCRIPTION_EXPIRED on ERP writes
    const pastGrace = await apiJson('PATCH', `/api/v1/saas/subscriptions/${shop.tenantId}`, superToken, {
      status: 'GRACE',
      graceEndsAt: '2020-01-01T00:00:00.000Z',
    });
    expect(pastGrace.status).toBe(200);
    const graceBlocked = await apiJson<{ error: { code: string } }>('POST', '/api/v1/expenses/categories', shop.token, {
      name: 'Grace Expired Write',
    });
    expect(graceBlocked.status).toBe(402);
    expect(graceBlocked.json.error.code).toBe('SUBSCRIPTION_EXPIRED');

    // Restore to ACTIVE PRO so we can create a non-owner staff user and verify portal Owner-only guards
    expect(
      (await apiJson('PATCH', `/api/v1/saas/subscriptions/${shop.tenantId}`, superToken, { planCode: 'PRO', status: 'ACTIVE' })).status,
    ).toBe(200);

    const staffRole = await apiJson<{ data: { id: string } }>('POST', '/api/v1/roles', shop.token, {
      name: 'Shop Clerk',
      permissions: ['sale.invoice.view'],
    });
    expect(staffRole.status).toBe(201);
    const clerkCreate = await apiJson('POST', '/api/v1/users', shop.token, {
      displayName: 'Clerk One',
      phone: '01788000042',
      password: 'ClerkPassword#2026',
      roleId: staffRole.json.data.id,
    });
    expect(clerkCreate.status).toBe(201);
    const clerkLogin = await apiJson<{ data: { accessToken: string } }>('POST', '/api/v1/auth/login', null, {
      identifier: '01788000042',
      password: 'ClerkPassword#2026',
    });
    expect(clerkLogin.status).toBe(200);
    const clerkToken = clerkLogin.json.data.accessToken;

    // Non-owner cannot create subscription invoices, submit payments, or decide support access
    expect(
      (await apiJson('POST', '/api/v1/tenant-portal/invoices', clerkToken, { kind: 'SUBSCRIPTION', planCode: 'PRO', months: 1 })).status,
    ).toBe(403);
    expect(
      (
        await apiJson('POST', '/api/v1/tenant-portal/payments', clerkToken, {
          invoiceId: manualInv2.json.data.id,
          method: 'BKASH',
          senderNumber: '01788000042',
          trxId: 'CLK0001',
          amountMinor: 10000,
        })
      ).status,
    ).toBe(403);

    // Support access DENY + double-decide 409
    const supReq = await apiJson<{ data: { id: string } }>('POST', '/api/v1/saas/support-access', superToken, {
      tenantId: shop.tenantId,
      reason: 'Testing owner denial path',
      ttlMinutes: 30,
    });
    expect(supReq.status).toBe(201);
    expect(
      (await apiJson('POST', `/api/v1/tenant-portal/support-access/${supReq.json.data.id}/decide`, clerkToken, { decision: 'APPROVE' })).status,
    ).toBe(403);
    expect(
      (await apiJson('POST', `/api/v1/tenant-portal/support-access/${supReq.json.data.id}/decide`, shop.token, { decision: 'REJECT' })).status,
    ).toBe(200);
    expect(
      (await apiJson('POST', `/api/v1/tenant-portal/support-access/${supReq.json.data.id}/decide`, shop.token, { decision: 'APPROVE' })).status,
    ).toBe(409);

    // Platform staff edit + disable -> disabled staff immediately rejected (403)
    const tempStaff = await apiJson<{ data: { id: string } }>('POST', '/api/v1/saas/team', superToken, {
      displayName: 'Temp Analyst',
      email: 'tempanalyst@hisabiq.com',
      phone: '01700000099',
      password: 'StaffPass#2026!',
      staffCode: 'HQ-TMP1',
      assignments: [{ roleId: 'ANALYST', scope: 'ALL' }],
    });
    expect(tempStaff.status).toBe(201);
    const tempLogin = await apiJson<{ data: { accessToken: string } }>('POST', '/api/v1/saas/auth/login', null, {
      email: 'tempanalyst@hisabiq.com',
      password: 'StaffPass#2026!',
    });
    expect(tempLogin.status).toBe(200);
    expect(
      (
        await apiJson('PATCH', `/api/v1/saas/team/${tempStaff.json.data.id}`, superToken, {
          status: 'DISABLED',
        })
      ).status,
    ).toBe(200);
    expect((await apiJson('GET', '/api/v1/saas/auth/me', tempLogin.json.data.accessToken)).status).toBe(403);
    expect((await apiJson('GET', '/api/v1/saas/plans', superToken)).status).toBe(200);

    // P0 #1 regression: cumulative refund cap blocks requesting > paid amount across multiple refunds
    const partialRef1 = await apiJson<{ data: { id: string } }>('POST', '/api/v1/saas/refunds', superToken, {
      paymentId: payA.json.data.id,
      amountMinor: 20000,
      method: 'BKASH',
      reason: 'First partial refund',
    });
    expect(partialRef1.status).toBe(201);
    const overCumulativeRef = await apiJson('POST', '/api/v1/saas/refunds', superToken, {
      paymentId: payA.json.data.id,
      amountMinor: 10000,
      method: 'BKASH',
      reason: 'Would exceed 25000 paid',
    });
    expect(overCumulativeRef.status).toBe(400);

    // P1 #5 regression: mismatched invoice kind vs addon.kind rejected with 400
    expect(
      (await apiJson('POST', '/api/v1/tenant-portal/invoices', shop.token, { kind: 'ADDON', addonCode: 'SMS_500' })).status,
    ).toBe(400);
    expect(
      (await apiJson('POST', '/api/v1/tenant-portal/invoices', shop.token, { kind: 'SMS_PACK', addonCode: 'REPORTS_PLUS' })).status,
    ).toBe(400);

    // P0 #2 regression: support-access / SUPER_ADMIN override token blocked from /auth/tenants, /auth/switch-tenant, /auth/pin
    const supOverride = await apiJson<{ data: { accessToken: string } }>(
      'POST',
      '/api/v1/saas/support-access/super-admin-override',
      superToken,
      { tenantId: shop.tenantId, mode: 'READ_WRITE', reason: 'Verify auth escape blocked', ttlMinutes: 15 },
    );
    expect(supOverride.status).toBe(201);
    const supTok = supOverride.json.data.accessToken;
    expect((await apiJson('GET', '/api/v1/auth/tenants', supTok)).status).toBe(403);
    expect((await apiJson('POST', '/api/v1/auth/switch-tenant', supTok, { tenantId: shop.tenantId })).status).toBe(403);
    expect((await apiJson('POST', '/api/v1/auth/pin', supTok, { newPin: '123456' })).status).toBe(403);

    // P2 #7 regression: tenant-scoped SUPPORT_LEAD cannot publish global KB articles
    const scopedLead = await apiJson('POST', '/api/v1/saas/team', superToken, {
      displayName: 'Scoped Lead',
      email: 'scopedlead@hisabiq.com',
      phone: '01700000088',
      password: 'StaffPass#2026!',
      staffCode: 'HQ-SL1',
      assignments: [{ roleId: 'SUPPORT_LEAD', scope: [shop.tenantId] }],
    });
    expect(scopedLead.status).toBe(201);
    const scopedLeadLogin = await apiJson<{ data: { accessToken: string } }>('POST', '/api/v1/saas/auth/login', null, {
      email: 'scopedlead@hisabiq.com',
      password: 'StaffPass#2026!',
    });
    expect(
      (
        await apiJson('POST', '/api/v1/saas/kb', scopedLeadLogin.json.data.accessToken, {
          slug: 'scoped-attempt',
          title: 'Should Fail',
          category: 'POS',
          body: 'Scoped staff cannot publish global KB',
          published: true,
        })
      ).status,
    ).toBe(403);
  });
});
