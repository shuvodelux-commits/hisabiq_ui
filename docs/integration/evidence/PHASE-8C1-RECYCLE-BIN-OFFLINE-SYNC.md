# Phase 8C-1 (MOD-020) — Source-Specific 30-Day Recycle Bin & Single-Writer Offline POS Sync Backend Evidence

- **Issue:** `#726`
- **Branch:** `issue-726-phase8c1-recycle-bin-offline-sync`
- **Base `main` SHA:** `3c3a3db`
- **Governance:** D19 (Cloudflare Workers + per-business SQLite `TenantDO` + shared Control D1 + R2), D20 (Exhaustive Backend Business-Rule Testing + Istanbul Coverage Floor `90/85/95/90`), Gemini Neon `/super-build` (`vendor/super-board @ d0b7d5a6850614ca809477c1af43d5d7da408726`, Draft PR only)
- **Super Build Preflight:** `df -h /` = `84G` free (≥ 23 GB), host = `gemini-neon`, `super-board-github-read.py --check` = exit `0`

---

## 1. Delivered Capabilities

1. **TenantDO Migration 11 & Backup/Reset Parity (`worker/src/tenant/migrations.ts`, `worker/src/tenant/backupPeriodStore.ts`, `worker/src/domain/permissions.ts`):**
   - Added 4 canonical RBAC permissions (`offline.device.view`, `offline.device.manage`, `offline.sync.push`, `offline.conflict.resolve`) and backfilled system roles in Migration 11 (`0011_recycle_bin_and_offline_sync`) as well as on v10 backup restore.
   - Created 5 per-tenant SQLite tables: `recycle_bin_entries`, `offline_devices`, `offline_device_users`, `sync_applied_ops`, and `sync_conflicts`, plus partial unique index `idx_offline_devices_single_writer ON offline_devices(writer_slot) WHERE status IN ('ACTIVE', 'DRAINING')` enforcing strict Single-Writer authorization at the database layer.
   - Upgraded `CURRENT_SCHEMA_VERSION = 11`, wired all 5 tables into parent-first backup export/restore and child-first Business Reset, and reset `sync_server_seq`, `offline_device_code_next`, and `offline_invoice_block_next = '1'` cleanly on Business Reset.

2. **Source-Specific 30-Day Recycle Bin (D14) (`worker/src/recovery/routes.ts`, `worker/src/tenant/recycleBinStore.ts`, `worker/src/tenant/TenantDO.ts`, source hooks in `saleStore.ts`, `purchaseStore.ts`, `partyStore.ts`, `expenseStore.ts`):**
   - 6 routes: `GET /api/v1/recycle-bin`, `GET /api/v1/recycle-bin/summary`, `GET /api/v1/recycle-bin/:id`, `POST /api/v1/recycle-bin/archive`, `POST /api/v1/recycle-bin/:id/restore`, `DELETE /api/v1/recycle-bin/:id`.
   - Strict D14 immutability: posted accounting/stock history (`SALE`, `PURCHASE`, `EXPENSE`, `PAYMENT`, `JOURNAL`, `CASH_SESSION`, etc.) is unconditionally rejected with `400 POSTED_HISTORY_IMMUTABLE`. Only non-posted drafts (`SALE_DRAFT`, `PURCHASE_DRAFT`) and soft-archived master records (`PRODUCT`, `CATEGORY`, `BRAND`, `UNIT`, `PARTY`, `CUSTOMER_GROUP`, `EXPENSE_CATEGORY`) are recoverable.
   - Strictly read-only GETs (zero writes on list/summary/detail; effective `EXPIRED` state projected at read time using `nowMs >= expires_epoch_ms`), identity-wide `party_roles` RBAC (blocking `LENDER`/`BORROWER` access via customer/supplier-only roles), `inventory.cost.view` gating on `PURCHASE_DRAFT`, domain write permission enforcement on every restore branch, case-insensitive `LOWER(sku)` / `LOWER(barcode)` collision checks (`409 RESTORE_CONFLICT`), shared `MAX_ACTIVE_PURCHASE_DRAFTS = 100` cap, source reactivation sync (`markRecycleRestoredForSourceTx`), FK-safe permanent purge across all 8 product FK tables + orphaned R2 image deletion, and automated expiry purge in `TenantDO.alarm()`.

