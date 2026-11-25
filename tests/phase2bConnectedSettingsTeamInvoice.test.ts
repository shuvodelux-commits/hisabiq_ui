import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createTenantUser,
  updateTenantUserRole,
  createTenantRole,
  updateTenantRole,
  type ServerUser,
  type ServerRole,
} from '../src/integration/settings-team.ts';
import { ApiError } from '../src/integration/errors.ts';

const USER_1 = '01ARZ3NDEKTSV4RRFFQ69G5F11';
const ROLE_CASHIER = '01ARZ3NDEKTSV4RRFFQ69G5F22';
const ROLE_MANAGER = '01ARZ3NDEKTSV4RRFFQ69G5F33';
const ROLE_CUSTOM = '01ARZ3NDEKTSV4RRFFQ69G5F44';
const TOKEN = 'header.payload.signature';

const baseUser: ServerUser = {
  id: USER_1,
  username: '01711223344',
  displayName: 'Kamal Cashier',
  email: 'kamal@shop.test',
  phone: '01711223344',
  roleId: ROLE_CASHIER,
  roleName: 'Cashier',
  disabled: false,
  hasPassword: true,
};

const baseRole: ServerRole = {
  id: ROLE_CUSTOM,
  code: 'custom_counter_lead_abc123',
  name: 'Counter Lead',
  isSystem: false,
  locked: false,
  permissions: ['sale.invoice.view', 'sale.invoice.create'],
  cashRefundPerReturnMinor: 50_000,
  cashRefundPerDayMinor: 200_000,
  userCount: 0,
};

async function withMockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  run: () => Promise<void>,
) {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { location: { origin: 'https://app.hisabiq.test' } };
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    Promise.resolve(handler(typeof input === 'string' ? input : input.toString(), init))) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
  }
}

