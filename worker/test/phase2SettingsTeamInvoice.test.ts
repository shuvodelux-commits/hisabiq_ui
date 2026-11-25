import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { isUlid } from '../src/domain/ulid.ts';
import type { WorkerEnv } from '../src/env.ts';

const workerEnv = env as unknown as WorkerEnv;
const workerExports = exports as unknown as {
  default: { fetch(input: string | Request, init?: RequestInit): Promise<Response> };
};

// Minimal valid 1x1 PNG (67 bytes)
const VALID_PNG_BYTES = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10,
  0, 0, 0, 13, 73, 72, 68, 82,
  0, 0, 0, 1, 0, 0, 0, 1,
  8, 6, 0, 0, 0, 31, 21, 196, 137,
  0, 0, 0, 10, 73, 68, 65, 84,
  120, 156, 99, 0, 1, 0, 0, 5, 0, 1,
  13, 10, 45, 180,
  0, 0, 0, 0, 73, 69, 78, 68,
  174, 66, 96, 130,
]);

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

const VALID_PNG_BASE64 = bytesToBase64(VALID_PNG_BYTES);

let phoneSeq = 20000000;
function nextPhone(): string {
  phoneSeq += 1;
  return `018${String(phoneSeq).padStart(8, '0')}`;
}

async function apiJson<T>(
  method: string,
  path: string,
  accessToken?: string,
  body?: unknown,
): Promise<{ status: number; json: T; headers: Headers }> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await workerExports.default.fetch(`https://hisabiq.local${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await res.json()) as T;
  return { status: res.status, json, headers: res.headers };
}

async function signupOwner(businessName: string, password = 'OwnerPass#2026') {
  const phone = nextPhone();
  const res = await apiJson<{
    data: {
      accessToken: string;
      refreshToken: string;
      user: { id: string; username: string };
      tenant: { id: string; name: string };
    };
  }>('POST', '/api/v1/auth/signup', undefined, {
    fullName: `${businessName} Owner`,
    phone,
    password,
    businessName,
  });
  expect(res.status).toBe(201);
  return {
    phone,
    password,
    userId: res.json.data.user.id,
    tenantId: res.json.data.tenant.id,
    accessToken: res.json.data.accessToken,
    refreshToken: res.json.data.refreshToken,
  };
}

describe('Phase 2A (D19 / MOD-001): Settings, Team/RBAC, Invoice Settings & R2 Logo APIs', () => {
  it('1. Settings GET, business profile PATCH (TenantDO + Control D1 sync), and cash_session_enabled toggle', async () => {
    const owner = await signupOwner('Dhaka Traders');

    const initial = await apiJson<{
      data: {
        businessName: string;
        timezone: string;
        supportedTimezones: string[];
        catalogue: Array<{ key: string; options: string[] }>;
        values: Record<string, string>;
      };
    }>('GET', '/api/v1/settings', owner.accessToken);

    expect(initial.status).toBe(200);
    expect(initial.json.data.businessName).toBe('Dhaka Traders');
    expect(initial.json.data.timezone).toBe('Asia/Dhaka');
    expect(initial.json.data.supportedTimezones).toContain('Asia/Dhaka');
    expect(initial.json.data.values.cash_session_enabled).toBe('off');
    expect(initial.json.data.catalogue.some((c) => c.key === 'cash_session_enabled')).toBe(true);

    // PATCH business name + timezone
    const updated = await apiJson<{
      data: { businessName: string; timezone: string; values: Record<string, string> };
    }>('PATCH', '/api/v1/settings/business', owner.accessToken, {
      businessName: 'Dhaka Traders Ltd',
      timezone: 'Asia/Dhaka',
    });
    expect(updated.status).toBe(200);
    expect(updated.json.data.businessName).toBe('Dhaka Traders Ltd');

    // /api/v1/me and /api/v1/auth/tenants reflect updated businessName immediately
    const me = await apiJson<{ data: { businessName: string } }>('GET', '/api/v1/me', owner.accessToken);
    expect(me.status).toBe(200);
    expect(me.json.data.businessName).toBe('Dhaka Traders Ltd');

    const tenants = await apiJson<{
      data: { tenants: Array<{ tenantId: string; businessName: string }> };
    }>('GET', '/api/v1/auth/tenants', owner.accessToken);
    expect(tenants.status).toBe(200);
    expect(tenants.json.data.tenants[0].businessName).toBe('Dhaka Traders Ltd');

    // Toggle cash_session_enabled ON then OFF
    const turnedOn = await apiJson<{ data: { values: Record<string, string> } }>(
      'POST',
      '/api/v1/settings/value',
      owner.accessToken,
      { key: 'cash_session_enabled', value: 'on' },
    );
    expect(turnedOn.status).toBe(200);
    expect(turnedOn.json.data.values.cash_session_enabled).toBe('on');

    const turnedOff = await apiJson<{ data: { values: Record<string, string> } }>(
      'POST',
      '/api/v1/settings/value',
      owner.accessToken,
      { key: 'cash_session_enabled', value: 'off' },
    );
    expect(turnedOff.status).toBe(200);
    expect(turnedOff.json.data.values.cash_session_enabled).toBe('off');

    // Invalid setting key/value and invalid timezone are rejected
    const badTz = await apiJson('PATCH', '/api/v1/settings/business', owner.accessToken, {
      businessName: 'Dhaka Traders Ltd',
      timezone: 'Mars/Olympus',
    });
    expect(badTz.status).toBe(400);

    const badVal = await apiJson('POST', '/api/v1/settings/value', owner.accessToken, {
      key: 'cash_session_enabled',
      value: 'maybe',
    });
    expect(badVal.status).toBe(400);
  });

  it('2. Team CRUD: create Cashier staff, login as Cashier, enforce RBAC denial, rename, role change with step-up, disable + refresh revocation', async () => {
    const owner = await signupOwner('Sylhet Mart');

    const rolesRes = await apiJson<{
      data: {
        roles: Array<{ id: string; code: string; name: string; locked: boolean; userCount: number }>;
        catalogue: Array<{ code: string; group: string; label: string; detail: string }>;
      };
    }>('GET', '/api/v1/roles', owner.accessToken);
    expect(rolesRes.status).toBe(200);
    const cashierRole = rolesRes.json.data.roles.find((r) => r.code === 'cashier')!;
    const managerRole = rolesRes.json.data.roles.find((r) => r.code === 'manager')!;
    const ownerRole = rolesRes.json.data.roles.find((r) => r.code === 'owner')!;
    expect(cashierRole).toBeTruthy();
    expect(ownerRole.locked).toBe(true);
    expect(ownerRole.userCount).toBe(1);

    // Owner creates Cashier staff
    const staffPhone = nextPhone();
    const created = await apiJson<{
      data: {
        id: string;
        username: string;
        displayName: string;
        roleId: string;
        roleName: string;
        disabled: boolean;
        hasPassword: boolean;
      };
    }>('POST', '/api/v1/users', owner.accessToken, {
      displayName: 'Kamal Cashier',
      phone: staffPhone,
      password: 'CashierPass#2026',
      roleId: cashierRole.id,
    });
    expect(created.status).toBe(201);
    expect(isUlid(created.json.data.id)).toBe(true);
    expect(created.json.data.username).toBe(staffPhone);
    expect(created.json.data.roleName).toBe('Cashier');
    expect(created.json.data.disabled).toBe(false);
    expect(created.json.data.hasPassword).toBe(true);
    const staffId = created.json.data.id;

    // Cashier signs in and is denied unauthorized settings/team/invoice writes
    const staffLogin = await apiJson<{
      data: { accessToken: string; refreshToken: string };
    }>('POST', '/api/v1/auth/login', undefined, {
      identifier: staffPhone,
      password: 'CashierPass#2026',
    });
    expect(staffLogin.status).toBe(200);
    const staffToken = staffLogin.json.data.accessToken;
    const staffRefresh = staffLogin.json.data.refreshToken;

    expect((await apiJson('GET', '/api/v1/settings', staffToken)).status).toBe(403);
    expect(
      (await apiJson('PATCH', '/api/v1/settings/business', staffToken, {
        businessName: 'Hacked Name',
        timezone: 'Asia/Dhaka',
      })).status,
    ).toBe(403);
    expect(
      (await apiJson('POST', '/api/v1/settings/value', staffToken, {
        key: 'cash_session_enabled',
        value: 'on',
      })).status,
    ).toBe(403);
    expect((await apiJson('GET', '/api/v1/users', staffToken)).status).toBe(403);
    expect((await apiJson('PUT', '/api/v1/sales/invoice-settings', staffToken, { language: 'BN' })).status).toBe(403);
    // Cashier HAS sale.invoice.view so GET invoice-settings succeeds
    expect((await apiJson('GET', '/api/v1/sales/invoice-settings', staffToken)).status).toBe(200);

    // Owner renames Cashier (no step-up password required when roleId unchanged)
    const renamed = await apiJson<{ data: { id: string; displayName: string; roleId: string } }>(
      'PATCH',
      `/api/v1/users/${staffId}`,
      owner.accessToken,
      { displayName: 'Kamal Senior Cashier', roleId: cashierRole.id },
    );
    expect(renamed.status).toBe(200);
    expect(renamed.json.data.displayName).toBe('Kamal Senior Cashier');

    // Role change without confirmPassword is rejected (400/403)
    const roleNoPwd = await apiJson('PATCH', `/api/v1/users/${staffId}`, owner.accessToken, {
      displayName: 'Kamal Manager',
      roleId: managerRole.id,
    });
    expect(roleNoPwd.status).toBe(400);

    // Role change with wrong confirmPassword is rejected (403)
    const roleWrongPwd = await apiJson('PATCH', `/api/v1/users/${staffId}`, owner.accessToken, {
      displayName: 'Kamal Manager',
      roleId: managerRole.id,
      confirmPassword: 'WrongPassword!',
    });
    expect(roleWrongPwd.status).toBe(403);

    // Role change with valid confirmPassword succeeds and revokes old refresh token
    const roleChanged = await apiJson<{ data: { roleId: string; roleName: string } }>(
      'PATCH',
      `/api/v1/users/${staffId}`,
      owner.accessToken,
      {
        displayName: 'Kamal Manager',
        roleId: managerRole.id,
        confirmPassword: owner.password,
      },
    );
    expect(roleChanged.status).toBe(200);
    expect(roleChanged.json.data.roleName).toBe('Manager');

    const oldRefreshAfterRoleChange = await apiJson('POST', '/api/v1/auth/refresh', undefined, {
      refreshToken: staffRefresh,
    });
    expect(oldRefreshAfterRoleChange.status).toBe(401);

    // Last-Owner protection & self-disable protection
    const selfDisable = await apiJson('POST', `/api/v1/users/${owner.userId}/disabled`, owner.accessToken, {
      disabled: true,
      confirmPassword: owner.password,
    });
    expect(selfDisable.status).toBe(400);

    const demoteLastOwner = await apiJson('PATCH', `/api/v1/users/${owner.userId}`, owner.accessToken, {
      displayName: 'Former Owner',
      roleId: managerRole.id,
      confirmPassword: owner.password,
    });
    expect(demoteLastOwner.status).toBe(409);

    // Disable staff with step-up password; disabled staff cannot log in or call /me
    const disabledRes = await apiJson<{ data: { id: string; disabled: boolean } }>(
      'POST',
      `/api/v1/users/${staffId}/disabled`,
      owner.accessToken,
      { disabled: true, confirmPassword: owner.password },
    );
    expect(disabledRes.status).toBe(200);
    expect(disabledRes.json.data.disabled).toBe(true);

    expect((await apiJson('GET', '/api/v1/me', staffToken)).status).toBe(403);
    const disabledLogin = await apiJson('POST', '/api/v1/auth/login', undefined, {
      identifier: staffPhone,
      password: 'CashierPass#2026',
    });
    expect(disabledLogin.status).toBe(403);

    // Re-enable staff
    const reEnabled = await apiJson<{ data: { disabled: boolean } }>(
      'POST',
      `/api/v1/users/${staffId}/disabled`,
      owner.accessToken,
      { disabled: false, confirmPassword: owner.password },
    );
    expect(reEnabled.status).toBe(200);
    expect(reEnabled.json.data.disabled).toBe(false);
  });

  it('3. Custom Role CRUD validates canonical permissions and protects locked Owner role', async () => {
    const owner = await signupOwner('Khulna Hardware');
    const rolesBefore = await apiJson<{
      data: { roles: Array<{ id: string; code: string; locked: boolean }> };
    }>('GET', '/api/v1/roles', owner.accessToken);
    const ownerRole = rolesBefore.json.data.roles.find((r) => r.code === 'owner')!;

    // Creating role with unknown permission fails
    const badPerm = await apiJson('POST', '/api/v1/roles', owner.accessToken, {
      name: 'Fake Role',
      permissions: ['made.up.permission'],
    });
    expect(badPerm.status).toBe(400);

    // Creating valid custom role succeeds
    const created = await apiJson<{
      data: {
        id: string;
        code: string;
        name: string;
        isSystem: boolean;
        locked: boolean;
        permissions: string[];
        cashRefundPerReturnMinor: number | null;
        cashRefundPerDayMinor: number | null;
      };
    }>('POST', '/api/v1/roles', owner.accessToken, {
      name: 'Counter Lead',
      permissions: ['sale.invoice.view', 'sale.invoice.create', 'cash.daily.view'],
      cashRefundPerReturnMinor: 50_000,
      cashRefundPerDayMinor: 200_000,
    });
    expect(created.status).toBe(201);
    expect(created.json.data.isSystem).toBe(false);
    expect(created.json.data.locked).toBe(false);
    expect(created.json.data.cashRefundPerReturnMinor).toBe(50_000);
    expect(created.json.data.cashRefundPerDayMinor).toBe(200_000);

    // Updating custom role succeeds
    const patched = await apiJson<{ data: { name: string; permissions: string[] } }>(
      'PATCH',
      `/api/v1/roles/${created.json.data.id}`,
      owner.accessToken,
      {
        name: 'Senior Counter Lead',
        permissions: ['sale.invoice.view', 'sale.invoice.create', 'sale.return.create', 'cash.daily.view'],
      },
    );
    expect(patched.status).toBe(200);
    expect(patched.json.data.name).toBe('Senior Counter Lead');
    expect(patched.json.data.permissions).toContain('sale.return.create');

    // Editing locked owner role is refused
    const editOwner = await apiJson('PATCH', `/api/v1/roles/${ownerRole.id}`, owner.accessToken, {
      name: 'Demoted Owner',
      permissions: ['sale.invoice.view'],
    });
    expect(editOwner.status).toBe(403);
  });

  it('4. Invoice Settings GET/PUT + R2 Invoice Logo POST/GET/DELETE + magic-byte validation & cross-tenant isolation', async () => {
    const tenantA = await signupOwner('Alpha Electronics');
    const tenantB = await signupOwner('Beta Fabrics');

    // Initial invoice settings defaults
    const invA = await apiJson<{
      data: {
        language: string;
        defaultTemplate: string;
        thermalPaper: string;
        hasLogo: boolean;
        showAmountInWords: boolean;
        businessName: string | null;
      };
    }>('GET', '/api/v1/sales/invoice-settings', tenantA.accessToken);
    expect(invA.status).toBe(200);
    expect(invA.json.data.language).toBe('EN');
    expect(invA.json.data.defaultTemplate).toBe('A4');
    expect(invA.json.data.hasLogo).toBe(false);

    // Partial PUT updates one preference without clobbering others
    const putRes = await apiJson<{
      data: { language: string; defaultTemplate: string; showAmountInWords: boolean };
    }>('PUT', '/api/v1/sales/invoice-settings', tenantA.accessToken, {
      language: 'BN',
      showAmountInWords: false,
    });
    expect(putRes.status).toBe(200);
    expect(putRes.json.data.language).toBe('BN');
    expect(putRes.json.data.defaultTemplate).toBe('A4');
    expect(putRes.json.data.showAmountInWords).toBe(false);

    // Attempting to submit derived hasLogo or unknown key fails validation
    expect(
      (await apiJson('PUT', '/api/v1/sales/invoice-settings', tenantA.accessToken, { hasLogo: true })).status,
    ).toBe(400);
    expect(
      (await apiJson('PUT', '/api/v1/sales/invoice-settings', tenantA.accessToken, { bogusKey: 1 })).status,
    ).toBe(400);

    // Spoofed MIME / invalid magic bytes rejected
    const fakePng = await apiJson('POST', '/api/v1/sales/invoice-logo', tenantA.accessToken, {
      mime: 'image/png',
      dataBase64: btoa('not-a-real-png-file-payload'),
    });
    expect(fakePng.status).toBe(400);

    // Upload valid PNG logo to R2 MEDIA
    const uploaded = await apiJson<{ data: { hasLogo: boolean } }>(
      'POST',
      '/api/v1/sales/invoice-logo',
      tenantA.accessToken,
      { mime: 'image/png', dataBase64: VALID_PNG_BASE64 },
    );
    expect(uploaded.status).toBe(200);
    expect(uploaded.json.data.hasLogo).toBe(true);

    // GET raw binary logo for Tenant A
    const logoGetA = await workerExports.default.fetch('https://hisabiq.local/api/v1/sales/invoice-logo', {
      method: 'GET',
      headers: { Authorization: `Bearer ${tenantA.accessToken}` },
    });
    expect(logoGetA.status).toBe(200);
    expect(logoGetA.headers.get('Content-Type')).toBe('image/png');
    expect(logoGetA.headers.get('Content-Length')).toBe(String(VALID_PNG_BYTES.byteLength));
    expect(logoGetA.headers.get('Cache-Control')).toContain('no-store');
    expect(logoGetA.headers.get('X-Content-Type-Options')).toBe('nosniff');
    const fetchedBytes = new Uint8Array(await logoGetA.arrayBuffer());
    expect(fetchedBytes).toEqual(VALID_PNG_BYTES);

    // Physical cross-tenant isolation: Tenant B sees hasLogo=false and 404 on GET logo
    const invB = await apiJson<{ data: { language: string; hasLogo: boolean } }>(
      'GET',
      '/api/v1/sales/invoice-settings',
      tenantB.accessToken,
    );
    expect(invB.status).toBe(200);
    expect(invB.json.data.language).toBe('EN');
    expect(invB.json.data.hasLogo).toBe(false);

    const logoGetB = await workerExports.default.fetch('https://hisabiq.local/api/v1/sales/invoice-logo', {
      method: 'GET',
      headers: { Authorization: `Bearer ${tenantB.accessToken}` },
    });
    expect(logoGetB.status).toBe(404);

    // DELETE logo for Tenant A removes R2 object and sets hasLogo=false
    const deleted = await apiJson<{ data: { hasLogo: boolean } }>(
      'DELETE',
      '/api/v1/sales/invoice-logo',
      tenantA.accessToken,
    );
    expect(deleted.status).toBe(200);
    expect(deleted.json.data.hasLogo).toBe(false);

    const logoAfterDelete = await workerExports.default.fetch('https://hisabiq.local/api/v1/sales/invoice-logo', {
      method: 'GET',
      headers: { Authorization: `Bearer ${tenantA.accessToken}` },
    });
    expect(logoAfterDelete.status).toBe(404);
  });

  it('5. Privilege escalation defense (P0-1/P0-2): Manager and delegated admins cannot create/manage Owners, escalate permissions/refund caps, or edit own role', async () => {
    const owner = await signupOwner('Chattogram Steel');

    const rolesRes = await apiJson<{
      data: {
        roles: Array<{
          id: string;
          code: string;
          name: string;
          permissions: string[];
          cashRefundPerReturnMinor: number | null;
          cashRefundPerDayMinor: number | null;
        }>;
      };
    }>('GET', '/api/v1/roles', owner.accessToken);
    const ownerRole = rolesRes.json.data.roles.find((r) => r.code === 'owner')!;
    const managerRole = rolesRes.json.data.roles.find((r) => r.code === 'manager')!;
    const cashierRole = rolesRes.json.data.roles.find((r) => r.code === 'cashier')!;

    // Verify default refund caps: owner/manager unlimited (null), cashier capped (0)
    expect(ownerRole.cashRefundPerReturnMinor).toBeNull();
    expect(managerRole.cashRefundPerReturnMinor).toBeNull();
    expect(cashierRole.cashRefundPerReturnMinor).toBe(0);
    expect(cashierRole.cashRefundPerDayMinor).toBe(0);

    // Create a 2nd Owner so last-owner protection is NOT the reason Manager is blocked
    const secondOwnerPhone = nextPhone();
    const secondOwner = await apiJson<{ data: { id: string } }>('POST', '/api/v1/users', owner.accessToken, {
      displayName: 'Co-Owner',
      phone: secondOwnerPhone,
      password: 'CoOwnerPass#2026',
      roleId: ownerRole.id,
    });
    expect(secondOwner.status).toBe(201);

    // Create built-in Manager
    const managerPhone = nextPhone();
    const managerCreate = await apiJson<{ data: { id: string } }>('POST', '/api/v1/users', owner.accessToken, {
      displayName: 'Shop Manager',
      phone: managerPhone,
      password: 'ManagerPass#2026',
      roleId: managerRole.id,
    });
    expect(managerCreate.status).toBe(201);

    const managerLogin = await apiJson<{ data: { accessToken: string } }>('POST', '/api/v1/auth/login', undefined, {
      identifier: managerPhone,
      password: 'ManagerPass#2026',
    });
    expect(managerLogin.status).toBe(200);
    const managerToken = managerLogin.json.data.accessToken;

    // P0-1: Built-in Manager MUST NOT create an Owner account
    const mgrCreateOwner = await apiJson('POST', '/api/v1/users', managerToken, {
      displayName: 'Rogue Owner',
      phone: nextPhone(),
      password: 'RoguePass#2026',
      roleId: ownerRole.id,
    });
    expect(mgrCreateOwner.status).toBe(403);

    // P0-2: Built-in Manager MUST NOT rename or disable an Owner even when 2 active owners exist
    const mgrRenameOwner = await apiJson('PATCH', `/api/v1/users/${secondOwner.json.data.id}`, managerToken, {
      displayName: 'Pwned Owner',
      roleId: ownerRole.id,
    });
    expect(mgrRenameOwner.status).toBe(403);

    const mgrDisableOwner = await apiJson(
      'POST',
      `/api/v1/users/${secondOwner.json.data.id}/disabled`,
      managerToken,
      { disabled: true, confirmPassword: 'ManagerPass#2026' },
    );
    expect(mgrDisableOwner.status).toBe(403);

    // Create a bounded Delegated Admin custom role (has user.role.manage + user.account.*, lacks recovery.purge, cap 50_000/200_000)
    const delegatedRole = await apiJson<{ data: { id: string } }>('POST', '/api/v1/roles', owner.accessToken, {
      name: 'Branch Supervisor',
      permissions: [
        'user.account.view',
        'user.account.create',
        'user.account.edit',
        'user.role.view',
        'user.role.manage',
        'sale.invoice.view',
      ],
      cashRefundPerReturnMinor: 50_000,
      cashRefundPerDayMinor: 200_000,
    });
    expect(delegatedRole.status).toBe(201);

    const supPhone = nextPhone();
    const supCreate = await apiJson<{ data: { id: string } }>('POST', '/api/v1/users', owner.accessToken, {
      displayName: 'Supervisor',
      phone: supPhone,
      password: 'SupPass#2026',
      roleId: delegatedRole.json.data.id,
    });
    expect(supCreate.status).toBe(201);

    const supLogin = await apiJson<{ data: { accessToken: string } }>('POST', '/api/v1/auth/login', undefined, {
      identifier: supPhone,
      password: 'SupPass#2026',
    });
    const supToken = supLogin.json.data.accessToken;

    // P0-2a: Delegated admin cannot create role with unheld permission (recovery.purge)
    const escalatePerm = await apiJson('POST', '/api/v1/roles', supToken, {
      name: 'Sneaky Admin',
      permissions: ['sale.invoice.view', 'recovery.purge'],
    });
    expect(escalatePerm.status).toBe(403);

    // P0-2b: Delegated admin cannot create role with unlimited (null) or higher refund cap
    const escalateNullCap = await apiJson('POST', '/api/v1/roles', supToken, {
      name: 'Unlimited Refund Role',
      permissions: ['sale.invoice.view'],
      cashRefundPerReturnMinor: null,
      cashRefundPerDayMinor: null,
    });
    expect(escalateNullCap.status).toBe(403);

    const escalateHighCap = await apiJson('POST', '/api/v1/roles', supToken, {
      name: 'High Cap Role',
      permissions: ['sale.invoice.view'],
      cashRefundPerReturnMinor: 60_000,
      cashRefundPerDayMinor: 100_000,
    });
    expect(escalateHighCap.status).toBe(403);

    // P0-2c: Delegated admin cannot edit their own role
    const editOwnRole = await apiJson('PATCH', `/api/v1/roles/${delegatedRole.json.data.id}`, supToken, {
      name: 'Self Edited Role',
    });
    expect(editOwnRole.status).toBe(403);

    // P0-2d: Delegated admin CAN create a strictly subordinate role within their ceiling
    const subRole = await apiJson<{ data: { id: string } }>('POST', '/api/v1/roles', supToken, {
      name: 'Junior Clerk',
      permissions: ['sale.invoice.view'],
      cashRefundPerReturnMinor: 10_000,
      cashRefundPerDayMinor: 50_000,
    });
    expect(subRole.status).toBe(201);

    // Create clerk under subordinate role, then verify delegated admin cannot promote clerk to Owner
    const clerkPhone = nextPhone();
    const clerk = await apiJson<{ data: { id: string } }>('POST', '/api/v1/users', supToken, {
      displayName: 'Clerk One',
      phone: clerkPhone,
      password: 'ClerkPass#2026',
      roleId: subRole.json.data.id,
    });
    expect(clerk.status).toBe(201);

    const promoteToOwner = await apiJson('PATCH', `/api/v1/users/${clerk.json.data.id}`, supToken, {
      displayName: 'Clerk One',
      roleId: ownerRole.id,
      confirmPassword: 'SupPass#2026',
    });
    expect(promoteToOwner.status).toBe(403);
  });

  it('6. Tenant-scoped displayName (P1-1), subscription enforcement (P1-3), clean duplicate-phone handling (P1-5), and plan max_users cap (P1-6)', async () => {
    const owner = await signupOwner('Rajshahi Grocers');
    const rolesRes = await apiJson<{ data: { roles: Array<{ id: string; code: string }> } }>(
      'GET',
      '/api/v1/roles',
      owner.accessToken,
    );
    const cashierRoleId = rolesRes.json.data.roles.find((r) => r.code === 'cashier')!.id;

    // P1-1: Renaming user in TenantDO MUST NOT mutate global CONTROL_DB.users.display_name
    const beforeGlobal = await workerEnv.CONTROL_DB.prepare('SELECT display_name FROM users WHERE id = ?')
      .bind(owner.userId)
      .first<{ display_name: string }>();
    const ownerRoleId = rolesRes.json.data.roles.find((r) => r.code === 'owner')!.id;
    const renamedOwner = await apiJson<{ data: { displayName: string } }>(
      'PATCH',
      `/api/v1/users/${owner.userId}`,
      owner.accessToken,
      { displayName: 'Tenant Local Alias', roleId: ownerRoleId },
    );
    expect(renamedOwner.status).toBe(200);
    expect(renamedOwner.json.data.displayName).toBe('Tenant Local Alias');
    const afterGlobal = await workerEnv.CONTROL_DB.prepare('SELECT display_name FROM users WHERE id = ?')
      .bind(owner.userId)
      .first<{ display_name: string }>();
    expect(afterGlobal?.display_name).toBe(beforeGlobal?.display_name);

    // P1-6: free_pilot plan has max_users = 5 (owner is 1; create 4 more active staff -> 5)
    const createdIds: string[] = [];
    const firstStaffPhone = nextPhone();
    for (let i = 0; i < 4; i += 1) {
      const phone = i === 0 ? firstStaffPhone : nextPhone();
      const res = await apiJson<{ data: { id: string } }>('POST', '/api/v1/users', owner.accessToken, {
        displayName: `Staff ${i + 1}`,
        phone,
        password: 'StaffPass#2026',
        roleId: cashierRoleId,
      });
      expect(res.status).toBe(201);
      createdIds.push(res.json.data.id);
    }

    // 6th active user hits 403 PLAN_LIMIT_EXCEEDED
    const sixth = await apiJson<{ error: { code: string } }>('POST', '/api/v1/users', owner.accessToken, {
      displayName: 'Staff Six',
      phone: nextPhone(),
      password: 'StaffPass#2026',
      roleId: cashierRoleId,
    });
    expect(sixth.status).toBe(403);
    expect(sixth.json.error.code).toBe('PLAN_LIMIT_EXCEEDED');

    // Disable one staff -> frees slot -> duplicate phone still cleanly returns 409 without ghost DO rows
    const disabled = await apiJson('POST', `/api/v1/users/${createdIds[0]}/disabled`, owner.accessToken, {
      disabled: true,
      confirmPassword: owner.password,
    });
    expect(disabled.status).toBe(200);

    const dupPhone = await apiJson<{ error: { code: string } }>('POST', '/api/v1/users', owner.accessToken, {
      displayName: 'Duplicate Phone',
      phone: firstStaffPhone,
      password: 'StaffPass#2026',
      roleId: cashierRoleId,
    });
    expect(dupPhone.status).toBe(409);
    expect(dupPhone.json.error.code).toBe('PHONE_ALREADY_REGISTERED');

    // Replacement user succeeds (back to 5 active)
    const replacement = await apiJson('POST', '/api/v1/users', owner.accessToken, {
      displayName: 'Staff Replacement',
      phone: nextPhone(),
      password: 'StaffPass#2026',
      roleId: cashierRoleId,
    });
    expect(replacement.status).toBe(201);

    // Re-enabling disabled staff while at 5 active hits 403 PLAN_LIMIT_EXCEEDED
    const reEnableOverCap = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/users/${createdIds[0]}/disabled`,
      owner.accessToken,
      { disabled: false, confirmPassword: owner.password },
    );
    expect(reEnableOverCap.status).toBe(403);
    expect(reEnableOverCap.json.error.code).toBe('PLAN_LIMIT_EXCEEDED');

    // P1-3: Suspending subscription immediately blocks Phase 2A endpoints
    await workerEnv.CONTROL_DB.prepare("UPDATE subscriptions SET status = 'SUSPENDED' WHERE tenant_id = ?")
      .bind(owner.tenantId)
      .run();
    const suspendedRes = await apiJson<{ error: { code: string } }>('GET', '/api/v1/settings', owner.accessToken);
    expect(suspendedRes.status).toBe(403);
    expect(suspendedRes.json.error.code).toBe('SUBSCRIPTION_INACTIVE');
  });

  it('7. R2 logo overwrite/RBAC (P2-1), prototype-key & payload caps (P2-2/P2-3), step-up lockout & pre-check (P2-4), duplicate role name (P2-5), strict validation & audit trail', async () => {
    const owner = await signupOwner('Barishal Books');
    const rolesRes = await apiJson<{ data: { roles: Array<{ id: string; code: string }> } }>(
      'GET',
      '/api/v1/roles',
      owner.accessToken,
    );
    const cashierRoleId = rolesRes.json.data.roles.find((r) => r.code === 'cashier')!.id;

    // Create a Cashier to test RBAC on logo & pre-step-up permission order
    const cashierPhone = nextPhone();
    const cashier = await apiJson<{ data: { id: string } }>('POST', '/api/v1/users', owner.accessToken, {
      displayName: 'Book Cashier',
      phone: cashierPhone,
      password: 'CashierPass#2026',
      roleId: cashierRoleId,
    });
    expect(cashier.status).toBe(201);
    const cashierLogin = await apiJson<{ data: { accessToken: string } }>('POST', '/api/v1/auth/login', undefined, {
      identifier: cashierPhone,
      password: 'CashierPass#2026',
    });
    const cashierToken = cashierLogin.json.data.accessToken;

    // Minimal valid JPEG magic bytes (FF D8 FF E0)
    const VALID_JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    const VALID_JPEG_BASE64 = bytesToBase64(VALID_JPEG_BYTES);

    // Upload PNG then overwrite with JPEG: old R2 key must be cleaned up (only 1 object under tenant prefix)
    expect(
      (await apiJson('POST', '/api/v1/sales/invoice-logo', owner.accessToken, {
        mime: 'image/png',
        dataBase64: VALID_PNG_BASE64,
      })).status,
    ).toBe(200);

    expect(
      (await apiJson('POST', '/api/v1/sales/invoice-logo', owner.accessToken, {
        mime: 'image/jpeg',
        dataBase64: VALID_JPEG_BASE64,
      })).status,
    ).toBe(200);

    const r2ListAfterOverwrite = await workerEnv.MEDIA.list({ prefix: `tenants/${owner.tenantId}/invoice-logo/` });
    expect(r2ListAfterOverwrite.objects.length).toBe(1);

    const fetchedJpeg = await workerExports.default.fetch('https://hisabiq.local/api/v1/sales/invoice-logo', {
      method: 'GET',
      headers: { Authorization: `Bearer ${owner.accessToken}` },
    });
    expect(fetchedJpeg.status).toBe(200);
    expect(fetchedJpeg.headers.get('Content-Type')).toBe('image/jpeg');
    expect(new Uint8Array(await fetchedJpeg.arrayBuffer())).toEqual(VALID_JPEG_BYTES);

    // Cashier cannot overwrite or delete logo; logo remains intact
    expect(
      (await apiJson('POST', '/api/v1/sales/invoice-logo', cashierToken, {
        mime: 'image/png',
        dataBase64: VALID_PNG_BASE64,
      })).status,
    ).toBe(403);
    expect((await apiJson('DELETE', '/api/v1/sales/invoice-logo', cashierToken)).status).toBe(403);
    const stillThere = await workerEnv.MEDIA.list({ prefix: `tenants/${owner.tenantId}/invoice-logo/` });
    expect(stillThere.objects.length).toBe(1);

    // P2-2: Prototype key on PUT /invoice-settings returns 400 (never 500)
    const protoRes = await apiJson('PUT', '/api/v1/sales/invoice-settings', owner.accessToken, {
      toString: 1,
    });
    expect(protoRes.status).toBe(400);

    // P2-3: Oversized JSON body on ordinary route returns 413 PAYLOAD_TOO_LARGE
    const hugeBody = { businessName: 'A'.repeat(70_000), timezone: 'Asia/Dhaka' };
    const tooLarge = await apiJson<{ error: { code: string } }>(
      'PATCH',
      '/api/v1/settings/business',
      owner.accessToken,
      hugeBody,
    );
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.json.error.code).toBe('PAYLOAD_TOO_LARGE');

    // P3-4: Non-canonical base64 padding rejected
    const badB64 = await apiJson('POST', '/api/v1/sales/invoice-logo', owner.accessToken, {
      mime: 'image/png',
      dataBase64: `${VALID_PNG_BASE64}===`,
    });
    expect(badB64.status).toBe(400);

    // P3-1 & P3-2 & P2-5: Non-string email, empty role PATCH, and case-insensitive duplicate role name
    const badEmail = await apiJson('POST', '/api/v1/users', owner.accessToken, {
      displayName: 'Bad Email',
      phone: nextPhone(),
      password: 'ValidPass#2026',
      roleId: cashierRoleId,
      email: 12345,
    });
    expect(badEmail.status).toBe(400);

    const dupRoleName = await apiJson<{ error: { code: string } }>('POST', '/api/v1/roles', owner.accessToken, {
      name: '  oWnEr  ',
      permissions: ['sale.invoice.view'],
    });
    expect(dupRoleName.status).toBe(409);
    expect(dupRoleName.json.error.code).toBe('ROLE_NAME_TAKEN');

    const emptyPatch = await apiJson('PATCH', `/api/v1/roles/${cashierRoleId}`, owner.accessToken, {});
    expect(emptyPatch.status).toBe(400);

    // P2-4: Cashier calling /disabled fails with 403 FORBIDDEN BEFORE step-up check
    const cashierDisable = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/users/${owner.userId}/disabled`,
      cashierToken,
      { disabled: true, confirmPassword: 'wrong' },
    );
    expect(cashierDisable.status).toBe(403);
    expect(cashierDisable.json.error.code).toBe('FORBIDDEN');

    // P2-4: 5 wrong step-up passwords lock the caller with 429 ACCOUNT_LOCKED
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const res = await apiJson('POST', `/api/v1/users/${cashier.json.data.id}/disabled`, owner.accessToken, {
        disabled: true,
        confirmPassword: `WrongPass#${attempt}`,
      });
      expect(res.status).toBe(403);
    }
    const fifthAttempt = await apiJson<{ error: { code: string } }>(
      'POST',
      `/api/v1/users/${cashier.json.data.id}/disabled`,
      owner.accessToken,
      { disabled: true, confirmPassword: 'WrongPass#5' },
    );
    expect(fifthAttempt.status).toBe(429);
    expect(fifthAttempt.json.error.code).toBe('ACCOUNT_LOCKED');

    // Verify audit events were recorded in TenantDO
    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(owner.tenantId));
    const snap = await stub.getSnapshot(owner.tenantId);
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      expect(snap.data.auditEventsCount).toBeGreaterThanOrEqual(3);
    }
  });
});
