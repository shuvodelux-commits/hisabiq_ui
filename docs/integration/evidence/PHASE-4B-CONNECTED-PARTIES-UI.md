# Phase 4B Evidence — Connected Parties & Ledgers UI (Customer Groups, Multi-Role Parties V2, Non-Cash Historical Openings, Role-Isolated Ledgers & Atomic CSV Import)

- **Issue:** [#700](https://github.com/shuvodelux-commits/hisabiq_ui/issues/700)
- **Branch:** `issue-700-phase4b-connected-parties-ui`
- **Base `main` SHA:** `2fd98a7` (Phase 4A merged via PR #697 + D20 exhaustive backend coverage gate merged via PR #699)
- **Workflow:** Gemini Neon `/super-build` (fail-closed preflight → isolated branch → TDD RED/GREEN → live `wrangler dev` + Playwright E2E → independent adversarial review + closing verification → Draft PR only)

---

## 1. Mandatory Step 2 `/super-build` Preflight Log (on `main` @ `2fd98a7`)

| Check | Command | Actual Output / Exit |
|---|---|---|
| Disk safety (`>= 23 GB` free) | `df -h /` | **84G free** (exit `0`) |
| Pinned `super-board` submodule | `git submodule status` | `d0b7d5a6850614ca809477c1af43d5d7da408726 vendor/super-board (v3.1.2-47-gd0b7d5a)` (exit `0`) |
| Host detector | `.claude/bin/super-board-host-neon.sh --config .claude/super-board/configs/hisabiq-ui-neon.json` | `gemini-neon` (exit `0`) |
| GitHub read probe | `python3 .claude/bin/super-board-github-read.py --check` | exit `0` |

---

## 2. Scope & UI Preservation Verification

- **Preview mode untouched:** `src/pages/Parties.tsx`, `src/store/erpDemoStore.ts`, and all preview party/ledger fixtures were **not modified** and are never imported by connected workspace modules.
- **Shared HisabIQ design authority reused:** `PageHeader`, `Button`, `Input`, `AppSelect`, `Dialog`, `StatusBadge`, `Table` (`data-erp-table` + `data-table-helper`), `useUiCopy`, `taka` (`src/utils/currency.ts`), 36px standard controls (`--erp-control-height`), zero `font-mono` on numbers, and Products table typography (`13px` data / `12px` headings / `11px` helpers & badges).
- **Files added / updated:**
  - `src/integration/http.ts` — Added strict fail-closed allowlists & body/bounds validators for `PATCH /api/v2/parties/:id/profile`, `POST|PATCH /api/v2/parties/:id/opening`, and `POST /api/v2/parties/import`; extended HTTP `204` fail-closed receipt guard to all 7 Party V2 path matchers.
  - `src/integration/party-writes.ts` — Typed same-origin write adapters with 12s/30s `AbortController` timeouts (`listCustomerGroups`, `createCustomerGroup`, `renameCustomerGroup`, `deleteCustomerGroup`, `editTradingPartyProfileV2`, `createHistoricalPartyOpening`, `correctHistoricalPartyOpening`, `importTradingPartiesBatch`), RFC-4180 CSV parser (`parsePartiesCsv`) rejecting invalid `openingRole` without silent coercion, exact integer poisha (`×100`, capped at `900_000_000_000`) & Bangla digit helpers, and RBAC helpers (`allowedTradingRolesFromPermissions`, `canViewTradingRole`, `canManageTradingRole`, `hasAnyPartiesAccess`).
  - `src/integration/ConnectedPartiesWorkspace.tsx` — Live master-detail Parties & Ledgers workspace with role-scoped tabs (`CUSTOMER`, `SUPPLIER`, `VENDOR`), role-isolated KPI summary strip, debounced search/status/group/sort filters, keyboard-accessible directory rows (`tabIndex`, `aria-selected`, `Enter`/`Space`), epoch + `AbortController` pagination/refresh race guards, explicit `WITHHELD` private profile & global history notices, non-cash historical opening card, date-range filtered role-isolated ledger with explicit direction on opening/running/closing balances, identity-wide RBAC action gating, non-CUSTOMER Edit Profile data-loss protection, and manage-only write-only view notice.
  - `src/integration/ConnectedCustomerGroupsDialog.tsx` — Customer Groups CRUD with inline CAS `expectedVersion` rename, delete, and close/unmount `AbortController` + busy-state reset.
  - `src/integration/ConnectedPartyFormDialog.tsx` — Party V2 Create (payload-bound ULID `Idempotency-Key`), Quick Edit Name/Phone (`PATCH /api/v2/parties/:id`), and Full Profile Edit (`PATCH /api/v2/parties/:id/profile`) honoring `setup.fields`, `setup.features`, `WITHHELD` guard, and non-CUSTOMER Customer-field preservation guard.
  - `src/integration/ConnectedPartyOpeningDialog.tsx` — Non-cash historical opening create (payload-bound ULID `Idempotency-Key`) and source-linked CAS correction (`expectedVersion` + `reason`).
  - `src/integration/ConnectedPartyImportDialog.tsx` — Atomic CSV upload/paste batch import modal with role-aware sample CSVs (`CUSTOMER`, `CUSTOMER` without groups, `SUPPLIER`, `VENDOR`), validation error list, preview table, and server receipt summary.
  - `src/integration/ConnectedAppShell.tsx`, `src/integration/moduleRegistry.ts`, `src/integration/usePermissions.ts` — Activated `/app/parties` as `live`, added `party.*.manage` to `CONNECTED_NAV_PERMISSION_MAP.parties`, and added Dashboard quick **Parties & Ledgers** button gated on `hasAnyPartiesAccess`.
  - `docs/ui/design-system.json` — Synced generated inventory via `node scripts/sync-design-guide.cjs`.
  - `.github/workflows/cloudflare-worker-ci.yml`, `package.json`, `tests/phase4bConnectedParties.test.ts`, `scripts/phase4b-connected-parties-ledgers-e2e.cjs`.

---

## 3. Business Scenario → Test Case → Actual Result Matrix

| Scenario | Test File / Case | Actual Result |
|---|---|---|
| Exact integer poisha (`×100`) & Bangla digit parsing + backend `900_000_000_000` money cap | `tests/phase4bConnectedParties.test.ts` | **PASS** |
| RBAC role tab filtering (`view` + `manage`), `vendorsEnabled` toggle, and nav map inclusion | `tests/phase4bConnectedParties.test.ts`, `tests/phase1bConnectedAppShell.test.ts` | **PASS** |
| RFC-4180 CSV parser: multi-role rows, Bangla digits, quoted fields, opening balances, invalid `openingRole` rejection without coercion | `tests/phase4bConnectedParties.test.ts` | **PASS** |
| Strict same-origin HTTP allowlists, HTTP `204` fail-closed on `/profile`, `/opening`, `/import`, `MAX_SAFE_INTEGER` & non-customer field rejections before `fetch` | `tests/phase4bConnectedParties.test.ts`, `tests/integrationHttp.test.ts` | **PASS** |
| Module registry marks `/app/parties` `live` | `tests/phase4bConnectedParties.test.ts` | **PASS** |
| Fresh connected signup → live `/app/parties` mounts with zero preview fixtures (`Rahim Textiles` absent) | `scripts/phase4b-connected-parties-ledgers-e2e.cjs` | **PASS** |
| Customer Groups CRUD: create (`Wholesale Tier`), CAS rename (`Wholesale Gold`), create + delete (`Temp Tier`) | `scripts/phase4b-connected-parties-ledgers-e2e.cjs` | **PASS** |
| Multi-role `CUSTOMER` + `SUPPLIER` create + Customer-tab Full `Edit Profile` (`৳50,000 → ৳60,000`, group preserved) | `scripts/phase4b-connected-parties-ledgers-e2e.cjs` | **PASS** |
| Non-cash historical opening (`৳15,000` Receivable, no cash session) → `OPN-000001` in card & ledger | `scripts/phase4b-connected-parties-ledgers-e2e.cjs` | **PASS** |
| Source-linked opening correction (`৳18,500`, `v2`, audit reason) → 3 ledger rows + date-range `Opening: ৳18,500 (Receivable)` carry-forward | `scripts/phase4b-connected-parties-ledgers-e2e.cjs` | **PASS** |
| Strict cross-role balance isolation + P0-1 guard: `SUPPLIER` tab shows isolated `৳0` balance, 0 ledger rows, and hides `Edit Profile` on multi-role Customer party | `scripts/phase4b-connected-parties-ledgers-e2e.cjs` | **PASS** |
| Atomic CSV batch import (`Nadia Traders` + `Hasan Mart` + groups + opening), quick Name/Phone edit, and Inactive/Active opening guard | `scripts/phase4b-connected-parties-ledgers-e2e.cjs` | **PASS** |
| Second-browser Cashier RBAC (`party.customer.view` ONLY): Customer tab only, zero write controls, `profile.state === 'WITHHELD'` (private address never in DOM), and `390×844` mobile zero horizontal overflow | `scripts/phase4b-connected-parties-ledgers-e2e.cjs` | **PASS** |

---

## 4. Independent Adversarial Review Closure

- **Round 1 (`research` subagent `c8342012`):** Identified **1 P0** (silent wipe of `customerGroupId`/`creditLimitMinor` if editing a multi-role Customer's full profile from Supplier/Vendor tab), **5 P1** (missing HTTP `204` fail-closed guard on `/profile`, `/opening`, `/import`; CSV silent `openingRole` coercion; cross-role/party-switch stale state flashes & pagination/refresh race guards; ledger period Opening Balance missing direction; manage-only custom role firing `403` GETs), and **5 P2** findings (body/boundary validation & timeouts; Vendor/no-groups sample CSV; keyboard-accessible rows / 11px `System` badge / deleted `groupFilter` reset / identity-wide RBAC; payload-bound `Idempotency-Key` rotation & dialog abort; unit & E2E coverage expansion).
- **Round 2 closing verification (`research` subagent `e8677cc2`):** Verified all 11 findings fixed and caught 2 new P1 regressions introduced by the fixes (`handleSelectRole` missing active-tab no-op guard; `ConnectedCustomerGroupsDialog` close-abort leaving `creating`/`busyId` wedged) plus 1 minor KPI subtitle polish. Both P1 regressions and the polish were fixed immediately and re-verified by `e8677cc2` → **CLEAR (0 P0 / 0 P1 / 0 P2)**.

---

## 5. Exact Final Verification Commands & Exit Codes

| Gate | Command | Result |
|---|---|---|
| Frontend TypeScript | `npx tsc --noEmit` | exit `0` |
| Worker TypeScript | `npm run typecheck:worker` | exit `0` |
| ESLint | `npm run lint` | exit `0` (0 errors) |
| UI Design Contract + Guide Sync + Input Focus + Controls Audit | `npm run check:ui-contract` | exit `0` |
| Worker `workerd` Runtime Suite + D20 Coverage Gate | `npm run test:worker:coverage` | exit `0` (**66/66** pass; **94.85%** stmts, **85.72%** branches, **97.72%** funcs, **95.45%** lines) |
| Frontend & Integration Contract Suite | `npm test` | exit `0` (**1,912/1,912** pass, 0 fail, 0 skipped) |
| Phase 4B Connected Live Wrangler Dev Playwright E2E | `npm run test:e2e:phase4b` | exit `0` |
| Production SPA Build | `npm run build` | exit `0` |
| Cloudflare Worker Bundle Dry-Run | `npx wrangler deploy --dry-run --outdir /tmp/hisabiq-phase4b-dryrun` | exit `0` (480.71 KiB / gzip 87.27 KiB) |
