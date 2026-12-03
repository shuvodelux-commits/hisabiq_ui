'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { existsSync, mkdtempSync, readdirSync, rmSync } = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');

function allocatePort() {
  if (process.env.PHASE8C2_E2E_PORT) return Promise.resolve(Number(process.env.PHASE8C2_E2E_PORT));
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 8803;
      srv.close(() => resolve(port));
    });
  });
}

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_EXECUTABLE_PATH) return process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  try {
    if (existsSync(chromium.executablePath())) return undefined;
  } catch {
    // fall through
  }
  const roots = [process.env.PLAYWRIGHT_BROWSERS_PATH, '/opt/ms-playwright'].filter(Boolean);
  for (const dir of roots) {
    if (!existsSync(dir)) continue;
    const shellEntries = readdirSync(dir)
      .filter((name) => name.startsWith('chromium_headless_shell-'))
      .sort()
      .reverse();
    for (const entry of shellEntries) {
      const candidate = path.join(dir, entry, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
      if (existsSync(candidate)) return candidate;
    }
    const entries = readdirSync(dir)
      .filter((name) => name.startsWith('chromium-'))
      .sort()
      .reverse();
    for (const entry of entries) {
      const candidate = path.join(dir, entry, 'chrome-linux64', 'chrome');
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function generateUlid() {
  const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let t = Date.now();
  let timePart = '';
  for (let i = 0; i < 10; i += 1) {
    timePart = CROCKFORD[t % 32] + timePart;
    t = Math.floor(t / 32);
  }
  let randPart = '';
  for (let i = 0; i < 16; i += 1) {
    randPart += CROCKFORD[Math.floor(Math.random() * 32)];
  }
  return timePart + randPart;
}

async function waitForHealth(url, timeoutMs = 45_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const [health, root] = await Promise.all([fetch(`${url}/api/v1/health`), fetch(`${url}/`)]);
      if (health.ok && root.ok) return;
    } catch {
      // booting
    }
    await sleep(300);
  }
  throw new Error(`Timed out waiting for wrangler dev health + assets at ${url}`);
}

function runSync(cmd, args, env) {
  execFileSync(cmd, args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: 'inherit',
  });
}

