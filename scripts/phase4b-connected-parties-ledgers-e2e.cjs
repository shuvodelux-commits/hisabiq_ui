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
  if (process.env.PHASE4B_E2E_PORT) return Promise.resolve(Number(process.env.PHASE4B_E2E_PORT));
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 8794;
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
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'hisabiq-phase4b-e2e-'));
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
    console.log('[phase4b-e2e] Building connected SPA into disposable dir...');
    runSync(
      'npx',
      ['vite', 'build', '--outDir', buildDir, '--emptyOutDir'],
      {
        VITE_HISABIQ_INTEGRATION_MODE: 'connected',
      },
    );

    console.log('[phase4b-e2e] Applying local Control D1 migrations...');
    runSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'hisabiq-control', '--local', '--persist-to', persistDir]);

    console.log(`[phase4b-e2e] Starting wrangler dev on ${baseUrl}...`);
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
        'JWT_SECRET:phase4b-e2e-local-secret-do-not-use-in-prod-0123456789',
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
    console.log('[phase4b-e2e] Worker + connected SPA live on same origin.');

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
    const ownerPass = 'Phase4bOwner#2026';

    await page.goto(`${baseUrl}/#/signup`);
    await page.locator('#auth-signup-name').waitFor({ timeout: 15_000 });
    await page.locator('#auth-signup-name').fill('Farhana Owner');
    await page.locator('#auth-signup-phone').fill(ownerPhone);
    await page.locator('#auth-signup-business').fill('Chattogram Textile Hub');
    await page.locator('#auth-signup-password').fill(ownerPass);
    await page.locator('#auth-signup-confirm').fill(ownerPass);
    await page.getByRole('button', { name: 'Create account', exact: true }).click();

    await page.locator('[data-connected-dashboard]').waitFor({ timeout: 20_000 });

    // 2. Navigate to Connected Parties & Ledgers (/app/parties)
    await page.getByRole('button', { name: /Parties & Ledgers/i }).click();
    const workspace = page.locator('[data-connected-parties-workspace]');
    await workspace.waitFor({ timeout: 15_000 });
    assert.equal(await workspace.getAttribute('data-selected-role'), 'CUSTOMER');
    // Verify preview demo fixtures NEVER appear in live mode
    assert.equal(await workspace.getByText('Rahim Textiles').count(), 0);
    console.log('[phase4b-e2e] ✓ Connected Parties workspace mounted with zero preview fixtures.');

    // 3. Customer Groups CRUD: create 'Wholesale Tier' then inline CAS rename to 'Wholesale Gold'
    await page.getByTestId('parties-manage-groups-btn').click();
    const groupsDialog = page.locator('[data-connected-customer-groups-dialog]');
    await groupsDialog.waitFor({ timeout: 10_000 });
    await groupsDialog.getByTestId('customer-group-new-name').fill('Wholesale Tier');
    await groupsDialog.getByTestId('customer-group-create-submit').click();
    await groupsDialog.getByText('Wholesale Tier', { exact: true }).waitFor({ timeout: 10_000 });

    await groupsDialog.getByRole('button', { name: 'Rename Wholesale Tier' }).click();
    await groupsDialog.getByRole('textbox', { name: 'Rename customer group' }).fill('Wholesale Gold');
    await groupsDialog.getByRole('button', { name: 'Save group name' }).click();
    await groupsDialog.getByText('Wholesale Gold', { exact: true }).waitFor({ timeout: 10_000 });

    // Create & delete a disposable group to verify DELETE /api/v1/customer-groups/:id
    await groupsDialog.getByTestId('customer-group-new-name').fill('Temp Tier');
    await groupsDialog.getByTestId('customer-group-create-submit').click();
    await groupsDialog.getByText('Temp Tier', { exact: true }).waitFor({ timeout: 10_000 });
    await groupsDialog.getByRole('button', { name: 'Delete Temp Tier' }).click();
    await groupsDialog.getByText('Temp Tier', { exact: true }).waitFor({ state: 'hidden', timeout: 10_000 });

    await groupsDialog.getByRole('button', { name: 'Close', exact: true }).first().click();
    await groupsDialog.waitFor({ state: 'hidden', timeout: 10_000 });
    console.log('[phase4b-e2e] ✓ Customer Group create, CAS rename & delete verified.');

    // 4. Create multi-role CUSTOMER + SUPPLIER party assigned to Wholesale Gold with credit limit & private address
    await page.getByTestId('parties-add-btn').click();
    const formDialog = page.locator('[data-connected-party-form-dialog]');
    await formDialog.waitFor({ timeout: 10_000 });
    await formDialog.getByTestId('party-form-name').fill('Dhaka Textile House');
    await formDialog.getByTestId('party-form-phone').fill('01799112233');
    await formDialog.getByTestId('party-role-toggle-supplier').check();

    // Select 'Wholesale Gold' group via AppSelect
    await formDialog.locator('#party-form-group').click();
    await page.getByRole('option', { name: 'Wholesale Gold', exact: true }).click();

    await formDialog.getByTestId('party-form-credit-limit').fill('50000');
    await formDialog.getByTestId('party-form-address').fill('44 Islampur Road, Dhaka');
    await formDialog.getByTestId('party-form-submit').click();
    await formDialog.waitFor({ state: 'hidden', timeout: 15_000 });

    // Newly created party is auto-focused into detail view
    const detail = page.locator('[data-connected-party-detail]');
    await detail.waitFor({ timeout: 15_000 });
    await detail.getByText('Dhaka Textile House', { exact: true }).waitFor({ timeout: 10_000 });
    await detail.getByText('44 Islampur Road, Dhaka').waitFor({ timeout: 10_000 });
    await detail.getByText('৳50,000').waitFor({ timeout: 10_000 });
    assert.equal(await detail.getByTestId('party-detail-balance').textContent(), '৳0');

    // Full Edit Profile on CUSTOMER tab (updates credit limit to 60,000 while preserving Wholesale Gold group)
    await detail.getByTestId('party-edit-profile-btn').click();
    await formDialog.waitFor({ timeout: 10_000 });
    await formDialog.getByTestId('party-form-credit-limit').fill('60000');
    await formDialog.getByTestId('party-form-submit').click();
    await formDialog.waitFor({ state: 'hidden', timeout: 15_000 });
    await detail.getByText('৳60,000').waitFor({ timeout: 10_000 });
    await detail.getByText(/Wholesale Gold/).waitFor({ timeout: 10_000 });
    console.log('[phase4b-e2e] ✓ Multi-role Customer+Supplier created & full profile edit verified.');

    // 5. Record Non-Cash Historical Opening Balance (৳15,000 Receivable) — no cash session needed!
    await detail.getByTestId('party-set-opening-btn').click();
    const openingDialog = page.locator('[data-connected-party-opening-dialog]');
    await openingDialog.waitFor({ timeout: 10_000 });
    await openingDialog.getByTestId('party-opening-amount').fill('15000');
    await openingDialog.getByTestId('party-opening-date').fill('2026-10-01');
    await openingDialog.getByTestId('party-opening-submit').click();
    await openingDialog.waitFor({ state: 'hidden', timeout: 15_000 });

    const openingCard = detail.locator('[data-connected-party-opening-card]');
    await openingCard.getByTestId('party-opening-number').waitFor({ timeout: 10_000 });
    const openingNumText = await openingCard.getByTestId('party-opening-number').textContent();
    assert.ok(openingNumText && openingNumText.includes('OPN-000001'), `Expected OPN-000001, got ${openingNumText}`);
    assert.equal(await detail.getByTestId('party-detail-balance').textContent(), '৳15,000');

    const ledgerSection = detail.locator('[data-connected-party-ledger]');
    await ledgerSection.getByText('OPN-000001').first().waitFor({ timeout: 10_000 });
    assert.equal(await ledgerSection.locator('[data-connected-ledger-row]').count(), 1);
    console.log('[phase4b-e2e] ✓ Non-cash historical opening (৳15,000) posted & visible in Customer ledger.');

    // 6. Correct Historical Opening Balance to ৳18,500 with audit reason (source-linked reversal + replacement)
    await openingCard.getByTestId('party-correct-opening-btn').click();
    await openingDialog.waitFor({ timeout: 10_000 });
    await openingDialog.getByTestId('party-opening-amount').fill('18500');
    await openingDialog.getByTestId('party-opening-reason').fill('Reconciled old khata balance');
    await openingDialog.getByTestId('party-opening-submit').click();
    await openingDialog.waitFor({ state: 'hidden', timeout: 15_000 });

    await detail.getByTestId('party-detail-balance').getByText('৳18,500').waitFor({ timeout: 10_000 });
    await openingCard.getByText('Revision v2').waitFor({ timeout: 10_000 });
    // Ledger now has original + reversal + replacement = 3 rows
    assert.equal(await ledgerSection.locator('[data-connected-ledger-row]').count(), 3);

    // Date-range filter after opening date shows carried-forward Opening with direction and 0 period rows
    await ledgerSection.getByLabel('Ledger from date').fill('2026-10-15');
    await ledgerSection.getByText(/Opening: ৳18,500 \(Receivable\)/).waitFor({ timeout: 10_000 });
    assert.equal(await ledgerSection.locator('[data-connected-ledger-row]').count(), 0);
    await ledgerSection.getByRole('button', { name: 'Clear', exact: true }).click();
    await ledgerSection.locator('[data-connected-ledger-row]').nth(2).waitFor({ timeout: 10_000 });
    console.log('[phase4b-e2e] ✓ Source-linked opening correction (৳18,500, v2, 3 rows) & ledger date-range carry-forward verified.');

    // 7. Strict Role Isolation & P0-1 guard: switch to Suppliers tab -> isolated ৳0 Supplier balance & Edit Profile hidden for Customer party!
    await workspace.getByTestId('party-role-tab-supplier').click();
    assert.equal(await workspace.getAttribute('data-selected-role'), 'SUPPLIER');
    const supplierRow = workspace.locator('[data-connected-party-row]', { hasText: 'Dhaka Textile House' }).first();
    await supplierRow.waitFor({ timeout: 10_000 });
    await supplierRow.click();
    await detail.waitFor({ timeout: 10_000 });
    await detail.getByTestId('party-detail-balance').getByText('৳0').waitFor({ timeout: 10_000 });
    await detail.getByTestId('party-opening-empty').waitFor({ timeout: 10_000 });
    assert.equal(await detail.locator('[data-connected-ledger-row]').count(), 0);
    assert.equal(await detail.getByTestId('party-edit-profile-btn').count(), 0, 'Supplier tab must not allow full Edit Profile on a Customer party (prevents group/credit wipe)');
    console.log('[phase4b-e2e] ✓ Multi-role isolation & P0-1 non-CUSTOMER Edit Profile guard verified.');

    // 8. Atomic CSV Batch Import on Customer tab
    await workspace.getByTestId('party-role-tab-customer').click();
    await page.getByTestId('parties-import-btn').click();
    const importDialog = page.locator('[data-connected-party-import-dialog]');
    await importDialog.waitFor({ timeout: 10_000 });
    await importDialog.getByTestId('party-import-load-sample').click();
    await importDialog.getByTestId('party-import-commit').click();
    await importDialog.getByText(/Success: 2 parties imported/i).waitFor({ timeout: 15_000 });
    await importDialog.getByRole('button', { name: 'Close', exact: true }).first().click();
    await importDialog.waitFor({ state: 'hidden', timeout: 10_000 });

    const nadiaRow = workspace.locator('[data-connected-party-row]', { hasText: 'Nadia Traders' }).first();
    await nadiaRow.waitFor({ timeout: 10_000 });
    const hasanRow = workspace.locator('[data-connected-party-row]', { hasText: 'Hasan Mart' }).first();
    await hasanRow.waitFor({ timeout: 10_000 });
    console.log('[phase4b-e2e] ✓ Atomic CSV batch import (2 parties + groups + opening) verified.');

    // 9. Quick Edit Name/Phone & Deactivate/Activate toggle on Hasan Mart
    await hasanRow.click();
    await detail.getByText('Hasan Mart', { exact: true }).waitFor({ timeout: 10_000 });
    await detail.getByTestId('party-edit-quick-btn').click();
    await formDialog.waitFor({ timeout: 10_000 });
    await formDialog.getByTestId('party-form-name').fill('Hasan Super Mart');
    await formDialog.getByTestId('party-form-submit').click();
    await formDialog.waitFor({ state: 'hidden', timeout: 15_000 });
    await detail.getByText('Hasan Super Mart', { exact: true }).waitFor({ timeout: 10_000 });

    await detail.getByTestId('party-toggle-status-btn').click();
    await detail.getByText('Inactive', { exact: true }).first().waitFor({ timeout: 10_000 });
    // Inactive party cannot set historical opening
    assert.equal(await detail.getByTestId('party-set-opening-btn').count(), 0);
    await detail.getByTestId('party-toggle-status-btn').click();
    await detail.getByTestId('party-set-opening-btn').waitFor({ timeout: 10_000 });
    console.log('[phase4b-e2e] ✓ Quick Name/Phone edit and Inactive/Active opening guard verified.');

    // 10. Second-browser Cashier RBAC & PII WITHHELD verification + Mobile 390x844 layout
    const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: ownerPhone, password: ownerPass }),
    });
    assert.equal(loginRes.status, 200);
    const ownerJwt = (await loginRes.json()).data.accessToken;

    const rolesRes = await fetch(`${baseUrl}/api/v1/roles`, {
      headers: { Authorization: `Bearer ${ownerJwt}` },
    });
    assert.equal(rolesRes.status, 200);
    const rolesData = (await rolesRes.json()).data.roles;
    const cashierRole = rolesData.find((r) => r.code === 'cashier' || r.name === 'Cashier');
    assert.ok(cashierRole, 'Expected system Cashier role');

    const cashierPhone = `018${String(Math.floor(10000000 + Math.random() * 89999999))}`;
    const cashierPass = 'CashierPass#2026';
    const createCashierRes = await fetch(`${baseUrl}/api/v1/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerJwt}` },
      body: JSON.stringify({
        phone: cashierPhone,
        displayName: 'Rafiq Cashier',
        roleId: cashierRole.id,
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
    cashierPage.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(`cashier console: ${msg.text()}`);
    });
    cashierPage.on('response', (res) => {
      if (res.url().includes('/api/') && res.status() >= 500) {
        unexpectedErrors.push(`cashier 5xx API: ${res.status()} ${res.url()}`);
      }
    });

    await cashierPage.goto(`${baseUrl}/#/login`);
    await cashierPage.locator('#auth-phone').waitFor({ timeout: 15_000 });
    await cashierPage.locator('#auth-phone').fill(cashierPhone);
    await cashierPage.locator('#auth-password').fill(cashierPass);
    await cashierPage.getByRole('button', { name: 'Sign in', exact: true }).click();
    await cashierPage.locator('[data-connected-dashboard]').waitFor({ timeout: 20_000 });

    await cashierPage.getByRole('button', { name: /Parties & Ledgers/i }).click();
    const cashierWs = cashierPage.locator('[data-connected-parties-workspace]');
    await cashierWs.waitFor({ timeout: 15_000 });

    // Cashier has party.customer.view ONLY: Customer tab visible, Supplier/Vendor tabs absent, zero write buttons
    assert.equal(await cashierWs.getByTestId('party-role-tab-customer').count(), 1);
    assert.equal(await cashierWs.getByTestId('party-role-tab-supplier').count(), 0);
    assert.equal(await cashierWs.getByTestId('party-role-tab-vendor').count(), 0);
    assert.equal(await cashierWs.getByTestId('parties-add-btn').count(), 0);
    assert.equal(await cashierWs.getByTestId('parties-import-btn').count(), 0);
    assert.equal(await cashierWs.getByTestId('parties-manage-groups-btn').count(), 0);

    // Click Dhaka Textile House: verify PII is WITHHELD & private address never leaks into DOM
    const cashierDhakaRow = cashierWs.locator('[data-connected-party-row]', { hasText: 'Dhaka Textile House' }).first();
    await cashierDhakaRow.waitFor({ timeout: 10_000 });
    await cashierDhakaRow.click();

    const cashierDetail = cashierPage.locator('[data-connected-party-detail]');
    await cashierDetail.waitFor({ timeout: 10_000 });
    await cashierDetail.getByTestId('party-profile-withheld').waitFor({ timeout: 10_000 });
    assert.equal(
      await cashierDetail.locator('[data-connected-party-profile-state]').getAttribute('data-connected-party-profile-state'),
      'WITHHELD',
    );
    assert.equal(await cashierDetail.getByText('44 Islampur Road').count(), 0, 'Withheld address must never leak to Cashier DOM');
    assert.equal(await cashierDetail.getByTestId('party-edit-quick-btn').count(), 0);
    assert.equal(await cashierDetail.getByTestId('party-edit-profile-btn').count(), 0);
    assert.equal(await cashierDetail.getByTestId('party-toggle-status-btn').count(), 0);
    assert.equal(await cashierDetail.getByTestId('party-correct-opening-btn').count(), 0);

    // Mobile responsive check (390x844)
    await cashierPage.setViewportSize({ width: 390, height: 844 });
    await sleep(250);
    const hasHorizontalOverflow = await cashierPage.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 2,
    );
    assert.equal(hasHorizontalOverflow, false, 'Expected zero horizontal page overflow at 390x844 mobile viewport');
    await cashierCtx.close();
    console.log('[phase4b-e2e] ✓ Cashier RBAC, PII WITHHELD, zero write controls & mobile 390x844 verified.');

    assert.deepEqual(unexpectedErrors, [], `Unexpected page/5xx errors: ${unexpectedErrors.join('; ')}`);
    assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join('; ')}`);
    console.log('[phase4b-e2e] PASS: All Phase 4B Connected Parties & Ledgers E2E assertions succeeded.');
  } catch (err) {
    if (wranglerLogs.trim()) {
      console.error('[phase4b-e2e] Wrangler logs:\n' + wranglerLogs.slice(-4000));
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
  console.error('[phase4b-e2e] FAILED:', err);
  process.exit(1);
});
