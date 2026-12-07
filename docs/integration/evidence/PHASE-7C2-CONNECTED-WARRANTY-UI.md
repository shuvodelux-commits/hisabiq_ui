# Phase 7C-2 (MOD-013) — Connected Warranty Claims UI, Serial Lifecycle Wiring & Wrangler Dev E2E Evidence

- **Issue:** `#737`
- **Branch:** `issue-737-phase7c2-warranty-serials-ui`
- **Base `main` SHA:** `28e5522ecddc17ec3c4f50aa23799a02ff5d36f8`
- **Governance:** D19 (Cloudflare Workers + per-business SQLite `TenantDO` + shared Control D1 + R2), D20 (Exhaustive Testing + Istanbul Coverage Floor `90/85/95/90`), Gemini Neon `/super-build` (`vendor/super-board @ d0b7d5a6850614ca809477c1af43d5d7da408726`, Draft PR only), UI Design & Control Size (`36px`/`48px`), Table Typography (`13/12/11px`), and Impeccable review contracts
- **Super Build Preflight:** `df -h /` = `83G` free (`≥ 23 GB`), clean isolated branch atop `origin/main`
- **Explicit Exclusions & Untouched Scope:**
  - **Vendors (`MOD-011`)** (`vendors: 'pending'`, `'vendors-v2': 'pending'`) and **Reports** (`reports: 'pending'`) remain untouched and excluded until remaining ERP modules complete.
  - Preview fixture UI [Warranty.tsx](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/src/pages/Warranty.tsx) remains intact; connected modules import zero preview/mock stores.
  - Phase 7C-1 Worker runtime code (`worker/src/**`) was preserved unchanged (`0` diffs under `worker/src/**`).

---

## 1. Delivered Capabilities

1. **Pure Typed Warranty & Serial Client + Fail-Closed Decoders ([warranty.ts](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/src/integration/warranty.ts)):**
   - Implemented client transport methods (`recordPurchaseSerials`, `readPurchaseSerialProgress`, `readAvailableProductSerials`, `lookupWarrantyCandidates`, `listWarrantyClaims`, `readWarrantyClaimDetail`, `createWarrantyClaim`, `moveWarrantyClaim`) matching `worker/src/warranty/routes.ts` 1:1.
   - Implemented strict fail-closed exact-key decoders (`decodeRecordPurchaseSerialsEnvelope`, `decodePurchaseSerialProgressEnvelope`, `decodeAvailableSerialsEnvelope`, `decodeWarrantyLookupEnvelope`, `decodeWarrantyClaimList`, `decodeWarrantyClaimDetailEnvelope`).
   - Added RBAC predicates (`canViewWarranty`, `canManageWarranty`, `canRefundWarranty`, `canViewWarrantyCosts`, `canViewCustomerPhone`, `canViewSerialProgress`, `canRecordSerials`, `canViewAvailableSerials`) and `parseSerialBatchText` / `findDuplicateSerials` NFC-aware helpers.
   - Exported and executed all 6 decoders directly against live Workers-runtime API responses in [liveFrontendDecoders.mjs](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/worker/test/liveFrontendDecoders.mjs), [liveFrontendDecoders.d.mts](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/worker/test/liveFrontendDecoders.d.mts), and [phase7c1WarrantySerials.test.ts](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/worker/test/phase7c1WarrantySerials.test.ts).
