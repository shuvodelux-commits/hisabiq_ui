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
  if (process.env.PHASE7C2_E2E_PORT) return Promise.resolve(Number(process.env.PHASE7C2_E2E_PORT));
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 8809;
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
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'hisabiq-phase7c2-e2e-'));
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
    console.log('[phase7c2-e2e] Building connected SPA into disposable dir...');
    runSync('npx', ['vite', 'build', '--outDir', buildDir, '--emptyOutDir'], {
      VITE_HISABIQ_INTEGRATION_MODE: 'connected',
    });

    console.log('[phase7c2-e2e] Applying local Control D1 migrations...');
    runSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'hisabiq-control', '--local', '--persist-to', persistDir]);

    console.log(`[phase7c2-e2e] Starting wrangler dev on ${baseUrl}...`);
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
        'JWT_SECRET:phase7c2-e2e-local-secret-do-not-use-in-prod-0123456789',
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
    console.log('[phase7c2-e2e] wrangler dev healthy; seeding tenant, serial/non-serial products, supplier, customer, bank & RBAC staff...');

    // 1. Seed Owner
    const ownerPhone = '01772007301';
    const ownerPass = 'OwnerPass!7C2';
    const signup = await apiJson(baseUrl, 'POST', '/api/v1/auth/signup', null, {
      fullName: 'Tariq Owner',
      phone: ownerPhone,
      businessName: 'Delta Electronics & Appliances',
      password: ownerPass,
    });
    assert.equal(signup.status, 201, `Signup failed: ${JSON.stringify(signup.json)}`);
    const ownerToken = signup.json.data.accessToken;

    // 2. Seed unit
    const createPcs = await apiJson(baseUrl, 'POST', '/api/v1/catalog/units', ownerToken, { name: 'Pcs7C2' });
    assert.equal(createPcs.status, 201);
    const catalog = await apiJson(baseUrl, 'GET', '/api/v1/catalog', ownerToken);
    assert.equal(catalog.status, 200);
    const pcsUnit = catalog.json.data.units.find((u) => u.name === 'Pcs7C2');
    assert.ok(pcsUnit, 'Pcs7C2 unit missing');

    // 3. Seed Supplier ('Padma Electric') & Customer ('Rahim Traders')
    const supRes = await apiJson(
      baseUrl,
      'POST',
      '/api/v2/parties',
      ownerToken,
      {
        selectedRole: 'SUPPLIER',
        name: 'Padma Electric',
        phone: '01772007355',
        roles: ['SUPPLIER'],
        address: 'Nawabpur, Dhaka',
        guardianName: null,
        nid: null,
        email: null,
        notes: null,
        customerGroupId: null,
        creditLimitMinor: null,
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(supRes.status, 201, `Supplier create failed: ${JSON.stringify(supRes.json)}`);

    const custPhone = '01772007399';
    const custRes = await apiJson(
      baseUrl,
      'POST',
      '/api/v2/parties',
      ownerToken,
      {
        selectedRole: 'CUSTOMER',
        name: 'Rahim Traders',
        phone: custPhone,
        roles: ['CUSTOMER'],
        address: 'Uttara, Dhaka',
        guardianName: null,
        nid: null,
        email: null,
        notes: null,
        customerGroupId: null,
        creditLimitMinor: 1_000_000,
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(custRes.status, 201, `Customer create failed: ${JSON.stringify(custRes.json)}`);

    // 4. Seed BANK account for clean payouts/collections independent of cash session state
    const bankRes = await apiJson(
      baseUrl,
      'POST',
      '/api/v1/money/accounts',
      ownerToken,
      {
        name: 'City Bank Main',
        type: 'BANK',
        openingAmountMinor: 500_000,
        openingDate: new Date().toISOString().slice(0, 10),
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(bankRes.status, 201, `Bank create failed: ${JSON.stringify(bankRes.json)}`);

    // 5. Seed serialized product (Walton Fridge) and non-serialized warranted product (Stabilizer 1000VA)
    const waltonCreate = await apiJson(
      baseUrl,
      'POST',
      '/api/v1/products/rich',
      ownerToken,
      {
        name: 'Walton Fridge',
        nameBn: 'ওয়ালটন ফ্রিজ',
        productType: 'STANDARD',
        sku: 'WLT-7C2',
        barcode: null,
        description: null,
        baseUnitId: pcsUnit.id,
        brandId: null,
        categoryId: null,
        sellingPriceMinor: 50_000, // ৳500
        purchasePriceMinor: 30_000, // ৳300
        minStockQty: 1000,
        defaultDiscountType: null,
        defaultDiscountValue: null,
        offerEnabled: false,
        offerPriceMinor: null,
        offerStartDate: null,
        offerEndDate: null,
        tracksExpiry: false,
        tracksSerial: true,
        conversionUnitId: null,
        conversionFactorQty: null,
        usualSupplierId: null,
        minOrderQty: null,
        warrantyMonths: 12,
        supplierWarrantyMonths: 12,
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(waltonCreate.status, 201, `Walton create failed: ${JSON.stringify(waltonCreate.json)}`);
    const waltonId = waltonCreate.json.data.id;

    const stabCreate = await apiJson(
      baseUrl,
      'POST',
      '/api/v1/products/rich',
      ownerToken,
      {
        name: 'Stabilizer 1000VA',
        nameBn: 'স্ট্যাবিলাইজার',
        productType: 'STANDARD',
        sku: 'STB-7C2',
        barcode: null,
        description: null,
        baseUnitId: pcsUnit.id,
        brandId: null,
        categoryId: null,
        sellingPriceMinor: 20_000, // ৳200
        purchasePriceMinor: 12_000, // ৳120
        minStockQty: 1000,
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
        warrantyMonths: 6,
        supplierWarrantyMonths: 6,
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(stabCreate.status, 201, `Stabilizer create failed: ${JSON.stringify(stabCreate.json)}`);
    const stabId = stabCreate.json.data.id;

    const stabAdj = await apiJson(
      baseUrl,
      'POST',
      '/api/v1/inventory/adjustments',
      ownerToken,
      { productId: stabId, qtyDelta: 5000, reason: 'RECOUNT', note: 'Phase 7C-2 seed' },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(stabAdj.status, 201);

    // 6. Seed Restricted Warranty Clerk (no party.customer.view, no inventory.cost.view, no sale.return.create)
    const customRoleRes = await apiJson(baseUrl, 'POST', '/api/v1/roles', ownerToken, {
      name: 'Warranty Clerk',
      permissions: ['sale.invoice.view', 'sale.invoice.create', 'inventory.stock.view'],
    });
    assert.equal(customRoleRes.status, 201, `Role create failed: ${JSON.stringify(customRoleRes.json)}`);
    const clerkPhone = '01772007302';
    const clerkPass = 'ClerkPass!7C2';
    const clerkCreate = await apiJson(baseUrl, 'POST', '/api/v1/users', ownerToken, {
      displayName: 'Kamal Clerk',
      phone: clerkPhone,
      password: clerkPass,
      roleId: customRoleRes.json.data.id,
    });
    assert.equal(clerkCreate.status, 201, `Clerk create failed: ${JSON.stringify(clerkCreate.json)}`);

    // 7. Seed Storekeeper (lacks sale.invoice.view -> warranty denied)
    const rolesRes = await apiJson(baseUrl, 'GET', '/api/v1/roles', ownerToken);
    assert.equal(rolesRes.status, 200);
    const storekeeperRole = rolesRes.json.data.roles.find((r) => r.code === 'storekeeper');
    assert.ok(storekeeperRole, 'Storekeeper system role missing');
    const storePhone = '01772007303';
    const storePass = 'StorePass!7C2';
    const storeCreate = await apiJson(baseUrl, 'POST', '/api/v1/users', ownerToken, {
      displayName: 'Rafiq Storekeeper',
      phone: storePhone,
      password: storePass,
      roleId: storekeeperRole.id,
    });
    assert.equal(storeCreate.status, 201);

    // Launch Playwright Chromium
    const executablePath = resolveChromiumExecutable();
    browser = await chromium.launch({ headless: true, executablePath });

    const attachMonitors = (p) => {
      p.on('pageerror', (err) => unexpectedErrors.push(`pageerror: ${err.message}`));
      p.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      p.on('response', (res) => {
        if (res.url().includes('/api/') && res.status() >= 500) {
          unexpectedErrors.push(`5xx API: ${res.status()} ${res.url()}`);
        }
      });
    };

    const startFreshUserBrowser = async (viewport = { width: 1440, height: 900 }) => {
      const ctx = await browser.newContext({ viewport, reducedMotion: 'reduce' });
      const p = await ctx.newPage();
      attachMonitors(p);
      return { ctx, page: p };
    };

    const ownerSession = await startFreshUserBrowser();
    const page = ownerSession.page;
    await loginViaUi(page, baseUrl, ownerPhone, ownerPass);

    // =========================================================================
    // SCENARIO 1: Purchase Editor — Post serialized purchase with 2 inline serials
    // =========================================================================
    console.log('[phase7c2-e2e] 1. Purchase Editor: inline serial entry (2 of 6) -> PUR-000001...');
    await page.goto(`${baseUrl}/#/app/purchases/new`);
    await page.locator('[data-connected-purchase-editor]').waitFor({ timeout: 15_000 });

    await page.locator('#purchase-supplier-select').click();
    await page.getByRole('option', { name: /Padma Electric/ }).click();

    const pSearch = page.locator('[data-purchase-product-search]');
    await pSearch.click();
    await pSearch.fill('Walton');
    await page.locator('[data-purchase-product-listbox] button[role="option"]', { hasText: 'Walton Fridge' }).waitFor({ timeout: 10_000 });
    await pSearch.press('Enter');
    await page.locator('[data-purchase-cart-row="0"]').waitFor({ timeout: 5_000 });
    await page.locator('[data-purchase-line-qty="0"]').fill('6');
    await page.locator('[data-purchase-line-serials="0"]').fill('SN-7C2-001, SN-7C2-002');
    await page.locator('[data-purchase-submit]').click();
    await page.locator('[data-purchase-receipt]').waitFor({ timeout: 15_000 });
    const pur1Number = (await page.locator('[data-purchase-receipt-number]').textContent()).trim();
    assert.equal(pur1Number, 'PUR-000001');

    // =========================================================================
    // SCENARIO 2: Purchases Serial Progress Modal — Record remaining 4 serials
    // =========================================================================
    console.log('[phase7c2-e2e] 2. Purchases: record remaining 4 serials in Serials progress dialog...');
    await page.goto(`${baseUrl}/#/app/purchases`);
    await page.locator('[data-purchase-row="PUR-000001"]').waitFor({ timeout: 15_000 });
    await page.locator('[data-purchase-view="PUR-000001"]').click();
    await page.locator('[data-purchase-detail]').waitFor({ timeout: 10_000 });
    await page.locator('[data-purchase-open-serials]').click();

    const serialsDialog = page.locator('[data-purchase-serials-dialog]');
    await serialsDialog.waitFor({ timeout: 10_000 });
    await serialsDialog.getByText(/Recorded 2 \/ 6/).waitFor({ timeout: 10_000 });

    const recInput = serialsDialog.locator('[data-serial-record-input]').first();
    await recInput.fill('SN-7C2-003, SN-7C2-004, SN-7C2-005, SN-7C2-006');
    await serialsDialog.locator('[data-serial-record-submit]').first().click();
    await serialsDialog.getByText(/Recorded 6 \/ 6/).waitFor({ timeout: 10_000 });
    await page.keyboard.press('Escape');
    await serialsDialog.waitFor({ state: 'hidden', timeout: 5_000 });

    // Resolve unit IDs via progress API
    const purList = await apiJson(baseUrl, 'GET', '/api/v1/purchases', ownerToken);
    assert.equal(purList.status, 200);
    const pur1Id = purList.json.data[0].id;
    const progRes = await apiJson(baseUrl, 'GET', `/api/v1/serials/progress/${pur1Id}`, ownerToken);
    assert.equal(progRes.status, 200);
    const allUnits = progRes.json.data.lines[0].serials;
    assert.equal(allUnits.length, 6);
    const bySerial = new Map(allUnits.map((u) => [u.serialNo, u]));

    // =========================================================================
    // SCENARIO 3: Purchase Return selecting lot serial SN-7C2-006
    // =========================================================================
    console.log('[phase7c2-e2e] 3. Purchase Return selecting lot-scoped serial SN-7C2-006...');
    await page.locator('[data-purchase-open-return]').click();
    const purRetDialog = page.locator('[data-purchase-return-dialog]');
    await purRetDialog.waitFor({ timeout: 10_000 });
    await purRetDialog.locator(`[data-purchase-return-serial="${bySerial.get('SN-7C2-006').id}"]`).click();
    assert.equal(await purRetDialog.locator('[data-purchase-return-qty="0"]').inputValue(), '1');
    await page.locator('[data-purchase-return-submit]').click();
    await page.locator('[data-purchase-detail-notice]', { hasText: 'PR-000001' }).waitFor({ timeout: 15_000 });

    const progAfterRet = await apiJson(baseUrl, 'GET', `/api/v1/serials/progress/${pur1Id}`, ownerToken);
    assert.equal(
      progAfterRet.json.data.lines[0].serials.find((s) => s.serialNo === 'SN-7C2-006')?.status,
      'RETURNED',
    );

    // =========================================================================
    // SCENARIO 4: POS Serial Picker + Sale INV-000001
    // =========================================================================
    console.log('[phase7c2-e2e] 4. POS: pick serials 001/002/003 + Stabilizer and post INV-000001...');
    await page.goto(`${baseUrl}/#/app/pos`);
    await page.locator('[data-connected-pos-workspace]').waitFor({ timeout: 15_000 });

    await page.getByRole('combobox', { name: 'Select customer' }).click();
    await page.getByRole('option', { name: /Rahim Traders/ }).click();

    const posSearch = page.locator('#pos-product-search');
    await posSearch.click();
    await posSearch.fill('Walton');
    await page.locator(`[data-pos-product-option="${waltonId}"]`).waitFor({ timeout: 10_000 });
    await page.locator(`[data-pos-product-option="${waltonId}"]`).click();
    await page.locator(`[data-pos-line-qty="${waltonId}"]`).fill('3');

    await page.locator(`[data-pos-pick-serials="${waltonId}"]`).click();
    const pickerDialog = page.locator('[data-pos-serial-picker-dialog]');
    await pickerDialog.waitFor({ timeout: 10_000 });
    await pickerDialog.locator(`[data-pos-serial-option="${bySerial.get('SN-7C2-001').id}"]`).waitFor({ timeout: 10_000 });
    await pickerDialog.locator(`[data-pos-serial-option="${bySerial.get('SN-7C2-001').id}"]`).click();
    await pickerDialog.locator(`[data-pos-serial-option="${bySerial.get('SN-7C2-002').id}"]`).click();
    await pickerDialog.locator(`[data-pos-serial-option="${bySerial.get('SN-7C2-003').id}"]`).click();
    await pickerDialog.locator('[data-pos-serial-done]').click();
    await pickerDialog.waitFor({ state: 'hidden', timeout: 5_000 });
    await page.locator(`[data-pos-pick-serials="${waltonId}"]`).getByText('Select Serials (3/3)').waitFor({ timeout: 5_000 });

    // Add Stabilizer qty 1
    await posSearch.fill('Stabilizer');
    await page.locator(`[data-pos-product-option="${stabId}"]`).waitFor({ timeout: 10_000 });
    await page.locator(`[data-pos-product-option="${stabId}"]`).click();
    await page.locator('[data-pos-grand-total]').filter({ hasText: '৳1,700' }).waitFor({ timeout: 10_000 });

    // Pay via City Bank Main so Cash Session state never blocks
    await page.locator('[data-pos-add-split]').click();
    await page.getByRole('combobox', { name: 'Payment account 1' }).click();
    await page.getByRole('option', { name: /City Bank Main/ }).click();
    await page.locator('[data-pos-payment-amount="0"]').fill('1700');
    await page.locator('[data-pos-complete-sale]').click();

    await page.locator('[data-pos-receipt-number]').filter({ hasText: 'INV-000001' }).waitFor({ timeout: 15_000 });
    await page.locator('[data-pos-receipt-close]').click();

    // =========================================================================
    // SCENARIO 5: Sales Detail SN allocations, Sales Return SN-7C2-003 & Warranty Deep-Link
    // =========================================================================
    console.log('[phase7c2-e2e] 5. Sales: verify allocations, return SN-7C2-003, deep-link to /app/warranty...');
    await page.goto(`${baseUrl}/#/app/sales`);
    const invRow = page.locator('[data-sales-invoice-row]').filter({ hasText: 'INV-000001' });
    await invRow.waitFor({ timeout: 15_000 });
    await invRow.locator('[data-sales-open-detail]').click();
    const salesDetail = page.locator('[data-sales-detail-dialog]');
    await salesDetail.waitFor({ timeout: 10_000 });
    await salesDetail.getByText(/SN-7C2-001/).waitFor({ timeout: 5_000 });

    await page.locator('[data-sales-open-return]').click();
    const salesRetDialog = page.locator('[data-sales-return-dialog]');
    await salesRetDialog.waitFor({ timeout: 10_000 });
    await salesRetDialog.locator(`[data-sales-return-serial="${bySerial.get('SN-7C2-003').id}"]`).click();
    assert.equal(
      await salesRetDialog.locator('[data-return-line-qty]').first().inputValue(),
      '1',
    );
    // Close return & invoice detail dialogs, switch to Returns tab to verify SR-000001
    await page.locator('[data-sales-confirm-return]').click();
    await salesRetDialog.waitFor({ state: 'hidden', timeout: 15_000 });
    await salesDetail.getByRole('button', { name: 'Close', exact: true }).first().click();
    await salesDetail.waitFor({ state: 'hidden', timeout: 10_000 });
    await page.locator('[data-sales-tab="returns"]').click();
    await page.locator('[data-sales-returns-table]').getByText('SR-000001').waitFor({ timeout: 15_000 });

    const availAfterSalesRet = await apiJson(baseUrl, 'GET', `/api/v1/serials/available/${waltonId}`, ownerToken);
    assert.equal(availAfterSalesRet.status, 200);
    assert.ok(
      availAfterSalesRet.json.data.items.some((u) => u.serialNo === 'SN-7C2-003'),
      'Returned serial SN-7C2-003 should be AVAILABLE again',
    );

    // Re-open INV-000001 detail & click Warranty Claim deep link
    await page.locator('[data-sales-tab="invoices"]').click();
    await invRow.locator('[data-sales-open-detail]').click();
    await salesDetail.waitFor({ timeout: 10_000 });
    await page.locator('[data-sales-open-warranty]').click();

    // =========================================================================
    // SCENARIO 6: Warranty Claim 1 — Loaner SN-7C2-004 -> Send -> Settle REPLACE (convert loaner) + Recovery
    // =========================================================================
    console.log('[phase7c2-e2e] 6. Warranty Claim 1: Receive w/ loaner -> Send -> Replace (loaner convert) + Recovery...');
    await page.locator('[data-connected-warranty]').waitFor({ timeout: 15_000 });
    const receiveDialog = page.locator('[data-warranty-receive-dialog]');
    await receiveDialog.waitFor({ timeout: 15_000 });

    const matchSerial1 = receiveDialog.locator(`[data-warranty-match-serial="${bySerial.get('SN-7C2-001').id}"]`);
    await matchSerial1.waitFor({ timeout: 10_000 });
    await matchSerial1.click();
    await receiveDialog.locator('[data-warranty-issue]').fill('Compressor failing under load');
    await receiveDialog.getByRole('combobox', { name: 'Temporary loaner serial unit' }).click();
    await page.getByRole('option', { name: /SN-7C2-004/ }).click();

    const createSubmit = receiveDialog.locator('[data-warranty-create-submit]');
    const createBox = await createSubmit.boundingBox();
    assert.ok(createBox && Math.abs(createBox.height - 48) <= 1, `Expected 48px Receive CTA, got ${createBox?.height}`);
    await createSubmit.click();
    await receiveDialog.waitFor({ state: 'hidden', timeout: 10_000 });

    const detailDialog = page.locator('[data-warranty-detail-dialog]');
    await detailDialog.waitFor({ timeout: 15_000 });
    await detailDialog.getByText('WRN-000001').waitFor({ timeout: 10_000 });
    await detailDialog.getByText(/SN SN-7C2-004/).waitFor({ timeout: 5_000 });

    // Send to supplier
    await detailDialog.locator('[data-warranty-open-send]').click();
    const sendDialog = page.locator('[data-warranty-send-dialog]');
    await sendDialog.waitFor({ timeout: 10_000 });
    await sendDialog.locator('[data-warranty-send-ref]').fill('SUP-REF-7C2');
    await sendDialog.locator('[data-warranty-send-submit]').click();
    await sendDialog.waitFor({ state: 'hidden', timeout: 10_000 });
    await detailDialog.getByText('SENT_TO_SUPPLIER', { exact: true }).waitFor({ timeout: 10_000 });

    // Settle REPLACE (convert loaner SN-7C2-004) + Supplier Recovery 500
    await detailDialog.locator('[data-warranty-open-settle]').click();
    const settleDialog = page.locator('[data-warranty-settle-dialog]');
    await settleDialog.waitFor({ timeout: 10_000 });
    await settleDialog.getByRole('combobox', { name: 'Outcome' }).click();
    await page.getByRole('option', { name: /Permanent Replace/ }).click();
    await settleDialog.locator('[data-warranty-convert-loaner]').click();
    await settleDialog.locator('[data-warranty-recovery-amount]').fill('500');
    await settleDialog.getByRole('combobox', { name: 'Recovery account' }).click();
    await page.getByRole('option', { name: /City Bank Main/ }).click();

    const settleSubmit = settleDialog.locator('[data-warranty-settle-submit]');
    const settleBox = await settleSubmit.boundingBox();
    assert.ok(settleBox && Math.abs(settleBox.height - 48) <= 1, `Expected 48px Settle CTA, got ${settleBox?.height}`);
    await settleSubmit.click();
    await settleDialog.waitFor({ state: 'hidden', timeout: 15_000 });

    await detailDialog.getByText('SETTLED', { exact: true }).waitFor({ timeout: 10_000 });
    await detailDialog.getByText(/SN SN-7C2-004/).first().waitFor({ timeout: 5_000 });
    await detailDialog.getByText(/৳300/).waitFor({ timeout: 5_000 });
    await detailDialog.getByText(/৳500/).waitFor({ timeout: 5_000 });
    await page.keyboard.press('Escape');
    await detailDialog.waitFor({ state: 'hidden', timeout: 5_000 });

    // =========================================================================
    // SCENARIO 7: Claim 2 (Loaner ISSUE + RETURN -> REFUND) & Claim 3 (Non-serial line -> Clerk RBAC -> REJECTED)
    // =========================================================================
    console.log('[phase7c2-e2e] 7. Claim 2 (Loaner ISSUE/RETURN + REFUND), Claim 3 (Non-Serial), Reload & 390px viewport...');
    await page.locator('[data-warranty-open-receive]').click();
    await receiveDialog.waitFor({ timeout: 10_000 });
    await receiveDialog.locator('[data-warranty-lookup-serial]').fill('SN-7C2-002');
    await receiveDialog.locator('[data-warranty-lookup-submit]').click();
    await receiveDialog.locator(`[data-warranty-match-serial="${bySerial.get('SN-7C2-002').id}"]`).waitFor({ timeout: 10_000 });
    await receiveDialog.locator(`[data-warranty-match-serial="${bySerial.get('SN-7C2-002').id}"]`).click();
    await receiveDialog.locator('[data-warranty-issue]').fill('Control PCB burnt');
    await receiveDialog.locator('[data-warranty-create-submit]').click();
    await receiveDialog.waitFor({ state: 'hidden', timeout: 10_000 });
    await detailDialog.waitFor({ timeout: 15_000 });
    await detailDialog.getByText('WRN-000002').waitFor({ timeout: 10_000 });

    // Issue Temporary Loaner SN-7C2-005 on WRN-000002, then return it back to stock
    await detailDialog.locator('[data-warranty-open-loaner]').click();
    const loanerDialog = page.locator('[data-warranty-loaner-dialog]');
    await loanerDialog.waitFor({ timeout: 10_000 });
    await loanerDialog.getByRole('combobox', { name: 'Available loaner serial' }).click();
    await page.getByRole('option', { name: /SN-7C2-005/ }).click();
    await loanerDialog.locator('[data-warranty-loaner-submit]').click();
    await loanerDialog.waitFor({ state: 'hidden', timeout: 10_000 });
    await detailDialog.getByText(/SN SN-7C2-005/).waitFor({ timeout: 5_000 });

    await detailDialog.locator('[data-warranty-open-loaner]').click();
    await loanerDialog.waitFor({ timeout: 10_000 });
    await loanerDialog.locator('[data-warranty-loaner-return-submit]').click();
    await loanerDialog.waitFor({ state: 'hidden', timeout: 10_000 });
    await detailDialog.getByText(/Returned/).first().waitFor({ timeout: 5_000 });

    await detailDialog.locator('[data-warranty-open-settle]').click();
    await settleDialog.waitFor({ timeout: 10_000 });
    await settleDialog.getByRole('combobox', { name: 'Outcome' }).click();
    await page.getByRole('option', { name: /Refund \/ Customer Credit/ }).click();
    await settleDialog.locator('[data-warranty-refund-amount]').fill('300');
    await settleDialog.getByRole('combobox', { name: 'Refund payout account' }).click();
    await page.getByRole('option', { name: /City Bank Main/ }).click();
    await settleDialog.locator('[data-warranty-refund-credit]').fill('100');
    await settleSubmit.click();
    await settleDialog.waitFor({ state: 'hidden', timeout: 15_000 });
    await detailDialog.getByText(/Resolution: REFUND/).waitFor({ timeout: 10_000 });
    await page.keyboard.press('Escape');
    await detailDialog.waitFor({ state: 'hidden', timeout: 5_000 });

    // Claim 3: Non-serialized Stabilizer line (keep open for Clerk RBAC check first)
    await page.locator('[data-warranty-open-receive]').click();
    await receiveDialog.waitFor({ timeout: 10_000 });
    await receiveDialog.locator('[data-warranty-lookup-invoice]').fill('INV-000001');
    await receiveDialog.locator('[data-warranty-lookup-submit]').click();
    await receiveDialog.locator('[data-warranty-match-line]').first().waitFor({ timeout: 10_000 });
    await receiveDialog.locator('[data-warranty-match-line]').first().click();
    await receiveDialog.locator('[data-warranty-issue]').fill('Relay humming continuously');
    await receiveDialog.locator('[data-warranty-create-submit]').click();
    await receiveDialog.waitFor({ state: 'hidden', timeout: 10_000 });
    await detailDialog.waitFor({ timeout: 15_000 });
    await detailDialog.getByText('WRN-000003').waitFor({ timeout: 10_000 });
    await page.keyboard.press('Escape');
    await detailDialog.waitFor({ state: 'hidden', timeout: 5_000 });

    // Reload persistence & 390px responsive check
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('[data-connected-warranty]').waitFor({ timeout: 15_000 });
    await page.getByText('WRN-000003').waitFor({ timeout: 10_000 });
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(mobileOverflow <= 1, `Horizontal overflow on /app/warranty 390px: ${mobileOverflow}px`);
    await page.setViewportSize({ width: 1440, height: 900 });

    // =========================================================================
    // SCENARIO 8: Restricted Clerk RBAC Redaction + Storekeeper Denial + Reject Claim 3
    // =========================================================================
    console.log('[phase7c2-e2e] 8. Verifying Clerk RBAC redaction, Storekeeper 403 denial, and Reject flow...');
    const clerkSession = await startFreshUserBrowser();
    await loginViaUi(clerkSession.page, baseUrl, clerkPhone, clerkPass);
    await clerkSession.page.goto(`${baseUrl}/#/app/warranty`, { waitUntil: 'networkidle' });
    await clerkSession.page.locator('[data-connected-warranty]').waitFor({ timeout: 15_000 });

    // Clerk Receive dialog must NOT render phone lookup
    await clerkSession.page.locator('[data-warranty-open-receive]').click();
    const clerkReceive = clerkSession.page.locator('[data-warranty-receive-dialog]');
    await clerkReceive.waitFor({ timeout: 10_000 });
    assert.equal(await clerkReceive.locator('[data-warranty-lookup-phone]').count(), 0, 'Clerk must not see phone lookup');
    await clerkSession.page.keyboard.press('Escape');
    await clerkReceive.waitFor({ state: 'hidden', timeout: 5_000 });

    // History -> open WRN-000001 detail -> confirm customerPhone AND replacementCostMinor redacted
    await clerkSession.page.locator('[data-warranty-tab="history"]').click();
    const wrn1Row = clerkSession.page.locator('[data-warranty-row]').filter({ hasText: 'WRN-000001' });
    await wrn1Row.waitFor({ timeout: 10_000 });
    await wrn1Row.locator('[data-warranty-view]').click();
    const clerkDetail = clerkSession.page.locator('[data-warranty-detail-dialog]');
    await clerkDetail.waitFor({ timeout: 10_000 });
    await clerkDetail.getByText('Withheld (no customer view role)').waitFor({ timeout: 5_000 });
    await clerkDetail.getByText('Withheld (requires inventory.cost.view)').waitFor({ timeout: 5_000 });
    const detailBodyText = await clerkDetail.textContent();
    assert.equal(detailBodyText.includes(custPhone), false, 'Clerk must not see customerPhone');
    assert.equal(detailBodyText.includes('৳300'), false, 'Clerk must not see replacementCostMinor');
    await clerkSession.page.keyboard.press('Escape');
    await clerkDetail.waitFor({ state: 'hidden', timeout: 5_000 });

    // Clerk Open Cases -> open WRN-000003 Settle -> verify REFUND outcome hidden (no sale.return.create)
    await clerkSession.page.locator('[data-warranty-tab="open"]').click();
    const wrn3ClerkRow = clerkSession.page.locator('[data-warranty-row]').filter({ hasText: 'WRN-000003' });
    await wrn3ClerkRow.waitFor({ timeout: 10_000 });
    await wrn3ClerkRow.locator('[data-warranty-view]').click();
    await clerkDetail.waitFor({ timeout: 10_000 });
    await clerkDetail.locator('[data-warranty-open-settle]').click();
    const clerkSettle = clerkSession.page.locator('[data-warranty-settle-dialog]');
    await clerkSettle.waitFor({ timeout: 10_000 });
    await clerkSettle.getByRole('combobox', { name: 'Outcome' }).click();
    assert.equal(await clerkSession.page.getByRole('option', { name: /Refund/ }).count(), 0, 'Clerk must not see Refund outcome');

    // Back on Owner: Reject WRN-000003 -> confirm REJECTED & returned loaner SN-7C2-005 AVAILABLE in stock
    const wrn3OwnerRow = page.locator('[data-warranty-row]').filter({ hasText: 'WRN-000003' });
    await wrn3OwnerRow.waitFor({ timeout: 10_000 });
    await wrn3OwnerRow.locator('[data-warranty-view]').click();
    await detailDialog.waitFor({ timeout: 10_000 });
    await detailDialog.locator('[data-warranty-open-reject]').click();
    const rejectDialog = page.locator('[data-warranty-reject-dialog]');
    await rejectDialog.waitFor({ timeout: 10_000 });
    await rejectDialog.locator('[data-warranty-reject-note]').fill('Physical water ingress');
    await rejectDialog.locator('[data-warranty-reject-submit]').click();
    await rejectDialog.waitFor({ state: 'hidden', timeout: 10_000 });
    await detailDialog.getByText('REJECTED', { exact: true }).waitFor({ timeout: 10_000 });

    const availAfterFlow = await apiJson(baseUrl, 'GET', `/api/v1/serials/available/${waltonId}`, ownerToken);
    assert.equal(availAfterFlow.status, 200);
    assert.ok(
      availAfterFlow.json.data.items.some((u) => u.serialNo === 'SN-7C2-005'),
      'Returned loaner SN-7C2-005 must remain AVAILABLE in stock',
    );

    // Storekeeper denied access state
    const storeSession = await startFreshUserBrowser();
    await loginViaUi(storeSession.page, baseUrl, storePhone, storePass);
    await storeSession.page.goto(`${baseUrl}/#/app/warranty`, { waitUntil: 'networkidle' });
    await storeSession.page.locator('[data-connected-warranty-denied]').waitFor({ timeout: 15_000 });

    const non403ConsoleErrors = consoleErrors.filter((m) => !m.includes('status of 403'));
    assert.equal(unexpectedErrors.length, 0, `Unexpected page/5xx errors: ${unexpectedErrors.join(' | ')}`);
    assert.equal(non403ConsoleErrors.length, 0, `Console errors: ${non403ConsoleErrors.join(' | ')}`);

    console.log('[phase7c2-e2e] ALL 8 CONNECTED WARRANTY & SERIAL LIFECYCLE E2E SCENARIOS PASSED!');
  } catch (err) {
    if (unexpectedErrors.length) console.error('[phase7c2-e2e] unexpectedErrors:', unexpectedErrors);
    if (consoleErrors.length) console.error('[phase7c2-e2e] consoleErrors:', consoleErrors);
    if (browser) {
      for (const ctx of browser.contexts()) {
        for (const p of ctx.pages()) {
          console.error('[phase7c2-e2e] open page url:', p.url());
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
  console.error('[phase7c2-e2e] FAILED:', err);
  process.exit(1);
});
