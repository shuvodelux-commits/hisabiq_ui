# Phase 5A Evidence — Cloudflare Worker Backend for POS, Sale Drafts, Atomic Posted Sales, Void & Sales Returns (MOD-007 & MOD-009)

- **Governance:** D19 (Cloudflare Workers + per-business SQLite `TenantDO` + shared Control D1), D20 (exhaustive real `workerd` tests + CI-enforced Istanbul coverage floor `>= 90% stmts / >= 85% branches / >= 95% funcs / >= 90% lines`), Gemini Neon `/super-build`.
- **Issue:** `#706`
- **Branch:** `issue-706-phase5a-sales-pos-returns-backend`
- **Base `main` SHA:** `6a4e03d98b690cb01fdaa69f3dd14827e358c551`
- **Schema Migration:** `v7` (`0007_sales_pos_drafts_returns`) — backward-compatible `ALTER TABLE` extensions to `sales` & `sale_lines` plus new tables `sale_line_allocations`, `sale_payments`, `sale_drafts`, `sales_returns`, `sales_return_lines`, system GL accounts `SALES_DISCOUNT`, `SALES_RETURNS`, `ROUNDING_DIFF`, and sequences `inv_seq` (seeded from pre-existing `sale_seq`) & `sr_seq`.

---

## 1. Zero-Gap D20 Route / Business Rule → Test Matrix

