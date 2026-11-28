# Phase 5D Evidence — Connected Purchases, 30-Day Drafts, Landed Costs, Void & Purchase Returns UI + Wrangler Dev Playwright E2E

**Issue:** `#712`  
**Branch:** `issue-712-phase5d-connected-purchases-ui`  
**Base `main` SHA:** `ada6465096ed0cf91845fa90a96dd97ab75a94e4`  
**Architecture Governance:** D19 (Cloudflare Workers + per-business SQLite `TenantDO` + shared Control D1 + R2), D20 (Exhaustive testing & coverage), Gemini Neon `/super-build`, HisabIQ UI Control (36px/48px) & Table Typography (13/12/11px) & POS/Purchase Cart Contracts.

---

## 1. Scope Delivered

1. **Strict Connected Purchase Write/Action Protocol ([`src/integration/purchase-writes.ts`](../../../src/integration/purchase-writes.ts)):**
   - Pure module (zero React/DOM/preview imports) implementing canonical RBAC predicates matching `worker/src/tenant/purchaseStore.ts`:
     - `canViewPurchases` (`purchase.bill.view`), `canCreatePurchase` (`purchase.bill.create`), `canViewPurchaseSuppliers` (`party.supplier.view`), `canViewPurchaseProducts` (`catalog.product.view`), `canViewPurchaseCosts` (`inventory.cost.view`)
     - Split draft RBAC matching exact Worker read vs write gates: `canViewPurchaseDrafts` (`purchase.bill.view && inventory.cost.view`), `canSavePurchaseDraft` (`purchase.bill.create && inventory.cost.view`), `canManagePurchaseDrafts` (all three)
     - `canAddPurchaseLandedCost`, `canVoidPurchase`, `canCreatePurchaseReturn` (`purchase.return.create && inventory.cost.view`), `canViewPurchaseReturns`, `hasAnyPurchasesAccess`
   - Exact BigInt integer poisha / scale-3 qty-milli / scale-4 `actualUnitCost` calculations:
     - `computePurchaseLineTotalMinor`, `computePurchaseTotals` (separating directly-paid landed costs from supplier-billed accrued AP grand total, computing `dueMinor` and `advanceMinor`), `computePurchaseReturnLineValue` (matching Worker proportional half-up + final-lot plug), `formatActualUnitCost`, `wireMoneyAccountCode` (`CASH:<id>` for `CASH`, `BANK:<id>` for BOTH `BANK` and `MFS`).
   - Strict fail-closed API transports with ULID `operationId` (`Idempotency-Key`), AbortSignal timeouts, and strict decoders:
     - `postConnectedPurchase` (`POST /api/v1/purchases`)
     - `addConnectedPurchaseLandedCost` (`POST /api/v1/purchases/:id/landed-costs`)
     - `voidConnectedPurchase` (`POST /api/v1/purchases/:id/void`, verifies `status === 'VOIDED'`)
     - `readReturnablePurchase` (`GET /api/v1/purchase-returns/returnable/:purchaseId`, `decodeReturnablePurchase`)
     - `postConnectedPurchaseReturn` (`POST /api/v1/purchase-returns`, fail-closed on non-null `receiptAccountCode` when `receivedMinor === 0`, `decodePurchaseReturnEnvelope`)

2. **Connected Purchase Editor Workspace ([`src/integration/ConnectedPurchaseEditorWorkspace.tsx`](../../../src/integration/ConnectedPurchaseEditorWorkspace.tsx), `/app/purchases/new`):**
   - Active supplier selector (`readPurchaseSuppliers`), bill ref, business/due date, notes (`maxLength={1000}`).
   - Searchable Product Combobox (`role="combobox"`, conditional `aria-controls`, `aria-activedescendant`, `ArrowDown`/`ArrowUp`/`Enter`/`Escape`, `scrollIntoView`, `blurTimerRef` cleanup, server-backed Bangla `nameBn` search preserving server results verbatim).
   - Inline editable Purchase Cart (`data-erp-table`, `data-table-helper`, 36px controls, multi-unit `purchaseUnitId` conversion selector with automatic unit cost scaling and base-unit preview, optional batch expiry).
   - Inline Landed Costs editor (`TRANSPORT|LABOUR|LOADING|DELIVERY|CUSTOMS|OTHER`, `BY_VALUE|BY_QTY|MANUAL`, paid Cash/Bank/MFS account vs accrued Supplier AP, manual per-line allocations with equal auto-split).
   - Bill discount & split payments (`CASH`/`BANK`/`MFS`) with MOD-005 tracked-drawer Cash Session ON gating across both cash payments AND cash-paid landed costs.
   - 30-Day Non-Posting Purchase Drafts: Save Draft (`createPurchaseDraft` with ULID `operationId`), Update Draft (`updatePurchaseDraft` with CAS `expectedVersion`), Resume Draft (`?draft=<ulid>`), and automatic atomic draft deletion on purchase post (`draftId`).
   - 48px terminal completion CTA (`data-erp-workflow-action="complete"`, `Post Purchase Bill`) + confirmation receipt dialog (`View Bill Details` gated on `canViewPurchases`).

