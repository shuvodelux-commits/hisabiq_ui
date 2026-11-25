# HisabIQ Cloudflare Backend Architecture (D19)

*Approved owner direction: 2026-11-24 (`D19` in [DECISIONS.md](DECISIONS.md)).*
*Cloudflare limits verified against official Cloudflare documentation on 2026-11-24.*

## 1. Decision summary

HisabIQ's production backend moves from NestSherERP (NestJS + shared PostgreSQL 16 with RLS) to a **Cloudflare Workers + per-business SQLite Durable Objects** architecture inside `worker/` of `hisabiq_ui`, paired with **one shared Cloudflare D1 database** for platform identity and SaaS control-plane metadata.

- **Same-origin single Worker:** Extends `wrangler.jsonc` so one Worker serves both the Vite SPA (`./dist`) and `/api/*` (`assets.run_worker_first: ["/api/*"]`), preserving `src/integration/http.ts` same-origin enforcement without changing the frontend HTTP transport.
- **Reuse existing `/api/v1` (and `/api/v2/parties`) contracts:** Preserves ULIDs, `Idempotency-Key`, `{ error: { code, message, details, traceId } }` envelopes, integer poisha money (`×100`), quantity (`×1000`), unit cost (`×10000`), double-entry accounting, immutable posted history, and MOD-005 cash-session ON/OFF rules.
- **Database scope:** One SQLite-backed Durable Object (`TenantDO`) per **business/tenant** (shared by owner and staff logins), keyed by `env.TENANT.idFromName(tenantId)` where `tenantId` is derived strictly from the verified JWT — never from request params or body.
- **Free → `$5` Workers Paid without migration:** Runs identically on Cloudflare Workers Free (for development and early pilots) and `$5`/month Workers Paid (before onboarding paying customers or crossing usage thresholds), with zero code or data migration.

---

## 2. Why Durable Objects (SQLite) instead of one D1 per business

| Option | Workers Free | `$5` Workers Paid | Decision |
|---|---|---|---|
| **1 D1 database per business** | Hard cap of **10 databases/account** (500 MB each) | 100k DBs included, but bindings are static (runtime provisioning requires REST API / redeploy) | **Rejected** — breaks at 10th business on Free |
| **Shared D1 with `tenant_id`** | Supported | Supported | **Rejected** — not 1 DB per business; SQLite has no native RLS |
| **1 SQLite Durable Object (`TenantDO`) per business** | **Unlimited objects**, 5 GB total storage, 100k req/day, 5M rows read/day, 100k rows written/day | Unlimited account storage, 10 GB/object, 25B rows read + 50M rows written/month included | **Selected** — physical isolation, single-threaded `transactionSync()`, zero migration on upgrade |

---

## 3. Target architecture

```mermaid
flowchart LR
  B["Browser (HisabIQ SPA)"] -->|"same origin /#/app"| W
  B -->|"/api/v1/*"| W["Worker: hisabiq (assets + Hono API)"]
  W -->|"static files (no Worker invocation)"| A["Static Assets ./dist"]
  W -->|"auth, tenant directory, plans"| C[("D1: control (1 DB)")]
  W -->|"RPC stub idFromName(tenantId)"| T1[("TenantDO: Business A SQLite")]
  W --> T2[("TenantDO: Business B SQLite")]
  T1 -->|"alarm: outbox, nightly export"| R[("R2: images, logos, backups")]
  T1 -->|"usage counters"| C
```

| Component | Responsibilities |
|---|---|
| **Worker (`worker/src/index.ts`)** | Hono router, trace IDs, error envelope, JWT verification, permission/role guard, Zod request validation, login rate limiting (Workers Rate Limiting binding). Static assets served via `assets.run_worker_first: ["/api/*"]`. |
| **Control D1 (`control`)** | `users` (PBKDF2 password/PIN hashes via WebCrypto), `tenants`, `memberships(user_id, tenant_id, role)`, `refresh_tokens` (rotated), `plans`, `subscriptions`, `tenant_usage`, and SaaS control-plane entities (`src/saas/types.ts`). |
| **Tenant Durable Object (`TenantDO`)** | Isolated SQLite DB per business: settings, roles, products/multi-unit/independent prices, lots/serials/expiry, stock movements, parties/relationships, accounts, double-entry journals, cash sessions, sales, purchases, returns, quotations, expenses, installments, bundles, audit log, outbox, idempotency table, recycle bin. |
| **R2** | Product images, invoice logos, and nightly per-tenant JSON/SQL backup exports (10 GB/month free allowance; requires payment card on file). |
| **DO Alarms** | Outbox delivery (SMS/notifications), scheduled per-tenant tasks, and nightly export triggers (avoids Queues Free 10k ops/day cap). |
| **Cron Triggers (≤5 on Free)** | Nightly sweep to wake inactive tenants for schema migrations/backups and aggregate usage into Control D1. |

### Per-tenant schema migrations
- Ordered SQL migrations ship inside the Worker bundle (`worker/src/tenant/migrations/`).
- `TenantDO` constructor runs pending migrations inside `ctx.blockConcurrencyWhile(...)` and records `schema_version`.
- All migrations follow **expand/contract** rules so gradual deployments running adjacent Worker versions remain compatible.

---

## 4. Free-plan capacity & `$5` Paid upgrade runbook

Cloudflare Free daily limits are **account-wide hard caps** resetting at **00:00 UTC (06:00 Asia/Dhaka)**. Hitting a cap fails requests until 6:00 AM Bangladesh time.

Estimated load per typical active shop (~100 sales/day; ~30 SQLite row writes/sale including invoice, lines, journal + lines, stock movements, lots, audit, outbox, idempotency, and index entries): ~5,000 rows written/day and ~2,000–3,000 API requests/day.