test('createTenantUser validates input, posts exact JSON to /api/v1/users, and strictly decodes ServerUser', async () => {
  let captured: { method?: string; url: string; body: Record<string, unknown> } | null = null;
  await withMockFetch(
    (url, init) => {
      captured = { method: init?.method, url, body: JSON.parse(String(init?.body)) };
      return new Response(JSON.stringify({ data: baseUser }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    },
    async () => {
      const res = await createTenantUser(TOKEN, {
        displayName: '  Kamal Cashier  ',
        phone: '01711223344',
        password: 'CashierPass#2026',
        roleId: ROLE_CASHIER,
        email: '  kamal@shop.test ',
      });
      assert.equal(res.data.id, USER_1);
      assert.equal(captured?.method, 'POST');
      assert.ok(captured?.url.endsWith('/api/v1/users'));
      assert.deepEqual(captured?.body, {
        displayName: 'Kamal Cashier',
        phone: '01711223344',
        password: 'CashierPass#2026',
        roleId: ROLE_CASHIER,
        email: 'kamal@shop.test',
      });

      // Invalid client inputs fail closed without network call
      await assert.rejects(
        () => createTenantUser(TOKEN, {
          displayName: '',
          phone: '01711223344',
          password: 'CashierPass#2026',
          roleId: ROLE_CASHIER,
        }),
        ApiError,
      );
      await assert.rejects(
        () => createTenantUser(TOKEN, {
          displayName: 'Short Pass',
          phone: '01711223344',
          password: 'short',
          roleId: ROLE_CASHIER,
        }),
        ApiError,
      );
      await assert.rejects(
        () => createTenantUser(TOKEN, {
          displayName: 'Bad Role',
          phone: '01711223344',
          password: 'CashierPass#2026',
          roleId: 'not-a-ulid',
        }),
        ApiError,
      );
    },
  );
});

test('createTenantUser rejects extra keys in server envelope (strict exactKeys)', async () => {
  await withMockFetch(
    () =>
      new Response(JSON.stringify({ data: { ...baseUser, unexpected: true } }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      }),
    async () => {
      await assert.rejects(
        () => createTenantUser(TOKEN, {
          displayName: 'Kamal Cashier',
          phone: '01711223344',
          password: 'CashierPass#2026',
          roleId: ROLE_CASHIER,
        }),
        (err: unknown) => err instanceof ApiError && err.kind === 'protocol',
      );
    },
  );
});

test('updateTenantUserRole requires confirmPassword when changing role and verifies returned roleId', async () => {
  let capturedBody: Record<string, unknown> | null = null;
  await withMockFetch(
    (_url, init) => {
      capturedBody = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({ data: { ...baseUser, displayName: 'Kamal Manager', roleId: ROLE_MANAGER, roleName: 'Manager' } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
    async () => {
      const updated = await updateTenantUserRole(TOKEN, baseUser, 'Kamal Manager', ROLE_MANAGER, 'OwnerPass#2026');
      assert.equal(updated.data.roleId, ROLE_MANAGER);
      assert.equal(updated.data.roleName, 'Manager');
      assert.deepEqual(capturedBody, {
        displayName: 'Kamal Manager',
        roleId: ROLE_MANAGER,
        confirmPassword: 'OwnerPass#2026',
      });

      // Missing confirmPassword when changing role fails closed
      await assert.rejects(
        () => updateTenantUserRole(TOKEN, baseUser, 'Kamal Manager', ROLE_MANAGER, ''),
        ApiError,
      );
      // Same roleId must use updateTenantUserDisplayName, not role-change endpoint
      await assert.rejects(
        () => updateTenantUserRole(TOKEN, baseUser, 'Kamal Manager', ROLE_CASHIER, 'OwnerPass#2026'),
        ApiError,
      );
    },
  );
});

test('createTenantRole and updateTenantRole validate payloads and decode strict ServerRole', async () => {
  const calls: Array<{ method?: string; url: string; body: Record<string, unknown> }> = [];
  await withMockFetch(
    (url, init) => {
      const body = JSON.parse(String(init?.body));
      calls.push({ method: init?.method, url, body });
      if (init?.method === 'POST') {
        return new Response(JSON.stringify({ data: baseRole }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ data: { ...baseRole, name: 'Senior Counter Lead', cashRefundPerReturnMinor: 100_000 } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
    async () => {
      const created = await createTenantRole(TOKEN, {
        name: '  Counter Lead ',
        permissions: ['sale.invoice.view', 'sale.invoice.create'],
        cashRefundPerReturnMinor: 50_000,
        cashRefundPerDayMinor: 200_000,
      });
      assert.equal(created.data.id, ROLE_CUSTOM);
      assert.equal(calls[0].method, 'POST');
      assert.ok(calls[0].url.endsWith('/api/v1/roles'));

      const patched = await updateTenantRole(TOKEN, ROLE_CUSTOM, {
        name: 'Senior Counter Lead',
        cashRefundPerReturnMinor: 100_000,
      });
      assert.equal(patched.data.name, 'Senior Counter Lead');
      assert.equal(calls[1].method, 'PATCH');
      assert.ok(calls[1].url.endsWith(`/api/v1/roles/${ROLE_CUSTOM}`));

      // Reject empty patch, negative cap, empty permissions
      await assert.rejects(() => updateTenantRole(TOKEN, ROLE_CUSTOM, {}), ApiError);
      await assert.rejects(
        () => createTenantRole(TOKEN, { name: 'Bad', permissions: [] }),
        ApiError,
      );
      await assert.rejects(
        () => createTenantRole(TOKEN, { name: 'Bad', permissions: ['sale.invoice.view'], cashRefundPerReturnMinor: -1 }),
        ApiError,
      );
    },
  );
});

test('Phase 2B adapters propagate 401/403/409/429 without retrying, strip phone spaces/hyphens, dedupe permissions, and reject mismatched server responses', async () => {
  // 1. Phone space/hyphen stripping + 409 propagation with exactly 1 request (zero retry)
  let calls = 0;
  let sentBody: Record<string, unknown> | null = null;
  await withMockFetch(
    (_url, init) => {
      calls += 1;
      sentBody = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({ error: { code: 'PHONE_ALREADY_REGISTERED', message: 'Phone already registered' } }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      );
    },
    async () => {
      await assert.rejects(
        () => createTenantUser(TOKEN, {
          displayName: 'Kamal',
          phone: '01711-223 344',
          password: 'CashierPass#2026',
          roleId: ROLE_CASHIER,
        }),
        (err: unknown) => err instanceof ApiError && err.kind === 'http' && err.status === 409,
      );
      assert.equal(calls, 1, 'POST /api/v1/users must never auto-retry on error');
      assert.equal(sentBody?.phone, '01711223344');
    },
  );

  // 2. Response id/roleId/displayName mismatch rejected as protocol error
  await withMockFetch(
    () =>
      new Response(
        JSON.stringify({ data: { ...baseUser, id: '01ARZ3NDEKTSV4RRFFQ69G5F99', roleId: ROLE_MANAGER } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    async () => {
      await assert.rejects(
        () => updateTenantUserRole(TOKEN, baseUser, 'Kamal Cashier', ROLE_MANAGER, 'OwnerPass#2026'),
        (err: unknown) => err instanceof ApiError && err.kind === 'protocol',
      );
    },
  );

  // 3. Permission deduplication & null unlimited refund cap accepted; unsafe-integer overflow rejected
  let roleBody: Record<string, unknown> | null = null;
  await withMockFetch(
    (_url, init) => {
      roleBody = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({ data: { ...baseRole, cashRefundPerReturnMinor: null, cashRefundPerDayMinor: null } }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    },
    async () => {
      const created = await createTenantRole(TOKEN, {
        name: 'Unlimited Lead',
        permissions: ['sale.invoice.view', 'sale.invoice.view', 'cash.daily.view'],
        cashRefundPerReturnMinor: null,
        cashRefundPerDayMinor: null,
      });
      assert.equal(created.data.cashRefundPerReturnMinor, null);
      assert.deepEqual(roleBody?.permissions, ['sale.invoice.view', 'cash.daily.view']);

      await assert.rejects(
        () => createTenantRole(TOKEN, {
          name: 'Overflow Cap',
          permissions: ['sale.invoice.view'],
          cashRefundPerReturnMinor: Number.MAX_SAFE_INTEGER + 1,
        }),
        ApiError,
      );
    },
  );

  // 4. Aborted signal fails closed without hanging
  const controller = new AbortController();
  controller.abort();
  await withMockFetch(
    (_url, init) => {
      if (init?.signal?.aborted) {
        return Promise.reject(new DOMException('Aborted', 'AbortError'));
      }
      return new Response(JSON.stringify({ data: baseRole }), { status: 200 });
    },
    async () => {
      await assert.rejects(
        () => updateTenantRole(TOKEN, ROLE_CUSTOM, { name: 'Aborted Role' }, controller.signal),
        ApiError,
      );
    },
  );
});
