# Phase 7D-2 (MOD-014) — Connected Bank & MFS Reconciliation UI, Deep-Linking & Wrangler Dev E2E Evidence

- **Issue:** `#742`
- **Branch:** `issue-742-phase7d2-reconciliation-ui`
- **Base `main` SHA:** `40b4da93a00b0aebb3d6e01a2d586c3ad69b1b75`
- **Governance:** D19 (Cloudflare Workers + per-business SQLite `TenantDO` + shared Control D1 + R2), D20 (Exhaustive Verification), Gemini Neon `/super-build` (Draft PR only), UI Design & Control Size (`36px`/`48px`), Table Typography (`13/12/11px`)
- **Super Build Preflight:** `df -h /` = `83G` free (`≥ 23 GB`), clean isolated branch atop `origin/main`, `super-board-host-neon.sh` (`gemini-neon`), `super-board-github-read.py --check` (`0`)
- **Explicit Exclusions & Untouched Scope:**
  - **Vendors (`MOD-011`)** (`vendors: 'pending'`, `'vendors-v2': 'pending'`) and **Reports** (`reports: 'pending'`) remain untouched and excluded.
  - Preview fixture page [Reconciliation.tsx](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/src/pages/Reconciliation.tsx) remains untouched; connected modules import zero preview/mock stores.
  - Worker runtime code (`worker/src/**`) was preserved unchanged (`0` diffs under `worker/`).

---

## 1. Delivered Capabilities

1. **Pure Reconciliation Client Extensions & Helpers ([reconciliation.ts](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/src/integration/reconciliation.ts)):**
   - Added authenticated same-origin R2 statement download (`downloadReconciliationStatementFile`) with MIME allowlist (`text/csv`, `text/plain`, `application/pdf`), `Content-Disposition` filename decoding, 5 MB limit, and `X-Statement-Sha256` hex validation.
   - Added chunked base64 helper (`encodeBytesToBase64`), signed currency helpers (`parseSignedTakaToMinor`, `formatSignedMinorInput` supporting `-`, Unicode minus `−`, parentheses negatives, thousands commas, max bounds), authoritative ledger deep-link mapper (`resolveReconciliationSourceRoute` across all 9 `documentType` values), safe formula-escaping CSV export builder (`buildReconciliationExportCsv`, escaping leading `=`, `+`, `-`, `@`, `\t`, `\r`, and space-prefixed triggers), and account eligibility filter (`filterEligibleReconciliationAccounts` excluding `LOAN`).
2. **Connected Reconciliation Workspace & App Shell Promotion ([ConnectedReconciliationWorkspace.tsx](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/src/integration/ConnectedReconciliationWorkspace.tsx), [moduleRegistry.ts](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/src/integration/moduleRegistry.ts), [ConnectedAppShell.tsx](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/src/integration/ConnectedAppShell.tsx), [ConnectedFinanceWorkspace.tsx](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/src/integration/ConnectedFinanceWorkspace.tsx)):**
   - Implemented full bilingual connected workspace (`Start` for `ACTIVE` CASH/BANK/MFS accounts, CSV/TXT/honest-PDF `Upload & Confirm`, byte-exact R2 `Download`, safe formula-escaped `Export CSV`, 2-pane Statement vs In-Period ERP Ledger workbench, ranked deterministic suggestions, `Manual match`, `Outstanding`, `Statement-only`, `Ledger-only`, `Ignore`, `Remove match`, real ERP `Source` navigation shortcuts, `changedSinceCompletion`/`conflicts`/`blockers`/`reopenedAt` banners, `Complete` & `periods.reopen`-gated `Reopen` dialogs with `VERSION_CONFLICT` recovery and op-key rotation, `History` filters + cursor pagination, and responsive `overflow-x-auto` tables).
   - Hardened lifecycle & concurrency: `textRef`/`permSetRef`/`loadWorkspaceByIdRef`/`fetchHistoryRef` stability across silent token refreshes and History filtering, cross-account cleanup on `?accountId=`/`?account=` transitions, monotonic sequence + `AbortController` cancellation on workspace/history loads and all 8 mutation/download handlers, complete `identityKey` state/filter/error reset, retryable initial boot (`bootRetrySeq`), and background `GET` cancellation before confirm mutations.
   - Promoted `reconciliation` to `status: 'live', targetPhase: 'Phase 7D'` in `moduleRegistry.ts`, mounted `<ConnectedReconciliationWorkspace />` in `ConnectedAppShell.tsx`, and added per-account `Reconcile` deep-link buttons (`/app/reconciliation?accountId=...`) in `ConnectedFinanceWorkspace.tsx` for non-`LOAN` accounts.
