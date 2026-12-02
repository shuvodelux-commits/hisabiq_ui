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
  if (process.env.PHASE1B_E2E_PORT) return Promise.resolve(Number(process.env.PHASE1B_E2E_PORT));
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 8791;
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
      const [health, root] = await Promise.all([
        fetch(`${url}/api/v1/health`),
        fetch(`${url}/`),
      ]);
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
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'hisabiq-phase1b-e2e-'));
  const distDir = path.join(tmpDir, 'dist');
  const stateDir = path.join(tmpDir, 'state');
  const wranglerLogs = [];
  let wranglerProc;
  let browser;

  try {
    console.log('[phase1b-e2e] Building connected SPA into disposable dir...');
    runSync('npx', ['vite', 'build', '--outDir', distDir, '--emptyOutDir'], {
      VITE_HISABIQ_INTEGRATION_MODE: 'connected',
    });

    console.log('[phase1b-e2e] Applying local Control D1 migrations...');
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

    console.log(`[phase1b-e2e] Starting wrangler dev on ${BASE_URL}...`);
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
    console.log('[phase1b-e2e] Worker + connected SPA live on same origin.');

    browser = await chromium.launch({
      executablePath: resolveChromiumExecutable(),
      args: ['--no-sandbox'],
    });

    const pageErrors = [];
    const unexpectedApiErrors = [];
    let expectedStatusMatcher = null;

    const attachMonitors = (page) => {
      page.on('pageerror', (err) => pageErrors.push(err.message));
      page.on('response', (res) => {
        if (res.url().startsWith(`${BASE_URL}/api/`) && res.status() >= 400) {
          const allowed = expectedStatusMatcher && expectedStatusMatcher(res.url(), res.status());
          if (!allowed) {
            unexpectedApiErrors.push(`${res.status()} ${res.url()}`);
          }
        }
      });
    };

    // --- DESKTOP FLOW (1280x800) ---
    const desktopCtx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      reducedMotion: 'reduce',
    });
    await desktopCtx.addInitScript(() => {
      if (!localStorage.getItem('hisabiq-theme')) localStorage.setItem('hisabiq-theme', 'light');
      if (!localStorage.getItem('hisabiq-auth-language')) localStorage.setItem('hisabiq-auth-language', 'English');
    });
    const page = await desktopCtx.newPage();
    attachMonitors(page);

    // 1. Unauthenticated /app/dashboard redirects to /login; preview footer is absent from DOM
    await page.goto(`${BASE_URL}/#/app/dashboard`);
    await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor({ timeout: 15_000 });
    assert.match(page.url(), /#\/login$/);
    assert.equal(await page.locator('.auth-preview-footer').count(), 0, 'Preview footer must not exist in connected DOM');
    assert.equal(await page.getByText('Rahman Hardware').count(), 0);
    assert.equal(await page.getByText('Nawabpur Hardware House').count(), 0);

    // 2. Navigate to /signup and register with Bangla mobile digits
    await page.getByRole('link', { name: 'Create account', exact: true }).click();
    await page.getByRole('heading', { name: 'Create account', exact: true }).waitFor({ timeout: 10_000 });
    assert.equal(await page.locator('.auth-preview-footer').count(), 0);
    await page.locator('#auth-signup-name').fill('Nusrat Owner');
    await page.locator('#auth-signup-phone').fill('০১৭১১-২২৩৩৪৪');
    await page.locator('#auth-signup-business').fill('Dhaka Live Mart');
    await page.locator('#auth-signup-password').fill('StrongPass!2026');
    await page.locator('#auth-signup-confirm').fill('StrongPass!2026');
    await page.getByRole('button', { name: 'Create account', exact: true }).click();

    await page.locator('[data-connected-dashboard]').waitFor({ timeout: 15_000 });
    assert.match(page.url(), /#\/app\/dashboard$/);
    assert.ok(await page.locator('[data-connected-app-shell]').isVisible());
    assert.ok(await page.getByRole('heading', { name: 'Dhaka Live Mart' }).isVisible());
    assert.equal(await page.getByText('Rahman Hardware').count(), 0);
    assert.equal(await page.getByText('Nawabpur Hardware House').count(), 0);
    assert.equal(await page.getByRole('link', { name: /Brand guide/i }).count(), 0, 'Brand guide must be hidden in connected Sidebar');

    // 3. Notifications panel shows honest live empty state (zero preview notices)
    await page.getByRole('button', { name: /Notifications|নোটিফিকেশন/ }).click();
    await page.locator('[data-connected-notifications-empty]').waitFor({ timeout: 5_000 });
    assert.equal(await page.getByText('Gate Valve').count(), 0);
    await page.keyboard.press('Escape');

    // 4. GlobalSearchBox queries live backend and shows zero preview records in connected mode
    const searchInput = page.locator('header input[type="search"], header input[role="combobox"], header input[placeholder*="Search"]').first();
    await searchInput.click();
    await searchInput.fill('Rahman');
    await page.getByText(/No matching records/i).waitFor({ timeout: 5_000 });
    assert.equal(await page.getByText('Rahman Hardware').count(), 0);
    await page.keyboard.press('Escape');

    // 5. Unbuilt module (/app/quotations) and unknown route (/app/unknown-route) render honest pending panel
    await page.goto(`${BASE_URL}/#/app/quotations`);
    await page.locator('[data-connected-pending-module]').waitFor({ timeout: 10_000 });
    await page.goto(`${BASE_URL}/#/app/unknown-route`);
    await page.locator('[data-connected-pending-module]').waitFor({ timeout: 10_000 });

    // 6. Connected settings summary renders inside ConnectedAppShell with ZERO 404s and exactly 1 <main>
    await page.goto(`${BASE_URL}/#/app/settings/business`);
    await page.locator('[data-connected-settings-workspace]').waitFor({ timeout: 10_000 });
    assert.ok(await page.locator('[data-connected-app-shell]').isVisible());
    assert.equal(await page.locator('main').count(), 1, 'ConnectedAppShell must have exactly one <main> landmark');
    assert.ok(await page.getByText('Dhaka Live Mart').first().isVisible());

    // 7. Configure initial 6-digit PIN (using Bangla digits), then change PIN via CURRENT_PIN_REQUIRED flow
    await page.goto(`${BASE_URL}/#/app/dashboard`);
    await page.locator('[data-connected-dashboard]').waitFor({ timeout: 10_000 });
    await page.locator('[data-topbar-user-menu-trigger]').click();
    await page.locator('[data-connected-pin-trigger]').click();
    await page.locator('#topbar-new-pin').waitFor({ timeout: 5_000 });
    await page.locator('#topbar-new-pin').fill('৪৮২৯১০');
    await page.getByRole('button', { name: /Save PIN|পিন সংরক্ষণ করুন/ }).click();
    await page.getByText(/Quick PIN saved/i).waitFor({ timeout: 10_000 });
    // Now update PIN from 482910 -> 915263 (currentPin input is already shown after first save)
    await page.locator('#topbar-current-pin').fill('482910');
    await page.locator('#topbar-new-pin').fill('915263');
    await page.getByRole('button', { name: /Save PIN|পিন সংরক্ষণ করুন/ }).click();
    await page.getByText(/Quick PIN saved/i).waitFor({ timeout: 10_000 });
    await page.locator('[data-connected-pin-form]').getByRole('button', { name: /Close|বন্ধ করুন/ }).click();

    // 8. Lock screen -> unlock with updated 6-digit PIN 915263
    await page.locator('[data-topbar-user-menu-trigger]').click();
    await page.locator('[data-connected-lock-button]').click();
    await page.locator('#auth-pin').waitFor({ timeout: 10_000 });
    assert.match(page.url(), /#\/login\/pin$/);
    await page.locator('#auth-pin').fill('915263');
    await page.getByRole('button', { name: /Sign in|সাইন ইন/ }).click();
    await page.locator('[data-connected-dashboard]').waitFor({ timeout: 15_000 });
    assert.match(page.url(), /#\/app\/dashboard$/);
    assert.ok(await page.getByRole('heading', { name: 'Dhaka Live Mart' }).isVisible());

    // 9. Reload tab -> rotating refresh token restores session cleanly on /app/dashboard
    await page.reload();
    await page.locator('[data-connected-dashboard]').waitFor({ timeout: 15_000 });
    assert.match(page.url(), /#\/app\/dashboard$/);
    assert.ok(await page.getByRole('heading', { name: 'Dhaka Live Mart' }).isVisible());

    // 10. Sign out revokes session and blocks /app/dashboard
    await page.locator('[data-topbar-user-menu-trigger]').click();
    await page.locator('[data-connected-logout-button]').click();
    await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor({ timeout: 10_000 });
    assert.match(page.url(), /#\/login$/);
    await page.goto(`${BASE_URL}/#/app/dashboard`);
    await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor({ timeout: 10_000 });
    assert.match(page.url(), /#\/login$/);

    // 11. Duplicate phone signup returns 409 PHONE_ALREADY_REGISTERED with clear alert
    expectedStatusMatcher = (url, status) => url.endsWith('/api/v1/auth/signup') && status === 409;
    await page.goto(`${BASE_URL}/#/signup`);
    await page.locator('#auth-signup-name').fill('Duplicate User');
    await page.locator('#auth-signup-phone').fill('01711223344');
    await page.locator('#auth-signup-business').fill('Dup Shop');
    await page.locator('#auth-signup-password').fill('StrongPass!2026');
    await page.locator('#auth-signup-confirm').fill('StrongPass!2026');
    await page.getByRole('button', { name: 'Create account', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: /already has an account/i }).waitFor({ timeout: 10_000 });
    expectedStatusMatcher = null;

    // 12. Sign back in with password
    await page.goto(`${BASE_URL}/#/login`);
    await page.locator('#auth-phone').fill('01711223344');
    await page.locator('#auth-password').fill('StrongPass!2026');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.locator('[data-connected-dashboard]').waitFor({ timeout: 15_000 });
    assert.ok(await page.getByRole('heading', { name: 'Dhaka Live Mart' }).isVisible());
    await desktopCtx.close();

    // --- MOBILE FLOW (390x844) ---
    const mobileCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      reducedMotion: 'reduce',
    });
    await mobileCtx.addInitScript(() => {
      if (!localStorage.getItem('hisabiq-theme')) localStorage.setItem('hisabiq-theme', 'light');
      if (!localStorage.getItem('hisabiq-auth-language')) localStorage.setItem('hisabiq-auth-language', 'English');
    });
    const mobilePage = await mobileCtx.newPage();
    attachMonitors(mobilePage);

    await mobilePage.goto(`${BASE_URL}/#/login`);
    await mobilePage.locator('#auth-phone').waitFor({ timeout: 10_000 });
    await mobilePage.locator('#auth-phone').fill('01711223344');
    await mobilePage.locator('#auth-password').fill('StrongPass!2026');
    await mobilePage.getByRole('button', { name: 'Sign in', exact: true }).click();
    await mobilePage.locator('[data-connected-dashboard]').waitFor({ timeout: 15_000 });

    const overflow = await mobilePage.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    assert.ok(overflow <= 2, `Mobile connected shell must not overflow horizontally (got ${overflow}px)`);

    await mobilePage.getByRole('button', { name: /Open ERP navigation|ERP মেনু খুলুন/ }).click();
    await mobilePage.locator('#erp-mobile-drawer').waitFor({ timeout: 5_000 });
    await mobilePage.keyboard.press('Escape');
    await mobilePage.locator('#erp-mobile-drawer').waitFor({ state: 'detached', timeout: 5_000 });

    await mobilePage.locator('[data-topbar-user-menu-trigger]').click();
    await mobilePage.locator('[data-connected-logout-button]').click();
    await mobilePage.getByRole('heading', { name: 'Sign in', exact: true }).waitFor({ timeout: 10_000 });
    await mobileCtx.close();

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
    assert.deepEqual(unexpectedApiErrors, [], `Unexpected 4xx/5xx API responses: ${unexpectedApiErrors.join('; ')}`);
    console.log('[phase1b-e2e] PASS: All desktop (1280x800) & mobile (390x844) connected Cloudflare E2E assertions succeeded with zero unexpected 4xx/5xx errors.');
  } catch (error) {
    console.error('[phase1b-e2e] FAILED:', error);
    if (wranglerLogs.length) {
      console.error('[phase1b-e2e] Last wrangler dev output:\n' + wranglerLogs.slice(-30).join(''));
    }
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (wranglerProc && wranglerProc.pid) {
      try {
        process.kill(-wranglerProc.pid, 'SIGTERM');
      } catch {
        wranglerProc.kill('SIGTERM');
      }
      await sleep(500);
      if (wranglerProc.exitCode === null) {
        try {
          process.kill(-wranglerProc.pid, 'SIGKILL');
        } catch {
          wranglerProc.kill('SIGKILL');
        }
      }
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

void main();
