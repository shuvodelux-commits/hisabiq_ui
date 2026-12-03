# Phase 8B-1 (MOD-022) — Accounting Period Locks, Dual-Mode Backups, Smart Rolling R2 Alarm, Business Reset & Live Security Sessions Evidence

- **Issue:** `#722`
- **Branch:** `issue-722-phase8b1-backup-periods-security`
- **Base `main` SHA:** `c41e625`
- **Governance:** D19 (Cloudflare Workers + per-business SQLite `TenantDO` + shared Control D1 + R2), D20 (Exhaustive Backend Business-Rule Testing + Istanbul Coverage Floor `90/85/95/90`), Gemini Neon `/super-build` (`vendor/super-board @ d0b7d5a6850614ca809477c1af43d5d7da408726`, Draft PR only)
- **Super Build Preflight:** `df -h /` = `84G` free (≥ 23 GB), host = `gemini-neon`, `super-board-github-read.py --check` = exit `0`

---

## 1. Delivered Capabilities

1. **Accounting Period Locks & Permission-Based Reopen (`worker/src/periods/routes.ts`, `worker/src/tenant/backupPeriodStore.ts`):**
   - `GET /api/v1/periods`, `POST /api/v1/periods/close`, `POST /api/v1/periods/reopen`
   - RBAC permissions added in `worker/src/domain/permissions.ts` and backfilled in TenantDO migration v10 (`0010_backup_periods_metering`): `periods.view`, `periods.close`, `periods.reopen`, `backup.view`, `backup.manage`.
   - Enforces `409 PERIOD_LOCKED` unconditionally across all accounting postings, party openings & corrections, cash session open/close/reopen, inventory adjustments, 0-value/full sales, purchases, returns, landed costs, expenses, settlements, batch product opening-stock imports (including 0-cost stock), and voids dated `≤ lockedThroughDate`.
   - Guards `closePeriodTx` with `409 OPEN_CASH_SESSION` if any tracked cash session on `≤ lockedThroughDate` is still `OPEN`.
   - Allows non-posting sale/purchase drafts, master-data edits, and dates `> lockedThroughDate` while locked.
   - Supports full or partial period reopen gated strictly by `periods.reopen` with mandatory reason (`≥ 5` chars) and `PERIOD_CLOSED` / `PERIOD_REOPENED` audit trail.

2. **Dual-Mode Backups, Dry-Run Inspect, Atomic Restore & Business Reset (`worker/src/backup/routes.ts`, `worker/src/domain/backupCrypto.ts`, `worker/src/tenant/backupPeriodStore.ts`):**
   - `GET /api/v1/backup/status`, `GET /api/v1/backup/history`, `POST /api/v1/backup/secret`, `POST /api/v1/backup/export`, `POST /api/v1/backup/inspect`, `POST /api/v1/backup/restore`, `POST /api/v1/backup/reset`, `GET /api/v1/backup/r2/:tier/:name`, `POST /api/v1/backup/maintenance/run`.
   - Pure WebCrypto SHA-256 JSON archives by default + optional AES-256-GCM encryption (PBKDF2-SHA256, 16-byte salt, 12-byte IV, AES-GCM AAD `hisabiq-backup:v1:${tenantId}`, 8 KB chunked base64).
   - Streaming 5 MiB body cap (`413 PAYLOAD_TOO_LARGE`) via `readJsonObject`, tamper check (`400 BACKUP_CHECKSUM_MISMATCH`), cross-tenant denial (`403 TENANT_MISMATCH`), and atomic single-`transactionSync` restore with unknown-column/empty-row/non-scalar/FK-violation rejection (`400 INVALID_BACKUP_ARCHIVE`), active-owner survival assertion, and unconditional `backup_secret_hash` preservation.
   - Business Reset wipes all operational transactions, journals, stock, parties, products, drafts, period locks, and non-system GL accounts, resets all 13 canonical sequences + `barcode_seq` (`100000`), re-seeds default units/location/GL/Main Cash/expense categories, and preserves Owner/Team users, Roles, Settings & Control D1 subscription.
   - Owner Step-Up password (with 5-attempt / 15-min Control D1 `429 ACCOUNT_LOCKED` lockout) or `SUPER_ADMIN` `READ_WRITE` override + exact `"RESTORE <BUSINESS_NAME>"` / `"RESET <BUSINESS_NAME>"` confirmation phrase + automatic pre-destructive R2 safety snapshot (pruned to last 3).

