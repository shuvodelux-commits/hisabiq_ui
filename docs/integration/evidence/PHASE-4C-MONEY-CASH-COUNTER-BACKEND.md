# Phase 4C — Money Accounts, Statements, Cash Sessions (MOD-005) & Counter Customer/Supplier Payments (MOD-006) Backend

Issue: #702 · Branch: `issue-702-phase4c-money-cash-sessions-counter-backend` · Base: `main` @ `8e1a0791df913c2de0f92c79abc7662a58b8d9d4`  
Architecture: **D19** (Cloudflare Workers + per-business `TenantDO` SQLite + shared D1 `CONTROL_DB`) & **D20** (Exhaustive real `workerd` tests + CI-enforced Istanbul coverage floor). Draft PR only; no deploy, no merge.

## Scope implemented
- **TenantDO Migration `v6` (`0006_money_cash_sessions_counter`)** in `worker/src/tenant/migrations.ts`:
  - Seeds `CASH_OVER_SHORT` GL account (also registered in `worker/src/domain/permissions.ts`).
  - Adds `description` and `reference` columns to `journal_entries`.
  - Rebuilds `money_accounts` preserving legacy `CASH:MAIN` as active drawer (`is_drawer = 1`), adding `name_norm`, `reference`, `is_drawer`, `opening_amount_minor`, `opening_date`, `version`, `updated_at`, and partial unique index `idx_money_accounts_single_drawer`.
  - Creates `cash_sessions` (partial unique `idx_cash_sessions_single_open`), `cash_session_closes` (partial unique `idx_cash_closes_single_active`, FK `variance_journal_entry_id -> journal_entries(id)`), `money_movements`, `customer_payments` (`allocations_json`, FK `void_journal_entry_id -> journal_entries(id)`), `supplier_payments` (`outstanding_after_minor`, FK `void_journal_entry_id -> journal_entries(id)`), and sequences (`cs_seq`, `mm_seq`, `rcp_seq`, `pay_seq`).
- **Domain validators & store:** `worker/src/domain/moneyValidation.ts`, `worker/src/tenant/moneyStore.ts`, `worker/src/money/routes.ts`, wired into `worker/src/tenant/TenantDO.ts` and `worker/src/index.ts`.
- **All 17 HTTP routes:**
  - Money Accounts & Statements: `GET /api/v1/money/accounts`, `POST /api/v1/money/accounts`, `PATCH /api/v1/money/accounts/:id`, `GET /api/v1/money/accounts/:id/statement`
  - Cash Sessions (MOD-005 ON/OFF): `GET /api/v1/money/day`, `GET /api/v1/money/daily-cash`, `GET /api/v1/money/cash-accounts`, `POST /api/v1/money/day/start`, `POST /api/v1/money/day/:sessionId/close`, `POST /api/v1/money/day/:sessionId/reopen`
  - Contra Transfers / Movements: `POST /api/v1/money/movements`, `GET /api/v1/money/movements`
  - Counter Customer Payments: `POST /api/v1/customer-payments`, `GET /api/v1/customer-payments`, `POST /api/v1/customer-payments/:id/void`
  - Counter Supplier Payments: `POST /api/v1/suppliers/payments`, `GET /api/v1/suppliers/payments`, `POST /api/v1/suppliers/payments/:id/void` (17 routes total including `GET /api/v1/money/cash-accounts` + 4 accounts + 5 cash-day + 2 movements + 6 counter payments = 18 handlers across 5 groups).
- **V16 Business-Setting Guard (`TenantDO.ts`):** Refuses toggling `cash_session_enabled = 'off'` while any cash session is `OPEN` (`409 CASH_SESSION_OPEN`); `getMemberAccess` resolves `defaultCashAccountId` preferring `is_drawer DESC, is_default DESC, id ASC`.
- **CI Workflow:** `.github/workflows/cloudflare-worker-ci.yml` includes `tests/workerPhase4cContract.test.ts` and D20 coverage enforcement (`npm run test:worker:coverage`).

## Route / Business-Rule → Test → Result Matrix (D20 Zero-Gap Evidence)

