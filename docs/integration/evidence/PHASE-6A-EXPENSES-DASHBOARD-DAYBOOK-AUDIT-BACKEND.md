# Phase 6A Evidence — Expenses (MOD-012 / D07), Operational Dashboard (MOD-015), Daybook, Audit Ledger & Global Search (MOD-016) Backend

- **Issue:** `#714`
- **Branch:** `issue-714-phase6a-expenses-ops-backend`
- **Base `main` SHA:** `023eab0`
- **Governance:** D19 (Cloudflare Workers + per-business SQLite `TenantDO` + shared Control D1), D20 (Exhaustive Backend Business-Rule Testing & CI Coverage Gate), Gemini Neon `/super-build`

---

## 1. Delivered Backend Surface (`worker/`)

| Area | Route / Module | Summary |
|---|---|---|
| Schema | [`worker/src/tenant/migrations.ts`](../../worker/src/tenant/migrations.ts) | Migration `0009_expenses_and_ops`: `expense_categories`, `expenses`, `expense_payments`, `exp_seq`, `epv_seq`, and operational indexes on `expenses`, `expense_payments`, `journal_entries`, and `audit_events`. |
| Validation | [`worker/src/domain/expenseOpsValidation.ts`](../../worker/src/domain/expenseOpsValidation.ts) | Strict allowlist validators for expense categories, expenses, settlements, voids, daybook, audit ledger, and global search queries (ULIDs, safe integer poisha bounds, calendar dates, `LOAN:` rejection, range guards). |
| Expense Categories | `GET/POST /api/v1/expenses/categories`, `PATCH /api/v1/expenses/categories/:id` | 10 seeded EN/BN system categories, custom CRUD, case-insensitive duplicate guard (`409`), CAS `expectedVersion` (`409`), system-category archive guard (`409 SYSTEM_RESERVED`), `includeArchived` strict boolean parsing. |
| Expenses (MOD-012 / D07) | `GET/POST /api/v1/expenses`, `GET /api/v1/expenses/:id`, `POST /api/v1/expenses/:id/payments`, `POST /api/v1/expenses/:id/void` | Paid, Unpaid (`EXPENSE_PAYABLE`), Partial & Split Cash/Bank/MFS expenses; MOD-005 tracked-drawer Cash Session ON/OFF enforcement; non-cash unpaid expenses allowed with Cash Session ON and closed; original-`business_date` void reversal; `payeePartyId` non-disclosing RBAC + `ACTIVE` guard; `Idempotency-Key` replay & `409 IDEMPOTENCY_KEY_REUSED`; atomic `transactionSync` rollback; balanced double-entry GL (`SUM(amount_signed_minor) = 0`). |
| Operational Dashboard (MOD-015) | `GET /api/v1/dashboard/summary` | Strictly RBAC-scoped per section (`salesToday`, `purchasesToday`, `expensesToday`, `moneyBalances` with `money.account.manage` fallback, `partyStanding`, `inventoryAlerts`, `recentActivity`); redacts `grossProfitMinor` and purchase costs without `inventory.cost.view`. Reports/Analytics remain excluded per standing owner rule. |
| Daybook (MOD-016) | `GET /api/v1/daybook` | Balanced double-entry journal register with `fromDate`/`toDate`/`sourceType`/`search`/cursor pagination; strict `inventory.cost.view` cost redaction (`PURCHASE*`, `OPENING_STOCK_IMPORT`, `INVENTORY_ADJUSTMENT`, `COGS`/`INVENTORY` lines) and per-module / per-account-type RBAC scoping when `audit.event.view` is absent. |
| Audit Ledger (MOD-016) | `GET /api/v1/audit-ledger` | Strictly gated on `audit.event.view`; supports `eventType`, `actorId`, tenant-timezone `fromDate`/`toDate`, `search` (LIKE-escaped), cursor pagination, and `actorName` hydration. |
| Global Search (MOD-016) | `GET /api/v1/search` | Cross-module search across products (EN + Bangla `nameBn` + SKU/barcode), parties (filtered to caller's permitted party roles), sales (`customer_phone` gated on `party.customer.view`), purchases (cost-redacted without `inventory.cost.view`), and expenses; SQL `LIKE` wildcard escaping. |
| Health | `GET /api/v1/health` | Updated to `{ ok: true, runtime: "cloudflare-workers", phase: 6 }`. |

---

## 2. D20 Route / Business-Rule → Test Matrix

| Business Rule / Route | Test File & Case | Result |
|---|---|---|
| Health phase 6 & Migration `0009_expenses_and_ops` | `worker/test/phase6aExpensesOps.test.ts` — test 1 | PASS |
| All 9 domain validators (happy, bounds, invalid ULIDs, `LOAN:`, bad calendar dates, `dueDate < businessDate`, `fromDate > toDate`, strict keys) | `worker/test/phase6aExpensesOps.test.ts` — test 2 & `tests/workerPhase6aContract.test.ts` | PASS |
| Expense Categories: 10 EN/BN defaults, create, duplicate `409`, rename/archive, CAS `409`, `SYSTEM_RESERVED` `409`, `includeArchived` strict bool, archived-category `409` on expense create | `worker/test/phase6aExpensesOps.test.ts` — tests 3 & 6 | PASS |
| Expense Lifecycle: Unpaid (`EXPENSE_PAYABLE` under Cash Session ON), Cash blocked when session closed, Partial Split (Cash+Bank+MFS), Settle Due (partial→full, overpayment `400`, already-paid `409`, voided `409`), Void (CAS `409`, already-voided `409`, GL reconciliation to `0`), Idempotency replay & `409 IDEMPOTENCY_KEY_REUSED`, `transactionSync` `failAfterJournal` rollback | `worker/test/phase6aExpensesOps.test.ts` — tests 4 & 6 | PASS |
| Expense Edge Cases & Security: `payeePartyId` non-disclosing `403`, `404 PARTY_NOT_FOUND`, `409 PARTY_INACTIVE`, auto-fill `payeeName`; payment-prefix permission enforced BEFORE idempotency replay (`403`); original-`business_date` void reversal (`EXPENSE_VOID`); `settle.businessDate < expense.businessDate` (`400`); Cash Session OFF/ON create/settle/void; inactive money account `409 ACCOUNT_INACTIVE`; `overdue` & `overdueTotalMinor`; cursor pagination & filters; `413` oversized payload | `worker/test/phase6aExpensesOps.test.ts` — tests 5 & 6 | PASS |
| Operational Dashboard (`GET /api/v1/dashboard/summary`): Owner full metrics vs Cashier/Buyer/Catalog-only RBAC & cost redaction (`grossProfitMinor`, purchase totals, `recentActivity`), `money.account.manage` fallback, strict zero query params (`400`) | `worker/test/phase6aExpensesOps.test.ts` — tests 5 & 7 | PASS |
| Daybook (`GET /api/v1/daybook`): Balanced `debit === credit`, cursor pagination, date/sourceType/search filters, `OPENING_STOCK_IMPORT` & `COGS`/`INVENTORY` redaction even for `audit.event.view` without `inventory.cost.view`, cross-module RBAC isolation for `cash.daily.view`-only staff, `403` for Catalog-only | `worker/test/phase6aExpensesOps.test.ts` — tests 5 & 7 | PASS |
| Audit Ledger (`GET /api/v1/audit-ledger`): `audit.event.view` allow/deny (`403`), `eventType`, `actorId`, tenant-timezone `fromDate`/`toDate`, `search`, cursor pagination, `actorName` hydration | `worker/test/phase6aExpensesOps.test.ts` — tests 5 & 7 | PASS |
| Global Search (`GET /api/v1/search`): EN + Bangla `nameBn`, SQL `LIKE` wildcard escaping (`%`, `_`), per-module RBAC & party-role filtering, purchase/product cost redaction, `customer_phone` gated on `party.customer.view` | `worker/test/phase6aExpensesOps.test.ts` — tests 5 & 7 | PASS |
| Multi-tenant Physical `TenantDO` Isolation (Tenant B sees 0 of Tenant A's expenses/dashboard/search and `404` on cross-tenant detail) | `worker/test/phase6aExpensesOps.test.ts` — test 5 | PASS |

---

## 3. Executed Verification Commands & Istanbul Coverage Summary

- `npm run typecheck:worker` — exit `0`
- `node --experimental-strip-types --test tests/workerPhase6aContract.test.ts` — exit `0` (3/3 passed)
- `npm run test:worker:coverage` — exit `0` (**13/13 test files, 99/99 tests passed**)
- `npx tsc --noEmit && npm run lint && npm run build && npx wrangler deploy --dry-run --outdir /tmp/hisabiq-cf-dryrun` — exit `0`

### Istanbul Coverage (`worker/src/**/*.ts`)

| Metric | Actual | D20 Floor | Status |
|---|---|---|---|
| Statements | **96.07%** (`9048/9418`) | ≥ 90% | PASS |
| Branches | **87.91%** (`5514/6272`) | ≥ 85% | PASS |
| Functions | **98.51%** (`1127/1144`) | ≥ 95% | PASS |
| Lines | **96.51%** (`8713/9028`) | ≥ 90% | PASS |

New Phase 6A files:
- `worker/src/expenses/routes.ts`: **100% stmts / 100% funcs / 100% lines**
- `worker/src/ops/routes.ts`: **100% stmts / 100% branches / 100% funcs / 100% lines**
- `worker/src/domain/expenseOpsValidation.ts`: **93.68% stmts / 89.41% branches / 100% funcs / 93.54% lines**
- `worker/src/tenant/expenseStore.ts`: **95.62% stmts / 90.27% branches / 100% funcs / 96.19% lines**
- `worker/src/tenant/opsStore.ts`: **93.48% stmts / 81.92% branches / 100% funcs / 93.20% lines**
- `worker/src/tenant/migrations.ts`: **100% stmts / 100% branches / 100% funcs / 100% lines**

---

## 4. Adversarial Review & Closing Verification

- **Round 1 Adversarial Reviewer:** Found 2 P0 (`OPENING_STOCK_IMPORT` cost leak in Daybook; cross-module RBAC scoping in Daybook), 4 P1 (original-date void reversal; payment-prefix perm check before idempotency replay; `payeePartyId` non-disclosing RBAC + `ACTIVE` guard; `canViewCost` strict on `inventory.cost.view`), and 5 P2 (settlement `businessDate` guard; timezone-aware audit date filter; `customer_phone` search gate; `money.account.manage` fallback; D20 test coverage gaps). All 11 fixed.
- **Closing Verifier:** Confirmed all 11 fixed and caught 1 P2 cash-session `source_type` name mismatch (`CASH_SESSION_OPEN`, `CASH_SESSION_CLOSE_VARIANCE`, `CASH_SESSION_REOPEN_REVERSAL`), which was immediately fixed and verified **CLEAR**.
