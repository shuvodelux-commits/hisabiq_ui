import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

const UPDATED_ACTION_COL_FILES = [
  'src/pages/Warranty.tsx',
  'src/pages/Products.tsx',
  'src/pages/Sales.tsx',
  'src/pages/Expenses.tsx',
  'src/pages/AuditLedger.tsx',
  'src/pages/Finance.tsx',
  'src/pages/Purchases.tsx',
  'src/pages/Quotations.tsx',
  'src/pages/Accounts.tsx',
  'src/pages/Daybook.tsx',
  'src/pages/Reconciliation.tsx',
  'src/components/parties/LedgerTable.tsx',
  'src/components/parties/LedgerTableResponsive.tsx',
  'src/components/accounts/ChartOfAccountsView.tsx',
  'src/components/products/ProductInventoryViews.tsx',
  'src/components/products/ProductSettings.tsx',
  'src/settings/magic/security/SessionsPage.tsx',
  'src/integration/ConnectedProductsWorkspace.tsx',
  'src/integration/ConnectedSalesWorkspace.tsx',
  'src/integration/ConnectedPurchasesWorkspace.tsx',
  'src/integration/ConnectedExpensesWorkspace.tsx',
  'src/integration/ConnectedFinanceWorkspace.tsx',
  'src/integration/ConnectedQuotationsWorkspace.tsx',
  'src/integration/ConnectedRecycleBinWorkspace.tsx',
  'src/integration/ConnectedOfflineWorkspace.tsx',
  'src/integration/ConnectedSecurityWorkspace.tsx',
  'src/integration/ConnectedTenantPortalWorkspace.tsx',
  'src/integration/ConnectedSaasControlCenter.tsx',
  'src/integration/ConnectedSaasOpsPanels.tsx',
  'src/integration/ConnectedCatalogSettingsTab.tsx',
];

void test('index.css defines GitHub-style full-row hover and borderless sticky Action CSS contract', () => {
  const css = readRepoFile('src/index.css');

  for (const token of [
    '--erp-table-row-bg',
    '--erp-table-row-hover-bg',
    '--erp-table-row-selected-bg',
    '--erp-table-head-bg',
    '--erp-table-action-pill-hover-bg',
  ]) {
    assert.match(css, new RegExp(token), `Missing CSS token ${token}`);
  }

  assert.match(css, /:root\.dark\s*\{[\s\S]*--erp-table-row-hover-bg:/, 'Dark theme overrides table row tokens');
  assert.match(css, /border-collapse:\s*separate;/, 'Sticky tables enforce border-collapse: separate');
  assert.match(css, /border-left:\s*0\s*!important;/, 'Sticky Action columns remove left border divider');
  assert.match(
    css,
    /\[data-erp-scroll-right="true"\]\s+:is\(th,\s*td\):is\(\[data-erp-action-col\],\s*\.sticky\.right-0\)::before/,
    'Overflow-only soft edge fade selector must exist',
  );
  assert.match(
    css,
    /tbody tr:not\(\[data-erp-no-hover\]\):not\(:has\(> td\[colspan\]\)\):is\(:hover,\s*:focus-within\)/,
    'Full-row hover and :focus-within rule must exist',
  );
  assert.match(
    css,
    /:is\(\[data-action-menu-trigger\],\s*\[data-erp-row-action-btn\]\):hover/,
    'Action button pill hover rule must exist',
  );
  assert.match(
    css,
    /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*tbody tr[\s\S]*transition:\s*none;/,
    'Reduced motion rule disables row background transitions',
  );
});

void test('Table.tsx exports TableScrollRegion and manages data-erp-scroll-right dynamically', () => {
  const tableSrc = readRepoFile('src/components/Table.tsx');

  assert.match(tableSrc, /export const TableScrollRegion = forwardRef/, 'Table.tsx exports TableScrollRegion');
  assert.match(tableSrc, /function attachScrollRegionBehavior/, 'Table.tsx defines attachScrollRegionBehavior');
  assert.match(tableSrc, /region\.dataset\.erpScrollRight = canScrollRight \? 'true' : 'false'/, 'Tracks erpScrollRight state');
  assert.match(tableSrc, /new ResizeObserver\(updateScrollRegion\)/, 'Observes resize on scroll region and table');
  assert.match(tableSrc, /region\.addEventListener\('scroll',\s*updateScrollRegion/, 'Tracks scroll events');
  assert.match(tableSrc, /window\.addEventListener\('resize',\s*updateScrollRegion/, 'Tracks window resize events');
});

void test('Shared row action menus include pill attributes and tooltip titles', () => {
  for (const relPath of [
    'src/components/layout/RowActionMenu.tsx',
    'src/components/layout/ActionMenu.tsx',
    'src/settings/magic/security/RowActions.tsx',
  ]) {
    const src = readRepoFile(relPath);
    assert.match(src, /data-erp-row-action-btn=""/, `${relPath} must mark trigger with data-erp-row-action-btn=""`);
    assert.match(src, /title=\{label\}/, `${relPath} must provide native tooltip title={label}`);
  }
});

void test('All updated preview, component, setting, and connected tables use borderless data-erp-action-col', () => {
  for (const relPath of UPDATED_ACTION_COL_FILES) {
    const src = readRepoFile(relPath);
    assert.match(src, /data-erp-action-col=""/, `${relPath} must use data-erp-action-col=""`);

    const lines = src.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (/sticky\s+right-0|data-erp-action-col/.test(line)) {
        assert.equal(
          /\bborder-l\b/.test(line),
          false,
          `${relPath}:${i + 1} must NOT have vertical divider border-l on sticky action column`,
        );
      }
    }
  }

  const saasBits = readRepoFile('src/magic-saas/components/saas/SaasBits.tsx');
  const thActionLine = saasBits.split('\n').find((line) => line.includes('export const thAction'));
  const tdActionLine = saasBits.split('\n').find((line) => line.includes('export const tdAction'));
  assert.ok(thActionLine && tdActionLine, 'SaasBits exports thAction and tdAction');
  assert.equal(/\bborder-l\b/.test(thActionLine), false, 'thAction must not include border-l');
  assert.equal(/\bborder-l\b/.test(tdActionLine), false, 'tdAction must not include border-l');
});

void test('Out-of-scope worker, Vendor, and Report modules remain untouched vs origin/main when available', () => {
  try {
    execFileSync('git', ['rev-parse', '--verify', 'origin/main'], { cwd: ROOT, stdio: 'ignore' });
  } catch {
    return;
  }
  const diffOut = execFileSync(
    'git',
    ['diff', '--name-only', 'origin/main', '--', 'worker/src', 'src/pages/*Vendor*', 'src/pages/*Report*'],
    { cwd: ROOT, encoding: 'utf8' },
  ).trim();
  assert.equal(diffOut, '', `Unexpected out-of-scope edits: ${diffOut}`);
});
