# Phase 7C-1 (MOD-013) — Warranty Claims, Loaners, Permanent Replacement Accounting, Serial Lifecycle & D20 Evidence

- **Issue:** `#735`
- **Branch:** `issue-735-phase7c1-warranty-serials-backend`
- **Base `main` SHA:** `16014388805a2e0411708f1222ffa6a3fbca554e`
- **Governance:** D19 (Cloudflare Workers + per-business SQLite `TenantDO` + shared Control D1 + R2), D20 (Exhaustive Backend Business-Rule Testing + Istanbul Coverage Floor `90/85/95/90`), Gemini Neon `/super-build` (`vendor/super-board @ d0b7d5a6850614ca809477c1af43d5d7da408726`, Draft PR only)
- **Super Build Preflight:** `df -h /` = `83G` free (`≥ 23 GB`), clean isolated branch atop `origin/main`
- **Locked Owner Decisions (`W1`–`W5`) & Scope Boundaries:**
  - **W1 (Two-PR Split):** Ship **Phase 7C-1** (Worker backend, TenantDO Migration 13, accounting/serial integrity guards, and D20 Workers-runtime tests) as a Draft PR first while preserving `src/integration/moduleRegistry.ts` `warranty: 'pending'`.
  - **W2 (4-Stage Warranty FSM & Timeline):** `RECEIVED → SENT_TO_SUPPLIER → SETTLED | REJECTED` (plus direct `RECEIVED → SETTLED | REJECTED`), monotonic CAS `version`, immutable `warranty_claim_events` timeline, handling (`SHOP` / `COURIER` / `SUPPLIER`), route (`NONE` / `COURIER` / `DIRECT_SUPPLIER`), courier/supplier metadata, `expectedDate`, and settlement details.
  - **W3 (Loaners, FIFO Replacement, Supplier Recovery, Refunds & Policy Gates):** Temporary loaners (`AVAILABLE ↔ LOANED` with zero GL posting, auto-return on close unless converted directly to permanent replacement), FIFO `REPLACE` (`DR WARRANTY_EXPENSE / CR INVENTORY` + `REPLACED` serial binding + cost-redacted projections), supplier `recoveryMinor` (`DR <CASH|BANK|MFS> / CR WARRANTY_EXPENSE`), `REFUND` (AR-capped + `CUSTOMER_ADVANCE` credit overflow; walk-in store credit blocked `400 WALK_IN_CREDIT_NOT_ALLOWED`; `WARRANTY_REFUND_EXCEEDS_VALUE` `409`), MOD-005 cash-session ON/OFF drawer checks, and accounting period close enforcement.
  - **W4 (Full Serial Lifecycle):** Dedicated serial recording & progress (`POST /api/v1/serials`, `GET /api/v1/serials/progress/:purchaseId`, `GET /api/v1/serials/available/:productId`), purchase inline serials (respecting multi-unit conversion & negative prior stock `deficit_settled_milli`), sale serial binding (`OWN_STOCK` `SOLD`), sales return lot isolation (`SALES_RETURN` lot), purchase return `AND lot_id = ?` scoping, void serial guards & restores, serialized & non-serialized warranty claims, and `tracks_serial` / adjustment locks.
  - **W5 & Explicit Exclusions:** Vendors (`MOD-011`) and Reports remain strictly untouched and excluded (`vendors: 'pending'`, `'vendors-v2': 'pending'`, `reports: 'pending'`).

---

## 1. Delivered Capabilities

1. **TenantDO Migration 13, Backup/Period Reset & Recycle Bin Parity (`worker/src/tenant/migrations.ts`, `worker/src/domain/permissions.ts`, `worker/src/tenant/backupPeriodStore.ts`, `worker/src/tenant/recycleBinStore.ts`):**
   - Added `WARRANTY_EXPENSE` (`5040`, Expense) to `DEFAULT_GL_ACCOUNTS` (`permissions.ts`) and Migration `13` (`0013_warranty_serials`: `inventory_units`, `warranty_claims`, `warranty_claim_events`, indexes, `WARRANTY_EXPENSE` account seed, and `wrn_seq = '0'`). Preserved legacy `product_serials` cleanly on live `v12 → v13` upgrades under `PRAGMA foreign_keys = ON`.
   - Updated `CURRENT_SCHEMA_VERSION = 13`, parent-first `BACKUP_TABLES_PARENT_FIRST`, child-first `RESET_WIPE_TABLES_CHILD_FIRST`, `wrn_seq` in `RESET_SEQUENCE_KEYS`, and legacy `<= v12` restore backfills (`WARRANTY_EXPENSE`, `qt_seq`, `wrn_seq`).
   - Added `inventory_units` and `warranty_claims` reference checks to `PRODUCT` hard-purge in `recycleBinStore.ts` to protect FK integrity.
