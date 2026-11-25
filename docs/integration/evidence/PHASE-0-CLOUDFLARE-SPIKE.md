# Phase 0 Evidence: Cloudflare Workers + Per-Business SQLite `TenantDO` Measurement Spike

*Issue: `#682` · Decision: `D19` · Runtime: `workerd` via `@cloudflare/vitest-plugin@1.9.2` + `wrangler@4.148.0` (root) / `4.168.0` (worker) · Date: 2026-11-24.*

## 1. Empirical Measurements (`workerd` / Miniflare)

### 1.1 Realistic 3-Line Split-Pay POS Sale (`TenantDO.postSpikeSale`)
Scenario: 3 products (Miniket Rice 2.000 bags, Soybean Oil 1.000 bottle, Loose Sugar 1.500 kg), split Cash (`৳600`) + bKash (`৳400`) + Customer Due (`৳322.50`), committing inside **one synchronous `ctx.storage.transactionSync()`**:
- `sales` (1 row + PK + `invoice_no UNIQUE` + `idx_sales_business_date`)
- `sale_lines` (3 rows + PK + `idx_sale_lines_sale_id`)
- `products` stock deduction (1 coalesced `UPDATE` per distinct SKU)
- `stock_movements` (3 rows + PK + `idx_stock_movements_product_id`)
- `journal_entries` (1 row + PK + `idx_journal_entries_source`)
- `journal_lines` (6 balanced signed rows: Cash, bKash, AR, Sales Revenue, COGS, Inventory + PK + `idx_journal_lines_entry_id`)
- `audit_events` (1 row), `outbox_events` (1 row), `idempotency_keys` (1 row), `tenant_meta` (`sale_seq` increment)

| Metric | Measured Value |
|---|---|
| **`rowsWritten` (including SQLite B-tree/index writes)** | **54 rows** |
| **`rowsRead`** | **9 rows** |
| **SQL statements executed** | **27 statements** |
| **End-to-end execution time (warm DO)** | **~2.0 ms** |
| **Idempotent replay (`replayed: true`) `rowsWritten`** | **0 rows** |
| **Wrangler bundle size (`wrangler deploy --dry-run`)** | **87.22 KiB uncompressed / 21.69 KiB gzip** (0.13% of 64 MiB cap; 163 static SPA assets) |

#### Impact on Cloudflare Free Capacity Table
- Typical active shop (~100 sales/day + ~30 other writes such as purchases, payments, adjustments) writes **~6,500–7,500 SQLite rows/day** (higher than the earlier pre-spike estimate of ~5,000 because SQLite secondary indexes and `TEXT PRIMARY KEY` autoindexes each count as row writes).
- **Updated Free-plan binding ceiling (100,000 `rowsWritten`/day account-wide, resetting 00:00 UTC / 06:00 Asia/Dhaka):** **~12–14 active shops**.
- **Confirmed upgrade trigger:** Upgrade to `$5`/month Workers Paid (50,000,000 `rowsWritten`/month included ≈ 200+ active shops) **before the first paying customer goes live or when exceeding 8–10 pilot shops / 50% daily quota for 3 consecutive days**.
- **Write-optimization lever for Phases 1–5:** Using `WITHOUT ROWID` on ULID-keyed tables (eliminating the duplicate `sqlite_autoindex_*` B-tree) and avoiding redundant indexes on append-only tables can cut `rowsWritten` per sale by ~35–45% without reducing durability or audit coverage.

---

### 1.2 WebCrypto PBKDF2-SHA256 CPU Latency (`worker/src/auth/pbkdf2.ts`)

| PBKDF2 Iterations | Hash Time (ms) | Verify Time (ms) | Safe Under Workers Free 10 ms CPU Cap? |
|---|---:|---:|---|
| **10,000** | **6.00 ms** | **5.00 ms** | **Yes** (recommended Free default + Rate Limiting binding + account lockout) |
| 25,000 | 13.00 ms | 14.00 ms | **Risk of Error 1102** on Free; safe on Paid |
| 50,000 | 28.00 ms | 27.00 ms | **Exceeds Free 10 ms**; safe on Paid |
| 100,000 | 55.00 ms | 55.00 ms | **Exceeds Free 10 ms**; recommended on `$5` Workers Paid (30s CPU cap) |