3. **Smart Rolling R2 DO Alarm & Daily Usage Metering (`worker/src/tenant/TenantDO.ts`, `worker/src/control/migrations/0004_control_metering_security.sql`, `worker/src/saas/commerceRoutes.ts`):**
   - `provisionTenant` auto-schedules the nightly Durable Object alarm; `alarm()` isolates R2 backup and Control D1 metering error boundaries and unconditionally reschedules in `finally`.
   - Smart rolling retention: 7-day nightly R2 backups (`backups/{tenantId}/daily/{YYYY-MM-DD}.json`) skipping idle days with 0 writes + 4 weekly checkpoints (`backups/{tenantId}/weekly/{YYYY-Www}.json`) + 3 pre-destructive safety snapshots.
   - Daily telemetry roll-up into Control D1 `tenant_usage_daily` + `tenant_profiles.storage_used_mb` surfaced in `GET /api/v1/saas/tenants/:id` (`usageTelemetry`).

4. **Live Security Settings, Active Sessions & Credential Rotation (`worker/src/security/routes.ts`, `worker/src/auth/routes.ts`):**
   - `GET /api/v1/settings/security`, `GET /api/v1/settings/security/sessions`, `POST /api/v1/settings/security/sessions/:familyId/revoke`, `POST /api/v1/settings/security/sessions/revoke-all`, `POST /api/v1/settings/security/password`, `POST /api/v1/settings/security/pin`.
   - Captures sanitized `User-Agent`, derived `device_label`, and `last_used_at` on signup, login, PIN login, refresh rotation, and tenant switch.
   - Enforces Control D1 `429 ACCOUNT_LOCKED` brute-force protection on password, PIN, and backup secret verification, preserves whitespace verbatim, blocks support-access override tokens (`403`), revokes other active sessions on password change, requires `currentPassword` step-up on initial PIN setup, and records zero plaintext secrets in logs/audit.

---

## 2. Route & Business Rule → Test Matrix (D20)

| Business Rule / Route | Test File & Case | Actual Result |
|---|---|---|
| `GET/POST /api/v1/periods`, `/close`, `/reopen`, `409 PERIOD_LOCKED` on expense/void/party opening, drafts & future dates allowed, `periods.reopen` custom-role RBAC & audit events | `worker/test/phase8b1BackupPeriodsSecurity.test.ts` — Test 1 | PASS |
| `GET /backup/status`, `POST /backup/secret` setup & rotation, SHA-256 plaintext & AES-256-GCM encrypted export, tamper `400 BACKUP_CHECKSUM_MISMATCH`, cross-tenant `403 TENANT_MISMATCH`, wrong phrase `400 CONFIRMATION_MISMATCH`, atomic encrypted restore | `worker/test/phase8b1BackupPeriodsSecurity.test.ts` — Test 2 | PASS |
| Owner `nowIso` clock-poisoning blocked (`403`), rolling 7d/4w R2 auto-pruning, idle-day skip, self-serve R2 download + foreign `404` + path traversal `400`, `usageTelemetry` in `GET /api/v1/saas/tenants/:id`, Business Reset preserving Team/Roles/Settings & resetting units + `EXP-000001` sequence | `worker/test/phase8b1BackupPeriodsSecurity.test.ts` — Test 3 | PASS |
| `GET /settings/security`, `GET /settings/security/sessions` with `Chrome on Windows` UA metadata, single/bulk active-family revocation, mandatory `currentPassword` on initial PIN setup, PIN update + forgot-PIN recovery, password change revoking other sessions, support-token `403` isolation, zero plaintext secrets in audit | `worker/test/phase8b1BackupPeriodsSecurity.test.ts` — Test 4 | PASS |
| `409 OPEN_CASH_SESSION` deadlock guard on `closePeriodTx`, locked 0-variance cash day reopen `409 PERIOD_LOCKED`, 0-value sale & 0-cost opening-stock batch import `409 PERIOD_LOCKED`, inventory adjustment lock, partial period reopen rollback | `worker/test/phase8b1BackupPeriodsSecurity.test.ts` — Test 5 | PASS |
| Auto-scheduled DO `alarm()` verified via `runDurableObjectAlarm(stub) === true`, streaming `413 PAYLOAD_TOO_LARGE`, crypto iteration/base64 guards, unknown-column & missing-owner atomic restore rollback (`400 INVALID_BACKUP_ARCHIVE`), `backup_secret_hash` injection prevention, R2 metadata mismatch `404`, `SUPER_ADMIN` `READ_WRITE` vs `READ_ONLY` reset, safety snapshot pruning (`≤ 3`) | `worker/test/phase8b1BackupPeriodsSecurity.test.ts` — Test 6 | PASS |
| 5-attempt Control D1 `429 ACCOUNT_LOCKED` on password, 6-digit PIN, and backup secret rotation; whitespace-preserving passwords; cross-tenant session revoke `404`; `revoke-all` with `includeCurrent: true` | `worker/test/phase8b1BackupPeriodsSecurity.test.ts` — Test 7 | PASS |