2. **Warranty & Serial HTTP Endpoints + Validation (`worker/src/warranty/routes.ts`, `worker/src/domain/warrantyValidation.ts`, `worker/src/tenant/warrantyStore.ts`, `worker/src/tenant/TenantDO.ts`, `worker/src/index.ts`):**
   - Mounted `/api/v1/serials`, `/api/v1/serials/progress/:purchaseId`, `/api/v1/serials/available/:productId`, `/api/v1/warranty-claims/lookup`, `/api/v1/warranty-claims`, `/api/v1/warranty-claims/:id`, and `/api/v1/warranty-claims/:id/move` (`lookup` registered strictly ahead of `/:id`).
   - Enforced strict JSON key allowlists, streaming body limits, query-param validation, calendar-date math, `MAX_MONEY_MINOR` bounds, `Idempotency-Key` replay/`409` mismatch protection, CAS `expectedVersion` (`409 VERSION_CONFLICT`), RBAC permission checks, `party.customer.view` phone privacy, `inventory.cost.view` cost withholding, cash/bank/MFS account visibility redaction (top-level AND `events[].meta`), `LOAN` account exclusion (`400`), and `transactionSync` rollback atomicity.
3. **Full Serial Lifecycle, Double-Refund Prevention & Product Locks (`worker/src/tenant/purchaseStore.ts`, `worker/src/domain/purchaseValidation.ts`, `worker/src/tenant/saleStore.ts`, `worker/src/domain/salesValidation.ts`, `worker/src/tenant/productStore.ts`, `worker/src/tenant/inventoryStore.ts`):**
   - Purchases enforce multi-unit base qty & `deficit_settled_milli` bounds on inline serials; `recordPurchaseSerialsTx` / `readPurchaseSerialProgress` exclude warranty-settled `RETURNED` rows (`sale_id IS NOT NULL`) so warranty replacements/refunds cannot create phantom serial capacity.
   - Purchase returns scope serials strictly to `purchase_line_id = ? AND lot_id = ? AND status = 'AVAILABLE'`, preventing cross-lot returns of `SALES_RETURN`-restored serials.
   - Sales returns and `readReturnableSale` clamp serialized returnable quantities by live `SOLD` serials, deduct active & refunded non-serial warranty quantities and `WARRANTY_REFUND` values, preserve `decodeReturnableSale` invariants, and use `isFullLineReturned = prior.qty + reqLine.qty === saleLine.qty_milli` for both `valueMinor` and `costMinor` (preventing single-unit sales returns from absorbing full line remaining value while active/partial warranty claims exist).
   - `updateSimpleProductTx` and `updateRichProductTx` throw `409 SERIAL_TRACKING_LOCKED` if `tracksSerial` toggles with non-zero stock (positive or negative) or non-`VOID` serial units; `createInventoryAdjustmentTx` throws `409 SERIALIZED_ADJUSTMENT_UNSUPPORTED` on serial-tracked products.
4. **Global Search & Daybook Integration (`worker/src/tenant/opsStore.ts`, `src/integration/ops.ts`):**
   - Extended `GET /api/v1/search` with permission-gated `warrantyClaims` results (matched cleanly in `decodeGlobalSearchEnvelope` while maintaining backward compatibility for callers expecting omitted empty sections).
   - Updated `GET /api/v1/daybook` so `'WARRANTY_REPLACEMENT'` requires both `sale.invoice.view` and `inventory.cost.view`, while `'WARRANTY_REFUND'` and `'WARRANTY_RECOVERY'` respect `sale.invoice.view` and cash/bank/MFS account visibility.

---

## 2. Route & Business Rule → Test Matrix (D20)

