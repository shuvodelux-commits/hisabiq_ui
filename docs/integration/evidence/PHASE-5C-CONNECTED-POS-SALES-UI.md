# Phase 5C — Connected UI & Playwright E2E for POS, Sale Drafts, Sales Invoices, Void & Sales Returns (MOD-007 & MOD-009)

Issue: #710 · Branch: `issue-710-phase5c-connected-pos-sales-ui` · Base: `main` @ `8c3d8754211abe1c46b8ed063a6dd983d53c0c0e`  
Architecture: **D19** (Cloudflare Workers + per-business `TenantDO` SQLite + shared D1 `CONTROL_DB`) & **Gemini Neon Super Build**. Draft PR only; no deploy, no merge.

## Scope implemented
- **Strict Connected Sales Write Adapters, RBAC & Exact Integer Poisha/Qty-Milli Math (`src/integration/sales-writes.ts`):**
  - Pure strict adapters (`postConnectedSale`, `voidConnectedSale`, `deleteConnectedSaleDraft`, `postConnectedSalesReturn`, `decodeDeleteSaleDraftReceipt`, `decodeSalesReturnEnvelope`) using same-origin bearer transport, ULID `Idempotency-Key`, CAS `expectedVersion`, `AbortSignal`, and fail-closed decoders.
  - Explicit boolean serialization of `applyRounding` (`true` and `false` preserved on the wire so `false` never falls back to server `pos_rounding_mode: 'nearest_1'`).
  - Canonical `wireMoneyAccountCode` helper (`CASH` → `CASH:<id>`, `BANK`/`MFS` → `BANK:<id>`, matching `worker/src/domain/moneyValidation.ts`).
  - Canonical Worker RBAC predicates (`canCreateSale`, `canViewSales`, `canViewPosProducts`, `canCreateSalesReturn`, `canViewSalesReturns`, `canViewSaleCosts`, `hasAnyPosAccess`, `hasAnySalesAccess`).
  - Zero-float-drift BigInt calculations (`parseTakaInputToMinor`, `formatMinorToTakaInput`, `parseQtyInputToMilli`, `formatQtyMilli`, `computeCartLineNetMinor`, `computeCartTotals`, `roundHalfUpDiv`).
- **Connected POS / New Sale Workspace (`src/integration/ConnectedPosWorkspace.tsx`):**
  - Searchable product combobox (`role="combobox"` / `listbox` / `option`, `aria-activedescendant`, conditional `aria-controls`, scroll-into-view, Bangla/English/SKU/barcode search, keyboard `ArrowDown`/`ArrowUp`/`Enter`/`Escape`, live stock badges, customer group pricing).
  - Inline editable cart (`data-erp-table`, `data-table-helper`, 36px controls, zero `font-mono` on numbers), strict validation of qty/price/line-discount/invoice-discount/payment inputs & discount ceilings, negative-stock policy warning (`BLOCK` vs `WARN`).
  - Named customer picker (`readPosCustomers`) + live Customer Standing banner (`readPosCustomerStanding`, gated by `party.customer.view`).
  - Split `CASH`/`BANK`/`MFS` payments, tracked-drawer MOD-005 Cash Session ON warning banner with 1-click **Open Cash Day** trigger (`cash.setOpen(true)`), non-cash overpayment `ADVANCE` enforcement vs `CHANGE`, and 48px terminal CTA (`data-erp-workflow-action="complete"`) with stable `Idempotency-Key`.
  - Non-posting Sale Drafts save, CAS versioned update (`v1 → v2`), resume, and delete dialogs (`readSaleDrafts`, `saveSaleDraft`, `readSaleDraft`, `updateSaleDraft`, `deleteConnectedSaleDraft`).
  - Posted sale receipt confirmation dialog with invoice number, totals, change/advance, and direct `/app/sales?invoice=<id>` deep-link.
- **Connected Sales & Returns Workspace (`src/integration/ConnectedSalesWorkspace.tsx`):**
  - Two tabs (`Sales Invoices` with KPI strip, search/date/unpaid/origin filters & cursor pagination; `Sales Returns` with KPI strip & cursor pagination), mapping sidebar `?tab=return` cleanly to `'returns'`.
  - Invoice Detail dialog (`?invoice=<ulid>` deep link) with dual server + `inventory.cost.view` cost gating (`COGS`/`Gross Profit` omitted when caller lacks cost permission), initial payments, counter receipts, **Void Invoice** dialog (CAS `expectedVersion`, 1..250 char reason), and **Create Sales Return** dialog (`readReturnableSale` + `postConnectedSalesReturn`).
  - Sales Return dialog enforces `line.returnable` gating, strict validation across all return lines, `refundLimit` banner, tracked-drawer MOD-005 Cash Session ON gating with **Open Cash Day** trigger, walk-in full-refund enforcement, per-edit `Idempotency-Key` regeneration, and 48px `data-erp-workflow-action="complete"` CTA.