3. **Connected Purchases & Returns Workspace ([`src/integration/ConnectedPurchasesWorkspace.tsx`](../../../src/integration/ConnectedPurchasesWorkspace.tsx), `/app/purchases`):**
   - **Purchase Bills Tab:** cost-gated KPI strip (`—` when lacking `inventory.cost.view`), search/supplier/date/settlement (`ALL|UNPAID|PAID`) filters, cursor pagination, and Purchase Detail Dialog (`?purchase=<ulid>`).
   - **Drafts & 30-Day Recycle Bin Tab (`?tab=drafts`):** Active & 30-day Deleted views, CAS Recycle, CAS Restore, and Resume into editor (`canViewDrafts` / `canEditDrafts`).
   - **Purchase Returns Tab (`?tab=return` / `?tab=return-history` / `?tab=returns`):** return history KPIs, cursor pagination, and return detail inspection.
   - **Purchase Detail Actions:** dual cost redaction (server omission + `inventory.cost.view`), Add Later Landed Cost dialog (with MOD-005 Cash Session ON gating), Create Purchase Return dialog (capped at `min(qtyReturnable, qtyRemainingInLot)`, `Max` shortcut, immediate refund vs supplier payable credit, MOD-005 Cash Session ON gating, 48px `data-erp-workflow-action="complete"` CTA), and Void Purchase dialog (CAS `expectedVersion` + reason).
   - Independent per-action `AbortController` + generation refs (`draftAction`, `landed`, `void`, `returnable`, `returnSubmit`) and `cashRefreshRef` syncing TopBar Cash Drawer after all 4 cash-affecting mutations.

4. **Shell Wiring & CI:**
   - Activated `purchases` as `'live'` in [`src/integration/moduleRegistry.ts`](../../../src/integration/moduleRegistry.ts) (keeping `expenses` `'pending'`).
   - Lazy-loaded both purchase workspaces in [`src/integration/ConnectedAppShell.tsx`](../../../src/integration/ConnectedAppShell.tsx) and added permission-gated **Purchases & Returns** dashboard shortcut.
   - Wired `npm run test:e2e:phase5d` into [`package.json`](../../../package.json) and [`.github/workflows/cloudflare-worker-ci.yml`](../../../.github/workflows/cloudflare-worker-ci.yml).

---

## 2. Business Scenario → Test Case → Actual Result Matrix

