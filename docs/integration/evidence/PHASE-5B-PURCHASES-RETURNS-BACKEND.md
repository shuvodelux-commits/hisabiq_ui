# Phase 5B Evidence — Cloudflare Worker Backend for MOD-008 Purchases, Purchase Drafts (30d Recycle/Restore), Landed Costs, Void, MOD-009 Purchase Returns & Supplier Bill Settlement

**Governance:** D19 (Cloudflare Workers + per-business SQLite `TenantDO`), D20 (Exhaustive Backend Business-Rule Testing & CI Coverage Gate), Gemini Neon `/super-build`.
**Issue:** `#708`
**Branch:** `issue-708-phase5b-purchases-returns-backend`
**Base SHA (`main`):** `e81eb90d3a50819a3b3178069703d384737ff67b`
**Migration Added:** `v8` (`0008_purchases_drafts_returns_landed_costs`) in `worker/src/tenant/migrations.ts`

---

## 1. Zero-Gap Route & Business-Rule → Test Matrix (D20)

| Route / RPC / Business Rule | Implementation File | Test File & Case | Verified Behavior & Result |
| --- | --- | --- | --- |
| `GET /api/v1/purchases/drafts` (`?state=active\|deleted`) | `worker/src/purchases/routes.ts`, `worker/src/tenant/purchaseStore.ts` (`listPurchaseDrafts`) | `worker/test/phase5bPurchasesReturns.test.ts` (Tests 1, 6, 8) | Live `decodePurchaseDraftList`, active/deleted split, 30-day expired filter, `purchase.bill.view` + `inventory.cost.view` RBAC (`403`) — **PASS** |
| `POST /api/v1/purchases/drafts` | `worker/src/tenant/purchaseStore.ts` (`createPurchaseDraftTx`) | `worker/test/phase5bPurchasesReturns.test.ts` (Tests 1, 7, 8), `tests/workerPhase5bContract.test.ts` | Body `operationId` ULID idempotency + optional matching `Idempotency-Key` guard (`400` mismatch, replay identical, `409` payload conflict), strict JSON cart guard (no `data:` URI / `__proto__` / depth / size), zero GL/stock posting, `inventory.cost.view` gate — **PASS** |
| `GET /api/v1/purchases/drafts/:id` | `worker/src/tenant/purchaseStore.ts` (`readPurchaseDraftDetail`) | `worker/test/phase5bPurchasesReturns.test.ts` (Tests 1, 8) | Live `decodePurchaseDraft`, invalid ULID `400`, missing `404`, `inventory.cost.view` gate `403` — **PASS** |
| `PUT /api/v1/purchases/drafts/:id` | `worker/src/tenant/purchaseStore.ts` (`updatePurchaseDraftTx`) | `worker/test/phase5bPurchasesReturns.test.ts` (Tests 1, 8) | CAS `expectedVersion` (`409`), rejects deleted draft (`409`), `savedAt >= createdAt`, increments version — **PASS** |
| `DELETE /api/v1/purchases/drafts/:id` (30d soft-delete recycle) | `worker/src/tenant/purchaseStore.ts` (`recyclePurchaseDraftTx`) | `worker/test/phase5bPurchasesReturns.test.ts` (Tests 1, 8) | CAS `expectedVersion`, sets `deletedAt` + exact `recoverableUntilEpochMs = Date.parse(deletedAt) + 30 * 86_400_000`, rejects already deleted (`409`) — **PASS** |
| `POST /api/v1/purchases/drafts/:id/restore` | `worker/src/tenant/purchaseStore.ts` (`restorePurchaseDraftTx`) | `worker/test/phase5bPurchasesReturns.test.ts` (Tests 1, 8) | CAS `expectedVersion`, restores deleted draft, rejects active (`409`) and expired > 30d (`409 DRAFT_RECOVERY_EXPIRED`) — **PASS** |
| `GET /api/v1/purchases` | `worker/src/tenant/purchaseStore.ts` (`listPurchases`) | `worker/test/phase5bPurchasesReturns.test.ts` (Tests 2, 6, 7) | Unwrapped `{ data, page: { nextCursor }, summary }` via live `decodePurchaseList`, SQL `LIKE` wildcard escaping (`%`), supplier/date/settlement (`ALL`/`UNPAID`/`PAID`)/cursor filters, overdue flag, strict `inventory.cost.view` field omission — **PASS** |
| `POST /api/v1/purchases` | `worker/src/tenant/purchaseStore.ts` (`postPurchaseTx`) | `worker/test/phase5bPurchasesReturns.test.ts` (Tests 2, 5, 6, 8), `tests/workerPhase5bContract.test.ts` | Atomic `transactionSync`: active SUPPLIER & active products, multi-unit Box→Piece conversion (`product_unit_profiles` + `conversion_unit_id` fallback), expiry warnings (missing expiry on tracked item & expired batch), invoice discount proration, inline landed costs (`BY_VALUE`, `BY_QTY`, `MANUAL`, rolled-in & separately paid), split CASH/BANK/DUE/SUPPLIER_ADVANCE payments, negative-stock deficit netting (`SUM(OPEN OWNED lots) === MAX(0, stock)`), MOD-005 ON/OFF cash drawer check, balanced GL `SUM = 0`, auto `draftId` cleanup, `Idempotency-Key` replay/mismatch, `inventory.cost.view` & account-type redaction on create & replay, real `failAfterJournal` rollback proof — **PASS** |
| `GET /api/v1/purchases/:id` | `worker/src/tenant/purchaseStore.ts` (`readPurchaseDetail`) | `worker/test/phase5bPurchasesReturns.test.ts` (Tests 2, 3, 6, 8) | Live `decodePurchase`, live-joined posted `supplier_payments` in `payments[]`, strict `inventory.cost.view` omission + `canViewAccountType` redaction of `paidAccountCode`/`paidAccountName`/`payments[]` — **PASS** |
| `POST /api/v1/purchases/:id/landed-costs` | `worker/src/tenant/purchaseStore.ts` (`addPurchaseLandedCostTx`) | `worker/test/phase5bPurchasesReturns.test.ts` (Tests 4, 8) | Post-receipt landed costs (`BY_VALUE`/`BY_QTY`/`MANUAL`, paid or AP-billed), exact proportional `inventoryShareMinor` vs `cogsShareMinor` split when lot partially sold, lot `actualUnitCost` recomputation, `Idempotency-Key` replay, balanced GL `SUM = 0`, `409` on voided purchase — **PASS** |
| `POST /api/v1/purchases/:id/void` | `worker/src/tenant/purchaseStore.ts` (`voidPurchaseTx`) | `worker/test/phase5bPurchasesReturns.test.ts` (Tests 3, 4, 5, 6, 8) | CAS `expectedVersion`, anti-oracle `403` for hidden account types, blocks void if returns exist (`409`), active supplier payments exist (`409`), added-later landed costs exist (`409`), lot consumed (`409`), or deficit-settled purchase has subsequent open lots (P0-1 `409`), MOD-005 drawer check on original `business_date`, exact stock/lot & GL reversal — **PASS** |
| `GET /api/v1/purchase-returns/returnable/:purchaseId` | `worker/src/tenant/purchaseStore.ts` (`readReturnablePurchase`) | `worker/test/phase5bPurchasesReturns.test.ts` (Tests 4, 5, 6, 8) | Live `decodeReturnablePurchase`, `purchase.return.create` + `inventory.cost.view` gate (`403`), `qtyReturnable` & `qtyRemainingInLot` & `actualUnitCost`, `409` on voided — **PASS** |
| `POST /api/v1/purchase-returns` | `worker/src/tenant/purchaseStore.ts` (`postPurchaseReturnTx`) | `worker/test/phase5bPurchasesReturns.test.ts` (Tests 4, 5, 8) | Enforces `qty <= Math.min(qtyReturnable, qtyRemainingInLot)`, final-lot cost plug (P2-1 zero ±1 poisha GL drift), landed-cost delta via `INVENTORY_ADJUSTMENT`, live GL `AP` payable clamp before `SUPPLIER_ADVANCE` (P1-3), MOD-005 cash drawer check on CASH receipt, balanced GL `SUM = 0`, `Idempotency-Key` replay — **PASS** |
| `GET /api/v1/purchase-returns` & `GET /api/v1/purchase-returns/:id` | `worker/src/tenant/purchaseStore.ts` (`listPurchaseReturns`, `readPurchaseReturnDetail`) | `worker/test/phase5bPurchasesReturns.test.ts` (Tests 4, 6, 8) | Unwrapped `{ returns, nextCursor, totalValueMinor, totalReceivedMinor }` via live `decodePurchaseReturnHistory`, cursor pagination, `inventory.cost.view` gate (`403`), `canViewAccountType` redaction of `receiptAccountCode`/`receiptAccountName` — **PASS** |
| `POST /api/v1/suppliers/payments` (`purchaseId` unlock) & `POST /api/v1/suppliers/payments/:id/void` | `worker/src/tenant/moneyStore.ts` (`recordSupplierPaymentTx`, `listSupplierPayments`, `voidSupplierPaymentTx`) | `worker/test/phase5bPurchasesReturns.test.ts` (Test 3) + `worker/test/phase4cMoneyCashCounter.test.ts` | Live `decodeSupplierPaymentEnvelope` & `decodeSupplierPaymentList`, supplier ownership `400`, voided/already-paid `409`, `allocations_json` persistence, updates `purchases.paid_minor`/`due_minor`, exact reversal on void — **PASS** |
| Multi-tenant isolation, `v7 → v8` migration & validation boundaries | `worker/src/tenant/migrations.ts`, `worker/src/domain/purchaseValidation.ts` | `worker/test/phase5bPurchasesReturns.test.ts` (Tests 6, 7), `tests/workerPhase5bContract.test.ts` | Two-tenant physical `TenantDO` isolation (`404`/empty), disposable `v1..v7 → v8` under `PRAGMA foreign_keys = ON` (`foreign_key_check = []`), safe-integer overflow bounds (`MAX_MONEY_MINOR`, `MAX_QTY_MILLI`) — **PASS** |

