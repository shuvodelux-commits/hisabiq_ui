# UI Refinement Brief — GitHub-Style Seamless Full-Row Hover & Sticky Table Actions

- **Branch:** `refine/sticky-table-actions-github`
- **Base `main` SHA:** `28e5522ecddc17ec3c4f50aa23799a02ff5d36f8`
- **Owner Design Reference:** GitHub Checks list rows — seamless edge-to-edge full-row hover highlight (`--erp-table-row-hover-bg`), **zero vertical divider line** before the right-aligned action column, always-visible sticky `Action` button (`...` / row actions) across all screen widths (`320px`, `390px`, `768px`, `1024px`, `1440px`) without horizontal scrolling, crisp rounded pill hover + `title` tooltip on the action button, and a borderless soft scroll-fade cue shown **only** when table content actually overflows behind the sticky action column (`[data-erp-scroll-right="true"]`).
- **Explicit Scope Exclusions:** Vendors (`MOD-011`), Reports, `worker/src/**`, and Draft PR `#738` remain untouched.

## Source Files in Scope

1. **Shared Primitives & CSS Tokens:**
   - `src/index.css`: Sticky action & full-row hover rules (`--erp-table-row-bg`, `--erp-table-row-hover-bg`, `--erp-table-row-selected-bg`, `--erp-table-head-bg`, `--erp-table-action-pill-hover-bg`, `[data-erp-action-col]`, `[data-erp-scroll-right="true"]`, `border-left: 0 !important`, `border-collapse: separate`, reduced-motion support).
   - `src/components/Table.tsx`: Update `Table` scroll region observer to maintain `data-erp-scroll-right="true"|"false"` on scroll + resize, and export `TableScrollRegion` for native `<table data-erp-table="">` containers.
   - `src/components/layout/RowActionMenu.tsx`: Add `title={label}`, `data-erp-row-action-btn=""`, and GitHub-style pill hover contrast (`--erp-table-action-pill-hover-bg`).
2. **Preview ERP Pages (Vendors & Reports excluded):**
   - Divider removal + `data-erp-action-col=""`: `src/pages/Products.tsx`, `src/pages/Sales.tsx`, `src/pages/Expenses.tsx`, `src/pages/AuditLedger.tsx`, `src/pages/Daybook.tsx`, `src/pages/Finance.tsx`, `src/pages/Accounts.tsx`, `src/pages/Reconciliation.tsx`, `src/pages/Purchases.tsx`, `src/components/parties/LedgerTable.tsx`, `src/components/parties/LedgerTableResponsive.tsx`, `src/magic-saas/components/saas/SaasBits.tsx`, `src/settings/magic/security/SessionsPage.tsx`.
   - Adding borderless sticky `Action` columns: `src/pages/Warranty.tsx` (plus 36px `Button` + `...` pill trigger on `WarrantyActions`), `src/pages/Quotations.tsx`, `src/components/accounts/ChartOfAccountsView.tsx`, `src/components/products/ProductInventoryViews.tsx`, `src/components/products/ProductSettings.tsx`.
3. **Connected ERP Workspaces (Vendors & Reports excluded):**
   - `src/integration/ConnectedProductsWorkspace.tsx`
   - `src/integration/ConnectedSalesWorkspace.tsx`
   - `src/integration/ConnectedPurchasesWorkspace.tsx`
   - `src/integration/ConnectedExpensesWorkspace.tsx`
   - `src/integration/ConnectedFinanceWorkspace.tsx`
   - `src/integration/ConnectedQuotationsWorkspace.tsx`
   - `src/integration/ConnectedRecycleBinWorkspace.tsx`
   - `src/integration/ConnectedOfflineWorkspace.tsx`
   - `src/integration/ConnectedCatalogSettingsTab.tsx`
   - `src/integration/ConnectedSecurityWorkspace.tsx`
   - `src/integration/ConnectedTenantPortalWorkspace.tsx`
   - `src/integration/ConnectedSaasControlCenter.tsx`
   - `src/integration/ConnectedSaasOpsPanels.tsx`

## Retained Contracts & Acceptance Criteria

- Preserve all existing handlers, permissions/RBAC guards, `data-*` selectors, accessible button names, `36px` ordinary control sizing (`audit-erp-controls`), and `13px/12px/11px` Products table typography.
- Automated Playwright acceptance across `320`, `390`, `768`, `1024`, and `1440px` (`light` & `dark` themes) verifying:
  1. At `scrollLeft === 0`, every row's Action cell and trigger are fully within viewport bounds.
  2. Computed `borderLeftWidth === '0px'` on sticky Action `th` and `td` (no vertical divider).
  3. On horizontally overflowing tables, scrolling horizontally moves data columns while the sticky Action cell stays pinned and `data-erp-scroll-right` toggles accurately.
  4. Hovering a row matches computed opaque `backgroundColor` (`alpha === 1`) seamlessly between regular `td` and sticky Action `td`.
  5. Floating action menus open unclipped inside the viewport and `Escape` restores focus to the trigger.
  6. `scripts/audit-compact-filters-browser.cjs` passes across all 6 widths × 2 themes.
