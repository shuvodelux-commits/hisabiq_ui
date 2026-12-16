'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');

function allocatePort() {
  if (process.env.PHASE7D2_E2E_PORT) return Promise.resolve(Number(process.env.PHASE7D2_E2E_PORT));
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

function dhakaToday() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Dhaka',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const val = (k) => parts.find((p) => p.type === k)?.value ?? '';
  return `${val('year')}-${val('month')}-${val('day')}`;
}

function addDaysIso(isoDate, deltaDays) {
  const d = new Date(`${isoDate}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function extractHashQueryParam(urlStr, param) {
  const parsed = new URL(urlStr);
  const hash = parsed.hash || '';
  const qIdx = hash.indexOf('?');
  if (qIdx < 0) return null;
  return new URLSearchParams(hash.slice(qIdx + 1)).get(param);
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

async function loginViaUi(page, baseUrl, phone, password) {
  await page.goto(`${baseUrl}/#/login`);
  await page.locator('#auth-phone').waitFor({ timeout: 15_000 });
  await page.locator('#auth-phone').fill(phone);
  await page.locator('#auth-password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL((url) => url.hash.startsWith('#/app/'), { timeout: 20_000 });
}

async function main() {
  const port = await allocatePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'hisabiq-phase7d2-e2e-'));
  const buildDir = path.join(tmpDir, 'dist');
  const persistDir = path.join(tmpDir, 'wrangler-state');
  let wranglerProc = null;
  let browser = null;
  const consoleErrors = [];
  const unexpectedErrors = [];
  const reconciliationApiErrors = [];
  const unexpected403Urls = [];
  let allowExpectedReopenConflictOnce = false;
  let expected409ConsoleCount = 0;
  let moneyAccountsGetCount = 0;

  try {
    const assetsDir = process.env.PHASE7D2_E2E_ASSETS_DIR || buildDir;
    if (!process.env.PHASE7D2_E2E_ASSETS_DIR) {
      console.log('[phase7d2-e2e] 1. Building connected bundle (VITE_HISABIQ_INTEGRATION_MODE=connected)...');
      runSync('npx', ['vite', 'build', '--outDir', buildDir, '--emptyOutDir'], {
        VITE_HISABIQ_INTEGRATION_MODE: 'connected',
      });
    } else {
      console.log(`[phase7d2-e2e] 1. Using prebuilt assets dir ${assetsDir}...`);
    }

    console.log('[phase7d2-e2e] 2. Applying local Control D1 migrations...');
    runSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'CONTROL_DB', '--local', '--persist-to', persistDir]);

    console.log(`[phase7d2-e2e] 3. Starting wrangler dev on ${baseUrl}...`);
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
        'JWT_SECRET:phase7d2-e2e-local-secret-do-not-use-in-prod-0123456789',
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

    await waitForHealth(baseUrl);
    const healthRes = await apiJson(baseUrl, 'GET', '/api/v1/health');
    assert.equal(healthRes.status, 200, `Health check failed; stderr: ${stderrBuf.slice(0, 400)}`);

    // Seed Dates anchored to Asia/Dhaka today
    const today = dhakaToday();
    const reconFromDate = addDaysIso(today, -10);
    const reconToDate = today;
    const openingDate = addDaysIso(reconFromDate, -2);
    const txnDate1 = addDaysIso(reconFromDate, 1);
    const txnDate2 = addDaysIso(reconFromDate, 3);
    const txnDate3 = addDaysIso(reconFromDate, 5);
    const txnDate4 = addDaysIso(reconFromDate, 7);
    const csvOffsetDate3 = addDaysIso(txnDate3, 4); // 4 days apart -> score 56 (suggested < 70)
    const csvOffsetDate4 = addDaysIso(txnDate4, 3); // 3 days apart (= today) -> score 64 (manual match)

    // Seed Owner, Accounts, Customer, Transactions, Roles, and Staff
    const ownerPhone = '01774007401';
    const ownerPass = 'OwnerPass!7D2';
    const signupRes = await apiJson(baseUrl, 'POST', '/api/v1/auth/signup', null, {
      fullName: 'Recon Owner',
      phone: ownerPhone,
      businessName: 'Padma Recon Hardware',
      password: ownerPass,
    });
    assert.equal(signupRes.status, 201, `Owner signup failed: ${JSON.stringify(signupRes.json)}`);
    const ownerToken = signupRes.json.data.accessToken;

    const bankCreateRes = await apiJson(
      baseUrl,
      'POST',
      '/api/v1/money/accounts',
      ownerToken,
      {
        name: 'DBBL Current',
        type: 'BANK',
        holderName: 'Padma Recon Hardware',
        reference: '110-220-330',
        openingAmountMinor: 1_000_000, // ৳10,000 opening before window
        openingDate,
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(bankCreateRes.status, 201, `Bank create failed: ${JSON.stringify(bankCreateRes.json)}`);

    const mfsCreateRes = await apiJson(
      baseUrl,
      'POST',
      '/api/v1/money/accounts',
      ownerToken,
      {
        name: 'bKash Merchant',
        type: 'MFS',
        holderName: 'Padma Recon Hardware',
        reference: '01774000999',
        openingAmountMinor: 500_000, // ৳5,000 opening before window
        openingDate,
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(mfsCreateRes.status, 201, `MFS create failed: ${JSON.stringify(mfsCreateRes.json)}`);

    const acctsRes = await apiJson(baseUrl, 'GET', '/api/v1/money/accounts', ownerToken);
    assert.equal(acctsRes.status, 200);
    const bankAccount = acctsRes.json.accounts.find((a) => a.name === 'DBBL Current');
    const mfsAccount = acctsRes.json.accounts.find((a) => a.name === 'bKash Merchant');
    const drawerAccount = acctsRes.json.accounts.find((a) => a.type === 'CASH' && a.isDrawer);
    assert.ok(bankAccount && mfsAccount && drawerAccount, 'Expected DBBL Current, bKash Merchant, and Cash Drawer');

    const custCreateRes = await apiJson(
      baseUrl,
      'POST',
      '/api/v2/parties',
      ownerToken,
      {
        selectedRole: 'CUSTOMER',
        name: 'Rahim Enterprise',
        phone: '01774007499',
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
    assert.equal(custCreateRes.status, 201, `Customer create failed: ${JSON.stringify(custCreateRes.json)}`);
    const customerId = custCreateRes.json.data.id;

    // Fund Cash Drawer with customer receipt (৳12,000) so Cash transfers/expenses stay positive
    const cashReceiptRes = await apiJson(
      baseUrl,
      'POST',
      '/api/v1/customer-payments',
      ownerToken,
      {
        customerPartyId: customerId,
        accountCode: `CASH:${drawerAccount.id}`,
        amountMinor: 1_200_000,
        saleIds: [],
        note: 'CASH-FUND-7D2',
        businessDate: txnDate1,
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(cashReceiptRes.status, 201, `Cash receipt failed: ${JSON.stringify(cashReceiptRes.json)}`);

    // 1. Bank Customer Payment (+৳15,000)
    const bankReceiptRes = await apiJson(
      baseUrl,
      'POST',
      '/api/v1/customer-payments',
      ownerToken,
      {
        customerPartyId: customerId,
        accountCode: `BANK:${bankAccount.id}`,
        amountMinor: 1_500_000,
        saleIds: [],
        note: 'INV-PAY-7D2',
        businessDate: txnDate1,
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(bankReceiptRes.status, 201, `Bank receipt failed: ${JSON.stringify(bankReceiptRes.json)}`);
    const bankReceiptNumber = bankReceiptRes.json?.data?.number;
    assert.ok(bankReceiptNumber, `Expected customer payment number in response: ${JSON.stringify(bankReceiptRes.json)}`);

    // 2. Cash -> DBBL Transfer (+৳8,000 with ref TRF-7D2-1)
    const transferInRes = await apiJson(
      baseUrl,
      'POST',
      '/api/v1/money/movements',
      ownerToken,
      {
        kind: 'TRANSFER',
        fromAccountCode: `CASH:${drawerAccount.id}`,
        toAccountCode: `BANK:${bankAccount.id}`,
        amountMinor: 800_000,
        businessDate: txnDate2,
        reference: 'TRF-7D2-1',
        note: 'Cash deposit into DBBL',
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(transferInRes.status, 201, `Transfer IN failed: ${JSON.stringify(transferInRes.json)}`);

    // 3. Expense Categories & DBBL Paid Expense (-৳2,500) + Small Cash Expense (-৳500)
    const catRes = await apiJson(baseUrl, 'GET', '/api/v1/expenses/categories', ownerToken);
    assert.equal(catRes.status, 200);
    const categoryId = catRes.json.data[0]?.id;
    assert.ok(categoryId, 'Default expense category required');

    const bankExpRes = await apiJson(
      baseUrl,
      'POST',
      '/api/v1/expenses',
      ownerToken,
      {
        categoryId,
        title: 'Office Internet & Utilities',
        totalMinor: 250_000,
        payeeName: 'Dhaka Net Co',
        referenceNo: 'EXP-NET-7D2',
        businessDate: txnDate3,
        payments: [{ accountCode: `BANK:${bankAccount.id}`, amountMinor: 250_000 }],
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(bankExpRes.status, 201, `Bank expense failed: ${JSON.stringify(bankExpRes.json)}`);

    const cashExpRes = await apiJson(
      baseUrl,
      'POST',
      '/api/v1/expenses',
      ownerToken,
      {
        categoryId,
        title: 'Tea & Snacks Cash',
        totalMinor: 50_000,
        businessDate: txnDate4,
        payments: [{ accountCode: `CASH:${drawerAccount.id}`, amountMinor: 50_000 }],
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(cashExpRes.status, 201, `Cash expense failed: ${JSON.stringify(cashExpRes.json)}`);

    // 4. In-transit DBBL -> bKash Transfer (-৳4,000 DBBL, +৳4,000 bKash)
    const inTransitRes = await apiJson(
      baseUrl,
      'POST',
      '/api/v1/money/movements',
      ownerToken,
      {
        kind: 'TRANSFER',
        fromAccountCode: `BANK:${bankAccount.id}`,
        toAccountCode: `BANK:${mfsAccount.id}`,
        amountMinor: 400_000,
        businessDate: txnDate4,
        reference: 'INT-7D2-1',
        note: 'Inter-account remittance',
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(inTransitRes.status, 201, `In-transit transfer failed: ${JSON.stringify(inTransitRes.json)}`);

    // Create Bank Viewer role (bank.account.view ONLY -> no cash visibility, read-only) & Storekeeper
    const bankViewerRoleRes = await apiJson(baseUrl, 'POST', '/api/v1/roles', ownerToken, {
      name: 'Bank Viewer 7D2',
      permissions: ['bank.account.view'],
    });
    assert.equal(bankViewerRoleRes.status, 201, `Role create failed: ${JSON.stringify(bankViewerRoleRes.json)}`);
    const bankViewerPhone = '01774007402';
    const bankViewerPass = 'ViewerPass!7D2';
    const viewerCreate = await apiJson(baseUrl, 'POST', '/api/v1/users', ownerToken, {
      displayName: 'Nadia Bank Viewer',
      phone: bankViewerPhone,
      password: bankViewerPass,
      roleId: bankViewerRoleRes.json.data.id,
    });
    assert.equal(viewerCreate.status, 201, `Bank viewer create failed: ${JSON.stringify(viewerCreate.json)}`);

    const rolesRes = await apiJson(baseUrl, 'GET', '/api/v1/roles', ownerToken);
    assert.equal(rolesRes.status, 200);
    const storekeeperRole = rolesRes.json.data.roles.find((r) => r.code === 'storekeeper');
    assert.ok(storekeeperRole, 'Storekeeper system role required');
    const storePhone = '01774007403';
    const storePass = 'StorePass!7D2';
    const storeCreate = await apiJson(baseUrl, 'POST', '/api/v1/users', ownerToken, {
      displayName: 'Rafiq Storekeeper',
      phone: storePhone,
      password: storePass,
      roleId: storekeeperRole.id,
    });
    assert.equal(storeCreate.status, 201, `Storekeeper create failed: ${JSON.stringify(storeCreate.json)}`);

    // Launch Playwright Chromium
    const executablePath = resolveChromiumExecutable();
    browser = await chromium.launch({ headless: true, executablePath });

    const attachMonitors = (p) => {
      p.on('pageerror', (err) => unexpectedErrors.push(`pageerror: ${err.message}`));
      p.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      p.on('response', (res) => {
        const resUrl = res.url();
        if (!resUrl.includes('/api/')) return;
        const pathName = new URL(resUrl).pathname;
        if (res.request().method() === 'GET' && pathName === '/api/v1/money/accounts') {
          moneyAccountsGetCount += 1;
        }
        if (res.status() >= 500) {
          unexpectedErrors.push(`5xx API: ${res.status()} ${pathName}`);
        }
        if (
          res.status() === 409 &&
          allowExpectedReopenConflictOnce &&
          pathName.endsWith('/reopen')
        ) {
          allowExpectedReopenConflictOnce = false;
          expected409ConsoleCount += 1;
          return;
        }
        if (
          res.status() >= 400 &&
          (pathName.startsWith('/api/v1/money/reconciliations') || pathName.startsWith('/api/v1/money/accounts'))
        ) {
          reconciliationApiErrors.push(`${res.status()} ${pathName}`);
        }
        if (
          res.status() === 403 &&
          !pathName.startsWith('/api/v1/settings') &&
          !pathName.startsWith('/api/v1/money/day')
        ) {
          unexpected403Urls.push(pathName);
        }
      });
    };

    const startBrowserSession = async (viewport = { width: 1440, height: 900 }, acceptDownloads = true) => {
      const ctx = await browser.newContext({ viewport, acceptDownloads, reducedMotion: 'reduce' });
      const p = await ctx.newPage();
      attachMonitors(p);
      return { ctx, page: p };
    };

    const ownerSession = await startBrowserSession();
    const page = ownerSession.page;
    await loginViaUi(page, baseUrl, ownerPhone, ownerPass);

    // =========================================================================
    // SCENARIO 1: Finance -> Reconciliation deep link & Start REC-000001
    // =========================================================================
    console.log('[phase7d2-e2e] 1. Finance deep link & Start REC-000001...');
    await page.goto(`${baseUrl}/#/app/finance`);
    const reconBtn = page.locator(`[data-reconcile-account-btn="${bankAccount.id}"]`);
    await reconBtn.waitFor({ timeout: 15_000 });
    await reconBtn.click();

    await page.locator('[data-connected-reconciliation-workspace]').waitFor({ timeout: 15_000 });
    assert.equal(extractHashQueryParam(page.url(), 'accountId'), bankAccount.id);

    await page.locator('[data-start-recon-btn]').click();
    const startDialog = page.locator('[data-start-recon-dialog]');
    await startDialog.waitFor({ timeout: 10_000 });
    const startAcctText = await page.locator('#start-recon-account').textContent();
    assert.ok(startAcctText && startAcctText.includes('DBBL Current'), `Expected DBBL Current selected, got ${startAcctText}`);
    await page.locator('#start-recon-from').fill(reconFromDate);
    await page.locator('#start-recon-to').fill(reconToDate);
    await page.locator('[data-confirm-start-recon-btn]').click();
    await startDialog.waitFor({ state: 'hidden', timeout: 15_000 });

    await page.locator('[data-upload-statement-btn]').waitFor({ timeout: 15_000 });
    const rec1Id = extractHashQueryParam(page.url(), 'id');
    assert.ok(rec1Id, 'Expected URL ?id= synced after starting REC-000001');
    await page.getByText('REC-000001').first().waitFor({ timeout: 10_000 });

    // =========================================================================
    // SCENARIO 2: Upload UTF-8 BOM + Bangla + multiline CSV, confirm, R2 byte-for-byte download & safe CSV export
    // =========================================================================
    console.log('[phase7d2-e2e] 2. Upload BOM+Bangla+multiline CSV, R2 download & safe CSV export...');
    // Intentionally omit Balance header so statementClosingMinor is null until entered in Complete dialog (Fix 1 coverage)
    const csvContent = [
      '\uFEFFDate,Description,Reference,Amount',
      `${txnDate1},"Rahim Enterprise Receipt","${bankReceiptNumber}",15000.00`,
      `${txnDate2},"Cash Deposit Transfer","TRF-7D2-1",8000.00`,
      `${csvOffsetDate3},"বিদ্যুৎ ও ইন্টারনেট\nবিল\tপরিশোধ","",-2500.00`,
      `${txnDate4},"=SUM(A1) Bank SMS চার্জ","SMS-FEE-1",-15.00`,
    ].join('\r\n');
    const uploadedCsvBytes = Buffer.from(csvContent, 'utf8');

    await page.locator('[data-upload-statement-btn]').click();
    const uploadDialog = page.locator('[data-upload-statement-dialog]');
    await uploadDialog.waitFor({ timeout: 10_000 });
    await page.locator('#recon-statement-file-input').setInputFiles({
      name: 'dbbl-statement.csv',
      mimeType: 'text/csv',
      buffer: uploadedCsvBytes,
    });
    await page.locator('[data-preview-line-row="3"]').waitFor({ timeout: 15_000 });
    assert.equal(await page.locator('#preview-closing-balance').inputValue(), '');

    await page.locator('[data-confirm-statement-btn]').click();
    await uploadDialog.waitFor({ state: 'hidden', timeout: 15_000 });
    await page.locator('[data-download-file-btn]').first().waitFor({ timeout: 15_000 });

    // R2 Download exact byte comparison
    const [r2Download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('[data-download-file-btn]').first().click(),
    ]);
    const r2Path = await r2Download.path();
    assert.ok(r2Path, 'R2 download path must exist');
    const r2DownloadedBytes = readFileSync(r2Path);
    assert.deepEqual(r2DownloadedBytes, uploadedCsvBytes, 'R2 downloaded bytes must match uploaded CSV exactly');

    // Safe CSV Export & formula-injection sanitization
    const [csvExportDl] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('[data-export-recon-csv-btn]').click(),
    ]);
    const csvExportPath = await csvExportDl.path();
    const exportedCsv = readFileSync(csvExportPath, 'utf8');
    assert.ok(exportedCsv.includes("'=SUM(A1) Bank SMS চার্জ"), 'Export CSV must escape leading = formula');
    assert.ok(exportedCsv.includes('বিদ্যুৎ ও ইন্টারনেট বিল পরিশোধ'), 'Export CSV must retain normalized Bangla description');

    // =========================================================================
    // SCENARIO 3: Blockers, Suggestion/Manual Match, Outstanding, Statement-Only -> Ignore, Source Link, Complete & Reload
    // =========================================================================
    console.log('[phase7d2-e2e] 3. Resolving blockers, Source link, Complete REC-000001 & reload persistence...');
    await page.locator('[data-recon-blockers]').waitFor({ timeout: 10_000 });
    assert.equal(await page.locator('[data-complete-recon-btn]').isDisabled(), true);

    // Match Bangla -2,500 expense row via Suggested ERP match
    const expenseStmtRow = page.locator('[data-recon-statement-pane] button[data-stmt-row]', {
      hasText: 'বিদ্যুৎ ও ইন্টারনেট',
    });
    await expenseStmtRow.click();
    await page.locator('[data-recon-suggestions] button[data-suggestion-match-btn]').first().click();
    await expenseStmtRow.getByText('Manual matched').waitFor({ timeout: 10_000 });

    // Mark in-transit -4,000 ERP transfer row as OUTSTANDING
    const inTransitLedgerRow = page.locator('[data-recon-erp-list] [data-ledger-row]', {
      hasText: 'INT-7D2-1',
    });
    await inTransitLedgerRow.locator('[data-mark-outstanding-btn]').click();
    await inTransitLedgerRow.getByText('Outstanding').waitFor({ timeout: 10_000 });

    // Select SMS fee row -> Mark statement-only -> verify blocker still blocks -> Unmatch -> Mark Ignored
    const feeStmtRow = page.locator('[data-recon-statement-pane] button[data-stmt-row]', {
      hasText: 'SMS-FEE-1',
    });
    await feeStmtRow.click();
    await page.locator('[data-mark-stmt-only-btn]').click();
    await page.locator('[data-unmatch-stmt-btn]').waitFor({ timeout: 10_000 });
    assert.equal(await page.locator('[data-complete-recon-btn]').isDisabled(), true);
    await page.locator('[data-recon-blockers]').getByText(/statement-only/i).waitFor({ timeout: 5_000 });

    await page.locator('[data-unmatch-stmt-btn]').click();
    await page.locator('[data-mark-stmt-ignore-btn]').waitFor({ timeout: 10_000 });
    await page.locator('[data-mark-stmt-ignore-btn]').click();
    await feeStmtRow.getByText('Ignored').waitFor({ timeout: 10_000 });

    // Now Complete button MUST be enabled even though statementClosingMinor is still null (Fix 1)
    await page.waitForFunction(
      () => {
        const btn = document.querySelector('[data-complete-recon-btn]');
        return Boolean(btn) && !btn.hasAttribute('disabled');
      },
      undefined,
      { timeout: 10_000 },
    );

    // Verify Open Source deep link navigates cleanly to /app/expenses and back
    const expLedgerRow = page.locator('[data-recon-erp-list] [data-ledger-row]', {
      hasText: 'Office Internet',
    });
    await expLedgerRow.locator('[data-open-source-btn]').click();
    await page.waitForURL((url) => url.hash.includes('/app/expenses'), { timeout: 15_000 });
    await page.locator('[data-connected-expenses]').waitFor({ timeout: 15_000 });
    await page.goto(`${baseUrl}/#/app/reconciliation?id=${rec1Id}`);
    await page.locator('[data-complete-recon-btn]').waitFor({ timeout: 15_000 });

    // Complete REC-000001 with exact reconciled closing balance (10,000 + 15,000 + 8,000 - 2,500 = 30,500)
    await page.locator('[data-complete-recon-btn]').click();
    const completeDialog = page.locator('[data-complete-recon-dialog]');
    await completeDialog.waitFor({ timeout: 10_000 });
    await page.locator('#complete-closing-balance').fill('30500.00');
    await page.locator('#complete-recon-note').fill('Nov-Dec DBBL statement verified');
    await page.locator('[data-confirm-complete-recon-btn]').click();
    await completeDialog.waitFor({ state: 'hidden', timeout: 15_000 });
    await page.locator('[data-reopen-recon-btn]').waitFor({ timeout: 10_000 });

    // Reload persistence check
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('[data-reopen-recon-btn]').waitFor({ timeout: 15_000 });

    // =========================================================================
    // SCENARIO 4: Post-completion ledger mutation -> changedSinceCompletion & Reopen
    // =========================================================================
    console.log('[phase7d2-e2e] 4. Post-completion drift detection & periods.reopen reopen...');
    const lateTransferRes = await apiJson(
      baseUrl,
      'POST',
      '/api/v1/money/movements',
      ownerToken,
      {
        kind: 'TRANSFER',
        fromAccountCode: `CASH:${drawerAccount.id}`,
        toAccountCode: `BANK:${bankAccount.id}`,
        amountMinor: 100_000, // +৳1,000 late adjustment
        businessDate: txnDate2,
        reference: 'LATE-7D2',
        note: 'Late bank adjustment entry',
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(lateTransferRes.status, 201, `Late transfer failed: ${JSON.stringify(lateTransferRes.json)}`);

    await page.locator('[data-refresh-recon-btn]').click();
    const changedBanner = page.locator('[data-recon-changed-banner]');
    await changedBanner.waitFor({ timeout: 15_000 });
    await changedBanner.getByText('ADDED').waitFor({ timeout: 5_000 });

    await page.locator('[data-reopen-recon-btn]').click();
    const reopenDialog = page.locator('[data-reopen-recon-dialog]');
    await reopenDialog.waitFor({ timeout: 10_000 });
    await page.locator('#reopen-recon-reason').fill('Late transfer audit adjustment');
    await page.locator('[data-confirm-reopen-recon-btn]').click();
    await reopenDialog.waitFor({ state: 'hidden', timeout: 15_000 });

    const reopenedBanner = page.locator('[data-recon-reopened-banner]');
    await reopenedBanner.waitFor({ timeout: 15_000 });
    await reopenedBanner.getByText('Late transfer audit adjustment').waitFor({ timeout: 5_000 });
    await page.locator('[data-upload-statement-btn]').waitFor({ timeout: 10_000 });

    // =========================================================================
    // SCENARIO 5: MFS REC-000002 + Honest PDF Handling + Manual Line + Manual Match + Complete
    // =========================================================================
    console.log('[phase7d2-e2e] 5. MFS REC-000002 with honest PDF handling & manual match...');
    await page.locator('[data-start-recon-btn]').click();
    await startDialog.waitFor({ timeout: 10_000 });
    await page.locator('#start-recon-account').click();
    await page.getByRole('option', { name: /bKash Merchant/i }).click();
    await page.locator('#start-recon-from').fill(reconFromDate);
    await page.locator('#start-recon-to').fill(reconToDate);
    await page.locator('[data-confirm-start-recon-btn]').click();
    await startDialog.waitFor({ state: 'hidden', timeout: 15_000 });

    await page.getByText('REC-000002').first().waitFor({ timeout: 15_000 });
    const rec2Id = extractHashQueryParam(page.url(), 'id');
    assert.ok(rec2Id && rec2Id !== rec1Id, 'REC-000002 should have distinct URL id');

    await page.locator('[data-upload-statement-btn]').click();
    await uploadDialog.waitFor({ timeout: 10_000 });
    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'utf8');
    await page.locator('#recon-statement-file-input').setInputFiles({
      name: 'bkash-statement.pdf',
      mimeType: 'application/pdf',
      buffer: pdfBytes,
    });

    const problemsBox = page.locator('[data-statement-problems]');
    await problemsBox.waitFor({ timeout: 15_000 });
    await problemsBox.getByText(/PDF_EXTRACTION_UNSUPPORTED/).waitFor({ timeout: 5_000 });

    await page.locator('#preview-closing-balance').fill('9000.00');
    await page.locator('[data-add-preview-line-btn]').click();
    const previewRow0 = page.locator('[data-preview-line-row="0"]');
    await previewRow0.waitFor({ timeout: 5_000 });
    // Date 3 days apart + alternate ref so backend scores 64 (<70 auto-match) -> manual match path exercised
    await previewRow0.getByLabel(/Line 1 date/i).fill(csvOffsetDate4);
    await previewRow0.getByLabel(/Line 1 description/i).fill('bKash Inflow Settlement');
    await previewRow0.getByLabel(/Line 1 reference/i).fill('BKASH-TRX');
    await previewRow0.getByLabel(/Line 1 amount/i).fill('4000.00');

    await page.locator('[data-confirm-statement-btn]').click();
    await uploadDialog.waitFor({ state: 'hidden', timeout: 15_000 });

    const mfsLedgerRow = page.locator('[data-recon-erp-list] [data-ledger-row]', {
      hasText: 'INT-7D2-1',
    });
    await mfsLedgerRow.locator('[data-manual-match-btn]').click();
    await mfsLedgerRow.getByText('Manual matched').waitFor({ timeout: 10_000 });

    await page.locator('[data-complete-recon-btn]').click();
    await completeDialog.waitFor({ timeout: 10_000 });
    await page.locator('[data-confirm-complete-recon-btn]').click();
    await completeDialog.waitFor({ state: 'hidden', timeout: 15_000 });
    await page.locator('[data-reopen-recon-btn]').waitFor({ timeout: 10_000 });

    // =========================================================================
    // SCENARIO 6: TopBar Global Search Deep-Link to REC-000001
    // =========================================================================
    console.log('[phase7d2-e2e] 6. Global Search deep-link back to REC-000001...');
    const searchBox = page.locator('header input[type="search"], header input[role="combobox"]').first();
    await searchBox.click();
    await searchBox.fill('REC-000001');
    const reconOpt = page.getByRole('option', { name: /REC-000001/i });
    await reconOpt.waitFor({ timeout: 10_000 });
    await reconOpt.click();

    await page.waitForFunction(
      (expectedId) => window.location.hash.includes(expectedId),
      rec1Id,
      { timeout: 15_000 },
    );
    await page.locator('[data-recon-reopened-banner]').waitFor({ timeout: 15_000 });

    // =========================================================================
    // SCENARIO 6B: History Search, Account/Status Filters (P1 #1 Regression Guard)
    // =========================================================================
    console.log('[phase7d2-e2e] 6B. History search & status/account filters stay on History tab while ?id= is set...');
    await page.locator('[data-recon-tab-btn="history"]').click();
    await page.locator('[data-recon-history-tab]').waitFor({ timeout: 10_000 });

    const historySearchBox = page.getByRole('textbox', { name: 'Search history' });
    await historySearchBox.fill('REC-000002');
    // Must stay on History tab while typing (must NOT bounce back to Reconcile tab)
    assert.equal(await page.locator('[data-recon-history-tab]').isVisible(), true);
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await page.locator(`[data-history-row="${rec1Id}"]`).waitFor({ state: 'hidden', timeout: 10_000 });
    await page.locator(`[data-history-row="${rec2Id}"]`).waitFor({ timeout: 10_000 });

    await historySearchBox.fill('');
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await page.locator(`[data-history-row="${rec1Id}"]`).waitFor({ timeout: 10_000 });

    await page.getByRole('combobox', { name: 'Status filter' }).click();
    await page.getByRole('option', { name: 'Completed', exact: true }).click();
    await page.locator(`[data-history-row="${rec1Id}"]`).waitFor({ state: 'hidden', timeout: 10_000 });
    await page.locator(`[data-history-row="${rec2Id}"]`).waitFor({ timeout: 10_000 });

    const accountsBeforeHistoryOpen = moneyAccountsGetCount;
    await page.locator(`[data-open-recon-btn="${rec2Id}"]`).click();
    await page.locator('[data-reopen-recon-btn]').waitFor({ timeout: 15_000 });
    await page.locator('[data-connected-reconciliation-workspace]').getByText('REC-000002').first().waitFor({ timeout: 10_000 });
    assert.equal(moneyAccountsGetCount, accountsBeforeHistoryOpen, 'Opening history row must not re-run boot');

    await page.locator('[data-recon-tab-btn="history"]').click();
    await page.locator('[data-recon-history-tab]').waitFor({ timeout: 10_000 });
    assert.equal(
      await page.locator(`[data-history-row="${rec1Id}"]`).isVisible(),
      false,
      'Active Completed filter must stay applied after opening a history row',
    );
    await page.locator(`[data-history-row="${rec2Id}"]`).waitFor({ timeout: 10_000 });

    await page.getByRole('combobox', { name: 'Status filter' }).click();
    await page.getByRole('option', { name: 'All statuses', exact: true }).click();
    await page.locator(`[data-history-row="${rec1Id}"]`).waitFor({ timeout: 10_000 });

    await page.getByRole('combobox', { name: 'Account filter' }).click();
    await page.getByRole('option', { name: /DBBL Current/i }).click();
    await page.locator(`[data-history-row="${rec2Id}"]`).waitFor({ state: 'hidden', timeout: 10_000 });
    await page.locator(`[data-history-row="${rec1Id}"]`).waitFor({ timeout: 10_000 });
    await page.getByRole('combobox', { name: 'Account filter' }).click();
    await page.getByRole('option', { name: 'All accounts', exact: true }).click();
    await page.locator(`[data-history-row="${rec2Id}"]`).waitFor({ timeout: 10_000 });

    // =========================================================================
    // SCENARIO 6C: ?account=<name> Deep-Link & Real 409 VERSION_CONFLICT Recovery on Reopen
    // =========================================================================
    console.log('[phase7d2-e2e] 6C. ?account=<name> deep-link & 409 VERSION_CONFLICT recovery on Reopen...');
    const accountsBeforeUrlHops = moneyAccountsGetCount;
    await page.goto(`${baseUrl}/#/app/reconciliation?account=${encodeURIComponent('bKash Merchant')}`);
    await page.locator('[data-reopen-recon-btn]').waitFor({ timeout: 15_000 });
    await page.locator('[data-connected-reconciliation-workspace]').getByText(/bKash Merchant \(MFS\)/).waitFor({ timeout: 10_000 });
    await page.locator('[data-connected-reconciliation-workspace]').getByText('REC-000002').first().waitFor({ timeout: 10_000 });

    await page.goto(`${baseUrl}/#/app/reconciliation?id=${rec1Id}`);
    await page.locator('[data-recon-reopened-banner]').waitFor({ timeout: 15_000 });
    await page.locator('[data-connected-reconciliation-workspace]').getByText('REC-000001').first().waitFor({ timeout: 10_000 });

    await page.goto(`${baseUrl}/#/app/reconciliation?account=${encodeURIComponent('bKash Merchant')}`);
    await page.locator('[data-reopen-recon-btn]').waitFor({ timeout: 15_000 });
    await page.locator('[data-connected-reconciliation-workspace]').getByText(/bKash Merchant \(MFS\)/).waitFor({ timeout: 10_000 });
    await page.locator('[data-connected-reconciliation-workspace]').getByText('REC-000002').first().waitFor({ timeout: 10_000 });
    assert.equal(moneyAccountsGetCount, accountsBeforeUrlHops, 'Secondary URL transitions must not re-run boot');

    await page.locator('[data-reopen-recon-btn]').click();
    await reopenDialog.waitFor({ timeout: 10_000 });
    await page.locator('#reopen-recon-reason').fill('Conflict retry verification');

    // Concurrently mutate REC-000002 behind the scenes so cached dialog version becomes stale (+2 versions)
    const wsBeforeRes = await apiJson(baseUrl, 'GET', `/api/v1/money/reconciliations/${rec2Id}`, ownerToken);
    assert.equal(wsBeforeRes.status, 200);
    const vStale = wsBeforeRes.json.data.version;
    const bgReopen = await apiJson(
      baseUrl,
      'POST',
      `/api/v1/money/reconciliations/${rec2Id}/reopen`,
      ownerToken,
      { reason: 'Concurrent reopen', version: vStale },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(bgReopen.status, 200, `Concurrent reopen failed: ${JSON.stringify(bgReopen.json)}`);
    const bgComplete = await apiJson(
      baseUrl,
      'POST',
      `/api/v1/money/reconciliations/${rec2Id}/complete`,
      ownerToken,
      { statementClosingBalanceMinor: 900_000, note: 'Concurrent re-complete', version: bgReopen.json.data.version },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(bgComplete.status, 200, `Concurrent re-complete failed: ${JSON.stringify(bgComplete.json)}`);

    // First submit triggers 409 VERSION_CONFLICT, auto-refreshes reopenTarget.version, and rotates op key
    allowExpectedReopenConflictOnce = true;
    await page.locator('[data-confirm-reopen-recon-btn]').click();
    await reopenDialog.locator('[role="alert"]').waitFor({ timeout: 10_000 });
    // Second submit succeeds cleanly with refreshed version & rotated Idempotency-Key
    await page.locator('[data-confirm-reopen-recon-btn]').click();
    await reopenDialog.waitFor({ state: 'hidden', timeout: 15_000 });
    await page.locator('[data-recon-reopened-banner]').getByText('Conflict retry verification').waitFor({ timeout: 10_000 });

    // =========================================================================
    // SCENARIO 7: History Load More Cursor Pagination & Mobile 390x844 Overflow Check
    // =========================================================================
    console.log('[phase7d2-e2e] 7. History Load More cursor pagination & Mobile 390x844 overflow check...');
    for (let i = 0; i < 25; i += 1) {
      const histDay = addDaysIso(today, -30 - i);
      const r = await apiJson(
        baseUrl,
        'POST',
        '/api/v1/money/reconciliations',
        ownerToken,
        { accountId: drawerAccount.id, fromDate: histDay, toDate: histDay },
        { 'Idempotency-Key': makeUlid() },
      );
      assert.equal(r.status, 201, `Seed pagination recon failed: ${JSON.stringify(r.json)}`);
    }

    await page.setViewportSize({ width: 390, height: 844 });
    const reconcileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    assert.ok(reconcileOverflow <= 1, `Mobile overflow on Reconcile tab: ${reconcileOverflow}px`);

    await page.locator('[data-recon-tab-btn="history"]').click();
    await page.getByRole('combobox', { name: 'Account filter' }).click();
    await page.getByRole('option', { name: 'All accounts', exact: true }).click();
    const loadMoreBtn = page.getByRole('button', { name: 'Load more', exact: true });
    await loadMoreBtn.waitFor({ timeout: 10_000 });
    assert.equal(await page.locator('[data-history-row]').count(), 25);
    await loadMoreBtn.click();
    await page.waitForFunction(
      () => document.querySelectorAll('[data-history-row]').length > 25,
      undefined,
      { timeout: 10_000 },
    );

    const historyOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    assert.ok(historyOverflow <= 1, `Mobile overflow on History tab: ${historyOverflow}px`);

    await page.setViewportSize({ width: 1440, height: 900 });
    await ownerSession.ctx.close();

    // =========================================================================
    // SCENARIO 8: RBAC Isolation (Bank Viewer read-only + no CASH, Storekeeper denied)
    // =========================================================================
    console.log('[phase7d2-e2e] 8. RBAC isolation (Bank Viewer & Storekeeper)...');
    const cashReconCreate = await apiJson(
      baseUrl,
      'POST',
      '/api/v1/money/reconciliations',
      ownerToken,
      {
        accountId: drawerAccount.id,
        fromDate: reconFromDate,
        toDate: reconToDate,
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(cashReconCreate.status, 201, `Cash recon create failed: ${JSON.stringify(cashReconCreate.json)}`);
    const cashReconId = cashReconCreate.json.data.id;

    // Bank Viewer browser session
    const viewerSession = await startBrowserSession();
    const viewerPage = viewerSession.page;
    await loginViaUi(viewerPage, baseUrl, bankViewerPhone, bankViewerPass);
    await viewerPage.goto(`${baseUrl}/#/app/reconciliation`);
    await viewerPage.locator('[data-connected-reconciliation-workspace]').waitFor({ timeout: 15_000 });
    await viewerPage.getByText('Read only').first().waitFor({ timeout: 10_000 });
    assert.equal(await viewerPage.locator('[data-start-recon-btn]').count(), 0);
    assert.equal(await viewerPage.locator('[data-upload-statement-btn]').count(), 0);
    assert.equal(await viewerPage.locator('[data-complete-recon-btn]').count(), 0);
    assert.equal(await viewerPage.locator('[data-reopen-recon-btn]').count(), 0);

    await viewerPage.locator('[data-recon-tab-btn="history"]').click();
    await viewerPage.locator(`[data-history-row="${rec1Id}"]`).waitFor({ timeout: 10_000 });
    await viewerPage.locator(`[data-history-row="${rec2Id}"]`).waitFor({ timeout: 10_000 });
    assert.equal(
      await viewerPage.locator(`[data-history-row="${cashReconId}"]`).count(),
      0,
      'Bank Viewer must not see CASH reconciliation in History',
    );
    await viewerSession.ctx.close();

    // Verify Bank Viewer API denial on CASH reconciliation
    const viewerLoginRes = await apiJson(baseUrl, 'POST', '/api/v1/auth/login', null, {
      identifier: bankViewerPhone,
      password: bankViewerPass,
    });
    assert.equal(viewerLoginRes.status, 200);
    const viewerCashGet = await apiJson(
      baseUrl,
      'GET',
      `/api/v1/money/reconciliations/${cashReconId}`,
      viewerLoginRes.json.data.accessToken,
    );
    assert.ok(
      viewerCashGet.status === 403 || viewerCashGet.status === 404,
      `Expected 403/404 for Bank Viewer on CASH reconciliation, got ${viewerCashGet.status}`,
    );

    // Storekeeper denied UI
    const storeSession = await startBrowserSession();
    const storePage = storeSession.page;
    await loginViaUi(storePage, baseUrl, storePhone, storePass);
    await storePage.goto(`${baseUrl}/#/app/reconciliation`);
    await storePage.locator('[data-recon-no-access]').waitFor({ timeout: 15_000 });
    await storeSession.ctx.close();

    assert.equal(allowExpectedReopenConflictOnce, false, 'Expected intentional 409 VERSION_CONFLICT test to fire');
    let remainingExpected409 = expected409ConsoleCount;
    const unexpectedConsoleErrors = consoleErrors.filter((m) => {
      if (m.includes('status of 403')) return false;
      if (m.includes('status of 409') && remainingExpected409 > 0) {
        remainingExpected409 -= 1;
        return false;
      }
      return true;
    });
    assert.equal(
      reconciliationApiErrors.length,
      0,
      `Reconciliation/money API errors observed: ${reconciliationApiErrors.join(' | ')}`,
    );
    assert.equal(
      unexpected403Urls.length,
      0,
      `Unexpected 403 API URLs observed: ${unexpected403Urls.join(' | ')}`,
    );
    assert.equal(
      unexpectedConsoleErrors.length,
      0,
      `Console errors observed: ${unexpectedConsoleErrors.join(' | ')}`,
    );
    assert.equal(unexpectedErrors.length, 0, `Unexpected runtime/5xx errors: ${unexpectedErrors.join(' | ')}`);

    console.log('[phase7d2-e2e] ALL PHASE 7D-2 CONNECTED RECONCILIATION E2E SCENARIOS PASSED.');
  } finally {
    if (browser) {
      await browser.close().catch(() => undefined);
    }
    if (wranglerProc && wranglerProc.pid) {
      try {
        process.kill(-wranglerProc.pid, 'SIGTERM');
      } catch {
        try {
          wranglerProc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[phase7d2-e2e] FAILED:', err);
  process.exit(1);
});