- **Connected Shell & Code-Splitting (`src/integration/ConnectedAppShell.tsx`, `src/integration/moduleRegistry.ts`):**
  - Marked `pos` and `sales` as `status: 'live'` while keeping `purchases` and `expenses` `'pending'`.
  - Lazy-loaded all 6 connected workspaces inside `<Suspense>` (shrinking `ConnectedAppShell` initial chunk from `353 kB` to `47.97 kB` / `14.70 kB` gzip) and mounted permission-gated **POS / New Sale** and **Sales & Returns** actions on `ConnectedDashboardOverview`.
- **Tests & CI Wiring:**
  - Added `tests/phase5cConnectedPosSales.test.ts` and real same-origin Wrangler Dev Playwright E2E `scripts/phase5c-connected-pos-sales-e2e.cjs` (`npm run test:e2e:phase5c`).
  - Updated `scripts/phase1b-connected-cloudflare-e2e.cjs` pending-module probe from `/#/app/pos` to `/#/app/expenses`, synced `docs/ui/design-system.json`, and wired both Phase 5C unit & E2E suites into `.github/workflows/cloudflare-worker-ci.yml`.

## Scenario → Test → Result Matrix

| Scenario | Test File / Case | Result |
|---|---|---|
| `moduleRegistry` marks `/app/pos` & `/app/sales` live while keeping `/app/purchases` & `/app/expenses` pending | `tests/phase5cConnectedPosSales.test.ts`, `tests/phase1bConnectedAppShell.test.ts`, `tests/phase4dConnectedMoneyCashCounter.test.ts` | PASS |
| Strict RBAC predicates (`hasAnyPosAccess`, `canViewPosProducts`, `canViewSalesReturns`, `hasAnySalesAccess`, `canViewSaleCosts`) & `wireMoneyAccountCode` (`CASH`/`BANK`/`MFS`) | `tests/phase5cConnectedPosSales.test.ts` | PASS |
| Exact BigInt integer poisha (`×100`), scale-3 quantity (`×1000`), line/invoice discount & rounding math with zero float drift | `tests/phase5cConnectedPosSales.test.ts` | PASS |
| Strict write adapters attach `Idempotency-Key`, explicitly serialize `applyRounding: false`, enforce 250-char void reason & `900B` money ceiling, and fail closed on corrupt payloads | `tests/phase5cConnectedPosSales.test.ts` | PASS |
| Zero preview-store (`erpDemoStore`, `demoData`, `mockData`, `previewStore`) imports in connected POS & Sales modules | `tests/phase5cConnectedPosSales.test.ts` | PASS |
| Real browser Owner login → `/app/pos` Bangla combobox search (`মিনিকেট`) + keyboard `Enter` + SKU search (`OIL-1L`) + inline cart edit (`৳1,120`) | `scripts/phase5c-connected-pos-sales-e2e.cjs` Steps 1–2 | PASS |
| Non-posting Sale Draft save (`201`), verified `0` posted invoices on server, Detach & Clear, Resume (`v1`), CAS Update (`v2`) | `scripts/phase5c-connected-pos-sales-e2e.cjs` Step 3 | PASS |
| Named customer `Karim Traders` + live Customer Standing + Split `CASH` (`৳500`) + `BANK` (`৳300`) partial due (`৳320`) + 48px Complete Sale CTA → `INV-000001` & auto-deleted draft | `scripts/phase5c-connected-pos-sales-e2e.cjs` Step 4 | PASS |
| Fractional walk-in CASH sale (`৳220.50`, `applyRounding: false` verified end-to-end against Worker default `nearest_1`) → `INV-000002` | `scripts/phase5c-connected-pos-sales-e2e.cjs` Step 5 | PASS |
| `/app/sales` KPI strip, Owner `COGS`/`Gross Profit` visibility, partial Sales Return (`SR-000001`, 48px CTA), sidebar `/#/app/sales?tab=return` alias, and CAS Void of `INV-000002` → `VOIDED` | `scripts/phase5c-connected-pos-sales-e2e.cjs` Step 6 | PASS |
| Mobile `390×844` zero horizontal overflow on `/app/sales` & `/app/pos` + MOD-005 `cash_session_enabled = 'on'` POS drawer block (`[data-pos-cash-session-warning]` & disabled CTA) | `scripts/phase5c-connected-pos-sales-e2e.cjs` Step 7 | PASS |
| Restricted Cashier (`sale.invoice.create` + `sale.invoice.view`, no `inventory.cost.view`, no `sale.return.create`) sees `0` COGS/Profit blocks and `0` Create Return triggers | `scripts/phase5c-connected-pos-sales-e2e.cjs` Step 8 | PASS |
| Catalog-only staff (`catalog.product.view`) denied cleanly on `/app/pos` (`[data-connected-pos-denied]`) & `/app/sales` (`[data-connected-sales-denied]`), zero uncaught errors / 5xx | `scripts/phase5c-connected-pos-sales-e2e.cjs` Step 9 | PASS |
| Phase 1B connected shell/auth/PIN/pending-module (`/app/expenses`) E2E regression check | `npm run test:e2e:phase1b` | PASS |

