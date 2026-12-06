# Phase 7A-2 (MOD-010) — Connected Quotations UI, POS `sourceQuotationId` Handoff & Wrangler Dev E2E Evidence

- **Issue:** `#732`
- **Branch:** `issue-732-phase7a2-quotations-ui`
- **Base `main` SHA:** `90c329d` (PR `#731`, Phase 7A-1 Quotations backend)
- **Governance:** D19 (Cloudflare Workers + per-business SQLite `TenantDO` + shared Control D1 + R2), D20 (Exhaustive Business-Rule & Live Contract Testing + Istanbul Coverage Floor `90/85/95/90`), Gemini Neon `/super-build` (Draft PR only — no merge, no production deploy)
- **Locked Owner Decisions (`/grill-me` A1–A5):**
  - **A1 (Sequence):** `7A Quotations → 7B Vendors → 7C Warranty → 7D Reconciliation → 7E Online Sales/COD & Notifications → 7F Installments → 7G Bundles`.
  - **A2 (Conversion Path — D11):** `ACCEPTED` quotation converts directly into a posted POS Sale via atomic `sourceQuotationId` inside `POST /api/v1/sales` (`/app/pos?quotation=:id`), never `/app/online-sales`.
  - **A3 (Pricing & Post-Void Policy):** `GET /api/v1/quotations/:id/conversion-preview` pre-fills quoted prices, unit/compound mappings, and explicit warnings (`PRICE_CHANGED`, `INSUFFICIENT_STOCK`, `UNIT_INVALID`, `PRODUCT_INACTIVE`, `PRODUCT_MISSING`, `PARTY_INACTIVE`, `PARTY_MISSING`) allowing cashier override before commit; voiding the converted sale keeps the quotation terminal `CONVERTED` (`Duplicate` creates a fresh quote).
  - **A4 (RBAC):** Reuses `sale.invoice.view`, `sale.invoice.create`, `party.customer.view`, and `catalog.product.view` without `roleName === 'owner'` inspection; phones redacted when `party.customer.view` is withheld.
  - **A5 (Registry Activation):** Flips `quotations` status from `'pending'` to `'live'` in `src/integration/moduleRegistry.ts`; `/app/vendors` remains `'pending'` for Phase 7B.

---

## 1. Delivered Capabilities

1. **Connected Quotations Client & Strict Decoders (`src/integration/quotations.ts`, `worker/test/liveFrontendDecoders.*`):**
   - Typed HTTP client for all 8 Phase 7A-1 endpoints (`GET/POST /api/v1/quotations`, `GET/PUT/DELETE /api/v1/quotations/:id`, `POST /status`, `POST /duplicate`, `GET /conversion-preview`) with strict runtime key/type/ULID/calendar-date/math validation (`isUlid(createdById)`, duplicate `lineId` rejection, `lineTotalMinor - lineDiscountMinor === netAmountMinor`).
   - Exact single-boundary BigInt half-up multi-unit compound preview math (`computeQuotationLinePreview`, `computeQuotationTotalsPreview`), `buildQuotationWriteBody` (omitting `customerPhone` key when `undefined` vs explicit `null`), and `mapPreviewLineToPosCartLine` supporting clean multi-unit pass-through, compound `unit + secondary` base-unit conversion with signed `roundingDeltaMinor` and `discountClamped` clamping, retired `!unitValid` base-unit price mapping without double division, and inactive/missing line blocking.
   - Re-exported strict quotation decoders in `worker/test/liveFrontendDecoders.mjs` / `.d.mts` for direct Worker integration parity testing.
2. **Connected Quotations Workspace (`src/integration/ConnectedQuotationsWorkspace.tsx`, `src/integration/ConnectedAppShell.tsx`, `src/integration/moduleRegistry.ts`):**
   - Mounted live workspace inside `ConnectedAppShell` replacing placeholder pending state (`moduleRegistry.ts`: `quotations: 'live'`).
   - Full list/filter/pagination (`search`, `status`, date range, cursor `Load more`, KPI strip with aligned `Accepted` + `convertedCount` helper, accessible `<Table scrollRegionLabel>` desktop + mobile card layout), deep-link `?quote=<ulid>` loading & invalid-ULID toast/cleanup, non-posting quotation editor (searchable `role="combobox"` customer picker + live searchable `role="combobox"` product picker with clearable `Input`, IME guard, keyboard `ArrowUp/Down/Enter/Escape`, qty focus-advance, inline Quick Add Product dialog via `createRichProduct`, compound large+small qty, per-line unit profile switcher, line reorder/remove, discount bounds, `VERSION_CONFLICT` handling, phone redaction preservation), print-safe Detail modal (`@media print` resetting `translate`/`scale`/`position` and hiding sibling nodes), full status machine (`DRAFT ↔ SENT → ACCEPTED / DECLINED`), `Duplicate`, draft Recycle Bin delete, and `Convert to POS Sale`.
   - Reuses canonical `PageHeader`, `Button`, `Input` (`clearable`), `AppSelect`, `StatusBadge`, `Table`, and `Dialog` (`36px` controls, no `font-mono` on numeric amounts, no 48px override, EN/BN copy).