| # | Route / Business Rule / Invariant | Test File & Case | Live Frontend Contract Decoder | Actual Result |
|---|---|---|---|---|
| 1 | `GET /api/v1/sales/pos-products` — LEGACY ID-keyset pagination, active-only filter, offer price resolution, category/brand/stockStatus filters, unit-profile barcode lookup, Bangla/Unicode search, SQL `LIKE` `%` escaping, `allow_negative_stock` ON/OFF (`ALLOW`/`BLOCK`), `inventory.cost.view` redaction of `purchasePriceMinor` | `worker/test/phase5aSalesPosReturns.test.ts` — Test 1 & Test 9; `tests/workerPhase5aContract.test.ts` | `decodePosProductsForMode(..., 'LEGACY')` (`src/integration/saleMapping.ts`) | **PASS** |
| 2 | `GET /api/v1/sales/pos-products?rankingMode=GLOBAL_V2` — deterministic relevance ranking (`0..1010`), `v2.<score>.<ulid>.<24hex>` cursor pagination & query fingerprint mismatch `400` | `worker/test/phase5aSalesPosReturns.test.ts` — Test 1 & Test 9; `tests/workerPhase5aContract.test.ts` | `decodePosProductsForMode(..., 'GLOBAL_V2')` (`src/integration/saleMapping.ts`) | **PASS** |
| 3 | `GET /api/v1/customers/:id/standing` — journal-derived independent `dueMinor` (`AR`) & `advanceMinor` (`CUSTOMER_ADVANCE`), `creditLimitMinor`, open unpaid invoices, invalid ULID `400`, missing/non-customer `404`, RBAC `party.customer.view` `403`, cross-tenant `404` | `worker/test/phase5aSalesPosReturns.test.ts` — Test 3, Test 6, Test 7, Test 9 | `decodeCustomerStanding` (`src/integration/saleMapping.ts`) | **PASS** |
| 4 | `GET /api/v1/sales/drafts` — non-posting draft list (8-key rows), zero ledger/stock rows, RBAC `sale.invoice.view` | `worker/test/phase5aSalesPosReturns.test.ts` — Test 2, Test 7 | `decodeSaleDrafts` (`src/integration/saleMapping.ts`) | **PASS** |
| 5 | `POST /api/v1/sales/drafts` — exact 8-key `201` envelope (no invented `version`/`updatedAt`), keyed `Idempotency-Key` replay & `409 IDEMPOTENCY_KEY_REUSED`, opaque cart security (`data:` URI, `__proto__`/`constructor`, depth `>40`, JSON `>120KB`, payload `>160KB` → `413`), zero ledger/stock effect | `worker/test/phase5aSalesPosReturns.test.ts` — Test 2, Test 9; `tests/workerPhase5aContract.test.ts` | `decodeSavedSaleDraft` (`src/integration/sale-draft-writes.ts`) | **PASS** |
| 6 | `GET /api/v1/sales/drafts/:id` & `PUT /api/v1/sales/drafts/:id` — exact 10-key detail (`version`, exact ms `updatedAt`), CAS `expectedVersion` increment (`version + 1`) & `409 VERSION_CONFLICT`, `400`/`404` guards, cross-tenant `404` | `worker/test/phase5aSalesPosReturns.test.ts` — Test 2, Test 7, Test 9 | `decodeSaleDraftDetail` (`src/integration/sale-draft-writes.ts`) | **PASS** |
| 7 | `DELETE /api/v1/sales/drafts/:id` — non-posting delete, idempotent `404` on repeat, invalid ULID `400` | `worker/test/phase5aSalesPosReturns.test.ts` — Test 2, Test 9 | `{ data: { deleted: true, id } }` | **PASS** |
| 8 | `POST /api/v1/sales` — atomic `transactionSync`: system-reserved Walk-In customer auto-provision, walk-in no-due/no-dueDate/no-advance/no-non-cash-change guards, multi-unit independent pricing (`product_unit_profiles` conversion to base milli), FIFO multi-layer `stock_lots` consumption & `sale_line_allocations`, line + prorated invoice discounts, whole-taka `ROUNDING_DIFF` reconciled into `sale_lines.net_amount_minor`, split CASH+MFS/BANK tender, cash change vs customer advance, credit limit warning, atomic `draftId` consumption, `Idempotency-Key` replay/mismatch, balanced double-entry journal (`SUM = 0`) | `worker/test/phase5aSalesPosReturns.test.ts` — Test 3, Test 4, Test 5, Test 7, Test 8, Test 9 | `decodeSalesInvoiceDetail` (`src/integration/sales-invoice-detail.ts`) | **PASS** |
| 9 | `POST /api/v1/sales` — `allow_negative_stock` toggle OFF (`409 INSUFFICIENT_STOCK`) vs ON (`NEGATIVE` allocation, `isProvisionalCost: true`, warning), inactive product/customer (`409`), LOAN payment rejected (`400`), 100%-discounted zero-total sale (`grandTotalMinor = 0`), safe-integer overflow bounds (`MAX_MONEY_MINOR`, `MAX_QTY_MILLI`, `totalCogsMinor`, `nextStock` → `400`) | `worker/test/phase5aSalesPosReturns.test.ts` — Test 4, Test 8, Test 9 | `decodeSalesInvoiceDetail` | **PASS** |
| 10 | `GET /api/v1/sales` — UNWRAPPED `{ items, nextCursor, totals }`, filters (`search`, `partyId`, `fromDate`, `toDate`, `unpaidOnly`, `origin`, `cursor`, `limit`), ageing buckets (`NOT_DUE`, `D1_30`, `D31_60`, `D61_90`, `D90_PLUS`), voided exclusion from monetary totals, 100%-discounted `grandTotalMinor = 0` accuracy | `worker/test/phase5aSalesPosReturns.test.ts` — Test 3, Test 8, Test 9; `tests/workerPhase5aContract.test.ts` | `decodeSalesInvoices` (`src/integration/sales-invoices.ts`) | **PASS** |
| 11 | `GET /api/v1/sales/:id` — exact 30-key envelope + optional `cogsMinor`/`profitMinor`/line `costMinor` strictly OMITTED & `unitCostUsed: null` without `inventory.cost.view` (including on `POST` + idempotency replay!), live `receipts[]` join from Phase 4C `customer_payments` | `worker/test/phase5aSalesPosReturns.test.ts` — Test 3, Test 7, Test 8, Test 9 | `decodeSalesInvoiceDetail` (`src/integration/sales-invoice-detail.ts`) | **PASS** |
| 12 | `POST /api/v1/sales/:id/void` — CAS `expectedVersion` (`409`), blocked by active customer receipts (`409 SALE_HAS_RECEIPTS`) or posted returns (`409 SALE_HAS_RETURNS`), double-void rejected (`409 ALREADY_VOIDED`), anti-oracle non-disclosing `403` when caller lacks `cash.account.view`/`bank.account.view`, MOD-005 closed-date check on original `business_date`, exact negative-stock deficit netting & lot restoration maintaining `SUM(OPEN OWNED lots) === max(0, stock_qty_milli)`, negated mirror GL journal (`SUM = 0`) | `worker/test/phase5aSalesPosReturns.test.ts` — Test 5, Test 6, Test 7, Test 8, Test 9 | `decodeSalesInvoiceDetail` | **PASS** |
| 13 | `GET /api/v1/sales-returns/returnable/:saleId` — requires `sale.return.create`, exact sold/returned/returnable quantities & values, zero-value `returnable: false`, role `refundLimit` (`perReturnMinor`, `perDayMinor`, `usedTodayMinor`), voided sale `409` | `worker/test/phase5aSalesPosReturns.test.ts` — Test 6, Test 7, Test 8, Test 9 | `decodeReturnableSale` (`src/integration/returns.ts`) | **PASS** |
| 14 | `POST /api/v1/sales-returns` — requires `sale.return.create` + refund account visibility, partial + final returns (zero penny drift), due settlement before customer advance, walk-in no-credit guard (`400`), role per-return & dual-bucket (`operational_date` + `business_date`) daily cash refund caps (`403`) + future-date rejection (`400`), bank refund bypasses cash cap, rounded-down & rounded-up invoice exact reconciliation, negative-stock deficit netting on returned lots, balanced `SALES_RETURNS` + `INVENTORY`/`COGS` journal (`SUM = 0`), MOD-005 drawer check, `Idempotency-Key` replay | `worker/test/phase5aSalesPosReturns.test.ts` — Test 4, Test 5, Test 6, Test 7, Test 8, Test 9 | `ServerSalesReturn` (verified via `decodeSalesReturnHistory`) | **PASS** |
| 15 | `GET /api/v1/sales-returns` & `GET /api/v1/sales-returns/:id` — UNWRAPPED `{ returns, nextCursor, totalValueMinor, totalRefundMinor }`, cursor pagination, detail read, `400`/`404`/`403` guards | `worker/test/phase5aSalesPosReturns.test.ts` — Test 6, Test 7, Test 9 | `decodeSalesReturnHistory` (`src/integration/sales-return-history.ts`) | **PASS** |
| 16 | Atomicity, Physical Isolation & Schema Upgrade — real mid-transaction `transactionSync` rollback via `stub.postSale(..., { failAfterJournal: true })` (zero partial sales/lines/allocations/payments/journals/stock/drafts deleted), two-tenant physical isolation, real `v6 -> v7` migration under `PRAGMA foreign_keys = ON` preserving pre-v7 rows & `sale_seq -> inv_seq` continuity | `worker/test/phase5aSalesPosReturns.test.ts` — Test 7 | Direct SQLite DO assertions | **PASS** |