2. **Serial Lifecycle Wiring Across Purchases, POS, and Returns:**
   - **Write Contracts ([purchase-writes.ts](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/src/integration/purchase-writes.ts), [sales-writes.ts](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/src/integration/sales-writes.ts)):** Added strict client validation and transmission for `serials` (1..500 unique NFC strings) on `PostPurchaseLineInput` and `serialUnitIds` (1..200 unique ULIDs) on `PostPurchaseReturnLineInput`, `PostSaleLineInput`, and `PostSalesReturnLineInput`.
   - **Purchase Editor ([ConnectedPurchaseEditorWorkspace.tsx](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/src/integration/ConnectedPurchaseEditorWorkspace.tsx)):** Inline comma/newline serial entry (`data-purchase-line-serials`), draft save/resume persistence, case-insensitive duplicate & whole-base-qty checks, and live `recorded / baseQty` count indicator.
   - **Purchases Workspace ([ConnectedPurchasesWorkspace.tsx](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/src/integration/ConnectedPurchasesWorkspace.tsx)):** Added `Serials` progress button (`data-purchase-open-serials`) opening the Serial Progress & Recording Dialog (`data-purchase-serials-dialog`, incremental `POST /api/v1/serials`), plus lot-scoped `AVAILABLE` serial toggle buttons (`data-purchase-return-serial`) synced with return quantity and `Max` in Purchase Returns.
   - **POS Workspace ([ConnectedPosWorkspace.tsx](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/src/integration/ConnectedPosWorkspace.tsx)):** Added `tracksSerial`, `serialUnitIds`, and `serialLabels` to `PosCartLine` (initialized across catalog loads, quotation conversion, and draft resume), `Select Serials` button (`data-pos-pick-serials`) opening the searchable Available Serials Picker Dialog (`data-pos-serial-picker-dialog`), exact base-unit serial count & cross-line uniqueness validation, and explicit online enforcement blocking serialized sales from offline IndexedDB queueing.
   - **Sales Workspace ([ConnectedSalesWorkspace.tsx](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/src/integration/ConnectedSalesWorkspace.tsx)):** Displayed `SN:` serial allocations per invoice line, added `"Warranty Claim"` deep-link button (`data-sales-open-warranty`) routing to `/app/warranty?invoice=...`, and added returnable-serial chips (`data-sales-return-serial`) synced with return qty and `Max` in Sales Returns.
3. **Connected Warranty Workspace & App Shell Promotion ([ConnectedWarrantyWorkspace.tsx](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/src/integration/ConnectedWarrantyWorkspace.tsx), [moduleRegistry.ts](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/src/integration/moduleRegistry.ts), [ConnectedAppShell.tsx](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/src/integration/ConnectedAppShell.tsx)):**
   - Full connected workspace (`data-connected-warranty`): 4 KPI summary cards, 4 synchronized tabs (`open`, `supplier`, `history`, `all`), search/status/date filters, cursor pagination (`Load More`), CSV export, print summary, `<Table data-erp-table="" scrollRegionLabel={wl('Warranty cases')}>`, and `48px` terminal CTAs (`data-erp-workflow-action="complete"`) on Receive and Settle.
   - End-to-end 4-stage Warranty workflows: `?invoice=` (manager Receive modal auto-lookup vs read-only Viewer table filter) & `?claim=` deep links, live `/lookup` matching sold serials & non-serial invoice lines, optional Receive loaner attach, Claim Detail + immutable timeline with RBAC-gated `customerPhone`, `Customer` party link, and `replacementCostMinor`, Send to Supplier, Loaner `ISSUE`/`RETURN`, Settle (`REPAIR`, `REPLACE` with FIFO / loaner-convert / non-serialized FIFO note, `REFUND` with AR/credit & walk-in guard, optional supplier `recoveryMinor`, MOD-005 cash session check), Reject (with active-loaner auto-return notice), and `409 VERSION_CONFLICT` recovery guarded by tenant identity.
   - Flipped `warranty` to `status: 'live'` (`targetPhase: 'Phase 7C'`) in `moduleRegistry.ts` while leaving `vendors`, `'vendors-v2'`, and `reports` `'pending'`. Updated CI in [cloudflare-worker-ci.yml](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/.github/workflows/cloudflare-worker-ci.yml) and [package.json](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/package.json).

---

## 2. Business Rule & Scenario → Test Coverage Matrix

