'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { existsSync, mkdtempSync, readdirSync, rmSync } = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const BOOTSTRAP_SECRET = 'phase8a2-bootstrap-secret-do-not-use-in-prod-0123456789';

function allocatePort() {
  if (process.env.PHASE8A2_E2E_PORT) return Promise.resolve(Number(process.env.PHASE8A2_E2E_PORT));
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 8801;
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
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'hisabiq-phase8a2-e2e-'));
  const buildDir = path.join(tmpDir, 'dist');
  const persistDir = path.join(tmpDir, 'wrangler-state');
  let wranglerProc = null;
  let browser = null;

  try {
    const assetsDir = process.env.PHASE8A2_E2E_ASSETS_DIR || buildDir;
    if (!process.env.PHASE8A2_E2E_ASSETS_DIR) {
      console.log('[phase8a2-e2e] 1. Building connected bundle into disposable dir...');
      runSync('npx', ['vite', 'build', '--outDir', buildDir, '--emptyOutDir'], {
        VITE_HISABIQ_INTEGRATION_MODE: 'connected',
      });
    }

    console.log('[phase8a2-e2e] 2. Applying local Control D1 migrations...');
    runSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'CONTROL_DB', '--local', '--persist-to', persistDir]);

    console.log(`[phase8a2-e2e] 3. Starting wrangler dev on ${BASE_URL}...`);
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
        'JWT_SECRET:phase8a2-e2e-local-secret-do-not-use-in-prod-0123456789',
        '--var',
        `SAAS_BOOTSTRAP_SECRET:${BOOTSTRAP_SECRET}`,
        '--var',
        'PBKDF2_ITERATIONS:10000',
      ],
      { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
    );

    await waitForHealth(BASE_URL);

    // 4. Bootstrap SUPER_ADMIN & sign up a live shop owner
    console.log('[phase8a2-e2e] 4. Bootstrapping SUPER_ADMIN and signing up live shop owner...');
    const boot = await apiJson(
      BASE_URL,
      'POST',
      '/api/v1/saas/auth/bootstrap',
      null,
      {
        displayName: 'E2E Super Admin',
        email: 'super@hisabiq.com',
        phone: '01700000001',
        password: 'SuperAdmin#2026!',
        staffCode: 'HQ-001',
      },
      { 'X-Bootstrap-Secret': BOOTSTRAP_SECRET },
    );
    assert.equal(boot.status, 201, `Bootstrap failed: ${JSON.stringify(boot)}`);

    const signup = await apiJson(BASE_URL, 'POST', '/api/v1/auth/signup', null, {
      phone: '01788000501',
      password: 'OwnerPass#2026!',
      fullName: 'E2E Shop Owner',
      businessName: 'Phase8A2 Traders',
    });
    assert.equal(signup.status, 201, `Signup failed: ${JSON.stringify(signup)}`);

    const executablePath = resolveChromiumExecutable();
    browser = await chromium.launch({
      headless: true,
      args: ['--disable-dev-shm-usage'],
      ...(executablePath ? { executablePath } : {}),
    });

    const pageErrors = [];
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => pageErrors.push(e.message));

    // 5. Shop Owner logs in -> orders PRO plan -> submits manual bKash payment
    console.log('[phase8a2-e2e] 5. Shop Owner orders PRO plan & submits manual bKash payment...');
    await page.goto(`${BASE_URL}/#/login`);
    await page.locator('#auth-phone').fill('01788000501');
    await page.locator('#auth-password').fill('OwnerPass#2026!');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.locator('[data-connected-dashboard]').waitFor({ timeout: 20_000 });

    await page.goto(`${BASE_URL}/#/app/subscription`);
    await page.locator('[data-connected-tenant-subscription]').waitFor({ timeout: 15_000 });
    await page.getByRole('button', { name: /Upgrade \/ Renew Plan/i }).click();
    await page.locator('[data-select-plan="PRO"]').click();
    await page.locator('[data-order-plan-btn]').click();
    await page.locator('[data-submit-payment-btn]').first().waitFor({ timeout: 15_000 });
    await page.locator('[data-submit-payment-btn]').first().click();
    await page.locator('[data-pay-sender]').fill('01788000501');
    await page.locator('[data-pay-trx]').fill('BKX8A2001');
    await page.locator('[data-confirm-pay-submit]').click();
    await page.getByText('VERIFICATION_PENDING').first().waitFor({ timeout: 15_000 });

    // 6. Platform Operator signs in to isolated /#/saas (same browser proves zero session bleed!) -> approves payment
    console.log('[phase8a2-e2e] 6. Platform Operator logs in to isolated /saas & approves payment...');
    await page.goto(`${BASE_URL}/#/saas/home`);
    await page.locator('[data-saas-operator-login]').waitFor({ timeout: 15_000 });
    await page.locator('[data-saas-login-email]').fill('super@hisabiq.com');
    await page.locator('[data-saas-login-password]').fill('SuperAdmin#2026!');
    await page.locator('[data-saas-login-submit]').click();
    await page.locator('[data-connected-saas-shell]').waitFor({ timeout: 20_000 });

    await page.goto(`${BASE_URL}/#/saas/payments`);
    await page.locator('[data-approve-payment-btn]').first().waitFor({ timeout: 15_000 });
    await page.locator('[data-approve-payment-btn]').first().click();
    await page.getByText('APPROVED').first().waitFor({ timeout: 15_000 });

    // 7. Shop Owner visits /#/app/subscription -> verifies PRO ACTIVE (shop session still intact!)
    console.log('[phase8a2-e2e] 7. Verifying Shop Owner sees PRO + ACTIVE...');
    await page.goto(`${BASE_URL}/#/app/subscription`);
    await page.locator('[data-portal-plan-code="PRO"]').waitFor({ timeout: 15_000 });
    await page.locator('[data-portal-sub-status="ACTIVE"]').waitFor({ timeout: 15_000 });

    // 8. Dual-audited Support Access (Read-Only consent -> mint -> revoke + SUPER_ADMIN direct override)
    console.log('[phase8a2-e2e] 8. Exercising dual-audited Support Access & SUPER_ADMIN override...');
    await page.goto(`${BASE_URL}/#/saas/support`);
    await page.locator('[data-support-reason-input]').fill('Investigating Phase 8A-2 live support');
    await page.locator('[data-request-ro-btn]').click();
    await page.getByText('PENDING').first().waitFor({ timeout: 15_000 });

    await page.goto(`${BASE_URL}/#/app/support`);
    await page.locator('[data-approve-grant-btn]').first().waitFor({ timeout: 15_000 });
    await page.locator('[data-approve-grant-btn]').first().click();
    await page.locator('[data-revoke-grant-btn]').first().waitFor({ timeout: 15_000 });

    await page.goto(`${BASE_URL}/#/saas/support`);
    await page.locator('[data-mint-grant-btn]').first().waitFor({ timeout: 15_000 });
    await page.locator('[data-mint-grant-btn]').first().click();
    await page.locator('[data-minted-support-notice]').waitFor({ timeout: 15_000 });

    await page.goto(`${BASE_URL}/#/app/support`);
    await page.locator('[data-revoke-grant-btn]').first().click();
    await page.getByText('REVOKED').first().waitFor({ timeout: 15_000 });

    // SUPER_ADMIN direct READ_WRITE override
    await page.goto(`${BASE_URL}/#/saas/support`);
    await page.locator('[data-support-reason-input]').fill('Emergency Phase 8A-2 override check');
    await page.locator('[data-super-override-btn]').click();
    await page.getByText(/SUPER_ADMIN READ_WRITE override active/i).waitFor({ timeout: 15_000 });

    // 9. Verify dual audit in /#/saas/audit + remaining Control Center screens + Shop /#/app/audit-ledger
    console.log('[phase8a2-e2e] 9. Verifying dual audit & Control Center screens...');
    await page.goto(`${BASE_URL}/#/saas/audit`);
    await page.locator('[data-saas-audit-action="PAYMENT_APPROVED_AND_ACTIVATED"]').first().waitFor({ timeout: 15_000 });
    await page.locator('[data-saas-audit-action="SUPER_ADMIN_OVERRIDE_STARTED"]').first().waitFor({ timeout: 15_000 });

    for (const route of ['tenants', 'plans', 'team', 'reports', 'settings']) {
      await page.goto(`${BASE_URL}/#/saas/${route}`);
      await page.locator(`[data-saas-panel="${route}"]`).waitFor({ timeout: 15_000 });
    }

    await page.goto(`${BASE_URL}/#/app/audit-ledger`);
    await page.getByText('SAAS_SUPER_ADMIN_OVERRIDE_STARTED').first().waitFor({ timeout: 15_000 });

    assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join('; ')}`);
    console.log('[phase8a2-e2e] ALL CHECKS PASSED (0 page errors).');
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (wranglerProc) wranglerProc.kill('SIGTERM');
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[phase8a2-e2e] FAILED:', err);
    process.exit(1);
  });