---

## 2. Executed D20 Istanbul Coverage Summary

Executed command: `npm run test:worker:coverage` (11/11 test files, **84/84 tests passed**, exit code `0`):

| Metric | Actual | D20 Floor | Margin | Status |
|---|---:|---:|---:|---|
| **Statements** | **95.89%** (`6993/7292`) | `>= 90.00%` | `+5.89%` | **PASS** |
| **Branches** | **87.75%** (`4409/5024`) | `>= 85.00%` | `+2.75%` | **PASS** |
| **Functions** | **98.23%** (`893/909`) | `>= 95.00%` | `+3.23%` | **PASS** |
| **Lines** | **96.41%** (`6719/6969`) | `>= 90.00%` | `+6.41%` | **PASS** |

Phase 5A module coverage:
- `worker/src/domain/salesValidation.ts`: **99.49% stmts / 97.56% branches / 100.00% funcs / 99.73% lines**
- `worker/src/tenant/saleStore.ts`: **95.88% stmts / 85.37% branches / 96.87% funcs / 96.81% lines**
- `worker/src/sales/routes.ts`: **100.00% stmts / 100.00% funcs / 100.00% lines**
- `worker/src/tenant/migrations.ts`: **100.00% stmts / 100.00% branches / 100.00% funcs / 100.00% lines**

