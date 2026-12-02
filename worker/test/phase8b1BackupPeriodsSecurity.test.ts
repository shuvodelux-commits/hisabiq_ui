import { env, runDurableObjectAlarm, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { WorkerEnv } from '../src/env.ts';
import { generateUlid } from '../src/domain/ulid.ts';
import { sha256Hex } from '../src/domain/backupCrypto.ts';

const testEnv = env as unknown as WorkerEnv;

const BOOTSTRAP_SECRET = 'test-only-saas-bootstrap-secret-min-32-bytes-2026';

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
): Promise<{ tenantId: string; userId: string; token: string; refreshToken: string; businessName: string }> {
  const res = await apiJson<{
    data: { accessToken: string; refreshToken: string; user: { id: string }; tenant: { id: string } };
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
    refreshToken: res.json.data.refreshToken,
    businessName,
  };
}

async function ensureSuperAdmin(): Promise<string> {
  const boot = await apiJson<{ data: { accessToken: string } }>(
    'POST',
    '/api/v1/saas/auth/bootstrap',
    null,
    {
      displayName: 'Phase8B SuperAdmin',
      email: 'super8b@hisabiq.com',
      phone: '01700000081',
      password: 'SuperAdmin#2026!',
      staffCode: 'HQ-8B1',
    },
    { 'X-Bootstrap-Secret': BOOTSTRAP_SECRET },
  );
  if (boot.status === 201) return boot.json.data.accessToken;
  const login = await apiJson<{ data: { accessToken: string } }>('POST', '/api/v1/saas/auth/login', null, {
    email: 'super8b@hisabiq.com',
    password: 'SuperAdmin#2026!',
  });
  expect(login.status).toBe(200);
  return login.json.data.accessToken;
}

async function createTestProduct(
  token: string,
  name: string,
  sku: string,
  sellingPriceMinor: number,
): Promise<string> {
  const meta = await apiJson<{ data: { units: Array<{ id: string }> } }>('GET', '/api/v1/catalog/metadata-v1', token);
  expect(meta.status).toBe(200);
  const baseUnitId = meta.json.data.units[0]?.id;
  expect(baseUnitId).toBeTruthy();
  const res = await apiJson<{ data: { id: string } }>(
    'POST',
    '/api/v1/products',
    token,
    {
      name,
      baseUnitId,
      purchasePriceMinor: Math.max(100, Math.floor(sellingPriceMinor * 0.8)),
      sellingPriceMinor,
      minStockQty: 0,
      brandId: null,
      categoryId: null,
      sku,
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
    },
    { 'Idempotency-Key': generateUlid() },
  );
  expect(res.status).toBe(201);
  return res.json.data.id;
}

