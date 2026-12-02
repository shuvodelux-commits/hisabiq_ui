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
  if (process.env.PHASE6B_E2E_PORT) return Promise.resolve(Number(process.env.PHASE6B_E2E_PORT));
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

async function loginViaUi(page, baseUrl, identifier, password) {
  await page.goto(`${baseUrl}/#/login`);
  await page.locator('#auth-phone').waitFor({ timeout: 15_000 });
  await page.locator('#auth-phone').fill(identifier);
  await page.locator('#auth-password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.locator('[data-connected-dashboard]').waitFor({ timeout: 20_000 });
}

async function main() {
  const port = await allocatePort();
  const BASE_URL = `http://127.0.0.1:${port}`;
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'hisabiq-phase6b-e2e-'));
  const buildDir = path.join(tmpDir, 'dist');
  const persistDir = path.join(tmpDir, 'wrangler-state');
  let wranglerProc = null;
  let browser = null;

  try {
    const assetsDir = process.env.PHASE6B_E2E_ASSETS_DIR || buildDir;
    if (!process.env.PHASE6B_E2E_ASSETS_DIR) {
      console.log('[phase6b-e2e] 1. Building connected bundle into disposable dir (VITE_HISABIQ_INTEGRATION_MODE=connected)...');
      runSync('npx', ['vite', 'build', '--outDir', buildDir, '--emptyOutDir'], {
        VITE_HISABIQ_INTEGRATION_MODE: 'connected',
      });
    } else {
      console.log(`[phase6b-e2e] 1. Using prebuilt assets dir ${assetsDir}...`);
    }

    console.log('[phase6b-e2e] 2. Applying local Control D1 migrations...');
    runSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'CONTROL_DB', '--local', '--persist-to', persistDir]);

    console.log(`[phase6b-e2e] 3. Starting wrangler dev on ${BASE_URL}...`);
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
        assetsDir,
        '--persist-to',
        persistDir,
        '--show-interactive-dev-session=false',
        '--var',
        'JWT_SECRET:phase6b-e2e-local-secret-do-not-use-in-prod-0123456789',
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
    let stderrBuf = '';
    wranglerProc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString();
    });

    await waitForHealth(BASE_URL);
    const healthRes = await apiJson(BASE_URL, 'GET', '/api/v1/health');
    assert.equal(healthRes.status, 200);
    assert.ok(healthRes.json.data.phase >= 6, `Expected phase >= 6, got ${healthRes.json.data.phase}`);

    // Seed Owner A + Bank + Product + Customer + Sale + Restricted Cashier
    const ownerPhone = '01760000101';
    const ownerPass = 'OwnerPass#2026!';
    const signupRes = await apiJson(BASE_URL, 'POST', '/api/v1/auth/signup', null, {
      fullName: 'Ops Owner',
      phone: ownerPhone,
      businessName: 'Dhaka Ops Traders',
      password: ownerPass,
    });
    assert.equal(signupRes.status, 201, JSON.stringify(signupRes.json));
    const ownerToken = signupRes.json.data.accessToken;

    const metaRes = await apiJson(BASE_URL, 'GET', '/api/v1/catalog/metadata-v1', ownerToken);
    assert.equal(metaRes.status, 200);
    const unitId = metaRes.json.data.units[0].id;

    const bankRes = await apiJson(
      BASE_URL,
      'POST',
      '/api/v1/money/accounts',
      ownerToken,
      { name: 'DBBL Current', type: 'BANK', openingAmountMinor: 500_000, openingDate: '2026-10-01' },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(bankRes.status, 201, JSON.stringify(bankRes.json));

    const prodRes = await apiJson(BASE_URL, 'POST', '/api/v1/products/rich', ownerToken, {
      name: 'Miniket Rice 50kg',
      nameBn: 'মিনিকেট চাল',
      productType: 'STANDARD',
      sku: 'RICE-50',
      barcode: null,
      description: null,
      baseUnitId: unitId,
      brandId: null,
      categoryId: null,
      sellingPriceMinor: 350_000,
      purchasePriceMinor: 300_000,
      minStockQty: 10_000,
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
    assert.equal(prodRes.status, 201, JSON.stringify(prodRes.json));
    const productId = prodRes.json.data.id;

    const custRes = await apiJson(
      BASE_URL,
      'POST',
      '/api/v2/parties',
      ownerToken,
      {
        selectedRole: 'CUSTOMER',
        name: 'Rahim Store',
        phone: '01760000199',
        roles: ['CUSTOMER'],
        address: null,
        guardianName: null,
        nid: null,
        email: null,
        notes: null,
        customerGroupId: null,
        creditLimitMinor: null,
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(custRes.status, 201, JSON.stringify(custRes.json));

    const suppRes = await apiJson(
      BASE_URL,
      'POST',
      '/api/v2/parties',
      ownerToken,
      {
        selectedRole: 'SUPPLIER',
        name: 'Dhaka Grain Mills',
        phone: '01760000188',
        roles: ['SUPPLIER'],
        address: null,
        guardianName: null,
        nid: null,
        email: null,
        notes: null,
        customerGroupId: null,
        creditLimitMinor: null,
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(suppRes.status, 201, JSON.stringify(suppRes.json));

    // Purchase 5 units so we have stock, then sell 2 units on partial cash
    const purchRes = await apiJson(
      BASE_URL,
      'POST',
      '/api/v1/purchases',
      ownerToken,
      {
        supplierPartyId: suppRes.json.data.id,
        lines: [{ productId, qty: 5_000, purchaseUnitId: unitId, unitPriceMinor: 300_000 }],
        payments: [],
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(purchRes.status, 201, JSON.stringify(purchRes.json));

    const acctRes = await apiJson(BASE_URL, 'GET', '/api/v1/money/accounts', ownerToken);
    const drawer = acctRes.json.accounts.find((a) => a.type === 'CASH' && a.isDrawer);
    assert.ok(drawer, 'Default cash drawer must exist');

    const saleRes = await apiJson(
      BASE_URL,
      'POST',
      '/api/v1/sales',
      ownerToken,
      {
        partyId: custRes.json.data.id,
        lines: [{ productId, qtyMilli: 2_000 }],
        payments: [{ accountCode: `CASH:${drawer.id}`, amountMinor: 400_000 }],
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(saleRes.status, 201, JSON.stringify(saleRes.json));

    // Create restricted Cashier role & staff (NO cost, NO audit, NO expenses)
    const cashierRole = await apiJson(BASE_URL, 'POST', '/api/v1/roles', ownerToken, {
      name: 'Cashier Limited',
      permissions: ['sale.invoice.view', 'cash.daily.view', 'catalog.product.view'],
    });
    assert.equal(cashierRole.status, 201, JSON.stringify(cashierRole.json));
    const cashierPhone = '01760000102';
    const cashierPass = 'CashierPass#2026!';
    const cashierUser = await apiJson(BASE_URL, 'POST', '/api/v1/users', ownerToken, {
      displayName: 'Cashier Hasan',
      phone: cashierPhone,
      password: cashierPass,
      roleId: cashierRole.json.data.id,
    });
    assert.equal(cashierUser.status, 201, JSON.stringify(cashierUser.json));

    const executablePath = resolveChromiumExecutable();
    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-gpu'],
      ...(executablePath ? { executablePath } : {}),
    });

    // === 4. OWNER DESKTOP E2E ===
    const ownerCtx = await browser.newContext({ viewport: { width: 1366, height: 860 }, reducedMotion: 'reduce' });
    const page = await ownerCtx.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => {
      console.error('[phase6b-e2e][pageerror]', e.message);
      pageErrors.push(e.message);
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.error('[phase6b-e2e][console.error]', msg.text());
    });
    page.on('requestfailed', (req) => {
      console.error('[phase6b-e2e][requestfailed]', req.url(), req.failure()?.errorText);
    });
    page.on('response', (res) => {
      if (res.status() >= 400) {
        console.error('[phase6b-e2e][http]', res.status(), res.url());
      }
      if (res.url().includes('/api/') && res.status() >= 500) {
        pageErrors.push(`5xx API: ${res.status()} ${res.url()}`);
      }
    });

    await loginViaUi(page, BASE_URL, ownerPhone, ownerPass);

    // 4a. Live Operational Dashboard
    await page.locator('[data-dashboard-kpis]').waitFor({ timeout: 15_000 });
    assert.ok(await page.locator('[data-dash-sales]').isVisible());
    assert.ok(await page.locator('[data-dash-gross-profit]').isVisible(), 'Owner must see gross profit on Dashboard');
    assert.ok(await page.locator('[data-dash-purchases]').isVisible());
    assert.ok(await page.locator('[data-dash-expenses]').isVisible());
    assert.ok(await page.locator('[data-dash-money]').isVisible());
    assert.ok(await page.locator('[data-dash-inventory]').isVisible());
    assert.equal(await page.getByText('Rahman Hardware').count(), 0, 'Zero preview fixtures on live Dashboard');

    // 4b. Connected Expenses & Categories (/app/expenses)
    await page.locator('[data-connected-dashboard]').getByRole('button', { name: /^Expenses$/i }).click();
    try {
      await page.locator('[data-connected-expenses]').waitFor({ timeout: 15_000 });
    } catch (err) {
      console.error('[phase6b-e2e][diag] URL:', page.url(), 'MAIN:', (await page.locator('main').innerText().catch(() => '')).slice(0, 500));
      throw err;
    }

    // Create, rename & archive custom category
    await page.getByRole('button', { name: /Categories/i }).click();
    await page.locator('[data-new-cat-name]').fill('Generator Fuel');
    await page.locator('[data-new-cat-bn]').fill('জেনারেটর তেল');
    await page.locator('[data-create-cat-btn]').click();
    await page.locator('[data-cat-row="Generator Fuel"]').waitFor({ timeout: 10_000 });
    await page.locator('[data-rename-cat-btn="Generator Fuel"]').click();
    await page.locator('[data-rename-cat-input]').fill('Diesel & Fuel');
    await page.locator('[data-save-rename-cat]').click();
    await page.locator('[data-cat-row="Diesel & Fuel"]').waitFor({ timeout: 10_000 });
    await page.locator('[data-archive-cat-btn="Diesel & Fuel"]').click();
    await page.locator('[data-cat-row="Diesel & Fuel"]').getByText(/Archived/i).waitFor({ timeout: 10_000 });
    await page.keyboard.press('Escape');

    // Create unpaid expense (৳1,200)
    await page.locator('[data-new-expense-btn]').click();
    await page.locator('[data-expense-title]').fill('Shop Rent Nov');
    await page.locator('[data-expense-total]').fill('1200');
    await page.locator('[data-expense-payee]').fill('Landlord Karim');
    await page.locator('[data-submit-expense]').click();
    await page.locator('[data-expense-row="EXP-000001"]').waitFor({ timeout: 15_000 });
    assert.ok(await page.locator('[data-expense-row="EXP-000001"]').getByText('UNPAID').isVisible());

    // Open Detail -> Split-Payment Settle Due (Cash ৳500 + DBBL Current BANK ৳700 = ৳1,200)
    await page.locator('[data-view-expense="EXP-000001"]').click();
    await page.locator('[data-expense-detail-dialog]').waitFor({ timeout: 10_000 });
    await page.locator('[data-open-settle-btn]').click();
    await page.locator('[data-settle-amount="0"]').fill('500');
    await page.locator('[data-add-settle-leg]').click();
    await page.locator('[data-settle-leg="1"] button[role="combobox"]').click();
    await page.getByRole('option', { name: /DBBL Current \(BANK\)/i }).click();
    await page.locator('[data-settle-amount="1"]').fill('700');
    await page.locator('[data-settle-note]').fill('Split cash + bank rent settle');
    await page.locator('[data-confirm-settle-btn]').click();
    await page.getByText('EPV-000001').waitFor({ timeout: 15_000 });
    await page.getByText('EPV-000002').waitFor({ timeout: 15_000 });
    await page.getByRole('button', { name: /^Close$/i }).first().click();
    assert.ok(await page.locator('[data-expense-row="EXP-000001"]').getByText('PAID').isVisible());

    // Create second expense (৳500) -> Void it
    await page.locator('[data-new-expense-btn]').click();
    await page.locator('[data-expense-title]').fill('Duplicate Tea Bill');
    await page.locator('[data-expense-total]').fill('500');
    await page.locator('[data-submit-expense]').click();
    await page.locator('[data-expense-row="EXP-000002"]').waitFor({ timeout: 15_000 });

    await page.locator('[data-view-expense="EXP-000002"]').click();
    await page.locator('[data-open-void-btn]').click();
    await page.locator('[data-void-reason]').fill('Entered twice');
    await page.locator('[data-confirm-void-btn]').click();
    await page.getByText(/Entered twice/i).waitFor({ timeout: 15_000 });
    await page.getByRole('button', { name: /^Close$/i }).first().click();
    assert.ok(await page.locator('[data-expense-row="EXP-000002"]').getByText(/VOIDED/i).isVisible());

    // Remount persistence check + Owner mobile 390x844 overflow check on populated /app/expenses
    await page.goto(`${BASE_URL}/#/app/dashboard`);
    await page.locator('[data-connected-dashboard]').waitFor({ timeout: 15_000 });
    await page.goto(`${BASE_URL}/#/app/expenses`);
    await page.locator('[data-expense-row="EXP-000001"]').waitFor({ timeout: 15_000 });
    await page.locator('[data-expense-row="EXP-000002"]').waitFor({ timeout: 15_000 });
    await page.setViewportSize({ width: 390, height: 844 });
    const expOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(expOverflow <= 1, `Mobile overflow on populated /app/expenses: ${expOverflow}px`);
    await page.setViewportSize({ width: 1366, height: 860 });

    // 4c. Connected Daybook (/app/daybook)
    await page.goto(`${BASE_URL}/#/app/daybook`);
    await page.locator('[data-connected-daybook]').waitFor({ timeout: 15_000 });
    await page.locator('[data-daybook-summary]').waitFor({ timeout: 10_000 });
    assert.ok(await page.locator('[data-daybook-summary]').getByText(/Balanced/i).isVisible());
    assert.ok((await page.locator('[data-daybook-row="EXPENSE"]').count()) >= 1);
    assert.ok((await page.locator('[data-daybook-row="EXPENSE_VOID"]').count()) >= 1);
    // Expand first journal entry
    await page.getByRole('button', { name: /Toggle journal lines/i }).first().click();
    await page.getByText(/DR|CR/).first().waitFor({ timeout: 5_000 });

    // 4d. Connected Audit Ledger (/app/audit-ledger) + Owner mobile 390x844 overflow check
    await page.goto(`${BASE_URL}/#/app/audit-ledger`);
    await page.locator('[data-connected-audit-ledger]').waitFor({ timeout: 15_000 });
    await page.locator('[data-audit-row="EXPENSE_VOIDED"]').waitFor({ timeout: 10_000 });
    await page.locator('[data-audit-row="EXPENSE_POSTED"]').first().waitFor({ timeout: 10_000 });
    await page.setViewportSize({ width: 390, height: 844 });
    const auditOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(auditOverflow <= 1, `Mobile overflow on populated /app/audit-ledger: ${auditOverflow}px`);
    await page.setViewportSize({ width: 1366, height: 860 });

    // 4e. Live Global Search (Bangla product + Expense jump)
    const searchInput = page.locator('header input[type="search"], header input[role="combobox"]').first();
    await searchInput.click();
    await searchInput.fill('মিনিকেট');
    await page.getByRole('option', { name: /Miniket Rice 50kg/i }).waitFor({ timeout: 10_000 });
    await searchInput.fill('EXP-000001');
    const expOpt = page.getByRole('option', { name: /EXP-000001/i });
    await expOpt.waitFor({ timeout: 10_000 });
    await expOpt.click();
    await page.locator('[data-connected-expenses]').waitFor({ timeout: 10_000 });

    assert.equal(pageErrors.length, 0, `Owner page errors: ${pageErrors.join('; ')}`);
    await ownerCtx.close();

    // 4f. MOD-005 Cash Session ON/OFF Gating on Expenses (fresh isolated BrowserContext)
    const enableCashRes = await apiJson(BASE_URL, 'POST', '/api/v1/settings/value', ownerToken, {
      key: 'cash_session_enabled',
      value: 'on',
    });
    assert.equal(enableCashRes.status, 200, JSON.stringify(enableCashRes.json));

    const cashGateCtx = await browser.newContext({ viewport: { width: 1366, height: 860 }, reducedMotion: 'reduce' });
    const cgPage = await cashGateCtx.newPage();
    const cgErrors = [];
    cgPage.on('pageerror', (e) => {
      console.error('[phase6b-e2e][pageerror]', e.message);
      cgErrors.push(e.message);
    });
    await loginViaUi(cgPage, BASE_URL, ownerPhone, ownerPass);
    await cgPage.goto(`${BASE_URL}/#/app/expenses`);
    await cgPage.locator('[data-connected-expenses]').waitFor({ timeout: 15_000 });
    // Verify SQLite persistence across fresh login too
    await cgPage.locator('[data-expense-row="EXP-000001"]').waitFor({ timeout: 15_000 });
    await cgPage.locator('[data-new-expense-btn]').click();
    await cgPage.locator('[data-expense-title]').fill('Bank Internet Bill');
    await cgPage.locator('[data-expense-total]').fill('300');
    await cgPage.locator('[data-add-expense-leg]').click();
    await cgPage.locator('[data-new-leg-amount="0"]').fill('300');
    // Default account is Cash Drawer -> Cash Session ON & closed must warn & disable submit
    await cgPage.locator('[data-expense-cash-session-warning]').waitFor({ timeout: 10_000 });
    assert.equal(await cgPage.locator('[data-submit-expense]').isDisabled(), true, 'Cash Drawer expense must be blocked when Cash Session ON & closed');
    // Switching leg to Bank unblocks submit and posts cleanly
    await cgPage.locator('[data-new-expense-leg="0"] button[role="combobox"]').click();
    await cgPage.getByRole('option', { name: /DBBL Current \(BANK\)/i }).click();
    assert.equal(await cgPage.locator('[data-submit-expense]').isDisabled(), false, 'Bank expense must be allowed when Cash Session ON & closed');
    await cgPage.locator('[data-submit-expense]').click();
    await cgPage.locator('[data-expense-row="EXP-000003"]').waitFor({ timeout: 15_000 });
    assert.equal(cgErrors.length, 0, `Cash gate page errors: ${cgErrors.join('; ')}`);
    await cashGateCtx.close();

    const disableCashRes = await apiJson(BASE_URL, 'POST', '/api/v1/settings/value', ownerToken, {
      key: 'cash_session_enabled',
      value: 'off',
    });
    assert.equal(disableCashRes.status, 200);

    // === 5. RESTRICTED CASHIER RBAC & COST REDACTION + MOBILE (390x844) ===
    const cashierCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
    const cPage = await cashierCtx.newPage();
    const cashierErrors = [];
    cPage.on('pageerror', (e) => cashierErrors.push(e.message));

    await loginViaUi(cPage, BASE_URL, cashierPhone, cashierPass);
    await cPage.locator('[data-dashboard-kpis]').waitFor({ timeout: 15_000 });
    const dashOverflow = await cPage.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(dashOverflow <= 1, `Mobile overflow on /app/dashboard: ${dashOverflow}px`);
    assert.ok(await cPage.locator('[data-dash-sales]').isVisible(), 'Cashier sees Sales Today');
    assert.equal(await cPage.locator('[data-dash-gross-profit]').count(), 0, 'Cashier must NOT see Gross Profit');
    assert.equal(await cPage.locator('[data-dash-purchases]').count(), 0, 'Cashier must NOT see Purchases Today');
    assert.equal(await cPage.locator('[data-dash-expenses]').count(), 0, 'Cashier must NOT see Expenses Today');

    // Restricted Global Search must NEVER surface Expenses for Cashier
    const cSearch = cPage.locator('header input[type="search"], header input[role="combobox"]').first();
    await cSearch.click();
    await cSearch.fill('EXP-000001');
    await cPage.getByText(/No matching records/i).waitFor({ timeout: 10_000 });

    // Restricted /app/expenses & /app/audit-ledger render honest access-restricted panels
    await cPage.goto(`${BASE_URL}/#/app/expenses`);
    await cPage.getByText(/Expenses access restricted/i).waitFor({ timeout: 10_000 });
    await cPage.goto(`${BASE_URL}/#/app/audit-ledger`);
    await cPage.getByText(/Audit Ledger restricted/i).waitFor({ timeout: 10_000 });

    // Restricted Daybook shows balanced entries with zero PURCHASE/COGS leakage
    await cPage.goto(`${BASE_URL}/#/app/daybook`);
    await cPage.locator('[data-connected-daybook]').waitFor({ timeout: 15_000 });
    const daybookOverflow = await cPage.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(daybookOverflow <= 1, `Mobile overflow on /app/daybook: ${daybookOverflow}px`);
    assert.equal(await cPage.locator('[data-daybook-row="PURCHASE"]').count(), 0, 'Cashier Daybook must hide PURCHASE');

    assert.equal(cashierErrors.length, 0, `Cashier page errors: ${cashierErrors.join('; ')}`);
    await cashierCtx.close();

    console.log('[phase6b-e2e] PASS: All Phase 6B Connected Expenses, Dashboard, Daybook, Audit Ledger & Global Search E2E assertions succeeded.');
    if (stderrBuf.includes('ERROR')) {
      console.warn('[phase6b-e2e] wrangler stderr notes:', stderrBuf.slice(0, 500));
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (wranglerProc && wranglerProc.pid && !wranglerProc.killed) {
      try {
        process.kill(-wranglerProc.pid, 'SIGTERM');
      } catch {
        wranglerProc.kill('SIGTERM');
      }
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[phase6b-e2e] FAIL:', err);
  process.exit(1);
});
