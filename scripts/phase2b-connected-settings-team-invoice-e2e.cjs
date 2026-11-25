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
  if (process.env.PHASE2B_E2E_PORT) return Promise.resolve(Number(process.env.PHASE2B_E2E_PORT));
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 8792;
      srv.close(() => resolve(port));
    });
  });
}

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_EXECUTABLE_PATH) return process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  try {
    if (existsSync(chromium.executablePath())) return undefined;
  } catch {
    // Fall through to scan preinstalled Playwright browsers.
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
      // Server still booting.
    }
    await sleep(300);
  }
  throw new Error(`Timed out waiting for wrangler dev health + assets at ${url}`);
}

function runSync(cmd, args, env) {
  execFileSync(cmd, args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: 'pipe',
  });
}

async function main() {
  const port = await allocatePort();
  const BASE_URL = `http://127.0.0.1:${port}`;
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'hisabiq-phase2b-e2e-'));
  const distDir = path.join(tmpDir, 'dist');
  const stateDir = path.join(tmpDir, 'state');
  const logoFilePath = path.join(tmpDir, 'shop-logo.png');
  writeFileSync(logoFilePath, VALID_PNG);

  const wranglerLogs = [];
  let wranglerProc;
  let browser;

  try {
    console.log('[phase2b-e2e] Building connected SPA into disposable dir...');
    runSync('npx', ['vite', 'build', '--outDir', distDir, '--emptyOutDir'], {
      VITE_HISABIQ_INTEGRATION_MODE: 'connected',
    });

    console.log('[phase2b-e2e] Applying local Control D1 migrations...');
    runSync('npx', [
      'wrangler',
      'd1',
      'migrations',
      'apply',
      'hisabiq-control',
      '--local',
      '--persist-to',
      stateDir,
    ]);

    console.log(`[phase2b-e2e] Starting wrangler dev on ${BASE_URL}...`);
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
        distDir,
        '--persist-to',
        stateDir,
        '--show-interactive-dev-session=false',
        '--var',
        'JWT_SECRET:e2e-only-hisabiq-jwt-secret-min-32-bytes-length',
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

    wranglerProc.stdout.on('data', (chunk) => wranglerLogs.push(chunk.toString()));
    wranglerProc.stderr.on('data', (chunk) => wranglerLogs.push(chunk.toString()));

    await waitForHealth(BASE_URL);
    console.log('[phase2b-e2e] Worker + connected SPA live on same origin.');

    const executablePath = resolveChromiumExecutable();
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });

    const ownerContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      reducedMotion: 'reduce',
    });
    await ownerContext.addInitScript(() => {
      if (!localStorage.getItem('hisabiq-theme')) localStorage.setItem('hisabiq-theme', 'light');
      if (!localStorage.getItem('hisabiq-auth-language')) localStorage.setItem('hisabiq-auth-language', 'English');
    });
    const page = await ownerContext.newPage();
    const pageErrors = [];
    const unexpectedServerErrors = [];

    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('response', (res) => {
      if (res.status() >= 500) {
        unexpectedServerErrors.push(`${res.status()} ${res.request().method()} ${res.url()}`);
      }
    });

    // 1. Owner signs up
    const ownerPhone = '01788112233';
    const ownerPass = 'OwnerPass#2026';
    await page.goto(`${BASE_URL}/#/signup`);
    await page.locator('#auth-signup-name').waitFor({ timeout: 15_000 });
    await page.locator('#auth-signup-name').fill('Nusrat Jahan');
    await page.locator('#auth-signup-phone').fill(ownerPhone);
    await page.locator('#auth-signup-business').fill('Dhaka Retail House');
    await page.locator('#auth-signup-password').fill(ownerPass);
    await page.locator('#auth-signup-confirm').fill(ownerPass);
    await page.getByRole('button', { name: 'Create account', exact: true }).click();
    await page.locator('[data-connected-dashboard]').waitFor({ timeout: 20_000 });

    // 2. Edit Business Name in /app/settings/business -> Save -> Reload persists
    await page.goto(`${BASE_URL}/#/app/settings/business`);
    await page.locator('[data-connected-settings-workspace]').waitFor({ timeout: 10_000 });
    assert.equal(await page.locator('main').count(), 1, 'ConnectedAppShell must have exactly one <main>');
    const bizInput = page.getByLabel('Business name');
    await bizInput.waitFor({ timeout: 10_000 });
    await page.waitForFunction(
      () => {
        const el = document.querySelector('input[aria-label="Business name"]');
        return el && el.value === 'Dhaka Retail House' && !el.disabled;
      },
      { timeout: 15_000 },
    );
    await bizInput.fill('Dhaka Retail House Ltd');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText(/Business name saved and verified by the server/i).waitFor({ timeout: 15_000 });

    await page.reload();
    await page.locator('[data-connected-settings-workspace]').waitFor({ timeout: 15_000 });
    await page.waitForFunction(
      () => {
        const el = document.querySelector('input[aria-label="Business name"]');
        return el && el.value === 'Dhaka Retail House Ltd';
      },
      { timeout: 15_000 },
    );
    console.log('[phase2b-e2e] ✓ Business profile edit + reload persistence verified.');

    // 3. Toggle cash_session_enabled ON -> reload -> persists -> OFF
    await page.locator('[data-connected-settings-workspace] nav a[href*="/app/settings/finance"]').click();
    await page.locator('[data-settings-advanced-toggle]').waitFor({ timeout: 10_000 });
    await page.locator('[data-settings-advanced-toggle]').click();
    const cashSwitch = page.locator('#magic-setting-finance-cashSession');
    await cashSwitch.waitFor({ timeout: 10_000 });
    await page.waitForFunction(
      () => {
        const sw = document.querySelector('#magic-setting-finance-cashSession');
        return sw && !sw.disabled && sw.checked === false;
      },
      { timeout: 15_000 },
    );
    await cashSwitch.click();
    await page.getByText(/Cash session setting confirmed by the server/i).waitFor({ timeout: 15_000 });
    assert.equal(await cashSwitch.isChecked(), true);

    await page.reload();
    await page.locator('[data-settings-advanced-toggle]').waitFor({ timeout: 15_000 });
    await page.locator('[data-settings-advanced-toggle]').click();
    await cashSwitch.waitFor({ timeout: 10_000 });
    await page.waitForFunction(
      () => {
        const sw = document.querySelector('#magic-setting-finance-cashSession');
        return sw && !sw.disabled && sw.checked === true;
      },
      { timeout: 15_000 },
    );
    await cashSwitch.click();
    await page.waitForFunction(
      () => {
        const sw = document.querySelector('#magic-setting-finance-cashSession');
        return sw && !sw.disabled && sw.checked === false;
      },
      { timeout: 15_000 },
    );
    console.log('[phase2b-e2e] ✓ Cash session ON/OFF persistence verified.');

    // 4. Invoice Studio: save language=BN (via shared AppSelect) + upload PNG logo to R2 + verify <img> + reload + delete logo
    await page.locator('[data-connected-settings-workspace] nav a[href*="/app/settings/invoices"]').click();
    await page.locator('[data-settings-live-invoice-editor]').waitFor({ timeout: 15_000 });
    const langCombo = page.locator('[data-invoice-live-field="language"] [role="combobox"]');
    await langCombo.click();
    await page.getByRole('option', { name: 'বাংলা' }).click();
    await page.getByRole('button', { name: 'Save change' }).click();
    await page.getByText(/Saved to your business/i).waitFor({ timeout: 15_000 });

    await page.locator('#invoice-logo-file').setInputFiles(logoFilePath);
    await page.getByRole('button', { name: 'Upload logo' }).click();
    await page.locator('[data-settings-live-invoice-read] dd').getByText(/^Uploaded\s*·/).waitFor({ timeout: 15_000 });

    // Confirm real binary logo loaded into <img> via GET /api/v1/sales/invoice-logo
    await page.waitForFunction(
      () => {
        const img = document.querySelector('[data-connected-invoice-logo] img');
        return img && img.complete && img.naturalWidth > 0;
      },
      { timeout: 15_000 },
    );

    await page.reload();
    await page.locator('[data-settings-live-invoice-editor]').waitFor({ timeout: 15_000 });
    assert.match(await langCombo.innerText(), /বাংলা/);
    await page.waitForFunction(
      () => {
        const img = document.querySelector('[data-connected-invoice-logo] img');
        return img && img.complete && img.naturalWidth > 0;
      },
      { timeout: 15_000 },
    );

    await page.getByRole('button', { name: 'Remove logo' }).click();
    await page.getByRole('button', { name: 'Confirm removal' }).click();
    await page.locator('[data-settings-live-invoice-read]').getByText(/Not uploaded/i).waitFor({ timeout: 15_000 });
    assert.equal(await page.locator('[data-connected-invoice-logo] img').count(), 0);
    console.log('[phase2b-e2e] ✓ Invoice preference (AppSelect) + private R2 logo upload/render/delete verified.');

    // 5. Team & Roles: create & edit custom role + create Cashier staff + rename + wrong step-up rejection
    await page.locator('[data-connected-settings-workspace] nav a[href*="/app/settings/team"]').click();
    await page.locator('[data-settings-team-table]').waitFor({ timeout: 15_000 });

    // Create custom role
    await page.getByRole('button', { name: /Create role/i }).click();
    await page.locator('[data-settings-connected-role-editor]').waitFor({ timeout: 10_000 });
    await page.locator('[data-role-editor-name]').fill('Counter Lead');
    await page.getByRole('button', { name: 'Save role' }).click();
    await page.getByText(/Role "Counter Lead" created/i).waitFor({ timeout: 15_000 });

    // Edit custom role (Counter Lead -> Senior Counter Lead)
    await page.getByRole('button', { name: 'Edit Counter Lead role' }).click();
    await page.locator('[data-settings-connected-role-editor]').waitFor({ timeout: 10_000 });
    await page.locator('[data-role-editor-name]').fill('Senior Counter Lead');
    await page.getByRole('button', { name: 'Save role' }).click();
    await page.getByText(/Role "Senior Counter Lead" updated/i).waitFor({ timeout: 15_000 });

    // Create Cashier staff
    const staffPhone = '01799112233';
    const staffPass = 'CashierPass#2026';
    await page.getByRole('button', { name: /Add team member/i }).click();
    await page.locator('[data-settings-connected-user-create]').waitFor({ timeout: 10_000 });
    await page.locator('[data-team-create-name]').fill('Kamal Cashier');
    await page.locator('[data-team-create-phone]').fill(staffPhone);
    await page.locator('[data-team-create-password]').fill(staffPass);
    await page.getByRole('button', { name: 'Create account' }).click();
    await page.getByText(/Team member Kamal Cashier created/i).waitFor({ timeout: 15_000 });
    assert.ok(await page.locator('[data-settings-team-table]').getByText('Kamal Cashier').isVisible());

    // Rename Cashier (no step-up password needed)
    const staffRow = page.locator('[data-settings-team-table] tbody tr', { hasText: 'Kamal Cashier' });
    await staffRow.getByRole('button', { name: 'Edit' }).click();
    await page.locator('[data-settings-connected-user-edit]').waitFor({ timeout: 10_000 });
    await page.locator('[data-team-edit-name]').fill('Kamal Senior Cashier');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText(/Verified team member updated on the server/i).waitFor({ timeout: 15_000 });
    assert.ok(await page.locator('[data-settings-team-table]').getByText('Kamal Senior Cashier').isVisible());
    console.log('[phase2b-e2e] ✓ Custom role create/edit, Cashier creation & rename verified.');

    // 6. Second isolated browser context: Cashier login + strict RBAC enforcement
    const cashierContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      reducedMotion: 'reduce',
    });
    await cashierContext.addInitScript(() => {
      if (!localStorage.getItem('hisabiq-theme')) localStorage.setItem('hisabiq-theme', 'light');
      if (!localStorage.getItem('hisabiq-auth-language')) localStorage.setItem('hisabiq-auth-language', 'English');
    });
    const cashierPage = await cashierContext.newPage();
    cashierPage.on('pageerror', (err) => pageErrors.push(`cashier: ${err.message}`));

    await cashierPage.goto(`${BASE_URL}/#/login`);
    await cashierPage.locator('#auth-phone').waitFor({ timeout: 15_000 });
    await cashierPage.locator('#auth-phone').fill(staffPhone);
    await cashierPage.locator('#auth-password').fill(staffPass);
    await cashierPage.getByRole('button', { name: 'Sign in', exact: true }).click();
    await cashierPage.locator('[data-connected-dashboard]').waitFor({ timeout: 20_000 });

    // Cashier clicking Business settings on Dashboard routes safely to /app/settings/invoices (never a 403 dead-end)
    await cashierPage.getByRole('button', { name: /Business settings/i }).click();
    await cashierPage.locator('[data-settings-live-invoice-editor]').waitFor({ timeout: 15_000 });
    await cashierPage.getByText(/View only: business settings edit permission is required/i).waitFor({ timeout: 10_000 });
    assert.equal(
      await cashierPage.locator('[data-invoice-live-field="language"] [role="combobox"]').isDisabled(),
      true,
      'Cashier must see invoice preference AppSelect disabled',
    );
    assert.equal(
      await cashierPage.locator('#invoice-logo-file').isDisabled(),
      true,
      'Cashier must see logo file upload disabled',
    );

    // Cashier is DENIED business settings & team settings
    await cashierPage.goto(`${BASE_URL}/#/app/settings/business`);
    await cashierPage.getByText(/You do not have permission to view this section/i).waitFor({ timeout: 10_000 });
    await cashierPage.goto(`${BASE_URL}/#/app/settings/team`);
    await cashierPage.getByText(/You do not have permission to view this section/i).waitFor({ timeout: 10_000 });
    console.log('[phase2b-e2e] ✓ Second-browser Cashier RBAC read-only & denial verified.');

    // 7. Owner tests wrong step-up password rejection (clears input), then disables Cashier -> revokes session -> re-enables with role change
    const updatedRow = page.locator('[data-settings-team-table] tbody tr', { hasText: 'Kamal Senior Cashier' });
    await updatedRow.getByRole('button', { name: 'Edit' }).click();
    await page.locator('[data-settings-connected-user-edit]').waitFor({ timeout: 10_000 });
    await page.locator('#settings-live-member-active').click();
    await page.locator('[data-team-edit-confirm-password]').waitFor({ timeout: 5_000 });
    // Wrong step-up password rejected & cleared from input
    await page.locator('[data-team-edit-confirm-password]').fill('WrongPassword#1');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.locator('[data-settings-connected-user-edit] [role="alert"]').waitFor({ timeout: 10_000 });
    assert.equal(await page.locator('[data-team-edit-confirm-password]').inputValue(), '', 'Wrong confirmPassword must be cleared');
    // Valid step-up password succeeds
    await page.locator('[data-team-edit-confirm-password]').fill(ownerPass);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText(/Verified team member updated on the server/i).waitFor({ timeout: 15_000 });
    assert.ok(await updatedRow.getByText('Disabled').isVisible());

    // Disabled Cashier reloading is bounced back to /login (revoked session)
    await cashierPage.reload();
    await cashierPage.locator('#auth-phone').waitFor({ timeout: 15_000 });
    await cashierContext.close();

    // Owner re-enables and promotes Kamal Senior Cashier to Senior Counter Lead with step-up
    await updatedRow.getByRole('button', { name: 'Edit' }).click();
    await page.locator('[data-settings-connected-user-edit]').waitFor({ timeout: 10_000 });
    await page.locator('#settings-live-member-active').click();
    await page.locator('[data-team-edit-role] [role="combobox"]').click();
    await page.getByRole('option', { name: 'Senior Counter Lead' }).click();
    await page.locator('[data-team-edit-confirm-password]').fill(ownerPass);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText(/Verified team member updated on the server/i).waitFor({ timeout: 15_000 });
    assert.ok(await updatedRow.getByText('Active').isVisible());
    assert.ok(await updatedRow.getByText('Senior Counter Lead').isVisible());
    console.log('[phase2b-e2e] ✓ Wrong step-up rejection, disable + Cashier revocation, and re-enable + role change verified.');

    // 8. Mobile viewport (390x844) layout check on Team & Invoices
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${BASE_URL}/#/app/settings/team`);
    await page.locator('[data-settings-team-table]').waitFor({ timeout: 10_000 });
    const teamOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
    assert.equal(teamOverflow, false, 'Team settings must not horizontally overflow 390px viewport');

    await page.goto(`${BASE_URL}/#/app/settings/invoices`);
    await page.locator('[data-settings-live-invoice-editor]').waitFor({ timeout: 10_000 });
    const invOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
    assert.equal(invOverflow, false, 'Invoice settings must not horizontally overflow 390px viewport');

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
    assert.deepEqual(unexpectedServerErrors, [], `Unexpected 5xx responses: ${unexpectedServerErrors.join('; ')}`);

    await ownerContext.close();
    console.log('[phase2b-e2e] PASS: All Phase 2B connected Settings, Cash Toggle, Invoice Studio + R2 Logo, Team/Roles, Cashier RBAC, Step-Up Disable & Mobile E2E assertions succeeded.');
  } catch (err) {
    console.error('[phase2b-e2e] FAILED:', err);
    if (wranglerLogs.length > 0) {
      console.error('[phase2b-e2e] wrangler logs tail:\n', wranglerLogs.slice(-30).join(''));
    }
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (wranglerProc && wranglerProc.pid) {
      try {
        process.kill(-wranglerProc.pid, 'SIGTERM');
      } catch {
        try {
          wranglerProc.kill('SIGTERM');
        } catch {
          // Already exited
        }
      }
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