---

## 3. Adversarial Security & Accounting Review Trail

1. **Round 1 (Independent Adversarial Review):** Identified **3 × P0, 3 × P1, 1 × P2**:
   - **P0-1:** Whole-taka `ROUNDING_DIFF` vs `sale_lines.net_amount_minor` mismatch on returns (enabled cash extraction on rounded-down sales & stuck due on rounded-up sales) → **Fixed** via `distributeRoundingIntoLines` ensuring `SUM(sale_lines.net_amount_minor) === grandTotalMinor`.
   - **P0-2:** `voidSaleTx` stock-lot restoration did not net negative-stock deficits or create tracked lots when voiding `NEGATIVE` allocations after restock → **Fixed** via deficit netting + lot capacity capping + `SALE_VOID` lot creation.
   - **P0-3:** Daily cash refund cap (`cash_refund_per_day_minor`) could be bypassed by varying `businessDate` → **Fixed** via `sales_returns.operational_date`, dual-bucket `Math.max(usedTodayMinor, usedOnBizDate)`, and future `businessDate > todayDate` rejection.
   - **P1-4:** 100%-discounted sales fell back to `subtotal_minor` in read paths → **Fixed** via `resolveSaleGrandTotalMinor` and updated SQL `totals` query.
   - **P1-5:** `voidSaleTx` exposed missing vs inaccessible account-type existence oracle → **Fixed** with identical non-disclosing `403 FORBIDDEN`.
   - **P1-6:** Unbounded line/payment/refund safe-integer sums → **Fixed** with `MAX_MONEY_MINOR` & `MAX_QTY_MILLI` validation and `assertSafeMoneyTotal`.
   - **P2-7:** `inv_seq` initialized to `0` instead of `sale_seq`, and `readReturnableSale` flagged zero-value lines `returnable: true` → **Fixed**.
2. **Round 2 (Fresh Closing Verifier):** Confirmed all 7 Round 1 fixes closed; identified **1 × P1** (unguarded `totalCogsMinor` accumulation in `postSaleTx`) and **1 × P2** (`MAX_QTY_MILLI` guards on `baseQtyMilli` and `nextStock` in `postSaleTx`/`postSalesReturnTx`) → **Fixed** & regression-tested in Test 8.
3. **Final Closing Verification:** **CLEAR** (zero remaining P0/P1/P2 findings).

---

## 4. Verification Commands & Exit Codes

| Command | Result | Exit Code |
|---|---|---:|
| `npm run typecheck:worker` | Zero TypeScript errors | `0` |
| `npm run test:worker:coverage` | 11/11 files, 84/84 `workerd` tests, D20 coverage `95.89/87.75/98.23/96.41` | `0` |
| `node --experimental-strip-types --test tests/workerAuthContract.test.ts tests/workerPhase2Contract.test.ts tests/workerPhase3Contract.test.ts tests/workerPhase4Contract.test.ts tests/workerPhase4cContract.test.ts tests/workerPhase5aContract.test.ts` | All contract tests pass | `0` |
| `npx tsc --noEmit` | Zero frontend TypeScript errors | `0` |
| `npm run lint` | 0 errors | `0` |
| `npm run check:ui-contract` | UI design & control contracts pass | `0` |
| `npm test` | Full root unit test suite passes | `0` |
| `npm run build` | Production Vite build succeeds | `0` |
| `npx wrangler deploy --dry-run --outdir /tmp/hisabiq-cf-dryrun-5a` | Worker bundle `732.19 KiB / gzip 127.52 KiB`, all 4 bindings verified | `0` |