| # | Business Scenario / Rule | Test File & Case | Actual Result |
|---|---|---|---|
| 1 | Module registry activates `/app/purchases` & `/app/purchases/new` while keeping `/app/expenses` pending | `tests/phase5dConnectedPurchases.test.ts` (test 1) | PASS |
| 2 | Canonical Worker RBAC predicates (view, create, suppliers, products, costs, split draft view/save/manage, landed cost, void, return view/create) | `tests/phase5dConnectedPurchases.test.ts` (test 2) | PASS |
| 3 | Exact BigInt purchase math: directly-paid vs accrued landed cost AP separation, `dueMinor`, `advanceMinor`, scale-4 `actualUnitCost`, `CASH`/`BANK`/`MFS` wire codes | `tests/phase5dConnectedPurchases.test.ts` (test 3) | PASS |
| 4 | Purchase return line valuation: proportional half-up rounding & final-lot exact plug | `tests/phase5dConnectedPurchases.test.ts` (test 4) | PASS |
| 5 | `postConnectedPurchase`, `addConnectedPurchaseLandedCost`, `voidConnectedPurchase`, `readReturnablePurchase`, `postConnectedPurchaseReturn` strict headers, payloads & decoders | `tests/phase5dConnectedPurchases.test.ts` (tests 5–7) | PASS |
| 6 | Fail-closed negative client validation: `LOAN:<id>` rejection, invalid date `2026-02-30`, duplicate `purchaseLineId`, non-null `receiptAccountCode` on `receivedMinor: 0`, credit-only return, non-`VOIDED` response rejection | `tests/phase5dConnectedPurchases.test.ts` (test 8) | PASS |
| 7 | Zero preview/demo store imports & zero `font-mono` on numeric values | `tests/phase5dConnectedPurchases.test.ts` (test 9) | PASS |
| 8 | Real Wrangler Dev E2E: Bangla (`মিনিকেট`) product search combobox, multi-unit `Box (12 Piece)` conversion & non-posting 30-day Purchase Draft save | `scripts/phase5d-connected-purchases-e2e.cjs` (PASS 1) | PASS |
| 9 | Real Wrangler Dev E2E: 30-day Draft Recycle → Deleted Bin → CAS Restore → Resume → CAS Update (`v4`) | `scripts/phase5d-connected-purchases-e2e.cjs` (PASS 2) | PASS |
| 10 | Real Wrangler Dev E2E: Inline MFS landed cost (`BANK:<id>`), split Cash+Bank payment, 48px CTA, `PUR-000001`, atomic draft deletion & persisted AP (`510,000`) / stock (`+12` Rice, `+5` Oil) verification | `scripts/phase5d-connected-purchases-e2e.cjs` (PASS 3) | PASS |
| 11 | Real Wrangler Dev E2E: Second unpaid purchase `PUR-000002` + Added-Later `LABOUR` (`BY_QTY`, ৳120 accrued) raising `extraCostMinor` (`32,000`) & AP (`522,000`) | `scripts/phase5d-connected-purchases-e2e.cjs` (PASS 4–5) | PASS |
| 12 | Real Wrangler Dev E2E: Purchase Return `PR-000001` (48px CTA, 2 Rice returned, stock `12→10`, ৳200 refund) & sidebar `?tab=return` verification | `scripts/phase5d-connected-purchases-e2e.cjs` (PASS 6) | PASS |
| 13 | Real Wrangler Dev E2E: Void `PUR-000002` with CAS & reason verifying `VOIDED` status & Oil stock reversal (`7→5`) | `scripts/phase5d-connected-purchases-e2e.cjs` (PASS 7) | PASS |
| 14 | Real Wrangler Dev E2E: Mobile `390×844` zero horizontal overflow + MOD-005 Cash Session ON gating (Editor cash blocked; Added-Later Landed Cost Cash blocked & Bank allowed) | `scripts/phase5d-connected-purchases-e2e.cjs` (PASS 8) | PASS |
| 15 | Real Wrangler Dev E2E: `Purchase Viewer No Cost` (`purchase.bill.view` only) sees zero cost/landed/action leakage; `Catalog Only` denied on `/app/purchases` & `/app/purchases/new` | `scripts/phase5d-connected-purchases-e2e.cjs` (PASS 9–10) | PASS |

---

## 3. Verification Commands & Independent Review Gate

- **Adversarial Review Round 1 (`research` subagent):** 0 P0, 7 P1, 5 P2 — all 12 findings fixed.
- **Closing Verifier (`research` subagent):** **CLEAR** (0 P0, 0 P1, 0 P2; all 12 fixes verified directly on disk).
- **Executed Commands:**
  - `node scripts/sync-design-guide.cjs --check` → exit `0`
  - `npx tsc --noEmit` → exit `0`
  - `npm run lint` → exit `0`
  - `npm run check:ui-contract` → exit `0`
  - `npm test` → **1,944 / 1,944 passed** (exit `0`)
  - `npm run test:e2e:phase5d` → **10 / 10 passed, 0 console/page/5xx errors** (exit `0`)
  - `npm run test:e2e:phase1b` → exit `0`
  - `npm run build && npx wrangler deploy --dry-run` → exit `0`