3. **Connected POS `sourceQuotationId` Conversion Handoff & Bidirectional Cross-Module Links (`src/integration/ConnectedPosWorkspace.tsx`, `src/integration/sales-writes.ts`, `src/integration/ConnectedSalesWorkspace.tsx`, `src/integration/ConnectedRecycleBinWorkspace.tsx`):**
   - `ConnectedPosWorkspace`: loads `conversion-preview` on `?quotation=:id`, resets cart/dates/overpayment cleanly per `identityKey`, displays conversion banner with `Use Current Prices`, `View Quotation`, and `Detach Quotation`, isolates imported lines (`fromQuotation`) from regular scan merges, highlights warnings (`PRICE_CHANGED`, `INSUFFICIENT_STOCK`, `UNIT_INVALID`, `PRODUCT_INACTIVE`, `PRODUCT_MISSING`, `PARTY_INACTIVE`, `PARTY_MISSING`), enforces explicit walk-in confirmation when party is `INACTIVE`/`MISSING`, blocks offline IndexedDB queueing during quotation conversion, shows signed `roundingDeltaMinor` / `discountClamped` cart metadata, submits `sourceQuotationId` atomically via `postConnectedSale`, and renders `sourceQuotationNumber` in the POS receipt.
   - `sales-writes.ts`: sends nullable `sourceQuotationId` and trims whitespace `displayName` values on `POST /api/v1/sales`.
   - `ConnectedSalesWorkspace`: displays clickable `sourceQuotationNumber` link to `/app/quotations?quote=:id` and informs voiding cashiers that converted quotations remain terminal `CONVERTED` (A3).
   - `ConnectedRecycleBinWorkspace`: adds `'QUOTATION'` category filtering and routes restored quotations via `/app/quotations?quote=<id>`.
4. **Backend Redacted Phone Revision Preservation (`worker/src/domain/quotationValidation.ts`, `worker/src/tenant/quotationStore.ts`):**
   - Added `customerPhoneProvided` flag in `quotationValidation.ts` so `updateQuotationTx` preserves `existing.customer_phone` when revised by a user without `party.customer.view` who omits `customerPhone`, while still allowing authorized users to explicitly clear `customerPhone: null`.
5. **CI Workflow & E2E Runner (`package.json`, `.github/workflows/cloudflare-worker-ci.yml`, `scripts/phase7a2-connected-quotations-e2e.cjs`):**
   - Registered `npm run test:e2e:phase7a2` and added Playwright + `phase7a2` E2E verification step to Cloudflare Worker CI.

---

## 2. Business Rule / Scenario → Test Coverage Matrix

