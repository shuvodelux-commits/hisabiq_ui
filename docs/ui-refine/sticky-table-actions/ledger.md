# Sticky Table Action Column & GitHub-Style Row Focus Verification Ledger

- **Branch:** `refine/sticky-table-actions-github` (branched from `origin/main` `28e5522ecddc17ec3c4f50aa23799a02ff5d36f8`)
- **UI-Refine Scope:** Shared table system (`src/index.css`, `src/components/Table.tsx`, `src/components/layout/RowActionMenu.tsx`, `src/components/layout/ActionMenu.tsx`, `src/settings/magic/security/RowActions.tsx`), preview pages & components, Magic SaaS (`SaasBits.tsx`, `SessionsPage.tsx`), and all 13 Connected workspaces
- **Primary Route for Workflow Verification:** `#/app/warranty` (`src/pages/Warranty.tsx`)
- **Out-of-Scope Guard:** `worker/src/**`, `Vendors` (`MOD-011`), `Reports`, and Draft PR `#738` remain untouched (`git diff --name-only origin/main -- worker/src 'src/pages/*Vendor*' 'src/pages/*Report*'` is empty).

## 1. Architecture Summary

1. **Always-visible borderless sticky `Action`/`Actions` columns (`data-erp-action-col=""`):**
   - Pinned `th` and `td` on `right: 0` with `border-left: 0 !important` across all table wrappers (`table:has([data-erp-action-col])`, `table:has(.sticky.right-0)`), removing vertical divider lines on `Products.tsx`, `Sales.tsx`, `Expenses.tsx`, `AuditLedger.tsx`, `Finance.tsx`, `Accounts.tsx`, `Reconciliation.tsx`, `Daybook.tsx`, `Purchases.tsx`, `LedgerTable.tsx`, `LedgerTableResponsive.tsx`, `SaasBits.tsx`, and newly pinned preview/connected tables (`Warranty.tsx`, `Quotations.tsx`, `ChartOfAccountsView.tsx`, `ProductInventoryViews.tsx`, `ProductSettings.tsx`, `SessionsPage.tsx`, plus all 13 Connected workspaces).
2. **GitHub-style opaque full-row `:hover` and `:focus-within` highlight:**
   - Added `--erp-table-row-bg`, `--erp-table-row-hover-bg`, `--erp-table-row-selected-bg`, `--erp-table-head-bg`, and `--erp-table-action-pill-hover-bg` tokens in both `:root` and `:root.dark` (`src/index.css`).
   - Enforced `border-collapse: separate; border-spacing: 0` on sticky tables with explicit `th` and non-last `td` bottom rules, plus `100%` opaque `var(--erp-sticky-bg)` shared across every `<tr>`, every `<td>`, and the pinned Action cell so scrolling text never bleeds through and row hover renders edge-to-edge seamlessly.
   - Respects `@media (prefers-reduced-motion: reduce)` by disabling background color transitions.
3. **Overflow-only borderless soft fade cue (`Table.tsx` & `TableScrollRegion`):**
   - Extracted `attachScrollRegionBehavior` in `src/components/Table.tsx` and exported `TableScrollRegion` for native `<table data-erp-table="">` wrappers.
   - Dynamically maintains `data-erp-scroll-right="true" | "false"` via `ResizeObserver`, `scroll`, and `resize` listeners, rendering a 20px borderless `linear-gradient(to left, var(--erp-sticky-bg), transparent)` fade only while horizontal overflow remains to the right.
4. **GitHub-style `...` action pill hover & preserved accessible names:**
   - Tagged triggers with `data-erp-row-action-btn=""` and `title={label}`, applied pill hover/expanded highlight (`--erp-table-action-pill-hover-bg`), preserved concise exact button labels (`View`, `Statement`, `Edit`, `Details`, `Open`, `Restore`, `Delete permanently`) with `whitespace-nowrap`, and preserved floating portal menu positioning + `Escape` focus return.

## 2. Visual Inspection Summary (`/tmp/sticky-actions-shots/`)

Playwright screenshots stored outside git at `/tmp/sticky-actions-shots/` were visually inspected for `390px` and `1440px` across both `light` and `dark` themes (`resting`, `hover`, horizontal `scrolled` at `390px`, and `menu` open states on `warranty`, `products`, and `audit-ledger`):