| Business Rule / Scenario | Test File & Case | Actual Result |
|---|---|---|
| NFC/Unicode serial batch normalization (`parseSerialBatchText`) & case-insensitive duplicate finder (`findDuplicateSerials`) | `tests/phase7c2WarrantyClient.test.ts` — Test 1 | PASS |
| All 6 fail-closed warranty/serial decoders accept canonical/redacted server payloads and reject drifted/missing/extra keys | `tests/phase7c2WarrantyClient.test.ts` — Test 2 | PASS |
| All 6 decoders verified verbatim against live Workers-runtime API responses (serial record, progress, available, lookup, claim list, detail) | `worker/test/phase7c1WarrantySerials.test.ts` — Test 5 + `worker/test/liveFrontendDecoders.mjs` | PASS |
| Warranty client validation bounds, wire request paths/methods, `Idempotency-Key` transmission & error guards | `tests/phase7c2WarrantyClient.test.ts` — Test 3 | PASS |
| `purchase-writes.ts` & `sales-writes.ts` serial string/ULID validation, duplicate rejection, and wire serialization | `tests/phase7c2WarrantyClient.test.ts` — Test 4 | PASS |
| Warranty RBAC predicates, live `warranty` vs pending `vendors`/`reports` registry checks, and preview-fixture isolation | `tests/phase7c2WarrantyClient.test.ts` — Test 5 & `tests/phase1bConnectedAppShell.test.ts` | PASS |
| Purchase Editor inline serial entry (`2 / 6` recorded on `PUR-000001`) against Wrangler Dev + TenantDO | `scripts/phase7c2-connected-warranty-e2e.cjs` — Scenario 1 | PASS |
| Purchases Detail Serial Progress dialog recording remaining 4 serials (`Recorded 6 / 6`) incrementally | `scripts/phase7c2-connected-warranty-e2e.cjs` — Scenario 2 | PASS |
| Lot-scoped Purchase Return selecting serial `SN-7C2-006` (`PR-000001` & server status -> `RETURNED`) | `scripts/phase7c2-connected-warranty-e2e.cjs` — Scenario 3 | PASS |
| POS Available Serial Picker selecting `SN-7C2-001/002/003` + non-serial `Stabilizer` (`INV-000001`) | `scripts/phase7c2-connected-warranty-e2e.cjs` — Scenario 4 | PASS |
| Sales Invoice Detail `SN:` allocations, serialized Sales Return restoring `SN-7C2-003` (`SR-000001`), and `Warranty Claim` deep link | `scripts/phase7c2-connected-warranty-e2e.cjs` — Scenario 5 | PASS |
| Warranty Claim `WRN-000001`: `Receive` (with loaner `SN-7C2-004` + 48px CTA) → `Send to supplier` → `Settle REPLACE` (convert loaner + Supplier Recovery + cost display + 48px CTA) | `scripts/phase7c2-connected-warranty-e2e.cjs` — Scenario 6 | PASS |
| `WRN-000002` (Loaner `ISSUE`/`RETURN` + split `REFUND`/credit), `WRN-000003` (Non-serialized line lookup), reload persistence & `390x844` zero horizontal overflow | `scripts/phase7c2-connected-warranty-e2e.cjs` — Scenario 7 | PASS |
| Restricted Clerk RBAC (`customerPhone` + `replacementCostMinor` redacted, `Refund` hidden), Storekeeper `403` denied UI, and `REJECTED` flow preserving available stock | `scripts/phase7c2-connected-warranty-e2e.cjs` — Scenario 8 | PASS |
| Touched-module Playwright regressions across POS/Sales, Purchases/Returns, and Quotations | `scripts/phase5c-connected-pos-sales-e2e.cjs` (`9/9`), `scripts/phase5d-connected-purchases-e2e.cjs` (`10/10`), `scripts/phase7a2-connected-quotations-e2e.cjs` (`8/8`) | PASS |

---

## 3. Executed Verification Commands & Exit Codes

All commands below were executed cleanly **after the final code edit**:

