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
  if (process.env.PHASE4D_E2E_PORT) return Promise.resolve(Number(process.env.PHASE4D_E2E_PORT));
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 8796;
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

async function main() {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'hisabiq-phase4d-e2e-'));
  const buildDir = path.join(tmpDir, 'dist');
  const persistDir = path.join(tmpDir, 'wrangler-state');

  const port = await allocatePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let wranglerProc = null;
  let browser = null;

  const unexpectedErrors = [];
  const consoleErrors = [];
  const legacyBankRequests = [];
  let wranglerLogs = '';

  try {
    console.log('[phase4d-e2e] Building connected SPA into disposable dir...');
    runSync('npx', ['vite', 'build', '--outDir', buildDir, '--emptyOutDir'], {
      VITE_HISABIQ_INTEGRATION_MODE: 'connected',
    });

    console.log('[phase4d-e2e] Applying local Control D1 migrations...');
    runSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'hisabiq-control', '--local', '--persist-to', persistDir]);

    console.log(`[phase4d-e2e] Starting wrangler dev on ${baseUrl}...`);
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
        'JWT_SECRET:phase4d-e2e-local-secret-do-not-use-in-prod-0123456789',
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
    console.log('[phase4d-e2e] wrangler dev healthy; seeding owner, customer, supplier & restricted staff...');

    // 1. Signup owner + enable cash_session_enabled = 'on' + seed customer & supplier
    const ownerPhone = '01744004401';
    const ownerPass = 'OwnerPass!4D';
    const signup = await apiJson(baseUrl, 'POST', '/api/v1/auth/signup', null, {
      fullName: 'Anisur Owner',
      phone: ownerPhone,
      businessName: 'Padma Hardware Store',
      password: ownerPass,
    });
    assert.equal(signup.status, 201, `Signup failed: ${JSON.stringify(signup.json)}`);
    const ownerToken = signup.json.data.accessToken;

    const enableCash = await apiJson(baseUrl, 'POST', '/api/v1/settings/value', ownerToken, {
      key: 'cash_session_enabled',
      value: 'on',
    });
    assert.equal(enableCash.status, 200, `Enable cash session failed: ${JSON.stringify(enableCash.json)}`);

    const customerCreate = await apiJson(
      baseUrl,
      'POST',
      '/api/v2/parties',
      ownerToken,
      {
        selectedRole: 'CUSTOMER',
        name: 'Karim Traders',
        phone: '01755005501',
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
    assert.equal(customerCreate.status, 201, `Customer create failed: ${JSON.stringify(customerCreate.json)}`);
    const customerId = customerCreate.json.data.id;

    // Historical non-cash opening receivable ৳5,000 for Karim Traders
    const custOpening = await apiJson(
      baseUrl,
      'POST',
      `/api/v2/parties/${customerId}/opening`,
      ownerToken,
      {
        role: 'CUSTOMER',
        direction: 'RECEIVABLE',
        amountMinor: 500_000,
        businessDate: '2026-10-01',
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(custOpening.status, 201, `Customer opening failed: ${JSON.stringify(custOpening.json)}`);

    const supplierCreate = await apiJson(
      baseUrl,
      'POST',
      '/api/v2/parties',
      ownerToken,
      {
        selectedRole: 'SUPPLIER',
        name: 'Padma Supply',
        phone: '01755005502',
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
    assert.equal(supplierCreate.status, 201, `Supplier create failed: ${JSON.stringify(supplierCreate.json)}`);
    const supplierId = supplierCreate.json.data.id;

    const suppOpening = await apiJson(
      baseUrl,
      'POST',
      `/api/v2/parties/${supplierId}/opening`,
      ownerToken,
      {
        role: 'SUPPLIER',
        direction: 'PAYABLE',
        amountMinor: 400_000,
        businessDate: '2026-10-01',
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(suppOpening.status, 201, `Supplier opening failed: ${JSON.stringify(suppOpening.json)}`);

    // Create restricted custom role (cash.account.view + cash.daily.view ONLY; NO bank.account.view, NO manage/transfer)
    const cashViewerRole = await apiJson(baseUrl, 'POST', '/api/v1/roles', ownerToken, {
      name: 'Cash Viewer Only',
      permissions: ['cash.account.view', 'cash.daily.view'],
    });
    assert.equal(cashViewerRole.status, 201, `Custom role failed: ${JSON.stringify(cashViewerRole.json)}`);
    const staffPhone = '01744004402';
    const staffPass = 'StaffPass!4D';
    const staffCreate = await apiJson(baseUrl, 'POST', '/api/v1/users', ownerToken, {
      displayName: 'Rafiq Cash Viewer',
      phone: staffPhone,
      password: staffPass,
      roleId: cashViewerRole.json.data.id,
    });
    assert.equal(staffCreate.status, 201, `Staff create failed: ${JSON.stringify(staffCreate.json)}`);

    const executablePath = resolveChromiumExecutable();
    browser = await chromium.launch({
      headless: true,
      args: ['--disable-dev-shm-usage'],
      ...(executablePath ? { executablePath } : {}),
    });

    // --- OWNER FLOW ---
    const ownerCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    await ownerCtx.addInitScript(() => {
      if (!localStorage.getItem('hisabiq-theme')) localStorage.setItem('hisabiq-theme', 'light');
      if (!localStorage.getItem('hisabiq-auth-language')) localStorage.setItem('hisabiq-auth-language', 'English');
    });
    const page = await ownerCtx.newPage();
    page.on('pageerror', (err) => unexpectedErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('request', (req) => {
      if (req.url().includes('/api/bank/')) legacyBankRequests.push(req.url());
    });

    console.log('[phase4d-e2e] 1. Owner login & navigate to /app/finance...');
    await loginViaUi(page, baseUrl, ownerPhone, ownerPass);
    await page.getByRole('button', { name: /Finance & Counter/i }).click();
    await page.locator('[data-connected-finance-workspace]').waitFor({ timeout: 15_000 });
    await page.locator('[data-finance-panel="accounts"]').waitFor({ timeout: 15_000 });

    // 2. Create Bank account (৳50,000 opening) & MFS account (৳10,000 opening) WITHOUT starting cash session!
    console.log('[phase4d-e2e] 2. Creating City Bank Main & Shop bKash with non-cash opening balances...');
    await page.locator('[data-open-add-account-btn]').click();
    await page.locator('[data-connected-money-account-dialog]').waitFor({ timeout: 10_000 });
    await page.locator('[data-money-account-name]').fill('City Bank Main');
    await page.locator('[data-money-account-holder]').fill('Padma Hardware');
    await page.locator('[data-money-account-reference]').fill('11002200');
    await page.locator('[data-money-account-opening]').fill('50000');
    await page.locator('[data-money-account-opening-date]').fill('2026-10-01');
    await page.locator('[data-money-account-submit]').click();
    await page.locator('[data-connected-money-account-dialog]').waitFor({ state: 'hidden', timeout: 15_000 });

    await page.locator('[data-kpi-bank]').filter({ hasText: '৳50,000' }).waitFor({ timeout: 15_000 });

    // Create MFS account
    await page.locator('[data-open-add-account-btn]').click();
    await page.locator('[data-connected-money-account-dialog]').waitFor({ timeout: 10_000 });
    await page.locator('[data-money-account-name]').fill('Shop bKash');
    // Select MFS in AppSelect
    await page.locator('[data-connected-money-account-dialog]').getByRole('combobox').click();
    await page.getByRole('option', { name: /Mobile Banking/i }).click();
    await page.locator('[data-money-account-reference]').fill('01700000001');
    await page.locator('[data-money-account-opening]').fill('10000');
    await page.locator('[data-money-account-opening-date]').fill('2026-10-01');
    await page.locator('[data-money-account-submit]').click();
    await page.locator('[data-connected-money-account-dialog]').waitFor({ state: 'hidden', timeout: 15_000 });

    await page.locator('[data-kpi-mfs]').filter({ hasText: '৳10,000' }).waitFor({ timeout: 15_000 });

    // 3. View Bank statement via ConnectedMoneyAccountActionDialog
    console.log('[phase4d-e2e] 3. Inspecting live City Bank Main statement...');
    const bankRow = page.locator('[data-money-account-row]').filter({ hasText: 'City Bank Main' });
    await bankRow.locator('[data-view-statement-btn]').click();
    const stmtDialog = page.getByRole('dialog');
    await stmtDialog.waitFor({ timeout: 10_000 });
    await stmtDialog.getByText('৳50,000').first().waitFor({ timeout: 15_000 });
    await page.keyboard.press('Escape');
    await stmtDialog.waitFor({ state: 'hidden', timeout: 10_000 });

    // 4. Start Cash Session via TopBar Cash pill with ৳5,000 from OWNER_CURRENT_ACCOUNT
    console.log('[phase4d-e2e] 4. Starting Cash Day via TopBar Cash Session pill...');
    const cashPill = page.getByRole('button', { name: /Start cash session/i });
    await cashPill.waitFor({ timeout: 15_000 });
    await cashPill.click();
    const cashDialog = page.getByRole('dialog');
    await cashDialog.waitFor({ timeout: 10_000 });
    await cashDialog.getByRole('textbox', { name: 'Opening cash' }).fill('5000');
    await cashDialog.getByRole('combobox').click();
    await page.getByRole('option', { name: /Owner put in/i }).click();
    await cashDialog.getByRole('button', { name: /Start session/i }).click();
    await cashDialog.waitFor({ state: 'hidden', timeout: 15_000 });

    // TopBar pill updates to show live expected cash ৳5,000!
    await page.getByRole('button', { name: /Count \/ close cash session/i }).filter({ hasText: '৳5,000' }).waitFor({ timeout: 15_000 });

    // 5. Contra Account Transfer: City Bank Main -> Main Cash (৳2,500)
    console.log('[phase4d-e2e] 5. Posting contra transfer City Bank Main -> Main Cash (৳2,500)...');
    await page.locator('[data-open-transfer-btn]').click();
    const transferDialog = page.locator('[data-connected-transfer-dialog]');
    await transferDialog.waitFor({ timeout: 10_000 });
    const combos = transferDialog.getByRole('combobox');
    // From: City Bank Main
    await combos.nth(0).click();
    await page.getByRole('option', { name: /City Bank Main/i }).click();
    // To: Main Cash
    await combos.nth(1).click();
    await page.getByRole('option', { name: /Main Cash/i }).click();
    await transferDialog.locator('[data-transfer-amount]').fill('2500');
    await transferDialog.locator('[data-transfer-reference]').fill('TRF-4D-1');
    await transferDialog.locator('[data-transfer-review-btn]').click();
    await transferDialog.locator('[data-transfer-review-box]').waitFor({ timeout: 5_000 });
    await transferDialog.locator('[data-transfer-confirm-btn]').click();
    await transferDialog.waitFor({ state: 'hidden', timeout: 15_000 });

    // Balances update live: Bank ৳47,500, Cash ৳7,500, TopBar ৳7,500
    await page.locator('[data-kpi-bank]').filter({ hasText: '৳47,500' }).waitFor({ timeout: 15_000 });
    await page.locator('[data-kpi-cash]').filter({ hasText: '৳7,500' }).waitFor({ timeout: 15_000 });
    await page.getByRole('button', { name: /Count \/ close cash session/i }).filter({ hasText: '৳7,500' }).waitFor({ timeout: 15_000 });

    // Verify Transfers tab lists MM-000001
    await page.locator('[data-finance-tab="movements"]').click();
    await page.locator('[data-finance-panel="movements"]').getByText('TRF-4D-1').waitFor({ timeout: 15_000 });

    // 6. Navigate to /app/counter: Customer Cash Receipt (৳1,200) + Supplier bKash Payment (৳1,500) + Void Customer Receipt
    console.log('[phase4d-e2e] 6. Posting Counter Customer Cash Receipt (৳1,200) & Supplier bKash Payment (৳1,500)...');
    await page.goto(`${baseUrl}/#/app/counter`, { waitUntil: 'networkidle' });
    await page.locator('[data-connected-counter]').waitFor({ timeout: 15_000 });

    // Customer receipt: Karim Traders + Main Cash + 1200
    await page.locator('[data-counter-party]').filter({ hasText: 'Karim Traders' }).click();
    const counterSelect = page.locator('#connected-counter-account');
    await counterSelect.waitFor({ timeout: 10_000 });
    const cashOptValue = await counterSelect.locator('option', { hasText: /Main Cash/i }).getAttribute('value');
    assert.ok(cashOptValue, 'Main Cash option missing in Counter');
    await counterSelect.selectOption(cashOptValue);
    await page.locator('[data-h2-amount]').fill('1200');
    await page.locator('[data-h2-review]').click();
    await page.locator('[data-h2-confirm]').click();
    await page.locator('[data-h2-posted-result]').filter({ hasText: 'RCP-' }).waitFor({ timeout: 15_000 });
    await page.getByRole('button', { name: /Count \/ close cash session/i }).filter({ hasText: '৳8,700' }).waitFor({ timeout: 15_000 });

    // Supplier payment: Padma Supply + Shop bKash + 1500
    await page.getByRole('button', { name: 'Supplier Pay', exact: true }).click();
    await page.locator('[data-counter-party]').filter({ hasText: 'Padma Supply' }).click();
    const mfsOptValue = await counterSelect.locator('option', { hasText: /Shop bKash/i }).getAttribute('value');
    assert.ok(mfsOptValue, 'Shop bKash option missing in Counter');
    await counterSelect.selectOption(mfsOptValue);
    await page.locator('[data-h2-amount]').fill('1500');
    await page.locator('[data-h2-review]').click();
    await page.locator('[data-h2-confirm]').click();
    await page.locator('[data-h2-posted-result]').filter({ hasText: 'PAY-' }).waitFor({ timeout: 15_000 });

    // Void Customer Receipt RCP-000001 with reason -> Cash reverts from ৳8,700 to ৳7,500
    console.log('[phase4d-e2e] 7. Voiding Customer Receipt RCP-000001 and confirming live balance reversal...');
    await page.locator('[data-history-role-btn="CUSTOMER"]').click();
    const custPayRow = page.locator('[data-customer-payment-row]').filter({ hasText: 'Karim Traders' }).first();
    await custPayRow.waitFor({ timeout: 15_000 });
    await custPayRow.locator('[data-void-customer-payment-btn]').click();
    const voidDialog = page.locator('[data-void-payment-dialog]');
    await voidDialog.waitFor({ timeout: 10_000 });
    await voidDialog.locator('[data-void-reason-input]').fill('Entered in error during E2E');
    await voidDialog.locator('[data-void-confirm-btn]').click();
    await voidDialog.waitFor({ state: 'hidden', timeout: 15_000 });
    await custPayRow.getByText('VOIDED').waitFor({ timeout: 15_000 });
    await page.getByRole('button', { name: /Count \/ close cash session/i }).filter({ hasText: '৳7,500' }).waitFor({ timeout: 15_000 });

    // 8. Close Cash Session with variance (-৳50) & Reopen Today!
    console.log('[phase4d-e2e] 8. Closing Cash Session with -৳50 variance and Reopening Today...');
    await page.locator('[data-finance-tab="cash"]').click();
    await page.locator('[data-cash-open-close-btn]').click();
    const closeDlg = page.getByRole('dialog');
    await closeDlg.waitFor({ timeout: 10_000 });
    await closeDlg.getByRole('textbox', { name: 'Cash counted' }).fill('7450');
    await closeDlg.locator('input[placeholder*="change"]').fill('50 taka change variance');
    await closeDlg.getByRole('button', { name: /Close session/i }).click();
    await closeDlg.waitFor({ state: 'hidden', timeout: 15_000 });

    // Daily cash history shows Closed row with variance
    await page.locator('[data-cash-history-row]').filter({ hasText: 'Closed' }).waitFor({ timeout: 15_000 });

    // Reopen Today via Cash Day button -> CashSessionDialog
    await page.locator('[data-cash-reopen-btn]').click();
    const reopenDlg = page.getByRole('dialog');
    await reopenDlg.waitFor({ timeout: 10_000 });
    await reopenDlg.getByRole('textbox', { name: /Reason to reopen/i }).fill('Late counter cash entry');
    await reopenDlg.getByRole('button', { name: /Reopen day/i }).click();
    await reopenDlg.waitFor({ state: 'hidden', timeout: 15_000 });
    await page.locator('[data-cash-open-close-btn]').waitFor({ timeout: 15_000 });

    // Close balanced (7500) so V16 permits turning cash_session_enabled OFF
    await page.locator('[data-cash-open-close-btn]').click();
    const closeDlg2 = page.getByRole('dialog');
    await closeDlg2.waitFor({ timeout: 10_000 });
    await closeDlg2.getByRole('textbox', { name: 'Cash counted' }).fill('7500');
    await closeDlg2.getByRole('button', { name: /Close session/i }).click();
    await closeDlg2.waitFor({ state: 'hidden', timeout: 15_000 });

    // Toggle cash_session_enabled OFF and reload -> Cash Day shows OFF & TopBar pill hidden
    console.log('[phase4d-e2e] 9. Toggling cash_session_enabled OFF after close (V16) & verifying mobile layout...');
    const disableCash = await apiJson(baseUrl, 'POST', '/api/v1/settings/value', ownerToken, {
      key: 'cash_session_enabled',
      value: 'off',
    });
    assert.equal(disableCash.status, 200, `Disable cash session failed: ${JSON.stringify(disableCash.json)}`);
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('[data-finance-panel="cash"]').getByText(/Cash Session OFF/i).waitFor({ timeout: 15_000 });

    // Mobile viewport check (390x844) on /app/finance
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('[data-finance-tab="accounts"]').click();
    await page.locator('[data-finance-panel="accounts"]').waitFor({ timeout: 10_000 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 2, `Unexpected horizontal overflow on mobile 390px: ${overflow}px`);

    await ownerCtx.close();

    // 10. Restricted Staff RBAC isolation in a fresh context
    console.log('[phase4d-e2e] 10. Verifying restricted Cash Viewer staff RBAC isolation...');
    const staffCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
    await staffCtx.addInitScript(() => {
      if (!localStorage.getItem('hisabiq-theme')) localStorage.setItem('hisabiq-theme', 'light');
      if (!localStorage.getItem('hisabiq-auth-language')) localStorage.setItem('hisabiq-auth-language', 'English');
    });
    const staffPage = await staffCtx.newPage();
    staffPage.on('pageerror', (err) => unexpectedErrors.push(err.message));
    staffPage.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    staffPage.on('request', (req) => {
      if (req.url().includes('/api/bank/')) legacyBankRequests.push(req.url());
    });

    await loginViaUi(staffPage, baseUrl, staffPhone, staffPass);
    await staffPage.goto(`${baseUrl}/#/app/finance`, { waitUntil: 'networkidle' });
    await staffPage.locator('[data-connected-finance-workspace]').waitFor({ timeout: 15_000 });
    await staffPage.locator('[data-money-account-row]').filter({ hasText: 'Main Cash' }).waitFor({ timeout: 15_000 });

    // Must NOT see Bank or MFS accounts, Bank/MFS KPIs, Add Account, or Transfer buttons!
    assert.equal(await staffPage.locator('[data-money-account-row]').filter({ hasText: 'City Bank Main' }).count(), 0);
    assert.equal(await staffPage.locator('[data-money-account-row]').filter({ hasText: 'Shop bKash' }).count(), 0);
    assert.equal(await staffPage.locator('[data-kpi-bank]').count(), 0);
    assert.equal(await staffPage.locator('[data-open-add-account-btn]').count(), 0);
    assert.equal(await staffPage.locator('[data-open-transfer-btn]').count(), 0);

    await staffCtx.close();

    assert.equal(legacyBankRequests.length, 0, `Legacy /api/bank/ requests detected: ${legacyBankRequests.join(', ')}`);
    assert.equal(unexpectedErrors.length, 0, `Uncaught page errors: ${unexpectedErrors.join(' | ')}`);
    assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join(' | ')}`);

    console.log('[phase4d-e2e] ALL 10 CONNECTED MONEY, CASH SESSION & COUNTER E2E SCENARIOS PASSED!');
  } catch (err) {
    if (browser) {
      for (const ctx of browser.contexts()) {
        for (const p of ctx.pages()) {
          const diag = await p
            .evaluate(() => ({
              url: window.location.href,
              partyPressed: Array.from(document.querySelectorAll('[data-counter-party]')).map((el) => ({
                text: el.textContent?.trim(),
                pressed: el.getAttribute('aria-pressed'),
              })),
              accountVal: document.querySelector('#connected-counter-account')?.value ?? null,
              accountState: document.querySelector('#connected-counter-account')?.getAttribute('data-counter-account-state') ?? null,
              cashStatus: document.querySelector('[data-counter-cash-status]')?.getAttribute('data-counter-cash-status') ?? null,
              singlePayCount: document.querySelectorAll('[data-connected-single-payment]').length,
              singlePayState: document.querySelector('[data-connected-single-payment]')?.getAttribute('data-h2-state') ?? null,
              h2AmountDisabled: document.querySelector('[data-h2-amount]')?.hasAttribute('disabled') ?? null,
            }))
            .catch(() => null);
          console.error('[phase4d-e2e] Page diagnostic:', JSON.stringify(diag));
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
  console.error('[phase4d-e2e] FAILED:', err);
  process.exit(1);
});
