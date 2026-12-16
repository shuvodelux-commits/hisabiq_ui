import test from 'node:test';
import assert from 'node:assert/strict';
import {
  signupAccount,
  configurePin,
  listMyTenants,
  switchTenant,
} from '../src/integration/auth.ts';
import { SessionStore, SESSION_STORAGE_KEY } from '../src/integration/session.ts';
import { ApiError } from '../src/integration/errors.ts';
import { resolveConnectedModule } from '../src/integration/moduleRegistry.ts';
import {
  CONNECTED_NAV_PERMISSION_MAP,
  resolveEffectivePermissions,
  resolveConnectedNavAccess,
} from '../src/integration/usePermissions.ts';
import { ALL_PERMISSIONS, SYSTEM_ROLES } from '../worker/src/domain/permissions.ts';

const TENANT_A = '01ARZ3NDEKTSV4RRFFQ69G5FAA';
const TENANT_B = '01ARZ3NDEKTSV4RRFFQ69G5FBB';
const USER_1 = '01ARZ3NDEKTSV4RRFFQ69G5F11';
const ROLE_OWNER = '01ARZ3NDEKTSV4RRFFQ69G5F22';
const ACCESS_A = 'aaa.bbb.ccc';
const ACCESS_B = 'ddd.eee.fff';
const REFRESH_A = 'hisabiq_refresh_token_a_1234567890';
const REFRESH_B = 'hisabiq_refresh_token_b_1234567890';

