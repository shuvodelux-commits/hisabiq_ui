import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import type { WorkerEnv } from '../src/env.ts';
import { generateUlid, isUlid } from '../src/domain/ulid.ts';

const workerEnv = env as unknown as WorkerEnv;
const workerExports = exports as unknown as {
  default: { fetch(input: string | Request, init?: RequestInit): Promise<Response> };
};

interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details: Record<string, string>;
    traceId: string;
  };
}

interface AuthData {
  accessToken: string;
  refreshToken: string;
  user: { id: string; username: string };
  tenant?: { id: string; name: string };
}

interface MeData {
  tenantId: string;
  timezone: string;
  user: { id: string; username: string; displayName: string; roleName: string };
  businessName: string;
  permissions: string[];
  features: string[];
}

let phoneSeq = 10000000;
function nextPhone(): string {
  phoneSeq += 1;
  return `017${String(phoneSeq).padStart(8, '0')}`;
}

async function apiPost<T>(
  path: string,
  body: unknown,
  accessToken?: string,
): Promise<{ status: number; json: T | null }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  const res = await workerExports.default.fetch(`https://hisabiq.local${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  if (res.status === 204) return { status: 204, json: null };
  return { status: res.status, json: (await res.json()) as T };
}

async function apiGet<T>(path: string, accessToken?: string): Promise<{ status: number; json: T }> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  const res = await workerExports.default.fetch(`https://hisabiq.local${path}`, {
    method: 'GET',
    headers,
  });
  return { status: res.status, json: (await res.json()) as T };
}