---

## 3. Executed Verification Commands & Exit Codes

| Command | Exit Code | Result Summary |
|---|---|---|
| `npm run typecheck:worker` | `0` | 0 TypeScript errors across `worker/` |
| `npx tsc --noEmit` | `0` | 0 TypeScript errors across frontend & shared code |
| `npm run lint` | `0` | 0 ESLint errors |
| `npm run check:ui-contract` | `0` | Design guide, UI contract, focus, and ERP control audits green |
| `npm test` | `0` | **1,951 / 1,951** root unit & contract tests passed |
| `npm run test:worker:coverage` | `0` | **15 / 15** suites, **111 / 111** Workers-runtime tests passed |
| `npm run build` | `0` | Vite production bundle built cleanly (`dist/`) |
| `npx wrangler deploy --dry-run --outdir /tmp/hisabiq-cf-dryrun` | `0` | `Total Upload: 1137.11 KiB / gzip: 199.39 KiB`, all 4 bindings (`TENANT`, `CONTROL_DB`, `MEDIA`, `ASSETS`) verified |

---

## 4. D20 Istanbul Coverage Summary (`npm run test:worker:coverage`)

| Metric | Actual | D20 Minimum Floor | Status |
|---|---|---|---|
| **Statements** | **95.55%** (`10982 / 11493`) | `≥ 90%` | PASS |
| **Branches** | **86.24%** (`6377 / 7394`) | `≥ 85%` | PASS |
| **Functions** | **98.41%** (`1362 / 1384`) | `≥ 95%` | PASS |
| **Lines** | **96.25%** (`10604 / 11017`) | `≥ 90%` | PASS |

Per-module coverage for Phase 8B-1 files:
- `worker/src/periods/routes.ts`: **100% stmts / 100% branches / 100% funcs / 100% lines**
- `worker/src/domain/backupCrypto.ts`: **96.22% stmts / 91.17% branches / 100% funcs / 98.00% lines**
- `worker/src/security/routes.ts`: **96.19% stmts / 84.21% branches / 100% funcs / 96.19% lines**
- `worker/src/tenant/backupPeriodStore.ts`: **94.00% stmts / 80.82% branches / 100% funcs / 94.70% lines**
- `worker/src/backup/routes.ts`: **93.24% stmts / 82.71% branches / 100% funcs / 96.47% lines**

---

## 5. Independent Adversarial Review & Closing Verifier Log

- **Round 1 Adversarial Security & Accounting Reviewer:** Identified **4 P0**, **7 P1**, and **4 P2** findings:
  - **P0-1:** Period-lock bypasses on 0-variance cash day reopen, 0-value sales/purchases/returns/voids, 0-cost batch opening stock import, and legacy `createSale` → **Fixed across all 6 stores + `TenantDO.ts`**.
  - **P0-2:** Missing brute-force lockout (`429 ACCOUNT_LOCKED`) on password/PIN/backup-secret step-up routes → **Fixed via shared Control D1 `login_attempts` helpers in `tenantGuard.ts`**.
  - **P0-3:** Nightly R2 DO `alarm()` never scheduled on provisioning and could die after transient R2/D1 error → **Fixed (`provisionTenant` schedules alarm, R2 & D1 try/catch isolated, `alarm()` reschedules unconditionally in `finally`)**.
  - **P0-4:** Business Reset sequence keys mismatched & wiped `units` without re-seeding → **Fixed (all 13 canonical sequence keys + `barcode_seq = 100000`, `default_units_seeded` deleted + `seedDefaultUnitsOnce`, custom GL deleted)**.
  - **P1-1..P1-7 & P2-1..P2-4:** Replaced `readBoundedBackupJson` with streaming `readJsonObject(5 MiB)`, hardened restore (unconditional `backup_secret_hash` preservation, strict column/row/scalar validation, `400` constraint wrapping, active-owner survival), populated `device_label`/`user_agent`/`last_used_at` in `auth/routes.ts`, guarded `closePeriodTx` against `409 OPEN_CASH_SESSION`, gated `nowIso` to `SUPER_ADMIN` override + dedicated `assertCanManageBackup` RPC, tracked `touchTenantWriteTx` in `writeAudit`, removed whitespace trimming on secrets, added 8 KB chunked base64 + AES-GCM AAD `tenantId`, active-family counts, mandatory initial PIN step-up, and expanded D20 suite to 7 tests.
- **Closing Adversarial Verifier Verdict:** **CLEAR** (all 15 items independently verified with `file:line` proof, zero remaining P0/P1 blockers).
