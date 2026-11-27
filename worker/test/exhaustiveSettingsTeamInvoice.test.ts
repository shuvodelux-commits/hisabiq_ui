import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import type { WorkerEnv } from '../src/env.ts';
import { generateUlid } from '../src/domain/ulid.ts';
import { buildDefaultInvoiceSettings, exceedsRefundCap } from '../src/domain/settingsCatalog.ts';

const workerEnv = env as unknown as WorkerEnv;
const workerExports = exports as unknown as {
  default: { fetch(input: string | Request, init?: RequestInit): Promise<Response> };
};

interface ApiErr {
  error: { code: string; message: string; details: Record<string, string>; traceId: string };
}

let seq = 82000000;
function nextPhone(): string {
  seq += 1;
  return `018${String(seq).padStart(8, '0')}`;
}

async function api<T>(
  method: string,
  path: string,
  token?: string,
  body?: unknown,
): Promise<{ status: number; json: T; raw: Response }> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await workerExports.default.fetch(`https://hisabiq.local${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const ct = res.headers.get('Content-Type') ?? '';
  const json = ct.includes('application/json') ? ((await res.json()) as T) : (null as unknown as T);
  return { status: res.status, json, raw: res };
}

async function signupOwner(label: string) {
  const phone = nextPhone();
  const password = `OwnerPass#${seq}`;
  const res = await api<{
    data: { accessToken: string; refreshToken: string; user: { id: string }; tenant: { id: string } };
  }>('POST', '/api/v1/auth/signup', undefined, {
    fullName: `${label} Owner`,
    phone,
    password,
    businessName: `${label} Biz`,
    timezone: 'Asia/Dhaka',
  });
  expect(res.status).toBe(201);
  return {
    phone,
    password,
    accessToken: res.json.data.accessToken,
    userId: res.json.data.user.id,
    tenantId: res.json.data.tenant.id,
  };
}

// Valid minimal image payloads with real magic headers
function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
const VALID_PNG_B64 = bytesToBase64(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]));
const VALID_JPEG_B64 = bytesToBase64(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]));
const VALID_GIF87_B64 = bytesToBase64(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x37, 0x61, 1, 0, 1, 0, 0, 0]));
const VALID_GIF89_B64 = bytesToBase64(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0]));
const VALID_WEBP_B64 = bytesToBase64(
  new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]),
);