- **`light-1440-warranty-hover.png`, `dark-1440-warranty-hover.png`, `dark-1440-warranty-resting.png`, `light-1440-audit-ledger-hover.png`:** Confirmed edge-to-edge GitHub-style full-row highlight spanning seamlessly across every cell including `Action` / `...`, zero vertical divider line, and clean crisp horizontal row dividers.
- **`light-390-warranty-scrolled.png`, `dark-390-warranty-scrolled.png`, `light-390-products-scrolled.png`, `dark-390-products-scrolled.png`:** Confirmed horizontal content scrolls cleanly underneath the opaque pinned `Action`/`Actions` column with zero text bleed-through and soft fade edge separation without a hard line.
- **`light-390-warranty-menu.png`, `dark-1440-products-menu.png`, `dark-390-audit-ledger-menu.png`, `light-390-audit-ledger-resting.png`:** Confirmed rounded `...` pill hover states, unclipped floating action dialogs inside the viewport at both desktop and mobile widths, and preserved `AuditLedger` `w-[44px]` column alignment.

## 3. Verification Matrix

| Check | Command | Exit Code | Result |
| --- | --- | --- | --- |
| TypeScript | `node_modules/.bin/tsc --noEmit` | `0` | Clean compile across project |
| Repo Lint | `npm run lint` | `0` | 0 errors across JS/JSX/TS/TSX |
| Zero-Warning ESLint (shared, connected, test, E2E) | `npx eslint --max-warnings 0 src/components/Table.tsx ... tests/stickyTableActionContract.test.ts scripts/sticky-table-actions-e2e.cjs` | `0` | 0 errors, 0 warnings on all 20 shared-core/connected/new files (also re-verified `ConnectedRecycleBinWorkspace`, `ConnectedQuotationsWorkspace`, `ConnectedFinanceWorkspace` after final edit) |
| UI Contract + Design Guide Sync | `npm run check:ui-contract` | `0` | `design-system.json` verified (32 chapters, 434 component files, 206 Lucide icons), UI contract + workflow action sizing + focus/ERP control audits passed |
| Unit + Contract Test Suite | `npm test` | `0` | `1986` / `1986` tests passed across `3` suites (includes `tests/stickyTableActionContract.test.ts`) |
| Production Build | `npm run build` | `0` | Vite production bundle built cleanly (`44.10s`) |
| Sticky Table Actions Browser Matrix | `npm run test:e2e:sticky-actions` | `0` | `52` table matrix checks passed across `[320, 390, 768, 1024, 1440]` × `['light', 'dark']` on `warranty`, `products`, `sales`, `expenses`, `audit-ledger`, `quotations`; verified viewport visibility at `scrollLeft=0`, `border-left-width: 0px`, opaque matching resting/hover row backgrounds, horizontal scroll pinning + `data-erp-scroll-right` toggling, unclipped menu & `Escape` focus return; 40 PNGs captured in `/tmp/sticky-actions-shots/` |
| Compact Filters & AuditLedger Browser | `AUDIT_FILTER_URL=... PLAYWRIGHT_EXECUTABLE_PATH=/opt/ms-playwright/chromium-1255/chrome-linux64/chrome node scripts/audit-compact-filters-browser.cjs` | `0` | All `12` (`[320, 390, 768, 820, 1024, 1440]` × `['light', 'dark']`) AuditLedger compact filter & action-edge checks passed |
| Impeccable Anti-Pattern Detector | `sh .agents/skills/impeccable/scripts/impeccable detect --json src/pages/Warranty.tsx src/components/Table.tsx src/components/layout/RowActionMenu.tsx src/components/layout/ActionMenu.tsx` | `0` | `[]` (0 findings) |
| Gemini UI-Refine Workflow Verifier | `UI_REFINE_PR_BODY=$'UI-REFINE-GEMINI-ROUTE: #/app/warranty\nUI-REFINE-SCOPE: src/pages/Warranty.tsx' node scripts/ui-refine-gemini-verify.cjs` | `0` | Validated route `#/app/warranty` and scope `src/pages/Warranty.tsx` |
| Connected Products E2E | `npm run test:e2e:phase3b` | `0` | Passed all connected Catalog, Multi-Unit, Inventory, Import & Mobile assertions |
| Connected POS & Sales E2E | `npm run test:e2e:phase5c` | `0` | Passed all 9 connected POS, Draft, Sale, Void & Return scenarios |
| Connected Purchases E2E | `npm run test:e2e:phase5d` | `0` | Passed all 10 connected Purchases, Draft, Landed Cost, Return, Void & 390x844 mobile scenarios |
| Connected Expenses & AuditLedger E2E | `npm run test:e2e:phase6b` | `0` | Passed all connected Expenses, Dashboard, Daybook, Audit Ledger & Global Search assertions |
| Connected Quotations & Recycle Bin E2E | `npm run test:e2e:phase7a2` | `0` | Passed all 8 connected Quotations, POS handoff, Recycle Bin restore/deep-link & 390x844 mobile scenarios |
| Connected Recycle Bin & Offline Sync E2E | `npm run test:e2e:phase8c2` | `0` | Passed all connected Recycle Bin, Offline Sync, IndexedDB, Conflict & 390x844 mobile scenarios |
