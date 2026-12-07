/* eslint-env node */
/* eslint-disable @typescript-eslint/no-var-requires -- Browser verification script uses CommonJS. */
'use strict';

const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const SHOTS_DIR = '/tmp/sticky-actions-shots';
const VIEWPORTS = [320, 390, 768, 1024, 1440];
const THEMES = ['light', 'dark'];
const ROUTES = ['warranty', 'products', 'sales', 'expenses', 'audit-ledger', 'quotations'];
const ALWAYS_TABLE_ROUTES = new Set(['warranty', 'products', 'expenses', 'audit-ledger']);
const DESKTOP_TABLE_ROUTES = new Set(['sales', 'quotations']);
const SHOT_VIEWPORTS = new Set([390, 1440]);
const SHOT_ROUTES = new Set(['warranty', 'products', 'audit-ledger']);

function allocatePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 4176;
      srv.close(() => resolve(port));
    });
  });
}

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_EXECUTABLE_PATH) return process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  try {
    if (fs.existsSync(chromium.executablePath())) return undefined;
  } catch {
    // Fall through
  }
  const roots = [process.env.PLAYWRIGHT_BROWSERS_PATH, '/opt/ms-playwright'].filter(Boolean);
  for (const dir of roots) {
    if (!fs.existsSync(dir)) continue;
    const entries = fs.readdirSync(dir)
      .filter((name) => name.startsWith('chromium-'))
      .sort()
      .reverse();
    for (const entry of entries) {
      const candidate = path.join(dir, entry, 'chrome-linux64', 'chrome');
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  if (fs.existsSync('/usr/bin/google-chrome')) return '/usr/bin/google-chrome';
  return undefined;
}

function parseColorAlpha(colorStr) {
  if (!colorStr || colorStr === 'transparent') return 0;
  const rgbaMatch = colorStr.match(/rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*([0-9.]+)\s*\)/i);
  if (rgbaMatch) return Number.parseFloat(rgbaMatch[1]);
  if (/^rgb\(/i.test(colorStr)) return 1;
  return 0;
}

function assertOpaqueColor(colorStr, label) {
  const alpha = parseColorAlpha(colorStr);
  assert.ok(
    Math.abs(alpha - 1) < 0.01,
    `${label}: expected 100% opaque background color, got "${colorStr}" (alpha=${alpha})`,
  );
}

async function applyTheme(page, theme) {
  const current = await page.getAttribute('html', 'data-theme');
  if (current === theme) return;
  await page.evaluate((t) => {
    window.localStorage.setItem('hisabiq-theme', t);
    document.documentElement.dataset.theme = t;
    document.documentElement.classList.toggle('dark', t === 'dark');
  }, theme);
  await page.waitForTimeout(120);
  assert.equal(await page.getAttribute('html', 'data-theme'), theme, `html[data-theme] should equal ${theme}`);
}

async function main() {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  for (const existing of fs.readdirSync(SHOTS_DIR)) {
    if (existing.endsWith('.png')) {
      fs.unlinkSync(path.join(SHOTS_DIR, existing));
    }
  }

  const port = await allocatePort();
  const { createServer } = await import('vite');
  const server = await createServer({ server: { host: '127.0.0.1', port, strictPort: true } });
  await server.listen();
  const baseUrl = `http://127.0.0.1:${port}`;
  console.log(`[sticky-e2e] Vite listening on ${baseUrl}`);

  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  const errors = [];
  let totalTablesChecked = 0;

  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      reducedMotion: 'reduce',
    });
    await context.route(/^https:\/\/fonts\.(googleapis|gstatic)\.com\//, (route) => route.abort());
    await context.addInitScript(() => {
      if (!window.localStorage.getItem('hisabiq-theme')) {
        window.localStorage.setItem('hisabiq-theme', 'light');
      }
    });

    const page = await context.newPage();
    page.on('pageerror', (err) => errors.push(err.message));

    // Warm up Vite bundle compilation once
    await page.goto(`${baseUrl}/#/app/warranty`, { waitUntil: 'commit', timeout: 60000 });
    await page.locator('table:has([data-erp-action-col])').first().waitFor({ state: 'visible', timeout: 60000 });
    console.log('[sticky-e2e] Initial route rendered cleanly');

    for (const theme of THEMES) {
      for (const viewportWidth of VIEWPORTS) {
        await page.setViewportSize({ width: viewportWidth, height: 900 });
        await applyTheme(page, theme);

        for (const route of ROUTES) {
          await page.goto(`${baseUrl}/#/app/${route}`, { waitUntil: 'domcontentloaded', timeout: 45000 });
          await page.locator('h1').first().waitFor({ state: 'visible', timeout: 30000 });
          await applyTheme(page, theme);
          await page.waitForTimeout(220);

          const tableCount = await page.locator('table:has([data-erp-action-col])').count();
          const visibleTableIndices = [];
          for (let idx = 0; idx < tableCount; idx += 1) {
            const tbl = page.locator('table:has([data-erp-action-col])').nth(idx);
            if (!(await tbl.isVisible().catch(() => false))) continue;
            const rowCount = await tbl.locator('tbody tr:not(:has(> td[colspan]))').count();
            if (rowCount > 0) visibleTableIndices.push(idx);
          }

          if (ALWAYS_TABLE_ROUTES.has(route)) {
            assert.ok(
              visibleTableIndices.length > 0,
              `${theme} ${viewportWidth}px #/app/${route}: expected visible sticky-action table with data rows`,
            );
          } else if (DESKTOP_TABLE_ROUTES.has(route) && viewportWidth >= 1024) {
            assert.ok(
              visibleTableIndices.length > 0,
              `${theme} ${viewportWidth}px #/app/${route}: expected visible sticky-action table on desktop`,
            );
          }

          let capturedRouteShots = false;

          for (const tblIdx of visibleTableIndices) {
            totalTablesChecked += 1;
            const ctxLabel = `${theme} ${viewportWidth}px #/app/${route} [table #${tblIdx}]`;
            const tbl = page.locator('table:has([data-erp-action-col])').nth(tblIdx);

            await tbl.scrollIntoViewIfNeeded();
            await page.mouse.move(0, 0);
            await page.evaluate(() => {
              if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
            });
            await page.waitForTimeout(160);
            const geometry = await tbl.evaluate((tableEl) => {
              const region = tableEl.closest('[data-erp-scroll-right], [data-slot="table-container"], .overflow-x-auto') || tableEl.parentElement;
              if (region) region.scrollLeft = 0;
              const regionRect = region ? region.getBoundingClientRect() : tableEl.getBoundingClientRect();
              const th = tableEl.querySelector('thead th[data-erp-action-col]');
              const row = tableEl.querySelector('tbody tr:not(:has(> td[colspan]))');
              const actionTd = row ? row.querySelector('td[data-erp-action-col]') : null;
              const normalTd = row ? row.querySelector('td:not([data-erp-action-col])') : null;
              const trigger = actionTd ? actionTd.querySelector('button, a') : null;

              const thStyle = th ? window.getComputedStyle(th) : null;
              const actionTdStyle = actionTd ? window.getComputedStyle(actionTd) : null;
              const normalTdStyle = normalTd ? window.getComputedStyle(normalTd) : null;

              return {
                hasRegion: Boolean(region),
                scrollWidth: region ? region.scrollWidth : 0,
                clientWidth: region ? region.clientWidth : 0,
                scrollRightAttr: region ? region.getAttribute('data-erp-scroll-right') : null,
                regionRect: { left: regionRect.left, right: regionRect.right },
                thRect: th ? th.getBoundingClientRect().toJSON() : null,
                actionTdRect: actionTd ? actionTd.getBoundingClientRect().toJSON() : null,
                triggerRect: trigger ? trigger.getBoundingClientRect().toJSON() : null,
                thBorderLeftWidth: thStyle ? thStyle.borderLeftWidth : null,
                actionTdBorderLeftWidth: actionTdStyle ? actionTdStyle.borderLeftWidth : null,
                restingActionBg: actionTdStyle ? actionTdStyle.backgroundColor : null,
                restingNormalBg: normalTdStyle ? normalTdStyle.backgroundColor : null,
                hasActionMenuTrigger: Boolean(actionTd && actionTd.querySelector('[data-action-menu-trigger]')),
              };
            });

            assert.ok(geometry.thRect && geometry.actionTdRect, `${ctxLabel}: missing sticky Action header/cell`);
            assert.ok(
              geometry.thRect.left >= 0 && geometry.thRect.right <= viewportWidth + 1,
              `${ctxLabel}: Action header clipped outside viewport (${JSON.stringify(geometry.thRect)})`,
            );
            assert.ok(
              geometry.actionTdRect.left >= 0 && geometry.actionTdRect.right <= viewportWidth + 1,
              `${ctxLabel}: Action cell clipped outside viewport (${JSON.stringify(geometry.actionTdRect)})`,
            );
            if (geometry.triggerRect) {
              assert.ok(
                geometry.triggerRect.left >= 0 && geometry.triggerRect.right <= viewportWidth + 1,
                `${ctxLabel}: Action trigger clipped outside viewport (${JSON.stringify(geometry.triggerRect)})`,
              );
            }

            // Zero vertical border divider
            assert.equal(geometry.thBorderLeftWidth, '0px', `${ctxLabel}: Action <th> must have border-left-width 0px`);
            assert.equal(geometry.actionTdBorderLeftWidth, '0px', `${ctxLabel}: Action <td> must have border-left-width 0px`);

            // Opaque resting row surface
            assertOpaqueColor(geometry.restingActionBg, `${ctxLabel} resting Action td`);
            if (geometry.restingNormalBg !== null) {
              assertOpaqueColor(geometry.restingNormalBg, `${ctxLabel} resting normal td`);
              assert.equal(
                geometry.restingNormalBg,
                geometry.restingActionBg,
                `${ctxLabel}: resting normal td and sticky Action td backgrounds must match`,
              );
            }

            const captureShots = !capturedRouteShots && SHOT_VIEWPORTS.has(viewportWidth) && SHOT_ROUTES.has(route);
            if (captureShots) {
              await page.mouse.move(2, 2);
              await page.waitForTimeout(140);
              await page.screenshot({ path: path.join(SHOTS_DIR, `${theme}-${viewportWidth}-${route}-resting.png`) });
            }

            // GitHub-style full-row hover
            const firstRow = tbl.locator('tbody tr:not(:has(> td[colspan]))').first();
            const firstNormalTd = firstRow.locator('td:not([data-erp-action-col])').first();
            if ((await firstNormalTd.count()) > 0 && (await firstNormalTd.isVisible())) {
              await firstNormalTd.hover();
              await page.waitForTimeout(160);
              const hovered = await firstRow.evaluate((rowEl) => {
                const normal = rowEl.querySelector('td:not([data-erp-action-col])');
                const action = rowEl.querySelector('td[data-erp-action-col]');
                return {
                  hoverNormalBg: normal ? window.getComputedStyle(normal).backgroundColor : null,
                  hoverActionBg: action ? window.getComputedStyle(action).backgroundColor : null,
                };
              });
              assertOpaqueColor(hovered.hoverNormalBg, `${ctxLabel} hovered normal td`);
              assertOpaqueColor(hovered.hoverActionBg, `${ctxLabel} hovered Action td`);
              assert.equal(
                hovered.hoverNormalBg,
                hovered.hoverActionBg,
                `${ctxLabel}: hovered row and pinned Action cell backgrounds must match identically`,
              );
              assert.notEqual(
                hovered.hoverNormalBg,
                geometry.restingNormalBg,
                `${ctxLabel}: hover must visibly change row background`,
              );
              if (captureShots) {
                await page.screenshot({ path: path.join(SHOTS_DIR, `${theme}-${viewportWidth}-${route}-hover.png`) });
              }
              await page.mouse.move(2, 2);
              await page.waitForTimeout(140);
            }

            // Horizontal scroll pinning & soft fade cue when overflowing
            if (geometry.scrollWidth > geometry.clientWidth + 2) {
              assert.equal(
                geometry.scrollRightAttr,
                'true',
                `${ctxLabel}: overflowed scroll region at scrollLeft=0 must have data-erp-scroll-right="true"`,
              );

              const midScroll = await tbl.evaluate((tableEl) => {
                const region = tableEl.closest('[data-erp-scroll-right], [data-slot="table-container"], .overflow-x-auto') || tableEl.parentElement;
                const delta = Math.min(120, region.scrollWidth - region.clientWidth);
                region.scrollLeft = delta;
                region.dispatchEvent(new Event('scroll'));
                return delta;
              });
              await page.waitForTimeout(120);

              const midGeometry = await tbl.evaluate((tableEl) => {
                const region = tableEl.closest('[data-erp-scroll-right], [data-slot="table-container"], .overflow-x-auto') || tableEl.parentElement;
                const actionTd = tableEl.querySelector('tbody tr:not(:has(> td[colspan])) td[data-erp-action-col]');
                return {
                  scrollLeft: region.scrollLeft,
                  regionRight: region.getBoundingClientRect().right,
                  actionTdRight: actionTd ? actionTd.getBoundingClientRect().right : null,
                  scrollRightAttr: region.getAttribute('data-erp-scroll-right'),
                };
              });
              assert.ok(midScroll > 0 && midGeometry.scrollLeft > 0, `${ctxLabel}: horizontal scroll did not move`);
              assert.ok(
                Math.abs(midGeometry.actionTdRight - midGeometry.regionRight) <= 2,
                `${ctxLabel}: Action cell must stay pinned to right edge of scroll container (cell=${midGeometry.actionTdRight}, region=${midGeometry.regionRight})`,
              );

              if (captureShots && viewportWidth === 390) {
                await page.screenshot({ path: path.join(SHOTS_DIR, `${theme}-${viewportWidth}-${route}-scrolled.png`) });
              }

              await tbl.evaluate((tableEl) => {
                const region = tableEl.closest('[data-erp-scroll-right], [data-slot="table-container"], .overflow-x-auto') || tableEl.parentElement;
                region.scrollLeft = region.scrollWidth;
                region.dispatchEvent(new Event('scroll'));
              });
              await page.waitForTimeout(120);
              const endAttr = await tbl.evaluate((tableEl) => {
                const region = tableEl.closest('[data-erp-scroll-right], [data-slot="table-container"], .overflow-x-auto') || tableEl.parentElement;
                const val = region.getAttribute('data-erp-scroll-right');
                region.scrollLeft = 0;
                region.dispatchEvent(new Event('scroll'));
                return val;
              });
              await page.waitForTimeout(100);
              assert.equal(endAttr, 'false', `${ctxLabel}: scrolled to end must clear data-erp-scroll-right to "false"`);
            }

            // Action menu accessibility & focus return
            if (geometry.hasActionMenuTrigger) {
              const menuSelector = '[role="dialog"][data-floating-panel-motion], [role="menu"]';
              const trigger = firstRow.locator('[data-action-menu-trigger]').first();
              const triggerId = await trigger.evaluate((el) => {
                el.dataset.e2eFocusCheck = '1';
                return el.getAttribute('aria-label') || el.getAttribute('title') || '';
              });
              await trigger.click();
              const menu = page.locator(menuSelector).last();
              await menu.waitFor({ state: 'visible', timeout: 2500 });
              const menuRect = await menu.boundingBox();
              assert.ok(menuRect, `${ctxLabel}: action menu bounding box missing`);
              assert.ok(
                menuRect.x >= 0 && menuRect.x + menuRect.width <= viewportWidth + 1,
                `${ctxLabel}: action menu clipped horizontally (${JSON.stringify(menuRect)})`,
              );
              assert.ok(
                menuRect.y >= 0 && menuRect.y + menuRect.height <= 900 + 1,
                `${ctxLabel}: action menu clipped vertically (${JSON.stringify(menuRect)})`,
              );

              if (captureShots) {
                await page.screenshot({ path: path.join(SHOTS_DIR, `${theme}-${viewportWidth}-${route}-menu.png`) });
              }

              await page.keyboard.press('Escape');
              await page.waitForTimeout(160);
              assert.equal(await page.locator(menuSelector).count(), 0, `${ctxLabel}: Escape must close action menu`);
              const focusedTrigger = await page.evaluate(() => document.activeElement?.getAttribute('data-e2e-focus-check') === '1');
              assert.equal(
                focusedTrigger,
                true,
                `${ctxLabel}: Escape must return focus to trigger ("${triggerId}")`,
              );
              await trigger.evaluate((el) => {
                delete el.dataset.e2eFocusCheck;
              });
            }

            if (captureShots) capturedRouteShots = true;
          }
        }
        console.log(`[sticky-e2e] PASS ${theme} @ ${viewportWidth}px`);
      }
    }

    await context.close();
    assert.deepEqual(errors, [], `Uncaught page errors: ${errors.join('; ')}`);
    assert.ok(totalTablesChecked >= 40, `Expected at least 40 table-theme-viewport checks, ran ${totalTablesChecked}`);
    const shotCount = fs.readdirSync(SHOTS_DIR).filter((f) => f.endsWith('.png')).length;
    console.log(`PASS sticky-table-actions E2E: ${totalTablesChecked} table matrix checks passed, ${shotCount} screenshots written to ${SHOTS_DIR}`);
  } finally {
    await browser.close();
    await server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