3. **CI & Playwright Regression Wiring ([phase7d2-connected-reconciliation-e2e.cjs](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/scripts/phase7d2-connected-reconciliation-e2e.cjs), [package.json](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/package.json), [cloudflare-worker-ci.yml](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/.github/workflows/cloudflare-worker-ci.yml)):**
   - Added `test:e2e:phase7d2` script and wired Phase 7D-1/7D-2 unit tests and Wrangler Dev Playwright E2E into `.github/workflows/cloudflare-worker-ci.yml`.

---

## 2. Business Scenario → Test File & Case → Actual Result Matrix

| Business Rule / Scenario | Test File & Case | Actual Result |
|---|---|---|
| `downloadReconciliationStatementFile` header parsing, MIME/size/SHA/token/ULID/network/HTTP 403/404 validation | `tests/phase7d2ConnectedReconciliation.test.ts` — Test 1 | PASS |
| `encodeBytesToBase64`, `parseSignedTakaToMinor` & `formatSignedMinorInput` signed Taka/poisha rounding & limits | `tests/phase7d2ConnectedReconciliation.test.ts` — Test 2 | PASS |
| `resolveReconciliationSourceRoute` maps all 9 `documentType` values + fallback accurately | `tests/phase7d2ConnectedReconciliation.test.ts` — Test 3 | PASS |
| `buildReconciliationExportCsv` neutralizes `=`, `+`, `-`, `@`, bare leading `\t`/`\r`, and space-prefixed `\t`/`@` triggers & `filterEligibleReconciliationAccounts` enforces `LOAN` + RBAC exclusion | `tests/phase7d2ConnectedReconciliation.test.ts` — Test 4 | PASS |
| Connected shell registry & Phase 7D-1 validation contracts (`reconciliation` -> `'live'`) | `tests/phase1bConnectedAppShell.test.ts` (line 342) + `tests/phase7d1ReconciliationValidation.test.ts` (`13/13` combined with `tests/phase7d2ConnectedReconciliation.test.ts`) | PASS |
| Finance `Reconcile` button deep-link (`/app/reconciliation?accountId=...`) & Start `REC-000001` (`DBBL Current`) | `scripts/phase7d2-connected-reconciliation-e2e.cjs` — Scenario 1 | PASS |
| Upload UTF-8 BOM + Bangla + quoted multiline CSV, confirm auto-matches (`100` score), R2 byte-for-byte download (`assert.deepEqual`), & safe CSV export | `scripts/phase7d2-connected-reconciliation-e2e.cjs` — Scenario 2 | PASS |
| Blockers gating, Suggestion match (`-৳2,500`), `OUTSTANDING` (`INT-7D2-1`), `STATEMENT_ONLY` -> unmatch -> `IGNORED`, `Source` deep-link (`/app/expenses`), Complete w/ closing entry & reload persistence | `scripts/phase7d2-connected-reconciliation-e2e.cjs` — Scenario 3 | PASS |
| Post-completion ledger mutation (`+৳1,000`) -> `[data-recon-changed-banner]` (`ADDED`) & `periods.reopen` audit `Reopen` | `scripts/phase7d2-connected-reconciliation-e2e.cjs` — Scenario 4 | PASS |
| MFS `REC-000002` (`bKash Merchant`) + real `%PDF-1.4` honest `PDF_EXTRACTION_UNSUPPORTED` banner + manual line + `[data-manual-match-btn]` + Complete | `scripts/phase7d2-connected-reconciliation-e2e.cjs` — Scenario 5 | PASS |
| TopBar Global Search `REC-000001` deep-link switching active workspace cleanly | `scripts/phase7d2-connected-reconciliation-e2e.cjs` — Scenario 6 | PASS |
| History search/status/account filters stay on History tab while `?id=` is active, opening a row preserves active filters with zero `boot` re-runs (`moneyAccountsGetCount`) | `scripts/phase7d2-connected-reconciliation-e2e.cjs` — Scenario 6B | PASS |
| `?account=bKash%20Merchant` <-> `?id=` URL round-trips execute via secondary URL listener with zero `boot` re-runs + real `409 VERSION_CONFLICT` recovery & `operationId` rotation on Reopen | `scripts/phase7d2-connected-reconciliation-e2e.cjs` — Scenario 6C | PASS |
| `Load more` cursor pagination (`25` -> `>25` rows) & Mobile `390x844` `<= 1px` horizontal overflow across `Reconcile` & `History` tabs | `scripts/phase7d2-connected-reconciliation-e2e.cjs` — Scenario 7 | PASS |
| Multi-context RBAC isolation: `Bank Viewer` (`bank.account.view`) read-only + CASH excluded + API `403/404`; `Storekeeper` denied UI `[data-recon-no-access]`; `0` reconciliation/money API errors, `0` unexpected `403`s, `0` unexpected console/page/5xx errors | `scripts/phase7d2-connected-reconciliation-e2e.cjs` — Scenario 8 | PASS |

