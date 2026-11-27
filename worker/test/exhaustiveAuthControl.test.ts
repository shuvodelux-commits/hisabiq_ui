import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import type { WorkerEnv } from '../src/env.ts';
import {
  isValidIanaTimezone,
  normalizeBangladeshPhone,
  normalizeLoginIdentifier,
  signAccessToken,
  verifyAccessToken,
} from '../src/auth/jwt.ts';
import { hashSecret, needsRehash, verifySecret } from '../src/auth/pbkdf2.ts';
import { generateUlid, isUlid } from '../src/domain/ulid.ts';

const workerEnv = env as unknown as WorkerEnv;
const workerExports = exports as unknown as {
  default: { fetch(input: string | Request, init?: RequestInit): Promise<Response> };
};

interface ApiErr {
  error: { code: string; message: string; details: Record<string, string>; traceId: string };
}

let seq = 81000000;
function nextPhone(): string {
  seq += 1;
  return `017${String(seq).padStart(8, '0')}`;
}

async function reqJson<T>(
  method: string,
  path: string,
  opts?: { body?: unknown; rawBody?: string | ReadableStream<Uint8Array>; token?: string; headers?: Record<string, string> },
): Promise<{ status: number; json: T | null }> {
  const headers: Record<string, string> = { Accept: 'application/json', ...(opts?.headers ?? {}) };
  if (opts?.token) headers.Authorization = `Bearer ${opts.token}`;
  let body: BodyInit | undefined;
  if (opts?.rawBody !== undefined) {
    body = opts.rawBody;
    if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
  } else if (opts?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const res = await workerExports.default.fetch(`https://hisabiq.local${path}`, {
    method,
    headers,
    body,
  });
  if (res.status === 204) return { status: 204, json: null };
  return { status: res.status, json: (await res.json()) as T };
}

async function signupOwner(label: string) {
  const phone = nextPhone();
  const password = `OwnerPass#${seq}`;
  const res = await reqJson<{
    data: { accessToken: string; refreshToken: string; user: { id: string; username: string }; tenant: { id: string } };
  }>('POST', '/api/v1/auth/signup', {
    body: { fullName: `${label} Owner`, phone, password, businessName: `${label} Shop`, timezone: 'Asia/Dhaka' },
  });
  expect(res.status).toBe(201);
  return {
    phone,
    password,
    accessToken: res.json!.data.accessToken,
    refreshToken: res.json!.data.refreshToken,
    userId: res.json!.data.user.id,
    tenantId: res.json!.data.tenant.id,
  };
}

describe('D20 Exhaustive Backend Tests — Auth, Control D1, JWT, PBKDF2, TenantGuard & HTTP', () => {
  it('1. Signup validation matrix, duplicate phone 409, malformed JSON, non-object JSON & oversized payload 413', async () => {
    // Missing/oversized fullName
    const badName = await reqJson<ApiErr>('POST', '/api/v1/auth/signup', {
      body: { fullName: '   ', phone: nextPhone(), password: 'Password#123', businessName: 'Shop' },
    });
    expect(badName.status).toBe(400);
    expect(badName.json!.error.code).toBe('VALIDATION_ERROR');
    expect(badName.json!.error.details.field).toBe('fullName');

    const longName = await reqJson<ApiErr>('POST', '/api/v1/auth/signup', {
      body: { fullName: 'A'.repeat(121), phone: nextPhone(), password: 'Password#123', businessName: 'Shop' },
    });
    expect(longName.status).toBe(400);
    expect(longName.json!.error.details.field).toBe('fullName');

    // Missing/oversized businessName
    const badBiz = await reqJson<ApiErr>('POST', '/api/v1/auth/signup', {
      body: { fullName: 'Valid Name', phone: nextPhone(), password: 'Password#123', businessName: '' },
    });
    expect(badBiz.status).toBe(400);
    expect(badBiz.json!.error.details.field).toBe('businessName');

    const longBiz = await reqJson<ApiErr>('POST', '/api/v1/auth/signup', {
      body: { fullName: 'Valid Name', phone: nextPhone(), password: 'Password#123', businessName: 'B'.repeat(201) },
    });
    expect(longBiz.status).toBe(400);
    expect(longBiz.json!.error.details.field).toBe('businessName');

    // Invalid JSON syntax and non-object JSON array on signup
    const badJson = await reqJson<ApiErr>('POST', '/api/v1/auth/signup', { rawBody: '{invalid-json' });
    expect(badJson.status).toBe(400);
    expect(badJson.json!.error.code).toBe('VALIDATION_ERROR');

    const arrJson = await reqJson<ApiErr>('POST', '/api/v1/auth/signup', { rawBody: '[1,2,3]' });
    expect(arrJson.status).toBe(400);
    expect(arrJson.json!.error.code).toBe('VALIDATION_ERROR');

    // Duplicate phone registration -> 409 PHONE_ALREADY_REGISTERED
    const owner = await signupOwner('DupPhone');
    const dup = await reqJson<ApiErr>('POST', '/api/v1/auth/signup', {
      body: { fullName: 'Other Owner', phone: owner.phone, password: 'Password#456', businessName: 'Other Shop' },
    });
    expect(dup.status).toBe(409);
    expect(dup.json!.error.code).toBe('PHONE_ALREADY_REGISTERED');

    // Oversized body > 64KB rejected with 413 PAYLOAD_TOO_LARGE on readJsonObject (declared Content-Length & streamed)
    const hugeBody = JSON.stringify({ businessName: 'A'.repeat(70_000), timezone: 'Asia/Dhaka' });
    const tooLargeDeclared = await reqJson<ApiErr>('PATCH', '/api/v1/settings/business', {
      token: owner.accessToken,
      rawBody: hugeBody,
    });
    expect(tooLargeDeclared.status).toBe(413);
    expect(tooLargeDeclared.json!.error.code).toBe('PAYLOAD_TOO_LARGE');

    const chunks = [new TextEncoder().encode('{"a":"'), new Uint8Array(70_000).fill(65), new TextEncoder().encode('"}')];
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        for (const c of chunks) ctrl.enqueue(c);
        ctrl.close();
      },
    });
    const tooLargeStream = await reqJson<ApiErr>('PATCH', '/api/v1/settings/business', {
      token: owner.accessToken,
      rawBody: stream,
    });
    expect(tooLargeStream.status).toBe(413);
    expect(tooLargeStream.json!.error.code).toBe('PAYLOAD_TOO_LARGE');

    // Malformed JSON and array JSON on tenantGuard.readJsonObject
    const badGuardJson = await reqJson<ApiErr>('PATCH', '/api/v1/settings/business', {
      token: owner.accessToken,
      rawBody: '{bad-json',
    });
    expect(badGuardJson.status).toBe(400);
    const arrGuardJson = await reqJson<ApiErr>('PATCH', '/api/v1/settings/business', {
      token: owner.accessToken,
      rawBody: '[1,2]',
    });
    expect(arrGuardJson.status).toBe(400);

    // Health, unknown /api/* route 404, and non-API route fallback
    const health = await reqJson<{ data: { ok: boolean; phase: number } }>('GET', '/api/v1/health');
    expect(health.status).toBe(200);
    expect(health.json!.data.ok).toBe(true);
    const missingApi = await reqJson<ApiErr>('GET', '/api/v1/does-not-exist');
    expect(missingApi.status).toBe(404);
    expect(missingApi.json!.error.code).toBe('NOT_FOUND');
    const nonApiRes = await workerExports.default.fetch('https://hisabiq.local/non-api-fallback-check');
    expect([200, 404]).toContain(nonApiRes.status);
  });

  it('2. Login validation, unknown user timing-safe denial, missing auth header & refresh/logout edge cases', async () => {
    const emptyLogin = await reqJson<ApiErr>('POST', '/api/v1/auth/login', { body: { identifier: '', password: '' } });
    expect(emptyLogin.status).toBe(400);
    expect(emptyLogin.json!.error.code).toBe('VALIDATION_ERROR');

    const longPwd = await reqJson<ApiErr>('POST', '/api/v1/auth/login', {
      body: { identifier: nextPhone(), password: 'P'.repeat(201) },
    });
    expect(longPwd.status).toBe(400);

    // Unknown account returns 401 INVALID_CREDENTIALS (exercises dummyPbkdf2Hash timing-safe path)
    const unknown = await reqJson<ApiErr>('POST', '/api/v1/auth/login', {
      body: { identifier: nextPhone(), password: 'SomePassword#1' },
    });
    expect(unknown.status).toBe(401);
    expect(unknown.json!.error.code).toBe('INVALID_CREDENTIALS');

    // Missing Authorization header on protected route -> 401 UNAUTHORIZED
    const noAuth = await reqJson<ApiErr>('GET', '/api/v1/me');
    expect(noAuth.status).toBe(401);
    expect(noAuth.json!.error.code).toBe('UNAUTHORIZED');

    // Refresh & logout validation / unknown token paths
    const refreshEmpty = await reqJson<ApiErr>('POST', '/api/v1/auth/refresh', { body: { refreshToken: '   ' } });
    expect(refreshEmpty.status).toBe(400);
    const refreshUnknown = await reqJson<ApiErr>('POST', '/api/v1/auth/refresh', {
      body: { refreshToken: 'rt_completely_unknown_token_value' },
    });
    expect(refreshUnknown.status).toBe(401);
    expect(refreshUnknown.json!.error.code).toBe('INVALID_REFRESH_TOKEN');

    const logoutEmpty = await reqJson<ApiErr>('POST', '/api/v1/auth/logout', { body: {} });
    expect(logoutEmpty.status).toBe(400);
    const logoutUnknown = await reqJson<null>('POST', '/api/v1/auth/logout', {
      body: { refreshToken: 'rt_unknown_logout_token' },
    });
    expect(logoutUnknown.status).toBe(204);

    // switch-tenant invalid ULID -> 400
    const owner = await signupOwner('SwitchInvalid');
    const badSwitch = await reqJson<ApiErr>('POST', '/api/v1/auth/switch-tenant', {
      token: owner.accessToken,
      body: { tenantId: 'not-a-ulid' },
    });
    expect(badSwitch.status).toBe(400);
    expect(badSwitch.json!.error.details.field).toBe('tenantId');
  });

  it('3. PIN login exhaustive matrix: validation, expired/revoked/reused family wipe, disabled user, lockout 429 & PBKDF2 rehash', async () => {
    const owner = await signupOwner('PinMatrix');

    // Validation: missing refreshToken or non-6-digit PIN
    const badPinReq = await reqJson<ApiErr>('POST', '/api/v1/auth/login/pin', {
      body: { refreshToken: '', pin: '123' },
    });
    expect(badPinReq.status).toBe(400);

    // Unknown refresh token -> 401 INVALID_REFRESH_TOKEN
    const unknownRt = await reqJson<ApiErr>('POST', '/api/v1/auth/login/pin', {
      body: { refreshToken: 'unknown-token', pin: '123456' },
    });
    expect(unknownRt.status).toBe(401);
    expect(unknownRt.json!.error.code).toBe('INVALID_REFRESH_TOKEN');

    // Configure PIN (also test invalid PIN format on setup)
    const badSetPin = await reqJson<ApiErr>('POST', '/api/v1/auth/pin', {
      token: owner.accessToken,
      body: { currentPassword: owner.password, newPin: 'abcd' },
    });
    expect(badSetPin.status).toBe(400);

    const setPin = await reqJson<{ data: { hasPin: boolean } }>('POST', '/api/v1/auth/pin', {
      token: owner.accessToken,
      body: { currentPassword: owner.password, newPin: '654321' },
    });
    expect(setPin.status).toBe(200);
    expect(setPin.json!.data.hasPin).toBe(true);

    // Trigger PIN PBKDF2 rehash path by storing a lower-iteration hash (10000 < configured 10001)
    const lowIterHash = await hashSecret('654321', { iterations: 10_000 });
    await workerEnv.CONTROL_DB.prepare('UPDATE users SET pin_hash = ? WHERE id = ?')
      .bind(lowIterHash, owner.userId)
      .run();

    const firstUnlock = await reqJson<{ data: { accessToken: string; refreshToken: string } }>(
      'POST',
      '/api/v1/auth/login/pin',
      { body: { refreshToken: owner.refreshToken, pin: '654321' } },
    );
    expect(firstUnlock.status).toBe(200);
    const rotatedRt = firstUnlock.json!.data.refreshToken;
    // Verify pin_hash was upgraded to 10001 iterations
    const upgradedRow = await workerEnv.CONTROL_DB.prepare('SELECT pin_hash FROM users WHERE id = ?')
      .bind(owner.userId)
      .first<{ pin_hash: string }>();
    expect(upgradedRow?.pin_hash.startsWith('pbkdf2_sha256$10001$')).toBe(true);

    // Reusing the already-used refreshToken on /login/pin MUST revoke the whole family!
    const reusePin = await reqJson<ApiErr>('POST', '/api/v1/auth/login/pin', {
      body: { refreshToken: owner.refreshToken, pin: '654321' },
    });
    expect(reusePin.status).toBe(401);
    expect(reusePin.json!.error.code).toBe('REFRESH_TOKEN_REUSED');

    // The newly rotated refresh token from the same family is now revoked too!
    const revokedAfterReuse = await reqJson<ApiErr>('POST', '/api/v1/auth/login/pin', {
      body: { refreshToken: rotatedRt, pin: '654321' },
    });
    expect(revokedAfterReuse.status).toBe(401);
    expect(revokedAfterReuse.json!.error.code).toBe('INVALID_REFRESH_TOKEN');

    // Fresh login for PIN lockout test (5 wrong PINs -> 5th returns 429 ACCOUNT_LOCKED)
    const freshLogin = await reqJson<{ data: { refreshToken: string; accessToken: string } }>(
      'POST',
      '/api/v1/auth/login',
      { body: { identifier: owner.phone, password: owner.password } },
    );
    expect(freshLogin.status).toBe(200);
    const rtForLock = freshLogin.json!.data.refreshToken;

    for (let i = 1; i <= 4; i++) {
      const wrong = await reqJson<ApiErr>('POST', '/api/v1/auth/login/pin', {
        body: { refreshToken: rtForLock, pin: '000000' },
      });
      expect(wrong.status).toBe(401);
      expect(wrong.json!.error.code).toBe('INVALID_CREDENTIALS');
    }
    const fifthLock = await reqJson<ApiErr>('POST', '/api/v1/auth/login/pin', {
      body: { refreshToken: rtForLock, pin: '000000' },
    });
    expect(fifthLock.status).toBe(429);
    expect(fifthLock.json!.error.code).toBe('ACCOUNT_LOCKED');

    // Disabled user attempting /login/pin or /pin setup gets 403 ACCOUNT_DISABLED
    const owner2 = await signupOwner('PinDisabled');
    await workerEnv.CONTROL_DB.prepare("UPDATE users SET status = 'DISABLED' WHERE id = ?")
      .bind(owner2.userId)
      .run();
    const disabledPinUnlock = await reqJson<ApiErr>('POST', '/api/v1/auth/login/pin', {
      body: { refreshToken: owner2.refreshToken, pin: '123456' },
    });
    expect(disabledPinUnlock.status).toBe(403);
    expect(disabledPinUnlock.json!.error.code).toBe('ACCOUNT_DISABLED');

    const disabledSetPin = await reqJson<ApiErr>('POST', '/api/v1/auth/pin', {
      token: owner2.accessToken,
      body: { currentPassword: owner2.password, newPin: '123456' },
    });
    expect(disabledSetPin.status).toBe(403);
    expect(disabledSetPin.json!.error.code).toBe('ACCOUNT_DISABLED');
  });

  it('4. Step-up password confirmation lockout (429 after 5 wrong tries) & disabled user step-up rejection (403)', async () => {
    const owner = await signupOwner('StepUpLock');
    const rolesRes = await reqJson<{ data: { roles: Array<{ id: string; code: string }> } }>('GET', '/api/v1/roles', {
      token: owner.accessToken,
    });
    const cashierRoleId = rolesRes.json!.data.roles.find((r) => r.code === 'cashier')!.id;
    const staffRes = await reqJson<{ data: { id: string } }>('POST', '/api/v1/users', {
      token: owner.accessToken,
      body: { displayName: 'Lock Target', phone: nextPhone(), password: 'StaffPassword#1', roleId: cashierRoleId },
    });
    expect(staffRes.status).toBe(201);
    const staffId = staffRes.json!.data.id;

    // 4 wrong confirmations -> 403 INVALID_CONFIRM_PASSWORD, 5th -> 429 ACCOUNT_LOCKED, 6th (even valid pwd) -> 429
    for (let i = 1; i <= 4; i++) {
      const r = await reqJson<ApiErr>('POST', `/api/v1/users/${staffId}/disabled`, {
        token: owner.accessToken,
        body: { disabled: true, confirmPassword: 'WrongPassword!' },
      });
      expect(r.status).toBe(403);
      expect(r.json!.error.code).toBe('INVALID_CONFIRM_PASSWORD');
    }
    const fifth = await reqJson<ApiErr>('POST', `/api/v1/users/${staffId}/disabled`, {
      token: owner.accessToken,
      body: { disabled: true, confirmPassword: 'WrongPassword!' },
    });
    expect(fifth.status).toBe(429);
    expect(fifth.json!.error.code).toBe('ACCOUNT_LOCKED');

    const sixthLocked = await reqJson<ApiErr>('POST', `/api/v1/users/${staffId}/disabled`, {
      token: owner.accessToken,
      body: { disabled: true, confirmPassword: owner.password },
    });
    expect(sixthLocked.status).toBe(429);
    expect(sixthLocked.json!.error.code).toBe('ACCOUNT_LOCKED');

    // Disabled user attempting step-up -> 403
    const ownerDisabled = await signupOwner('StepUpDisabled');
    const rolesRes2 = await reqJson<{ data: { roles: Array<{ id: string; code: string }> } }>('GET', '/api/v1/roles', {
      token: ownerDisabled.accessToken,
    });
    const cashierRoleId2 = rolesRes2.json!.data.roles.find((r) => r.code === 'cashier')!.id;
    const staffRes2 = await reqJson<{ data: { id: string } }>('POST', '/api/v1/users', {
      token: ownerDisabled.accessToken,
      body: { displayName: 'Lock Target 2', phone: nextPhone(), password: 'StaffPassword#2', roleId: cashierRoleId2 },
    });
    expect(staffRes2.status).toBe(201);
    await workerEnv.CONTROL_DB.prepare("UPDATE users SET status = 'DISABLED' WHERE id = ?")
      .bind(ownerDisabled.userId)
      .run();
    const disabledStepUp = await reqJson<ApiErr>('POST', `/api/v1/users/${staffRes2.json!.data.id}/disabled`, {
      token: ownerDisabled.accessToken,
      body: { disabled: true, confirmPassword: ownerDisabled.password },
    });
    expect(disabledStepUp.status).toBe(403);
  });

  it('5. Crypto & domain primitives invariants: JWT, PBKDF2, ULID, phone/identifier/timezone & plan features fallback', async () => {
    const secret = 'this-is-a-32-byte-or-longer-test-secret-key';
    const sub = generateUlid();
    const tid = generateUlid();
    const sid = generateUlid();

    // JWT sign validation errors
    await expect(signAccessToken({ sub, tid, sid, usr: '01700000001', role: 'owner' }, 'short')).rejects.toThrow();
    await expect(signAccessToken({ sub: 'bad', tid, sid, usr: '01700000001', role: 'owner' }, secret)).rejects.toThrow(
      TypeError,
    );
    await expect(signAccessToken({ sub, tid, sid, usr: '01700000001', role: 'owner' }, secret, 0)).rejects.toThrow(
      RangeError,
    );

    const token = await signAccessToken({ sub, tid, sid, usr: '01700000001', role: 'owner' }, secret, 60, 1_700_000_000);
    // Malformed, short-secret, tampered header/sig/payload, expired
    expect(await verifyAccessToken('not.a.jwt.with.four', secret)).toBeNull();
    expect(await verifyAccessToken('bad$chars.abc.def', secret)).toBeNull();
    expect(await verifyAccessToken(token, 'short')).toBeNull();
    const parts = token.split('.');
    expect(await verifyAccessToken(`eyJhbGciOiJub25lIn0.${parts[1]}.${parts[2]}`, secret)).toBeNull();
    expect(await verifyAccessToken(`${parts[0]}.${parts[1]}.AAAA`, secret)).toBeNull();
    expect(await verifyAccessToken(token, secret, 1_700_000_120)).toBeNull();
    const okClaims = await verifyAccessToken(token, secret, 1_700_000_010);
    expect(okClaims?.sub).toBe(sub);

    // Normalizers & timezone validation
    expect(normalizeBangladeshPhone(12345 as unknown as string)).toBeNull();
    expect(normalizeLoginIdentifier(null as unknown as string)).toBeNull();
    expect(normalizeLoginIdentifier('A'.repeat(121))).toBeNull();
    expect(normalizeLoginIdentifier('User@Example.com')).toBe('user@example.com');
    expect(isValidIanaTimezone('')).toBe(false);
    expect(isValidIanaTimezone('UTC')).toBe(true);
    expect(isValidIanaTimezone('Invalid/Zone_Not_Real')).toBe(false);
    expect(isValidIanaTimezone('Asia/Dhaka')).toBe(true);

    // PBKDF2 invariants
    await expect(hashSecret('secret', { iterations: 100 })).rejects.toThrow(RangeError);
    await expect(hashSecret('', { iterations: 10_000 })).rejects.toThrow(TypeError);
    expect(needsRehash('malformed-hash', 10_000)).toBe(true);
    expect(await verifySecret('abc', 'pbkdf2_sha256$10000$aa$bb')).toBe(false);

    // ULID bounds & validity
    expect(isUlid(generateUlid())).toBe(true);
    expect(() => generateUlid(-1)).toThrow(RangeError);
    expect(() => generateUlid(2 ** 48)).toThrow(RangeError);

    // Corrupted plan features_json falls back safely to ['erp.core'] on /me
    const owner = await signupOwner('FeaturesFallback');
    const badPlanId = generateUlid();
    await workerEnv.CONTROL_DB.prepare(
      `INSERT INTO plans (id, code, name, price_minor, features_json, max_users, status, created_at)
       VALUES (?, ?, 'Bad Plan', 0, '{bad-json', 5, 'ACTIVE', ?)`,
    )
      .bind(badPlanId, `bad_${badPlanId.toLowerCase()}`, new Date().toISOString())
      .run();
    await workerEnv.CONTROL_DB.prepare('UPDATE subscriptions SET plan_id = ? WHERE tenant_id = ?')
      .bind(badPlanId, owner.tenantId)
      .run();
    const me = await reqJson<{ data: { features: string[] } }>('GET', '/api/v1/me', { token: owner.accessToken });
    expect(me.status).toBe(200);
    expect(me.json!.data.features).toEqual(['erp.core']);
  });
});