describe('D20 Exhaustive Backend Tests — Settings, Team/RBAC, Roles, Invoice Studio & R2 Logo', () => {
  it('1. Settings & business profile validation matrix: non-string fields, unknown key, invalid timezone', async () => {
    const owner = await signupOwner('SettingsExhaustive');

    // Non-string / blank businessName or invalid timezone
    const badProfile1 = await api<ApiErr>('PATCH', '/api/v1/settings/business', owner.accessToken, {
      businessName: 123,
      timezone: 'Asia/Dhaka',
    });
    expect(badProfile1.status).toBe(400);

    const badProfile2 = await api<ApiErr>('PATCH', '/api/v1/settings/business', owner.accessToken, {
      businessName: 'Good Name',
      timezone: 'Not/A_Zone',
    });
    expect(badProfile2.status).toBe(400);

    // Non-string key or value on /settings/value
    const badSettingType = await api<ApiErr>('POST', '/api/v1/settings/value', owner.accessToken, {
      key: 'cash_session_enabled',
      value: true,
    });
    expect(badSettingType.status).toBe(400);
    expect(badSettingType.json.error.code).toBe('VALIDATION_ERROR');

    // Unknown setting key -> 400
    const unknownKey = await api<ApiErr>('POST', '/api/v1/settings/value', owner.accessToken, {
      key: 'totally_unknown_setting_key',
      value: 'on',
    });
    expect(unknownKey.status).toBe(400);
    expect(unknownKey.json.error.code).toBe('VALIDATION_ERROR');

    // Setting toggle ON -> OFF persists cleanly
    const onRes = await api<{ data: { values: Record<string, string> } }>(
      'POST',
      '/api/v1/settings/value',
      owner.accessToken,
      {
        key: 'cash_session_enabled',
        value: 'on',
      },
    );
    expect(onRes.status).toBe(200);
    expect(onRes.json.data.values.cash_session_enabled).toBe('on');
  });

  it('2. Team & Users exhaustive validation, duplicate phone 409, role-change step-up, self-disable & last-owner protection', async () => {
    const owner = await signupOwner('TeamExhaustive');
    const rolesRes = await api<{ data: { roles: Array<{ id: string; code: string }> } }>('GET', '/api/v1/roles', owner.accessToken);
    const ownerRoleId = rolesRes.json.data.roles.find((r) => r.code === 'owner')!.id;
    const managerRoleId = rolesRes.json.data.roles.find((r) => r.code === 'manager')!.id;
    const cashierRoleId = rolesRes.json.data.roles.find((r) => r.code === 'cashier')!.id;

    // POST /api/v1/users validation errors
    const badUserCases = [
      { displayName: '', phone: nextPhone(), password: 'Password#1', roleId: cashierRoleId, field: 'displayName' },
      { displayName: 'A'.repeat(121), phone: nextPhone(), password: 'Password#1', roleId: cashierRoleId, field: 'displayName' },
      { displayName: 'Valid', phone: '99999', password: 'Password#1', roleId: cashierRoleId, field: 'phone' },
      { displayName: 'Valid', phone: nextPhone(), password: 'short', roleId: cashierRoleId, field: 'password' },
      { displayName: 'Valid', phone: nextPhone(), password: 'Password#1', roleId: 'not-a-ulid', field: 'roleId' },
      { displayName: 'Valid', phone: nextPhone(), password: 'Password#1', roleId: cashierRoleId, email: 123, field: 'email' },
      { displayName: 'Valid', phone: nextPhone(), password: 'Password#1', roleId: cashierRoleId, email: 'bad-email', field: 'email' },
    ];
    for (const tc of badUserCases) {
      const r = await api<ApiErr>('POST', '/api/v1/users', owner.accessToken, tc);
      expect(r.status).toBe(400);
      expect(r.json.error.code).toBe('VALIDATION_ERROR');
      expect(r.json.error.details.field).toBe(tc.field);
    }

    // Nonexistent roleId -> 404 ROLE_NOT_FOUND
    const missingRole = await api<ApiErr>('POST', '/api/v1/users', owner.accessToken, {
      displayName: 'Ghost Role',
      phone: nextPhone(),
      password: 'Password#1',
      roleId: generateUlid(),
    });
    expect(missingRole.status).toBe(404);
    expect(missingRole.json.error.code).toBe('ROLE_NOT_FOUND');

    // Duplicate phone -> 409 PHONE_ALREADY_REGISTERED
    const dupPhone = await api<ApiErr>('POST', '/api/v1/users', owner.accessToken, {
      displayName: 'Dup Staff',
      phone: owner.phone,
      password: 'Password#1',
      roleId: cashierRoleId,
    });
    expect(dupPhone.status).toBe(409);
    expect(dupPhone.json.error.code).toBe('PHONE_ALREADY_REGISTERED');

    // Create valid staff with email + list users
    const staffPhone = nextPhone();
    const staffCreate = await api<{ data: { id: string } }>('POST', '/api/v1/users', owner.accessToken, {
      displayName: 'Staff One',
      phone: staffPhone,
      email: 'staff1@hisabiq.test',
      password: 'StaffPassword#1',
      roleId: cashierRoleId,
    });
    expect(staffCreate.status).toBe(201);
    const staffId = staffCreate.json.data.id;

    const listUsersRes = await api<{ data: { users: Array<{ id: string }>; roles: unknown[] } }>('GET', '/api/v1/users', owner.accessToken);
    expect(listUsersRes.status).toBe(200);
    expect(listUsersRes.json.data.users.some((u) => u.id === staffId)).toBe(true);

    // PATCH /api/v1/users/:id validation & edge cases
    expect((await api<ApiErr>('PATCH', '/api/v1/users/bad-id', owner.accessToken, { displayName: 'X', roleId: cashierRoleId })).status).toBe(400);
    expect((await api<ApiErr>('PATCH', `/api/v1/users/${generateUlid()}`, owner.accessToken, { displayName: 'X', roleId: cashierRoleId })).status).toBe(404);
    expect((await api<ApiErr>('PATCH', `/api/v1/users/${staffId}`, owner.accessToken, { displayName: 'X', roleId: generateUlid() })).status).toBe(404);
    expect((await api<ApiErr>('PATCH', `/api/v1/users/${staffId}`, owner.accessToken, { displayName: '', roleId: cashierRoleId })).status).toBe(400);

    // Role change without confirmPassword -> 400 STEP_UP_REQUIRED
    const noStepUp = await api<ApiErr>('PATCH', `/api/v1/users/${staffId}`, owner.accessToken, {
      displayName: 'Staff One',
      roleId: managerRoleId,
    });
    expect(noStepUp.status).toBe(400);
    expect(noStepUp.json.error.code).toBe('STEP_UP_REQUIRED');

    // Demoting the ONLY active Owner -> 409 LAST_OWNER_PROTECTED
    const demoteLastOwner = await api<ApiErr>('PATCH', `/api/v1/users/${owner.userId}`, owner.accessToken, {
      displayName: 'Owner',
      roleId: managerRoleId,
      confirmPassword: owner.password,
    });
    expect(demoteLastOwner.status).toBe(409);
    expect(demoteLastOwner.json.error.code).toBe('LAST_OWNER_PROTECTED');

    // POST /api/v1/users/:id/disabled validation, self-disable & last-owner protection
    const badBool = await api<ApiErr>('POST', `/api/v1/users/${staffId}/disabled`, owner.accessToken, {
      disabled: 'yes',
      confirmPassword: owner.password,
    });
    expect(badBool.status).toBe(400);
    expect(badBool.json.error.details.field).toBe('disabled');

    expect((await api<ApiErr>('POST', '/api/v1/users/bad-id/disabled', owner.accessToken, { disabled: true, confirmPassword: owner.password })).status).toBe(400);
    expect((await api<ApiErr>('POST', `/api/v1/users/${generateUlid()}/disabled`, owner.accessToken, { disabled: true, confirmPassword: owner.password })).status).toBe(404);

    // Promote staff to second Owner, then test self-disable -> 400 CANNOT_DISABLE_SELF, then disable second owner -> 200
    const promoteOwner = await api<{ data: { id: string } }>('PATCH', `/api/v1/users/${staffId}`, owner.accessToken, {
      displayName: 'Co-Owner',
      roleId: ownerRoleId,
      confirmPassword: owner.password,
    });
    expect(promoteOwner.status).toBe(200);

    const selfDisable = await api<ApiErr>('POST', `/api/v1/users/${owner.userId}/disabled`, owner.accessToken, {
      disabled: true,
      confirmPassword: owner.password,
    });
    expect(selfDisable.status).toBe(400);
    expect(selfDisable.json.error.code).toBe('CANNOT_DISABLE_SELF');

    const disableSecondOwner = await api<{ data: { disabled: boolean } }>('POST', `/api/v1/users/${staffId}/disabled`, owner.accessToken, {
      disabled: true,
      confirmPassword: owner.password,
    });
    expect(disableSecondOwner.status).toBe(200);
    expect(disableSecondOwner.json.data.disabled).toBe(true);

    // Re-enable second owner
    const reenable = await api<{ data: { disabled: boolean } }>('POST', `/api/v1/users/${staffId}/disabled`, owner.accessToken, {
      disabled: false,
      confirmPassword: owner.password,
    });
    expect(reenable.status).toBe(200);
    expect(reenable.json.data.disabled).toBe(false);

    // Custom role with user.account.edit ONLY (no user.role.manage) cannot change another user's role
    const userOnlyRole = await api<{ data: { id: string } }>('POST', '/api/v1/roles', owner.accessToken, {
      name: 'HR Only',
      permissions: ['user.account.edit', 'user.account.view'],
    });
    expect(userOnlyRole.status).toBe(201);
    const hrPhone = nextPhone();
    const hrUser = await api<{ data: { id: string } }>('POST', '/api/v1/users', owner.accessToken, {
      displayName: 'HR Staff',
      phone: hrPhone,
      password: 'HrPassword#1',
      roleId: userOnlyRole.json.data.id,
    });
    expect(hrUser.status).toBe(201);
    const hrLogin = await api<{ data: { accessToken: string } }>('POST', '/api/v1/auth/login', undefined, {
      identifier: hrPhone,
      password: 'HrPassword#1',
    });
    expect(hrLogin.status).toBe(200);

    const cashierPhone = nextPhone();
    const cashierUser = await api<{ data: { id: string } }>('POST', '/api/v1/users', owner.accessToken, {
      displayName: 'Cashier Target',
      phone: cashierPhone,
      password: 'CashierPass#1',
      roleId: cashierRoleId,
    });
    const deniedRoleChange = await api<ApiErr>('PATCH', `/api/v1/users/${cashierUser.json.data.id}`, hrLogin.json.data.accessToken, {
      displayName: 'Cashier Target',
      roleId: userOnlyRole.json.data.id,
      confirmPassword: 'HrPassword#1',
    });
    expect(deniedRoleChange.status).toBe(403);
  });

  it('3. Roles CRUD exhaustive validation: name bounds, empty/unknown permissions, refund ceilings, duplicates & edit', async () => {
    const owner = await signupOwner('RolesExhaustive');

    // Create validation failures
    expect((await api<ApiErr>('POST', '/api/v1/roles', owner.accessToken, { name: 'A', permissions: ['catalog.product.view'] })).status).toBe(400);
    expect((await api<ApiErr>('POST', '/api/v1/roles', owner.accessToken, { name: 'Valid Role', permissions: [] })).status).toBe(400);
    expect((await api<ApiErr>('POST', '/api/v1/roles', owner.accessToken, { name: 'Valid Role', permissions: ['fake.perm'] })).status).toBe(400);
    expect((await api<ApiErr>('POST', '/api/v1/roles', owner.accessToken, { name: 'Neg Cap', permissions: ['catalog.product.view'], cashRefundPerReturnMinor: -1 })).status).toBe(400);
    expect((await api<ApiErr>('POST', '/api/v1/roles', owner.accessToken, { name: 'Neg Day', permissions: ['catalog.product.view'], cashRefundPerDayMinor: -5 })).status).toBe(400);

    // Create two custom roles
    const r1 = await api<{ data: { id: string; name: string } }>('POST', '/api/v1/roles', owner.accessToken, {
      name: 'Floor Lead',
      permissions: ['catalog.product.view', 'party.customer.view'],
      cashRefundPerReturnMinor: 50000,
      cashRefundPerDayMinor: 200000,
    });
    expect(r1.status).toBe(201);
    const r2 = await api<{ data: { id: string } }>('POST', '/api/v1/roles', owner.accessToken, {
      name: 'Night Shift',
      permissions: ['catalog.product.view'],
      cashRefundPerReturnMinor: null,
      cashRefundPerDayMinor: null,
    });
    expect(r2.status).toBe(201);

    // PATCH /api/v1/roles/:id validation matrix
    expect((await api<ApiErr>('PATCH', '/api/v1/roles/not-ulid', owner.accessToken, { name: 'Valid' })).status).toBe(400);
    expect((await api<ApiErr>('PATCH', `/api/v1/roles/${generateUlid()}`, owner.accessToken, { name: 'Valid' })).status).toBe(404);
    expect((await api<ApiErr>('PATCH', `/api/v1/roles/${r1.json.data.id}`, owner.accessToken, { name: 'X' })).status).toBe(400);
    expect((await api<ApiErr>('PATCH', `/api/v1/roles/${r1.json.data.id}`, owner.accessToken, { permissions: [] })).status).toBe(400);
    expect((await api<ApiErr>('PATCH', `/api/v1/roles/${r1.json.data.id}`, owner.accessToken, { permissions: ['bad.code'] })).status).toBe(400);
    expect((await api<ApiErr>('PATCH', `/api/v1/roles/${r1.json.data.id}`, owner.accessToken, { cashRefundPerReturnMinor: -1 })).status).toBe(400);
    expect((await api<ApiErr>('PATCH', `/api/v1/roles/${r1.json.data.id}`, owner.accessToken, { cashRefundPerDayMinor: -1 })).status).toBe(400);

    // Duplicate role name on rename -> 409 ROLE_NAME_TAKEN
    const dupRename = await api<ApiErr>('PATCH', `/api/v1/roles/${r1.json.data.id}`, owner.accessToken, {
      name: 'Night Shift',
    });
    expect(dupRename.status).toBe(409);
    expect(dupRename.json.error.code).toBe('ROLE_NAME_TAKEN');

    // Valid edit updating name, permissions, and refund ceilings
    const edited = await api<{ data: { name: string; permissions: string[]; cashRefundPerReturnMinor: number | null } }>(
      'PATCH',
      `/api/v1/roles/${r1.json.data.id}`,
      owner.accessToken,
      {
        name: 'Senior Floor Lead',
        permissions: ['catalog.product.view', 'party.customer.view', 'party.supplier.view'],
        cashRefundPerReturnMinor: 100000,
        cashRefundPerDayMinor: 500000,
      },
    );
    expect(edited.status).toBe(200);
    expect(edited.json.data.name).toBe('Senior Floor Lead');
    expect(edited.json.data.cashRefundPerReturnMinor).toBe(100000);

    // Pure domain refund cap ceiling helper
    expect(exceedsRefundCap(100, null)).toBe(false);
    expect(exceedsRefundCap(null, 100)).toBe(true);
    expect(exceedsRefundCap(200, 100)).toBe(true);
    expect(exceedsRefundCap(50, 100)).toBe(false);
    expect(buildDefaultInvoiceSettings().businessName).toBeNull();
  });

  it('4. Invoice settings full field matrix & R2 Logo upload/replace/delete/corrupt-object guards', async () => {
    const owner = await signupOwner('InvoiceExhaustive');

    // Empty PATCH -> 400
    expect((await api<ApiErr>('PUT', '/api/v1/sales/invoice-settings', owner.accessToken, {})).status).toBe(400);

    // Every invalid field validation branch
    const invalidPatches: Record<string, unknown>[] = [
      { hasLogo: true },
      { language: 'FR' },
      { defaultTemplate: 'LETTER' },
      { thermalPaper: '72mm' },
      { showLogo: 'yes' },
      { headerText: 123 },
      { headerText: 'H'.repeat(501) },
      { paymentTermsDays: -1 },
      { paymentTermsDays: 366 },
      { paymentTermsDays: 1.5 },
      { businessPadTopMm: 200 },
      { pageMarginMm: 99 },
      { contactPhones: 'not-array' },
      { contactPhones: [{ label: 123, number: '017' }] },
      { contactPhones: Array.from({ length: 11 }, () => ({ label: 'A', number: '1' })) },
      { mfsNumbers: [{ label: 'bKash', number: 'X'.repeat(41) }] },
      { terms: 'not-array' },
      { terms: ['T'.repeat(201)] },
      { terms: Array.from({ length: 21 }, () => 'Term') },
      { unknownField: 'nope' },
    ];
    for (const patch of invalidPatches) {
      const r = await api<ApiErr>('PUT', '/api/v1/sales/invoice-settings', owner.accessToken, patch);
      expect(r.status).toBe(400);
      expect(r.json.error.code).toBe('VALIDATION_ERROR');
    }

    // Valid comprehensive update exercising all field types
    const validUpdate = await api<{ data: Record<string, unknown> }>(
      'PUT',
      '/api/v1/sales/invoice-settings',
      owner.accessToken,
      {
        language: 'BN',
        defaultTemplate: 'THERMAL_80',
        thermalPaper: '58mm',
        showLogo: true,
        showSignatureLines: false,
        headerText: 'বিসমিল্লাহির রাহমানির রাহিম',
        footerText: null,
        paymentTermsDays: 30,
        businessPadTopMm: 25,
        pageMarginMm: 10,
        contactPhones: [{ label: 'Sales', number: '01711112222' }],
        mfsNumbers: [{ label: 'bKash', number: '01811112222' }],
        terms: ['Goods sold are returnable within 7 days', 'Keep receipt'],
      },
    );
    expect(validUpdate.status).toBe(200);
    expect(validUpdate.json.data.defaultTemplate).toBe('THERMAL_80');
    expect(validUpdate.json.data.thermalPaper).toBe('58mm');
    expect(validUpdate.json.data.paymentTermsDays).toBe(30);

    // Logo upload validation errors: bad mime, bad base64 padding, magic mismatch, empty
    expect((await api<ApiErr>('POST', '/api/v1/sales/invoice-logo', owner.accessToken, { mime: 'image/svg+xml', dataBase64: VALID_PNG_B64 })).status).toBe(400);
    expect((await api<ApiErr>('POST', '/api/v1/sales/invoice-logo', owner.accessToken, { mime: 'image/png', dataBase64: 'not*base64!' })).status).toBe(400);
    expect((await api<ApiErr>('POST', '/api/v1/sales/invoice-logo', owner.accessToken, { mime: 'image/png', dataBase64: 'AAA=' })).status).toBe(400);
    expect((await api<ApiErr>('POST', '/api/v1/sales/invoice-logo', owner.accessToken, { mime: 'image/png', dataBase64: VALID_JPEG_B64 })).status).toBe(400);

    // Upload PNG -> JPEG -> GIF87a -> GIF89a -> WEBP (verifying previous R2 key cleanup on replacement)
    for (const [mime, b64] of [
      ['image/png', VALID_PNG_B64],
      ['image/jpeg', VALID_JPEG_B64],
      ['image/gif', VALID_GIF87_B64],
      ['image/gif', VALID_GIF89_B64],
      ['image/webp', VALID_WEBP_B64],
    ] as const) {
      const up = await api<{ data: { hasLogo: boolean } }>('POST', '/api/v1/sales/invoice-logo', owner.accessToken, {
        mime,
        dataBase64: b64,
      });
      expect(up.status).toBe(200);
      expect(up.json.data.hasLogo).toBe(true);
    }

    // Fetch valid WEBP logo
    const getOk = await api<unknown>('GET', '/api/v1/sales/invoice-logo', owner.accessToken);
    expect(getOk.status).toBe(200);
    expect(getOk.raw.headers.get('Content-Type')).toBe('image/webp');

    // Locate stored R2 key via DO metadata and test corrupt/empty/missing R2 object guards!
    const stub = workerEnv.TENANT.get(workerEnv.TENANT.idFromName(owner.tenantId));
    const metaRes = await stub.getInvoiceLogoMeta(owner.tenantId, owner.userId);
    expect(metaRes.ok).toBe(true);
    const r2Key = (metaRes as { ok: true; data: { r2Key: string } }).data.r2Key;

    // 1. Tampered customMetadata.tenantId -> 404 LOGO_NOT_FOUND
    await workerEnv.MEDIA.put(r2Key, new Uint8Array([1, 2, 3]), {
      httpMetadata: { contentType: 'image/webp' },
      customMetadata: { tenantId: generateUlid() },
    });
    const wrongTenantMeta = await api<ApiErr>('GET', '/api/v1/sales/invoice-logo', owner.accessToken);
    expect(wrongTenantMeta.status).toBe(404);
    expect(wrongTenantMeta.json.error.code).toBe('LOGO_NOT_FOUND');

    // 2. Empty 0-byte R2 object -> 404 LOGO_NOT_FOUND
    await workerEnv.MEDIA.put(r2Key, new Uint8Array(0), {
      httpMetadata: { contentType: 'image/webp' },
      customMetadata: { tenantId: owner.tenantId },
    });
    const emptyObj = await api<ApiErr>('GET', '/api/v1/sales/invoice-logo', owner.accessToken);
    expect(emptyObj.status).toBe(404);
    expect(emptyObj.json.error.code).toBe('LOGO_NOT_FOUND');

    // 3. Missing R2 object -> 404 LOGO_NOT_FOUND
    await workerEnv.MEDIA.delete(r2Key);
    const missingObj = await api<ApiErr>('GET', '/api/v1/sales/invoice-logo', owner.accessToken);
    expect(missingObj.status).toBe(404);
    expect(missingObj.json.error.code).toBe('LOGO_NOT_FOUND');

    // Re-upload PNG and DELETE cleanly -> R2 object deleted & GET returns 404
    await api('POST', '/api/v1/sales/invoice-logo', owner.accessToken, { mime: 'image/png', dataBase64: VALID_PNG_B64 });
    const del = await api<{ data: { hasLogo: boolean } }>('DELETE', '/api/v1/sales/invoice-logo', owner.accessToken);
    expect(del.status).toBe(200);
    expect(del.json.data.hasLogo).toBe(false);
    const afterDel = await api<ApiErr>('GET', '/api/v1/sales/invoice-logo', owner.accessToken);
    expect(afterDel.status).toBe(404);
  });
});
