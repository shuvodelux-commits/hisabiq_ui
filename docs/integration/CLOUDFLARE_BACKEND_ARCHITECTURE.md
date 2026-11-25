# HisabIQ Cloudflare Backend Development & UI Integration Plan (D19, v2)

*Approved owner direction: 2026-11-24 (`D19` in [DECISIONS.md](DECISIONS.md)).*
*Baseline audited: `hisabiq_ui` `main` @ `704af29`.*
*Cloudflare limits verified against official Cloudflare documentation on 2026-11-24.*

## 1. Decision summary & confirmed choices

HisabIQ's production backend moves from NestSherERP (NestJS + shared PostgreSQL 16 with RLS) to a **Cloudflare Workers + per-business SQLite Durable Objects** architecture inside `worker/` of `hisabiq_ui`, paired with **one shared Cloudflare D1 database** for platform identity and SaaS control-plane metadata.

Confirmed owner choices (2026-11-24):
- **Same-origin single Worker:** Extends `wrangler.jsonc` so one Worker serves both the Vite SPA (`./dist`) and `/api/*` (`assets.run_worker_first: ["/api/*"]`), preserving `src/integration/http.ts` same-origin enforcement without weakening frontend HTTP security.
- **Database scope:** One SQLite-backed Durable Object (`TenantDO`) per **business/tenant** (shared by owner and staff logins), keyed by `env.TENANT.idFromName(tenantId)` where `tenantId` is derived strictly from the verified JWT — never from request params or body.
- **Media & backup storage:** **Cloudflare R2 direct** (`env.MEDIA`, already enabled on the owner's Cloudflare account; 10 GB/month free allowance, zero egress fees) for invoice logos, product images, and nightly per-tenant backups. Do not store binary images inside `TenantDO` SQLite.
- **Self-serve signup (Phase 1):** Bangladesh mobile number (`01XXXXXXXXX`) + password + business name (matching `LoginPreviewPage.tsx` and `AuthFlowPage.tsx`), with SMS OTP optional/stubbed during Cloudflare Free development until an SMS provider is wired.
- **Pilot MVP target:** **Phases 0–6** (Auth/Signup, Settings/Team, Products/Inventory, Parties/Money/Cash Sessions, POS/Sales/Purchases/Returns, Expenses/Dashboard/Daybook/Audit) before onboarding the first 5–10 beta shops on Cloudflare Free, upgrading to `$5`/month Workers Paid before onboarding the first paying customer.
- **Contract & accounting continuity:** Reuse existing `/api/v1/*` and `/api/v2/parties*` contracts, ULIDs, `Idempotency-Key`, `{ error: { code, message, details, traceId } }` envelopes, integer poisha (`×100`), quantity (`×1000`), unit cost (`×10000`), double-entry balance, immutable posted history, and MOD-005 cash-session ON/OFF rules.

---

## 2. Why Durable Objects (SQLite) instead of one D1 per business

| Option | Workers Free | `$5` Workers Paid | Decision |
|---|---|---|---|
| **1 D1 database per business** | Hard cap of **10 databases/account** (500 MB each) | 100k DBs included, but bindings are static (runtime provisioning requires REST API / redeploy) | **Rejected** — breaks at 10th business on Free |
| **Shared D1 with `tenant_id`** | Supported | Supported | **Rejected** — not 1 DB per business; SQLite has no native RLS |
| **1 SQLite Durable Object (`TenantDO`) per business** | **Unlimited objects**, 5 GB total storage, 100k req/day, 5M rows read/day, 100k rows written/day | Unlimited account storage, 10 GB/object, 25B rows read + 50M rows written/month included | **Selected** — physical isolation, single-threaded `transactionSync()`, zero migration on upgrade |

> **Wrangler requirement (critical for Free plan):** `wrangler.jsonc` MUST declare `"migrations": [{ "tag": "v1", "new_sqlite_classes": ["TenantDO"] }]`. Workers Free only allows SQLite-backed Durable Object classes.

---

## 3. Ground-Truth Frontend Integration Audit (`main @ 704af29`)

The frontend already contains **64 integration adapter files** under `src/integration/` plus `src/services/cashSessionApi.ts`, enforcing strict decoders, ULID `Idempotency-Key`, scaled integers (`decimal.ts`), and same-origin requests (`http.ts`). However, `src/App.tsx` currently blocks almost every route in connected mode.

| Status | Pages / Areas | Current State in `main @ 704af29` |
|---|---|---|
| **1. Mounted in connected mode** | `/login`, `/login/pin`, `/login/accounts` (`LoginPreviewPage.tsx`) | Wired to `POST /api/v1/auth/{login,login/pin,refresh,logout}` and `GET /api/v1/me` via `SessionProvider`. |
| **1b. Mounted, read-only** | `/app/settings/{business,team,invoices}` (`ConnectedSettingsWorkspace.tsx`) | Mounted without `AppShell`, wrapped in `<fieldset disabled>` (`canEdit={false}`). Write adapters exist for business profile, cash toggle, user rename, invoice settings/logo (`VITE_CONNECTED_INVOICE_LOGO_WRITES`), but writes are locked off. |
| **2. Wired to components, blocked by `App.tsx`** | `CashSessionContext`, `Finance.tsx` (counter + accounts read), `Purchases.tsx` (read + drafts panel), `Sales.tsx` (`ConnectedSalesReadWorkspace` unimported), `Products.tsx` (`ConnectedInventoryReadPanel` unimported) | Components and read/partial-write adapters exist, but `App.tsx` bypasses `AppShell` and redirects all non-settings `/app/*` routes to `/login?workspace=pending`. |
| **3. Adapters exist, zero UI wiring** | `Pos.tsx` (drafts/products only), `PurchaseEditor.tsx` (drafts/suppliers only), `Products.tsx` (CRUD + catalog + images + inventory), `Parties.tsx` (v2 read/create/edit/status), `money-transfer.ts` | Decoders are ready, **but final commit endpoints (`POST /api/v1/sales`, `POST /api/v1/purchases`, `POST /api/v1/sales-returns`, `POST /api/v1/purchase-returns`, `POST /api/v2/parties/:id/opening`) have no UI adapter yet.** |
| **4. Legacy non-standard adapter** | `Accounts.tsx` → `BankEntryTab.tsx` (`src/services/bankEntryApi.ts`) | Calls `/api/bank/*` with `localStorage.shererp_auth_token`, bypassing `http.ts` and `SessionProvider`. **Must migrate to `/api/v1/*`.** |
| **5. Preview-only (no backend or adapter)** | `/signup`, `/recovery` (`AuthFlowPage.tsx`), `Dashboard`, `Expenses`, `Daybook`, `AuditLedger`, `Quotations`, `Vendors`/`VendorV2`, `Warranty`, `Reconciliation`, `OnlineSales`, `ErpNotifications`, `RecycleBin`, `GlobalSearch`, `Installments`, `Bundles`, `Import` commit, `DataSettings` backup, all 19 `src/magic-saas/*` routes + `/app/subscription` + `/app/support` | Backed exclusively by `erpDemoStore.ts`, 11 `*PreviewStore.ts` files, and `localStorage` (`SaasProvider` / `SaasContext`). |

---

## 4. Target Backend + UI Integration Architecture

```mermaid
flowchart LR
  UI["HisabIQ React SPA (./dist)"] -->|"same-origin /api/v1/* & /api/v2/parties*"| W["Cloudflare Worker: hisabiq-ui (Hono)"]
  UI -->|"static files (0 Worker invocations)"| A["Workers Static Assets"]
  W -->|"auth, signup, memberships, plans, SaaS"| D1[("Control D1 (1 shared DB)")]
  W -->|"env.TENANT.idFromName(tenantId from JWT)"| DO1[("TenantDO: Shop A SQLite")]
  W --> DO2[("TenantDO: Shop B SQLite")]
  DO1 -->|"DO Alarms: outbox, nightly backups"| R2[("R2: logos, product images, backups")]
  DO1 -->|"usage counters"| D1
```

### 4.1 Backend components (`worker/` inside `hisabiq_ui`)

| Component | Responsibilities |
|---|---|
| **Worker (`worker/src/index.ts`)** | Hono router, trace IDs, `{ error: { code, message, details, traceId } }` envelope, JWT verification, permission/role guard, Zod validation, login rate limiting (Workers Rate Limiting binding). Static assets served via `assets.run_worker_first: ["/api/*"]`. |
| **Control D1 (`CONTROL_DB`)** | `users` (PBKDF2 password/PIN hashes via WebCrypto), `tenants`, `memberships(user_id, tenant_id, role)`, `refresh_tokens` (rotated), `login_attempts`, `plans`, `subscriptions`, `tenant_usage`, and SaaS control-plane entities (`src/saas/types.ts`). |
| **Tenant Durable Object (`TenantDO`)** | Isolated SQLite DB per business: settings, roles, products/multi-unit/independent prices, lots/serials/expiry, stock movements, parties/relationships, accounts, double-entry journals, cash sessions, sales, purchases, returns, quotations, expenses, installments, bundles, audit log, outbox, idempotency table, recycle bin. |
| **R2 (`MEDIA`)** | Invoice logos (`tenants/:tenantId/invoice-logo`, authenticated binary stream via Worker), product images (`tenants/:tenantId/products/:productId/*`), and nightly per-tenant SQL/JSON backup exports. |
| **DO Alarms** | Outbox delivery (SMS/notifications), scheduled per-tenant tasks, and nightly backup triggers (avoids Queues Free 10k ops/day cap). |
| **Cron Triggers (≤5 on Free)** | Nightly sweep to wake inactive tenants for schema migrations/backups and aggregate usage into Control D1. |

### 4.2 Per-tenant schema migrations
- Ordered SQL migrations ship inside the Worker bundle (`worker/src/tenant/migrations/`).
- `TenantDO` constructor runs pending migrations inside `ctx.blockConcurrencyWhile(...)` and records `schema_version`.
- All migrations follow **expand/contract** rules so gradual deployments running adjacent Worker versions remain compatible.

### 4.3 Progressive UI Integration (`ConnectedAppShell`)
1. **Preview mode stays 100% untouched:** `VITE_HISABIQ_INTEGRATION_MODE=preview` (default) remains unchanged, preserving all 334+ unit tests and 233 Playwright UI scripts.
2. **Unlock real `AppShell` in connected mode:** Replace the settings-only `ConnectedSettingsWorkspace` trap in `src/App.tsx` with `ConnectedAppShell` mounting the real `Sidebar`, `TopBar`, `CashSessionProvider`, `TenantSettingsProvider`, and `UserPreferencesProvider` once authenticated.
3. **Unified Permissions Hook (`usePermissions`):** Reads server `snapshot.permissions` in connected mode and local RBAC in preview mode (eliminating hardcoded `demoPermissions` in live mode).
4. **Module Readiness Registry (`src/integration/moduleRegistry.ts`):** Every route declares live readiness (`live | read-only | pending`). Live modules wire to Cloudflare `/api/*` adapters keyed by `${tenantId}:${userId}:${epoch}`; pending modules render an honest bilingual empty state — **never** mounting `erpDemoStore` / `*PreviewStore` or falling back to preview data on error.
5. **Local dev proxy (`vite.config.ts`):** Proxy `/api` (both `/api/v1/*` and `/api/v2/parties*`) to `http://127.0.0.1:8787` (`wrangler dev`).
6. **URL namespace discipline:** Preserve all existing `/api/v1/*` and `/api/v2/parties*` contracts in `src/integration/http.ts`; place all new endpoints under `/api/v1/*` (and retire legacy `src/services/bankEntryApi.ts` `/api/bank/*`).

---

## 5. Free-Plan Capacity & `$5` Paid Upgrade Runbook

Cloudflare Free daily limits are **account-wide hard caps** resetting at **00:00 UTC (06:00 Asia/Dhaka)**. Hitting a cap fails requests until 6:00 AM Bangladesh time.

| Daily Free Cap | `$5` Workers Paid Included | Est. per shop/day | Design Guard |
|---|---|---|---|
| 100k Worker requests | 10M / month (`+$0.30/M`) | 2–3k (~35 shops) | `run_worker_first: ["/api/*"]` excludes static assets |
| 100k DO requests | 1M / month (`+$0.15/M`) | 2–3k (~35 shops) | Batch page bootstrap reads into 1 RPC where practical |
| **100k SQLite rows written** *(binding)* | **50M / month** (`+$1/M`) | ~5k (~15–20 shops) | Keep indexes lean; verify exact rows/sale in Phase 0 |
| 5M SQLite rows read | 25B / month (`+$0.001/M`) | ~50k (~100 shops) | Index all list/filter/cursor queries; inspect `rowsRead` |
| 5 GB SQLite storage (1 GB/DO) | 5 GB-mo (`+$0.20/GB-mo`, 10 GB/DO) | 20–100 MB/yr | Keep all media/backups in R2, prune old idempotency bodies |
| 10 ms CPU / request | 30s default (up to 5 min) | Auth hashing is peak | Benchmark WebCrypto PBKDF2 iterations in Phase 0 (`< 5 ms` CPU) |
| Control D1: 1 DB used (cap: 10), 500 MB | 100k DBs, 10 GB/DB | Auth/plans only | Never store ERP transactions in Control D1 |

### Upgrade triggers (`Free → $5 Workers Paid`)
Upgrade immediately when **any** condition is met:
1. First paying production customer goes live.
2. Active pilot shops exceed 8–10.
3. Any daily Free quota exceeds 50% for 3 consecutive days.

### Upgrade runbook
1. Enable **Workers Paid (`$5`/month)** in the Cloudflare dashboard.
2. Optionally raise `limits.cpu_ms` in `wrangler.jsonc` (e.g., `30000`).
3. Configure spending limits and email alerts for Workers and Durable Objects.
4. **Zero code changes, schema changes, or data migrations required.** (Est. cost at ~50 shops: `$5/mo`; at ~200 shops: `$8–10/mo`.)

---

## 6. Accounting, Security & Isolation Invariants

- **Exact integer arithmetic:** Server is authoritative. Amounts in integer poisha (`৳1 = 100`), quantities `×1000`, unit costs `×10000`, half-up rounding at a single boundary.
- **Atomic Class T commits:** Document + balanced double-entry journal (`SUM(debit) === SUM(credit)`) + stock/lot movements + audit + outbox + idempotency receipt commit inside one synchronous `ctx.storage.transactionSync(...)`.
- **Immutable posted history:** Corrections reverse and repost with version + reason + audit lineage. Drafts and quotations post zero journal/stock rows.
- **Cash session ON/OFF (MOD-005):** Historical openings post against `OPENING_EQUITY` without a session. Tracked-drawer cash requires an eligible OPEN session when ON; OFF permits sessionless cash; Bank/MFS-only and unpaid flows never require a session.
- **Idempotency:** Per-tenant `idempotency(operation_id, request_hash, status_code, response_json)`. Payload mismatch returns `IDEMPOTENCY_KEY_REUSED`; lost-ack retry returns stored response.
- **Physical tenant isolation:** `tenantId` is derived only from the verified JWT and re-checked inside `TenantDO` alongside RBAC permissions.

---

## 7. Phased Roadmap (Vertical Backend + UI Slices)

Each phase is executed as bounded GitHub Issues via **Gemini Neon `/super-build`** (TDD, isolated branch, Vitest + `@cloudflare/vitest-pool-workers` + Playwright connected-mode E2E against `wrangler dev`, draft PR, explicit human merge approval).

### Phase 0 — Cloudflare Measurement Spike & Dev Harness
- **Backend (`worker/`):** Extend `wrangler.jsonc` (`main`, `assets.run_worker_first: ["/api/*"]`, `CONTROL_DB` D1, `TENANT` SQLite DO with `new_sqlite_classes`, `MEDIA` R2 binding). Add Hono skeleton, error envelope, ULID helper, `TenantDO` migration runner, and `transactionSync` spike posting a 3-line sale (invoice, lines, balanced journal, stock movement, audit, outbox, idempotency) + WebCrypto PBKDF2 benchmark. Add Vitest + `@cloudflare/vitest-pool-workers` harness.
- **UI / Tooling:** Update `vite.config.ts` connected proxy to `/api → http://127.0.0.1:8787`, add `test:worker` script.
- **Exit criteria:** Measured `rowsWritten`/`rowsRead` per realistic sale, PBKDF2 login CPU ms safely `< 10 ms`, passing Miniflare tests for two-tenant physical isolation, `transactionSync` rollback, and idempotent retry/mismatch.

### Phase 1 — Foundation, Auth, Signup & Progressive `ConnectedAppShell` *(MOD-000)*
- **Backend:** Control D1 (`users`, `tenants`, `memberships`, `refresh_tokens`, `login_attempts`, `plans`, `subscriptions`). Existing `/api/v1/auth/{login,login/pin,refresh,logout}` + `/api/v1/me` + new `POST /api/v1/auth/signup` (BD phone + password + business name, optional/stubbed OTP during Free dev, provisions `TenantDO` + default COA + default Cash account + default roles), tenant switch, PIN setup, password recovery. Rate limiting binding.
- **UI:** Verify unchanged `src/integration/auth.ts` + `ConnectedLoginScreen`; wire `AuthFlowPage.tsx` (`/signup`, `/recovery`); introduce `ConnectedAppShell`, `src/integration/moduleRegistry.ts`, and `usePermissions()`; add business switcher / sign-out / PIN-lock in `TopBar.tsx`.
- **Exit criteria:** New owner signs up at `/#/signup`, lands in real `AppShell`, refreshes, locks/unlocks via 6-digit PIN, switches tenants, signs out — verified in Playwright against `wrangler dev`.

### Phase 2 — Settings, Team, Roles & Invoice Studio *(MOD-001)*
- **Backend:** `TenantDO` settings/roles/users/invoice-settings + R2-backed `/api/v1/sales/invoice-logo` + new `POST /api/v1/users` (staff create/invite), custom role CRUD, section settings endpoints.
- **UI:** Unlock `GeneralSettingsSection`, `TeamSettings`, `InvoiceStudio` in `ConnectedAppShell` (remove `<fieldset disabled>` read-only lock after write tests pass); wire staff creation, role assignment, enable/disable, and remaining `TenantSettingsPage` tabs.
- **Exit criteria:** Owner updates business settings, toggles cash session ON/OFF, uploads invoice logo to R2, creates a Cashier with restricted permissions; Cashier is blocked from unauthorized writes on both UI and Worker.

### Phase 3 — Catalog, Multi-Unit Products & Inventory/Lots *(MOD-002 + MOD-003)*
- **Backend:** `TenantDO` units/brands/categories/products, versioned multi-unit chains + independent per-unit prices (**D03**), barcodes, lots/batch/expiry/FIFO/FEFO, serials, stock movements, R2 product images, `POST /api/v1/products/import`.
- **UI:** Wire `Products.tsx` to existing `products.ts`, `product-create/update/image.ts`, `catalog*.ts`, `inventory*.ts`, and `ConnectedInventoryReadPanel`; wire Product Import Wizard commit.
- **Exit criteria:** Full product CRUD with multi-unit pricing, Quick Add metadata, stock adjustments posting balanced inventory journals, lot/expiry tracking, and XLSX import commit verified end-to-end.

### Phase 4 — Parties, Ledgers, Cash Sessions & Money/Counter *(MOD-004 + MOD-005 + MOD-006)*
- **Backend:** `TenantDO` parties + 7 relationships (**D08**), loan agreements, money accounts (Cash/Bank/MFS), cash sessions (MOD-005 ON/OFF), movements, journal entries/lines, payment allocations; `/api/v1/party-setup`, `/api/v2/parties*` (+ `POST /opening` + `/import`), `/api/v1/money/*`, `/api/v1/customer-payments`, `/api/v1/suppliers/payments`, `/api/v1/money/transfers`.
- **UI:** Activate dual-mode `CashSessionProvider` in `ConnectedAppShell`; wire `Parties.tsx`, `Finance.tsx` (counter + split tenders + transfers), and `Accounts.tsx` (retiring legacy `bankEntryApi.ts`).
- **Exit criteria:** Historical openings post session-free against `OPENING_EQUITY`; tracked-drawer cash enforces ON/OFF; Bank/MFS works without drawer; cross-role party balances stay isolated; transfers balance to zero.

### Phase 5 — POS, Sales, Purchases & Returns/Corrections *(MOD-007 + MOD-008 + MOD-009)*
- **Backend:** `TenantDO` sale/purchase drafts, immutable posted sales/purchases with split Cash/Bank/MFS payments (**D06**), FIFO/FEFO COGS & lot/serial creation, sales/purchase returns, versioned reverse+repost corrections, optional `/api/v1/pos/bootstrap`.
- **UI:** Wire `Pos.tsx`, `Sales.tsx` (mount `ConnectedSalesReadWorkspace`), `Purchases.tsx`, and `PurchaseEditor.tsx` with lost-ack `operationId` recovery, review dialogs, and contextual collect/pay/return/print actions.
- **Exit criteria:** Full purchase → POS split-pay sale → partial collection → partial return reconciles stock, cash drawer, party ledger, and trial balance to the exact poisha under concurrency and duplicate-key replay.

### Phase 6 — Operational MVP Closure: Expenses, Dashboard, Daybook & Audit *(MOD-012 + MOD-015 + MOD-016)*
- **Backend:** Paid + unpaid/partial split expenses via `EXPENSE_PAYABLE` (**D07**), `/api/v1/dashboard/summary` (operational cards, low stock, recent sales — Reports/Analytics remain excluded), `/api/v1/search`, `/api/v1/daybook`, `/api/v1/audit-ledger`.
- **UI:** Wire `Expenses.tsx` (inline Quick Add Payee + Category), `Dashboard.tsx`, `GlobalSearch.tsx`, `Daybook.tsx`, `AuditLedger.tsx`.
- **Milestone — PILOT MVP LAUNCH:** Deploy to Cloudflare Free for 5–10 beta shops; monitor daily metrics; upgrade to `$5`/mo Workers Paid before onboarding the first paying customer.

### Phase 7 — Extended Commercial Modules *(MOD-010, 011, 013, 014, 017, 018, 019)*
Independent vertical PRs (Backend + UI each):
1. **MOD-010 Quotations (`Quotations.tsx`):** non-posting quotes + one-time atomic sale conversion (**D11**).
2. **MOD-011 Vendors (`Vendors.tsx`, `VendorV2.tsx`):** goods-taken payable, goods-given receivable, price-pending, source returns (**D08**).
3. **MOD-013 Warranty & Serials (`Warranty.tsx`):** lossless service stages & replacements (**D17**).
4. **MOD-014 Bank/MFS Reconciliation (`Reconciliation.tsx`):** statement matching against authoritative ERP sources (**D18**).
5. **MOD-017 Online Sales/COD & Notifications (`OnlineSales.tsx`, `ErpNotifications.tsx`):** order/COD lifecycle (**D10**) + DO Alarm SMS delivery metered against Control D1 SMS balance.
6. **MOD-018 Installments (`src/installments/*`):** schedules, collections, reversals, late-fee policy (**D09**).
7. **MOD-019 Bundles (`src/bundles/*`):** versioned recipes, component stock deduction, partial-return allocation (**D09**).

### Phase 8 — Platform, SaaS Control Center, Backups & Offline Recovery *(MOD-020, 021, 022)*
- **MOD-020:** Source-owned 30-day Recycle Bin (never undeleting posted journals — **D14**) + offline sync replay (`POST /api/v1/sync/ops`).
- **MOD-021:** `/api/v1/saas/*` operator API on Control D1 powering all 19 `src/magic-saas/*` pages + tenant `/app/subscription` & `/app/support`, with plan/suspension enforcement in Worker middleware.
- **MOD-022:** Per-tenant JSON/SQL export + nightly DO Alarm backup to R2, restore drill, accounting period locks, and daily usage roll-up (`TenantDO` → Control D1) for Free/Paid quota alerts.

---

## 8. Repository & Verification Layout

```text
hisabiq_ui/
  worker/
    src/index.ts              # Hono API + static asset fallthrough
    src/auth/                 # PBKDF2, JWT, refresh rotation, rate limit
    src/http/                 # Error envelope, traceId, auth/permission middleware
    src/control/              # Control D1 schema, migrations, queries
    src/tenant/TenantDO.ts    # Per-business Durable Object RPC surface
    src/tenant/migrations/    # Ordered expand/contract SQLite migrations
    src/domain/               # Pure integer-poisha posting, stock, units, cash policy
    src/media/                # R2 media store (logos, product images, backups)
    test/                     # Vitest + @cloudflare/vitest-pool-workers tests
  wrangler.jsonc              # main, assets, durable_objects (new_sqlite_classes), d1, r2
```

### Mandatory verification layers (Gemini Neon `/super-build`)
1. **Domain unit tests:** integer poisha arithmetic, rounding, double-entry balance, unit chains, cash-session policy.
2. **Workers-runtime integration tests (`@cloudflare/vitest-pool-workers` / Miniflare):** isolated fresh `TenantDO` + Control D1 + R2 per test; cross-tenant denial; `transactionSync` rollback; concurrency; idempotent replay & `IDEMPOTENCY_KEY_REUSED`.
3. **Contract decoder tests:** frontend decoders in `src/integration/*` parse real Worker responses directly.
4. **Playwright E2E + repo gates:** connected mode against `wrangler dev`, plus `tsc --noEmit`, `npm run lint`, `npm run check:ui-contract`, `npm test`, `npm run build`.
