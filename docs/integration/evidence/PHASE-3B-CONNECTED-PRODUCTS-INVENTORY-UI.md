# Phase 3B Evidence — Connected Products, D03 Multilevel Units, Private R2 Images, Catalog Settings, Live Inventory & Atomic CSV Import UI

- **Issue:** [#694](https://github.com/shuvodelux-commits/hisabiq_ui/issues/694)
- **Branch:** `issue-694-phase3b-connected-products-inventory-ui`
- **Base `main` SHA:** `f299da1` (Phase 3A merged via PR #693)
- **Workflow:** Gemini Neon `/super-build` (fail-closed preflight → isolated branch → TDD RED/GREEN → live `wrangler dev` + Playwright E2E → independent adversarial reviews → Draft PR only)

---

## 1. Mandatory Step 2 `/super-build` Preflight Log (on `main` @ `f299da1`)

| Check | Command | Actual Output / Exit |
|---|---|---|
| Disk safety (`>= 23 GB` free) | `df -h /` | **84G free** (exit `0`) |
| Pinned `super-board` submodule | `git submodule status` | `d0b7d5a6850614ca809477c1af43d5d7da408726 vendor/super-board (v3.1.2-47-gd0b7d5a)` (exit `0`) |
| Host detector | `.claude/bin/super-board-host-neon.sh --config .claude/super-board/configs/hisabiq-ui-neon.json` | `gemini-neon` (exit `0`) |
| GitHub read probe | `python3 .claude/bin/super-board-github-read.py --check` | exit `0` |

---

## 2. Scope & UI Preservation Verification

- **Preview mode untouched:** `src/pages/Products.tsx`, `src/store/erpDemoStore.ts`, and `src/components/products/productImportPreviewStore.ts` were **not modified** and are never imported by connected workspace modules.
- **Shared HisabIQ design authority reused:** `PageHeader`, `Button`, `Input`, `AppSelect`, `Dialog`, `StatusBadge`, `Table`, `FloatingPanel`, `ActionMenuList`/`ActionMenuItem`, `ConnectedInventoryReadPanel`, 36px standard controls, and Products table typography (`13px` data / `12px` headings / `11px` helpers).
- **Files added / updated:**
  - `src/integration/product-rich-import.ts` — WebCrypto ULID generator, exact string-based decimal parsers (`parseTakaToPoisha`, `parseQtyToMilli` with Bangla digits & `.5`), strict rich product & batch import decoders, RFC-4180 CSV parser (BOM, CRLF, quotes, 500-row cap, in-batch duplicate SKU/barcode detection), and authenticated binary R2 image reader (`credentials: 'omit'`, `redirect: 'error'`, MIME + magic-byte + 144 KB checks).
  - `src/integration/ConnectedProductsWorkspace.tsx` — Live tabbed workspace (`Products`, `Inventory & Lots`, `Catalog Settings`), fetch-time `tenantId/userId/epoch` scope binding, `?view=lots|history|settings` & `/app/products` sidebar sync, debounced search, cursor pagination with abort/double-click guards, authenticated R2 row thumbnails (`principalKey`-keyed), and strict `inventory.cost.view` column gating.
  - `src/integration/ConnectedProductFormDialog.tsx` — D03 multi-unit product create/edit modal, inline Quick Add Unit/Brand/Category without losing draft, non-cost-view cost preservation + rich metadata preservation on edit, private R2 image upload/preview/remove locked against Save CAS races, and stale-state isolation on failed edit load.
  - `src/integration/ConnectedProductImportDialog.tsx` — Atomic CSV upload/paste import modal with preview table, `inventory.adjustment.create` and `inventory.cost.view` guards, and server receipt summary.
  - `src/integration/ConnectedStockAdjustmentDialog.tsx` — Live Stock `IN`/`OUT` adjustment modal with searchable product combobox (UI Design Contract Rule 4), unfiltered stock overview source (works for stock-only adjusters without `catalog.product.view`), and durable ULID `operationId`.
  - `src/integration/ConnectedCatalogSettingsTab.tsx` — Live Units/Brands/Categories management (`metadata-v1`, `settings-usage-v1`, `lifecycle-v1`) with CAS `expectedVersion` edits, confirmation-gated `DELETED`/`ARCHIVED` removal, and per-kind RBAC.
  - `src/components/products/ConnectedInventoryReadPanel.tsx` — Fixed P0-1 scale-4 unit cost formatting (`actualUnitCost` / `purchaseUnitCost` divided by `10,000` instead of `100`) and added optional `initialSection` sync.
  - `worker/src/tenant/productStore.ts` — Hardened `PATCH /api/v1/products/:id/rich` to preserve server-side `purchasePriceMinor` when `!canViewCost` omits cost fields (eliminating 403 & zero-cost oracle) and hardened `POST /api/v1/products/import` to deny non-zero `purchasePriceMinor` without `inventory.cost.view`.
  - `src/integration/ConnectedAppShell.tsx`, `src/integration/moduleRegistry.ts`, `src/integration/usePermissions.ts` — Activated `/app/products` as `live`, added Dashboard quick action, and exposed Products nav for catalog-only managers.
  - `.github/workflows/cloudflare-worker-ci.yml`, `package.json`, `scripts/phase3b-connected-products-inventory-e2e.cjs`, `tests/phase3bConnectedProducts.test.ts`, `tests/phase1bConnectedAppShell.test.ts`, `worker/test/phase3aCatalogProductsInventory.test.ts`.

---

## 3. Business Scenario → Test Case → Actual Result Matrix

| Scenario | Test File / Case | Actual Result |
|---|---|---|
| Module registry marks `/app/products` `live` & Sidebar exposes Products to catalog-only managers (`catalog.unit.manage`) | `tests/phase3bConnectedProducts.test.ts`, `tests/phase1bConnectedAppShell.test.ts` | **PASS** |
| Exact string-based poisha (`×100`) & milli (`×1000`) parsing + Bangla digits (`৩৮৫.৫০`, `১২.৫`) + `.5` + formatters | `tests/phase3bConnectedProducts.test.ts` | **PASS** |
| RFC-4180 CSV parser: UTF-8 BOM, CRLF, quoted commas/escaped quotes, >500-row cap, unterminated quotes, in-batch duplicate SKU/barcode | `tests/phase3bConnectedProducts.test.ts` | **PASS** |
| Strict rich product, import receipt & binary R2 image decoder (`credentials: 'omit'`, `redirect: 'error'`, SVG/magic-byte/size/404 rejections) | `tests/phase3bConnectedProducts.test.ts` | **PASS** |
| Worker `!canViewCost` rejects non-zero `purchasePriceMinor` during import (403), allows `0` omitting `openingStockValueMinor` on fresh+replay, and preserves stored purchase costs on omitted-cost `PATCH /rich` | `worker/test/phase3aCatalogProductsInventory.test.ts` (Test 11) | **PASS** (38/38 `workerd`) |
| Fresh connected signup → empty live Products (zero preview fixtures) → Catalog Units/Brands/Categories create & CAS `full-edit` | `scripts/phase3b-connected-products-inventory-e2e.cjs` | **PASS** |
| D03 multi-unit product create (`Piece` + `Box = 12 Piece` with independent prices) + R2 PNG thumbnail upload/render + server EAN-13 barcode + reload persistence | `scripts/phase3b-connected-products-inventory-e2e.cjs` | **PASS** |
| Searchable Stock Adjustment combobox (`IN +10`, `OUT -4`) → FIFO Lots (`ADJ-000001`), exact scale-4 Unit Cost **`৳340`** (NOT `৳34,000`), Lot Value **`৳3,400`**, and Adjustments audit trail (`ADJ-000002`) | `scripts/phase3b-connected-products-inventory-e2e.cjs` | **PASS** |
| Atomic CSV Batch Import (`Fresh Milk 1L` + `Butter 200g`) + reload persistence | `scripts/phase3b-connected-products-inventory-e2e.cjs` | **PASS** |
| Custom `Price Editor` role (`catalog.product.manage` WITHOUT `inventory.cost.view`) edits selling price (`৳385 → ৳390`) cleanly (200 OK) while Owner's `৳340` purchase cost remains intact | `scripts/phase3b-connected-products-inventory-e2e.cjs` | **PASS** |
| Second-browser Cashier RBAC: zero `Purchase`/`Stock value`/`Value`/`Unit cost`/`Lot value` columns on Products & Inventory tabs, zero mutation buttons, and `390×844` mobile zero horizontal overflow | `scripts/phase3b-connected-products-inventory-e2e.cjs` | **PASS** |
| Phase 1B & Phase 2B connected regression E2E suites | `npm run test:e2e:phase1b`, `npm run test:e2e:phase2b` | **PASS** |

---

## 4. Independent Adversarial Review Closure

- **Round 1 (`research` subagent `71fd7763`):** Identified **2 P0** (scale-4 lot unit cost 100× overstatement in `ConnectedInventoryReadPanel`; non-cost-view edit 403/oracle + rich metadata wipe), **7 P1** (stale Product A leak on failed edit load; hidden CSV purchase cost submission without `inventory.cost.view`; JWT refresh/refetch draft wipe; stock-only adjuster dead-end; catalog-only sidebar nav gap; `scopeKey` render-time stamping & `loadMoreProducts`/`refreshAll` races; R2 image vs Save CAS race + duplicate secondary units), and **7 P2** findings.
- **Round 2 closing verification (`research` subagent `86509da5`):** Verified **14/16 PASS (0 P0, 0 P1)** and flagged 2 final P2 UX polish items (`ConnectedStockAdjustmentDialog` combobox autofocus/blur/option `onClick`, and `ConnectedProductsWorkspace` returning to Products tab when navigating from `?view=lots|history|settings` to `/app/products`). Both were immediately fixed and re-verified through the full gate suite → **0 P0 / 0 P1 / 0 P2**.

---

## 5. Exact Final Verification Commands & Exit Codes

| Gate | Command | Result |
|---|---|---|
| Frontend TypeScript | `npx tsc --noEmit` | exit `0` |
| Worker TypeScript | `npm run typecheck:worker` | exit `0` |
| ESLint | `npm run lint` | exit `0` |
| UI Design Contract + Guide Sync + Input Focus + Controls Audit | `npm run check:ui-contract` | exit `0` |
| Worker `workerd` Runtime Suite | `npm run test:worker` | exit `0` (**38/38** pass) |
| Frontend & Integration Contract Suite | `npm test` | exit `0` (**1,905/1,905** pass, 0 fail, 0 skipped) |
| Production SPA Build | `npm run build` | exit `0` |
| Cloudflare Worker Bundle Dry-Run | `npx wrangler deploy --dry-run --outdir /tmp/hisabiq-phase3b-dryrun` | exit `0` (389.18 KiB / gzip 72.31 KiB) |
| Phase 1B Connected E2E | `npm run test:e2e:phase1b` | exit `0` |
| Phase 2B Connected E2E | `npm run test:e2e:phase2b` | exit `0` |
| Phase 3B Connected E2E | `npm run test:e2e:phase3b` | exit `0` |
