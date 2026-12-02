# Phase 6B Evidence — Connected Expenses, Operational Dashboard, Daybook, Audit Ledger & Global Search UI (Pilot MVP Closure)

- **Issue:** `#716`
- **Branch:** `issue-716-phase6b-connected-expenses-ops-ui`
- **Base SHA (`main`):** `5c2fe60`
- **Governance:** D19 (Cloudflare Workers + per-business SQLite `TenantDO` + Control D1 + R2), D20 (Exhaustive Backend Business-Rule Testing & Coverage Floor + Live Frontend Decoder Verification), Gemini Neon `/super-build` (fail-closed preflight, TDD, fresh adversarial review + closing verifier **CLEAR**, **Draft PR only** — human merge only).
- **Scope Boundary:** Reports/Analytics remains excluded (`status: 'pending'` in `src/integration/moduleRegistry.ts`); only Operational Dashboard (`GET /api/v1/dashboard/summary`), Expenses & Categories (`/app/expenses`), Daybook (`/app/daybook`), Audit Ledger (`/app/audit-ledger`), and Live Global Search (`GlobalSearchBox` in header) are connected.

---

## 1. Delivered Modules & Files

| Area | Files |
| --- | --- |
| Strict Frontend Adapters & Decoders | `src/integration/expenses.ts`, `src/integration/ops.ts` |
| Connected Expenses & Categories Workspace | `src/integration/ConnectedExpensesWorkspace.tsx` |
| Live Operational Dashboard | `src/integration/ConnectedDashboardWorkspace.tsx` |
| Connected Double-Entry Daybook | `src/integration/ConnectedDaybookWorkspace.tsx` |
| Connected Audit Ledger | `src/integration/ConnectedAuditLedgerWorkspace.tsx` |
| Live Connected Global Search (Header) | `src/components/layout/GlobalSearchBox.tsx` |
| App Shell & Module Registry | `src/integration/ConnectedAppShell.tsx`, `src/integration/moduleRegistry.ts` |
| Live Frontend Decoder Verification (D20) | `worker/test/liveFrontendDecoders.mjs`, `worker/test/liveFrontendDecoders.d.mts`, `worker/test/phase6aExpensesOps.test.ts` |
| Unit Tests, E2E & CI | `tests/phase6bConnectedExpensesOps.test.ts`, `tests/phase1bConnectedAppShell.test.ts`, `tests/phase4dConnectedMoneyCashCounter.test.ts`, `tests/phase5cConnectedPosSales.test.ts`, `tests/phase5dConnectedPurchases.test.ts`, `scripts/phase6b-connected-expenses-ops-e2e.cjs`, `scripts/phase1b-connected-cloudflare-e2e.cjs`, `package.json`, `.github/workflows/cloudflare-worker-ci.yml` |
| Design Guide Sync | `docs/ui/design-system.json` |

---

## 2. Business Scenario → Test → Actual Result Matrix

| Business Scenario | Test File / Case | Actual Result |
| --- | --- | --- |
| **RBAC predicates** (`expenses`, `daybook`, `audit-ledger`, `global search`) match Worker stores 1:1 | `tests/phase6bConnectedExpensesOps.test.ts` (`verifies RBAC predicates...`) | **PASS** |
| **Expense Category CRUD** (10 protected EN/BN defaults, create, rename, archive, CAS `409 VERSION_CONFLICT` reload) | `tests/phase6bConnectedExpensesOps.test.ts`, `scripts/phase6b-connected-expenses-ops-e2e.cjs` (Categories create/rename/archive) | **PASS** |
| **Unpaid (`EXPENSE_PAYABLE`), Partial, Paid & Split-Payment Expenses** (`Idempotency-Key`, BigInt poisha math, `EPV-000001` & `EPV-000002` Cash+Bank split settle) | `tests/phase6bConnectedExpensesOps.test.ts`, `scripts/phase6b-connected-expenses-ops-e2e.cjs` (`EXP-000001` unpaid → split Cash ৳500 + Bank ৳700 settle → `PAID`) | **PASS** |
| **Void Expense with CAS `expectedVersion`** (balanced reversal journal on original business date, `VOIDED` status, `409 VERSION_CONFLICT` recovery) | `tests/phase6bConnectedExpensesOps.test.ts`, `scripts/phase6b-connected-expenses-ops-e2e.cjs` (`EXP-000002` voided + `EXPENSE_VOID` in Daybook + `EXPENSE_VOIDED` in Audit Ledger) | **PASS** |
| **MOD-005 Cash Session ON/OFF Gating on Expenses** (tracked Cash Drawer blocked with warning + `Open Cash Day` CTA when ON & closed; Bank/MFS & unpaid unblocked) | `scripts/phase6b-connected-expenses-ops-e2e.cjs` (step 4f: `cash_session_enabled=on` blocks Cash Drawer leg, switching to `DBBL Current (BANK)` unblocks & posts `EXP-000003`) | **PASS** |
| **Live Operational Dashboard** (today sales/purchases/expenses, gross profit for owner, cash/bank/MFS balances + session badge, AR/AP/Expense Payable, inventory alerts, recent activity `?invoice=`/`?purchase=`/`?q=` deep-links, zero `Rahman Hardware` preview fixtures) | `tests/phase6bConnectedExpensesOps.test.ts`, `scripts/phase6b-connected-expenses-ops-e2e.cjs` (step 4a), `worker/test/phase6aExpensesOps.test.ts` (live Owner & Buyer decoders) | **PASS** |
| **Connected Double-Entry Daybook** (source-type filter, date range, debounced search, balanced `DR === CR` summary, expandable balanced journal lines) | `tests/phase6bConnectedExpensesOps.test.ts`, `scripts/phase6b-connected-expenses-ops-e2e.cjs` (step 4c) | **PASS** |
| **Connected Audit Ledger** (event type & search filters, expandable non-monospaced `font-sans` JSON payload, cursor pagination) | `tests/phase6bConnectedExpensesOps.test.ts`, `scripts/phase6b-connected-expenses-ops-e2e.cjs` (step 4d) | **PASS** |
| **Live Header Global Search** (debounced Bangla `মিনিকেট` & number `EXP-000001` search, `maxLength=80`, synchronous `principalKey` (`tenantId:userId:epoch`) tenant isolation, stale-result `Enter` guard, restricted Cashier redaction) | `tests/phase6bConnectedExpensesOps.test.ts`, `scripts/phase6b-connected-expenses-ops-e2e.cjs` (steps 4e & 5), `scripts/phase1b-connected-cloudflare-e2e.cjs` | **PASS** |
| **Restricted Cashier RBAC, Cost Redaction & Mobile 390×844** (hides Gross Profit, Purchases Today, Expenses Today, Daybook `PURCHASE`/COGS, Global Search expenses; renders honest access-restricted panels on `/app/expenses` & `/app/audit-ledger`; zero horizontal overflow `<= 1px` on desktop & 390px mobile) | `scripts/phase6b-connected-expenses-ops-e2e.cjs` (Owner 390px on `/app/expenses` & `/app/audit-ledger`, Cashier 390px on `/app/dashboard` & `/app/daybook`) | **PASS** |
| **Live Frontend Strict Decoders against Real Worker Responses (D20)** (all 8 Phase 6B strict decoders validated against live Miniflare/workerd responses) | `worker/test/phase6aExpensesOps.test.ts` via `worker/test/liveFrontendDecoders.mjs` | **PASS** |
| **Cross-Phase Continuity** (Phase 1B shell, `/app/quotations` pending panel, preview-mode tests, Dashboard CTA labels preserved) | `npm test` (1,951 tests), `npm run test:e2e:phase1b` | **PASS** |