---

## 2. Adversarial Security & Accounting Review Log

- **Round 1 (independent `research` reviewer):** Identified **5 actionable findings (1 P0, 3 P1, 1 P2)**:
  - **P0-1:** `voidPurchaseTx` Guard 4 allowed voiding a deficit-netted purchase while subsequent open owned lots existed for the same product, breaking `SUM(OPEN OWNED lots) === MAX(0, stock_qty_milli)`. **Fixed** in `worker/src/tenant/purchaseStore.ts` (`voidPurchaseTx` Guard 4 checks `other_qty === 0` when `deficit_settled_milli > 0`) and regression-tested in Test 8.
  - **P1-1:** Purchase drafts (`/api/v1/purchases/drafts*`) and purchase returns (`/api/v1/purchase-returns*`) lacked `inventory.cost.view` gate, allowing `viewer`/`accountant`/custom roles without cost access to inspect purchase prices/unit costs. **Fixed** by enforcing `requirePerm(permissions, 'inventory.cost.view')` upfront on all 6 draft & 4 return handlers; regression-tested in Test 8.
  - **P1-2:** Purchase detail (`paidAccountCode`/`paidAccountName`/`payments[]`) and purchase returns (`receiptAccountCode`/`receiptAccountName`) exposed money-account details to callers lacking `cash.account.view`/`bank.account.view`. **Fixed** via `PurchaseDetailSnapshot` + `projectPurchaseDetail(snapshot, permissions)` (covering live reads, creates, landed-costs, voids, and idempotency replays) and `hydratePurchaseReturn(sql, row, permissions)`; regression-tested in Test 8.
  - **P1-3:** `postPurchaseReturnTx` could push GL `AP` into a positive debit balance after an unallocated supplier payment cleared `AP`. **Fixed** by capping GL `AP` debit to live supplier `apPayableMinor = Math.max(0, -apSigned)` and routing excess credit to `SUPPLIER_ADVANCE`; regression-tested in Test 8.
  - **P2-1:** Multiple partial returns on an unconsumed lot could strand ±1 poisha in GL `INVENTORY` from unit-cost rounding. **Fixed** with a final-lot cost plug (`Math.max(0, billedNetMinor + lot.landed_cost_total_minor - prior.cost)`) when clearing the last remaining unconsumed qty; regression-tested in Test 8.