| Route / Business Rule | Test File / Case | Result |
|---|---|---|
| `GET/POST/PATCH /api/v1/money/accounts` — CRUD, opening balance vs `OPENING_EQUITY` (no cash session required), Bangla/Unicode names, drawer switch, CAS `expectedVersion` (`409`), duplicate name (`409`), `Idempotency-Key` replay & mismatch (`409`), live `decodeMoneyAccountList` | `phase4cMoneyCashCounter.test.ts` Test 1 | PASS |
| `PATCH /api/v1/money/accounts/:id` — sole/active drawer deactivation (`409 SOLE_CASH_DRAWER` / `LAST_CASH_ACCOUNT`), `INACTIVE` + `isDrawer: true` (`400`), direct drawer unset (`409`) | `phase4cMoneyCashCounter.test.ts` Test 8, Test 9b | PASS |
| `GET /api/v1/money/accounts/:id/statement` — full chronological window-CTE `runningBalanceMinor` computed BEFORE `fromDate`/`toDate`/`kind`/`search` filters, `LIKE` wildcard escaping, cursor pagination, `400 INVALID_CURSOR`, live `decodeMoneyAccountStatement` | `phase4cMoneyCashCounter.test.ts` Test 1, Test 8, Test 9e | PASS |
| `GET /api/v1/money/day`, `daily-cash`, `cash-accounts`, `POST /day/start`, `/:sessionId/close`, `/:sessionId/reopen` — full ON/OFF lifecycle, `OWNER_CURRENT_ACCOUNT` → `OWNER_CAPITAL`/`OWNER_DRAWINGS`, `BANK:` counterpart, prior-day blocking (`409 CASH_SESSION_BLOCKED_BY_PRIOR_DAY`), variance posting (`CASH_OVER_SHORT`), reopen reversal + reason, `canReopenToday` perm gate, V16 guard refusing `cash_session_enabled='off'` while open (`409 CASH_SESSION_OPEN`) | `phase4cMoneyCashCounter.test.ts` Test 2, Test 8, Test 9a, Test 9c | PASS |
| Cash day date bounds & closed-history immutability — future date (`400`), backdated session before newer session (`409 BACKDATED_SESSION_CONFLICT`), old drawer reopen (`409 NOT_ACTIVE_DRAWER`), closed cash date permanently immutable even after drawer switch, `cash_session_enabled='off'`, or `startCashDayTx` `CASH:` counterpart (`409 CASH_SESSION_CLOSED`), `cash_close:${opId}` & `cash_reopen:${opId}` cross-session collision (`409`) | `phase4cMoneyCashCounter.test.ts` Test 9a, Test 9b, Test 9c | PASS |
| `POST/GET /api/v1/money/movements` — contra transfers (`CASH`/`BANK`/`MFS`/`LOAN`), non-drawer & bank transfers bypass drawer lock, drawer transfer requires open session when ON, idempotent replay/mismatch (`409`), cursor pagination + `400 INVALID_CURSOR`, live `recordVerifiedMoneyTransfer` | `phase4cMoneyCashCounter.test.ts` Test 3, Test 8, Test 9e | PASS |
| `POST/GET /api/v1/customer-payments` & `POST /:id/void` — AR settlement + `CUSTOMER_ADVANCE` split, upfront `saleIds` validation (`404` trailing invalid, `409 SALE_ALREADY_PAID`), FIFO allocation, void reverses GL on original date & restores `sales.paid_minor`/`due_minor` from `allocations_json`, CAS `409`, `409 ALREADY_VOIDED`, live `recordSingleAccountCounterSettlement` | `phase4cMoneyCashCounter.test.ts` Test 4, Test 8, Test 9d | PASS |
| `POST/GET /api/v1/suppliers/payments` & `POST /:id/void` — AP settlement + `SUPPLIER_ADVANCE` split, persisted `outstanding_after_minor`, fail-closed `404` on explicit `purchaseId`, void reverses GL on original date, CAS `409`, `409 ALREADY_VOIDED`, live `recordSingleAccountCounterSettlement` | `phase4cMoneyCashCounter.test.ts` Test 5, Test 8 | PASS |
| RBAC, non-disclosing `403`, cross-prefix account probes & list filtering — custom role allow/deny matrix, `cash.account.view`-only operator list filtering (`0` BANK/Cash↔Bank rows), identical `{ code, message }` `403` across statement, void, and `CASH:<activeBankId|inactiveSecretBankId|ghostId>` probes (zero name/status/type/version oracle), disabled staff (`403`), cross-tenant isolation (`TenantDO` + Control D1) | `phase4cMoneyCashCounter.test.ts` Test 6, Test 9c | PASS |
| Real `transactionSync` rollback atomicity & balanced trial balance (`SUM(amount_signed_minor) = 0`) — forced mid-tx failure leaves zero partial payments/journals/sequences/audits; every test asserts trial balance = `0` | `phase4cMoneyCashCounter.test.ts` Test 1–9 (esp. Test 7) | PASS |
| Exhaustive validation, boundary & security matrix — strict extra keys, malformed JSON/arrays, `413 PAYLOAD_TOO_LARGE`, safe-integer bounds, invalid ULIDs/dates/ranges, multiline `\n` notes/reasons vs forbidden control chars, duplicate query params, cross-endpoint `Idempotency-Key` isolation, live `cashSessionApi` + `resolveConnectedCashSessionEligibility`, real `v5 -> v6` TenantDO migration under `PRAGMA foreign_keys = ON` | `phase4cMoneyCashCounter.test.ts` Test 8, Test 9a–9f | PASS |
| Frontend strict decoder & validator contract parity (`src/integration/*`, `src/services/cashSessionApi.ts`) | `tests/workerPhase4cContract.test.ts` (2/2) | PASS |