describe('Phase 1A (D19 / MOD-000): Control D1 Auth, Signup, JWT, Refresh Rotation & TenantDO Provisioning', () => {
  it('1. Happy path signup provisions Control D1 user/tenant/subscription + isolated TenantDO COA/roles and returns valid /me access', async () => {
    const phone = nextPhone();
    // Accept Bangla digits, spaces, and +880 prefix
    const banglaFormatted = '+88' + phone.replace(/[0-9]/g, (d) => '০১২৩৪৫৬৭৮৯'[Number(d)]);
    const signup = await apiPost<{ data: AuthData }>('/api/v1/auth/signup', {
      fullName: 'Rahim Uddin',
      phone: ` ${banglaFormatted.slice(0, 6)} ${banglaFormatted.slice(6)} `,
      password: 'ShopOwner#2026',
      businessName: 'Rahim Enterprise',
    });

    expect(signup.status).toBe(201);
    const data = signup.json!.data;
    expect(isUlid(data.user.id)).toBe(true);
    expect(data.user.username).toBe(phone);
    expect(data.tenant?.name).toBe('Rahim Enterprise');
    expect(isUlid(data.tenant?.id)).toBe(true);
    expect(/^[A-Za-z0-9._-]+$/.test(data.accessToken)).toBe(true);
    expect(/^[A-Za-z0-9._-]+$/.test(data.refreshToken)).toBe(true);

    // Verify /api/v1/me returns complete MyAccessResponse
    const me = await apiGet<{ data: MeData }>('/api/v1/me', data.accessToken);
    expect(me.status).toBe(200);
    expect(me.json.data.tenantId).toBe(data.tenant!.id);
    expect(me.json.data.timezone).toBe('Asia/Dhaka');
    expect(me.json.data.businessName).toBe('Rahim Enterprise');
    expect(me.json.data.user).toEqual({
      id: data.user.id,
      username: phone,
      displayName: 'Rahim Uddin',
      roleName: 'Owner',
    });
    expect(me.json.data.permissions).toContain('settings.setting.view');
    expect(me.json.data.permissions).toContain('user.account.view');
    expect(me.json.data.permissions).toContain('sale.invoice.create');
    expect(me.json.data.permissions).toContain('cash.session.start');
    expect(me.json.data.features).toContain('erp.core');
    expect(me.json.data.features).toContain('cash.session');

    // Verify raw refresh token is NEVER stored in Control D1 (only SHA-256 hash)
    const tokenRows = await workerEnv.CONTROL_DB.prepare(
      'SELECT token_hash FROM refresh_tokens WHERE user_id = ?',
    )
      .bind(data.user.id)
      .all<{ token_hash: string }>();
    expect(tokenRows.results).toHaveLength(1);
    expect(tokenRows.results[0].token_hash).not.toBe(data.refreshToken);
    expect(/^[0-9a-f]{64}$/.test(tokenRows.results[0].token_hash)).toBe(true);

    // Verify TenantDO was provisioned with default COA, Cash account, and system roles
    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(data.tenant!.id));
    const access = await stub.getMemberAccess(data.tenant!.id, data.user.id);
    expect(access.ok).toBe(true);
    if (access.ok) {
      expect(access.data.glAccountsCount).toBeGreaterThanOrEqual(12);
      expect(access.data.defaultCashAccountId).toBeTruthy();
      expect(access.data.rolesCount).toBeGreaterThanOrEqual(6);
    }
  });

  it('2. Signup validation & duplicate phone rejection: rejects bad BD phone, short password, blank fields, and duplicate mobile with 400/409', async () => {
    const phone = nextPhone();

    const badPhone = await apiPost<ApiErrorBody>('/api/v1/auth/signup', {
      fullName: 'Bad Phone',
      phone: '02123456789',
      password: 'Password123',
      businessName: 'Test Shop',
    });
    expect(badPhone.status).toBe(400);
    expect(badPhone.json!.error.code).toBe('VALIDATION_ERROR');
    expect(isUlid(badPhone.json!.error.traceId)).toBe(true);

    const shortPass = await apiPost<ApiErrorBody>('/api/v1/auth/signup', {
      fullName: 'Short Pass',
      phone,
      password: '1234567',
      businessName: 'Test Shop',
    });
    expect(shortPass.status).toBe(400);
    expect(shortPass.json!.error.code).toBe('VALIDATION_ERROR');

    const ok = await apiPost<{ data: AuthData }>('/api/v1/auth/signup', {
      fullName: 'First Owner',
      phone,
      password: 'Password123',
      businessName: 'First Shop',
    });
    expect(ok.status).toBe(201);

    const dup = await apiPost<ApiErrorBody>('/api/v1/auth/signup', {
      fullName: 'Second Owner',
      phone,
      password: 'Password456',
      businessName: 'Duplicate Shop',
    });
    expect(dup.status).toBe(409);
    expect(dup.json!.error.code).toBe('PHONE_ALREADY_REGISTERED');
  });

  it('3. Password login, failed-attempt lockout (5 strikes -> 429), and lockout reset after valid login', async () => {
    const phone = nextPhone();
    await apiPost('/api/v1/auth/signup', {
      fullName: 'Karim Traders',
      phone,
      password: 'Correct#Password1',
      businessName: 'Karim Store',
    });

    // 4 wrong attempts -> 401 INVALID_CREDENTIALS
    for (let i = 0; i < 4; i += 1) {
      const fail = await apiPost<ApiErrorBody>('/api/v1/auth/login', {
        identifier: phone,
        password: 'WrongPassword',
      });
      expect(fail.status).toBe(401);
      expect(fail.json!.error.code).toBe('INVALID_CREDENTIALS');
    }

    // 5th wrong attempt triggers lockout; subsequent attempt returns 429 ACCOUNT_LOCKED even with correct password
    const fifth = await apiPost<ApiErrorBody>('/api/v1/auth/login', {
      identifier: phone,
      password: 'WrongPassword',
    });
    expect(fifth.status).toBe(429);
    expect(fifth.json!.error.code).toBe('ACCOUNT_LOCKED');

    const lockedRightPass = await apiPost<ApiErrorBody>('/api/v1/auth/login', {
      identifier: phone,
      password: 'Correct#Password1',
    });
    expect(lockedRightPass.status).toBe(429);
    expect(lockedRightPass.json!.error.code).toBe('ACCOUNT_LOCKED');

    // Expire lockout in D1 and confirm login succeeds
    await workerEnv.CONTROL_DB.prepare(
      'UPDATE login_attempts SET locked_until = ? WHERE attempt_key = ?',
    )
      .bind('2020-01-01T00:00:00.000Z', `pwd:${phone}`)
      .run();

    const success = await apiPost<{ data: AuthData }>('/api/v1/auth/login', {
      identifier: `+88${phone}`,
      password: 'Correct#Password1',
    });
    expect(success.status).toBe(200);
    expect(success.json!.data.user.username).toBe(phone);
  });

  it('4. 6-digit PIN setup & quick PIN unlock: rotates refresh token, rejects wrong PIN, and requires currentPin on change', async () => {
    const phone = nextPhone();
    const signup = await apiPost<{ data: AuthData }>('/api/v1/auth/signup', {
      fullName: 'Nusrat Jahan',
      phone,
      password: 'Nusrat#Password1',
      businessName: 'Nusrat Fashion',
    });
    const { accessToken, refreshToken } = signup.json!.data;

    // PIN login before PIN is set fails closed
    const noPin = await apiPost<ApiErrorBody>('/api/v1/auth/login/pin', {
      refreshToken,
      pin: '123456',
    });
    expect(noPin.status).toBe(401);
    expect(noPin.json!.error.code).toBe('PIN_NOT_CONFIGURED');

    // Invalid non-6-digit PIN rejected
    const badPin = await apiPost<ApiErrorBody>(
      '/api/v1/auth/pin',
      { newPin: '12ab56' },
      accessToken,
    );
    expect(badPin.status).toBe(400);
    expect(badPin.json!.error.code).toBe('VALIDATION_ERROR');

    // Set initial 6-digit PIN
    const setPin = await apiPost<{ data: { hasPin: boolean } }>(
      '/api/v1/auth/pin',
      { newPin: '482910' },
      accessToken,
    );
    expect(setPin.status).toBe(200);
    expect(setPin.json!.data.hasPin).toBe(true);

    // Wrong PIN fails without rotating refresh token
    const wrongPin = await apiPost<ApiErrorBody>('/api/v1/auth/login/pin', {
      refreshToken,
      pin: '000000',
    });
    expect(wrongPin.status).toBe(401);
    expect(wrongPin.json!.error.code).toBe('INVALID_CREDENTIALS');

    // Correct PIN succeeds and rotates refresh token
    const unlocked = await apiPost<{ data: AuthData }>('/api/v1/auth/login/pin', {
      refreshToken,
      pin: '482910',
    });
    expect(unlocked.status).toBe(200);
    expect(unlocked.json!.data.refreshToken).not.toBe(refreshToken);
    expect(unlocked.json!.data.user.username).toBe(phone);

    // Changing an existing PIN without currentPin is rejected
    const missingCurrent = await apiPost<ApiErrorBody>(
      '/api/v1/auth/pin',
      { newPin: '998877' },
      unlocked.json!.data.accessToken,
    );
    expect(missingCurrent.status).toBe(400);
    expect(missingCurrent.json!.error.code).toBe('CURRENT_PIN_REQUIRED');

    const changed = await apiPost<{ data: { hasPin: boolean } }>(
      '/api/v1/auth/pin',
      { currentPin: '482910', newPin: '998877' },
      unlocked.json!.data.accessToken,
    );
    expect(changed.status).toBe(200);
  });

  it('5. Refresh token rotation, replay theft detection (revokes whole family), and 204 logout', async () => {
    const phone = nextPhone();
    const signup = await apiPost<{ data: AuthData }>('/api/v1/auth/signup', {
      fullName: 'Token Rotation Shop',
      phone,
      password: 'Rotate#Password1',
      businessName: 'Rotation Mart',
    });
    const rt1 = signup.json!.data.refreshToken;

    // Rotate rt1 -> rt2
    const r2 = await apiPost<{ data: AuthData }>('/api/v1/auth/refresh', { refreshToken: rt1 });
    expect(r2.status).toBe(200);
    const rt2 = r2.json!.data.refreshToken;
    expect(rt2).not.toBe(rt1);

    // Replay of already-used rt1 triggers theft detection and revokes the entire family (including rt2!)
    const replay = await apiPost<ApiErrorBody>('/api/v1/auth/refresh', { refreshToken: rt1 });
    expect(replay.status).toBe(401);
    expect(replay.json!.error.code).toBe('REFRESH_TOKEN_REUSED');

    const afterTheft = await apiPost<ApiErrorBody>('/api/v1/auth/refresh', { refreshToken: rt2 });
    expect(afterTheft.status).toBe(401);
    expect(afterTheft.json!.error.code).toBe('INVALID_REFRESH_TOKEN');

    // Fresh login -> logout returns 204 No Content and invalidates refresh token
    const login = await apiPost<{ data: AuthData }>('/api/v1/auth/login', {
      identifier: phone,
      password: 'Rotate#Password1',
    });
    expect(login.status).toBe(200);
    const rt3 = login.json!.data.refreshToken;

    const logout = await apiPost<null>('/api/v1/auth/logout', { refreshToken: rt3 });
    expect(logout.status).toBe(204);

    const postLogoutRefresh = await apiPost<ApiErrorBody>('/api/v1/auth/refresh', {
      refreshToken: rt3,
    });
    expect(postLogoutRefresh.status).toBe(401);
  });

  it('6. JWT verification & fail-closed gates: rejects missing/tampered JWT, suspended tenant, and disabled user on /me', async () => {
    const phone = nextPhone();
    const signup = await apiPost<{ data: AuthData }>('/api/v1/auth/signup', {
      fullName: 'Security Owner',
      phone,
      password: 'Security#Password1',
      businessName: 'Security Shop',
    });
    const { accessToken, user, tenant } = signup.json!.data;

    // Missing Authorization header
    const noAuth = await apiGet<ApiErrorBody>('/api/v1/me');
    expect(noAuth.status).toBe(401);
    expect(noAuth.json.error.code).toBe('UNAUTHORIZED');

    // Tampered JWT payload
    const parts = accessToken.split('.');
    const tampered = `${parts[0]}.${parts[1]}X.${parts[2]}`;
    const badJwt = await apiGet<ApiErrorBody>('/api/v1/me', tampered);
    expect(badJwt.status).toBe(401);
    expect(badJwt.json.error.code).toBe('UNAUTHORIZED');

    // Suspend tenant in Control D1 -> /me denies immediately with 403 TENANT_SUSPENDED
    await workerEnv.CONTROL_DB.prepare("UPDATE tenants SET status = 'SUSPENDED' WHERE id = ?")
      .bind(tenant!.id)
      .run();
    const suspended = await apiGet<ApiErrorBody>('/api/v1/me', accessToken);
    expect(suspended.status).toBe(403);
    expect(suspended.json.error.code).toBe('TENANT_SUSPENDED');

    // Reactivate tenant, disable user -> /me denies immediately with 403 ACCOUNT_DISABLED
    await workerEnv.CONTROL_DB.prepare("UPDATE tenants SET status = 'ACTIVE' WHERE id = ?")
      .bind(tenant!.id)
      .run();
    await workerEnv.CONTROL_DB.prepare("UPDATE users SET status = 'DISABLED' WHERE id = ?")
      .bind(user.id)
      .run();
    const disabled = await apiGet<ApiErrorBody>('/api/v1/me', accessToken);
    expect(disabled.status).toBe(403);
    expect(disabled.json.error.code).toBe('ACCOUNT_DISABLED');
  });

  it('7. Multi-business tenant switching & cross-tenant isolation: lists memberships, switches cleanly, denies foreign tenantId', async () => {
    const phoneA = nextPhone();
    const phoneB = nextPhone();

    const ownerA = await apiPost<{ data: AuthData }>('/api/v1/auth/signup', {
      fullName: 'Multi Shop Owner',
      phone: phoneA,
      password: 'Multi#Password1',
      businessName: 'Shop One Dhaka',
    });
    const ownerB = await apiPost<{ data: AuthData }>('/api/v1/auth/signup', {
      fullName: 'Other Business Owner',
      phone: phoneB,
      password: 'Other#Password1',
      businessName: 'Shop Foreign Sylhet',
    });

    const userA = ownerA.json!.data.user.id;
    const tokenA = ownerA.json!.data.accessToken;
    const foreignTenantId = ownerB.json!.data.tenant!.id;

    // Provision a second legitimate business for userA
    const secondTenantId = generateUlid();
    const now = new Date().toISOString();
    await workerEnv.CONTROL_DB.prepare(
      "INSERT INTO tenants (id, slug, business_name, status, created_at) VALUES (?, ?, ?, 'ACTIVE', ?)",
    )
      .bind(secondTenantId, `shop-two-${secondTenantId.toLowerCase()}`, 'Shop Two Gazipur', now)
      .run();
    await workerEnv.CONTROL_DB.prepare(
      "INSERT INTO memberships (id, user_id, tenant_id, role_code, status, is_default, created_at, updated_at) VALUES (?, ?, ?, 'manager', 'ACTIVE', 0, ?, ?)",
    )
      .bind(generateUlid(), userA, secondTenantId, now, now)
      .run();
    await workerEnv.CONTROL_DB.prepare(
      "INSERT INTO subscriptions (id, tenant_id, plan_id, status, starts_at, created_at, updated_at) VALUES (?, ?, '01J0000000000000000000PLAN', 'ACTIVE', ?, ?, ?)",
    )
      .bind(generateUlid(), secondTenantId, now, now, now)
      .run();
    const stub2 = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(secondTenantId));
    const prov2 = await stub2.provisionTenant({
      tenantId: secondTenantId,
      businessName: 'Shop Two Gazipur',
      timezone: 'Asia/Dhaka',
      ownerUserId: userA,
      ownerUsername: phoneA,
      ownerDisplayName: 'Multi Shop Owner',
      ownerRoleCode: 'manager',
    });
    expect(prov2.ok).toBe(true);

    // List tenants for userA -> sees both own shops, never foreignTenantId
    const list = await apiGet<{ data: { tenants: Array<{ tenantId: string; businessName: string; roleCode: string }> } }>(
      '/api/v1/auth/tenants',
      tokenA,
    );
    expect(list.status).toBe(200);
    expect(list.json.data.tenants).toHaveLength(2);
    expect(list.json.data.tenants.map((t) => t.tenantId)).not.toContain(foreignTenantId);

    // Attempting to switch to foreignTenantId fails closed with 403
    const deniedSwitch = await apiPost<ApiErrorBody>(
      '/api/v1/auth/switch-tenant',
      { tenantId: foreignTenantId },
      tokenA,
    );
    expect(deniedSwitch.status).toBe(403);
    expect(deniedSwitch.json!.error.code).toBe('FORBIDDEN');

    // Switching to authorized secondTenantId issues new JWT scoped to secondTenantId with Manager role
    const switched = await apiPost<{ data: AuthData }>(
      '/api/v1/auth/switch-tenant',
      { tenantId: secondTenantId },
      tokenA,
    );
    expect(switched.status).toBe(200);
    expect(switched.json!.data.tenant?.id).toBe(secondTenantId);

    const me2 = await apiGet<{ data: MeData }>('/api/v1/me', switched.json!.data.accessToken);
    expect(me2.status).toBe(200);
    expect(me2.json.data.tenantId).toBe(secondTenantId);
    expect(me2.json.data.businessName).toBe('Shop Two Gazipur');
    expect(me2.json.data.user.roleName).toBe('Manager');
  });

  it('8. Expired JWT fails closed with 401 and login rejects disabled user even with valid password', async () => {
    const phone = nextPhone();
    const signup = await apiPost<{ data: AuthData }>('/api/v1/auth/signup', {
      fullName: 'Expiry Check User',
      phone,
      password: 'Expiry#Password1',
      businessName: 'Expiry Shop',
    });
    const { user, tenant } = signup.json!.data;

    // Sign an already-expired JWT using the test secret
    const { signAccessToken } = await import('../src/auth/jwt.ts');
    const expiredToken = await signAccessToken(
      {
        sub: user.id,
        tid: tenant!.id,
        sid: generateUlid(),
        usr: phone,
        role: 'owner',
      },
      workerEnv.JWT_SECRET!,
      60,
      Math.floor(Date.now() / 1000) - 120,
    );

    const expiredMe = await apiGet<ApiErrorBody>('/api/v1/me', expiredToken);
    expect(expiredMe.status).toBe(401);
    expect(expiredMe.json.error.code).toBe('UNAUTHORIZED');

    // Disabled user cannot log in with password
    await workerEnv.CONTROL_DB.prepare("UPDATE users SET status = 'DISABLED' WHERE id = ?")
      .bind(user.id)
      .run();
    const disabledLogin = await apiPost<ApiErrorBody>('/api/v1/auth/login', {
      identifier: phone,
      password: 'Expiry#Password1',
    });
    expect(disabledLogin.status).toBe(403);
    expect(disabledLogin.json!.error.code).toBe('ACCOUNT_DISABLED');
  });

  it('9. Security hardening: rejects alg:none/RS256 JWTs, enforces currentPin lockout, rejects invalid IANA timezone, and revokes old family on switch-tenant', async () => {
    const phone = nextPhone();

    // Invalid IANA timezone matching regex format ("Fake/Zone") must fail closed
    const badTz = await apiPost<ApiErrorBody>('/api/v1/auth/signup', {
      fullName: 'TZ Test',
      phone,
      password: 'TzTest#Password1',
      businessName: 'TZ Shop',
      timezone: 'Fake/Zone',
    });
    expect(badTz.status).toBe(400);
    expect(badTz.json!.error.code).toBe('VALIDATION_ERROR');

    const signup = await apiPost<{ data: AuthData }>('/api/v1/auth/signup', {
      fullName: 'Hardening Owner',
      phone,
      password: 'Hard#Password1',
      businessName: 'Hardened Shop',
    });
    const { accessToken, refreshToken, user, tenant } = signup.json!.data;

    // Forged alg:none and alg:RS256 tokens fail closed with 401
    const payloadB64 = accessToken.split('.')[1];
    const noneHeader = btoa(JSON.stringify({ alg: 'none', typ: 'JWT' })).replace(/=+$/, '');
    const rsHeader = btoa(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).replace(/=+$/, '');
    const fakeSig = 'a'.repeat(43);
    expect((await apiGet<ApiErrorBody>('/api/v1/me', `${noneHeader}.${payloadB64}.${fakeSig}`)).status).toBe(401);
    expect((await apiGet<ApiErrorBody>('/api/v1/me', `${rsHeader}.${payloadB64}.${fakeSig}`)).status).toBe(401);

    // Re-calling TenantDO.provisionTenant is strictly idempotent (does not overwrite businessName)
    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(tenant!.id));
    const reProv = await stub.provisionTenant({
      tenantId: tenant!.id,
      businessName: 'Overwrite Attempt',
      timezone: 'UTC',
      ownerUserId: generateUlid(),
      ownerUsername: '01999999999',
      ownerDisplayName: 'Attacker',
    });
    expect(reProv.ok).toBe(true);
    const meAfterReprov = await apiGet<{ data: MeData }>('/api/v1/me', accessToken);
    expect(meAfterReprov.status).toBe(200);
    expect(meAfterReprov.json.data.businessName).toBe('Hardened Shop');
    expect(meAfterReprov.json.data.timezone).toBe('Asia/Dhaka');

    // Set PIN, then brute-force currentPin 5 times -> 429 ACCOUNT_LOCKED
    await apiPost('/api/v1/auth/pin', { newPin: '135790' }, accessToken);
    for (let i = 0; i < 4; i += 1) {
      const wrongCur = await apiPost<ApiErrorBody>(
        '/api/v1/auth/pin',
        { currentPin: '000000', newPin: '246810' },
        accessToken,
      );
      expect(wrongCur.status).toBe(401);
    }
    const lockedPin = await apiPost<ApiErrorBody>(
      '/api/v1/auth/pin',
      { currentPin: '000000', newPin: '246810' },
      accessToken,
    );
    expect(lockedPin.status).toBe(429);
    expect(lockedPin.json!.error.code).toBe('ACCOUNT_LOCKED');

    // Switch-tenant to same tenant revokes prior refresh token family
    const switched = await apiPost<{ data: AuthData }>(
      '/api/v1/auth/switch-tenant',
      { tenantId: tenant!.id },
      accessToken,
    );
    expect(switched.status).toBe(200);
    const oldRefreshAfterSwitch = await apiPost<ApiErrorBody>('/api/v1/auth/refresh', {
      refreshToken,
    });
    expect(oldRefreshAfterSwitch.status).toBe(401);

    // Suspended subscription fails closed on /me with 403 SUBSCRIPTION_INACTIVE
    await workerEnv.CONTROL_DB.prepare("UPDATE subscriptions SET status = 'SUSPENDED' WHERE tenant_id = ?")
      .bind(tenant!.id)
      .run();
    const subInactive = await apiGet<ApiErrorBody>('/api/v1/me', switched.json!.data.accessToken);
    expect(subInactive.status).toBe(403);
    expect(subInactive.json.error.code).toBe('SUBSCRIPTION_INACTIVE');

    // Disabled user cannot enumerate /api/v1/auth/tenants
    await workerEnv.CONTROL_DB.prepare("UPDATE users SET status = 'DISABLED' WHERE id = ?")
      .bind(user.id)
      .run();
    const disabledTenants = await apiGet<ApiErrorBody>('/api/v1/auth/tenants', switched.json!.data.accessToken);
    expect(disabledTenants.status).toBe(403);
    expect(disabledTenants.json.error.code).toBe('ACCOUNT_DISABLED');
  });

  it('10. Transparent PBKDF2 Free->Paid rehash: login automatically upgrades a lower-iteration hash to PBKDF2_ITERATIONS', async () => {
    const phone = nextPhone();
    const signup = await apiPost<{ data: AuthData }>('/api/v1/auth/signup', {
      fullName: 'Rehash Owner',
      phone,
      password: 'Rehash#Password1',
      businessName: 'Rehash Shop',
    });
    const userId = signup.json!.data.user.id;

    // Downgrade stored hash to 10,000 iterations (simulating a user created on Cloudflare Free)
    const { hashSecret } = await import('../src/auth/pbkdf2.ts');
    const legacyFreeHash = await hashSecret('Rehash#Password1', { iterations: 10_000 });
    await workerEnv.CONTROL_DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?')
      .bind(legacyFreeHash, userId)
      .run();

    // Login under PBKDF2_ITERATIONS=10001 succeeds and transparently rehashes stored password in Control D1
    const login = await apiPost<{ data: AuthData }>('/api/v1/auth/login', {
      identifier: phone,
      password: 'Rehash#Password1',
    });
    expect(login.status).toBe(200);

    const updated = await workerEnv.CONTROL_DB.prepare('SELECT password_hash FROM users WHERE id = ?')
      .bind(userId)
      .first<{ password_hash: string }>();
    expect(updated?.password_hash.startsWith('pbkdf2_sha256$10001$')).toBe(true);
  });
});
