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
  if (process.env.PHASE5D_E2E_PORT) return Promise.resolve(Number(process.env.PHASE5D_E2E_PORT));
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 8798;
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

async function seedProduct(baseUrl, token, baseUnitId, input) {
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
    tracksExpiry: Boolean(input.tracksExpiry),
    tracksSerial: false,
    conversionUnitId: input.conversionUnitId ?? null,
    conversionFactorQty: input.conversionFactorQty ?? null,
    usualSupplierId: null,
    minOrderQty: null,
    warrantyMonths: null,
    supplierWarrantyMonths: null,
  });
  assert.equal(created.status, 201, `Product create failed: ${JSON.stringify(created.json)}`);
  return created.json.data.id;
}

async function main() {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'hisabiq-phase5d-e2e-'));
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
    console.log('[phase5d-e2e] Building connected SPA into disposable dir...');
    runSync('npx', ['vite', 'build', '--outDir', buildDir, '--emptyOutDir'], {
      VITE_HISABIQ_INTEGRATION_MODE: 'connected',
    });

    console.log('[phase5d-e2e] Applying local Control D1 migrations...');
    runSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'hisabiq-control', '--local', '--persist-to', persistDir]);

    console.log(`[phase5d-e2e] Starting wrangler dev on ${baseUrl}...`);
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
        'JWT_SECRET:phase5d-e2e-local-secret-do-not-use-in-prod-0123456789',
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
    console.log('[phase5d-e2e] wrangler dev healthy; seeding tenant, units, products, supplier, accounts & staff...');

    // 1. Signup owner
    const ownerPhone = '01755005601';
    const ownerPass = 'OwnerPass!5D';
    const signup = await apiJson(baseUrl, 'POST', '/api/v1/auth/signup', null, {
      fullName: 'Tariq Owner',
      phone: ownerPhone,
      businessName: 'Meghna Wholesale',
      password: ownerPass,
    });
    assert.equal(signup.status, 201, `Signup failed: ${JSON.stringify(signup.json)}`);
    const ownerToken = signup.json.data.accessToken;

    // 2. Units: find Piece + Box (or create Box)
    const catalog = await apiJson(baseUrl, 'GET', '/api/v1/catalog', ownerToken);
    assert.equal(catalog.status, 200, `Catalog failed: ${JSON.stringify(catalog.json)}`);
    const pcsUnit =
      catalog.json.data.units.find((u) => u.name === 'Piece' || u.name === 'Pcs') ?? catalog.json.data.units[0];
    assert.ok(pcsUnit, 'Base Piece unit missing');
    let boxUnit = catalog.json.data.units.find((u) => u.name === 'Box');
    if (!boxUnit) {
      const boxCreate = await apiJson(baseUrl, 'POST', '/api/v1/catalog/units', ownerToken, { name: 'Box' });
      assert.equal(boxCreate.status, 201, `Box unit create failed: ${JSON.stringify(boxCreate.json)}`);
      const refreshed = await apiJson(baseUrl, 'GET', '/api/v1/catalog', ownerToken);
      boxUnit = refreshed.json.data.units.find((u) => u.name === 'Box');
    }
    assert.ok(boxUnit && boxUnit.id, 'Box unit missing after create');

    // Seed 2 products: 1 with multi-unit Box (1 Box = 12 Piece) & Bangla name, 1 standard
    await seedProduct(baseUrl, ownerToken, pcsUnit.id, {
      name: 'Miniket Rice 5kg',
      nameBn: 'মিনিকেট চাল ৫ কেজি',
      sku: 'RICE-5KG',
      sellingPriceMinor: 45_000, // ৳450
      purchasePriceMinor: 35_000, // ৳350/Piece
      conversionUnitId: boxUnit.id,
      conversionFactorQty: 12_000, // 12 Piece per Box
    });
    await seedProduct(baseUrl, ownerToken, pcsUnit.id, {
      name: 'Mustard Oil 1L',
      nameBn: 'সরিষার তেল ১ লিটার',
      sku: 'OIL-1L',
      sellingPriceMinor: 22_000,
      purchasePriceMinor: 18_000,
    });

    // Seed Supplier 'Padma Wholesale'
    const supCreate = await apiJson(
      baseUrl,
      'POST',
      '/api/v2/parties',
      ownerToken,
      {
        selectedRole: 'SUPPLIER',
        name: 'Padma Wholesale',
        phone: '01755005699',
        roles: ['SUPPLIER'],
        address: 'Khatunganj, Chattogram',
        guardianName: null,
        nid: null,
        email: null,
        notes: null,
        customerGroupId: null,
        creditLimitMinor: null,
      },
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(supCreate.status, 201, `Supplier create failed: ${JSON.stringify(supCreate.json)}`);

    // Seed BANK ('City Bank Main') and MFS ('Shop bKash') accounts
    const bankCreate = await apiJson(
      baseUrl,
      'POST',
      '/api/v1/money/accounts',
      ownerToken,
      { name: 'City Bank Main', type: 'BANK', openingAmountMinor: 5_000_000, openingDate: '2026-11-28' }, // ৳50,000
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(bankCreate.status, 201, `Bank create failed: ${JSON.stringify(bankCreate.json)}`);

    const mfsCreate = await apiJson(
      baseUrl,
      'POST',
      '/api/v1/money/accounts',
      ownerToken,
      { name: 'Shop bKash', type: 'MFS', openingAmountMinor: 2_000_000, openingDate: '2026-11-28' }, // ৳20,000
      { 'Idempotency-Key': makeUlid() },
    );
    assert.equal(mfsCreate.status, 201, `MFS create failed: ${JSON.stringify(mfsCreate.json)}`);

    // Seed restricted staff 1: Purchase Viewer No Cost (purchase.bill.view ONLY)
    const noCostRole = await apiJson(baseUrl, 'POST', '/api/v1/roles', ownerToken, {
      name: 'Purchase Viewer No Cost',
      permissions: ['purchase.bill.view'],
    });
    assert.equal(noCostRole.status, 201, `No-cost role failed: ${JSON.stringify(noCostRole.json)}`);
    const noCostPhone = '01755005602';
    const noCostPass = 'NoCostPass!5D';
    const noCostUser = await apiJson(baseUrl, 'POST', '/api/v1/users', ownerToken, {
      displayName: 'Rafiq Viewer',
      phone: noCostPhone,
      password: noCostPass,
      roleId: noCostRole.json.data.id,
    });
    assert.equal(noCostUser.status, 201, `No-cost user failed: ${JSON.stringify(noCostUser.json)}`);

    // Seed restricted staff 2: Catalog Only (catalog.product.view ONLY)
    const catalogRole = await apiJson(baseUrl, 'POST', '/api/v1/roles', ownerToken, {
      name: 'Catalog Only Staff',
      permissions: ['catalog.product.view'],
    });
    assert.equal(catalogRole.status, 201, `Catalog role failed: ${JSON.stringify(catalogRole.json)}`);
    const catalogPhone = '01755005603';
    const catalogPass = 'CatalogPass!5D';
    const catalogUser = await apiJson(baseUrl, 'POST', '/api/v1/users', ownerToken, {
      displayName: 'Sadia Catalog',
      phone: catalogPhone,
      password: catalogPass,
      roleId: catalogRole.json.data.id,
    });
    assert.equal(catalogUser.status, 201, `Catalog user failed: ${JSON.stringify(catalogUser.json)}`);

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

    // ==================== OWNER FLOW ====================
    const ownerCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    const page = await ownerCtx.newPage();
    attachMonitors(page);

    await loginViaUi(page, baseUrl, ownerPhone, ownerPass);

    // Scenario 1: Open /app/purchases/new, search Bangla ('মিনিকেট') product via combobox, switch multi-unit Box, Save 30-day Draft
    await page.goto(`${baseUrl}/#/app/purchases/new`);
    await page.locator('[data-connected-purchase-editor]').waitFor({ timeout: 15_000 });

    const searchInput = page.locator('[data-purchase-product-search]');
    await searchInput.click();
    await searchInput.fill('মিনিকেট');
    await page.locator('[data-purchase-product-listbox] button[role="option"]', { hasText: 'Miniket Rice 5kg' }).waitFor({ timeout: 10_000 });
    await searchInput.press('Enter');
    await page.locator('[data-purchase-cart-row="0"]').waitFor({ timeout: 5_000 });

    // Switch row 0 to conversion unit 'Box (12 Piece)'
    const row0UnitBtn = page.locator('[data-purchase-cart-row="0"] button[role="combobox"]');
    await row0UnitBtn.click();
    await page.getByRole('option', { name: /Box \(12 Piece\)/ }).click();
    // Verify conversion helper shows '= 12 Piece'
    await page.locator('[data-purchase-cart-row="0"] [data-table-helper]', { hasText: '= 12 Piece' }).waitFor({ timeout: 5_000 });

    // Add second product ('Mustard Oil 1L')
    await searchInput.click();
    await searchInput.fill('Mustard');
    await page.locator('[data-purchase-product-listbox] button[role="option"]', { hasText: 'Mustard Oil 1L' }).waitFor({ timeout: 10_000 });
    await searchInput.press('Enter');
    await page.locator('[data-purchase-cart-row="1"]').waitFor({ timeout: 5_000 });
    await page.locator('[data-purchase-line-qty="1"]').fill('5');

    // Save 30-day Draft
    await page.locator('[data-purchase-open-save-draft]').click();
    await page.locator('[data-purchase-draft-label-input]').fill('Morning Wholesale Restock');
    await page.locator('[data-purchase-confirm-save-draft]').click();
    await page.locator('[data-purchase-draft-notice]').waitFor({ timeout: 10_000 });

    // Verify 0 posted purchases on server (draft is strictly non-posting)
    const prePostCheck = await apiJson(baseUrl, 'GET', '/api/v1/purchases', ownerToken);
    assert.equal(prePostCheck.status, 200);
    assert.equal(prePostCheck.json.data.length, 0, 'Draft must NOT create a posted purchase');
    console.log('[phase5d-e2e] PASS 1: Bangla combobox search, multi-unit Box cart & non-posting 30-day Draft saved');

    // Scenario 2: Draft Recycle → 30-Day Bin → Restore → Resume → Update Draft (v4)
    await page.goto(`${baseUrl}/#/app/purchases?tab=drafts`);
    await page.locator('[data-purchase-draft-row="Morning Wholesale Restock"]').waitFor({ timeout: 10_000 });
    await page.locator('[data-draft-recycle="Morning Wholesale Restock"]').click();
    await page.locator('[data-drafts-action-notice]').waitFor({ timeout: 10_000 });

    await page.locator('[data-drafts-filter="deleted"]').click();
    await page.locator('[data-purchase-draft-row="Morning Wholesale Restock"]').waitFor({ timeout: 10_000 });
    await page.locator('[data-draft-restore="Morning Wholesale Restock"]').click();
    await page.locator('[data-drafts-action-notice]').waitFor({ timeout: 10_000 });

    await page.locator('[data-drafts-filter="active"]').click();
    await page.locator('[data-draft-resume="Morning Wholesale Restock"]').click();
    await page.locator('[data-purchase-active-draft-banner]').waitFor({ timeout: 10_000 });
    await page.locator('[data-purchase-cart-row="1"]').waitFor({ timeout: 5_000 });

    // Update Draft (v1 -> Recycle v2 -> Restore v3 -> Update v4)
    await page.locator('[data-purchase-open-save-draft]').click();
    await page.locator('[data-purchase-confirm-save-draft]').click();
    await page.locator('[data-purchase-draft-notice]', { hasText: 'v4' }).waitFor({ timeout: 10_000 });
    console.log('[phase5d-e2e] PASS 2: 30-day Draft Recycle -> Restore -> Resume -> CAS Update (v4)');

    // Scenario 3: Inline Landed Cost paid via MFS ('Shop bKash' -> BANK:<id>) + Split Payment + 48px CTA -> PUR-000001
    await page.locator('[data-purchase-add-landed-cost]').click();
    await page.locator('[data-purchase-landed-amount="0"]').fill('200');
    // Select 'Shop bKash (MFS)' in Paid From combobox inside landed row 0
    const landedRowCombos = page.locator('[data-purchase-landed-row="0"] button[role="combobox"]');
    await landedRowCombos.nth(2).click();
    await page.getByRole('option', { name: /Shop bKash \(MFS\)/ }).click();

    // Add Split Payments: Main Cash ৳2,000 + City Bank Main ৳1,000
    await page.locator('[data-purchase-add-payment]').click();
    await page.locator('[data-purchase-payment-amount="0"]').fill('2000');
    await page.locator('[data-purchase-add-payment]').click();
    await page.locator('[data-purchase-payment-amount="1"]').fill('1000');

    // Assert 48px workflow completion CTA height
    const postBtn = page.locator('[data-purchase-submit]');
    const postBox = await postBtn.boundingBox();
    assert.ok(postBox && Math.abs(postBox.height - 48) <= 1, `Expected 48px Post Purchase CTA, got ${postBox?.height}`);

    await postBtn.click();
    await page.locator('[data-purchase-receipt]').waitFor({ timeout: 15_000 });
    const pur1Number = (await page.locator('[data-purchase-receipt-number]').textContent()).trim();
    assert.equal(pur1Number, 'PUR-000001');

    // Verify active draft auto-deleted AND server accounting/stock invariants for PUR-000001
    const afterDrafts = await apiJson(baseUrl, 'GET', '/api/v1/purchases/drafts?state=active', ownerToken);
    assert.equal(afterDrafts.status, 200);
    assert.equal(afterDrafts.json.data.length, 0, 'Active draft should be auto-deleted on purchase post');

    const purList1 = await apiJson(baseUrl, 'GET', '/api/v1/purchases', ownerToken);
    assert.equal(purList1.status, 200);
    const pur1Row = purList1.json.data.find((r) => r.number === 'PUR-000001');
    assert.ok(pur1Row, 'PUR-000001 missing from server');
    // 1 Box (12 pcs @ ৳350 = ৳4,200) + 5 pcs Oil (@ ৳180 = ৳900) = ৳5,100 (510,000 poisha);
    // ৳200 MFS landed cost was paid directly so it MUST NOT inflate supplier grandTotalMinor!
    assert.equal(pur1Row.grandTotalMinor, 510_000, 'Directly-paid MFS landed cost must not inflate supplier AP grandTotalMinor');
    assert.equal(pur1Row.paidMinor, 300_000, 'Split payment total must be 300,000 poisha');
    assert.equal(pur1Row.dueMinor, 210_000, 'Supplier due must be 210,000 poisha');
    const pur1DetailRes = await apiJson(baseUrl, 'GET', `/api/v1/purchases/${pur1Row.id}`, ownerToken);
    assert.equal(pur1DetailRes.status, 200);
    assert.equal(pur1DetailRes.json.data.extraCostMinor, 20_000, 'Inline landed cost must be 20,000 poisha');

    const prodsAfterPur1 = await apiJson(baseUrl, 'GET', '/api/v1/products?limit=50', ownerToken);
    const riceAfterPur1 = prodsAfterPur1.json.data.find((p) => p.sku === 'RICE-5KG');
    const oilAfterPur1 = prodsAfterPur1.json.data.find((p) => p.sku === 'OIL-1L');
    assert.equal(riceAfterPur1.stockQty, 12_000, '1 Box conversion must add 12 base Pieces to Rice stock');
    assert.equal(oilAfterPur1.stockQty, 5_000, '5 Pieces must be added to Oil stock');
    console.log('[phase5d-e2e] PASS 3: Posted PUR-000001 with verified AP/stock/MFS-landed-cost invariants & atomic draft cleanup');

    // Scenario 4: Post second unpaid purchase PUR-000002 (for Void test)
    await page.getByRole('button', { name: 'New Purchase' }).click();
    await searchInput.click();
    await searchInput.fill('Mustard');
    await page.locator('[data-purchase-product-listbox]').waitFor({ timeout: 10_000 });
    await searchInput.press('Enter');
    await page.locator('[data-purchase-line-qty="0"]').fill('2');
    await page.locator('[data-purchase-submit]').click();
    await page.locator('[data-purchase-receipt]').waitFor({ timeout: 15_000 });
    const pur2Number = (await page.locator('[data-purchase-receipt-number]').textContent()).trim();
    assert.equal(pur2Number, 'PUR-000002');
    console.log('[phase5d-e2e] PASS 4: Posted second purchase PUR-000002');

    // Scenario 5: /app/purchases -> KPI strip -> PUR-000001 detail -> Add Later Landed Cost (LABOUR, BY_QTY, ৳120)
    await page.goto(`${baseUrl}/#/app/purchases`);
    await page.locator('[data-purchase-row="PUR-000001"]').waitFor({ timeout: 15_000 });
    const kpiCount = (await page.locator('[data-purchases-kpi-count]').textContent()).trim();
    assert.equal(kpiCount, '2');

    await page.locator('[data-purchase-view="PUR-000001"]').click();
    await page.locator('[data-purchase-detail]').waitFor({ timeout: 10_000 });
    await page.locator('[data-purchase-landed-item="TRANSPORT"]').waitFor({ timeout: 5_000 });

    await page.locator('[data-purchase-open-landed-cost]').click();
    await page.locator('[data-landed-later-amount]').fill('120');
    await page.locator('[data-landed-later-desc]').fill('Unloading labour');
    // Select LABOUR category
    const landedModalCombos = page.getByRole('dialog').last().locator('button[role="combobox"]');
    await landedModalCombos.nth(0).click();
    await page.getByRole('option', { name: /Labour/ }).click();
    await landedModalCombos.nth(1).click();
    await page.getByRole('option', { name: /By Qty/ }).click();

    await page.locator('[data-landed-later-submit]').click();
    await page.locator('[data-purchase-landed-item="LABOUR"]').waitFor({ timeout: 10_000 });
    const pur1AfterLc = await apiJson(baseUrl, 'GET', `/api/v1/purchases/${pur1Row.id}`, ownerToken);
    assert.equal(pur1AfterLc.status, 200);
    assert.equal(pur1AfterLc.json.data.extraCostMinor, 32_000, 'Added-later ৳120 LABOUR must raise extraCostMinor to 32,000');
    assert.equal(pur1AfterLc.json.data.grandTotalMinor, 522_000, 'Accrued ৳120 LABOUR must add to supplier grandTotalMinor');
    console.log('[phase5d-e2e] PASS 5: Added-later LABOUR landed cost posted & verified live (extraCost=32000, AP=522000)');

    // Scenario 6: Create Purchase Return (2 pcs Miniket Rice, ৳200 MFS refund) + verify ?tab=return history & stock drop
    await page.locator('[data-purchase-open-return]').click();
    await page.locator('[data-purchase-return-dialog]').waitFor({ timeout: 10_000 });
    await page.locator('[data-purchase-return-qty="0"]').fill('2');
    await page.locator('[data-purchase-return-received]').fill('200');
    await page.locator('[data-purchase-return-note]').fill('Damaged bags returned');

    // Assert 48px Confirm Purchase Return CTA
    const retSubmitBtn = page.locator('[data-purchase-return-submit]');
    const retBox = await retSubmitBtn.boundingBox();
    assert.ok(retBox && Math.abs(retBox.height - 48) <= 1, `Expected 48px Return CTA, got ${retBox?.height}`);

    await retSubmitBtn.click();
    await page.locator('[data-purchase-detail-notice]', { hasText: 'PR-000001' }).waitFor({ timeout: 15_000 });

    const prodsAfterRet = await apiJson(baseUrl, 'GET', '/api/v1/products?limit=50', ownerToken);
    const riceAfterRet = prodsAfterRet.json.data.find((p) => p.sku === 'RICE-5KG');
    assert.equal(riceAfterRet.stockQty, 10_000, 'Returning 2 pcs Rice must reduce stock from 12 to 10');

    await page.goto(`${baseUrl}/#/app/purchases?tab=return`);
    await page.locator('[data-purchase-return-row="PR-000001"]').waitFor({ timeout: 15_000 });
    console.log('[phase5d-e2e] PASS 6: Purchase Return PR-000001 posted, stock reduced (12->10) & verified on ?tab=return');

    // Scenario 7: Void PUR-000002 with CAS & reason + verify VOIDED status & stock reversal
    await page.goto(`${baseUrl}/#/app/purchases`);
    await page.locator('[data-purchase-view="PUR-000002"]').click();
    await page.locator('[data-purchase-detail]').waitFor({ timeout: 10_000 });
    await page.locator('[data-purchase-open-void]').click();
    await page.locator('[data-purchase-void-reason]').fill('Duplicate supplier invoice');
    await page.locator('[data-purchase-void-confirm]').click();
    await page.locator('[data-purchase-detail-notice]', { hasText: 'voided' }).waitFor({ timeout: 15_000 });
    const purListAfterVoid = await apiJson(baseUrl, 'GET', '/api/v1/purchases', ownerToken);
    const pur2Row = purListAfterVoid.json.data.find((r) => r.number === 'PUR-000002');
    assert.equal(pur2Row.status, 'VOIDED', 'PUR-000002 must be VOIDED on server');
    const prodsAfterVoid = await apiJson(baseUrl, 'GET', '/api/v1/products?limit=50', ownerToken);
    const oilAfterVoid = prodsAfterVoid.json.data.find((p) => p.sku === 'OIL-1L');
    assert.equal(oilAfterVoid.stockQty, 5_000, 'Voiding PUR-000002 (2 Oil) must revert Oil stock back to 5');
    console.log('[phase5d-e2e] PASS 7: PUR-000002 voided cleanly with verified VOIDED status & stock reversal');

    // Scenario 8: Mobile 390x844 zero horizontal overflow + MOD-005 Cash Session ON gating (Editor + Landed Cost)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${baseUrl}/#/app/purchases`);
    await page.locator('[data-connected-purchases]').waitFor({ timeout: 10_000 });
    const overflowList = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflowList <= 1, `Mobile overflow on /app/purchases: ${overflowList}px`);
    await ownerCtx.close();

    const startFreshUserBrowser = async (viewport = { width: 1440, height: 900 }) => {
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

    // Enable Cash Session ON via API, then open fresh owner browser so CashSessionProvider boots cleanly with cash=on
    const enableCash = await apiJson(baseUrl, 'POST', '/api/v1/settings/value', ownerToken, {
      key: 'cash_session_enabled',
      value: 'on',
    });
    assert.equal(enableCash.status, 200, `Enable cash_session_enabled failed: ${JSON.stringify(enableCash.json)}`);

    const cashOwner = await startFreshUserBrowser({ width: 390, height: 844 });
    await loginViaUi(cashOwner.page, baseUrl, ownerPhone, ownerPass);
    await cashOwner.page.goto(`${baseUrl}/#/app/purchases/new`);
    await cashOwner.page.locator('[data-connected-purchase-editor]').waitFor({ timeout: 15_000 });
    const overflowEditor = await cashOwner.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflowEditor <= 1, `Mobile overflow on /app/purchases/new: ${overflowEditor}px`);

    // Add item + Main Cash payment -> verify MOD-005 warning + disabled CTA
    const mobSearch = cashOwner.page.locator('[data-purchase-product-search]');
    await mobSearch.click();
    await mobSearch.fill('Mustard');
    await cashOwner.page.locator('[data-purchase-product-listbox]').waitFor({ timeout: 10_000 });
    await mobSearch.press('Enter');
    await cashOwner.page.locator('[data-purchase-add-payment]').click();
    await cashOwner.page.locator('[data-purchase-payment-amount="0"]').fill('100');
    await cashOwner.page.locator('[data-purchase-cash-session-warning]').waitFor({ timeout: 10_000 });
    assert.equal(await cashOwner.page.locator('[data-purchase-submit]').isDisabled(), true, 'Post Purchase must be disabled when cash drawer closed');

    // Also verify MOD-005 Cash Session ON gating on Added-Later Landed Cost (Cash blocked, Bank allowed) via hash route (no full reload)
    await cashOwner.page.setViewportSize({ width: 1440, height: 900 });
    await cashOwner.page.goto(`${baseUrl}/#/app/purchases`);
    await cashOwner.page.locator('[data-purchase-view="PUR-000001"]').click();
    await cashOwner.page.locator('[data-purchase-detail]').waitFor({ timeout: 10_000 });
    await cashOwner.page.locator('[data-purchase-open-landed-cost]').click();
    const lcModal = cashOwner.page.getByRole('dialog').last();
    await lcModal.locator('[data-landed-later-amount]').fill('50');
    await lcModal.locator('button[role="combobox"]').nth(2).click();
    await cashOwner.page.getByRole('option', { name: /Main Cash \(CASH\)/ }).click();
    assert.equal(await lcModal.locator('[data-landed-later-submit]').isDisabled(), true, 'Cash-paid landed cost must be disabled while cash drawer closed');
    await lcModal.locator('button[role="combobox"]').nth(2).click();
    await cashOwner.page.getByRole('option', { name: /City Bank Main \(BANK\)/ }).click();
    assert.equal(await lcModal.locator('[data-landed-later-submit]').isDisabled(), false, 'Bank-paid landed cost must remain enabled while cash drawer closed');
    await lcModal.getByRole('button', { name: 'Cancel' }).click();
    await cashOwner.ctx.close();

    const disableCash = await apiJson(baseUrl, 'POST', '/api/v1/settings/value', ownerToken, {
      key: 'cash_session_enabled',
      value: 'off',
    });
    assert.equal(disableCash.status, 200);
    console.log('[phase5d-e2e] PASS 8: Mobile 390x844 zero overflow & MOD-005 Cash Session ON gating (Editor + Landed Cost Cash/Bank) verified');

    // ==================== RESTRICTED STAFF 1: PURCHASE VIEWER NO COST ====================
    const noCostSession = await startFreshUserBrowser();
    const noCostPage = noCostSession.page;

    await loginViaUi(noCostPage, baseUrl, noCostPhone, noCostPass);
    await noCostPage.goto(`${baseUrl}/#/app/purchases`);
    await noCostPage.locator('[data-purchase-row="PUR-000001"]').waitFor({ timeout: 15_000 });
    assert.equal((await noCostPage.locator('[data-purchases-kpi-total]').textContent()).trim(), '—');
    assert.equal((await noCostPage.locator('[data-purchases-kpi-unpaid]').textContent()).trim(), '—');
    assert.equal(await noCostPage.locator('[data-purchases-tab="drafts"]').count(), 0);
    assert.equal(await noCostPage.locator('[data-purchases-tab="returns"]').count(), 0);

    await noCostPage.locator('[data-purchase-view="PUR-000001"]').click();
    await noCostPage.locator('[data-purchase-detail]').waitFor({ timeout: 10_000 });
    assert.equal(await noCostPage.locator('[data-purchase-detail-costs]').count(), 0, 'Cost summary must be withheld');
    assert.equal(await noCostPage.locator('[data-purchase-detail-landed-list]').count(), 0, 'Landed costs must be withheld');
    assert.equal(await noCostPage.locator('[data-purchase-open-landed-cost]').count(), 0);
    assert.equal(await noCostPage.locator('[data-purchase-open-return]').count(), 0);
    assert.equal(await noCostPage.locator('[data-purchase-open-void]').count(), 0);
    console.log('[phase5d-e2e] PASS 9: Purchase Viewer No Cost staff sees zero cost/landed/action leakage');
    await noCostSession.ctx.close();

    // ==================== RESTRICTED STAFF 2: CATALOG ONLY ====================
    const catSession = await startFreshUserBrowser();
    const catPage = catSession.page;

    await loginViaUi(catPage, baseUrl, catalogPhone, catalogPass);
    await catPage.goto(`${baseUrl}/#/app/purchases`);
    await catPage.locator('[data-connected-purchases-denied]').waitFor({ timeout: 15_000 });
    await catPage.goto(`${baseUrl}/#/app/purchases/new`);
    await catPage.locator('[data-connected-purchase-editor-denied]').waitFor({ timeout: 15_000 });
    console.log('[phase5d-e2e] PASS 10: Catalog-Only staff denied cleanly on /app/purchases and /app/purchases/new');
    await catSession.ctx.close();

    const non403ConsoleErrors = consoleErrors.filter((m) => !m.includes('status of 403'));
    assert.equal(unexpectedErrors.length, 0, `Unexpected browser/API errors:\n${unexpectedErrors.join('\n')}`);
    assert.equal(non403ConsoleErrors.length, 0, `Console errors:\n${non403ConsoleErrors.join('\n')}`);
    console.log('[phase5d-e2e] ALL 10 CONNECTED PURCHASES SCENARIOS PASSED (0 console/page/5xx errors)');
  } catch (err) {
    if (unexpectedErrors.length) console.error('[phase5d-e2e] unexpectedErrors:', unexpectedErrors);
    if (consoleErrors.length) console.error('[phase5d-e2e] consoleErrors:', consoleErrors);
    if (wranglerLogs) {
      console.error('[phase5d-e2e] Wrangler logs tail:\n', wranglerLogs.slice(-3000));
    }
    throw err;
  } finally {
    if (browser) await browser.close().catch(() => {});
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
  console.error('[phase5d-e2e] FAILED:', err);
  process.exit(1);
});