3. **Single-Writer Offline Device Authorization, POS Snapshot, Authoritative Sync Replay & Typed Conflict Resolution (`worker/src/offline/routes.ts`, `worker/src/tenant/offlineSyncStore.ts`, `worker/src/tenant/saleStore.ts`, `worker/src/tenant/moneyStore.ts`):**
   - 18 routes: `GET /api/v1/offline/devices`, `POST /api/v1/offline/devices/register`, `POST /api/v1/offline/devices/gate`, `POST /api/v1/offline/devices/request`, `POST /api/v1/offline/devices/approve`, `POST /api/v1/offline/devices/deny`, `POST /api/v1/offline/devices/revoke`, `POST /api/v1/offline/devices/force-revoke`, `POST /api/v1/offline/devices/replace-writer`, `GET /api/v1/offline/:deviceId/offline-users`, `PUT /api/v1/offline/:deviceId/offline-users`, `GET /api/v1/offline/snapshot`, `POST /api/v1/offline/snapshot/report`, `POST /api/v1/sync/push`, `GET /api/v1/sync/pull`, `GET /api/v1/sync/status`, `GET /api/v1/sync/conflicts`, `POST /api/v1/sync/conflicts/:id/resolve`.
   - Strict boolean checks on `drainFirst` / `forceOldDevice` / `queueEmpty`; Owner/SUPER_ADMIN step-up password required on `force-revoke` and `replace-writer(forceOldDevice: true)`; 1 MiB streaming body cap (`413 PAYLOAD_TOO_LARGE`) on `POST /api/v1/sync/push`.
   - Offline POS Snapshot withholds `purchasePriceMinor` when actor lacks `inventory.cost.view`, enforces domain view gates (`party.customer.view`, `sale.invoice.view`), and exports zero credential hashes/PINs.
   - Authoritative single-transaction replay via `beforePostInTx` & `afterPostInTx` inside `ctx.transactionSync` for `postSaleTx` and `recordCustomerPaymentTx` (preventing split-transaction / `await` re-entrancy double-posting), ULID idempotency, SHA-256 payload mismatch detection (`PAYLOAD_MISMATCH` + audit), canonical 5-field `clientResultDigest` divergence detection, force-revoke quarantine (`DEVICE_QUARANTINED`), live `DRAINING` re-check on drain completion, and sticky-quarantine / non-mutating-403 typed conflict resolution (`RETRY_AS_IS`, `RETRY_WITH_PATCH`, `DISCARD`).

---

## 2. Route & Business Rule → Test Matrix (D20)