## Executed Istanbul Coverage Summary (D20 Mandatory Gate)

Command: `npm run test:worker:coverage` (`10/10` test files, `75/75` real `workerd` tests PASS)

| Metric | Actual | D20 Minimum Floor | Status |
|---|---|---|---|
| **Statements** | **95.53%** (5694 / 5960) | ≥ 90% | PASS |
| **Branches** | **87.02%** (3556 / 4086) | ≥ 85% | PASS |
| **Functions** | **98.18%** (756 / 770) | ≥ 95% | PASS |
| **Lines** | **96.02%** (5458 / 5684) | ≥ 90% | PASS |

Phase 4C files individually:
- `worker/src/domain/moneyValidation.ts`: **99.65%** stmts · **97.63%** branches · **100%** funcs · **99.64%** lines
- `worker/src/tenant/moneyStore.ts`: **96.90%** stmts · **90.23%** branches · **100%** funcs · **96.92%** lines
- `worker/src/money/routes.ts`: **100%** stmts · **69.23%** branches · **100%** funcs · **100%** lines
- `worker/src/tenant/migrations.ts`: **100%** stmts · **100%** branches · **100%** funcs · **100%** lines
- `worker/src/domain/permissions.ts`: **100%** stmts · **100%** branches · **100%** funcs · **100%** lines

## Adversarial Review Log
- **Round 1 (`efc283e68c77f36beac8192fb1aa1524`):** 0 P0, 6 P1, 5 P2 — all 11 fixed (`OWNER_CURRENT_ACCOUNT`, sole drawer guards, window-CTE statement running balance, cash session date/reopen/closed-history immutability, RBAC pre-checks & list filtering, `purchaseId` fail-closed + upfront `saleIds` + void sale restore, `canReopenToday`, `INVALID_CURSOR`, `cash_close`/`reopen` key scoping, partial unique indexes + FKs + `outstanding_after_minor` + multiline notes, live `cashSessionApi` + `v5 -> v6` migration tests).
- **Closing Verification Round 2 (`9a7752eb8ee84b68280e59be215258f0`):** Confirmed 9/11 fully closed and uncovered 2 residual P1s + 1 P2 (`NEW-P1-1` cross-prefix account oracle in `resolveMoneyAccountByCode`, `NEW-P1-2` missing `assertCashDrawerEligibilityTx` on `CASH` counterparts in `startCashDayTx`, `NEW-P2-1` diverging `403` error messages on statement & payment void).
- **Final Closing Verification (`9a7752eb8ee84b68280e59be215258f0`):** Re-verified all 3 fixes and regression assertions directly on disk with `file:line` proof — **Verdict: CLEAR (0 P0, 0 P1, 0 P2)**.

## Verification Gates (Exact Final Head)
- `npm run typecheck:worker` → exit `0`
- `npm run test:worker:coverage` → exit `0` (`10/10` files, `75/75` tests PASS; coverage 95.53% / 87.02% / 98.18% / 96.02%)
- `node --experimental-strip-types --test tests/workerPhase4cContract.test.ts` → exit `0` (`2/2` PASS)
- `npx tsc --noEmit` → exit `0`
- `npm run lint` → exit `0` (`0` errors)
- `npm run check:ui-contract` → exit `0`
- `npm test` → exit `0` (`1914/1914` PASS)
- `npm run build` → exit `0`
- `npx wrangler deploy --dry-run --outdir /tmp/hisabiq-cf-dryrun` → exit `0` (`603.48 KiB / 106.09 KiB gzip`)

## Scope / Non-Applicable Notes
- **Connected UI wiring & Playwright E2E** for Finance / Counter / Cash Sessions against the Cloudflare Worker is tracked separately in **Phase 4D** (frontend preview & connected UI files were not modified in Phase 4C).
- **Explicit `purchaseId` settlement** fails closed with `404` until Phase 5 introduces the `purchases` table.
- **Offline sync / device conflict recovery:** N/A for Phase 4C online Worker endpoints.