| Command | Exit Code | Result Summary |
|---|---|---|
| `node_modules/.bin/tsc --noEmit` | `0` | 0 TypeScript errors across root app & integration modules |
| `npm run lint` | `0` | 0 ESLint errors (1236 pre-existing warnings outside Phase 7C-2) |
| `npx eslint --max-warnings 0 ...` (all 11 Phase 7C-2 modified/new TS/TSX files) | `0` | 0 errors, 0 warnings across all touched Phase 7C-2 files |
| `npm run check:ui-contract` | `0` | Verified guide v2.2 (`32` chapters, `435` files, `206` Lucide imports); UI contract guard (`3/3`), workflow action sizing (`3/3`), ERP 36px focus contract PASS; `Warranty` control inventory = `0` flags |
| `npm test` | `0` | `1986 / 1986` Node unit & contract tests passed (`fail 0`, `cancelled 0`, `skipped 0`) across `3` suites |
| `node scripts/ui-refine-gemini-verify.cjs` (with `/app/warranty` + `ConnectedWarrantyWorkspace.tsx`) & `--self-test` & `ui-refine-chatgpt-shots.cjs --self-test` & `super-board-skill-map-check.sh --skip-engine-probe` | `0` | Declared route/scope verified; `10` Gemini & `20` screenshot routes verified; `skill-map-check: PASS (host=gemini-neon, skills=11, hooks=6, workflows=2, critic=impeccable, engine-probe=skipped)` |
| `sh .agents/skills/impeccable/scripts/impeccable detect --json src/integration/ConnectedWarrantyWorkspace.tsx` | `0` | `[]` (0 Impeccable findings) |
| `npm run typecheck:worker && npm run test:worker:coverage` | `0` | 0 Worker TS errors; **18 / 18** test files, **127 / 127** Workers-runtime tests passed (`test/phase7c1WarrantySerials.test.ts`: **5 / 5** passed) |
| `npm run build && npx wrangler deploy --dry-run --outdir /tmp/hisabiq-cf-dryrun && rm -rf /tmp/hisabiq-cf-dryrun` | `0` | Vite production bundle built (`212` assets); Wrangler dry-run `Total Upload: 1489.38 KiB / gzip: 260.30 KiB` |
| `npm run test:e2e:phase7c2` | `0` | `[phase7c2-e2e] ALL 8 CONNECTED WARRANTY & SERIAL LIFECYCLE E2E SCENARIOS PASSED!` |
| `npm run test:e2e:phase5c && npm run test:e2e:phase5d && npm run test:e2e:phase7a2` | `0` | `[phase5c-e2e]` **9/9**, `[phase5d-e2e]` **10/10** (`0 console/page/5xx errors`), `[phase7a2-e2e]` **8/8** PASSED |

---

## 4. D20 Istanbul Coverage Summary (`npm run test:worker:coverage`)

| Metric | Actual | D20 Minimum Floor | Status |
|---|---|---|---|
| **Statements** | **95.4%** (`14083 / 14762`) | `≥ 90%` | PASS |
| **Branches** | **86.31%** (`8472 / 9815`) | `≥ 85%` | PASS |
| **Functions** | **98.68%** (`1730 / 1753`) | `≥ 95%` | PASS |
| **Lines** | **95.98%** (`13627 / 14197`) | `≥ 90%` | PASS |

Phase 7C-1 Warranty & Serial Worker module coverage verified alongside live frontend decoder assertions:
- `worker/src/warranty/routes.ts`: **100% stmts / 71.42% branches / 100% funcs / 100% lines**
- `worker/src/domain/warrantyValidation.ts`: **90.57% stmts / 88.34% branches / 100% funcs / 90.74% lines**
- `worker/src/tenant/warrantyStore.ts`: **95.47% stmts / 89.88% branches / 100% funcs / 96.03% lines**

---

## 5. Independent Self-Review & Impeccable Audit Log

- **Closing Verifier Subagent Status:** The delegated `Phase 7C-2 Closing Verifier` (`37eb1143e04c16e5dc4eaabb386339ce`) terminated prior to emitting a final message due to an upstream quota limit (`generic::resource_exhausted: Individual quota reached`).
- **In-Session Diff Audit & Remediation:** Performed an exhaustive line-by-line review of the complete `origin/main` diff (`28e5522`), UI contracts, RBAC isolation, cross-tenant guards, and scope boundaries, catching and fixing **4 hardening items** before final verification:
  1. Updated the `?invoice=` deep-link effect in [ConnectedWarrantyWorkspace.tsx](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/src/integration/ConnectedWarrantyWorkspace.tsx) so read-only Viewers filter the warranty table to matching invoice claims and strip `?invoice=` cleanly rather than leaving the query param unhandled.
  2. Added an `identityRef.current !== expectedId` stale-tenant guard inside `refreshTargetAfterConflict` so a tenant switch during `409 VERSION_CONFLICT` recovery never mutates state for the newly active business.
  3. Passed `scrollRegionLabel={wl('Warranty cases')}` to `<Table data-erp-table="" ...>` for accessible horizontal overflow scrolling.
  4. Gated the Claim Detail footer `Customer` party link behind `canViewPhone` (`party.customer.view`) and added a clear FIFO stock helper message for non-serialized `REPLACE` settlements in the Settle Claim dialog instead of showing an empty serial picker.
- **Impeccable Detector:** `sh .agents/skills/impeccable/scripts/impeccable detect --json src/integration/ConnectedWarrantyWorkspace.tsx` returned `[]` (exit `0`), and `npm run check:ui-contract` reported `Warranty`: `0` flags.