| Business Rule / Route | Test File & Case | Actual Result |
|---|---|---|
| Recycle Bin lifecycle (`POST /archive`, `GET /recycle-bin`, `/summary`, `/:id`, `POST /:id/restore`, `DELETE /:id`), D14 `400 POSTED_HISTORY_IMMUTABLE`, source hooks (sale/purchase draft delete, party archive, expense category archive), FK-safe purge (`409` on referenced product + R2 orphan cleanup on unreferenced product), cross-tenant physical isolation, RBAC & `inventory.cost.view` withholding | `worker/test/phase8c1RecycleBinOfflineSync.test.ts` — Test 1 | PASS |
| Single-Writer device enrollment (`register`, `gate`, `request`, `approve`, `deny`, `revoke`, `force-revoke`, `replace-writer`), SQLite partial unique index preventing dual active writers (`409`), Owner step-up password enforcement, `offline-users` whitelist, cost-withheld POS snapshot & `snapshot/report`, Backup/Restore & Business Reset parity (v11 schema + offline sequences) | `worker/test/phase8c1RecycleBinOfflineSync.test.ts` — Test 2 | PASS |
| Authoritative `POST /api/v1/sync/push` (`SALE_CREATE` + `CUSTOMER_RECEIPT_RECORD`), ULID idempotent retry (`DUPLICATE`), SHA-256 `PAYLOAD_MISMATCH`, `clientResultDigest` divergence detection, `OFFLINE` sale provenance, period lock (`PERIOD_LOCKED`), cash session ON/OFF (`CASH_SESSION_REQUIRED`), `GET /api/v1/sync/pull` incremental composite-cursor sync + PII filtering, `GET /api/v1/sync/status`, `GET /api/v1/sync/conflicts` & `POST /api/v1/sync/conflicts/:id/resolve` (`RETRY_AS_IS`, `RETRY_WITH_PATCH`, `DISCARD`) | `worker/test/phase8c1RecycleBinOfflineSync.test.ts` — Test 3 | PASS |
| Exhaustive Recycle Bin D20 validation & boundary matrix: system-reserved Walk-In `409 SYSTEM_RESERVED`, direct archive/purge for `SALE_DRAFT`/`PURCHASE_DRAFT`, `ALREADY_ARCHIVED` `409`, duplicate SKU/barcode `409 RESTORE_CONFLICT`, invalid ULIDs `400`, overdue `409 RECOVERY_EXPIRED`, and real `TenantDO.alarm()` expiry purge (`runDurableObjectAlarm === true`) | `worker/test/phase8c1RecycleBinOfflineSync.test.ts` — Test 4 | PASS |
| Exhaustive Offline Sync & Adversarial Regression D20 matrix: device/gate/snapshot/push validation bounds, error classification (`ENTITY_NOT_FOUND`, `VALIDATION_ERROR`, `PERMISSION_DENIED`), pull/conflict cursor pagination, immediate revoke & non-force replace, strict boolean step-up checks, 1 MiB `413`, nested `operationId` stripping, concurrent resolve race (`[200, 409]`), 5-field `clientResultDigest`, non-mutating `403 FORBIDDEN` on limited resolver role, sticky `DEVICE_QUARANTINED` across failed Owner retry + canonical `applyRounding`/`overpaymentMode` patch, source reactivation sync, deactivated product archive, case-insensitive SKU conflict `409` | `worker/test/phase8c1RecycleBinOfflineSync.test.ts` — Test 5 | PASS |

---

## 3. Executed Verification Commands & Exit Codes

| Command | Exit Code | Result Summary |
|---|---|---|
| `npm run test:worker:coverage` | `0` | **16 / 16** suites, **116 / 116** Workers-runtime tests passed |
| `npx tsc --noEmit` | `0` | 0 TypeScript errors across frontend & shared code |
| `npm run typecheck:worker` | `0` | 0 TypeScript errors across `worker/` |
| `npm run lint` | `0` | 0 ESLint errors |
| `npm run check:ui-contract` | `0` | Design guide, UI contract, focus, and ERP control audits green |
| `npm test` | `0` | **1,955 / 1,955** root unit & contract tests passed |
| `npm run build` | `0` | Vite production bundle built cleanly (`dist/`) |
| `npx wrangler deploy --dry-run --outdir /tmp/hisabiq-cf-dryrun` | `0` | `Total Upload: 1280.24 KiB / gzip: 224.17 KiB`, all 4 bindings (`TENANT`, `CONTROL_DB`, `MEDIA`, `ASSETS`) verified |

---

## 4. D20 Istanbul Coverage Summary (`npm run test:worker:coverage`)

| Metric | Actual | D20 Minimum Floor | Status |
|---|---|---|---|
| **Statements** | **95.46%** (`12239 / 12820`) | `≥ 90%` | PASS |
| **Branches** | **85.73%** (`7129 / 8315`) | `≥ 85%` | PASS |
| **Functions** | **98.54%** (`1562 / 1585`) | `≥ 95%` | PASS |
| **Lines** | **96.10%** (`11832 / 12311`) | `≥ 90%` | PASS |