test('auth.ts Phase 1B clients decode signup, pin, tenants, switch-tenant and reject malformed payloads', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { location: { origin: 'https://app.hisabiq.test' } };
  const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
  let mode: 'valid' | 'malformed' = 'valid';

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const headers = new Headers(init?.headers);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, method: init?.method ?? 'GET', auth: headers.get('authorization'), body });

    if (mode === 'malformed') {
      return new Response(JSON.stringify({ data: { broken: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.endsWith('/api/v1/auth/signup')) {
      return new Response(JSON.stringify({
        data: {
          accessToken: ACCESS_A,
          refreshToken: REFRESH_A,
          expiresIn: 900,
          user: { id: USER_1, displayName: 'Nusrat Owner', username: '01711223344', roleName: 'Owner' },
          tenant: { id: TENANT_A, name: 'Dhaka Mart' },
        },
      }), { status: 201, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/api/v1/auth/pin')) {
      return new Response(JSON.stringify({ data: { hasPin: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/api/v1/auth/tenants')) {
      return new Response(JSON.stringify({
        data: {
          currentTenantId: TENANT_A,
          tenants: [
            { tenantId: TENANT_A, businessName: 'Dhaka Mart', roleCode: 'owner', isDefault: true },
            { tenantId: TENANT_B, businessName: 'Chattogram Depot', roleCode: 'manager', isDefault: false },
          ],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/api/v1/auth/switch-tenant')) {
      return new Response(JSON.stringify({
        data: {
          accessToken: ACCESS_B,
          refreshToken: REFRESH_B,
          expiresIn: 900,
          user: { id: USER_1, displayName: 'Nusrat Owner', username: '01711223344', roleName: 'Manager' },
          tenant: { id: TENANT_B, name: 'Chattogram Depot' },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected URL: ${url}`);
  }) as typeof fetch;

  try {
    const signedUp = await signupAccount({
      fullName: 'Nusrat Owner',
      phone: '01711223344',
      password: 'StrongPassword!2026',
      businessName: 'Dhaka Mart',
    });
    assert.equal(signedUp.data.tenant.id, TENANT_A);
    assert.equal(signedUp.data.tenant.name, 'Dhaka Mart');

    const pinInitial = await configurePin(ACCESS_A, '482910');
    assert.equal(pinInitial.data.hasPin, true);
    assert.deepEqual(calls.at(-1)?.body, { newPin: '482910' });
    assert.equal(calls.at(-1)?.auth, `Bearer ${ACCESS_A}`);

    const pinChange = await configurePin(ACCESS_A, '915263', '482910');
    assert.equal(pinChange.data.hasPin, true);
    assert.deepEqual(calls.at(-1)?.body, { currentPin: '482910', newPin: '915263' });

    const tenants = await listMyTenants(ACCESS_A);
    assert.equal(tenants.data.currentTenantId, TENANT_A);
    assert.equal(tenants.data.tenants.length, 2);

    const switched = await switchTenant(ACCESS_A, TENANT_B);
    assert.equal(switched.data.tenant.id, TENANT_B);
    assert.deepEqual(calls.at(-1)?.body, { tenantId: TENANT_B });

    // Malformed payloads must fail closed with protocol ApiError
    mode = 'malformed';
    await assert.rejects(
      () => signupAccount({ fullName: 'A', phone: '01711223344', password: 'Password!1', businessName: 'B' }),
      (e: unknown) => e instanceof ApiError && e.kind === 'protocol',
    );
    await assert.rejects(
      () => configurePin(ACCESS_A, '123456'),
      (e: unknown) => e instanceof ApiError && e.kind === 'protocol',
    );
    await assert.rejects(
      () => listMyTenants(ACCESS_A),
      (e: unknown) => e instanceof ApiError && e.kind === 'protocol',
    );
    await assert.rejects(
      () => switchTenant(ACCESS_A, TENANT_B),
      (e: unknown) => e instanceof ApiError && e.kind === 'protocol',
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
  }
});

test('SessionStore.signup and switchTenant transition cleanly across epochs and persist refresh tokens', async () => {
  const storageMap = new Map<string, string>();
  const storage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => { storageMap.set(k, v); },
    removeItem: (k: string) => { storageMap.delete(k); },
  };
  let switchMode: 'ok' | 'forbidden' | 'unauthorized' | 'wrong-tenant' = 'ok';
  const revokedTokens: string[] = [];

  const store = new SessionStore({
    mode: 'connected',
    storage,
    api: {
      loginPassword: async () => { throw new Error('unused'); },
      loginPin: async () => { throw new Error('unused'); },
      refreshSession: async () => { throw new Error('unused'); },
      logoutSession: async (token) => { revokedTokens.push(token); },
      signupAccount: async () => ({
        data: {
          accessToken: ACCESS_A,
          refreshToken: REFRESH_A,
          expiresIn: 900,
          user: { id: USER_1, displayName: 'Nusrat Owner', username: '01711223344', roleName: 'Owner' },
          tenant: { id: TENANT_A, name: 'Dhaka Mart' },
        },
      }),
      switchTenant: async (_token, tenantId) => {
        if (switchMode === 'forbidden') {
          throw new ApiError('http', 'Target tenant suspended', { status: 403, code: 'TENANT_SUSPENDED' });
        }
        if (switchMode === 'unauthorized') {
          throw new ApiError('http', 'Token revoked', { status: 401, code: 'UNAUTHORIZED' });
        }
        if (switchMode === 'wrong-tenant') {
          return {
            data: {
              accessToken: ACCESS_B,
              refreshToken: REFRESH_B,
              expiresIn: 900,
              user: { id: USER_1, displayName: 'Nusrat Owner', username: '01711223344', roleName: 'Manager' },
              tenant: { id: TENANT_A, name: 'Wrong Tenant' },
            },
          };
        }
        assert.equal(tenantId, TENANT_B);
        return {
          data: {
            accessToken: ACCESS_B,
            refreshToken: REFRESH_B,
            expiresIn: 900,
            user: { id: USER_1, displayName: 'Nusrat Owner', username: '01711223344', roleName: 'Manager' },
            tenant: { id: TENANT_B, name: 'Chattogram Depot' },
          },
        };
      },
      readMyAccess: async (token) => {
        const isB = token === ACCESS_B;
        return {
          data: {
            user: { id: USER_1, displayName: 'Nusrat Owner', username: '01711223344', roleName: isB ? 'Manager' : 'Owner' },
            tenantId: isB ? TENANT_B : TENANT_A,
            businessName: isB ? 'Chattogram Depot' : 'Dhaka Mart',
            timezone: 'Asia/Dhaka',
            permissions: isB ? ['sale.invoice.view'] : ['sale.invoice.view', 'settings.setting.edit'],
            features: ['pos', 'inventory'],
          },
        };
      },
    },
  });

  try {
    // Signed-out switchTenant must reject
    await assert.rejects(
      () => store.switchTenant(TENANT_B),
      (e: unknown) => e instanceof ApiError && e.kind === 'protocol',
    );

    await store.signup({
      fullName: 'Nusrat Owner',
      phone: '01711223344',
      password: 'StrongPassword!2026',
      businessName: 'Dhaka Mart',
    });
    const s1 = store.getSnapshot();
    assert.equal(s1.status, 'authenticated');
    assert.equal(s1.tenantId, TENANT_A);
    assert.equal(s1.businessName, 'Dhaka Mart');
    assert.ok(storageMap.get(SESSION_STORAGE_KEY)?.includes(REFRESH_A));

    // Pre-switch 403 error must PRESERVE the active authenticated session (never kick user out)
    switchMode = 'forbidden';
    await assert.rejects(
      () => store.switchTenant(TENANT_B),
      (e: unknown) => e instanceof ApiError && e.status === 403,
    );
    const afterForbidden = store.getSnapshot();
    assert.equal(afterForbidden.status, 'authenticated');
    assert.equal(afterForbidden.tenantId, TENANT_A);
    assert.ok(storageMap.get(SESSION_STORAGE_KEY)?.includes(REFRESH_A));

    // Successful tenant switch updates epoch, identity, permissions, and persisted refresh token
    switchMode = 'ok';
    await store.switchTenant(TENANT_B);
    const s2 = store.getSnapshot();
    assert.equal(s2.status, 'authenticated');
    assert.equal(s2.tenantId, TENANT_B);
    assert.equal(s2.businessName, 'Chattogram Depot');
    assert.equal(s2.roleName, 'Manager');
    assert.ok(s2.epoch > s1.epoch);
    assert.ok(storageMap.get(SESSION_STORAGE_KEY)?.includes(REFRESH_B));

    // Tenant mismatch in switch-tenant response must fail closed and revoke candidate token
    switchMode = 'wrong-tenant';
    await assert.rejects(
      () => store.switchTenant(TENANT_A),
      (e: unknown) => e instanceof ApiError && e.kind === 'protocol',
    );
    assert.equal(store.getSnapshot().status, 'signed-out');
    assert.equal(storageMap.get(SESSION_STORAGE_KEY), undefined);
    assert.ok(revokedTokens.includes(REFRESH_B));
  } finally {
    store.dispose();
  }
});

test('SessionStore.loginWithPin signs out on revoked refresh token but stays locked on wrong PIN', async () => {
  const storageMap = new Map<string, string>();
  const storage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => { storageMap.set(k, v); },
    removeItem: (k: string) => { storageMap.delete(k); },
  };
  let pinResult: 'wrong-pin' | 'revoked' = 'wrong-pin';

  const store = new SessionStore({
    mode: 'connected',
    storage,
    api: {
      loginPassword: async () => ({
        data: {
          accessToken: ACCESS_A,
          refreshToken: REFRESH_A,
          expiresIn: 900,
          user: { id: USER_1, displayName: 'Nusrat Owner', username: '01711223344', roleName: 'Owner' },
        },
      }),
      loginPin: async () => {
        if (pinResult === 'wrong-pin') {
          throw new ApiError('http', 'Invalid PIN', { status: 401, code: 'INVALID_CREDENTIALS' });
        }
        throw new ApiError('http', 'Refresh revoked', { status: 401, code: 'INVALID_REFRESH_TOKEN' });
      },
      refreshSession: async () => { throw new Error('unused'); },
      logoutSession: async () => undefined,
      readMyAccess: async () => ({
        data: {
          user: { id: USER_1, displayName: 'Nusrat Owner', username: '01711223344', roleName: 'Owner' },
          tenantId: TENANT_A,
          businessName: 'Dhaka Mart',
          timezone: 'Asia/Dhaka',
          permissions: ['sale.invoice.view'],
          features: ['pos'],
        },
      }),
    },
  });

  try {
    await store.loginWithPassword('01711223344', 'StrongPass!2026');
    store.lock();
    assert.equal(store.getSnapshot().status, 'locked');

    // Wrong PIN keeps tab locked with refresh token preserved for retry
    await assert.rejects(() => store.loginWithPin('000000'));
    assert.equal(store.getSnapshot().status, 'locked');
    assert.ok(storageMap.get(SESSION_STORAGE_KEY)?.includes(REFRESH_A));

    // Revoked refresh token fails closed to signed-out and clears tab storage
    pinResult = 'revoked';
    await assert.rejects(() => store.loginWithPin('482910'));
    assert.equal(store.getSnapshot().status, 'signed-out');
    assert.equal(storageMap.get(SESSION_STORAGE_KEY), undefined);
  } finally {
    store.dispose();
  }
});

test('moduleRegistry classifies live vs pending routes accurately', () => {
  assert.equal(resolveConnectedModule('/app/dashboard').status, 'live');
  assert.equal(resolveConnectedModule('/app/settings/business').status, 'live');
  assert.equal(resolveConnectedModule('/app/settings/team').status, 'live');
  assert.equal(resolveConnectedModule('/app/pos').status, 'live');
  assert.equal(resolveConnectedModule('/app/sales').status, 'live');
  assert.equal(resolveConnectedModule('/app/products').status, 'live');
  assert.equal(resolveConnectedModule('/app/purchases').status, 'live');
  assert.equal(resolveConnectedModule('/app/expenses').status, 'live');
  assert.equal(resolveConnectedModule('/app/quotations').status, 'live');
  assert.equal(resolveConnectedModule('/app/warranty').status, 'live');
  assert.equal(resolveConnectedModule('/app/reconciliation').status, 'live');
  assert.equal(resolveConnectedModule('/app/vendors').status, 'pending');
  assert.equal(resolveConnectedModule('/app/reports').status, 'pending');
  assert.equal(resolveConnectedModule('/app/finance').status, 'live');
  assert.equal(resolveConnectedModule('/app/unknown-route').status, 'pending');
});

test('resolveEffectivePermissions & resolveConnectedNavAccess enforce canonical Worker RBAC roles', () => {
  const canonicalSet = new Set<string>(ALL_PERMISSIONS);
  for (const [navKey, codes] of Object.entries(CONNECTED_NAV_PERMISSION_MAP)) {
    assert.ok(codes.length > 0, `CONNECTED_NAV_PERMISSION_MAP.${navKey} must not be empty`);
    for (const code of codes) {
      assert.ok(
        canonicalSet.has(code),
        `CONNECTED_NAV_PERMISSION_MAP.${navKey} contains non-canonical permission "${code}"`,
      );
    }
  }

  const ownerRole = SYSTEM_ROLES.find((r) => r.code === 'owner')!;
  const cashierRole = SYSTEM_ROLES.find((r) => r.code === 'cashier')!;
  const storekeeperRole = SYSTEM_ROLES.find((r) => r.code === 'storekeeper')!;

  const makeSnap = (roleName: string, permissions: readonly string[]) => ({
    status: 'authenticated' as const,
    epoch: 1,
    accessToken: ACCESS_A,
    tenantId: TENANT_A,
    businessName: 'Dhaka Mart',
    timezone: 'Asia/Dhaka',
    userId: USER_1,
    displayName: 'Nusrat User',
    username: '01711223344',
    roleId: ROLE_OWNER,
    roleName,
    permissions,
    features: ['pos'],
    persistence: 'tab' as const,
  });

  const ownerSnapshot = makeSnap(ownerRole.name, ownerRole.permissions);
  const cashierSnapshot = makeSnap(cashierRole.name, cashierRole.permissions);
  const storekeeperSnapshot = makeSnap(storekeeperRole.name, storekeeperRole.permissions);
  const previewPerms = ['settings.setting.edit', 'user.role.manage'];

  assert.deepEqual(
    resolveEffectivePermissions('preview', { status: 'preview', epoch: 0 }, previewPerms),
    previewPerms,
  );
  assert.deepEqual(
    resolveEffectivePermissions('connected', { status: 'signed-out', epoch: 0 }, previewPerms),
    [],
  );
  assert.deepEqual(
    resolveEffectivePermissions('connected', cashierSnapshot, previewPerms),
    cashierRole.permissions,
  );

  // Real Worker Owner must see EVERY nav group and permission-gated child
  for (const key of ['owner', ...Object.keys(CONNECTED_NAV_PERMISSION_MAP)]) {
    assert.equal(resolveConnectedNavAccess(ownerSnapshot, key), true, `Owner must access ${key}`);
  }

  // Real Worker Cashier sees POS/Sales/Counter/Products/Parties/Finance but not Owner/Team/Purchases/Vendor/Expenses/Accounts/Settings
  for (const allowed of ['pos', 'sales', 'counter', 'products', 'parties', 'finance']) {
    assert.equal(resolveConnectedNavAccess(cashierSnapshot, allowed), true, `Cashier should access ${allowed}`);
  }
  for (const denied of ['owner', 'team', 'purchases', 'vendor', 'expenses', 'accounts', 'settings']) {
    assert.equal(resolveConnectedNavAccess(cashierSnapshot, denied), false, `Cashier must not access ${denied}`);
  }

  // Real Worker Storekeeper sees Products/Purchases/Parties but not POS/Sales/Finance/Accounts/Expenses/Settings/Owner
  for (const allowed of ['products', 'purchases', 'parties']) {
    assert.equal(resolveConnectedNavAccess(storekeeperSnapshot, allowed), true, `Storekeeper should access ${allowed}`);
  }
  for (const denied of ['owner', 'team', 'pos', 'sales', 'finance', 'accounts', 'expenses', 'settings']) {
    assert.equal(resolveConnectedNavAccess(storekeeperSnapshot, denied), false, `Storekeeper must not access ${denied}`);
  }

  // Signed-out/locked sessions are denied everything
  assert.equal(resolveConnectedNavAccess({ status: 'signed-out', epoch: 0 }, 'pos'), false);
});
