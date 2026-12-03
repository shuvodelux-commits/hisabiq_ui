'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const BOOTSTRAP_SECRET = 'phase8b2-bootstrap-secret-do-not-use-in-prod-0123456789';

function allocatePort() {
  if (process.env.PHASE8B2_E2E_PORT) return Promise.resolve(Number(process.env.PHASE8B2_E2E_PORT));
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 8802;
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
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'hisabiq-phase8b2-e2e-'));
  const buildDir = path.join(tmpDir, 'dist');
  const persistDir = path.join(tmpDir, 'wrangler-state');
  let wranglerProc = null;
  let browser = null;

  try {
    const assetsDir = process.env.PHASE8B2_E2E_ASSETS_DIR || buildDir;
    if (!process.env.PHASE8B2_E2E_ASSETS_DIR) {
      console.log('[phase8b2-e2e] 1. Building connected bundle into disposable dir...');
      runSync('npx', ['vite', 'build', '--outDir', buildDir, '--emptyOutDir'], {
        VITE_HISABIQ_INTEGRATION_MODE: 'connected',
      });
    }

    console.log('[phase8b2-e2e] 2. Applying local Control D1 migrations...');
    runSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'CONTROL_DB', '--local', '--persist-to', persistDir]);

    console.log(`[phase8b2-e2e] 3. Starting wrangler dev on ${BASE_URL}...`);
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
        'JWT_SECRET:phase8b2-e2e-jwt-secret-min-32-bytes-length-2026',
        '--var',
        `SAAS_BOOTSTRAP_SECRET:${BOOTSTRAP_SECRET}`,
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
    console.log('[phase8b2-e2e] 4. Wrangler dev healthy! Bootstrapping SuperAdmin + Shop Owner...');

    const boot = await apiJson(
      BASE_URL,
      'POST',
      '/api/v1/saas/auth/bootstrap',
      null,
      {
        displayName: 'Phase 8B2 SuperAdmin',
        email: 'admin8b2@hisabiq.com',
        phone: '01700000820',
        password: 'SuperAdmin#2026!',
        staffCode: 'HQ-8B2',
      },
      { 'X-Bootstrap-Secret': BOOTSTRAP_SECRET },
    );
    assert.equal(boot.status, 201, `Bootstrap failed: ${JSON.stringify(boot.json)}`);

    const signup = await apiJson(BASE_URL, 'POST', '/api/v1/auth/signup', null, {
      fullName: 'Backup Owner',
      phone: '01788220001',
      businessName: 'Padma Hardware Store',
      password: 'OwnerPassword#2026!',
    });
    assert.equal(signup.status, 201, `Signup failed: ${JSON.stringify(signup.json)}`);
    const ownerToken = signup.json.data.accessToken;
    const tenantId = signup.json.data.tenant.id;

    // Create a second device session via API so Security Sessions table shows 2 devices (Chrome on Windows)
    const deviceB = await apiJson(
      BASE_URL,
      'POST',
      '/api/v1/auth/login',
      null,
      { identifier: '01788220001', password: 'OwnerPassword#2026!' },
      { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36' },
    );
    assert.equal(deviceB.status, 200);

    // Export a valid plaintext archive via API to write to a temp file for browser file-upload dry-run inspect & restore
    const seedExport = await apiJson(BASE_URL, 'POST', '/api/v1/backup/export', ownerToken, {
      note: 'Seed export for E2E inspect',
    });
    assert.equal(seedExport.status, 200);
    const uploadFilePath = path.join(tmpDir, 'padma-backup.json');
    writeFileSync(uploadFilePath, JSON.stringify(seedExport.json.data.archive), 'utf8');

    const executablePath = resolveChromiumExecutable();
    browser = await chromium.launch({
      headless: true,
      args: ['--disable-dev-shm-usage', '--disable-gpu', '--no-sandbox'],
      ...(executablePath ? { executablePath } : {}),
    });

    // --- PART A: Shop Owner Browser Session (Periods + Backups + Security) ---
    const ownerCtx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    const page = await ownerCtx.newPage();
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    console.log('[phase8b2-e2e] 5. Logging in as Shop Owner in real Chromium...');
    await page.goto(`${BASE_URL}/#/login`, { waitUntil: 'networkidle' });
    await page.locator('input[autocomplete="username"], input[name="username"], input[type="text"]').first().fill('01788220001');
    await page.locator('input[type="password"]').first().fill('OwnerPassword#2026!');
    await page.locator('button[type="submit"]').first().click();
    await page.waitForSelector('[data-connected-app-shell]', { timeout: 20_000 });

    // 5A. Accounting Periods (/app/settings/periods): Close -> Verify Locked Badge -> Reopen with reason
    console.log('[phase8b2-e2e] 6. Testing Connected Accounting Periods UI...');
    await page.goto(`${BASE_URL}/#/app/settings/periods`, { waitUntil: 'networkidle' });
    await page.waitForSelector('[data-connected-periods-workspace]', { timeout: 15_000 });
    assert.match(await page.locator('[data-periods-lock-badge]').textContent(), /Open/);

    await page.locator('[data-periods-close-date]').fill('2026-10-31');
    await page.locator('[data-periods-close-note]').fill('E2E October books close');
    await page.locator('[data-periods-close-submit]').click();
    await page.waitForSelector('[data-periods-notice]', { timeout: 15_000 });
    assert.match(await page.locator('[data-periods-lock-badge]').textContent(), /Locked through 2026-10-31/);

    await page.locator('[data-periods-open-reopen-btn]').click();
    await page.locator('[data-periods-reopen-reason]').fill('Reopening October for E2E verification');
    await page.locator('[data-periods-reopen-confirm]').click();
    await page.waitForFunction(
      () => /Open/.test(document.querySelector('[data-periods-lock-badge]')?.textContent ?? ''),
      { timeout: 15_000 },
    );

    // 5B. Data & Backups (/app/settings/data): Set Backup Secret -> Take R2 Snapshot -> Upload & Dry-Run Inspect -> Restore -> Reset
    console.log('[phase8b2-e2e] 7. Testing Connected Backups, R2 Maintenance, Inspect, Restore & Reset UI...');
    await page.goto(`${BASE_URL}/#/app/settings/data`, { waitUntil: 'networkidle' });
    await page.waitForSelector('[data-connected-backup-workspace]', { timeout: 15_000 });

    // Configure backup secret
    await page.locator('[data-backup-secret-password]').fill('OwnerPassword#2026!');
    await page.locator('[data-backup-secret-new]').fill('PadmaSecretKey#2026');
    await page.locator('[data-backup-secret-save-btn]').click();
    await page.waitForFunction(
      () => /Configured/.test(document.querySelector('[data-backup-secret-badge]')?.textContent ?? ''),
      { timeout: 15_000 },
    );

    // Trigger R2 maintenance snapshot (also populates Control D1 tenant_usage_daily for Part B!)
    await page.locator('[data-backup-maintenance-btn]').click();
    await page.waitForSelector('[data-backup-history-row="AUTO_DAILY"]', { timeout: 15_000 });

    // Click self-serve R2 snapshot download button and verify notice confirms download
    await page.locator('[data-backup-r2-download]').first().click();
    await page.waitForFunction(
      () => /Downloaded R2 snapshot/.test(document.querySelector('[data-backup-notice]')?.textContent ?? ''),
      { timeout: 15_000 },
    );

    // Export AES-256-GCM encrypted backup via UI and verify encrypted archive inspect flow
    const encExport = await apiJson(BASE_URL, 'POST', '/api/v1/backup/export', ownerToken, {
      passphrase: 'AesPassphrase#2026!',
      note: 'Encrypted E2E inspect',
    });
    assert.equal(encExport.status, 200);
    const encUploadPath = path.join(tmpDir, 'padma-encrypted.json');
    writeFileSync(encUploadPath, JSON.stringify(encExport.json.data.archive), 'utf8');
    await page.locator('[data-backup-file-input]').setInputFiles(encUploadPath);
    await page.locator('[data-backup-inspect-passphrase]').fill('AesPassphrase#2026!');
    await page.locator('[data-backup-inspect-btn]').click();
    await page.waitForSelector('[data-backup-inspect-result]', { timeout: 15_000 });
    assert.match(await page.locator('[data-backup-inspect-result]').textContent(), /AES-256-GCM/);

    // Upload plaintext archive & Dry-Run Inspect -> Test wrong password inline modal error & Cancel wipe -> Confirm Atomic Restore
    await page.locator('[data-backup-inspect-passphrase]').fill('');
    await page.locator('[data-backup-file-input]').setInputFiles(uploadFilePath);
    await page.locator('[data-backup-inspect-btn]').click();
    await page.waitForSelector('[data-backup-inspect-result]', { timeout: 15_000 });
    assert.match(await page.locator('[data-backup-inspect-result]').textContent(), /Same Business/);

    await page.locator('[data-backup-open-restore-btn]').click();
    await page.locator('[data-restore-password-input]').fill('WrongPassword#999');
    await page.locator('[data-restore-phrase-input]').fill('RESTORE Padma Hardware Store');
    await page.locator('[data-restore-confirm-btn]').click();
    await page.waitForSelector('[data-restore-error]', { timeout: 15_000 });
    await page.locator('[data-restore-cancel-btn]').click();

    // Reopen Restore dialog and verify password input was wiped on Cancel
    await page.locator('[data-backup-open-restore-btn]').click();
    assert.equal(await page.locator('[data-restore-password-input]').inputValue(), '');
    await page.locator('[data-restore-password-input]').fill('OwnerPassword#2026!');
    await page.locator('[data-restore-phrase-input]').fill('RESTORE Padma Hardware Store');
    await page.locator('[data-restore-confirm-btn]').click();
    await page.waitForSelector('[data-backup-history-row="RESTORE"]', { timeout: 15_000 });

    // Business Reset with Step-Up Password + Confirmation Phrase
    await page.locator('[data-backup-open-reset-btn]').click();
    await page.locator('[data-reset-password-input]').fill('OwnerPassword#2026!');
    await page.locator('[data-reset-phrase-input]').fill('RESET Padma Hardware Store');
    await page.locator('[data-reset-confirm-btn]').click();
    await page.waitForSelector('[data-backup-history-row="RESET"]', { timeout: 15_000 });

    // 5C. Security & Active Sessions (/app/settings/security): Verify UA label -> Revoke Other Devices -> Enable & Rotate 6-digit PIN -> Change Password
    console.log('[phase8b2-e2e] 8. Testing Connected Security Sessions, Quick PIN & Password Change UI...');
    await page.goto(`${BASE_URL}/#/app/settings/security`, { waitUntil: 'networkidle' });
    await page.waitForSelector('[data-connected-security-workspace]', { timeout: 15_000 });
    await page.waitForSelector('[data-security-session-row]', { timeout: 15_000 });
    assert.match(await page.locator('[data-security-sessions-body]').textContent(), /Chrome on Windows/);

    await page.locator('[data-security-revoke-others-btn]').click();
    await page.waitForSelector('[data-security-notice]', { timeout: 15_000 });
    await page.waitForFunction(
      () => (document.querySelector('[data-security-session-count]')?.textContent ?? '').trim() === '1',
      { timeout: 15_000 },
    );
    assert.equal((await page.locator('[data-security-session-count]').textContent()).trim(), '1');

    // Set initial 6-digit PIN with Owner password, then rotate PIN using current PIN
    await page.locator('[data-security-pin-password]').fill('OwnerPassword#2026!');
    await page.locator('[data-security-new-pin]').fill('654321');
    await page.locator('[data-security-pin-submit]').click();
    await page.waitForFunction(
      () => /Enabled/.test(document.querySelector('[data-security-pin-badge]')?.textContent ?? ''),
      { timeout: 15_000 },
    );
    await page.locator('[data-security-current-pin]').fill('654321');
    await page.locator('[data-security-new-pin]').fill('246810');
    await page.locator('[data-security-pin-submit]').click();
    await page.waitForFunction(
      () => /Quick PIN updated securely/.test(document.querySelector('[data-security-notice]')?.textContent ?? ''),
      { timeout: 15_000 },
    );

    // Change Owner password via UI
    await page.locator('[data-security-current-password]').fill('OwnerPassword#2026!');
    await page.locator('[data-security-new-password]').fill('OwnerNewPass#2026!');
    await page.locator('[data-security-confirm-password]').fill('OwnerNewPass#2026!');
    await page.locator('[data-security-password-submit]').click();
    await page.waitForFunction(
      () => /Password updated/.test(document.querySelector('[data-security-notice]')?.textContent ?? ''),
      { timeout: 15_000 },
    );

    await ownerCtx.close();

    // --- PART B: Verify new Owner password works on real D1 + test Accountant restricted-role RBAC UI ---
    console.log('[phase8b2-e2e] 9. Verifying Owner new password & testing Accountant restricted-role RBAC UI...');
    const ownerRelogin = await apiJson(BASE_URL, 'POST', '/api/v1/auth/login', null, {
      identifier: '01788220001',
      password: 'OwnerNewPass#2026!',
    });
    assert.equal(ownerRelogin.status, 200, `Owner login with new password failed: ${JSON.stringify(ownerRelogin.json)}`);
    const freshOwnerToken = ownerRelogin.json.data.accessToken;
    const rolesRes = await apiJson(BASE_URL, 'GET', '/api/v1/roles', freshOwnerToken);
    assert.equal(rolesRes.status, 200);
    const rolesList = rolesRes.json.data.roles;
    const accountantRole = rolesList.find((r) => r.systemCode === 'ACCOUNTANT' || /Accountant/i.test(r.name));
    assert.ok(accountantRole, `ACCOUNTANT role missing in ${JSON.stringify(rolesList)}`);
    const createStaff = await apiJson(BASE_URL, 'POST', '/api/v1/users', freshOwnerToken, {
      displayName: 'Padma Accountant',
      phone: '01788220099',
      password: 'AcctPassword#2026!',
      roleId: accountantRole.id,
    });
    assert.equal(createStaff.status, 201, `Create accountant failed: ${JSON.stringify(createStaff.json)}`);

    const acctCtx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    const acctPage = await acctCtx.newPage();
    acctPage.on('pageerror', (err) => pageErrors.push(err.message));

    await acctPage.goto(`${BASE_URL}/#/login`, { waitUntil: 'networkidle' });
    await acctPage.locator('input[autocomplete="username"], input[name="username"], input[type="text"]').first().fill('01788220099');
    await acctPage.locator('input[type="password"]').first().fill('AcctPassword#2026!');
    await acctPage.locator('button[type="submit"]').first().click();
    await acctPage.waitForSelector('[data-connected-app-shell]', { timeout: 20_000 });

    // Accountant can close a period, but sees periods.reopen denied (no Reopen button)
    await acctPage.goto(`${BASE_URL}/#/app/settings/periods`, { waitUntil: 'networkidle' });
    await acctPage.waitForSelector('[data-connected-periods-workspace]', { timeout: 15_000 });
    await acctPage.locator('[data-periods-close-date]').fill('2026-09-30');
    await acctPage.locator('[data-periods-close-submit]').click();
    await acctPage.waitForSelector('[data-periods-reopen-denied]', { timeout: 15_000 });
    assert.equal(await acctPage.locator('[data-periods-open-reopen-btn]').count(), 0);

    // Accountant lacks backup.view -> /app/settings/data does NOT mount ConnectedBackupWorkspace
    await acctPage.goto(`${BASE_URL}/#/app/settings/data`, { waitUntil: 'networkidle' });
    await sleep(400);
    assert.equal(await acctPage.locator('[data-connected-backup-workspace]').count(), 0);
    await acctCtx.close();

    // --- PART C: SaaS Control Center Operator Session (Usage Telemetry Panel on /saas/tenants/:id) ---
    console.log('[phase8b2-e2e] 10. Testing SaaS Control Center Daily Usage Telemetry view...');
    const saasCtx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    const saasPage = await saasCtx.newPage();
    saasPage.on('pageerror', (err) => pageErrors.push(err.message));

    await saasPage.goto(`${BASE_URL}/#/saas/tenants/${tenantId}`, { waitUntil: 'networkidle' });
    await saasPage.waitForSelector('[data-saas-operator-login]', { timeout: 15_000 });
    await saasPage.locator('[data-saas-login-email]').fill('admin8b2@hisabiq.com');
    await saasPage.locator('[data-saas-login-password]').fill('SuperAdmin#2026!');
    await saasPage.locator('[data-saas-login-submit]').click();

    await saasPage.waitForSelector('[data-saas-usage-telemetry]', { timeout: 20_000 });
    await saasPage.waitForSelector('[data-saas-telemetry-row]', { timeout: 15_000 });
    const telemetryText = await saasPage.locator('[data-saas-usage-telemetry]').textContent();
    assert.match(telemetryText, /Daily Usage Telemetry/);
    assert.match(telemetryText, /Healthy|50% Free-Tier Alert/);

    await saasCtx.close();
    assert.equal(pageErrors.length, 0, `Unexpected browser pageerrors: ${pageErrors.join('; ')}`);
    console.log('[phase8b2-e2e] PASS — All Phase 8B-2 connected UI, RBAC & SaaS telemetry E2E flows verified against live wrangler dev!');
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (wranglerProc?.pid) {
      try {
        process.kill(-wranglerProc.pid, 'SIGTERM');
      } catch {
        wranglerProc.kill('SIGTERM');
      }
      await sleep(300);
      try {
        process.kill(-wranglerProc.pid, 'SIGKILL');
      } catch {
        // Already exited.
      }
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[phase8b2-e2e] FAILED:', err);
    process.exit(1);
  });