| Daily Free Cap | Est. per shop/day | Est. shops supported | Notes |
|---|---|---|---|
| 100k Worker requests | 2–3k | ~35 | Static assets excluded via `run_worker_first: ["/api/*"]` |
| 100k DO requests | 2–3k | ~35 | 1 RPC session per API call |
| **100k SQLite rows written** | **~5k** | **~15–20** | **Binding limit** — verify empirically in Phase 0 |
| 5M SQLite rows read | ~50k | ~100 | Index all list/filter queries; check `rowsRead` |
| 5 GB total storage | 20–100 MB/shop/yr | ~50 | Keep images/logos in R2, not SQLite |
| 10 ms CPU/request | Auth hashing is peak | Measure in Phase 0 | Tune PBKDF2 iterations for Free vs Paid |

### Upgrade triggers (Free → `$5` Workers Paid)
Upgrade immediately when **any** condition is met:
1. First paying production customer goes live.
2. Active pilot shops exceed 8–10.
3. Any daily Free quota exceeds 50% for 3 consecutive days.

### Upgrade runbook
1. Enable **Workers Paid (`$5`/month)** in the Cloudflare dashboard.
2. Optionally raise `limits.cpu_ms` in `wrangler.jsonc` (e.g., `30000`).
3. Configure spending limits / email alerts for Workers and Durable Objects.
4. **No code changes, schema changes, or data migrations required.**

---

## 5. Accounting, security & isolation invariants

- **Exact integer arithmetic:** Server is authoritative. Amounts in integer poisha (`৳1 = 100`), quantities `×1000`, unit costs `×10000`, half-up rounding at a single boundary.
- **Atomic Class T commits:** Document + double-entry journal (`SUM(debit) = SUM(credit)`) + stock/lot movements + audit + outbox + idempotency record commit inside one synchronous `ctx.storage.transactionSync(...)`.
- **Immutable posted history:** Corrections reverse and repost with version + reason + audit lineage. Drafts and quotations post zero journal/stock rows.
- **Cash session ON/OFF (MOD-005):** Historical openings post against `OPENING_EQUITY` with no session. Tracked-drawer cash requires an eligible OPEN session when ON; OFF permits sessionless cash; Bank/MFS-only and unpaid flows never require a session.
- **Idempotency:** Per-tenant `idempotency(operation_id, request_hash, status_code, response_json)`. Payload mismatch returns `IDEMPOTENCY_KEY_REUSED`; lost-ack retry returns stored response.
- **Physical tenant isolation:** `tenantId` is read only from the signed JWT and verified again inside `TenantDO` alongside role/permission checks.

---

## 6. Phased roadmap

Each phase is one bounded task slice on an isolated branch/draft PR with full automated tests and owner merge approval.

| Phase | Scope (MOD mapping) | Exit criteria |
|---|---|---|
| **0. Measurement spike** | Throw-away `TenantDO` + sample sale posting + PBKDF2 login benchmark on local Miniflare & Free preview | Measured `rowsWritten`/sale, `rowsRead`, CPU ms/login & sale, cold start; capacity table in §4 confirmed or adjusted |
| **1. Foundation** (MOD-000) | `worker/` Hono router, error envelope, Control D1 schema, signup → tenant provisioning (default COA), `/api/v1/auth/*`, `/me`, idempotency, audit, outbox, migration runner, Vitest + `@cloudflare/vitest-pool-workers` CI | Connected-mode login & `/me` pass against `wrangler dev` with unchanged `src/integration/auth.ts` |
| **2. Settings / Team / Roles** (MOD-001) | Users, roles, permissions, business settings | Connected settings workspace passes against `wrangler dev` |
| **3. Catalog + Inventory** (MOD-002..003) | Multilevel units + independent prices (D03), lots/serials/expiry, adjustments, import | All unit-chain & lot concurrency tests pass |
| **4. Parties + Money** (MOD-004..006) | Parties, ledgers, historical openings, cash sessions ON/OFF, Bank/MFS accounts, transfers | Ledgers reconcile; ON/OFF & cross-tenant tests pass |
| **5. Transactions** (MOD-007..009) | POS/sales (split/partial), purchases (split pay D06), sales/purchase returns & corrections | Double-entry, concurrency, and idempotent retry tests pass |
| **6. Remaining modules** (MOD-010..019) | Quotations, vendors, expenses (unpaid D07), warranty, reconciliation, daybook/audit, dashboard/search, online/COD, installments, bundles | Connected mode replaces each module's preview store |
| **7. Platform** (MOD-020..022) | SaaS control plane on Control D1, usage metering, R2 backups & restore drill, offline replay queue (MOD-020), period locks | Restore drill & Free→Paid runbook verified |

---

## 7. Proposed repository & test layout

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
    test/                     # Vitest + @cloudflare/vitest-pool-workers tests
  wrangler.jsonc              # main, assets, durable_objects, d1_databases, r2_buckets
```

### Verification layers
1. **Unit / domain tests:** integer poisha arithmetic, double-entry balance, unit chains, cash-session policy.
2. **Workers-runtime integration tests (`@cloudflare/vitest-pool-workers` / Miniflare):** isolated fresh `TenantDO` + Control D1 per test; cross-tenant denial; idempotency replay & mismatch; concurrent sales against shared stock; rollback on mid-transaction failure.
3. **Contract tests:** frontend decoders in `src/integration/*` validate real Worker responses.
4. **Playwright E2E:** connected mode against `wrangler dev` + existing `npm run check:ui-contract`, TypeScript, lint, and build gates.
