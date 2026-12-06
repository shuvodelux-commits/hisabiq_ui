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
  if (process.env.PHASE7A2_E2E_PORT) return Promise.resolve(Number(process.env.PHASE7A2_E2E_PORT));
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 8799;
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

function makeUlid() {
  const ENCODING = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let time = Date.now();
  let out = '';
  for (let i = 0; i < 10; i++) {
    out = ENCODING[time % 32] + out;
    time = Math.floor(time / 32);
  }
  for (let i = 0; i < 16; i++) {
    out += ENCODING[Math.floor(Math.random() * 32)];
  }
  return out;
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

async function loginViaUi(page, baseUrl, username, password) {
  await page.goto(`${baseUrl}/#/login`);
  await page.locator('#auth-phone').waitFor({ timeout: 15_000 });
  await page.locator('#auth-phone').fill(username);
  await page.locator('#auth-password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.locator('[data-connected-app-shell]').waitFor({ timeout: 20_000 });
}

async function seedProductWithStock(baseUrl, token, baseUnitId, input) {
  const created = await apiJson(
    baseUrl,
    'POST',
    '/api/v1/products/rich',
    token,
    {
      name: input.name,
      nameBn: input.nameBn ?? null,
      productType: 'STANDARD',
      sku: input.sku ?? null,
      barcode: input.barcode ?? null,
      description: null,
      baseUnitId,
      brandId: null,
      categoryId: null,
      sellingPriceMinor: input.sellingPriceMinor,
      purchasePriceMinor: input.purchasePriceMinor,
      minStockQty: 2000,
      defaultDiscountType: null,
      defaultDiscountValue: null,
      offerEnabled: false,
      offerPriceMinor: null,
      offerStartDate: null,
      offerEndDate: null,
      tracksExpiry: false,
      tracksSerial: false,
      conversionUnitId: input.conversionUnitId ?? null,
      conversionFactorQty: input.conversionFactorQty ?? null,
      usualSupplierId: null,
      minOrderQty: null,
      warrantyMonths: null,
      supplierWarrantyMonths: null,
    },
    { 'Idempotency-Key': makeUlid() },
  );
  assert.equal(created.status, 201, `Product create failed: ${JSON.stringify(created.json)}`);
  const productId = created.json.data.id;

  const adj = await apiJson(
    baseUrl,
    'POST',
    '/api/v1/inventory/adjustments',
    token,
    {
      productId,
      qtyDelta: input.openingStockMilli,
      reason: 'RECOUNT',
      note: 'Phase 7A-2 E2E seed',
    },
    { 'Idempotency-Key': makeUlid() },
  );
  assert.equal(adj.status, 201, `Stock seed failed: ${JSON.stringify(adj.json)}`);
  return productId;
}

async function main() {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'hisabiq-phase7a2-e2e-'));
  const buildDir = path.join(tmpDir, 'dist');
  const persistDir = path.join(tmpDir, 'wrangler-state');

  const port = await allocatePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let wranglerProc = null;
  let browser = null;

  const unexpectedErrors = [];
  const consoleErrors = [];
  let wranglerLogs = '';

  try {
    console.log('[phase7a2-e2e] Building connected SPA into disposable dir...');
    runSync('npx', ['vite', 'build', '--outDir', buildDir, '--emptyOutDir'], {
      VITE_HISABIQ_INTEGRATION_MODE: 'connected',
    });

    console.log('[phase7a2-e2e] Applying local Control D1 migrations...');
    runSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'hisabiq-control', '--local', '--persist-to', persistDir]);

    console.log(`[phase7a2-e2e] Starting wrangler dev on ${baseUrl}...`);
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
        'JWT_SECRET:phase7a2-e2e-local-secret-do-not-use-in-prod-0123456789',
        '--var',
        'PBKDF2_ITERATIONS:10000',
      ],
      {
        cwd: ROOT,
        env: { ...process.env, CI: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      },
    );
    wranglerProc.stdout.on('data', (chunk) => {
      wranglerLogs += chunk.toString();
    });
    wranglerProc.stderr.on('data', (chunk) => {
      wranglerLogs += chunk.toString();
    });

    await waitForHealth(baseUrl);
    console.log('[phase7a2-e2e] wrangler dev healthy; seeding tenant, units, multi-unit products, customer, bank & staff...');

    // Seed Owner
    const ownerPhone = '01772007201';
    const ownerPass = 'OwnerPass!7A2';
    const signup = await apiJson(baseUrl, 'POST', '/api/v1/auth/signup', null, {
      fullName: 'Tariq Owner',
      phone: ownerPhone,
      businessName: 'Padma Hardware & Agro',
      password: ownerPass,
    });
    assert.equal(signup.status, 201, `Signup failed: ${JSON.stringify(signup.json)}`);
    const ownerToken = signup.json.data.accessToken;

    // Seed explicit Piece + Box units so multi-unit dropdown has clean deterministic options
    const createPcs = await apiJson(baseUrl, 'POST', '/api/v1/catalog/units', ownerToken, { name: 'Pcs7A2' });
    assert.equal(createPcs.status, 201, `Create Pcs7A2 failed: ${JSON.stringify(createPcs.json)}`);
    const createBox = await apiJson(baseUrl, 'POST', '/api/v1/catalog/units', ownerToken, { name: 'Box7A2' });
    assert.equal(createBox.status, 201, `Create Box7A2 failed: ${JSON.stringify(createBox.json)}`);

    const catalog = await apiJson(baseUrl, 'GET', '/api/v1/catalog', ownerToken);
    assert.equal(catalog.status, 200, `Catalog failed: ${JSON.stringify(catalog.json)}`);
    const pcsUnit = catalog.json.data.units.find((u) => u.name === 'Pcs7A2');
    const boxUnit = catalog.json.data.units.find((u) => u.name === 'Box7A2');
    assert.ok(pcsUnit && boxUnit, 'Seeded units missing from catalog');

    // Product 1: Multi-unit Miniket Rice (1 Box7A2 = 12 Pcs7A2 @ 1200 BDT/Box, base 100 BDT/Pc, stock 50 pcs)
    const riceId = await seedProductWithStock(baseUrl, ownerToken, pcsUnit.id, {
      name: 'Miniket Rice',
      nameBn: 'মিনিকেট চাল',
      sku: 'RICE-7A2',
      sellingPriceMinor: 10_000,
      purchasePriceMinor: 8_000,
      openingStockMilli: 50_000,
      conversionUnitId: boxUnit.id,
      conversionFactorQty: 12_000,
    });
    const riceProfilesRes = await apiJson(
      baseUrl,
      'PUT',
      `/api/v1/products/${riceId}/unit-profiles`,
      ownerToken,
      {
        unitProfiles: [
          {
            unitId: pcsUnit.id,
            level: 0,
            conversionToBaseMilli: 1000,
            sellingPriceMinor: 10_000,
            purchasePriceMinor: 8_000,
            barcode: null,
            isDefaultSale: true,
            isDefaultPurchase: true,
          },
          {
            unitId: boxUnit.id,
            level: 1,
            conversionToBaseMilli: 12_000,
            sellingPriceMinor: 120_000,
            purchasePriceMinor: 96_000,
            barcode: null,
            isDefaultSale: false,
            isDefaultPurchase: false,
          },
        ],
      },
    );
    assert.equal(riceProfilesRes.status, 200, `Unit profiles failed: ${JSON.stringify(riceProfilesRes.json)}`);

    // Product 2: Mustard Oil 1L (base 250 BDT/Pc -> later bumped to 280 BDT/Pc to trigger PRICE_CHANGED)
    const oilId = await seedProductWithStock(baseUrl, ownerToken, pcsUnit.id, {
      name: 'Mustard Oil 1L',
      nameBn: 'সরিষার তেল ১ লিটার',
      sku: 'OIL-7A2',
      sellingPriceMinor: 25_000,
      purchasePriceMinor: 20_000,
      openingStockMilli: 30_000,
    });

    // Customer: Rahim Traders
    const custCreate = await apiJson(
      baseUrl,
      'POST',
      '/api/v2/parties',
      ownerToken,
      {
        selectedRole: 'CUSTOMER',
        name: 'Rahim Traders',
        phone: '01772007299',
        roles: ['CUSTOMER'],
        address: 'Bogura Sadar',
        guardianName: null,
        nid: null,
        email: null,
        notes: null,
        customerGroupId: null,
        creditLimitMinor: 1_000_000,
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(custCreate.status, 201, `Customer create failed: ${JSON.stringify(custCreate.json)}`);

    // BANK account for Clean Non-Cash-Session-Blocked Payment in POS
    const bankCreate = await apiJson(
      baseUrl,
      'POST',
      '/api/v1/money/accounts',
      ownerToken,
      { name: 'City Bank Main', type: 'BANK', openingAmountMinor: 0 },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(bankCreate.status, 201, `Bank create failed: ${JSON.stringify(bankCreate.json)}`);

    // Seed system-role Viewer (read-only) & Storekeeper (no sale.invoice.view)
    const rolesRes = await apiJson(baseUrl, 'GET', '/api/v1/roles', ownerToken);
    assert.equal(rolesRes.status, 200);
    const viewerRole = rolesRes.json.data.roles.find((r) => r.code === 'viewer');
    const storekeeperRole = rolesRes.json.data.roles.find((r) => r.code === 'storekeeper');
    assert.ok(viewerRole && storekeeperRole, 'System roles viewer/storekeeper missing');

    const viewerPhone = '01772007202';
    const viewerPass = 'ViewerPass!7A2';
    const vCreate = await apiJson(baseUrl, 'POST', '/api/v1/users', ownerToken, {
      displayName: 'Salma Viewer',
      phone: viewerPhone,
      password: viewerPass,
      roleId: viewerRole.id,
    });
    assert.equal(vCreate.status, 201, `Viewer create failed: ${JSON.stringify(vCreate.json)}`);

    const storePhone = '01772007203';
    const storePass = 'StorePass!7A2';
    const sCreate = await apiJson(baseUrl, 'POST', '/api/v1/users', ownerToken, {
      displayName: 'Rafiq Storekeeper',
      phone: storePhone,
      password: storePass,
      roleId: storekeeperRole.id,
    });
    assert.equal(sCreate.status, 201, `Storekeeper create failed: ${JSON.stringify(sCreate.json)}`);

    const executablePath = resolveChromiumExecutable();
    const attachMonitors = (page) => {
      page.on('pageerror', (err) => unexpectedErrors.push(`pageerror: ${err.message}`));
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('response', (res) => {
        if (res.url().includes('/api/') && res.status() >= 500) {
          unexpectedErrors.push(`5xx API: ${res.status()} ${res.url()}`);
        }
      });
    };

    const startFreshUserBrowser = async (viewport = { width: 1440, height: 900 }) => {
      if (browser) {
        await browser.close().catch(() => undefined);
        browser = null;
      }
      browser = await chromium.launch({
        headless: true,
        args: ['--no-sandbox'],
        ...(executablePath ? { executablePath } : {}),
      });
      const ctx = await browser.newContext({ viewport, reducedMotion: 'reduce' });
      await ctx.addInitScript(() => {
        if (window.location.origin === 'null') return;
        if (!localStorage.getItem('hisabiq-theme')) localStorage.setItem('hisabiq-theme', 'light');
        if (!localStorage.getItem('hisabiq-auth-language')) localStorage.setItem('hisabiq-auth-language', 'English');
      });
      const p = await ctx.newPage();
      attachMonitors(p);
      return { ctx, page: p };
    };

    // --- OWNER FLOW ---
    const ownerSession = await startFreshUserBrowser();
    const page = ownerSession.page;

    console.log('[phase7a2-e2e] 1. Owner login & create compound quotation + Bangla note...');
    await loginViaUi(page, baseUrl, ownerPhone, ownerPass);
    await page.goto(`${baseUrl}/#/app/quotations`, { waitUntil: 'networkidle' });
    await page.locator('[data-connected-quotations-workspace]').waitFor({ timeout: 15_000 });
    await page.locator('[data-quotations-new-trigger]').click();
    const editorDialog = page.locator('[data-quotation-editor-dialog]');
    await editorDialog.waitFor({ timeout: 10_000 });

    // Select Rahim Traders via searchable customer combobox
    const custSearch = editorDialog.locator('[data-quotation-customer-search]');
    await custSearch.click();
    await custSearch.fill('Rahim');
    const rahimOpt = editorDialog.locator('[data-quotation-customer-option]').filter({ hasText: 'Rahim Traders' }).first();
    await rahimOpt.waitFor({ timeout: 10_000 });
    await rahimOpt.click();
    assert.equal(await editorDialog.locator('[data-quotation-customer-name]').inputValue(), 'Rahim Traders');
    assert.equal(await editorDialog.locator('[data-quotation-customer-phone]').inputValue(), '01772007299');

    // Verify product search clear button & Quick Add Product entry point, then add Miniket Rice via keyboard ArrowDown+Enter
    const prodSearch = editorDialog.locator('[data-quotation-product-search]');
    await prodSearch.click();
    await Promise.all([
      page.waitForResponse(
        (res) => res.url().includes('/api/v1/sales/pos-products') && res.url().includes('RICE-7A2') && res.status() === 200,
      ),
      prodSearch.fill('RICE-7A2'),
    ]);
    await page.locator(`[data-quotation-product-option="${riceId}"]`).waitFor({ timeout: 10_000 });
    await editorDialog.locator('[data-quotation-quick-add-product]').waitFor({ timeout: 10_000 });
    await Promise.all([
      page.waitForResponse(
        (res) => res.url().includes('/api/v1/sales/pos-products') && !res.url().includes('search=') && res.status() === 200,
      ),
      editorDialog.getByRole('button', { name: /Clear Search products/i }).click(),
    ]);
    assert.equal(await prodSearch.inputValue(), '');

    await Promise.all([
      page.waitForResponse(
        (res) =>
          res.url().includes('/api/v1/sales/pos-products') &&
          res.url().includes(encodeURIComponent('মিনিকেট')) &&
          res.status() === 200,
      ),
      prodSearch.fill('মিনিকেট'),
    ]);
    await page.locator(`[data-quotation-product-option="${riceId}"]`).waitFor({ timeout: 10_000 });
    await prodSearch.press('ArrowDown');
    await prodSearch.press('Enter');

    const riceRow = editorDialog.locator(`[data-quotation-editor-row="${riceId}"]`);
    await riceRow.waitFor({ timeout: 10_000 });
    await page.waitForFunction(
      (pid) => document.activeElement?.getAttribute('data-quotation-line-qty') === pid,
      riceId,
      { timeout: 10_000 },
    );
    const unitSelectBtn = riceRow.getByRole('combobox', { name: /Select line unit/i });
    await unitSelectBtn.waitFor({ timeout: 10_000 });
    await unitSelectBtn.click();
    await page.getByRole('option', { name: /Box7A2/i }).click();
    await riceRow.locator(`[data-quotation-line-secondary-qty="${riceId}"]`).waitFor({ timeout: 10_000 });
    await riceRow.locator(`[data-quotation-line-qty="${riceId}"]`).fill('1');
    await riceRow.locator(`[data-quotation-line-secondary-qty="${riceId}"]`).fill('4');

    // Add Mustard Oil 1L qty 2 (500)
    await prodSearch.click();
    await prodSearch.fill('OIL-7A2');
    await page.locator(`[data-quotation-product-option="${oilId}"]`).waitFor({ timeout: 10_000 });
    await page.locator(`[data-quotation-product-option="${oilId}"]`).click();
    const oilRow = editorDialog.locator(`[data-quotation-editor-row="${oilId}"]`);
    await oilRow.waitFor({ timeout: 10_000 });
    await oilRow.locator(`[data-quotation-line-qty="${oilId}"]`).fill('2');

    // Note + BigInt total verification (1600 + 500 = 2,100)
    await editorDialog.locator('[data-quotation-note]').fill('জরুরি সরবরাহ নোট');
    await editorDialog.locator('[data-quotation-editor-total]').filter({ hasText: '2,100' }).waitFor({ timeout: 10_000 });
    await editorDialog.locator('[data-quotation-save]').click();
    await editorDialog.waitFor({ state: 'hidden', timeout: 15_000 });

    const detailDialog = page.locator('[data-quotation-detail-dialog]');
    await detailDialog.waitFor({ timeout: 15_000 });
    await detailDialog.getByText('QT-000001').first().waitFor({ timeout: 10_000 });
    await detailDialog.getByText('জরুরি সরবরাহ নোট').first().waitFor({ timeout: 10_000 });

    // Close and reload page to verify persisted table row
    await page.keyboard.press('Escape');
    await detailDialog.waitFor({ state: 'hidden', timeout: 10_000 });
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('[data-connected-quotations-workspace]').waitFor({ timeout: 15_000 });
    const q1Row = page.locator('[data-quotation-row]').filter({ hasText: 'QT-000001' });
    await q1Row.waitFor({ timeout: 15_000 });
    const q1Id = await q1Row.getAttribute('data-quotation-row');
    assert.ok(q1Id && q1Id.length === 26, `Expected ULID on [data-quotation-row], got ${q1Id}`);

    // Scenario 2: Revise Draft -> DRAFT -> SENT -> DRAFT -> SENT -> ACCEPTED
    console.log('[phase7a2-e2e] 2. Revising quotation & transitioning DRAFT -> SENT -> DRAFT -> SENT -> ACCEPTED...');
    await q1Row.locator(`[data-quotation-view="${q1Id}"]`).click();
    await detailDialog.waitFor({ timeout: 10_000 });
    await detailDialog.locator('[data-quotation-revise]').click();
    await editorDialog.waitFor({ timeout: 10_000 });
    await editorDialog.locator('[data-quotation-note]').fill('জরুরি সরবরাহ নোট — আপডেট');
    await editorDialog.locator('[data-quotation-save]').click();
    await editorDialog.waitFor({ state: 'hidden', timeout: 15_000 });
    await detailDialog.waitFor({ timeout: 15_000 });
    await detailDialog.locator('[data-quotation-detail-status]').getByText('Draft').waitFor({ timeout: 10_000 });
    await detailDialog.getByText('জরুরি সরবরাহ নোট — আপডেট').first().waitFor({ timeout: 10_000 });

    await detailDialog.locator('[data-quotation-mark-sent]').click();
    await detailDialog.locator('[data-quotation-detail-status]').getByText('Sent').waitFor({ timeout: 10_000 });
    await detailDialog.locator('[data-quotation-return-draft]').click();
    await detailDialog.locator('[data-quotation-detail-status]').getByText('Draft').waitFor({ timeout: 10_000 });
    await detailDialog.locator('[data-quotation-mark-sent]').click();
    await detailDialog.locator('[data-quotation-detail-status]').getByText('Sent').waitFor({ timeout: 10_000 });
    await detailDialog.locator('[data-quotation-accept]').click();
    await detailDialog.locator('[data-quotation-detail-status]').getByText('Accepted').waitFor({ timeout: 10_000 });
    await detailDialog.locator('[data-quotation-convert-pos]').waitFor({ timeout: 10_000 });

    // Scenario 3: Price Drift + Detach Quotation + POS sourceQuotationId atomic conversion + bidirectional links
    console.log('[phase7a2-e2e] 3. Testing price drift warning, Detach Quotation, 1-click price update, and POS atomic conversion...');
    const bumpOilPrice = await apiJson(
      baseUrl,
      'PUT',
      `/api/v1/products/${oilId}/unit-profiles`,
      ownerToken,
      {
        unitProfiles: [
          {
            unitId: pcsUnit.id,
            level: 0,
            conversionToBaseMilli: 1000,
            sellingPriceMinor: 28_000, // bumped from 250 to 280 BDT
            purchasePriceMinor: 20_000,
            barcode: null,
            isDefaultSale: true,
            isDefaultPurchase: true,
          },
        ],
      },
    );
    assert.equal(bumpOilPrice.status, 200, `Oil price update failed: ${JSON.stringify(bumpOilPrice.json)}`);

    await detailDialog.locator('[data-quotation-convert-pos]').click();
    await page.locator('[data-connected-pos-workspace]').waitFor({ timeout: 15_000 });
    assert.ok(page.url().includes(`quotation=${q1Id}`), `Expected ?quotation=${q1Id} in URL, got ${page.url()}`);

    await page.locator(`[data-pos-quotation-banner="${q1Id}"]`).waitFor({ timeout: 15_000 });
    await page.locator('[data-pos-quotation-detach]').click();
    await page.locator(`[data-pos-quotation-banner="${q1Id}"]`).waitFor({ state: 'hidden', timeout: 10_000 });
    assert.equal(page.url().includes('quotation='), false, 'Detach Quotation must strip ?quotation= param');

    await page.goto(`${baseUrl}/#/app/pos?quotation=${q1Id}`, { waitUntil: 'networkidle' });
    await page.locator(`[data-pos-quotation-banner="${q1Id}"]`).waitFor({ timeout: 15_000 });
    await page.locator('[data-pos-quotation-warning="PRICE_CHANGED"]').waitFor({ timeout: 10_000 });
    await page.locator(`[data-pos-cart-row="${riceId}"]`).waitFor({ timeout: 10_000 });
    await page.locator(`[data-pos-cart-row="${oilId}"]`).waitFor({ timeout: 10_000 });

    // Verify cashier override 1-click button updates Oil price from 250 -> 280 and Grand Total 2,100 -> 2,160
    const oilPriceInput = page.locator(`[data-pos-line-price="${oilId}"]`);
    assert.equal(await oilPriceInput.inputValue(), '250');
    await page.locator(`[data-pos-use-current-price="${oilId}"]`).click();
    assert.equal(await oilPriceInput.inputValue(), '280');
    await page.locator('[data-pos-grand-total]').filter({ hasText: '2,160' }).waitFor({ timeout: 10_000 });

    // Pay full amount using City Bank Main
    await page.locator('[data-pos-add-split]').click();
    await page.getByRole('combobox', { name: 'Payment account 1' }).click();
    await page.getByRole('option', { name: /City Bank Main/i }).click();
    await page.locator('[data-pos-payment-amount="0"]').fill('2160');

    await page.locator('[data-pos-complete-sale]').click();
    await page.locator('[data-pos-receipt-number]').filter({ hasText: 'INV-' }).waitFor({ timeout: 15_000 });
    const saleNumber = (await page.locator('[data-pos-receipt-number]').innerText()).trim();
    await page.locator('[data-pos-receipt-source-quotation]').waitFor({ timeout: 10_000 });

    // View Invoice -> Sales detail shows source quotation link -> click opens Converted quotation
    await page.getByRole('button', { name: 'View Invoice', exact: true }).click();
    const salesDetail = page.locator('[data-sales-detail-dialog]');
    await salesDetail.waitFor({ timeout: 15_000 });
    const srcQuoteBtn = salesDetail.locator(`[data-sales-detail-source-quotation="${q1Id}"]`);
    await srcQuoteBtn.waitFor({ timeout: 10_000 });
    await srcQuoteBtn.click();

    await detailDialog.waitFor({ timeout: 15_000 });
    await detailDialog.locator('[data-quotation-detail-status]').getByText('Converted').waitFor({ timeout: 10_000 });
    await detailDialog.getByText(`Converted to POS Sale ${saleNumber}`).waitFor({ timeout: 10_000 });
    const convertedSaleLink = detailDialog.locator('[data-quotation-converted-sale-link]');
    await convertedSaleLink.waitFor({ timeout: 10_000 });

    // Scenario 4: Void linked Sale in /app/sales -> verify QT-000001 stays CONVERTED (A3) + Duplicate
    console.log('[phase7a2-e2e] 4. Voiding converted sale & verifying quotation stays CONVERTED + Duplicate...');
    await convertedSaleLink.click();
    await salesDetail.waitFor({ timeout: 15_000 });
    await salesDetail.locator('[data-sales-open-void]').click();
    await page.locator('[data-sales-void-quotation-note]').waitFor({ timeout: 10_000 });
    await page.locator('#sales-void-reason').fill('Customer returned order in E2E');
    await page.locator('[data-sales-confirm-void]').click();
    await salesDetail.getByText(/VOIDED/).first().waitFor({ timeout: 15_000 });

    await page.goto(`${baseUrl}/#/app/quotations?quote=${q1Id}`, { waitUntil: 'networkidle' });
    await detailDialog.waitFor({ timeout: 15_000 });
    await detailDialog.locator('[data-quotation-detail-status]').getByText('Converted').waitFor({ timeout: 10_000 });

    await detailDialog.locator('[data-quotation-duplicate]').click();
    await detailDialog.getByText('QT-000002').first().waitFor({ timeout: 15_000 });
    await detailDialog.locator('[data-quotation-detail-status]').getByText('Draft').waitFor({ timeout: 10_000 });

    // Scenario 5: Delete duplicated draft QT-000002 -> Restore in Recycle Bin -> Open deep-link
    console.log('[phase7a2-e2e] 5. Deleting draft QT-000002, restoring via Recycle Bin, and checking deep-link...');
    await detailDialog.locator('[data-quotation-delete-trigger]').click();
    const delDialog = page.locator('[data-quotation-delete-dialog]');
    await delDialog.waitFor({ timeout: 10_000 });
    await delDialog.locator('[data-quotation-confirm-delete]').click();
    await delDialog.waitFor({ state: 'hidden', timeout: 15_000 });
    await detailDialog.waitFor({ state: 'hidden', timeout: 15_000 });

    // Navigate to Recycle Bin
    await page.goto(`${baseUrl}/#/app/recycle-bin`, { waitUntil: 'networkidle' });
    const binRow = page.locator('[data-recycle-row]').filter({ hasText: 'QT-000002' });
    await binRow.waitFor({ timeout: 15_000 });
    await binRow.getByRole('button', { name: 'Restore', exact: true }).click();
    await page.locator('[data-recycle-count-restored]').filter({ hasText: '1' }).waitFor({ timeout: 15_000 });
    await page.getByRole('combobox', { name: 'Status' }).click();
    await page.getByRole('option', { name: 'Restored', exact: true }).click();
    const restoredRow = page.locator('[data-recycle-row]').filter({ hasText: 'QT-000002' });
    await restoredRow.waitFor({ timeout: 15_000 });
    const openLink = restoredRow.getByRole('link', { name: 'Open', exact: true });
    await openLink.waitFor({ timeout: 15_000 });
    await openLink.click();

    await page.locator('[data-connected-quotations-workspace]').waitFor({ timeout: 15_000 });
    await detailDialog.waitFor({ timeout: 15_000 });
    await detailDialog.getByText('QT-000002').first().waitFor({ timeout: 10_000 });

    // Duplicate QT-000002 -> QT-000003 for mobile conversion banner test + ACCEPTED -> DRAFT -> SENT -> DECLINED UI coverage
    await detailDialog.locator('[data-quotation-duplicate]').click();
    await detailDialog.getByText('QT-000003').first().waitFor({ timeout: 15_000 });
    await detailDialog.locator('[data-quotation-mark-sent]').click();
    await detailDialog.locator('[data-quotation-detail-status]').getByText('Sent').waitFor({ timeout: 10_000 });
    await detailDialog.locator('[data-quotation-accept]').click();
    await detailDialog.locator('[data-quotation-detail-status]').getByText('Accepted').waitFor({ timeout: 10_000 });
    const q3Id = await page.locator('[data-quotation-row]').filter({ hasText: 'QT-000003' }).getAttribute('data-quotation-row');
    assert.ok(q3Id && q3Id.length === 26, `Expected ULID for QT-000003, got ${q3Id}`);

    await page.keyboard.press('Escape');
    await detailDialog.waitFor({ state: 'hidden', timeout: 10_000 });

    // Scenario 6: Global Search finds QT-000001 and opens detail dialog
    console.log('[phase7a2-e2e] 6. Testing Global Search discovery for QT-000001...');
    const globalSearch = page.getByRole('combobox', { name: 'Global search' });
    await globalSearch.click();
    await globalSearch.fill('QT-000001');
    const searchOpt = page.getByRole('option', { name: /QT-000001/i });
    await searchOpt.waitFor({ timeout: 10_000 });
    await searchOpt.click();
    await detailDialog.waitFor({ timeout: 15_000 });
    await detailDialog.getByText('QT-000001').first().waitFor({ timeout: 10_000 });
    await page.keyboard.press('Escape');
    await detailDialog.waitFor({ state: 'hidden', timeout: 10_000 });

    // Scenario 7: Mobile 390x844 overflow checks across Quotations (list, open editor, open detail) & POS conversion banner
    console.log('[phase7a2-e2e] 7. Checking 390x844 mobile zero horizontal overflow on /app/quotations, dialogs & POS banner...');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${baseUrl}/#/app/quotations`, { waitUntil: 'networkidle' });
    await page.locator('[data-connected-quotations-workspace]').waitFor({ timeout: 15_000 });
    const qOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(qOverflow <= 1, `Horizontal overflow on /app/quotations 390px: ${qOverflow}px`);

    // Open Editor Dialog on 390x844 and submit Quick Add Product end-to-end
    await page.locator('[data-quotations-new-trigger]').click();
    await editorDialog.waitFor({ timeout: 10_000 });
    await editorDialog.locator('[data-quotation-product-search]').click();
    await editorDialog.locator('[data-quotation-product-search]').fill('Measuring Tape 7A2');
    await editorDialog.locator('[data-quotation-quick-add-product]').waitFor({ timeout: 10_000 });
    await editorDialog.locator('[data-quotation-quick-add-product]').click();
    const quickAddDialog = page.locator('[data-quotation-quick-add-dialog]');
    await quickAddDialog.waitFor({ timeout: 10_000 });
    await quickAddDialog.locator('[data-quotation-quick-add-selling]').fill('55');
    await quickAddDialog.locator('[data-quotation-quick-add-submit]').click();
    await quickAddDialog.waitFor({ state: 'hidden', timeout: 15_000 });
    await editorDialog.locator('[data-quotation-editor-lines]').getByText('Measuring Tape 7A2').waitFor({ timeout: 10_000 });
    assert.equal(await editorDialog.locator('[data-quotation-product-search]').inputValue(), '');
    const editorOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(editorOverflow <= 1, `Horizontal overflow on Editor Dialog 390px: ${editorOverflow}px`);
    await page.keyboard.press('Escape');
    await editorDialog.waitFor({ state: 'hidden', timeout: 10_000 });

    // Open Detail Dialog on 390x844 and verify @media print resets positioning and hides #root
    await page.goto(`${baseUrl}/#/app/quotations?quote=${q1Id}`, { waitUntil: 'networkidle' });
    await detailDialog.waitFor({ timeout: 15_000 });
    await page.locator('#quotation-print').waitFor({ timeout: 15_000 });
    const detailOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(detailOverflow <= 1, `Horizontal overflow on Detail Dialog 390px: ${detailOverflow}px`);
    await page.emulateMedia({ media: 'print' });
    const printCheck = await page.evaluate(() => {
      const root = document.getElementById('root');
      const dlg = document.querySelector('[data-quotation-detail-dialog]');
      const area = document.getElementById('quotation-print');
      if (!root || !dlg || !area) return null;
      return {
        rootDisplay: getComputedStyle(root).display,
        dlgPos: getComputedStyle(dlg).position,
        dlgTranslate: getComputedStyle(dlg).translate,
        dlgScale: getComputedStyle(dlg).scale,
        areaPos: getComputedStyle(area).position,
        areaTop: area.getBoundingClientRect().top,
      };
    });
    assert.ok(printCheck, 'Missing print elements');
    assert.equal(printCheck.rootDisplay, 'none', `Expected #root hidden in print, got ${printCheck.rootDisplay}`);
    assert.equal(printCheck.dlgPos, 'static', `Expected detail dialog static in print, got ${printCheck.dlgPos}`);
    assert.equal(printCheck.dlgTranslate, 'none', `Expected detail dialog translate none in print, got ${printCheck.dlgTranslate}`);
    assert.equal(printCheck.dlgScale, 'none', `Expected detail dialog scale none in print, got ${printCheck.dlgScale}`);
    assert.equal(printCheck.areaPos, 'static', `Expected #quotation-print static in print, got ${printCheck.areaPos}`);
    assert.ok(printCheck.areaTop <= 40, `Expected #quotation-print anchored near top of print page, got ${printCheck.areaTop}`);
    await page.emulateMedia({ media: 'screen' });

    // Active POS conversion banner & cart on 390x844
    await page.goto(`${baseUrl}/#/app/pos?quotation=${q3Id}`, { waitUntil: 'networkidle' });
    await page.locator('[data-connected-pos-workspace]').waitFor({ timeout: 15_000 });
    await page.locator(`[data-pos-quotation-banner="${q3Id}"]`).waitFor({ timeout: 15_000 });
    await page.locator('[data-pos-cart-row]').first().waitFor({ timeout: 10_000 });
    const pOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(pOverflow <= 1, `Horizontal overflow on /app/pos conversion banner 390px: ${pOverflow}px`);

    // Exercise ACCEPTED -> DRAFT -> SENT -> DECLINED UI transition on QT-000003
    await page.goto(`${baseUrl}/#/app/quotations?quote=${q3Id}`, { waitUntil: 'networkidle' });
    await detailDialog.waitFor({ timeout: 15_000 });
    await detailDialog.locator('[data-quotation-return-draft]').click();
    await detailDialog.locator('[data-quotation-detail-status]').getByText('Draft').waitFor({ timeout: 10_000 });
    await detailDialog.locator('[data-quotation-mark-sent]').click();
    await detailDialog.locator('[data-quotation-detail-status]').getByText('Sent').waitFor({ timeout: 10_000 });
    await detailDialog.locator('[data-quotation-decline]').click();
    await detailDialog.locator('[data-quotation-detail-status]').getByText('Declined').waitFor({ timeout: 10_000 });
    assert.equal(await detailDialog.locator('[data-quotation-revise]').count(), 0);
    assert.equal(await detailDialog.locator('[data-quotation-convert-pos]').count(), 0);
    assert.equal(await detailDialog.locator('[data-quotation-delete-trigger]').count(), 0);

    // Scenario 8a: Viewer (sale.invoice.view only) -> read-only Quotations UI (checking restored Draft QT-000002)
    console.log('[phase7a2-e2e] 8. Verifying Viewer read-only mode & Storekeeper RBAC denial...');
    const viewerSession = await startFreshUserBrowser();
    await loginViaUi(viewerSession.page, baseUrl, viewerPhone, viewerPass);
    await viewerSession.page.goto(`${baseUrl}/#/app/quotations`, { waitUntil: 'networkidle' });
    await viewerSession.page.locator('[data-connected-quotations-workspace]').waitFor({ timeout: 15_000 });
    assert.equal(await viewerSession.page.locator('[data-quotations-new-trigger]').count(), 0, 'Viewer must NOT see New Quotation');
    const vRow = viewerSession.page.locator('[data-quotation-row]').filter({ hasText: 'QT-000002' });
    await vRow.waitFor({ timeout: 15_000 });
    const vId = await vRow.getAttribute('data-quotation-row');
    await vRow.locator(`[data-quotation-view="${vId}"]`).click();
    await viewerSession.page.locator('[data-quotation-detail-dialog]').waitFor({ timeout: 10_000 });
    assert.equal(await viewerSession.page.locator('[data-quotation-revise]').count(), 0, 'Viewer must NOT see Revise');
    assert.equal(await viewerSession.page.locator('[data-quotation-delete-trigger]').count(), 0, 'Viewer must NOT see Delete');
    assert.equal(await viewerSession.page.locator('[data-quotation-convert-pos]').count(), 0, 'Viewer must NOT see Convert');

    // Scenario 7b: Storekeeper (no sale.invoice.view) -> Denied state
    const storeSession = await startFreshUserBrowser();
    await loginViaUi(storeSession.page, baseUrl, storePhone, storePass);
    await storeSession.page.goto(`${baseUrl}/#/app/quotations`, { waitUntil: 'networkidle' });
    await storeSession.page.locator('[data-connected-quotations-denied]').waitFor({ timeout: 15_000 });

    const non403ConsoleErrors = consoleErrors.filter((m) => !m.includes('status of 403'));
    assert.equal(unexpectedErrors.length, 0, `Unexpected page/5xx errors: ${unexpectedErrors.join(' | ')}`);
    assert.equal(non403ConsoleErrors.length, 0, `Console errors: ${non403ConsoleErrors.join(' | ')}`);

    console.log('[phase7a2-e2e] ALL 8 CONNECTED QUOTATIONS + POS HANDOFF E2E SCENARIOS PASSED!');
  } catch (err) {
    if (unexpectedErrors.length) console.error('[phase7a2-e2e] unexpectedErrors:', unexpectedErrors);
    if (consoleErrors.length) console.error('[phase7a2-e2e] consoleErrors:', consoleErrors);
    if (browser) {
      for (const ctx of browser.contexts()) {
        for (const p of ctx.pages()) {
          console.error('[phase7a2-e2e] open page url:', p.url());
        }
      }
    }
    if (wranglerLogs.trim()) {
      console.error('--- wrangler dev logs (tail) ---\n' + wranglerLogs.slice(-3000));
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
  console.error('[phase7a2-e2e] FAILED:', err);
  process.exit(1);
});
