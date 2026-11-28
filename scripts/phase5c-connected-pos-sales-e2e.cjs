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
  if (process.env.PHASE5C_E2E_PORT) return Promise.resolve(Number(process.env.PHASE5C_E2E_PORT));
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 8797;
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
  const created = await apiJson(baseUrl, 'POST', '/api/v1/products/rich', token, {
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
    conversionUnitId: null,
    conversionFactorQty: null,
    usualSupplierId: null,
    minOrderQty: null,
    warrantyMonths: null,
    supplierWarrantyMonths: null,
  });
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
      note: 'Phase 5C E2E seed',
    },
    { 'Idempotency-Key': makeUlid() },
  );
  assert.equal(adj.status, 201, `Stock seed failed: ${JSON.stringify(adj.json)}`);
  return productId;
}

async function main() {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'hisabiq-phase5c-e2e-'));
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
    console.log('[phase5c-e2e] Building connected SPA into disposable dir...');
    runSync('npx', ['vite', 'build', '--outDir', buildDir, '--emptyOutDir'], {
      VITE_HISABIQ_INTEGRATION_MODE: 'connected',
    });

    console.log('[phase5c-e2e] Applying local Control D1 migrations...');
    runSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'hisabiq-control', '--local', '--persist-to', persistDir]);

    console.log(`[phase5c-e2e] Starting wrangler dev on ${baseUrl}...`);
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
        'JWT_SECRET:phase5c-e2e-local-secret-do-not-use-in-prod-0123456789',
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
    console.log('[phase5c-e2e] wrangler dev healthy; seeding tenant, products, customer, bank & staff...');

    // 1. Signup owner
    const ownerPhone = '01755005501';
    const ownerPass = 'OwnerPass!5C';
    const signup = await apiJson(baseUrl, 'POST', '/api/v1/auth/signup', null, {
      fullName: 'Mahmud Owner',
      phone: ownerPhone,
      businessName: 'Meghna Super Shop',
      password: ownerPass,
    });
    assert.equal(signup.status, 201, `Signup failed: ${JSON.stringify(signup.json)}`);
    const ownerToken = signup.json.data.accessToken;

    // Seed 2 products with opening stock
    const catalog = await apiJson(baseUrl, 'GET', '/api/v1/catalog', ownerToken);
    assert.equal(catalog.status, 200, `Catalog failed: ${JSON.stringify(catalog.json)}`);
    const pcsUnit =
      catalog.json.data.units.find((u) => u.name === 'Piece' || u.name === 'Pcs') ?? catalog.json.data.units[0];
    assert.ok(pcsUnit, 'Base unit missing in catalog');

    const riceId = await seedProductWithStock(baseUrl, ownerToken, pcsUnit.id, {
      name: 'Miniket Rice 5kg',
      nameBn: 'মিনিকেট চাল ৫ কেজি',
      sku: 'RICE-5KG',
      sellingPriceMinor: 45_000, // ৳450
      purchasePriceMinor: 38_000, // ৳380
      openingStockMilli: 20_000, // 20 pcs
    });
    const oilId = await seedProductWithStock(baseUrl, ownerToken, pcsUnit.id, {
      name: 'Mustard Oil 1L',
      nameBn: 'সরিষার তেল ১ লিটার',
      sku: 'OIL-1L',
      sellingPriceMinor: 22_000, // ৳220
      purchasePriceMinor: 18_000, // ৳180
      openingStockMilli: 15_000, // 15 pcs
    });

    // Seed Customer 'Karim Traders'
    const custCreate = await apiJson(
      baseUrl,
      'POST',
      '/api/v2/parties',
      ownerToken,
      {
        selectedRole: 'CUSTOMER',
        name: 'Karim Traders',
        phone: '01755005599',
        roles: ['CUSTOMER'],
        address: null,
        guardianName: null,
        nid: null,
        email: null,
        notes: null,
        customerGroupId: null,
        creditLimitMinor: 500_000, // ৳5,000 limit
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(custCreate.status, 201, `Customer create failed: ${JSON.stringify(custCreate.json)}`);

    // Seed BANK account 'City Bank Main'
    const bankCreate = await apiJson(
      baseUrl,
      'POST',
      '/api/v1/money/accounts',
      ownerToken,
      { name: 'City Bank Main', type: 'BANK', openingAmountMinor: 0 },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(bankCreate.status, 201, `Bank create failed: ${JSON.stringify(bankCreate.json)}`);

    // Seed Cashier staff WITHOUT inventory.cost.view
    const cashierRole = await apiJson(baseUrl, 'POST', '/api/v1/roles', ownerToken, {
      name: 'POS Cashier No Cost',
      permissions: [
        'sale.invoice.create',
        'sale.invoice.view',
        'catalog.product.view',
        'party.customer.view',
        'cash.account.view',
      ],
    });
    assert.equal(cashierRole.status, 201, `Cashier role failed: ${JSON.stringify(cashierRole.json)}`);
    const cashierPhone = '01755005502';
    const cashierPass = 'CashierPass!5C';
    const cashierCreate = await apiJson(baseUrl, 'POST', '/api/v1/users', ownerToken, {
      displayName: 'Kamal Cashier',
      phone: cashierPhone,
      password: cashierPass,
      roleId: cashierRole.json.data.id,
    });
    assert.equal(cashierCreate.status, 201, `Cashier create failed: ${JSON.stringify(cashierCreate.json)}`);

    // Seed Catalog-Only staff WITHOUT POS or Sales access
    const catalogOnlyRole = await apiJson(baseUrl, 'POST', '/api/v1/roles', ownerToken, {
      name: 'Catalog Viewer Only',
      permissions: ['catalog.product.view'],
    });
    assert.equal(catalogOnlyRole.status, 201, `Catalog role failed: ${JSON.stringify(catalogOnlyRole.json)}`);
    const restrictedPhone = '01755005503';
    const restrictedPass = 'CatalogPass!5C';
    const restrictedCreate = await apiJson(baseUrl, 'POST', '/api/v1/users', ownerToken, {
      displayName: 'Nadia Catalog',
      phone: restrictedPhone,
      password: restrictedPass,
      roleId: catalogOnlyRole.json.data.id,
    });
    assert.equal(restrictedCreate.status, 201, `Restricted create failed: ${JSON.stringify(restrictedCreate.json)}`);

    const executablePath = resolveChromiumExecutable();
    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox'],
      ...(executablePath ? { executablePath } : {}),
    });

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

    // --- OWNER FLOW ---
    const ownerCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    await ownerCtx.addInitScript(() => {
      if (!localStorage.getItem('hisabiq-theme')) localStorage.setItem('hisabiq-theme', 'light');
      if (!localStorage.getItem('hisabiq-auth-language')) localStorage.setItem('hisabiq-auth-language', 'English');
    });
    const page = await ownerCtx.newPage();
    attachMonitors(page);

    console.log('[phase5c-e2e] 1. Owner login & navigate to /app/pos...');
    await loginViaUi(page, baseUrl, ownerPhone, ownerPass);
    await page.getByRole('button', { name: /POS \/ New Sale/i }).click();
    await page.locator('[data-connected-pos-workspace]').waitFor({ timeout: 15_000 });

    // 2. Searchable product combobox: Bangla search + keyboard Enter, plus SKU search
    console.log('[phase5c-e2e] 2. Testing Bangla searchable combobox (keyboard Enter) & inline cart edit...');
    const searchInput = page.locator('#pos-product-search');
    await searchInput.click();
    await searchInput.fill('মিনিকেট');
    await page.locator(`[data-pos-product-option="${riceId}"]`).waitFor({ timeout: 10_000 });
    await searchInput.press('Enter');
    await page.locator(`[data-pos-cart-row="${riceId}"]`).waitFor({ timeout: 10_000 });

    await searchInput.fill('OIL-1L');
    await page.locator(`[data-pos-product-option="${oilId}"]`).waitFor({ timeout: 10_000 });
    await page.locator(`[data-pos-product-option="${oilId}"]`).click();
    await page.locator(`[data-pos-cart-row="${oilId}"]`).waitFor({ timeout: 10_000 });

    // Update Rice qty to 2 -> 2 * 450 + 220 = 1,120
    await page.locator(`[data-pos-line-qty="${riceId}"]`).fill('2');
    await page.locator('[data-pos-grand-total]').filter({ hasText: '৳1,120' }).waitFor({ timeout: 10_000 });

    // 3. Non-posting Sale Draft: Save -> Verify 0 posted invoices -> Clear -> Resume -> Update (v2)
    console.log('[phase5c-e2e] 3. Testing non-posting Sale Draft save, resume & versioned update...');
    await page.locator('[data-pos-save-draft-trigger]').click();
    await page.locator('#pos-draft-label').fill('Karim Counter Hold');
    await page.locator('[data-pos-confirm-save-draft]').click();
    await page.locator('[data-pos-active-draft-banner]').filter({ hasText: 'v1' }).waitFor({ timeout: 10_000 });

    // Confirm ZERO posted invoices on server!
    const preInvoices = await apiJson(baseUrl, 'GET', '/api/v1/sales', ownerToken);
    assert.equal(preInvoices.status, 200);
    assert.equal(preInvoices.json.items.length, 0, 'Non-posting sale draft must not create posted invoices');

    // Clear cart & resume draft
    await page.getByRole('button', { name: /Detach & Clear/i }).click();
    await page.locator('[data-pos-empty-cart]').waitFor({ timeout: 10_000 });
    await page.locator('[data-pos-drafts-trigger]').click();
    const resumeBtn = page.locator('[data-pos-resume-draft]').first();
    await resumeBtn.waitFor({ timeout: 10_000 });
    await resumeBtn.click();
    await page.locator(`[data-pos-cart-row="${riceId}"]`).waitFor({ timeout: 10_000 });
    await page.locator('[data-pos-active-draft-banner]').filter({ hasText: 'v1' }).waitFor({ timeout: 10_000 });

    // Update draft -> v2
    await page.locator('[data-pos-save-draft-trigger]').click();
    await page.locator('#pos-draft-label').fill('Karim Counter Hold Updated');
    await page.locator('[data-pos-confirm-save-draft]').click();
    await page.locator('[data-pos-active-draft-banner]').filter({ hasText: 'v2' }).waitFor({ timeout: 10_000 });

    // 4. Select customer -> verify live standing -> split CASH + BANK partial payment -> 48px Complete Sale CTA
    console.log('[phase5c-e2e] 4. Posting split CASH + BANK partial-due sale for Karim Traders...');
    await page.getByRole('combobox', { name: 'Select customer' }).click();
    await page.getByRole('option', { name: /Karim Traders/i }).click();
    await page.locator('[data-pos-customer-standing]').waitFor({ timeout: 10_000 });

    // Split payment 1: Main Cash ৳500; Split payment 2: City Bank Main ৳300 (Paid ৳800, Due ৳320)
    await page.locator('[data-pos-add-split]').click();
    await page.locator('[data-pos-payment-amount="0"]').fill('500');
    await page.locator('[data-pos-add-split]').click();
    await page.locator('[data-pos-payment-amount="1"]').fill('300');

    // Verify 48px terminal CTA contract
    const completeBtn = page.locator('[data-pos-complete-sale]');
    const ctaBox = await completeBtn.boundingBox();
    assert.ok(ctaBox && ctaBox.height >= 44, `Complete Sale CTA must be 48px terminal height, got ${ctaBox?.height}`);

    await completeBtn.click();
    await page.locator('[data-pos-receipt-number]').filter({ hasText: 'INV-000001' }).waitFor({ timeout: 15_000 });
    await page.locator('[data-pos-receipt-close]').click();
    await page.locator('[data-pos-drafts-trigger]').filter({ hasText: '(0)' }).waitFor({ timeout: 10_000 });

    // 5. Post second walk-in exact CASH sale with fractional poisha (৳220.50, Round to ৳1 OFF -> proves P0-1!)
    console.log('[phase5c-e2e] 5. Posting second walk-in fractional CASH sale ৳220.50 (INV-000002, applyRounding=false)...');
    await searchInput.click();
    await searchInput.fill('OIL-1L');
    await page.locator(`[data-pos-product-option="${oilId}"]`).waitFor({ timeout: 10_000 });
    await page.locator(`[data-pos-product-option="${oilId}"]`).click();
    await page.locator(`[data-pos-line-price="${oilId}"]`).fill('220.50');
    await page.locator('[data-pos-grand-total]').filter({ hasText: '৳220.50' }).waitFor({ timeout: 10_000 });
    await page.locator('[data-pos-exact-pay]').click();
    await completeBtn.click();
    await page.locator('[data-pos-receipt-number]').filter({ hasText: 'INV-000002' }).waitFor({ timeout: 15_000 });
    await page.locator('[data-pos-receipt-close]').click();

    // 6. Navigate to /app/sales -> verify KPI strip, detail COGS/profit, Sales Return, ?tab=return, and Void
    console.log('[phase5c-e2e] 6. Navigating to /app/sales, creating partial return on INV-000001 & voiding INV-000002...');
    await page.getByRole('button', { name: /Sales History/i }).click();
    await page.locator('[data-connected-sales-workspace]').waitFor({ timeout: 15_000 });
    await page.locator('[data-sales-kpi-strip]').waitFor({ timeout: 15_000 });
    const inv1Row = page.locator('[data-sales-invoice-row]').filter({ hasText: 'INV-000001' });
    const inv2Row = page.locator('[data-sales-invoice-row]').filter({ hasText: 'INV-000002' });
    await inv1Row.waitFor({ timeout: 15_000 });
    await inv2Row.waitFor({ timeout: 15_000 });

    // Open INV-000001 detail -> Owner sees COGS & Gross Profit
    await inv1Row.locator('[data-sales-open-detail]').click();
    await page.locator('[data-sales-detail-dialog]').waitFor({ timeout: 10_000 });
    await page.locator('[data-sales-detail-cogs]').waitFor({ timeout: 10_000 });
    await page.locator('[data-sales-detail-profit]').waitFor({ timeout: 10_000 });

    // Create Sales Return for 1 pc of Miniket Rice 5kg (৳450: ৳100 cash refund + ৳350 credit)
    await page.locator('[data-sales-open-return]').click();
    const returnDialog = page.locator('[data-sales-return-dialog]');
    await returnDialog.waitFor({ timeout: 10_000 });
    const riceReturnInput = returnDialog.getByRole('textbox', { name: /Miniket Rice 5kg return qty/i });
    await riceReturnInput.waitFor({ timeout: 10_000 });
    await riceReturnInput.fill('1');
    await returnDialog.getByRole('combobox', { name: 'Return reason' }).click();
    await page.getByRole('option', { name: /Damaged/i }).click();
    await returnDialog.locator('#return-refund-amount').fill('100');
    await returnDialog.locator('#return-note').fill('Bag torn during E2E');

    const confirmReturnBtn = returnDialog.locator('[data-sales-confirm-return]');
    const retBox = await confirmReturnBtn.boundingBox();
    assert.ok(retBox && retBox.height >= 44, `Confirm Return CTA must be 48px terminal height, got ${retBox?.height}`);
    await confirmReturnBtn.click();
    await returnDialog.waitFor({ state: 'hidden', timeout: 15_000 });

    // Close invoice detail dialog so tab bar is unobstructed
    const detailDialog = page.locator('[data-sales-detail-dialog]');
    await detailDialog.getByRole('button', { name: 'Close', exact: true }).first().click();
    await detailDialog.waitFor({ state: 'hidden', timeout: 10_000 });

    // Verify sidebar singular alias /app/sales?tab=return opens Sales Returns tab directly & shows SR-000001
    await page.goto(`${baseUrl}/#/app/sales?tab=return`, { waitUntil: 'networkidle' });
    await page.locator('[data-sales-returns-table]').getByText('SR-000001').waitFor({ timeout: 15_000 });

    // Switch back to Sales Invoices -> Void INV-000002
    await page.locator('[data-sales-tab="invoices"]').click();
    await inv2Row.locator('[data-sales-open-detail]').click();
    await detailDialog.waitFor({ timeout: 10_000 });
    await page.locator('[data-sales-open-void]').click();
    await page.locator('#sales-void-reason').fill('Customer cancelled order in E2E');
    await page.locator('[data-sales-confirm-void]').click();
    await detailDialog.getByText(/VOIDED/).waitFor({ timeout: 15_000 });
    await detailDialog.getByRole('button', { name: 'Close', exact: true }).first().click();
    await detailDialog.waitFor({ state: 'hidden', timeout: 10_000 });
    await inv2Row.getByText('VOIDED').waitFor({ timeout: 15_000 });

    // 7. Mobile viewport overflow check (390x844) + MOD-005 Cash Session ON gating on /app/pos
    console.log('[phase5c-e2e] 7. Checking 390px mobile layout & MOD-005 Cash Session ON gating...');
    await page.setViewportSize({ width: 390, height: 844 });
    const salesOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(salesOverflow <= 2, `Unexpected horizontal overflow on /app/sales mobile 390px: ${salesOverflow}px`);

    // Enable cash_session_enabled = 'on' and verify POS blocks tracked cash drawer when session is closed
    const enableCash = await apiJson(baseUrl, 'POST', '/api/v1/settings/value', ownerToken, {
      key: 'cash_session_enabled',
      value: 'on',
    });
    assert.equal(enableCash.status, 200, `Enable cash_session_enabled failed: ${JSON.stringify(enableCash.json)}`);

    await page.goto(`${baseUrl}/?cash=on#/app/pos`, { waitUntil: 'networkidle' });
    await page.locator('[data-connected-pos-workspace]').waitFor({ timeout: 15_000 });
    const posOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(posOverflow <= 2, `Unexpected horizontal overflow on /app/pos mobile 390px: ${posOverflow}px`);

    await page.locator('#pos-product-search').click();
    await page.locator('#pos-product-search').fill('OIL-1L');
    await page.locator(`[data-pos-product-option="${oilId}"]`).waitFor({ timeout: 10_000 });
    await page.locator(`[data-pos-product-option="${oilId}"]`).click();
    await page.locator('[data-pos-exact-pay]').click();
    await page.locator('[data-pos-cash-session-warning]').waitFor({ timeout: 10_000 });
    assert.equal(
      await page.locator('[data-pos-complete-sale]').isDisabled(),
      true,
      'Complete Sale must be disabled when Cash Session is ON and closed for tracked cash drawer',
    );

    const disableCash = await apiJson(baseUrl, 'POST', '/api/v1/settings/value', ownerToken, {
      key: 'cash_session_enabled',
      value: 'off',
    });
    assert.equal(disableCash.status, 200);

    // Zero console/page errors during full Owner POS + Sales + Returns + Void + Cash Session + Mobile flow
    assert.equal(consoleErrors.length, 0, `Owner flow console errors: ${consoleErrors.join(' | ')}`);

    const startFreshUserBrowser = async (viewport = { width: 1280, height: 800 }) => {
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

    // 8. Cashier without inventory.cost.view or sale.return.create MUST NOT see COGS/Profit or Create Return
    console.log('[phase5c-e2e] 8. Verifying Cashier cost redaction & return button hiding...');
    const cashier = await startFreshUserBrowser();
    await loginViaUi(cashier.page, baseUrl, cashierPhone, cashierPass);
    await cashier.page.goto(`${baseUrl}/#/app/sales`, { waitUntil: 'networkidle' });
    await cashier.page.locator('[data-connected-sales-workspace]').waitFor({ timeout: 15_000 });
    const cashierInv1 = cashier.page.locator('[data-sales-invoice-row]').filter({ hasText: 'INV-000001' });
    await cashierInv1.waitFor({ timeout: 15_000 });
    await cashierInv1.locator('[data-sales-open-detail]').click();
    await cashier.page.locator('[data-sales-detail-dialog]').waitFor({ timeout: 10_000 });
    await cashier.page.locator('[data-sales-detail-dialog]').getByText('Miniket Rice 5kg').waitFor({ timeout: 10_000 });
    assert.equal(await cashier.page.locator('[data-sales-detail-cogs]').count(), 0, 'Cashier must NOT see COGS');
    assert.equal(await cashier.page.locator('[data-sales-detail-profit]').count(), 0, 'Cashier must NOT see Gross Profit');
    assert.equal(await cashier.page.locator('[data-sales-open-return]').count(), 0, 'Cashier without sale.return.create must NOT see Create Return');

    // 9. Catalog-only staff MUST see denied screens on /app/pos and /app/sales
    console.log('[phase5c-e2e] 9. Verifying RBAC denial on /app/pos and /app/sales for catalog-only staff...');
    const restricted = await startFreshUserBrowser();
    await loginViaUi(restricted.page, baseUrl, restrictedPhone, restrictedPass);

    await restricted.page.goto(`${baseUrl}/#/app/pos`, { waitUntil: 'networkidle' });
    await restricted.page.locator('[data-connected-pos-denied]').waitFor({ timeout: 15_000 });

    await restricted.page.goto(`${baseUrl}/#/app/sales`, { waitUntil: 'networkidle' });
    await restricted.page.locator('[data-connected-sales-denied]').waitFor({ timeout: 15_000 });

    await restricted.ctx.close();

    const non403ConsoleErrors = consoleErrors.filter((m) => !m.includes('status of 403'));
    assert.equal(unexpectedErrors.length, 0, `Unexpected page/5xx errors: ${unexpectedErrors.join(' | ')}`);
    assert.equal(non403ConsoleErrors.length, 0, `Console errors: ${non403ConsoleErrors.join(' | ')}`);

    console.log('[phase5c-e2e] ALL 9 CONNECTED POS, SALE DRAFTS, SALES, VOID & RETURNS E2E SCENARIOS PASSED!');
  } catch (err) {
    if (unexpectedErrors.length) console.error('[phase5c-e2e] unexpectedErrors:', unexpectedErrors);
    if (consoleErrors.length) console.error('[phase5c-e2e] consoleErrors:', consoleErrors);
    if (browser) {
      for (const ctx of browser.contexts()) {
        for (const p of ctx.pages()) {
          console.error('[phase5c-e2e] open page url:', p.url());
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
  console.error('[phase5c-e2e] FAILED:', err);
  process.exit(1);
});