| Business Rule / Scenario | Test File & Case | Observed Result |
|---|---|---|
| Module registry flips `quotations` `'live'` while keeping `vendors` `'pending'`, plus connected shell routing | `tests/phase7a2ConnectedQuotations.test.ts` + updated `phase1b`, `phase4d`, `phase5c`, `phase5d` registry unit tests | PASS (`1,973 / 1,973` unit suite pass) |
| RBAC helper gates (`sale.invoice.view`, `sale.invoice.create`, `party.customer.view`, `catalog.product.view`), zero `roleName === 'owner'` | `tests/phase7a2ConnectedQuotations.test.ts` (RBAC + UI contract invariant tests) | PASS |
| Strict runtime decoders + fail-closed checks (non-ULID `createdById`, duplicate preview `lineId`, `netAmountMinor` mismatch, extra keys, date bounds) | `tests/phase7a2ConnectedQuotations.test.ts` & `worker/test/phase7a1Quotations.test.ts` | PASS |
| BigInt compound line math (`computeQuotationLinePreview`), `!unitValid` base-unit price mapping (`12_000` without double divide), negative `roundingDeltaMinor` discount clamping (`discountClamped`), `customerPhone` omission vs `null`, whitespace `displayName` trim | `tests/phase7a2ConnectedQuotations.test.ts` | PASS |
| Redacted phone preservation on unauthorized revision (`!party.customer.view`) vs explicit owner `customerPhone: null` clear, plus live strict decoder validation across redacted/blocked responses | `worker/test/phase7a1Quotations.test.ts` (`decodedSentList`, `decodedBlockedPreview`, `decodedPrevBlocked`, `decodedSplitPreview`, walk-in phone test) | PASS (`122 / 122` Worker Vitest tests) |
| Live `wrangler dev` E2E Scenario 1: Owner login, customer combobox selection (`Rahim Traders`), product clear button & Quick Add entry visibility, Bangla keyboard (`ArrowDown`+`Enter`) + focus advance to qty, multi-unit `Box7A2 + Pcs` compound quotation + Bangla note | `scripts/phase7a2-connected-quotations-e2e.cjs` (Scenario 1) | PASS |
| Live `wrangler dev` E2E Scenario 2: Revise draft note, status transitions `DRAFT → SENT → DRAFT → SENT → ACCEPTED`, convert CTA gated by `ACCEPTED` | `scripts/phase7a2-connected-quotations-e2e.cjs` (Scenario 2) | PASS |
| Live `wrangler dev` E2E Scenario 3: `PRICE_CHANGED` drift detection, `Detach Quotation` param removal, 1-click `Use current` override (`250 → 280`, total `2,100 → 2,160`), Bank split payment, atomic POS conversion (`INV-*`), bidirectional link `/app/sales` ↔ `/app/quotations` | `scripts/phase7a2-connected-quotations-e2e.cjs` (Scenario 3) | PASS |
| Live `wrangler dev` E2E Scenario 4: Voiding converted POS invoice displays `CONVERTED` notice, leaves quotation terminal `CONVERTED`, `Duplicate` creates `QT-000002` `Draft` | `scripts/phase7a2-connected-quotations-e2e.cjs` (Scenario 4) | PASS |
| Live `wrangler dev` E2E Scenario 5: Draft Recycle Bin delete → restore → `Open` deep-link (`/app/quotations?quote=...`) | `scripts/phase7a2-connected-quotations-e2e.cjs` (Scenario 5) | PASS |
| Live `wrangler dev` E2E Scenario 6: Global Search finds `QT-000001` and opens Detail modal | `scripts/phase7a2-connected-quotations-e2e.cjs` (Scenario 6) | PASS |
| Live `wrangler dev` E2E Scenario 7: `390×844` zero horizontal overflow across `/app/quotations`, open Editor Dialog (including Quick Add Product submission `Measuring Tape 7A2`), open Detail Dialog + `@media print` computed style verification (`#root` hidden, `position: static`, `translate/scale: none`, `top <= 40`), open POS conversion banner/cart, and `ACCEPTED → DRAFT → SENT → DECLINED` | `scripts/phase7a2-connected-quotations-e2e.cjs` (Scenario 7) | PASS |
| Live `wrangler dev` E2E Scenario 8: Viewer (`sale.invoice.view` only) sees read-only list/detail without New/Revise/Delete/Convert; Storekeeper sees denied state | `scripts/phase7a2-connected-quotations-e2e.cjs` (Scenario 8) | PASS |
| Regression E2E suites for POS/Sales and Recycle Bin/Offline Sync | `npm run test:e2e:phase5c`, `npm run test:e2e:phase8c2` | PASS |

---

## 3. Executed Verification Commands & Exit Codes