- **Closing Verifier (fresh `research` subagent):** Verified all 5 fixes airtight and scanned full diff — **Verdict: CLEAR** (0 remaining P0/P1/P2 findings).

---

## 3. Executed Verification Commands & D20 Coverage Summary

1. `npm run typecheck:worker` → **exit 0**
2. `npm run test:worker:coverage` → **exit 0** (**12/12 files, 92/92 tests passed**)

| Scope | Statements | Branches | Functions | Lines | D20 Floor |
| --- | --- | --- | --- | --- | --- |
| **All `worker/src/**/*.ts`** | **96.14%** (8209/8538) | **88.03%** (5070/5759) | **98.36%** (1024/1041) | **96.62%** (7898/8174) | ≥90 / ≥85 / ≥95 / ≥90 (**PASS**) |
| `worker/src/tenant/purchaseStore.ts` | **96.13%** | **87.08%** | **98.30%** | **96.52%** | Exceeds all 4 floors |
| `worker/src/domain/purchaseValidation.ts` | **99.37%** | **97.78%** | **100.00%** | **99.36%** | Exceeds all 4 floors |
| `worker/src/purchases/routes.ts` | **100.00%** | 53.84% (`?? ''` Hono param fallback) | **100.00%** | **100.00%** | 100% route lines |
| `worker/src/tenant/moneyStore.ts` | **96.98%** | **90.23%** | **100.00%** | **97.00%** | Exceeds all 4 floors |
| `worker/src/tenant/migrations.ts` | **100.00%** | **100.00%** | **100.00%** | **100.00%** | 100% |

3. `node --experimental-strip-types --test tests/worker*Contract.test.ts` (incl. `tests/workerPhase5bContract.test.ts`), `npx tsc --noEmit`, `npm run lint`, `npm run check:ui-contract`, `npm test`, `npm run build`, `npx wrangler deploy --dry-run` → **all exit 0** (verified on final head).