## Adversarial Review & Hardening Log
1. **Round 1 Fresh Adversarial Review** identified **1 P0, 5 P1, 5 P2** findings plus 4 polish notes — all fixed:
   - **P0-1:** Fixed `postConnectedSale` omitting `applyRounding: false` (which triggered server `nearest_1` rounding fallback); verified via unit test + real fractional-taka walk-in E2E sale (`৳220.50`).
   - **P1-1:** Re-parsed & strictly validated all numeric text fields (`qtyText`, `priceText`, `discountText`, `invoiceDiscountText`, `payment.amountText`, return line qty) and discount ceilings before submit.
   - **P1-2:** Added full cross-tenant state/dialog resets + monotonic generation refs + `AbortController` + `identityRef` guards across POS and Sales workspaces.
   - **P1-3:** Regenerated `returnOpIdRef` / `draftOpIdRef` / `saleOpIdRef` on every relevant field edit, draft change, and post-success to prevent `409 IDEMPOTENCY_KEY_REUSED`.
   - **P1-4:** Aligned `hasAnyPosAccess` (`sale.invoice.create && sale.invoice.view`) and `canViewPosProducts` (`sale.invoice.view`) with `saleStore.ts`, switched `loadLookups` to `Promise.allSettled`, and gated `readPosCustomerStanding` on `party.customer.view`.
   - **P1-5:** Checked `account.isDrawer` for tracked cash drawer MOD-005 gating in both POS and Sales Returns (with 1-click **Open Cash Day**), enforced walk-in full refund in Returns, and enforced `ADVANCE` vs `CHANGE` for non-cash overpayments in POS.
   - **P2-1..P2-5 & Notes 1–4:** Added combobox ARIA (`aria-activedescendant`, conditional `aria-controls`, option `id`, scroll-into-view), Refresh `aria-label`, aligned `250`-char void reason & `900B` money ceiling, mapped `?tab=return`, reset customer on `clearCart()`, gated return lines on `line.returnable`, added `canSeeCosts` defense-in-depth, auto-defaulted `refundAccountCode`, and enforced `maxLength={500}` on notes.
2. **Closing Adversarial Verifier (Round 1 → Round 2):**
   - Caught remaining **P1** MFS `wireAccountCode` mismatch in `ConnectedSalesWorkspace.tsx` (`MFS:<id>` instead of canonical `BANK:<id>`) and **P2** busy/loading flag resets on in-place `identityKey` epoch changes + `lookupsGenRef` in `loadLookups`.
   - **Fixed** via shared `wireMoneyAccountCode` helper (`sales-writes.ts`, unit-tested for `CASH`/`BANK`/`MFS`), complete busy/loading flag resets on `identityKey` change, and `lookupsGenRef` monotonic guard.
   - **Round 2 Final Closing Verifier verdict: `CLEAR` (0 P0/P1/P2 defects or regressions).**

## Verification Gates (Exact Final Head)
- `node --experimental-strip-types --test tests/phase1bConnectedAppShell.test.ts tests/phase4dConnectedMoneyCashCounter.test.ts tests/phase5cConnectedPosSales.test.ts` → exit `0` (`16/16` PASS)
- `npm test` → exit `0` (`1935/1935` PASS, `0` fail, `0` skipped)
- `npx tsc --noEmit` → exit `0` (`0` errors)
- `npm run lint` → exit `0` (`0` errors)
- `npm run check:ui-contract` → exit `0`
- `npm run test:e2e:phase5c` → exit `0` (`9/9` browser scenarios PASS against `wrangler dev`)
- `npm run test:e2e:phase1b` → exit `0`
- `npm run build` & `npx wrangler deploy --dry-run` → exit `0` (`Total Upload: 855.89 KiB / gzip: 147.15 KiB`)

## Scope / Non-Applicable Notes
- Backend Cloudflare Worker (`worker/src/**`) was unchanged in Phase 5C (delivered & verified under D20 in Phase 5A #707); CI still runs `npm run test:worker:coverage` automatically on the PR.
- Purchases, Purchase Editor & Purchase Returns connected UI + Playwright E2E follow in **Phase 5D**.