async function apiJson(baseUrl, method, apiPath, token, body, extraHeaders = {}) {
  const headers = {
    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extraHeaders,
  };
  const res = await fetch(`${baseUrl}${apiPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function main() {
  const port = await allocatePort();
  const BASE_URL = `http://127.0.0.1:${port}`;
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'hisabiq-phase8c2-e2e-'));
  const buildDir = path.join(tmpDir, 'dist');
  const persistDir = path.join(tmpDir, 'wrangler-state');
  let wranglerProc = null;
  let browser = null;

  try {
    const assetsDir = process.env.PHASE8C2_E2E_ASSETS_DIR || buildDir;
    if (!process.env.PHASE8C2_E2E_ASSETS_DIR) {
      console.log('[phase8c2-e2e] 1. Building connected bundle into disposable dir...');
      runSync('npx', ['vite', 'build', '--outDir', buildDir, '--emptyOutDir'], {
        VITE_HISABIQ_INTEGRATION_MODE: 'connected',
      });
    }

    console.log('[phase8c2-e2e] 2. Applying local Control D1 migrations...');
    runSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'CONTROL_DB', '--local', '--persist-to', persistDir]);

    console.log(`[phase8c2-e2e] 3. Starting wrangler dev on ${BASE_URL}...`);
    wranglerProc = spawn(
      'npx',
      [
        'wrangler',
        'dev',
        '--ip',
        '127.0.0.1',
        '--port',
        String(port),
        '--local',
        '--persist-to',
        persistDir,
        '--assets',
        assetsDir,
        '--var',
        'JWT_SECRET:phase8c2-e2e-jwt-secret-min-32-bytes-length-2026',
        '--var',
        'PBKDF2_ITERATIONS:10001',
      ],
      { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], detached: true },
    );
    wranglerProc.stderr.on('data', (chunk) => {
      const msg = String(chunk);
      if (msg.includes('ERROR') || msg.includes('Error')) process.stderr.write(msg);
    });

    await waitForHealth(BASE_URL);
    console.log('[phase8c2-e2e] 4. Wrangler dev healthy! Seeding Shop Owner + Recycle Bin + POS catalog...');

    const OWNER_PHONE = '01789980001';
    const OWNER_PASS = 'OwnerPassword#2026!';
    const signup = await apiJson(BASE_URL, 'POST', '/api/v1/auth/signup', null, {
      phone: OWNER_PHONE,
      password: OWNER_PASS,
      fullName: 'Meghna Owner',
      businessName: 'Meghna Offline Store',
    });
    assert.equal(signup.status, 201, `Signup failed: ${JSON.stringify(signup.json)}`);
    const ownerToken = signup.json.data.accessToken;

    // Seed unit, product, stock = 10, two customers (one archived to Recycle Bin), and two deleted sale drafts
    const catRes = await apiJson(BASE_URL, 'GET', '/api/v1/catalog', ownerToken);
    assert.equal(catRes.status, 200);
    const unitId = catRes.json.data.units[0].id;

    const prod = await apiJson(BASE_URL, 'POST', '/api/v1/products/rich', ownerToken, {
      name: 'Miniket Rice 5kg',
      nameBn: 'মিনিকেট চাল ৫কেজি',
      productType: 'STANDARD',
      sku: 'RICE-8C2-001',
      barcode: null,
      description: null,
      baseUnitId: unitId,
      brandId: null,
      categoryId: null,
      sellingPriceMinor: 50000,
      purchasePriceMinor: 42000,
      minStockQty: 2,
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
    });
    assert.equal(prod.status, 201, `Product create failed: ${JSON.stringify(prod.json)}`);
    const productId = prod.json.data.id;

    const adj = await apiJson(
      BASE_URL,
      'POST',
      '/api/v1/inventory/adjustments',
      ownerToken,
      { productId, qtyDelta: 10_000, reason: 'RECOUNT', note: 'Initial shelf stock' },
      { 'Idempotency-Key': generateUlid() },
    );
    assert.equal(adj.status, 201, `Adjustment failed: ${JSON.stringify(adj.json)}`);

    const cust = await apiJson(
      BASE_URL,
      'POST',
      '/api/v2/parties',
      ownerToken,
      {
        selectedRole: 'CUSTOMER',
        roles: ['CUSTOMER'],
        name: 'Rahim Traders',
        phone: '01799118822',
        address: null,
        guardianName: null,
        nid: null,
        email: null,
        notes: null,
        customerGroupId: null,
        creditLimitMinor: 500_000,
      },
      { 'Idempotency-Key': generateUlid() },
    );
    assert.equal(cust.status, 201, `Customer create failed: ${JSON.stringify(cust.json)}`);

    const oldCust = await apiJson(
      BASE_URL,
      'POST',
      '/api/v2/parties',
      ownerToken,
      {
        selectedRole: 'CUSTOMER',
        roles: ['CUSTOMER'],
        name: 'Old Buyer Account',
        phone: '01799118833',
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
    assert.equal(oldCust.status, 201);
    const archCust = await apiJson(BASE_URL, 'POST', '/api/v1/recycle-bin/archive', ownerToken, {
      entityKind: 'PARTY',
      sourceId: oldCust.json.data.id,
      reason: 'Dormant account',
    });
    assert.equal(archCust.status, 201);

    for (const label of ['Hold Order Alpha', 'Hold Order Beta']) {
      const draft = await apiJson(
        BASE_URL,
        'POST',
        '/api/v1/sales/drafts',
        ownerToken,
        { label, customerName: 'Rahim Traders', itemCount: 1, grandTotalMinor: 50000, cart: { lines: [] } },
        { 'Idempotency-Key': generateUlid() },
      );
      assert.equal(draft.status, 201);
      const del = await apiJson(BASE_URL, 'DELETE', `/api/v1/sales/drafts/${draft.json.data.id}`, ownerToken);
      assert.equal(del.status, 200);
    }

    console.log('[phase8c2-e2e] 5. Launching Chromium and signing in as Shop Owner...');
    const executablePath = resolveChromiumExecutable();
    browser = await chromium.launch({
      headless: true,
      args: ['--disable-dev-shm-usage', '--disable-gpu', '--no-sandbox'],
      ...(executablePath ? { executablePath } : {}),
    });
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, reducedMotion: 'reduce' });
    const page = await context.newPage();

    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(`${BASE_URL}/#/login`, { waitUntil: 'domcontentloaded' });
    await page.locator('input').first().waitFor({ state: 'visible', timeout: 15_000 });
    await page.locator('input').first().fill(OWNER_PHONE);
    await page.locator('input[type="password"]').first().fill(OWNER_PASS);
    await page.locator('button[type="submit"]').first().click();
    await page.waitForURL('**/#/app/dashboard', { timeout: 20_000 });

    // ==================== SCENARIO 1: Connected Recycle Bin UI ====================
    console.log('[phase8c2-e2e] 6. Testing Connected Recycle Bin (/app/recycle-bin)...');
    await page.goto(`${BASE_URL}/#/app/recycle-bin`, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-connected-recycle-bin]').waitFor({ state: 'visible', timeout: 15_000 });
    await page.locator('text=Hold Order Alpha').waitFor({ state: 'visible', timeout: 15_000 });
    assert.equal(await page.locator('[data-recycle-count-deleted]').innerText(), '3');

    // Open Details dialog on Hold Order Alpha
    const alphaRow = page.locator('[data-recycle-row]', { hasText: 'Hold Order Alpha' });
    await alphaRow.getByRole('button', { name: /Details/i }).click();
    await page.getByRole('dialog').waitFor({ state: 'visible' });
    await page.getByRole('dialog').getByRole('button', { name: /Close/i }).first().click();

    // Restore Hold Order Alpha and verify reload persistence
    await alphaRow.getByRole('button', { name: /Restore/i }).click();
    await page.locator('[role="status"]', { hasText: /Restored "Hold Order Alpha"/i }).waitFor({ state: 'visible', timeout: 15_000 });
    assert.equal(await page.locator('[data-recycle-count-deleted]').innerText(), '2');
    assert.equal(await page.locator('[data-recycle-count-restored]').innerText(), '1');

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('[data-connected-recycle-bin]').waitFor({ state: 'visible', timeout: 15_000 });
    await page.locator('text=Hold Order Beta').waitFor({ state: 'visible', timeout: 15_000 });
    assert.equal(await page.locator('[data-recycle-count-deleted]').innerText(), '2');
    assert.equal(await page.locator('[data-recycle-count-restored]').innerText(), '1');

    // Permanently delete Hold Order Beta via Owner label confirmation
    const betaRow = page.locator('[data-recycle-row]', { hasText: 'Hold Order Beta' });
    await betaRow.getByRole('button', { name: /Delete permanently/i }).click();
    const purgeDialog = page.getByRole('dialog');
    await purgeDialog.waitFor({ state: 'visible' });
    const confirmPurgeBtn = purgeDialog.getByRole('button', { name: /Delete permanently/i });
    assert.equal(await confirmPurgeBtn.isDisabled(), true, 'Permanent delete button must stay disabled until label matches');
    await purgeDialog.getByLabel(/Confirmation text/i).fill('Hold Order Beta');
    assert.equal(await confirmPurgeBtn.isDisabled(), false);
    await confirmPurgeBtn.click();
    await page.locator('[role="status"]', { hasText: /Permanently deleted "Hold Order Beta"/i }).waitFor({ state: 'visible', timeout: 15_000 });
    assert.equal(await page.locator('[data-recycle-count-purged]').innerText(), '1');

    // ==================== SCENARIO 2: Single-Writer Offline Device + IndexedDB + Sync Replay ====================
    console.log('[phase8c2-e2e] 7. Testing Single-Writer Offline Device, IndexedDB Snapshot & Sync Replay (/app/settings/offline)...');
    await page.goto(`${BASE_URL}/#/app/settings/offline`, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-connected-offline-workspace]').waitFor({ state: 'visible', timeout: 15_000 });

    await page.getByLabel(/Device name/i).fill('Counter POS #1');
    await page.getByRole('button', { name: /Register this device/i }).click();
    await page.locator('[role="status"]', { hasText: /Registered "Counter POS #1"/i }).waitFor({ state: 'visible', timeout: 15_000 });

    await page.getByRole('button', { name: /Approve this device/i }).click();
    await page.locator('[role="status"]', { hasText: /Approved "Counter POS #1"/i }).waitFor({ state: 'visible', timeout: 15_000 });

    // Download POS Snapshot into real browser IndexedDB
    await page.getByRole('button', { name: /Download POS snapshot/i }).click();
    await page.locator('[role="status"]', { hasText: /Saved POS snapshot to IndexedDB/i }).waitFor({ state: 'visible', timeout: 15_000 });
    assert.equal(await page.locator('[data-offline-cached-products]').innerText(), '1');

    // Queue an offline sale (qty = 2) into IndexedDB and verify persistence across full page reload
    await page.getByRole('spinbutton', { name: 'Offline sale quantity' }).fill('2');
    await page.getByRole('button', { name: /Queue sale/i }).click();
    await page.locator('[role="status"]', { hasText: /Queued offline sale/i }).waitFor({ state: 'visible', timeout: 15_000 });
    assert.equal(await page.locator('[data-offline-pending-count]').innerText(), '1');

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('[data-connected-offline-workspace]').waitFor({ state: 'visible', timeout: 15_000 });
    await page.locator('[data-outbox-row]').first().waitFor({ state: 'visible', timeout: 15_000 });
    assert.equal(await page.locator('[data-offline-pending-count]').innerText(), '1', 'IndexedDB queued op must survive page reload');

    // Sync now -> authoritative server replay posts a real OFFLINE invoice!
    await page.getByRole('button', { name: /Sync now/i }).click();
    await page.locator('[role="status"]', { hasText: /1 applied/i }).waitFor({ state: 'visible', timeout: 15_000 });
    assert.equal(await page.locator('[data-offline-pending-count]').innerText(), '0');

    const salesRes = await apiJson(BASE_URL, 'GET', '/api/v1/sales', ownerToken);
    assert.equal(salesRes.status, 200);
    assert.ok(salesRes.json.items.length >= 1, 'Expected synced offline sale to exist in server /api/v1/sales');

    // ==================== SCENARIO 3: Typed Conflict Resolution (Patch & Retry) + Step-Up Force Revoke ====================
    console.log('[phase8c2-e2e] 8. Testing Typed Sync Conflict Resolution & Owner Step-Up Force Revoke...');
    await page.getByRole('spinbutton', { name: 'Offline sale quantity' }).fill('50');
    await page.getByRole('button', { name: /Queue sale/i }).click();
    await page.locator('[role="status"]', { hasText: /Queued offline sale/i }).waitFor({ state: 'visible', timeout: 15_000 });

    await page.getByRole('button', { name: /Sync now/i }).click();
    await page.locator('[role="status"]', { hasText: /1 conflict/i }).waitFor({ state: 'visible', timeout: 15_000 });
    assert.equal(await page.locator('[data-offline-open-conflicts]').innerText(), '1');

    const conflictRow = page.locator('[data-sync-conflict-row]', { hasText: 'INSUFFICIENT_STOCK' });
    await conflictRow.waitFor({ state: 'visible', timeout: 15_000 });
    await conflictRow.getByRole('button', { name: /Patch & retry/i }).click();

    const patchDialog = page.getByRole('dialog');
    await patchDialog.waitFor({ state: 'visible' });
    const rawPatch = await patchDialog.getByLabel(/Conflict patch JSON/i).inputValue();
    const parsedPatch = JSON.parse(rawPatch);
    parsedPatch.lines[0].qtyMilli = 2000;
    parsedPatch.payments[0].amountMinor = 100000;
    parsedPatch.applyRounding = false;
    await patchDialog.getByLabel(/Conflict patch JSON/i).fill(JSON.stringify(parsedPatch, null, 2));
    await patchDialog.getByRole('button', { name: /Apply patch & post/i }).click();
    await page.locator('[role="status"]', { hasText: /Patched & posted as/i }).waitFor({ state: 'visible', timeout: 15_000 });
    assert.equal(await page.locator('[data-offline-open-conflicts]').innerText(), '0');

    // Owner Step-Up Force Revoke
    const devRow = page.locator('[data-offline-device-row]', { hasText: 'Counter POS #1' });
    await devRow.getByRole('button', { name: /Force revoke/i }).click();
    const revokeDialog = page.getByRole('dialog');
    await revokeDialog.waitFor({ state: 'visible' });
    await revokeDialog.getByLabel(/Force revoke reason/i).fill('Lost counter terminal');
    await revokeDialog.getByLabel(/Owner password/i).fill(OWNER_PASS);
    await revokeDialog.getByRole('button', { name: /Force revoke device/i }).click();
    await page.locator('[role="status"]', { hasText: /Force-revoked "Counter POS #1"/i }).waitFor({ state: 'visible', timeout: 15_000 });
    await devRow.locator('text=REVOKED').waitFor({ state: 'visible', timeout: 10_000 });

    // ==================== SCENARIO 4: Mobile 390px Responsive Overflow Check ====================
    console.log('[phase8c2-e2e] 9. Verifying 390px mobile layout overflow...');
    await page.setViewportSize({ width: 390, height: 844 });
    for (const [route, sel] of [
      ['/#/app/recycle-bin', '[data-connected-recycle-bin]'],
      ['/#/app/settings/offline', '[data-connected-offline-workspace]'],
    ]) {
      await page.goto(`${BASE_URL}${route}`, { waitUntil: 'domcontentloaded' });
      await page.locator(sel).waitFor({ state: 'visible', timeout: 15_000 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 2, `Expected no horizontal overflow on ${route} at 390px, got ${overflow}px`);
    }

    assert.equal(pageErrors.length, 0, `Unexpected browser pageerrors: ${pageErrors.join('; ')}`);
    console.log('[phase8c2-e2e] PASS — All Phase 8C-2 connected Recycle Bin, Offline Sync, IndexedDB & Conflict Workbench E2E checks green!');
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (wranglerProc && wranglerProc.pid) {
      try {
        process.kill(-wranglerProc.pid, 'SIGTERM');
      } catch {
        try {
          wranglerProc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[phase8c2-e2e] FAILED:', err);
  process.exit(1);
});