---

## 3. Executed Commands & Exit Codes

| Command | Result | Exit Code |
| --- | --- | --- |
| `df -h /` (preflight) | `84G` free (≥ 23 GB required) | `0` |
| `node scripts/sync-design-guide.cjs` | Synced `docs/ui/design-system.json` | `0` |
| `npx tsc --noEmit` | Zero TypeScript errors | `0` |
| `npm run typecheck:worker` | Zero Worker TypeScript errors | `0` |
| `npm run lint` | Zero lint errors | `0` |
| `npm run check:ui-contract` | 36px control contract + design guide check PASS | `0` |
| `npm test` | **1,951 / 1,951 tests PASSED** | `0` |
| `npm run test:worker:coverage` | **13 / 13 files, 99 / 99 tests PASSED** | `0` |
| `npm run test:e2e:phase6b` | Fresh isolated Vite build + `wrangler dev` + Playwright Desktop Owner & Mobile Cashier **PASS** | `0` |
| `npm run test:e2e:phase1b` | Fresh isolated Vite build + `wrangler dev` + Playwright Desktop & Mobile **PASS** | `0` |
| `VITE_HISABIQ_INTEGRATION_MODE=connected npm run build` | Production connected SPA build **PASS** | `0` |
| `npx wrangler deploy --dry-run --outdir /tmp/hisabiq-cf-dryrun` | Worker + 196 static assets bundle (`937.45 KiB` / `160.94 KiB` gzip) **PASS** | `0` |

### D20 Worker Istanbul Coverage Summary (`npm run test:worker:coverage`)

- **Statements:** `96.07%` (`9048/9418`) — floor `>= 90%` (**PASS**)
- **Branches:** `87.91%` (`5514/6272`) — floor `>= 85%` (**PASS**)
- **Functions:** `98.51%` (`1127/1144`) — floor `>= 95%` (**PASS**)
- **Lines:** `96.51%` (`8713/9028`) — floor `>= 90%` (**PASS**)

---

## 4. Adversarial Review & Closing Verification

- **Adversarial Review Round 1:** Identified 1 P0 (`GlobalSearchBox` cross-tenant flash/bleed), 8 P1 (MOD-005 cash session guidance/gating in Expenses, unhandled `cashSession.refresh()` rejection, `?q=` sync fighting edits, missing Settle Due split-payment UI, `409 VERSION_CONFLICT` recovery, stale-result `Enter` in Global Search, `?invoice=`/`?purchase=` deep-links, E2E gaps), and 7 P2 (spurious 403 bootstrap for restricted roles, `openDetail` race & hidden error alert, KPI copy, Audit Ledger non-monospaced JSON, Bangla/a11y polish, search debounce & `maxLength=80`, Owner live dashboard decoder test).
- **Closing Adversarial Verifier:** Independently re-checked all 16 fixes (plus 1-line `lastAppliedQRef.current = null` edge case caught and fixed in Round 2) with `file:line` proof — **Verdict: CLEAR (0 open findings)**.

---

## 5. Known Gaps / Deferred Items

- **Products/Parties `?q=` deep-link pre-filtering:** Global Search routes to `/app/products?q=...` and `/app/parties?q=...`; Sales (`?invoice=`), Purchases (`?purchase=`), and Expenses (`?q=`) already auto-open/filter on arrival, while Products and Parties workspaces open at their main list (reading `?q=` in Products/Parties can be wired in a minor follow-up).
- **Reports/Analytics:** Intentionally excluded (`pending`) per standing owner scope rule.
- **No production deploy or merge:** Draft PR only; awaits CI green + human merge approval.