describe('Phase 8B-1 (MOD-022): Accounting Period Locks, Dual-Mode Backups, Smart R2 Alarm, Reset & Live Security Sessions', () => {
  it('1. Accounting Period Locks (409 PERIOD_LOCKED across postings & voids, drafts/future allowed) & Permission-Based Reopen', async () => {
    const shop = await signupShop('01799000101', 'Period Lock Traders');

    // Create expense category + post an expense on 2026-10-15 (cash-session OFF by default)
    const cat = await apiJson<{ data: { id: string } }>('POST', '/api/v1/expenses/categories', shop.token, {
      name: 'Office Cleaning',
    });
    expect(cat.status).toBe(201);

    const expOct = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/expenses',
      shop.token,
      {
        categoryId: cat.json.data.id,
        title: 'October cleaning bill',
        totalMinor: 50000,
        businessDate: '2026-10-15',
        notes: 'October cleaning',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(expOct.status).toBe(201);

    // Close period through 2026-10-31
    const close1 = await apiJson<{ data: { lockedThroughDate: string; period: { status: string } } }>(
      'POST',
      '/api/v1/periods/close',
      shop.token,
      { lockedThroughDate: '2026-10-31', note: 'October monthly close' },
    );
    expect(close1.status).toBe(201);
    expect(close1.json.data.lockedThroughDate).toBe('2026-10-31');

    // GET /api/v1/periods reflects active lock
    const list1 = await apiJson<{ data: { lockedThroughDate: string; periods: unknown[] } }>(
      'GET',
      '/api/v1/periods',
      shop.token,
    );
    expect(list1.status).toBe(200);
    expect(list1.json.data.lockedThroughDate).toBe('2026-10-31');
    expect(list1.json.data.periods.length).toBe(1);

    // Closing same/earlier date fails 409 CONFLICT
    expect(
      (await apiJson('POST', '/api/v1/periods/close', shop.token, { lockedThroughDate: '2026-10-31' })).status,
    ).toBe(409);

    // Posting an expense on 2026-10-20 fails 409 PERIOD_LOCKED
    const blockedExp = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/expenses',
      shop.token,
      {
        categoryId: cat.json.data.id,
        title: 'Backdated expense',
        totalMinor: 10000,
        businessDate: '2026-10-20',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(blockedExp.status).toBe(409);
    expect(blockedExp.json.error.code).toBe('PERIOD_LOCKED');

    // Voiding the 2026-10-15 expense fails 409 PERIOD_LOCKED
    const blockedVoid = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/expenses/${expOct.json.data.id}/void`,
      shop.token,
      { expectedVersion: 1, reason: 'Trying to void locked expense' },
    );
    expect(blockedVoid.status).toBe(409);
    expect(blockedVoid.json.error.code).toBe('PERIOD_LOCKED');

    // Opening a party balance on 2026-10-10 fails 409 PERIOD_LOCKED
    const cust = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v2/parties',
      shop.token,
      {
        selectedRole: 'CUSTOMER',
        roles: ['CUSTOMER'],
        name: 'Hasan Store',
        phone: '01799000109',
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
    expect(cust.status).toBe(201);
    const blockedOpening = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v2/parties/${cust.json.data.id}/opening`,
      shop.token,
      {
        role: 'CUSTOMER',
        direction: 'RECEIVABLE',
        amountMinor: 15000,
        businessDate: '2026-10-10',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(blockedOpening.status).toBe(409);
    expect(blockedOpening.json.error.code).toBe('PERIOD_LOCKED');

    // Posting an expense AFTER the lock (2026-11-05) succeeds!
    const novExp = await apiJson(
      'POST',
      '/api/v1/expenses',
      shop.token,
      {
        categoryId: cat.json.data.id,
        title: 'November cleaning bill',
        totalMinor: 20000,
        businessDate: '2026-11-05',
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(novExp.status).toBe(201);

    // Master-data edits & non-posting sale drafts succeed even while period is locked
    const draftRes = await apiJson(
      'POST',
      '/api/v1/sales/drafts',
      shop.token,
      {
        label: 'Locked-period draft',
        customerName: null,
        itemCount: 0,
        grandTotalMinor: 0,
        cart: { items: [] },
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(draftRes.status).toBe(201);

    // Permission-based reopen: create a staff user WITHOUT periods.reopen -> 403, then WITH periods.reopen -> 200
    const noReopenRole = await apiJson<{ data: { id: string } }>('POST', '/api/v1/roles', shop.token, {
      name: 'Junior Clerk',
      permissions: ['periods.view', 'periods.close'],
    });
    expect(noReopenRole.status).toBe(201);
    const clerk = await apiJson<{ data: { id: string } }>('POST', '/api/v1/users', shop.token, {
      displayName: 'Junior Clerk',
      phone: '01799000102',
      password: 'StaffPassword#2026!',
      roleId: noReopenRole.json.data.id,
    });
    expect(clerk.status).toBe(201);
    const clerkLogin = await apiJson<{ data: { accessToken: string } }>('POST', '/api/v1/auth/login', null, {
      identifier: '01799000102',
      password: 'StaffPassword#2026!',
    });
    expect(clerkLogin.status).toBe(200);

    expect(
      (await apiJson('POST', '/api/v1/periods/reopen', clerkLogin.json.data.accessToken, { reason: 'Unauthorized reopen' }))
        .status,
    ).toBe(403);

    // Short reason (< 5 chars) rejected by Owner
    expect((await apiJson('POST', '/api/v1/periods/reopen', shop.token, { reason: 'fix' })).status).toBe(400);

    // Custom role granted periods.reopen succeeds with mandatory reason
    const seniorRole = await apiJson<{ data: { id: string } }>('POST', '/api/v1/roles', shop.token, {
      name: 'Chief Accountant',
      permissions: ['periods.view', 'periods.close', 'periods.reopen'],
    });
    expect(seniorRole.status).toBe(201);
    const senior = await apiJson('POST', '/api/v1/users', shop.token, {
      displayName: 'Chief Accountant',
      phone: '01799000103',
      password: 'StaffPassword#2026!',
      roleId: seniorRole.json.data.id,
    });
    expect(senior.status).toBe(201);
    const seniorLogin = await apiJson<{ data: { accessToken: string } }>('POST', '/api/v1/auth/login', null, {
      identifier: '01799000103',
      password: 'StaffPassword#2026!',
    });
    const reopenRes = await apiJson<{ data: { previousLockedThroughDate: string; lockedThroughDate: string | null } }>(
      'POST',
      '/api/v1/periods/reopen',
      seniorLogin.json.data.accessToken,
      { reason: 'Correcting October supplier VAT invoice' },
    );
    expect(reopenRes.status).toBe(200);
    expect(reopenRes.json.data.previousLockedThroughDate).toBe('2026-10-31');
    expect(reopenRes.json.data.lockedThroughDate).toBeNull();

    // Now voiding the 2026-10-15 expense succeeds!
    const okVoid = await apiJson('POST', `/api/v1/expenses/${expOct.json.data.id}/void`, shop.token, {
      expectedVersion: 1,
      reason: 'Reopened to void duplicate October rent',
    });
    expect(okVoid.status).toBe(200);

    // Verify PERIOD_CLOSED & PERIOD_REOPENED audit events exist
    const audit = await apiJson<{ data: Array<{ eventType: string }> }>('GET', '/api/v1/audit-ledger', shop.token);
    expect(audit.status).toBe(200);
    const types = audit.json.data.map((e) => e.eventType);
    expect(types).toContain('PERIOD_CLOSED');
    expect(types).toContain('PERIOD_REOPENED');
  });

  it('2. Dual-Mode Backups (SHA-256 JSON + AES-256-GCM Secret), Tamper Detection, Cross-Tenant Denial & Atomic Restore', async () => {
    const shopA = await signupShop('01799000201', 'Alpha Backup Shop');
    const shopB = await signupShop('01799000202', 'Beta Backup Shop');

    // Status & secret rotation
    const status0 = await apiJson<{ data: { backupSecretConfigured: boolean; retentionPolicy: { dailyDays: number; weeklyCount: number } } }>(
      'GET',
      '/api/v1/backup/status',
      shopA.token,
    );
    expect(status0.status).toBe(200);
    expect(status0.json.data.backupSecretConfigured).toBe(false);
    expect(status0.json.data.retentionPolicy.dailyDays).toBe(7);
    expect(status0.json.data.retentionPolicy.weeklyCount).toBe(4);

    // Wrong Step-Up password -> 401; short secret -> 400; valid -> 200
    expect(
      (
        await apiJson('POST', '/api/v1/backup/secret', shopA.token, {
          currentPassword: 'WrongPassword!',
          newSecret: 'MySuperSecretKey#2026',
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await apiJson('POST', '/api/v1/backup/secret', shopA.token, {
          currentPassword: 'OwnerPassword#2026!',
          newSecret: 'short',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await apiJson('POST', '/api/v1/backup/secret', shopA.token, {
          currentPassword: 'OwnerPassword#2026!',
          newSecret: 'FirstBackupSecret#2026',
        })
      ).status,
    ).toBe(200);

    // Rotating requires valid currentSecret
    expect(
      (
        await apiJson('POST', '/api/v1/backup/secret', shopA.token, {
          currentPassword: 'OwnerPassword#2026!',
          currentSecret: 'WrongCurrentSecret!',
          newSecret: 'SecondBackupSecret#2026',
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await apiJson('POST', '/api/v1/backup/secret', shopA.token, {
          currentPassword: 'OwnerPassword#2026!',
          currentSecret: 'FirstBackupSecret#2026',
          newSecret: 'SecondBackupSecret#2026',
        })
      ).status,
    ).toBe(200);

    // Create a product before export
    await createTestProduct(shopA.token, 'Pre-Backup Rice 5kg', 'RICE-5KG', 45000);

    // 1) Plaintext SHA-256 export & tamper check
    const plainExport = await apiJson<{
      data: { encrypted: boolean; checksumSha256: string; archive: { payload: Record<string, unknown>; checksumSha256: string } };
    }>('POST', '/api/v1/backup/export', shopA.token, { note: 'Plaintext snapshot' });
    expect(plainExport.status).toBe(200);
    expect(plainExport.json.data.encrypted).toBe(false);

    const inspectOk = await apiJson<{ data: { valid: boolean; tenantMatches: boolean; encrypted: boolean } }>(
      'POST',
      '/api/v1/backup/inspect',
      shopA.token,
      { archive: plainExport.json.data.archive },
    );
    expect(inspectOk.status).toBe(200);
    expect(inspectOk.json.data.valid).toBe(true);
    expect(inspectOk.json.data.tenantMatches).toBe(true);

    // Tamper archive -> 400 BACKUP_CHECKSUM_MISMATCH
    const tampered = structuredClone(plainExport.json.data.archive);
    tampered.payload.businessName = 'Tampered Name';
    const inspectTampered = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/backup/inspect',
      shopA.token,
      { archive: tampered },
    );
    expect(inspectTampered.status).toBe(400);
    expect(inspectTampered.json.error.code).toBe('BACKUP_CHECKSUM_MISMATCH');

    // Cross-tenant inspect & restore denial
    const crossInspect = await apiJson<{ data: { tenantMatches: boolean } }>(
      'POST',
      '/api/v1/backup/inspect',
      shopB.token,
      { archive: plainExport.json.data.archive },
    );
    expect(crossInspect.status).toBe(200);
    expect(crossInspect.json.data.tenantMatches).toBe(false);

    const crossRestore = await apiJson<{ error: { code: string } }>('POST', '/api/v1/backup/restore', shopB.token, {
      archive: plainExport.json.data.archive,
      currentPassword: 'OwnerPassword#2026!',
      confirmationPhrase: 'RESTORE Beta Backup Shop',
    });
    expect(crossRestore.status).toBe(403);
    expect(crossRestore.json.error.code).toBe('TENANT_MISMATCH');

    // 2) Encrypted AES-256-GCM export -> inspect guards -> mutate -> restore back to pre-mutation state!
    const encExport = await apiJson<{ data: { encrypted: boolean; archive: unknown } }>(
      'POST',
      '/api/v1/backup/export',
      shopA.token,
      { passphrase: 'SecondBackupSecret#2026', note: 'Encrypted snapshot' },
    );
    expect(encExport.status).toBe(200);
    expect(encExport.json.data.encrypted).toBe(true);

    // Missing passphrase -> 400 BACKUP_SECRET_REQUIRED; wrong passphrase -> 400 INVALID_BACKUP_SECRET
    expect(
      (await apiJson('POST', '/api/v1/backup/inspect', shopA.token, { archive: encExport.json.data.archive })).status,
    ).toBe(400);
    expect(
      (
        await apiJson('POST', '/api/v1/backup/inspect', shopA.token, {
          archive: encExport.json.data.archive,
          passphrase: 'WrongPassphrase#9999',
        })
      ).status,
    ).toBe(400);

    // Add a second product AFTER backup
    await createTestProduct(shopA.token, 'Post-Backup Oil 1L', 'OIL-1L', 19500);

    // Wrong confirmation phrase -> 400 CONFIRMATION_MISMATCH
    expect(
      (
        await apiJson('POST', '/api/v1/backup/restore', shopA.token, {
          archive: encExport.json.data.archive,
          passphrase: 'SecondBackupSecret#2026',
          currentPassword: 'OwnerPassword#2026!',
          confirmationPhrase: 'RESTORE Wrong Name',
        })
      ).status,
    ).toBe(400);

    // Valid atomic restore from encrypted archive
    const restoreRes = await apiJson<{
      data: { restoredTables: number; restoredRows: number; safetySnapshotKey: string | null };
    }>('POST', '/api/v1/backup/restore', shopA.token, {
      archive: encExport.json.data.archive,
      passphrase: 'SecondBackupSecret#2026',
      currentPassword: 'OwnerPassword#2026!',
      confirmationPhrase: 'RESTORE Alpha Backup Shop',
      note: 'Rolling back Oil test product',
    });
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.json.data.restoredTables).toBeGreaterThan(0);
    expect(restoreRes.json.data.safetySnapshotKey).toMatch(/^backups\//);

    // Verify Post-Backup Oil 1L is gone and Pre-Backup Rice 5kg is restored!
    const prodsAfter = await apiJson<{ data: Array<{ name: string }> }>('GET', '/api/v1/products', shopA.token);
    expect(prodsAfter.status).toBe(200);
    expect(prodsAfter.json.data.map((p) => p.name)).toEqual(['Pre-Backup Rice 5kg']);
  });

  it('3. Business Reset (Preserves Team/Roles/Settings), Smart Rolling 7d/4w R2 Pruning, Idle-Day Skip & Daily Metering', async () => {
    const superToken = await ensureSuperAdmin();
    const shop = await signupShop('01799000301', 'Reset & Alarm Shop');
    const otherShop = await signupShop('01799000302', 'Other Shop Isolation');

    // Create a custom role, staff member, product, and expense
    const roleRes = await apiJson<{ data: { id: string } }>('POST', '/api/v1/roles', shop.token, {
      name: 'Sales Helper',
      permissions: ['sale.invoice.view'],
    });
    expect(roleRes.status).toBe(201);
    const staffRes = await apiJson('POST', '/api/v1/users', shop.token, {
      displayName: 'Karim Staff',
      phone: '01799000309',
      password: 'StaffPassword#2026!',
      roleId: roleRes.json.data.id,
    });
    expect(staffRes.status).toBe(201);

    await createTestProduct(shop.token, 'Temp Reset Product', 'TMP-001', 5000);

    // Owner cannot poison maintenance clock with custom nowIso (403 FORBIDDEN — P1-5)
    expect(
      (
        await apiJson('POST', '/api/v1/backup/maintenance/run', shop.token, {
          force: true,
          nowIso: '2099-12-31T02:00:00.000Z',
        })
      ).status,
    ).toBe(403);

    // Owner manual run without nowIso succeeds
    expect((await apiJson('POST', '/api/v1/backup/maintenance/run', shop.token, { force: true })).status).toBe(200);

    // Mint SUPER_ADMIN READ_WRITE override for deterministic date simulation across 5 weeks
    const superOverride = await apiJson<{ data: { accessToken: string } }>(
      'POST',
      '/api/v1/saas/support-access/super-admin-override',
      superToken,
      { tenantId: shop.tenantId, mode: 'READ_WRITE', reason: 'Deterministic rolling backup check', ttlMinutes: 30 },
    );
    expect(superOverride.status).toBe(201);
    const maintToken = superOverride.json.data.accessToken;

    // Smart Rolling R2 Maintenance: Day 1 with activity -> takes daily + weekly
    const maint1 = await apiJson<{
      data: {
        dailyBackupTaken: boolean;
        dailyBackupSkippedIdle: boolean;
        dailyR2Key: string;
        weeklyBackupTaken: boolean;
        weeklyR2Key: string;
        telemetry: { activeProducts: number; activeUsers: number };
      };
    }>('POST', '/api/v1/backup/maintenance/run', maintToken, {
      force: true,
      nowIso: '2027-01-01T02:00:00.000Z',
    });
    expect(maint1.status).toBe(200);
    expect(maint1.json.data.dailyBackupTaken).toBe(true);
    expect(maint1.json.data.weeklyBackupTaken).toBe(true);
    expect(maint1.json.data.telemetry.activeProducts).toBe(1);
    expect(maint1.json.data.telemetry.activeUsers).toBe(2);

    // Owner self-serve R2 download succeeds; otherShop gets 404; path traversal gets 400
    const dlOk = await SELF.fetch('https://hisabiq.test/api/v1/backup/r2/daily/2027-01-01.json', {
      headers: { Authorization: `Bearer ${shop.token}` },
    });
    expect(dlOk.status).toBe(200);
    const dlForeign = await SELF.fetch('https://hisabiq.test/api/v1/backup/r2/daily/2027-01-01.json', {
      headers: { Authorization: `Bearer ${otherShop.token}` },
    });
    expect(dlForeign.status).toBe(404);
    const dlBad = await SELF.fetch('https://hisabiq.test/api/v1/backup/r2/daily/..evil.json', {
      headers: { Authorization: `Bearer ${shop.token}` },
    });
    expect(dlBad.status).toBe(400);

    // Day 2 with 0 new writes (force: false) -> skips idle day!
    const maintIdle = await apiJson<{ data: { dailyBackupTaken: boolean; dailyBackupSkippedIdle: boolean } }>(
      'POST',
      '/api/v1/backup/maintenance/run',
      maintToken,
      { force: false, nowIso: '2027-01-02T02:00:00.000Z' },
    );
    expect(maintIdle.status).toBe(200);
    expect(maintIdle.json.data.dailyBackupTaken).toBe(false);
    expect(maintIdle.json.data.dailyBackupSkippedIdle).toBe(true);

    // Simulate 10 more forced days across 5 weeks -> R2 auto-prunes to <= 7 daily and <= 4 weekly!
    const sampleDates = [
      '2027-01-02T02:00:00.000Z',
      '2027-01-03T02:00:00.000Z',
      '2027-01-04T02:00:00.000Z',
      '2027-01-05T02:00:00.000Z',
      '2027-01-06T02:00:00.000Z',
      '2027-01-07T02:00:00.000Z',
      '2027-01-10T02:00:00.000Z',
      '2027-01-17T02:00:00.000Z',
      '2027-01-24T02:00:00.000Z',
      '2027-02-01T02:00:00.000Z',
    ];
    for (const dt of sampleDates) {
      const m = await apiJson('POST', '/api/v1/backup/maintenance/run', maintToken, { force: true, nowIso: dt });
      expect(m.status).toBe(200);
    }

    const dailyListed = await testEnv.MEDIA.list({ prefix: `backups/${shop.tenantId}/daily/` });
    const weeklyListed = await testEnv.MEDIA.list({ prefix: `backups/${shop.tenantId}/weekly/` });
    expect(dailyListed.objects.length).toBeLessThanOrEqual(7);
    expect(weeklyListed.objects.length).toBeLessThanOrEqual(4);

    // SaaS Control Center tenant detail surfaces daily usage telemetry
    const saasDetail = await apiJson<{ data: { usageTelemetry: Array<{ usage_date: string }> } }>(
      'GET',
      `/api/v1/saas/tenants/${shop.tenantId}`,
      superToken,
    );
    expect(saasDetail.status).toBe(200);
    expect(saasDetail.json.data.usageTelemetry.length).toBeGreaterThanOrEqual(1);

    // Create an expense before reset so we can verify exp_seq resets back to EXP-000001 after reset (P0-4)
    const expCat = await apiJson<{ data: { id: string } }>('POST', '/api/v1/expenses/categories', shop.token, {
      name: 'Pre-Reset Misc',
    });
    expect(expCat.status).toBe(201);
    const preResetExp = await apiJson<{ data: { number: string } }>(
      'POST',
      '/api/v1/expenses',
      shop.token,
      { categoryId: expCat.json.data.id, title: 'Before reset', totalMinor: 2500 },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(preResetExp.status).toBe(201);
    expect(preResetExp.json.data.number).toBe('EXP-000001');

    // Destructive Business Reset: wrong phrase -> 400; valid -> wipes products/txns while keeping Users & Roles!
    expect(
      (
        await apiJson('POST', '/api/v1/backup/reset', shop.token, {
          currentPassword: 'OwnerPassword#2026!',
          confirmationPhrase: 'RESET Wrong',
        })
      ).status,
    ).toBe(400);

    const resetRes = await apiJson<{
      data: { wipedTables: number; preservedUsers: number; preservedRoles: number; safetySnapshotKey: string | null };
    }>('POST', '/api/v1/backup/reset', shop.token, {
      currentPassword: 'OwnerPassword#2026!',
      confirmationPhrase: 'RESET Reset & Alarm Shop',
      note: 'Starting fresh fiscal year',
    });
    expect(resetRes.status).toBe(200);
    expect(resetRes.json.data.preservedUsers).toBe(2);
    expect(resetRes.json.data.preservedRoles).toBeGreaterThanOrEqual(7);
    expect(resetRes.json.data.safetySnapshotKey).toMatch(/^backups\//);

    // Products are wiped, default units were re-seeded so creating a new product works immediately (P0-4)!
    const prodsAfter = await apiJson<{ data: unknown[] }>('GET', '/api/v1/products', shop.token);
    expect(prodsAfter.status).toBe(200);
    expect(prodsAfter.json.data.length).toBe(0);
    await createTestProduct(shop.token, 'Fresh Post-Reset Product', 'FRESH-001', 7500);

    // Expense sequence reset cleanly back to EXP-000001 (P0-4)
    const expCat2 = await apiJson<{ data: { id: string } }>('POST', '/api/v1/expenses/categories', shop.token, {
      name: 'Post-Reset Misc',
    });
    expect(expCat2.status).toBe(201);
    const postResetExp = await apiJson<{ data: { number: string } }>(
      'POST',
      '/api/v1/expenses',
      shop.token,
      { categoryId: expCat2.json.data.id, title: 'After reset', totalMinor: 3000 },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(postResetExp.status).toBe(201);
    expect(postResetExp.json.data.number).toBe('EXP-000001');

    const hist = await apiJson<{ data: Array<{ kind: string }> }>('GET', '/api/v1/backup/history', shop.token);
    expect(hist.status).toBe(200);
    expect(hist.json.data.map((h) => h.kind)).toContain('RESET');
    expect(hist.json.data.map((h) => h.kind)).toContain('SAFETY_PRE_RESET');
  });

  it('4. Live Security Settings, Active Sessions List/Revoke, UA Metadata, Password & PIN Updates + Support Token Block', async () => {
    const superToken = await ensureSuperAdmin();
    const shop = await signupShop('01799000401', 'Security Sessions Shop');

    // Open a second active session (Device B) with explicit Chrome on Windows User-Agent (P1-3)
    const loginB = await apiJson<{ data: { accessToken: string; refreshToken: string } }>(
      'POST',
      '/api/v1/auth/login',
      null,
      { identifier: '01799000401', password: 'OwnerPassword#2026!' },
      { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36' },
    );
    expect(loginB.status).toBe(200);

    const secInfo = await apiJson<{ data: { hasPin: boolean; activeSessionCount: number } }>(
      'GET',
      '/api/v1/settings/security',
      shop.token,
    );
    expect(secInfo.status).toBe(200);
    expect(secInfo.json.data.hasPin).toBe(false);
    expect(secInfo.json.data.activeSessionCount).toBe(2);

    const sessions = await apiJson<{
      data: Array<{ familyId: string; isCurrent: boolean; deviceLabel: string; userAgent: string | null }>;
    }>('GET', '/api/v1/settings/security/sessions', shop.token);
    expect(sessions.status).toBe(200);
    expect(sessions.json.data.length).toBe(2);
    const otherSession = sessions.json.data.find((s) => !s.isCurrent);
    expect(otherSession).toBeTruthy();
    expect(otherSession?.deviceLabel).toBe('Chrome on Windows');
    expect(otherSession?.userAgent).toContain('Chrome/126');

    // Revoke Device B session -> Device B refresh immediately fails 401
    const revokeB = await apiJson(
      'POST',
      `/api/v1/settings/security/sessions/${otherSession?.familyId}/revoke`,
      shop.token,
    );
    expect(revokeB.status).toBe(200);
    expect(
      (await apiJson('POST', '/api/v1/auth/refresh', null, { refreshToken: loginB.json.data.refreshToken })).status,
    ).toBe(401);

    // Revoking already-revoked family returns 404; invalid ULID returns 400
    expect(
      (await apiJson('POST', `/api/v1/settings/security/sessions/${otherSession?.familyId}/revoke`, shop.token)).status,
    ).toBe(404);
    expect((await apiJson('POST', '/api/v1/settings/security/sessions/not-a-ulid/revoke', shop.token)).status).toBe(400);

    // Quick PIN setup requires currentPassword step-up (P2-1), then supports currentPin or currentPassword fallback
    expect((await apiJson('POST', '/api/v1/settings/security/pin', shop.token, { newPin: '123' })).status).toBe(400);
    expect((await apiJson('POST', '/api/v1/settings/security/pin', shop.token, { newPin: '654321' })).status).toBe(400);
    expect(
      (
        await apiJson('POST', '/api/v1/settings/security/pin', shop.token, {
          currentPassword: 'WrongPassword!',
          newPin: '654321',
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await apiJson('POST', '/api/v1/settings/security/pin', shop.token, {
          currentPassword: 'OwnerPassword#2026!',
          newPin: '654321',
        })
      ).status,
    ).toBe(200);
    expect((await apiJson('POST', '/api/v1/settings/security/pin', shop.token, { newPin: '112233' })).status).toBe(400);
    expect(
      (
        await apiJson('POST', '/api/v1/settings/security/pin', shop.token, {
          currentPin: '000000',
          newPin: '112233',
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await apiJson('POST', '/api/v1/settings/security/pin', shop.token, {
          currentPin: '654321',
          newPin: '112233',
        })
      ).status,
    ).toBe(200);
    // Forgot-PIN recovery via currentPassword step-up also succeeds
    expect(
      (
        await apiJson('POST', '/api/v1/settings/security/pin', shop.token, {
          currentPassword: 'OwnerPassword#2026!',
          newPin: '445566',
        })
      ).status,
    ).toBe(200);

    // Open Device C before password change -> password change revokes Device C refresh token (401)
    const loginC = await apiJson<{ data: { refreshToken: string } }>('POST', '/api/v1/auth/login', null, {
      identifier: '01799000401',
      password: 'OwnerPassword#2026!',
    });
    expect(loginC.status).toBe(200);

    // Password change -> wrong current 401, identical 400, valid 200 -> Device C revoked & login with new password works
    expect(
      (
        await apiJson('POST', '/api/v1/settings/security/password', shop.token, {
          currentPassword: 'WrongPassword!',
          newPassword: 'NewOwnerPass#2026!',
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await apiJson('POST', '/api/v1/settings/security/password', shop.token, {
          currentPassword: 'OwnerPassword#2026!',
          newPassword: 'OwnerPassword#2026!',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await apiJson('POST', '/api/v1/settings/security/password', shop.token, {
          currentPassword: 'OwnerPassword#2026!',
          newPassword: 'NewOwnerPass#2026!',
        })
      ).status,
    ).toBe(200);

    expect(
      (await apiJson('POST', '/api/v1/auth/refresh', null, { refreshToken: loginC.json.data.refreshToken })).status,
    ).toBe(401);

    const newLogin = await apiJson<{ data: { accessToken: string } }>('POST', '/api/v1/auth/login', null, {
      identifier: '01799000401',
      password: 'NewOwnerPass#2026!',
    });
    expect(newLogin.status).toBe(200);

    // Revoke-all other sessions accurately counts 1 active family (shop.token)
    const revokeAll = await apiJson<{ data: { revokedCount: number } }>(
      'POST',
      '/api/v1/settings/security/sessions/revoke-all',
      newLogin.json.data.accessToken,
      { includeCurrent: false },
    );
    expect(revokeAll.status).toBe(200);
    expect(revokeAll.json.data.revokedCount).toBe(1);

    // Support-access override token cannot mutate security credentials or revoke user sessions
    const override = await apiJson<{ data: { accessToken: string } }>(
      'POST',
      '/api/v1/saas/support-access/super-admin-override',
      superToken,
      { tenantId: shop.tenantId, mode: 'READ_WRITE', reason: 'Verify security credential isolation', ttlMinutes: 15 },
    );
    expect(override.status).toBe(201);
    const supTok = override.json.data.accessToken;
    expect(
      (
        await apiJson('POST', '/api/v1/settings/security/password', supTok, {
          currentPassword: 'NewOwnerPass#2026!',
          newPassword: 'HackedPass#2026!',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiJson('POST', '/api/v1/settings/security/pin', supTok, {
          currentPassword: 'NewOwnerPass#2026!',
          newPin: '999999',
        })
      ).status,
    ).toBe(403);
    expect(
      (await apiJson('POST', '/api/v1/settings/security/sessions/revoke-all', supTok, { includeCurrent: true })).status,
    ).toBe(403);

    // Audit ledger contains security events with ZERO plaintext passwords or PINs
    const auditText = JSON.stringify(
      (await apiJson('GET', '/api/v1/audit-ledger', newLogin.json.data.accessToken)).json,
    );
    expect(auditText).toContain('SECURITY_PASSWORD_CHANGED');
    expect(auditText).toContain('SECURITY_PIN_UPDATED');
    expect(auditText).not.toContain('NewOwnerPass#2026!');
    expect(auditText).not.toContain('445566');
  });

  it('5. Period Lock Exhaustive Matrix: Open Cash Session Guard (409 OPEN_CASH_SESSION), Cash Reopen Lock, 0-Value Sale/Purchase/Import, Inventory Adj & Partial Reopen', async () => {
    const shop = await signupShop('01799000501', 'Exhaustive Period Shop');
    const prodId = await createTestProduct(shop.token, 'Zero-Cost Freebie Item', 'FREE-001', 10000);

    // Reopening when no period is closed -> 409 CONFLICT
    expect(
      (await apiJson('POST', '/api/v1/periods/reopen', shop.token, { reason: 'Nothing closed yet' })).status,
    ).toBe(409);

    // Turn Cash Sessions ON and open a cash day on 2026-10-31
    expect(
      (await apiJson('POST', '/api/v1/settings/value', shop.token, { key: 'cash_session_enabled', value: 'on' })).status,
    ).toBe(200);
    const startCash = await apiJson<{ data: { id: string } }>(
      'POST',
      '/api/v1/money/day/start',
      shop.token,
      { openingAmountMinor: 0, businessDate: '2026-10-31', operationId: generateUlid() },
    );
    expect(startCash.status).toBe(201);

    // Closing period through 2026-10-31 while cash session is OPEN -> 409 OPEN_CASH_SESSION (P1-4)
    const blockedClose = await apiJson<{ error: { code: string } }>('POST', '/api/v1/periods/close', shop.token, {
      lockedThroughDate: '2026-10-31',
    });
    expect(blockedClose.status).toBe(409);
    expect(blockedClose.json.error.code).toBe('OPEN_CASH_SESSION');

    // Close cash session with 0 variance -> closing period through 2026-10-31 now succeeds
    const closeCash = await apiJson(
      'POST',
      `/api/v1/money/day/${startCash.json.data.id}/close`,
      shop.token,
      { countedClosingMinor: 0, operationId: generateUlid() },
    );
    expect(closeCash.status).toBe(200);

    const closePeriod = await apiJson('POST', '/api/v1/periods/close', shop.token, {
      lockedThroughDate: '2026-10-31',
      note: 'October final close',
    });
    expect(closePeriod.status).toBe(201);

    // Reopening the closed 0-variance cash day on 2026-10-31 -> 409 PERIOD_LOCKED (P0-1)
    const blockedReopenCash = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/money/day/${startCash.json.data.id}/reopen`,
      shop.token,
      { reason: 'Trying to reopen locked cash day', operationId: generateUlid() },
    );
    expect(blockedReopenCash.status).toBe(409);
    expect(blockedReopenCash.json.error.code).toBe('PERIOD_LOCKED');

    // Inventory adjustment on locked 2026-10-15 -> 409 PERIOD_LOCKED; post-lock 2026-11-10 -> 201
    const blockedAdj = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/inventory/adjustments',
      shop.token,
      { productId: prodId, qtyDelta: 5000, reason: 'RECOUNT', note: 'Locked period test', businessDate: '2026-10-15' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(blockedAdj.status, JSON.stringify(blockedAdj.json)).toBe(409);
    expect(blockedAdj.json.error.code).toBe('PERIOD_LOCKED');

    const okAdj = await apiJson(
      'POST',
      '/api/v1/inventory/adjustments',
      shop.token,
      { productId: prodId, qtyDelta: 5000, reason: 'RECOUNT', note: 'Open period test', businessDate: '2026-11-10' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(okAdj.status, JSON.stringify(okAdj.json)).toBe(201);

    // 0-value sale (100% discount) on locked 2026-10-15 -> 409 PERIOD_LOCKED (P0-1)
    const blockedZeroSale = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/sales',
      shop.token,
      {
        businessDate: '2026-10-15',
        lines: [{ productId: prodId, qtyMilli: 1000, unitPriceMinor: 1000, lineDiscountMinor: 1000 }],
        payments: [],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(blockedZeroSale.status, JSON.stringify(blockedZeroSale.json)).toBe(409);
    expect(blockedZeroSale.json.error.code).toBe('PERIOD_LOCKED');

    // Partial period reopen: invalid newLockedThroughDate >= currentLock -> 400; valid earlier date -> 200
    expect(
      (
        await apiJson('POST', '/api/v1/periods/reopen', shop.token, {
          reason: 'Invalid later rollback',
          newLockedThroughDate: '2026-10-31',
        })
      ).status,
    ).toBe(400);

    const partialReopen = await apiJson<{ data: { previousLockedThroughDate: string; lockedThroughDate: string } }>(
      'POST',
      '/api/v1/periods/reopen',
      shop.token,
      { reason: 'Reopen October only while keeping September closed', newLockedThroughDate: '2026-09-30' },
    );
    expect(partialReopen.status, JSON.stringify(partialReopen.json)).toBe(200);
    expect(partialReopen.json.data.previousLockedThroughDate).toBe('2026-10-31');
    expect(partialReopen.json.data.lockedThroughDate).toBe('2026-09-30');

    // Now 2026-10-15 is OPEN (succeeds) while 2026-09-15 is STILL LOCKED (409 PERIOD_LOCKED)
    const openAdjOct = await apiJson(
      'POST',
      '/api/v1/inventory/adjustments',
      shop.token,
      { productId: prodId, qtyDelta: 1000, reason: 'RECOUNT', note: 'Reopened Oct', businessDate: '2026-10-15' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(openAdjOct.status, JSON.stringify(openAdjOct.json)).toBe(201);
    const stillLockedSep = await apiJson(
      'POST',
      '/api/v1/inventory/adjustments',
      shop.token,
      { productId: prodId, qtyDelta: 1000, reason: 'RECOUNT', note: 'Still locked Sep', businessDate: '2026-09-15' },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(stillLockedSep.status, JSON.stringify(stillLockedSep.json)).toBe(409);

    // Close through future date (2027-12-31) -> batch product import with 0-cost opening stock hits 409 PERIOD_LOCKED (P0-1)
    expect(
      (await apiJson('POST', '/api/v1/periods/close', shop.token, { lockedThroughDate: '2027-12-31' })).status,
    ).toBe(201);
    const blockedImport = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/products/import',
      shop.token,
      {
        items: [
          {
            name: 'Free Promo Pack',
            sku: 'PROMO-0',
            baseUnitName: 'Piece',
            purchasePriceMinor: 0,
            sellingPriceMinor: 0,
            openingStockQty: 3000,
          },
        ],
      },
      { 'Idempotency-Key': generateUlid() },
    );
    expect(blockedImport.status, JSON.stringify(blockedImport.json)).toBe(409);
    expect(blockedImport.json.error.code).toBe('PERIOD_LOCKED');
  });

  it('6. Backup Crypto Hardening, 413 Byte Cap, Atomic Restore Rollback, R2 Tamper, SUPER_ADMIN Override & Direct DO alarm()', async () => {
    const superToken = await ensureSuperAdmin();
    const shop = await signupShop('01799000601', 'Atomic Restore Shop');
    await createTestProduct(shop.token, 'Original Survive Product', 'ORIG-001', 12000);

    // Verify provisionTenant auto-scheduled the nightly DO alarm & runDurableObjectAlarm fires it cleanly (P0-3)
    const stub = testEnv.TENANT.get(testEnv.TENANT.idFromName(shop.tenantId));
    const alarmRan = await runDurableObjectAlarm(stub);
    expect(alarmRan).toBe(true);
    const afterAlarmHist = await apiJson<{ data: Array<{ kind: string }> }>('GET', '/api/v1/backup/history', shop.token);
    expect(afterAlarmHist.status).toBe(200);
    expect(afterAlarmHist.json.data.some((h) => h.kind === 'AUTO_DAILY')).toBe(true);

    // 413 PAYLOAD_TOO_LARGE enforced via streaming readJsonObject (P1-1)
    const bigRes = await SELF.fetch('https://hisabiq.test/api/v1/backup/inspect', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${shop.token}`,
        'Content-Type': 'application/json',
        'Content-Length': String(6 * 1024 * 1024),
      },
      body: JSON.stringify({ archive: {} }),
    });
    expect(bigRes.status).toBe(413);

    // Crypto envelope validation guards (malformed base64, invalid iterations, bad salt/iv length — P2-2)
    expect(
      (
        await apiJson('POST', '/api/v1/backup/inspect', shop.token, {
          archive: {
            format: 'hisabiq-encrypted-backup',
            version: 1,
            alg: 'AES-256-GCM',
            kdf: 'PBKDF2-SHA256',
            iterations: 500,
            saltB64: 'AAAA',
            ivB64: 'AAAA',
            ciphertextB64: 'AAAA',
            tenantId: shop.tenantId,
            exportedAt: new Date().toISOString(),
          },
          passphrase: 'ValidPassphrase#2026',
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await apiJson('POST', '/api/v1/backup/inspect', shop.token, {
          archive: {
            format: 'hisabiq-encrypted-backup',
            version: 1,
            alg: 'AES-256-GCM',
            kdf: 'PBKDF2-SHA256',
            iterations: 10_001,
            saltB64: '!!!not-base64!!!',
            ivB64: 'AAAA',
            ciphertextB64: 'AAAA',
            tenantId: shop.tenantId,
            exportedAt: new Date().toISOString(),
          },
          passphrase: 'ValidPassphrase#2026',
        })
      ).status,
    ).toBe(400);

    // Export valid archive, then craft structurally invalid valid-checksum archives to verify 400 + atomic rollback (P1-2)
    const exp = await apiJson<{
      data: { archive: { payload: { tables: Record<string, Array<Record<string, unknown>>> }; checksumSha256: string } };
    }>('POST', '/api/v1/backup/export', shop.token, {});
    expect(exp.status).toBe(200);

    async function signPayload(payload: Record<string, unknown>) {
      return { payload, checksumSha256: await sha256Hex(JSON.stringify(payload)) };
    }

    // (a) Unknown column in row -> 400 INVALID_BACKUP_ARCHIVE (NOT 500)
    const badColPayload = structuredClone(exp.json.data.archive.payload) as unknown as {
      tables: Record<string, Array<Record<string, unknown>>>;
    };
    badColPayload.tables.products[0].injected_col = 'evil';
    const badColRes = await apiJson<{ error: { code: string } }>('POST', '/api/v1/backup/restore', shop.token, {
      archive: await signPayload(badColPayload),
      currentPassword: 'OwnerPassword#2026!',
      confirmationPhrase: 'RESTORE Atomic Restore Shop',
    });
    expect(badColRes.status).toBe(400);
    expect(badColRes.json.error.code).toBe('INVALID_BACKUP_ARCHIVE');

    // (b) Missing active owner in archive -> 400 INVALID_BACKUP_ARCHIVE + full rollback!
    const noOwnerPayload = structuredClone(exp.json.data.archive.payload) as unknown as {
      tables: Record<string, Array<Record<string, unknown>>>;
    };
    noOwnerPayload.tables.tenant_users = [];
    const noOwnerRes = await apiJson<{ error: { code: string } }>('POST', '/api/v1/backup/restore', shop.token, {
      archive: await signPayload(noOwnerPayload),
      currentPassword: 'OwnerPassword#2026!',
      confirmationPhrase: 'RESTORE Atomic Restore Shop',
    });
    expect(noOwnerRes.status).toBe(400);
    expect(noOwnerRes.json.error.code).toBe('INVALID_BACKUP_ARCHIVE');

    // Original data survived both failed restores untouched!
    const prodsSurvived = await apiJson<{ data: Array<{ name: string }> }>('GET', '/api/v1/products', shop.token);
    expect(prodsSurvived.status).toBe(200);
    expect(prodsSurvived.json.data.map((p) => p.name)).toEqual(['Original Survive Product']);

    // (c) Crafted tenant_meta trying to inject backup_secret_hash when local secret is unset is stripped (P1-2)
    const injectSecretPayload = structuredClone(exp.json.data.archive.payload) as unknown as {
      tables: Record<string, Array<Record<string, unknown>>>;
    };
    injectSecretPayload.tables.tenant_meta.push({ key: 'backup_secret_hash', value: 'pbkdf2$10001$dead$beef' });
    const restoreInject = await apiJson('POST', '/api/v1/backup/restore', shop.token, {
      archive: await signPayload(injectSecretPayload),
      currentPassword: 'OwnerPassword#2026!',
      confirmationPhrase: 'RESTORE Atomic Restore Shop',
    });
    expect(restoreInject.status).toBe(200);
    const statusPost = await apiJson<{ data: { backupSecretConfigured: boolean } }>(
      'GET',
      '/api/v1/backup/status',
      shop.token,
    );
    expect(statusPost.status).toBe(200);
    expect(statusPost.json.data.backupSecretConfigured).toBe(false);

    // R2 mismatched customMetadata.tenantId or empty object -> 404
    await testEnv.MEDIA.put(`backups/${shop.tenantId}/daily/2026-01-01.json`, '{"fake":true}', {
      customMetadata: { tenantId: '01ARZ3NDEKTSV4RRFFQ69G5FAV' },
    });
    expect(
      (
        await SELF.fetch('https://hisabiq.test/api/v1/backup/r2/daily/2026-01-01.json', {
          headers: { Authorization: `Bearer ${shop.token}` },
        })
      ).status,
    ).toBe(404);

    // SUPER_ADMIN READ_WRITE override can reset without owner password; READ_ONLY support gets 403
    const roOverride = await apiJson<{ data: { accessToken: string } }>(
      'POST',
      '/api/v1/saas/support-access/super-admin-override',
      superToken,
      { tenantId: shop.tenantId, mode: 'READ_ONLY', reason: 'Verify RO block on reset', ttlMinutes: 15 },
    );
    expect(roOverride.status).toBe(201);
    expect(
      (
        await apiJson('POST', '/api/v1/backup/reset', roOverride.json.data.accessToken, {
          confirmationPhrase: 'RESET Atomic Restore Shop',
        })
      ).status,
    ).toBe(403);

    const rwOverride = await apiJson<{ data: { accessToken: string } }>(
      'POST',
      '/api/v1/saas/support-access/super-admin-override',
      superToken,
      { tenantId: shop.tenantId, mode: 'READ_WRITE', reason: 'SuperAdmin assisted reset', ttlMinutes: 15 },
    );
    expect(rwOverride.status).toBe(201);
    const superReset = await apiJson('POST', '/api/v1/backup/reset', rwOverride.json.data.accessToken, {
      confirmationPhrase: 'RESET Atomic Restore Shop',
      note: 'SuperAdmin recovery reset',
    });
    expect(superReset.status).toBe(200);

    // Safety snapshots in R2 pruned to <= 3 even after 4 pre-destructive ops
    const safetyListed = await testEnv.MEDIA.list({ prefix: `backups/${shop.tenantId}/safety/` });
    expect(safetyListed.objects.length).toBeLessThanOrEqual(3);
  });

  it('7. Brute-Force Lockout (429 ACCOUNT_LOCKED) on Password/PIN/Backup-Secret, Cross-Tenant Session Isolation & Whitespace-Preserving Passwords', async () => {
    const shopA = await signupShop('01799000701', 'Lockout Shop A', '  SpacedPass#2026!  ');
    const shopB = await signupShop('01799000702', 'Lockout Shop B');

    // Whitespace-padded password preserved verbatim without trimming (P1-7)
    expect(
      (
        await apiJson('POST', '/api/v1/settings/security/pin', shopA.token, {
          currentPassword: '  SpacedPass#2026!  ',
          newPin: '789012',
        })
      ).status,
    ).toBe(200);

    // Cross-tenant session revocation attempt returns 404 (cannot see or revoke Shop A's session)
    const sessionsA = await apiJson<{ data: Array<{ familyId: string }> }>(
      'GET',
      '/api/v1/settings/security/sessions',
      shopA.token,
    );
    expect(sessionsA.status).toBe(200);
    expect(
      (
        await apiJson(
          'POST',
          `/api/v1/settings/security/sessions/${sessionsA.json.data[0].familyId}/revoke`,
          shopB.token,
        )
      ).status,
    ).toBe(404);

    // 5 failed currentPin attempts -> 429 ACCOUNT_LOCKED (P0-2)
    for (let i = 0; i < 4; i += 1) {
      expect(
        (
          await apiJson('POST', '/api/v1/settings/security/pin', shopA.token, {
            currentPin: '000000',
            newPin: '111111',
          })
        ).status,
      ).toBe(401);
    }
    const pinLocked = await apiJson<{ error: { code: string } }>('POST', '/api/v1/settings/security/pin', shopA.token, {
      currentPin: '000000',
      newPin: '111111',
    });
    expect(pinLocked.status).toBe(429);
    expect(pinLocked.json.error.code).toBe('ACCOUNT_LOCKED');

    // Configure backup secret on Shop B, then 5 failed currentSecret rotations -> 429 ACCOUNT_LOCKED (P0-2)
    expect(
      (
        await apiJson('POST', '/api/v1/backup/secret', shopB.token, {
          currentPassword: 'OwnerPassword#2026!',
          newSecret: 'InitialBackupSecret#2026',
        })
      ).status,
    ).toBe(200);
    for (let i = 0; i < 4; i += 1) {
      expect(
        (
          await apiJson('POST', '/api/v1/backup/secret', shopB.token, {
            currentPassword: 'OwnerPassword#2026!',
            currentSecret: 'WrongSecretAttempt!',
            newSecret: 'NextBackupSecret#2026',
          })
        ).status,
      ).toBe(401);
    }
    const secretLocked = await apiJson<{ error: { code: string } }>('POST', '/api/v1/backup/secret', shopB.token, {
      currentPassword: 'OwnerPassword#2026!',
      currentSecret: 'WrongSecretAttempt!',
      newSecret: 'NextBackupSecret#2026',
    });
    expect(secretLocked.status).toBe(429);
    expect(secretLocked.json.error.code).toBe('ACCOUNT_LOCKED');

    // 5 failed currentPassword attempts on /settings/security/password -> 429 ACCOUNT_LOCKED (P0-2)
    for (let i = 0; i < 4; i += 1) {
      expect(
        (
          await apiJson('POST', '/api/v1/settings/security/password', shopB.token, {
            currentPassword: 'WrongPassAttempt!',
            newPassword: 'BrandNewPass#2026!',
          })
        ).status,
      ).toBe(401);
    }
    const passLocked = await apiJson<{ error: { code: string } }>(
      'POST',
      '/api/v1/settings/security/password',
      shopB.token,
      {
        currentPassword: 'WrongPassAttempt!',
        newPassword: 'BrandNewPass#2026!',
      },
    );
    expect(passLocked.status).toBe(429);
    expect(passLocked.json.error.code).toBe('ACCOUNT_LOCKED');

    // revoke-all with includeCurrent: true revokes own session family too
    const revokeInc = await apiJson<{ data: { includeCurrent: boolean; revokedCount: number } }>(
      'POST',
      '/api/v1/settings/security/sessions/revoke-all',
      shopB.token,
      { includeCurrent: true },
    );
    expect(revokeInc.status).toBe(200);
    expect(revokeInc.json.data.includeCurrent).toBe(true);
    expect(revokeInc.json.data.revokedCount).toBe(1);
    expect(
      (await apiJson('POST', '/api/v1/auth/refresh', null, { refreshToken: shopB.refreshToken })).status,
    ).toBe(401);
  });
});