#### Phase 1 Auth Policy Derived From Measurement
1. Store iteration count inside every hash (`pbkdf2_sha256$<iterations>$<saltHex>$<hashHex>`).
2. Default to `FREE_SAFE_ITERATIONS = 10_000` on Workers Free (paired with Cloudflare Workers Rate Limiting and failed-attempt lockout in Control D1).
3. On upgrade to `$5` Workers Paid, raise `PBKDF2_ITERATIONS=100000` in environment variables; `needsRehash(storedHash, targetIterations)` transparently re-hashes each user's credential on their next successful login — **zero migration or password reset required**.

---

## 2. Architectural Learning Confirmed in `workerd`

- **Typed `RpcResult<T>` across Durable Object RPC boundaries:** Throwing uncaught `DomainError` exceptions directly out of a Durable Object RPC method logs uncaught DO isolate rejections in `workerd`. Wrapping DO RPC methods in `runRpc()` returns a typed discriminated union (`{ ok: true, data } | { ok: false, error: { code, message, status, details } }`) while keeping synchronous `throw` inside `ctx.storage.transactionSync(...)` so SQLite rolls back atomically on every business rejection (`INSUFFICIENT_STOCK`, `IDEMPOTENCY_KEY_REUSED`, `TENANT_MISMATCH`, `OVERPAYMENT_NOT_ALLOWED`).

---

## 3. Scenario Matrix → Test Evidence

| Scenario | Test File & Case | Result |
|---|---|---|
| Happy path 3-line partial-pay sale + balanced double-entry + stock + `rowsWritten`/`rowsRead` | `worker/test/phase0Spike.test.ts` #1 | PASS |
| Validation & boundary (invalid ULID, float poisha, overpayment, invalid date, zero writes) | `worker/test/phase0Spike.test.ts` #2 | PASS |
| Physical two-tenant isolation (`TenantDO` A vs B) + Control D1 + cross-tenant `403 TENANT_MISMATCH` | `worker/test/phase0Spike.test.ts` #3 | PASS |
| Single-transaction atomicity & rollback (insufficient stock on line 2 + mid-tx fault injection) | `worker/test/phase0Spike.test.ts` #4 | PASS |
| Idempotent replay (0 writes, identical receipt) & `409 IDEMPOTENCY_KEY_REUSED` mismatch | `worker/test/phase0Spike.test.ts` #5 | PASS |
| Concurrency (two parallel sales racing for limited stock → 1 succeeds, 1 `409 INSUFFICIENT_STOCK`, no negative stock) | `worker/test/phase0Spike.test.ts` #6 | PASS |
| WebCrypto PBKDF2-SHA256 password/PIN verify, malformed-hash fail-closed, `needsRehash`, iteration benchmark | `worker/test/phase0Spike.test.ts` #7 | PASS |
| Worker `/api/v1/health`, `/api/*` 404 HisabIQ error envelope, R2 `MEDIA` put/get/delete round-trip | `worker/test/phase0Spike.test.ts` #8 | PASS |
| `wrangler.jsonc` D19 bindings (`new_sqlite_classes`, `run_worker_first`, `CONTROL_DB`, `MEDIA`), `vite.config.ts` `/api → 8787`, frontend `src/integration/http.ts` error decoding | `tests/cloudflareConfigContract.test.ts` #1–3 | PASS |
| UI keyboard/touch/mobile/a11y | N/A — Phase 0 makes zero React UI changes (existing `npm run check:ui-contract` and `npm test` verify zero frontend regressions) | N/A (documented) |
| Offline sync | N/A — Phase 0 spike only; offline replay lands in Phase 8 (MOD-020) | N/A (documented) |
| Cash session ON/OFF | N/A — Phase 0 spike measures raw sale writes; MOD-005 ON/OFF policy lands in Phase 4 | N/A (documented) |