Per-module coverage for Phase 8C-1 files:
- `worker/src/recovery/routes.ts`: **100.00% stmts / 66.66% branches / 100.00% funcs / 100.00% lines**
- `worker/src/offline/routes.ts`: **98.26% stmts / 75.00% branches / 100.00% funcs / 98.83% lines**
- `worker/src/tenant/migrations.ts`: **100.00% stmts / 100.00% branches / 100.00% funcs / 100.00% lines**
- `worker/src/tenant/offlineSyncStore.ts`: **93.66% stmts / 83.09% branches / 98.73% funcs / 93.71% lines**
- `worker/src/tenant/recycleBinStore.ts`: **91.71% stmts / 78.81% branches / 100.00% funcs / 91.85% lines**
- `worker/src/tenant/backupPeriodStore.ts`: **92.68% stmts / 80.40% branches / 100.00% funcs / 93.29% lines**

---

## 5. Independent Adversarial Review & Closing Verifier Log

- **Round 1 Adversarial Security & Accounting Reviewer (`2331880d4b9cae70dc50cea092043ab2`):** Identified **3 P0**, **9 P1**, and **3 P2** findings (15 total):
  - **P0-1:** Truthy boolean step-up bypass & silent active-writer revocation on `revoke` / `replace-writer` → **Fixed with strict `typeof === 'boolean'` validation, idempotent `drainFirst` on `DRAINING`, and mandatory step-up password on `forceOldDevice: true`.**
  - **P0-2:** Split-transaction / `await` re-entrancy double-posting during sync push and conflict resolution → **Fixed by passing atomic `beforePostInTx` / `afterPostInTx` hooks directly into `postSaleTx` and `recordCustomerPaymentTx`'s `ctx.transactionSync`.**
  - **P0-3:** Conflict retry RBAC/state guards & stale `sync_applied_ops` outcomes → **Fixed (guard `DEVICE_QUARANTINED` with `offline.device.manage`, forbid retry on `PERMISSION_DENIED`/`PAYLOAD_MISMATCH`, block auto-revoke while open conflicts exist, sync `sync_applied_ops` on resolve).**
  - **P1-1..P1-9 & P2-1..P2-3:** Hardened `pullSyncChanges` (whitelisted tables, PII filtering, composite cursor), snapshot/offline-users RBAC, `operationId` stripping, `businessDate` enforcement, 1 MiB streaming push cap, Recycle Bin RBAC (`party_roles` identity-wide, `inventory.cost.view`, domain write perms, case-insensitive SKU/barcode, all 8 product FK tables + R2 orphan cleanup, strictly read-only GETs, source reactivation sync), and Business Reset offline sequence reset + v10 restore `offline.*` permission backfill.
- **Closing Verifier Round 1 (`398cd4b52d0eff46f5e1a81f7f45742c`):** Verified **14 / 15** Round 1 fixes and surfaced **5 surgical follow-ups (2 P1 + 3 P2)**:
  - **NEW-1 (P1):** Made `DEVICE_QUARANTINED` sticky across failed retries (checking both `conflict.reason_code` and `sync_applied_ops.outcome`), rethrew `FORBIDDEN` directly without mutating `sync_conflicts`, and updated `suggested_actions_json` on non-quarantined retry failure.
  - **NEW-2 (P1):** Expanded `ALLOWED_DIGEST_KEYS` and safe-integer validation to accept canonical 5-field `clientResultDigest` (`itemsTotalMinor`, `discountMinor`, `grandTotalMinor`, `paidMinor`, `dueMinor`).
  - **NEW-3 (P2):** Aligned `ALLOWED_SALE_PATCH_KEYS` with `validateSaleCreateInput` (`applyRounding`, `overpaymentMode`).
  - **NEW-4 (P2):** Shared `MAX_ACTIVE_PURCHASE_DRAFTS = 100` between `recycleBinStore.ts` and `purchaseStore.ts`.
  - **NEW-5 (P2):** Re-read live `offline_devices.status` inside `pushSyncOperations` closing transaction (`WHERE id = ? AND status = 'DRAINING'`) and unified Recycle Bin expiry boundary to `nowMs >= row.expires_epoch_ms`.
- **Closing Adversarial Verifier Round 2 (`6e6c8e5211823fe6fb0da18130787029`):** Verdict **`CLEAR`** — all 5 items (`NEW-1`–`NEW-5`) independently verified with `file:line` citations and regression tests, zero remaining P0/P1/P2 defects.