| Command | Exit Code | Scope & Actual Result Summary |
|---|---|---|
| `node scripts/sync-design-guide.cjs --check` | `0` | Verified guide v2.2: 32 chapters, 434 component files, 206 Lucide imports, 59 colors per theme (post-final-edit) |
| `npx tsc --noEmit` | `0` | 0 TypeScript errors across frontend & integration modules (post-final-edit) |
| `npm run typecheck:worker` | `0` | 0 TypeScript errors across `worker/` (post-final-edit) |
| `npm run lint` | `0` | 0 ESLint errors repo-wide (post-final-edit) |
| `npx eslint --max-warnings 0 src/integration/ConnectedQuotationsWorkspace.tsx src/integration/quotations.ts src/integration/sales-writes.ts src/integration/ConnectedPosWorkspace.tsx src/integration/ConnectedSalesWorkspace.tsx src/integration/ConnectedRecycleBinWorkspace.tsx src/integration/ConnectedAppShell.tsx src/integration/moduleRegistry.ts tests/phase7a2ConnectedQuotations.test.ts` | `0` | 0 errors and 0 warnings across all Phase 7A-2 `.ts`/`.tsx` files (post-final-edit) |
| `npm run check:ui-contract` | `0` | Design guide check, UI contract guard, 3/3 `uiDesignContractGuard`, 3/3 `workflowActionSizing`, focus contract, ERP control audit (`Quotations`: `0` UI flags) (post-final-edit) |
| `npm test` | `0` | **1,973 / 1,973** unit & contract tests passed (`fail 0`, `skipped 0`, `cancelled 0`) (post-final-edit) |
| `npm run build` | `0` | Production Vite SPA built cleanly (`dist/`) (post-final-edit) |
| `npm run test:e2e:phase7a2` | `0` | All 8 Connected Quotations + POS Conversion Handoff E2E scenarios passed under `wrangler dev` + Chromium (post-final-edit) |
| `npx wrangler deploy --dry-run --outdir /tmp/hisabiq-cf-dryrun` | `0` | Read `208` asset files from `dist`; `Total Upload: 1352.51 KiB / gzip: 235.95 KiB`; bindings `TENANT`, `CONTROL_DB`, `MEDIA`, `ASSETS` verified (post-final-edit) |
| `npm run test:worker:coverage` | `0` | **17 / 17** test files, **122 / 122** Workers-runtime tests passed (run with identical `worker/**`, `quotations.ts`, and `phase7a1Quotations.test.ts` head) |
| `npm run test:e2e:phase1b` | `0` | Connected App Shell regression E2E passed (pending-module check updated from `/#/app/quotations` to `/#/app/vendors` per A5) |
| `npm run test:e2e:phase5c` | `0` | Connected POS & Sales regression E2E passed (POS & Sales code identical at final head) |
| `npm run test:e2e:phase6b` | `0` | Connected Expenses, Dashboard, Daybook, Audit Ledger & Global Search regression E2E passed |
| `npm run test:e2e:phase8c2` | `0` | Connected Recycle Bin & Offline Sync regression E2E passed (Recycle Bin & Offline Sync code identical at final head) |

---

## 4. D20 Istanbul Coverage Summary (`npm run test:worker:coverage`)

| Metric | Actual | D20 Minimum Floor | Status |
|---|---|---|---|
| **Statements** | **95.58%** (`12955 / 13553`) | `≥ 90%` | PASS |
| **Branches** | **86.15%** (`7627 / 8853`) | `≥ 85%` | PASS |
| **Functions** | **98.54%** (`1631 / 1655`) | `≥ 95%` | PASS |
| **Lines** | **96.20%** (`12533 / 13027`) | `≥ 90%` | PASS |

Phase 7A Quotation Worker modules:
- `worker/src/domain/quotationValidation.ts`: **96.49% stmts / 95.09% branches / 100.00% funcs / 96.47% lines**
- `worker/src/quotations/routes.ts`: **97.19% stmts / 77.50% branches / 90.90% funcs / 99.03% lines**
- `worker/src/tenant/quotationStore.ts`: **98.25% stmts / 90.49% branches / 100.00% funcs / 98.18% lines**

---

## 5. Independent Adversarial Review & Closing Verifier Log

- **Post-E2E Adversarial Code Review (`f49cf69d5e86b366b5cae7938784fe63`):** Surfaced **0 P0**, **5 P1**, **4 P2**, and **4 P3** findings, all remediated:
  - Fixed `!unitValid` 6× price division (`src/integration/quotations.ts`), negative `roundingDeltaMinor` discount clamp (`discountClamped`), and redacted walk-in phone preservation (`quotationValidation.ts`, `quotationStore.ts`, `quotations.ts`, `ConnectedQuotationsWorkspace.tsx`).
  - Fixed POS conversion party guards (`PARTY_INACTIVE` / `PARTY_MISSING` walk-in confirmation + `UNIT_INVALID` highlight), stale `businessDate`/`dueDate`/`overpaymentMode`/`identityKey` resets, `fromQuotation` scan merge isolation, and offline sync queueing block (`ConnectedPosWorkspace.tsx`).
  - Upgraded quotation editor to searchable live customer combobox, clearable product combobox with IME guard & focus-advance race fix, inline Quick Add Product (`createRichProduct`), blank price rejection, `VERSION_CONFLICT` list refresh, `'Accepted'` KPI alignment, `scrollRegionLabel` on all 3 tables, and strict `worker/test/phase7a1Quotations.test.ts` live decoder checks.
- **Closing Verifier (`6c372595c3a92078281ec5bdb4a7ca8b`):** Caught **1 P2** (`@media print` layout offset under `Dialog` WAAPI `translate`/`scale` and hidden `#root` flow height) plus **4 P3** polish items (`openQuickAddProduct` unit-load error visibility, clearing `productQuery` in `handleQuickAddSave`, clearing `customerQuery` on customer unlink, and end-to-end Quick Add + `@media print` computed style assertions in E2E). All remediated, re-verified via Playwright `wrangler dev`, and independently confirmed with final verdict **`VERDICT: CLEAR`**.