---

## 3. Executed Verification Commands & Exit Codes

All verification commands below were executed sequentially against the final application & test code:

| Command | Exit Code | Result Summary |
|---|---|---|
| `node scripts/sync-design-guide.cjs --check` | `0` | `Verified guide v2.2: 32 chapters, 436 component files, 206 Lucide imports, 59 colors per theme.` |
| `node --experimental-strip-types --test tests/phase7d2ConnectedReconciliation.test.ts tests/phase7d1ReconciliationValidation.test.ts tests/phase1bConnectedAppShell.test.ts` | `0` | `13 / 13` tests passed (`fail 0`, `cancelled 0`, `skipped 0`) |
| `node --check scripts/phase7d2-connected-reconciliation-e2e.cjs` | `0` | Syntax check passed cleanly |
| `npm run typecheck:worker` | `0` | 0 Worker TypeScript errors |
| `node_modules/.bin/tsc --noEmit` | `0` | 0 frontend/integration TypeScript errors |
| `npm run lint` | `0` | 0 ESLint errors across repository (`1236` pre-existing warnings outside Phase 7D-2) |
| `npx eslint --max-warnings 0 src/integration/reconciliation.ts src/integration/ConnectedReconciliationWorkspace.tsx src/integration/ConnectedAppShell.tsx src/integration/ConnectedFinanceWorkspace.tsx src/integration/moduleRegistry.ts tests/phase7d2ConnectedReconciliation.test.ts` | `0` | `0` errors, `0` warnings across all Phase 7D-2 TypeScript files |
| `npm run check:ui-contract` | `0` | UI contract guard (`3/3`), workflow action sizing (`3/3`), ERP shared 36px focus contract PASS; `436 TSX files`, `Flagged for visual review: 27` (unchanged) |
| `npm test` | `0` | `1994 / 1994` tests passed across `3` suites (`fail 0`, `cancelled 0`, `skipped 0`) |
| `npm run build` | `0` | Vite production bundle built cleanly (`ConnectedReconciliationWorkspace` chunk emitted) |
| `npm run test:e2e:phase7d2` | `0` | `[phase7d2-e2e] ALL PHASE 7D-2 CONNECTED RECONCILIATION E2E SCENARIOS PASSED.` (Scenarios 1–8 including 6B, 6C, 7 Load More, and 8 RBAC) |

---

## 4. Independent Adversarial Review & Closing Verification Log

