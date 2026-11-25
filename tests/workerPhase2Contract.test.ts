import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readTenantSettings,
  updateBusinessProfile,
  readTenantUsers,
  readTenantRoles,
  updateTenantUserDisplayName,
  setTenantUserDisabled,
} from '../src/integration/settings-team.ts';
import {
  readInvoiceSettings,
  updateServerInvoicePreference,
} from '../src/integration/invoice-settings.ts';
import {
  uploadServerInvoiceLogo,
  readServerInvoiceLogo,
  removeServerInvoiceLogo,
} from '../src/integration/invoice-logo.ts';
import { saveCashEnabled } from '../src/services/cashSessionApi.ts';
import {
  buildDefaultInvoiceSettings,
  buildSettingsCatalogue,
  SUPPORTED_TIMEZONES,
  buildPermissionCatalogue,
} from '../worker/src/domain/settingsCatalog.ts';

const USER_1 = '01ARZ3NDEKTSV4RRFFQ69G5F11';
const ROLE_OWNER = '01ARZ3NDEKTSV4RRFFQ69G5F22';
const ACCESS_TOKEN = 'header.payload.signature';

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
const VALID_PNG_B64 = Buffer.from(VALID_PNG_BYTES).toString('base64');

test('Worker Phase 2A DTO builders pass ALL existing strict frontend settings, team, roles, invoice, cash-toggle, and R2 logo decoders verbatim', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { location: { origin: 'https://app.hisabiq.test' } };

  let settingsPayload = {
    businessName: 'Dhaka Live Mart',
    timezone: 'Asia/Dhaka',
    supportedTimezones: [...SUPPORTED_TIMEZONES],
    catalogue: buildSettingsCatalogue(),
    values: { cash_session_enabled: 'off' },
  };
  let invoicePayload = buildDefaultInvoiceSettings('Dhaka Live Mart');
  let userPayload = {
    id: USER_1,
    username: '01711223344',
    displayName: 'Nusrat Owner',
    email: null as string | null,
    phone: '01711223344' as string | null,
    roleId: ROLE_OWNER,
    roleName: 'Owner',
    disabled: false,
    hasPassword: true,
  };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;

    if (url.endsWith('/api/v1/settings') && method === 'GET') {
      return new Response(JSON.stringify({ data: settingsPayload }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/api/v1/settings/business') && method === 'PATCH') {
      settingsPayload = { ...settingsPayload, businessName: body.businessName, timezone: body.timezone };
      return new Response(JSON.stringify({ data: settingsPayload }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/api/v1/settings/value') && method === 'POST') {
      settingsPayload = {
        ...settingsPayload,
        values: { ...settingsPayload.values, [body.key]: body.value },
      };
      return new Response(JSON.stringify({ data: settingsPayload }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/api/v1/users') && method === 'GET') {
      return new Response(JSON.stringify({
        data: {
          users: [userPayload],
          roles: [{ id: ROLE_OWNER, code: 'owner', name: 'Owner' }],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith(`/api/v1/users/${USER_1}`) && method === 'PATCH') {
      userPayload = { ...userPayload, displayName: body.displayName };
      return new Response(JSON.stringify({ data: userPayload }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith(`/api/v1/users/${USER_1}/disabled`) && method === 'POST') {
      userPayload = { ...userPayload, disabled: body.disabled };
      return new Response(JSON.stringify({ data: userPayload }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/api/v1/roles') && method === 'GET') {
      return new Response(JSON.stringify({
        data: {
          roles: [{
            id: ROLE_OWNER,
            code: 'owner',
            name: 'Owner',
            isSystem: true,
            locked: true,
            permissions: ['settings.setting.view', 'settings.setting.edit'],
            cashRefundPerReturnMinor: null,
            cashRefundPerDayMinor: null,
            userCount: 1,
          }],
          catalogue: buildPermissionCatalogue(),
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/api/v1/sales/invoice-settings') && method === 'GET') {
      return new Response(JSON.stringify({ data: invoicePayload }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/api/v1/sales/invoice-settings') && method === 'PUT') {
      invoicePayload = { ...invoicePayload, ...body };
      return new Response(JSON.stringify({ data: invoicePayload }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/api/v1/sales/invoice-logo') && method === 'POST') {
      invoicePayload = { ...invoicePayload, hasLogo: true };
      return new Response(JSON.stringify({ data: invoicePayload }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/api/v1/sales/invoice-logo') && method === 'GET') {
      return new Response(VALID_PNG_BYTES, {
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          'Content-Length': String(VALID_PNG_BYTES.byteLength),
          'Cache-Control': 'no-store',
        },
      });
    }
    if (url.endsWith('/api/v1/sales/invoice-logo') && method === 'DELETE') {
      invoicePayload = { ...invoicePayload, hasLogo: false };
      return new Response(JSON.stringify({ data: invoicePayload }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  }) as typeof fetch;

  try {
    const s1 = await readTenantSettings(ACCESS_TOKEN);
    assert.equal(s1.data.businessName, 'Dhaka Live Mart');
    const s2 = await updateBusinessProfile(ACCESS_TOKEN, s1.data, 'Dhaka Live Mart v2');
    assert.equal(s2.data.businessName, 'Dhaka Live Mart v2');
    const cash = await saveCashEnabled(ACCESS_TOKEN, true);
    assert.equal(cash.values.cash_session_enabled, 'on');

    const users = await readTenantUsers(ACCESS_TOKEN);
    assert.equal(users.data.users.length, 1);
    const renamed = await updateTenantUserDisplayName(ACCESS_TOKEN, users.data.users[0], 'Nusrat Renamed');
    assert.equal(renamed.data.displayName, 'Nusrat Renamed');
    const toggled = await setTenantUserDisabled(ACCESS_TOKEN, renamed.data, true, 'OwnerPass#2026');
    assert.equal(toggled.data.disabled, true);

    const roles = await readTenantRoles(ACCESS_TOKEN);
    assert.equal(roles.data.roles.length, 1);
    assert.ok(roles.data.catalogue.length > 10);

    const inv1 = await readInvoiceSettings(ACCESS_TOKEN);
    assert.equal(inv1.data.hasLogo, false);
    const inv2 = await updateServerInvoicePreference(ACCESS_TOKEN, inv1.data, 'language', 'BN');
    assert.equal(inv2.data.language, 'BN');

    const logoUp = await uploadServerInvoiceLogo(ACCESS_TOKEN, 'image/png', VALID_PNG_B64);
    assert.equal(logoUp.data.hasLogo, true);
    const logoBin = await readServerInvoiceLogo(ACCESS_TOKEN);
    assert.equal(logoBin.mime, 'image/png');
    assert.deepEqual(logoBin.bytes, VALID_PNG_BYTES);
    const logoDel = await removeServerInvoiceLogo(ACCESS_TOKEN);
    assert.equal(logoDel.data.hasLogo, false);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
  }
});
