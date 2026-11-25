import assert from 'node:assert/strict';
import test from 'node:test';
import {
  loginPassword,
  loginPin,
  refreshSession,
  logoutSession,
  readMyAccess,
} from '../src/integration/auth.ts';
import { SessionStore } from '../src/integration/session.ts';
import { generateUlid } from '../worker/src/domain/ulid.ts';
import { signAccessToken, verifyAccessToken, generateRefreshToken } from '../worker/src/auth/jwt.ts';
import { DEFAULT_OWNER_PERMISSIONS } from '../worker/src/domain/permissions.ts';

const TEST_SECRET = 'contract-test-hisabiq-jwt-secret-min-32-bytes-length';

test('Worker HS256 JWT + opaque refresh token + /me response pass frontend src/integration/auth.ts decoders and SessionStore verbatim', async () => {
  const tenantId = generateUlid();
  const userId = generateUlid();
  const familyId = generateUlid();
  const username = '01711223344';

  const accessToken = await signAccessToken(
    { sub: userId, tid: tenantId, sid: familyId, usr: username, role: 'owner' },
    TEST_SECRET,
    900,
  );
  const refreshToken = generateRefreshToken();

  const verified = await verifyAccessToken(accessToken, TEST_SECRET);
  assert.ok(verified);
  assert.equal(verified.sub, userId);
  assert.equal(verified.tid, tenantId);
  assert.equal(verified.sid, familyId);

  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalFetch = globalThis.fetch;
  try {
    (globalThis as { window?: { location: { origin: string } } }).window = {
      location: { origin: 'https://hisabiq.local' },
    };

    const mePayload = {
      data: {
        tenantId,
        timezone: 'Asia/Dhaka',
        user: { id: userId, username, displayName: 'Rahim Uddin', roleName: 'Owner' },
        businessName: 'Rahim Enterprise',
        permissions: [...DEFAULT_OWNER_PERMISSIONS],
        features: ['erp.core', 'cash.session'],
      },
    };
    const loginPayload = {
      data: {
        accessToken,
        refreshToken,
        user: { id: userId, username },
      },
    };

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/auth/login') {
        return new Response(JSON.stringify(loginPayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.pathname === '/api/v1/auth/login/pin' || url.pathname === '/api/v1/auth/refresh') {
        return new Response(
          JSON.stringify({
            data: {
              accessToken,
              refreshToken: generateRefreshToken(),
              user: { id: userId, username },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/v1/auth/logout') {
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/v1/me') {
        return new Response(JSON.stringify(mePayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    // 1. Direct auth.ts decoder contract checks
    const loggedIn = await loginPassword(username, 'Secret#123');
    assert.equal(loggedIn.data.user.id, userId);

    const access = await readMyAccess(loggedIn.data.accessToken);
    assert.equal(access.data.tenantId, tenantId);
    assert.equal(access.data.timezone, 'Asia/Dhaka');

    const refreshed = await refreshSession(loggedIn.data.refreshToken);
    assert.equal(refreshed.data.user.username, username);

    const pinUnlocked = await loginPin(refreshed.data.refreshToken, '482910');
    assert.equal(pinUnlocked.data.user.id, userId);

    await logoutSession(pinUnlocked.data.refreshToken);

    // 2. Full SessionStore lifecycle (login -> authenticated -> lock -> pin unlock -> logout)
    const memory = new Map<string, string>();
    const store = new SessionStore({
      mode: 'connected',
      storage: {
        getItem: (k) => memory.get(k) ?? null,
        setItem: (k, v) => {
          memory.set(k, v);
        },
        removeItem: (k) => {
          memory.delete(k);
        },
      },
    });
    await store.loginWithPassword(username, 'Secret#123');
    const snap = store.getSnapshot();
    assert.equal(snap.status, 'authenticated');
    if (snap.status === 'authenticated') {
      assert.equal(snap.tenantId, tenantId);
      assert.equal(snap.businessName, 'Rahim Enterprise');
      assert.ok(snap.permissions.includes('settings.setting.view'));
    }
    store.lock('inactivity');
    assert.equal(store.getSnapshot().status, 'locked');
    await store.loginWithPin('482910');
    assert.equal(store.getSnapshot().status, 'authenticated');
    await store.logout();
    assert.equal(store.getSnapshot().status, 'signed-out');
    store.dispose();
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
    globalThis.fetch = originalFetch;
  }
});