| Business Rule / Route | Test File & Case | Actual Result |
|---|---|---|
| Full serial lifecycle across purchases, incremental `POST /api/v1/serials`, `GET /api/v1/serials/progress/:purchaseId`, `GET /api/v1/serials/available/:productId`, FIFO sales binding, serialized sales returns (`SALES_RETURN` lot), purchase void guards (`409`) & sale void serial restoration | `worker/test/phase7c1WarrantySerials.test.ts` — Test 1 | PASS |
| 4-stage Warranty FSM (`RECEIVED → SENT_TO_SUPPLIER → SETTLED \| REJECTED`, direct close, loaner attach/swap/return, loaner-to-replacement conversion), `GET /api/v1/warranty-claims/lookup`, FIFO permanent `REPLACE` (`DR WARRANTY_EXPENSE / CR INVENTORY`), supplier `recoveryMinor`, customer `REFUND` (AR + `CUSTOMER_ADVANCE` split, walk-in credit block `400`), MOD-005 cash session ON/OFF, closed-period lock (`409`), balanced trial balance | `worker/test/phase7c1WarrantySerials.test.ts` — Test 2 | PASS |
| D20 security & RBAC privacy (`phone` withholding, cost redaction, non-disclosing `403`, cross-tenant DO isolation `404`), CAS concurrency (`409`), `transactionSync` fault-injection rollback, subscription `SUSPENDED` (`403`) / `EXPIRED` (`402`), Global Search (`GET /api/v1/search`) + `decodeGlobalSearchEnvelope`, `PRODUCT` recycle-bin purge guard, v12 JSON backup restore & live `v12 → v13` migration (`PRAGMA foreign_keys = ON`) | `worker/test/phase7c1WarrantySerials.test.ts` — Test 3 | PASS |
| Exhaustive HTTP `400`/`403`/`404`/`409` boundaries across all endpoints, filter queries (`status`, `handling`, `route`, `productId`, `search` LIKE-escaping, `loanerOpen`, `claimDate` bounds), cursor pagination, `LOAN` account exclusion (`400`), inactive/wrong supplier & warranty expiry guards | `worker/test/phase7c1WarrantySerials.test.ts` — Test 4 | PASS |
| Adversarial & closing-verifier regression suite: multi-unit Box purchase inline serials, partial purchase return + `/serials` capacity reduction, `SALES_RETURN` cross-lot purchase return rejection (`409 SERIAL_UNIT_UNAVAILABLE`) vs same-lot return (`201`), non-serial claim quota cap + `WARRANTY_REFUND_EXCEEDS_VALUE` + partial return proration (`returnValueMinor === 400_000`) alongside active/partial warranty claims, no phantom serial capacity after warranty `REPLACE` & `REFUND`, `deficit_settled_milli > 0` capacity cap (`409 SERIAL_COUNT_EXCEEDS_LINE_QTY`), Daybook `WARRANTY_*` cost/account RBAC, `events[].meta` account-code redaction, `readReturnableSale` serialized clamping, `SERIAL_TRACKING_LOCKED`, `SERIALIZED_ADJUSTMENT_UNSUPPORTED` | `worker/test/phase7c1WarrantySerials.test.ts` — Test 5 | PASS |
| Domain validation unit & control-char sanitization checks (`validateRecordPurchaseSerialsInput`, `validateCreateWarrantyClaimInput`, `validateMoveWarrantyClaimInput`, list query filters, `MAX_MONEY_MINOR` bounds, `cleanFilter` control chars) | `tests/phase7c1WarrantyValidation.test.ts` (`4/4` tests) | PASS |

---

## 3. Executed Verification Commands & Exit Codes

| Command | Exit Code | Result Summary |
|---|---|---|
| `npm run test:worker:coverage` | `0` | **18 / 18** test files, **127 / 127** Workers-runtime tests passed (`test/phase7c1WarrantySerials.test.ts`: **5 / 5** passed) |
| `npm run typecheck:worker` | `0` | 0 TypeScript errors across `worker/` |
| `node_modules/.bin/tsc --noEmit` | `0` | 0 TypeScript errors across root app & integration modules |
| `npm run lint` | `0` | 0 ESLint errors |
| `npm run check:ui-contract` | `0` | Design guide, UI design contract, focus, and ERP control checks passed |
| `npm test` | `0` | **1,981 / 1,981** Node unit & contract tests passed across 3 suites |
| `npm run build` | `0` | Vite production bundle built cleanly (`dist/`) |

---

## 4. D20 Istanbul Coverage Summary (`npm run test:worker:coverage`)

| Metric | Actual | D20 Minimum Floor | Status |
|---|---|---|---|
| **Statements** | **95.39%** (`14082 / 14762`) | `≥ 90%` | PASS |
| **Branches** | **86.30%** (`8471 / 9815`) | `≥ 85%` | PASS |
| **Functions** | **98.68%** (`1730 / 1753`) | `≥ 95%` | PASS |
| **Lines** | **95.98%** (`13627 / 14197`) | `≥ 90%` | PASS |