- **Fresh Adversarial Review (`Phase 7D-2 Adversarial Reviewer`, `a94b912cc0266ab6a774299c93a7deac`):**
  Identified **6 findings (`3 × P1`, `3 × P2`, `0 × P0`)**, all fixed and re-verified:
  1. **`[P1]` Secondary URL `useEffect` depended on `fetchHistory` (and cross-account `?accountId=`/`?account=` transition left prior account workspace mounted):** Stored `fetchHistory` and `loadWorkspaceById` in refs so the secondary URL `useEffect` depends strictly on `[canView, identityKey, isAuth, paramAccountId, paramAccountName, paramId]`, and resolved `?accountId=`/`?account=` changes to fetch history + load/clear the matched account's active workspace. Verified by new E2E Scenarios 6B & 6C.
  2. **`[P1]` Boot `useEffect` depended on `permSet` & `applyLoadedWorkspace` identity (token refresh or URL changes re-ran boot):** Stored `permSet` in `permSetRef` so `boot` depends only on `[applyLoadedWorkspace, bootRetrySeq, canView, identityKey, isAuth]`, and subsequently stabilized `applyLoadedWorkspace` (`[]` deps via `searchParamsRef`/`setSearchParamsRef`) so `boot` never re-runs on URL changes.
  3. **`[P1]` Missing `AbortController`/sequence/identity-epoch guards across `loadWorkspaceById`, `fetchHistory`, unmount, and mutations/downloads + background `GET` race:** Added unmount & `identityKey` cancellation across `workspaceAbortRef`, `historyAbortRef`, and `inFlightMutationsRef`; monotonic `workspaceReqSeqRef`/`historyReqSeqRef` guards; `workspaceAbortRef.current?.abort()` + `workspaceReqSeqRef.current += 1` inside `handleConfirmStatement` & `applyLoadedWorkspace`; full `identityKey` state/filter/busy/error resets; and `AbortSignal` + `activeIdentityRef` guards in all 8 mutation/download handlers.
  4. **`[P2]` `escapeSafeCsvCell` stripped `\t`/`\r` via `\s` before checking formula triggers:** Changed leading trim to `[ \u00A0]+` and tested both raw `str` and `trimmedSpaces` against `/^[=+\-@\t\r]/` in [reconciliation.ts](file:///home/antigravity/shuvodelux-commits/hisabiq_ui/src/integration/reconciliation.ts). Verified in `tests/phase7d2ConnectedReconciliation.test.ts` Test 4.
  5. **`[P2]` `bootError` Retry button called `fetchHistory()` instead of retrying initial boot:** Updated Retry button to increment `bootRetrySeq`, triggering the full boot effect.
  6. **`[P2]` Unit & E2E coverage gaps:** Added bare `\t`, bare `\r`, and space-prefixed `\t` CSV escaping unit assertions plus Playwright E2E Scenarios 6B (History search/status/account filters), 6C (`?account=` deep-link + live `409 VERSION_CONFLICT` recovery + `operationId` rotation on Reopen), and 7 (`Load more` cursor pagination with 25 seeded historical records).
- **Closing Verification Round 1 (`Phase 7D-2 Closing Verifier`, `4b50cd08260f9b72d3965690d748d826`):**
  Identified **2 findings (`1 × P1`, `1 × P2`, `0 × P0`)**, both fixed and re-verified across all 11 gates:
  1. **`[P1]` `applyLoadedWorkspace` depended on `[setSearchParams]` (`react-router-dom` v6 `useSearchParams` returns a new setter whenever `searchParams` changes), causing URL changes to re-run `boot`, bypass the secondary URL listener, wipe active History filters/pagination, and risk `lastSyncedUrlIdRef` staleness:** Stored `searchParams` and `setSearchParams` in `searchParamsRef`/`setSearchParamsRef`, skipped no-op URL writes when `id` already matches without stray `account`/`accountId` params, gave `applyLoadedWorkspace` `[]` dependencies, unconditionally cleared `lastSyncedUrlIdRef.current` at the top of the secondary URL `useEffect`, and added `moneyAccountsGetCount` non-reboot, History filter-preservation, and `?account=` <-> `?id=` round-trip assertions in E2E Scenarios 6B & 6C.
  2. **`[P2]` `handleCompleteSubmit` did not await `loadWorkspaceById` on `409 VERSION_CONFLICT` before clearing `completeBusy`:** Awaited `loadWorkspaceById(targetReconId)` and refreshed `fetchHistory()` before `finally` clears `completeBusy`, matching `handleReopenSubmit`.
- **Closing Verification Round 2 (`Phase 7D-2 Final Closing Verifier`, `2669493834faf9065bdb37d2e852ff88`):**
  Confirmed both Round 1 fixes (`P1`, `P2`) and scope isolation verified clean; identified **1 remaining `[P2]` finding**, fixed and re-verified across all 11 gates:
  1. **`[P2]` `loadingWorkspace` could stay stranded `true` when `workspaceReqSeqRef.current` was incremented outside `loadWorkspaceById` (`applyLoadedWorkspace`, secondary URL `else` branch for empty accounts, and `handleConfirmStatement`):** Added `setLoadingWorkspace(false)` at all three external `workspaceReqSeqRef.current += 1` invalidation points and re-ran all 11 verification gates cleanly.
- **Closing Verification Round 3 (`Phase 7D-2 Closing Signoff Verifier`, `87f207e1e730927345b4b6aa95f90e9f`):**
  Confirmed Round 2 `[P2]` fix (`loadingWorkspace` resets), scope isolation (`13` files only), and evidence accuracy all passed; identified **1 remaining `[P2]` race**, fixed and re-verified across all 11 gates:
  1. **`[P2]` Stale `.then()` continuation in secondary URL `useEffect` (`?account=`/`?accountId=`) could clobber a concurrent `?id=` navigation or fire after unmount:** Captured `let cancelled = false;` and `const startWsSeq = workspaceReqSeqRef.current;`, guarded continuation on `cancelled || !listRes || activeIdentityRef.current !== expectedIdentity || workspaceReqSeqRef.current !== startWsSeq`, returned `() => { cancelled = true; }` cleanup, and re-ran all 11 verification gates (`exit 0`).
- **Final Signoff Verification (`Phase 7D-2 Final Signoff Verifier`, `d53e8a0af311ad32616aede4fa1db637`):** `NO_FINDINGS` — independently verified Round 3 secondary URL cleanup + `startWsSeq` guard, all external `loadingWorkspace` resets, strict 13-file scope isolation (zero changes to `src/pages/Reconciliation.tsx`, `worker/**`, `Vendors`, or `Reports`), contract/RBAC parity, and read-only checks (`exit 0`).
