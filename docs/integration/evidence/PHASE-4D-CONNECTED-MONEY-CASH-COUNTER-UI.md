# Phase 4D — Connected UI & Playwright E2E for Money Accounts, Cash Sessions (MOD-005) & Counter Payments (MOD-006)

Issue: #704 · Branch: `issue-704-phase4d-connected-money-cash-counter-ui` · Base: `main` @ `473f23ee1d6952d70003109d37caf5ebd5ac9474`  
Architecture: **D19** (Cloudflare Workers + per-business `TenantDO` SQLite + shared D1 `CONTROL_DB`) & **Gemini Neon Super Build**. Draft PR only; no deploy, no merge.

## Scope implemented
- **Global Cash Sessions in `ConnectedAppShell`:**
  - Wrapped `ConnectedShellFrame` in `CashSessionProvider` and mounted `CashSessionDialog` globally in `src/integration/ConnectedAppShell.tsx`.
  - Enabled TopBar Cash Session pill in connected mode for Start, Count/Close, and Reopen Today (`src/components/layout/TopBar.tsx`, preview mode untouched).
  - Connected `GeneralSettingsSection.tsx` to refresh `CashSessionProvider` immediately after `cash_session_enabled` is confirmed by the server.
  - Replaced pathname-keyed `<PageBoundary>` around `<ConnectedAppShell />` in `src/App.tsx` with `<Suspense>` (keeping `<ConnectedAppShell />`'s inner `<PageBoundary key={principalKey}>`), preventing shell/provider remounts across `/app/*` navigation.
- **Strict Money & Counter Client Adapter (`src/integration/money-writes.ts`):**
  - Pure TypeScript strict encoders/decoders and RBAC helpers for `POST/PATCH /api/v1/money/accounts`, `GET /api/v1/money/movements`, `GET/POST void /api/v1/customer-payments`, and `GET/POST void /api/v1/suppliers/payments` (ULID `Idempotency-Key`, CAS `expectedVersion`, BigInt `formatMinorBdt`).
- **Connected Finance, Cash Day, Counter & Transfers Workspace:**
  - Activated `/app/finance`, `/app/counter`, and `/app/accounts` in `src/integration/moduleRegistry.ts` and `src/integration/ConnectedAppShell.tsx` (zero legacy `/api/bank/*` calls, zero preview-store fallbacks).
  - `src/integration/ConnectedMoneyAccountFormDialog.tsx`: Create & CAS Edit Cash/Bank/MFS/Loan accounts with non-cash `OPENING_EQUITY` opening balances, active drawer toggle, status toggle, and idempotency key retention across uncertain retries.
  - `src/integration/ConnectedMoneyTransferDialog.tsx`: Contra Account Transfers via `recordVerifiedMoneyTransfer` with live balances, two-step Review → Confirm, and uncertain-retry idempotency key retention.
  - `src/integration/ConnectedFinanceWorkspace.tsx`:
    - **Money Accounts tab:** Live Cash/Bank/MFS/Loan KPI cards (Loan kept separate as liability), `Include inactive`, live Account Statement dialog (`ConnectedMoneyAccountActionDialog`), Add/Edit account.
    - **Cash Day tab:** Live MOD-005 ON/OFF status, Start / Count & Close / Reopen Today controls, exact integer minor summary cards, and Daily Cash History table.
    - **Counter tab:** Mounted verified `ConnectedCounterReadWorkspace` + `ConnectedCounterSinglePayment` (with optional `onPaymentPosted` + `refreshTrigger` sync props) alongside live Customer Receipts & Supplier Payments history tables and CAS Void-with-Reason flow.
    - **Transfers tab:** Live Contra Transfer History with search and cursor pagination.
- **CI & Tooling:** Added `npm run test:e2e:phase4d` to `package.json`, synced design guide inventory (`docs/ui/design-system.json`), and wired `tests/phase4dConnectedMoneyCashCounter.test.ts` + `npm run test:e2e:phase4d` into `.github/workflows/cloudflare-worker-ci.yml`.

## Scenario → Test → Result Matrix

| Scenario | Test File / Case | Result |
|---|---|---|
| `moduleRegistry` marks `/app/finance`, `/app/counter`, `/app/accounts` live while keeping Phase 5+ routes pending | `tests/phase4dConnectedMoneyCashCounter.test.ts`, `tests/phase1bConnectedAppShell.test.ts` | PASS |
| Permission helpers enforce strict RBAC visibility (`cash.account.view` vs `bank.account.view`, manage, transfer, counter) | `tests/phase4dConnectedMoneyCashCounter.test.ts` | PASS |
| Exact BigInt `formatMinorBdt` South Asian grouping & strict DTO decoders (`createMoneyAccount`, `updateMoneyAccount`, movements, customer/supplier payments & voids) | `tests/phase4dConnectedMoneyCashCounter.test.ts` | PASS |
| Zero preview-store (`erpDemoStore`/`financePreviewStore`) or legacy `/api/bank/` imports in connected shell/workspace | `tests/phase4dConnectedMoneyCashCounter.test.ts` | PASS |
| Real browser owner login, Bank (`৳50,000`) & MFS (`৳10,000`) creation with non-cash openings WITHOUT open cash session, live Account Statement dialog | `scripts/phase4d-connected-money-cash-counter-e2e.cjs` Steps 1–3 | PASS |
| Start Cash Day via `TopBar` Cash pill (`OWNER_CURRENT_ACCOUNT`, `৳5,000`), live TopBar expected cash update | `scripts/phase4d-connected-money-cash-counter-e2e.cjs` Step 4 | PASS |
| Contra Transfer (`City Bank Main → Main Cash`, `৳2,500`) via Review → Confirm, live Bank/Cash KPI + TopBar + Transfers tab updates | `scripts/phase4d-connected-money-cash-counter-e2e.cjs` Step 5 | PASS |
| Counter Customer Cash Receipt (`৳1,200`, `RCP-000001`), Supplier bKash Payment (`৳1,500`, `PAY-000001`), and CAS Void of `RCP-000001` reverting Cash & TopBar live | `scripts/phase4d-connected-money-cash-counter-e2e.cjs` Steps 6–7 | PASS |
| Cash Day Count & Close with `-৳50` variance + Daily Cash History + Reopen Today + Balanced Close + V16 `cash_session_enabled = 'off'` + mobile 390×844 zero horizontal overflow | `scripts/phase4d-connected-money-cash-counter-e2e.cjs` Steps 8–9 | PASS |
| Restricted `Cash Viewer Only` staff in clean browser context sees `Main Cash` only; Bank/MFS rows, KPIs, Add Account & Transfer controls hidden; zero console/page/`/api/bank/` errors | `scripts/phase4d-connected-money-cash-counter-e2e.cjs` Step 10 | PASS |
| Phase 1B shell/auth/PIN/pending-module connected E2E regression check | `npm run test:e2e:phase1b` | PASS |

## Adversarial Review & Hardening Log
1. **Race bug caught by real Playwright E2E:** `App.tsx` wrapping `<ConnectedAppShell />` in pathname-keyed `<PageBoundary>` remounted `CashSessionProvider` on `/app/finance` → `/app/counter`, bouncing `cash.revision` `0 → 1` and resetting an in-progress Counter form. **Fixed** by switching outer wrapper to `<Suspense>` (retaining inner `<PageBoundary key={principalKey}>`) and ignoring `loading → connected` bootstrap transitions in `ConnectedFinanceWorkspace.tsx`.
2. **Identity-scoping & draft-preservation hardening:**
   - Scoped all paginated bucket metadata (`error`, `loading`, `loadingMore`, `hasMore`, `nextCursor`) strictly by `identityKey` and derived permission-safe `activeHistoryRole` in `ConnectedFinanceWorkspace.tsx`.
   - Used exact integer `openingAmountMinor` / `expectedClosingMinor` from `activeCashSession` on Cash Day summary cards.
   - Stabilized dialog reset effects in `ConnectedMoneyAccountFormDialog.tsx` and `ConnectedMoneyTransferDialog.tsx` (using refs for `eligible` and `defaultBusinessDate`) so background refreshes never wipe typed form inputs or uncertain-retry idempotency keys.

## Verification Gates (Exact Final Head)
- `node --experimental-strip-types --test tests/phase4dConnectedMoneyCashCounter.test.ts tests/phase1bConnectedAppShell.test.ts` → exit `0` (`11/11` PASS)
- `npm run test:e2e:phase4d` → exit `0` (`10/10` browser scenarios PASS against `wrangler dev`)
- `npm run test:e2e:phase1b` → exit `0`
- `npx tsc --noEmit` → exit `0`
- `npm run lint` → exit `0` (`0` errors)
- `npm run check:ui-contract` → exit `0`
- `npm test` → exit `0`
- `npm run build` & `npx wrangler deploy --dry-run` → exit `0`

## Scope / Non-Applicable Notes
- Backend Cloudflare Worker (`worker/src/**`) was unchanged in Phase 4D (delivered & verified under D20 in Phase 4C #703); CI still runs `npm run test:worker:coverage` automatically on the PR.
- POS, Sales, Purchases & Returns connected workspaces are tracked in **Phase 5**.