Per-module Istanbul coverage across Phase 7C-1 Worker files:
- `worker/src/warranty/routes.ts`: **100.00% stmts / 71.42% branches / 100.00% funcs / 100.00% lines**
- `worker/src/domain/warrantyValidation.ts`: **90.57% stmts / 88.34% branches / 100.00% funcs / 90.74% lines**
- `worker/src/tenant/warrantyStore.ts`: **95.30% stmts / 89.66% branches / 100.00% funcs / 96.03% lines**
- `worker/src/tenant/migrations.ts`: **100.00% stmts / 100.00% branches / 100.00% funcs / 100.00% lines**
- `worker/src/domain/permissions.ts`: **100.00% stmts / 100.00% branches / 100.00% funcs / 100.00% lines**
- `worker/src/domain/purchaseValidation.ts`: **98.51% stmts / 96.88% branches / 100.00% funcs / 98.48% lines**
- `worker/src/domain/salesValidation.ts`: **98.81% stmts / 96.99% branches / 100.00% funcs / 99.00% lines**
- `worker/src/tenant/purchaseStore.ts`: **96.32% stmts / 87.69% branches / 98.41% funcs / 96.66% lines**
- `worker/src/tenant/saleStore.ts`: **93.97% stmts / 84.73% branches / 98.63% funcs / 94.63% lines**
- `worker/src/tenant/opsStore.ts`: **93.79% stmts / 83.93% branches / 100.00% funcs / 93.53% lines**
- `worker/src/tenant/productStore.ts`: **93.57% stmts / 85.56% branches / 93.65% funcs / 93.84% lines**
- `worker/src/tenant/inventoryStore.ts`: **95.31% stmts / 88.95% branches / 100.00% funcs / 95.20% lines**
- `worker/src/tenant/backupPeriodStore.ts`: **94.23% stmts / 81.08% branches / 100.00% funcs / 94.92% lines**
- `worker/src/tenant/recycleBinStore.ts`: **91.68% stmts / 80.13% branches / 100.00% funcs / 92.06% lines**
- `worker/src/tenant/TenantDO.ts`: **94.94% stmts / 77.62% branches / 99.79% funcs / 95.59% lines**
- `worker/src/index.ts`: **94.73% stmts / 50.00% branches / 100.00% funcs / 94.73% lines**

---

## 5. Independent Adversarial Audit & Closing Verifier Log

- **Round 1 — Adversarial Code Reviewer (`1da602c73573c64daee701388c083156`):** Identified 8 findings (`1 P0`, `5 P1`, `2 P2`), all resolved and regression-tested:
  - **P0-1:** Non-serial claim quota cap + warranty/sales-return double-refund prevention (`warrantyStore.ts`, `saleStore.ts` `decodeReturnableSale` & `costMinor` residual).
  - **P1-2:** Purchase return & `deficit_settled_milli` serial capacity bounds (`warrantyStore.ts`, `purchaseStore.ts`).
  - **P1-3:** Purchase return serial query scoped by `AND lot_id = ?` (`purchaseStore.ts`).
  - **P1-4:** `tracks_serial` mutation locked on non-zero stock/units (`productStore.ts`) and manual adjustments blocked on serialized items (`inventoryStore.ts`).
  - **P1-5:** Daybook `'WARRANTY_REPLACEMENT'` gated behind `inventory.cost.view`, `'WARRANTY_REFUND'` / `'WARRANTY_RECOVERY'` gated behind `sale.invoice.view` & account permissions (`opsStore.ts`).
  - **P1-6:** `events[].meta` strips `recoveryAccountCode` / `refundAccountCode` when caller lacks account-view permission (`warrantyStore.ts` `projectWarrantyClaimDetail`).
  - **P2-7:** `readReturnableSale` clamps `qtyReturnable` by live `SOLD` serial count when `allLineUnits.length > 0` (`saleStore.ts`).
  - **P2-8:** Added full Workers-runtime assertions in `worker/test/phase7c1WarrantySerials.test.ts` Test 5.
- **Round 2 — Closing Verifier (`9916e3ce11f5d741a8aa22ed18821fe3`):** Caught **2 blocking bugs + 1 test gap** cleanly before PR creation:
  - **Blocking Bug #1 (`saleStore.ts:postSalesReturnTx`):** Replaced `isFinalReturn = reqLine.qty === qtyReturnable` with `isFullLineReturned = prior.qty + reqLine.qty === saleLine.qty_milli` for both `valueMinor` and `costMinor`, preventing single-unit sales returns from draining value reserved by active or partially-refunded non-serial warranty claims.
  - **Blocking Bug #2 (`warrantyStore.ts:recordPurchaseSerialsTx` & `readPurchaseSerialProgress`):** Filtered `inventory_units` `RETURNED` count by `AND sale_id IS NULL` (`r.status === 'RETURNED' && r.sale_id === null`) capped by `Math.floor(returnedMilli / 1000)`, ensuring warranty `REPLACE`/`REFUND` settlements never create phantom serial capacity.
  - **Regression Tests:** Added Sections 7–9 in `worker/test/phase7c1WarrantySerials.test.ts` Test 5 covering active & partial-refund warranty + partial sales return proration, warranty `REPLACE`/`REFUND` non-inflation, and `deficit_settled_milli > 0` enforcement.
- **Final Closing Verifier (`f56fb402a74d105dafcb5d9ae925c0bb`):** Re-verified all fixes, regression tests, migration/backup/recycle-bin parity, `warranty: 'pending'` in `moduleRegistry.ts`, and strict exclusion of Vendors (`MOD-011`) and Reports — verdict: **`VERDICT: CLEAR`**.
