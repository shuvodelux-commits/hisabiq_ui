'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');

// Valid 1x1 PNG (67 bytes)
const VALID_PNG = Buffer.from([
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

function allocatePort() {
  if (process.env.PHASE3B_E2E_PORT) return Promise.resolve(Number(process.env.PHASE3B_E2E_PORT));
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 8793;
      srv.close(() => resolve(port));
    });
  });
}

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_EXECUTABLE_PATH) return process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  try {
    if (existsSync(chromium.executablePath())) return undefined;
  } catch {
    // Fall through
  }
  const roots = [process.env.PLAYWRIGHT_BROWSERS_PATH, '/opt/ms-playwright'].filter(Boolean);
  for (const dir of roots) {
    if (!existsSync(dir)) continue;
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

async function waitForHealth(url, timeoutMs = 45_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const [health, root] = await Promise.all([fetch(`${url}/api/v1/health`), fetch(`${url}/`)]);
      if (health.ok && root.ok) return;
    } catch {
      // Booting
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

async function main() {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'hisabiq-phase3b-e2e-'));
  const buildDir = path.join(tmpDir, 'dist');
  const persistDir = path.join(tmpDir, 'wrangler-state');
  const pngPath = path.join(tmpDir, 'product-thumb.png');
  writeFileSync(pngPath, VALID_PNG);

  const port = await allocatePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let wranglerProc = null;
  let browser = null;

  const unexpectedErrors = [];
  const consoleErrors = [];
  let wranglerLogs = '';

  try {
    console.log('[phase3b-e2e] Building connected SPA into disposable dir...');
    runSync(
      'npx',
      ['vite', 'build', '--outDir', buildDir, '--emptyOutDir'],
      {
        VITE_HISABIQ_INTEGRATION_MODE: 'connected',
      },
    );

    console.log('[phase3b-e2e] Applying local Control D1 migrations...');
    runSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'hisabiq-control', '--local', '--persist-to', persistDir]);

    console.log(`[phase3b-e2e] Starting wrangler dev on ${baseUrl}...`);
    wranglerProc = spawn(
      'npx',
      [
        'wrangler',
        'dev',
        '--ip',
        '127.0.0.1',
        '--port',
        String(port),
        '--assets',
        buildDir,
        '--persist-to',
        persistDir,
        '--show-interactive-dev-session=false',
        '--var',
        'JWT_SECRET:phase3b-e2e-local-secret-do-not-use-in-prod-0123456789',
        '--var',
        'PBKDF2_ITERATIONS:10000',
      ],
      {
        cwd: ROOT,
        detached: true,
        env: { ...process.env, CI: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    wranglerProc.stdout.on('data', (chunk) => {
      wranglerLogs += chunk.toString();
    });
    wranglerProc.stderr.on('data', (chunk) => {
      wranglerLogs += chunk.toString();
    });

    await waitForHealth(baseUrl);
    console.log('[phase3b-e2e] Worker + connected SPA live on same origin.');

    const executablePath = resolveChromiumExecutable();
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });

    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      reducedMotion: 'reduce',
    });
    await context.addInitScript(() => {
      if (!localStorage.getItem('hisabiq-theme')) localStorage.setItem('hisabiq-theme', 'light');
      if (!localStorage.getItem('hisabiq-auth-language')) localStorage.setItem('hisabiq-auth-language', 'English');
    });
    const page = await context.newPage();

    page.on('pageerror', (err) => unexpectedErrors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('response', (res) => {
      if (res.url().includes('/api/') && res.status() >= 500) {
        unexpectedErrors.push(`5xx API: ${res.status()} ${res.url()}`);
      }
    });

    // 1. Real signup via /#/signup
    const ownerPhone = `017${String(Math.floor(10000000 + Math.random() * 89999999))}`;
    const ownerPass = 'Phase3bOwner#2026';

    await page.goto(`${baseUrl}/#/signup`);
    await page.locator('#auth-signup-name').waitFor({ timeout: 15_000 });
    await page.locator('#auth-signup-name').fill('Tariqul Owner');
    await page.locator('#auth-signup-phone').fill(ownerPhone);
    await page.locator('#auth-signup-business').fill('Sylhet Fresh Mart');
    await page.locator('#auth-signup-password').fill(ownerPass);
    await page.locator('#auth-signup-confirm').fill(ownerPass);
    await page.getByRole('button', { name: 'Create account', exact: true }).click();

    await page.locator('[data-connected-dashboard]').waitFor({ timeout: 20_000 });

    // 2. Navigate to Connected Products & Inventory (/app/products)
    await page.getByRole('button', { name: /Products & Inventory/i }).click();
    await page.locator('[data-connected-products-workspace]').waitFor({ timeout: 15_000 });
    // Fresh tenant MUST show zero demo/preview fixtures
    await page.getByText(/No products in your live database yet/i).waitFor({ timeout: 10_000 });

    // 3. Catalog Settings Tab: Create Unit 'Box', Brand 'Aarong', Category 'Groceries', Edit Brand via CAS full-edit
    await page.getByRole('tab', { name: /Catalog Settings/i }).click();
    await page.locator('[data-connected-catalog-tab]').waitFor({ timeout: 10_000 });

    // Create Unit 'Box'
    await page.locator('#cat-new-name').fill('Box');
    await page.locator('#cat-new-bn').fill('বক্স');
    await page.locator('#cat-new-symbol').fill('box');
    await page.locator('[data-connected-catalog-create-form] button[type="submit"]').click();
    await page.getByRole('cell', { name: 'Box', exact: true }).waitFor({ timeout: 10_000 });

    // Create Brand 'Aarong' & edit it to 'Aarong Foods'
    await page.getByRole('tab', { name: /Brands/i }).click();
    await page.locator('#cat-new-name').fill('Aarong');
    await page.locator('#cat-new-bn').fill('আড়ং');
    await page.locator('[data-connected-catalog-create-form] button[type="submit"]').click();
    await page.getByRole('cell', { name: 'Aarong', exact: true }).waitFor({ timeout: 10_000 });

    await page.getByRole('button', { name: /Edit Aarong/i }).click();
    await page.locator('#cat-edit-name').fill('Aarong Foods');
    await page.getByRole('button', { name: /Save changes/i }).click();
    await page.getByRole('cell', { name: 'Aarong Foods', exact: true }).waitFor({ timeout: 10_000 });

    // Create Category 'Groceries'
    await page.getByRole('tab', { name: /Categories/i }).click();
    await page.locator('#cat-new-name').fill('Groceries');
    await page.locator('#cat-new-bn').fill('মুদি');
    await page.locator('[data-connected-catalog-create-form] button[type="submit"]').click();
    await page.getByRole('cell', { name: 'Groceries', exact: true }).waitFor({ timeout: 10_000 });
    console.log('[phase3b-e2e] ✓ Catalog Units/Brands/Categories create & CAS edit verified.');

    // 4. Create D03 Multi-Unit Product ('Miniket Rice 5kg': Piece ৳385/৳340 + Box=12 ৳4400/৳3950)
    await page.getByRole('tab', { name: /Products/i }).first().click();
    await page.getByRole('button', { name: /Add product/i }).click();
    await page.locator('[data-connected-product-form]').waitFor({ timeout: 10_000 });

    await page.locator('#prod-name').fill('Miniket Rice 5kg');
    await page.locator('#prod-name-bn').fill('মিনিকেট চাল ৫ কেজি');
    await page.locator('#prod-sku').fill('RICE-MK-5KG');
    await page.locator('#prod-sell').fill('385');
    await page.locator('#prod-buy').fill('340');
    await page.locator('#prod-min-stock').fill('5');

    // Add 2nd unit level (Box = 12 Pcs, independent selling 4400, purchase 3950)
    await page.getByRole('button', { name: /Add unit level/i }).click();
    await page.locator('#unit-factor-0').fill('12');
    await page.locator('#unit-sell-0').fill('4400');
    await page.locator('#unit-buy-0').fill('3950');

    const workspace = page.locator('[data-connected-products-workspace]');
    await page.getByRole('button', { name: /Create product/i }).click();
    await page.locator('[data-connected-product-form]').waitFor({ state: 'hidden', timeout: 15_000 });
    await workspace.getByText('Miniket Rice 5kg', { exact: true }).waitFor({ timeout: 10_000 });
    await workspace.getByText(/1 Box = 12 Piece/i).waitFor({ timeout: 10_000 });
    console.log('[phase3b-e2e] ✓ D03 multi-unit product creation verified.');

    // 5. Upload private R2 Product Thumbnail & verify live <img> render + reload persistence
    await page.getByRole('button', { name: /Actions for Miniket Rice 5kg/i }).click();
    await page.getByRole('button', { name: /Edit product & image/i }).click();
    await page.locator('[data-connected-product-image-box]').waitFor({ timeout: 10_000 });

    const imgInput = page.locator('[data-connected-product-image-box] input[type="file"]');
    await imgInput.setInputFiles(pngPath);
    const previewImg = page.locator('[data-connected-product-image-preview]');
    await previewImg.waitFor({ timeout: 10_000 });
    const loadedWidth = await previewImg.evaluate((el) => (el.complete ? el.naturalWidth : 0));
    assert.ok(loadedWidth > 0, 'Expected uploaded R2 product thumbnail to render with naturalWidth > 0');
    await page.getByRole('button', { name: /Cancel/i }).click();

    // Generate server EAN-13 barcode via row menu
    await page.getByRole('button', { name: /Actions for Miniket Rice 5kg/i }).click();
    await page.getByRole('button', { name: /Generate barcode/i }).click();
    await workspace.getByText(/BC: 200/).waitFor({ timeout: 10_000 });

    // Reload page and confirm product + R2 row thumbnail + barcode persist from Cloudflare DO/R2
    await page.reload({ waitUntil: 'networkidle' });
    await workspace.waitFor({ timeout: 15_000 });
    await workspace.getByText('Miniket Rice 5kg', { exact: true }).waitFor({ timeout: 10_000 });
    await workspace.getByText(/BC: 200/).waitFor({ timeout: 10_000 });
    const rowThumb = page.locator('[data-connected-row-thumb]').first();
    await rowThumb.waitFor({ timeout: 10_000 });
    console.log('[phase3b-e2e] ✓ Private R2 product thumbnail + server barcode + reload persistence verified.');

    // 6. Stock Adjustments (IN +10 then OUT -4 -> remaining 6) & Live Inventory / Lots / Movements verification
    await page.getByRole('button', { name: /Adjust stock/i }).click();
    await page.locator('[data-connected-stock-adjustment-form]').waitFor({ timeout: 10_000 });
    // Verify searchable product combobox (UI Design Contract Rule 4)
    await page.locator('#adj-product-search').click();
    await page.locator('#adj-product-search').fill('Miniket');
    await page.locator('#adj-product-listbox').getByRole('option', { name: /Miniket Rice 5kg/i }).click();
    await page.locator('#adj-qty').fill('10');
    await page.locator('#adj-note').fill('Opening recount');
    await page.getByRole('button', { name: /Post adjustment/i }).click();
    await page.locator('[data-connected-stock-adjustment-form]').waitFor({ state: 'hidden', timeout: 15_000 });

    // Switch to Inventory & Lots tab -> verify live stock=10, FIFO lot ADJ-000001, and exact scale-4 Unit cost ৳340 (NOT ৳34,000!)
    await page.getByRole('tab', { name: /Inventory & Lots/i }).click();
    await page.locator('[data-connected-inventory-tab]').waitFor({ timeout: 10_000 });
    await page.getByRole('cell', { name: 'Miniket Rice 5kg' }).first().waitFor({ timeout: 10_000 });
    await page.locator('#mod003-tab-lots').click();
    const invTab = page.locator('[data-connected-inventory-tab]');
    await invTab.getByText('ADJ-000001', { exact: true }).waitFor({ timeout: 10_000 });
    const lotRowText = await invTab.locator('tbody tr').first().innerText();
    assert.ok(lotRowText.includes('৳340'), `Expected Lot Unit Cost ৳340 (scale-4), got row text: ${lotRowText}`);
    assert.ok(lotRowText.includes('৳3,400'), `Expected Lot Value ৳3,400 (10 × ৳340), got row text: ${lotRowText}`);
    assert.equal(lotRowText.includes('৳34,000'), false, `P0-1 regression: Unit cost must NEVER be 100x overstated (৳34,000): ${lotRowText}`);

    // Post Stock OUT -4
    await page.getByRole('button', { name: /New stock adjustment/i }).click();
    await page.locator('[data-connected-stock-adjustment-form]').waitFor({ timeout: 10_000 });
    await page.locator('#adj-direction').click();
    await page.getByRole('option', { name: /Stock Out/i }).click();
    await page.locator('#adj-qty').fill('4');
    await page.locator('#adj-note').fill('Damaged bags');
    await page.getByRole('button', { name: /Post adjustment/i }).click();
    await page.locator('[data-connected-stock-adjustment-form]').waitFor({ state: 'hidden', timeout: 15_000 });
    await page.locator('#mod003-tab-adjustments').click();
    await invTab.getByText('ADJ-000002', { exact: true }).waitFor({ timeout: 10_000 });
    console.log('[phase3b-e2e] ✓ Stock adjustments IN/OUT, FIFO lots (৳340 unit cost / ৳3,400 value) & audit trail verified.');

    // 7. CSV Batch Import (2 products, 1 with opening stock)
    await page.getByRole('tab', { name: /Products/i }).first().click();
    await page.getByRole('button', { name: /Import CSV/i }).click();
    await page.locator('[data-connected-import-dialog]').waitFor({ timeout: 10_000 });
    await page.getByRole('button', { name: /Load sample CSV/i }).click();
    await page.getByRole('button', { name: /Import 2 products/i }).click();
    await page.locator('[data-connected-import-receipt]').waitFor({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Close', exact: true }).first().click();

    await page.reload({ waitUntil: 'networkidle' });
    await workspace.getByText('Fresh Milk 1L', { exact: true }).waitFor({ timeout: 10_000 });
    await workspace.getByText('Butter 200g', { exact: true }).waitFor({ timeout: 10_000 });
    console.log('[phase3b-e2e] ✓ Atomic CSV batch import + reload persistence verified.');

    // 8. Second-browser Cashier RBAC & strict cost-hiding verification (Products + Inventory tabs)
    const ownerLoginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: ownerPhone, password: ownerPass }),
    });
    const ownerJwt = (await ownerLoginRes.json()).data.accessToken;
    const rolesJson = await (
      await fetch(`${baseUrl}/api/v1/roles`, { headers: { Authorization: `Bearer ${ownerJwt}` } })
    ).json();
    const cashierRoleId = rolesJson.data.roles.find((r) => r.code === 'cashier').id;
    const cashierPhone = `018${String(Math.floor(10000000 + Math.random() * 89999999))}`;
    const cashierPass = 'CashierPass#2026';
    const createCashierRes = await fetch(`${baseUrl}/api/v1/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerJwt}` },
      body: JSON.stringify({
        phone: cashierPhone,
        displayName: 'Kamal Cashier',
        roleId: cashierRoleId,
        password: cashierPass,
      }),
    });
    assert.equal(createCashierRes.status, 201);

    const cashierCtx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      reducedMotion: 'reduce',
    });
    await cashierCtx.addInitScript(() => {
      if (!localStorage.getItem('hisabiq-theme')) localStorage.setItem('hisabiq-theme', 'light');
      if (!localStorage.getItem('hisabiq-auth-language')) localStorage.setItem('hisabiq-auth-language', 'English');
    });
    const cashierPage = await cashierCtx.newPage();
    cashierPage.on('pageerror', (err) => unexpectedErrors.push(`cashier pageerror: ${err.message}`));
    await cashierPage.goto(`${baseUrl}/#/login`);
    await cashierPage.locator('#auth-phone').waitFor({ timeout: 15_000 });
    await cashierPage.locator('#auth-phone').fill(cashierPhone);
    await cashierPage.locator('#auth-password').fill(cashierPass);
    await cashierPage.getByRole('button', { name: 'Sign in', exact: true }).click();
    await cashierPage.locator('[data-connected-dashboard]').waitFor({ timeout: 20_000 });

    await cashierPage.getByRole('button', { name: /Products & Inventory/i }).click();
    const cashierWorkspace = cashierPage.locator('[data-connected-products-workspace]');
    await cashierWorkspace.waitFor({ timeout: 15_000 });
    await cashierWorkspace.getByText('Miniket Rice 5kg', { exact: true }).waitFor({ timeout: 10_000 });

    // Cashier MUST NOT see Purchase, Stock value, Add product, Import CSV, or Adjust stock controls!
    assert.equal(await cashierPage.getByRole('columnheader', { name: /^Purchase$/i }).count(), 0);
    assert.equal(await cashierPage.getByRole('columnheader', { name: /^Stock value$/i }).count(), 0);
    assert.equal(await cashierPage.getByRole('button', { name: /Add product/i }).count(), 0);
    assert.equal(await cashierPage.getByRole('button', { name: /Import CSV/i }).count(), 0);
    assert.equal(await cashierPage.getByRole('button', { name: /Adjust stock/i }).count(), 0);

    // Cashier Inventory & Lots tab MUST ALSO omit Value / Unit cost / Lot value columns!
    await cashierPage.getByRole('tab', { name: /Inventory & Lots/i }).click();
    await cashierPage.locator('[data-connected-inventory-tab]').waitFor({ timeout: 10_000 });
    await cashierPage.getByRole('cell', { name: 'Miniket Rice 5kg' }).first().waitFor({ timeout: 10_000 });
    assert.equal(await cashierPage.getByRole('columnheader', { name: /Value/i }).count(), 0);
    await cashierPage.locator('#mod003-tab-lots').click();
    await cashierPage.locator('[data-connected-inventory-tab]').getByText('ADJ-000001', { exact: true }).waitFor({ timeout: 10_000 });
    assert.equal(await cashierPage.getByRole('columnheader', { name: /Unit cost/i }).count(), 0);
    assert.equal(await cashierPage.getByRole('columnheader', { name: /Lot value/i }).count(), 0);

    // 9. P0-2 regression: Staff with catalog.product.manage WITHOUT inventory.cost.view can edit selling price cleanly without 403 or wiping Owner's purchase cost
    const editorRoleRes = await fetch(`${baseUrl}/api/v1/roles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerJwt}` },
      body: JSON.stringify({
        name: 'Price Editor',
        permissions: ['catalog.product.view', 'catalog.product.manage'],
        cashRefundPerReturnMinor: 0,
        cashRefundPerDayMinor: 0,
      }),
    });
    assert.equal(editorRoleRes.status, 201);
    const editorRoleId = (await editorRoleRes.json()).data.id;
    const editorPhone = `019${String(Math.floor(10000000 + Math.random() * 89999999))}`;
    const editorPass = 'EditorPass#2026';
    const createEditorRes = await fetch(`${baseUrl}/api/v1/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerJwt}` },
      body: JSON.stringify({
        phone: editorPhone,
        displayName: 'Nadia Price Editor',
        roleId: editorRoleId,
        password: editorPass,
      }),
    });
    assert.equal(createEditorRes.status, 201);

    const editorCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
    await editorCtx.addInitScript(() => {
      if (!localStorage.getItem('hisabiq-theme')) localStorage.setItem('hisabiq-theme', 'light');
      if (!localStorage.getItem('hisabiq-auth-language')) localStorage.setItem('hisabiq-auth-language', 'English');
    });
    const editorPage = await editorCtx.newPage();
    editorPage.on('pageerror', (err) => unexpectedErrors.push(`editor pageerror: ${err.message}`));
    await editorPage.goto(`${baseUrl}/#/login`);
    await editorPage.locator('#auth-phone').waitFor({ timeout: 15_000 });
    await editorPage.locator('#auth-phone').fill(editorPhone);
    await editorPage.locator('#auth-password').fill(editorPass);
    await editorPage.getByRole('button', { name: 'Sign in', exact: true }).click();
    await editorPage.locator('[data-connected-dashboard]').waitFor({ timeout: 20_000 });
    await editorPage.getByRole('button', { name: /Products & Inventory/i }).click();
    const editorWorkspace = editorPage.locator('[data-connected-products-workspace]');
    await editorWorkspace.waitFor({ timeout: 15_000 });
    await editorWorkspace.getByText('Miniket Rice 5kg', { exact: true }).waitFor({ timeout: 10_000 });

    await editorPage.getByRole('button', { name: /Actions for Miniket Rice 5kg/i }).click();
    await editorPage.getByRole('button', { name: /Edit product & image/i }).click();
    await editorPage.locator('[data-connected-product-form]').waitFor({ timeout: 10_000 });
    assert.equal(await editorPage.locator('#prod-buy').count(), 0, 'Non-cost-view editor must not see Purchase price input');
    await editorPage.locator('#prod-sell').fill('390');
    await editorPage.getByRole('button', { name: /Save changes/i }).click();
    await editorPage.locator('[data-connected-product-form]').waitFor({ state: 'hidden', timeout: 15_000 });
    await editorWorkspace.getByText('৳390', { exact: true }).first().waitFor({ timeout: 10_000 });
    await editorCtx.close();

    // Confirm Owner still sees original Purchase price ৳340 preserved intact after non-cost-view edit!
    await page.getByRole('button', { name: /Refresh/i }).click();
    const ownerRiceRow = workspace.locator('tbody tr', { hasText: 'Miniket Rice 5kg' }).first();
    await ownerRiceRow.getByText('৳390', { exact: true }).waitFor({ timeout: 10_000 });
    await ownerRiceRow.getByText('৳340', { exact: true }).waitFor({ timeout: 10_000 });
    console.log('[phase3b-e2e] ✓ P0-2 non-cost-view product edit preserved Owner purchase cost (৳340) cleanly.');

    // Mobile responsive check (390x844) on Cashier page
    await cashierPage.setViewportSize({ width: 390, height: 844 });
    await sleep(250);
    const hasHorizontalOverflow = await cashierPage.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 2,
    );
    assert.equal(hasHorizontalOverflow, false, 'Expected zero horizontal page overflow at 390x844 mobile viewport');
    await cashierCtx.close();
    console.log('[phase3b-e2e] ✓ Second-browser Cashier RBAC, zero cost-column leakage & mobile 390x844 verified.');

    assert.deepEqual(unexpectedErrors, [], `Unexpected page/5xx errors: ${unexpectedErrors.join('; ')}`);
    assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join('; ')}`);
    console.log('[phase3b-e2e] PASS: All Phase 3B connected Catalog, D03 Multi-Unit Products, R2 Image, Inventory/Lots/Adjustments, CSV Import, Cashier RBAC & Mobile E2E assertions succeeded.');
  } catch (err) {
    if (wranglerLogs.trim()) {
      console.error('[phase3b-e2e] Wrangler logs:\n' + wranglerLogs.slice(-4000));
    }
    throw err;
  } finally {
    if (browser) await browser.close().catch(() => undefined);
    if (wranglerProc?.pid) {
      try {
        process.kill(-wranglerProc.pid, 'SIGTERM');
      } catch {
        // Already exited
      }
      await sleep(300);
      try {
        process.kill(-wranglerProc.pid, 'SIGKILL');
      } catch {
        // Already exited
      }
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[phase3b-e2e] FAILED:', err);
  process.exit(1);
});
