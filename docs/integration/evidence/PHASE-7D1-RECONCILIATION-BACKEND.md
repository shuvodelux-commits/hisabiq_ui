# Phase 7D-1 (MOD-014) — Bank & MFS Reconciliation Worker Backend Verification Evidence

- **Issue:** `#740` — Phase 7D-1 (`MOD-014` — Bank & MFS Reconciliation Worker Backend)
- **Branch:** `issue-740-phase7d1-reconciliation-backend`
- **Base commit (`origin/main`):** `924518b9ba0f0782c4f774878705805f9da762e9`
- **Architecture & Test Mandates:** D08.11 (statement parsing & deterministic matching), D19 (Cloudflare Workers + shared D1 control plane + per-business SQLite `TenantDO` + R2 statement storage), D20 (exhaustive Workers-runtime business-rule tests + Istanbul coverage gate).
- **Non-Goals / Scope Discipline:** `src/pages/Reconciliation.tsx`, `src/integration/moduleRegistry.ts` (`reconciliation: 'pending'`), `Vendors`, `Reports`, and unrelated UI workspaces remain untouched (Phase 7D-2 connects the live UI to this backend).

---

## 1. Deliverables Implemented

1. **Tenant SQLite Migration v14 (`worker/src/tenant/migrations.ts`):**
   - `account_reconciliations` (ULID `id`, `number` via `rec_seq`, `account_id` FK -> `money_accounts`, `from_date`, `to_date` with `CHECK (from_date <= to_date)`, `status IN ('IN_PROGRESS', 'COMPLETED')`, `statement_opening_minor`, `statement_closing_minor`, `book_opening_snapshot_minor`, `book_closing_snapshot_minor`, `difference_snapshot_minor`, `completed_ledger_snapshot_json`, `note`, `completed_at`, `completed_by_id`, `completed_by_name`, `reopened_at`, `reopened_by_id`, `reopened_by_name`, `reopen_reason`, `version`, audit columns).
   - `bank_statement_files` (ULID `id`, `reconciliation_id` FK -> `account_reconciliations`, `file_name`, `mime_type`, `sha256_hex`, `byte_size`, `r2_key`, `parse_status`, `detected_from_date`, `detected_to_date`, `detected_opening_minor`, `detected_closing_minor`, `problems_json`, `imported_at`, `uploaded_by_id`, `uploaded_by_name`, `uploaded_at`).
   - `statement_lines` (ULID `id`, `reconciliation_id` FK -> `account_reconciliations`, `file_id` FK -> `bank_statement_files`, `line_no`, `business_date`, `description`, `reference`, `amount_minor`, `balance_minor`, `edited_by_user`, `created_at`).
   - `reconciliation_matches` (ULID `id`, `reconciliation_id`, optional unique `statement_line_id` within a session via `idx_recon_matches_unique_stmt`, optional unique `journal_line_id` within a session via `idx_recon_matches_unique_jl` and across ALL reconciliations for `AUTO_MATCHED`/`MANUAL_MATCHED` via `idx_recon_matches_global_jl`, plus `state`, `note`, `created_by_id`, `created_by_name`, `created_at`, `updated_at`).
   - Sequence initialization: `rec_seq = '0'`.
2. **Domain Validation, Statement Parsing, Matching & Summary Engine (`worker/src/domain/reconciliationValidation.ts`):**
   - Strict query & body validators rejecting unknown keys, prototype-pollution keys, invalid ULIDs, malformed/reverse calendar dates (`YYYY-MM-DD`), invalid cursor/limit bounds, out-of-range money integers, and oversized base64/JSON payloads (`413`).
   - `inspectAndParseStatementFile`: UTF-8 fatal decoding with BOM strip, binary/EXE/ELF/ZIP/JPEG/PNG rejection, honest `%PDF-` handling (`parseStatus: 'UNREADABLE'`, `problems: [{ code: 'PDF_EXTRACTION_UNSUPPORTED' }]` with R2 archival intact), memory-bounded RFC-4180 CSV parser (`MAX_CSV_PARSED_ROWS = MAX_STATEMENT_LINES + 50`) supporting English + Bangla headers/numbers, currency formatting, Debit parentheses/negative values, Direction (`DR`/`CR`), strict calendar dates, control-char sanitization (`sanitizeCsvSingleLineText`), and problem surfacing into `NEEDS_REVIEW`.
   - Deterministic `computeMatchSuggestionsAndConflicts` (reference/exact-date match + same-amount date proximity `days <= 3` / `days <= 7` + statement discrepancy surfacing), `selectUnambiguousAutoMatches` (skipping ambiguous 1-to-many amount pairs), and `computeReconciliationSummary` completion blockers (`!hasConfirmedStatement || effectiveStatementClosing === null`, `needsReview > 0`, `statementOnly > 0`, `ledgerOnly > 0`, `unhandledLedger > 0`, `conflicts.length > 0`, `differenceMinor !== 0`).
3. **TenantDO Persistence, Accounting Attribution, Period Locks & R2 Security (`worker/src/tenant/reconciliationStore.ts`, `worker/src/tenant/TenantDO.ts`, `worker/src/reconciliation/routes.ts`, `worker/src/index.ts`):**
   - 10 authenticated HTTP routes under `/api/v1/money/reconciliations*` enforcing RBAC (`cash.account.view`, `bank.account.view`, `money.account.manage`, `periods.reopen`), non-disclosing `403` when an account exists for a denied account type, CAS `version` conflict checks (`409 VERSION_CONFLICT`), `Idempotency-Key` replay/mismatch (`409 IDEMPOTENCY_KEY_REUSED`), and `assertPeriodOpenTx` across both `fromDate` and `toDate` for mutations.
   - R2 statement upload/download bounded to `tenants/<tenantId>/reconciliations/<reconciliationId>/<fileId>`, verified `customMetadata` (`tenantId`, `reconciliationId`, `fileId`, `sha256Hex`), exact `buffer.byteLength === meta.byteSize`, computed SHA-256 verification against `meta.sha256Hex`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store, private`, and ByteString-safe RFC 5987 `Content-Disposition`.
   - Multi-source ledger row attribution in `resolveDocumentMapping` (`SALE`/`SALE_PAYMENT`/`SALE_VOID` -> `SALE`, `PURCHASE`/`PURCHASE_LANDED_COST`/`PURCHASE_VOID` -> `PURCHASE`, `EXPENSE`/`EXPENSE_PAYMENT`/`EXPENSE_VOID` -> `EXPENSE`, `CUSTOMER_PAYMENT`/`CUSTOMER_PAYMENT_VOID` -> `CUSTOMER_PAYMENT`, `SUPPLIER_PAYMENT`/`SUPPLIER_PAYMENT_VOID` -> `SUPPLIER_PAYMENT`, `MONEY_ACCOUNT`/`MONEY_ACCOUNT_OPENING` -> `MONEY_ACCOUNT`, `CASH_SESSION_*` -> `CASH_SESSION`, `WARRANTY_*` -> `WARRANTY_CLAIM`, `MONEY_MOVEMENT` -> `MONEY_MOVEMENT`) plus post-completion live ledger diff (`ADDED`, `REMOVED`).
4. **Backup v14, Period Reset, Pre-v14 Restore Backfill & Global Search (`worker/src/tenant/backupPeriodStore.ts`, `worker/src/tenant/opsStore.ts`):**
   - Upgraded `CURRENT_SCHEMA_VERSION = 14`, included all 4 reconciliation tables in parent-first backup & child-first wipe, preserved `rec_seq`, and added pre-v14 `rec_seq` backfill on restore.
   - Extended `GET /api/v1/search` (`opsStore.ts` + `src/integration/ops.ts`) with permission-filtered `reconciliations` results (`cash.account.view` / `bank.account.view`).
5. **Typed Frontend Contract Adapter & Live Decoders (`src/integration/reconciliation.ts`, `worker/test/liveFrontendDecoders.mjs`, `worker/test/liveFrontendDecoders.d.mts`):**
   - Implemented strict fail-closed envelope decoders (`decodeReconciliationListEnvelope`, `decodeReconciliationWorkspaceEnvelope`, `decodeStatementPreviewEnvelope`), RBAC helpers, and `requestJson` client methods; verified every Worker response passes the live frontend decoders verbatim.

---

## 2. Executed Verification Commands & Results

All verification gates ran strictly sequentially on the final `issue-740-phase7d1-reconciliation-backend` code:

| Verification Command | Result | Key Metrics / Outcome |
| --- | --- | --- |
| `node --experimental-strip-types --test tests/phase7d1ReconciliationValidation.test.ts` | Exit `0` | `4/4` unit & contract decoder tests passed |
| `npm run test:worker:coverage` | Exit `0` | `19/19` test files, `134/134` tests passed (including `7/7` in `phase7d1Reconciliation.test.ts`; Istanbul D20 gate PASS) |
| `npm run typecheck:worker` | Exit `0` | Clean Worker TypeScript compilation |
| `node_modules/.bin/tsc --noEmit` | Exit `0` | Clean Frontend TypeScript compilation |
| `npm run lint` | Exit `0` | `0` errors across full repository (`1236` pre-existing warnings in unrelated test files; `0` in `phase7d1Reconciliation.test.ts`) |
| `npx eslint --max-warnings 0 worker/src/domain/reconciliationValidation.ts worker/src/tenant/reconciliationStore.ts worker/src/reconciliation/routes.ts worker/src/tenant/opsStore.ts worker/src/tenant/migrations.ts worker/src/tenant/backupPeriodStore.ts worker/src/index.ts worker/src/tenant/moneyStore.ts src/integration/reconciliation.ts src/integration/ops.ts tests/phase7d1ReconciliationValidation.test.ts worker/test/phase7d1Reconciliation.test.ts worker/test/liveFrontendDecoders.mjs worker/test/liveFrontendDecoders.d.mts` | Exit `0` | `0` warnings, `0` errors on all Phase 7D-1 owned/touched files (`TenantDO.ts` only carries pre-existing `_ignored` warnings at lines 2341 & 2378) |
| `npm run check:ui-contract` | Exit `0` | Design guide v2.2 & control/UI contract guards pass |
| `npm test` | Exit `0` | `1990/1990` subtests passed (`0` failed, `0` skipped) |
| `npm run build` | Exit `0` | Production Vite build succeeded (`Reconciliation` UI unchanged) |

---

## 3. Istanbul Coverage Summary (D20 Gate)

### Global Coverage (`npm run test:worker:coverage` — Thresholds: `>=90% S / >=85% B / >=95% F / >=90% L`)
- **Statements:** `95.17%` (`15258 / 16031`)
- **Branches:** `86.12%` (`9277 / 10771`)
- **Functions:** `98.56%` (`1849 / 1876`)
- **Lines:** `95.76%` (`14757 / 15409`)

### Phase 7D-1 Module Breakdown

| File | Statements | Branches | Functions | Lines |
| --- | --- | --- | --- | --- |
| `worker/src/domain/reconciliationValidation.ts` | `88.81%` (`532/599`) | `83.21%` (`456/548`) | `95.91%` (`47/49`) | `89.91%` (`508/565`) |
| `worker/src/reconciliation/routes.ts` | `97.56%` (`120/123`) | `75.00%` (`42/56`) | `92.30%` (`12/13`) | `98.36%` (`120/122`) |
| `worker/src/tenant/reconciliationStore.ts` | `95.08%` (`464/488`) | `86.47%` (`294/340`) | `97.29%` (`36/37`) | `95.09%` (`446/469`) |
| `worker/src/tenant/TenantDO.ts` | `95.07%` (`1602/1685`) | `77.79%` (`452/581`) | `99.80%` (`518/519`) | `95.71%` (`1585/1656`) |
| `worker/src/tenant/backupPeriodStore.ts` | `94.25%` (`197/209`) | `81.75%` (`121/148`) | `100.00%` (`26/26`) | `94.94%` (`188/198`) |
| `worker/src/tenant/opsStore.ts` | `94.07%` (`270/287`) | `84.39%` (`173/205`) | `100.00%` (`26/26`) | `93.77%` (`256/273`) |
| `worker/src/tenant/moneyStore.ts` | `97.02%` (`782/806`) | `90.23%` (`545/604`) | `100.00%` (`74/74`) | `97.04%` (`756/779`) |
| `worker/src/tenant/migrations.ts` | `100.00%` (`1/1`) | `100.00%` (`0/0`) | `100.00%` (`0/0`) | `100.00%` (`1/1`) |
| `worker/src/index.ts` | `94.87%` (`37/39`) | `50.00%` (`2/4`) | `100.00%` (`5/5`) | `94.87%` (`37/39`) |

---

## 4. D20 Business-Rule -> Test Case -> Result Matrix

| Scenario / Business Rule | Test File & Case | Actual Result |
| --- | --- | --- |
| Full BANK & MFS reconciliation lifecycle: start (`REC-000001`), CSV BOM/Bangla/quoted-comma upload, R2 raw storage + SHA-256 + download headers, unambiguous auto-match, suggestion ranking, `STATEMENT_ONLY`/`OUTSTANDING`/`IGNORED`/match delete, re-confirm preserving `OUTSTANDING`, completion, `changedSinceCompletion` (`ADDED`), reopen with reason, list filter & cursor pagination | `worker/test/phase7d1Reconciliation.test.ts` — Test 1 | PASS |
| Honest `%PDF-` binary statement upload to R2 -> `UNREADABLE` (`PDF_EXTRACTION_UNSUPPORTED`), verified raw download + `X-Statement-Sha256`, manual line entry via `/statement/confirm`, match & clean completion | `worker/test/phase7d1Reconciliation.test.ts` — Test 2 | PASS |
| Exhaustive validation & boundary errors (`400`/`404`/`409`/`413`): strict unknown keys, invalid ULIDs/dates/ranges, oversized payload `413`, non-CASH/BANK eligibility guards, intra- & cross-reconciliation 1:1 uniqueness conflicts, `STATEMENT_ONLY`/`LEDGER_ONLY`/`differenceMinor !== 0`/`conflict` completion blockers, wrong account/date-out-of-range match guards, quoted multiline/tab CSV sanitization, bounded overflow truncation (`TOO_MANY_ROWS`) & exact `2050`-row boundary, zero GL impact | `worker/test/phase7d1Reconciliation.test.ts` — Tests 3 & 7; `tests/phase7d1ReconciliationValidation.test.ts` — Tests 1–3 | PASS |
| RBAC matrix & security isolation: `cash.account.view`, `bank.account.view`, `money.account.manage`, `periods.reopen`, non-disclosing `403` on denied existing bank account, disabled staff & suspended/expired tenant lockout, cross-tenant D1/DO/R2 isolation + R2 `customMetadata.sha256Hex`, exact `byteSize`, missing/empty/foreign object, & same-length byte-flip SHA-256 tamper detection (`404 FILE_NOT_FOUND`) | `worker/test/phase7d1Reconciliation.test.ts` — Test 4 | PASS |
| Concurrency, idempotency & atomicity: CAS `VERSION_CONFLICT` (`409`), `Idempotency-Key` replay & payload mismatch (`409 IDEMPOTENCY_KEY_REUSED`), cross-endpoint key isolation (`409`), and mid-transaction `transactionSync` fail-before-commit rollbacks across start, recordFile, confirm, saveMatch, removeMatch, complete, reopen | `worker/test/phase7d1Reconciliation.test.ts` — Test 5 | PASS |
| Closed accounting periods (range-spanning `[fromDate, toDate]`), Backup v14 Export / Business Reset / Atomic Restore (preserving `rec_seq`, files, lines, matches), pre-v14 archive backfill on restore, and permission-filtered Global Search (`GET /api/v1/search`) | `worker/test/phase7d1Reconciliation.test.ts` — Test 6 | PASS |
| Exhaustive HTTP list query filters (`accountId`, `status`, `fromDate`/`toDate`, `cursor`, `limit`), multi-source document & void attribution (`MONEY_ACCOUNT`, `PURCHASE`, `PURCHASE_VOID`, `SALE`, `SALE_VOID`, `SUPPLIER_PAYMENT`, `CUSTOMER_PAYMENT`, `EXPENSE`, `EXPENSE_VOID`), CSV `DR`/`CR`/accounting parens/malformed rows (`NEEDS_REVIEW`), multiline/tab CSV upload -> decode -> confirm, in-place match updates (`MANUAL_MATCHED` -> `AUTO_MATCHED`), post-completion `REMOVED` diff | `worker/test/phase7d1Reconciliation.test.ts` — Test 7 | PASS |
| Live frontend strict decoders & RBAC predicates (`decodeReconciliationListEnvelope`, `decodeReconciliationWorkspaceEnvelope`, `decodeStatementPreviewEnvelope`, `decodeGlobalSearchEnvelope`) | `tests/phase7d1ReconciliationValidation.test.ts` — Test 4 & all Worker tests via `liveFrontendDecoders.mjs` | PASS |
| Double-entry accounting invariant (`trialBalance = 0`, zero unexpected GL journals from reconciliation lifecycle) | Asserted via `assertTrialBalanceZeroAndCountJournals` in `worker/test/phase7d1Reconciliation.test.ts` | PASS |

---

## 5. Independent Adversarial Review & Remediation Log

### Pass 1 — `Phase 7D-1 Adversarial Reviewer` (Fresh read-only `research` subagent)
- **Result:** `NOT CLEAN` — **0 P0**, **2 P1**, **3 P2** findings identified:
  1. **[P1 #1] R2 statement download omitted `customMetadata.sha256Hex`, `buffer.byteLength === meta.byteSize`, and computed SHA-256 verification:** Fixed in `worker/src/reconciliation/routes.ts` (exported `computeSha256Hex` from `reconciliationValidation.ts`; verified `custom.sha256Hex === meta.sha256Hex`, `buffer.byteLength === meta.byteSize`, and computed SHA-256 digest matches `meta.sha256Hex`, rejecting mismatches with `404 FILE_NOT_FOUND`). Added regression cases `(f)`–`(h)` in `worker/test/phase7d1Reconciliation.test.ts` Test 4.
  2. **[P1 #2] CSV parser passed embedded `\n`/`\t`/control chars into `description`/`reference`:** Fixed in `worker/src/domain/reconciliationValidation.ts` via `sanitizeCsvSingleLineText` applied to parsed `description`, `reference`, and problem message fields so uploaded previews pass `decodeStatementPreviewEnvelope` and `/statement/confirm` cleanly. Added unit + HTTP regression tests in `tests/phase7d1ReconciliationValidation.test.ts` and `worker/test/phase7d1Reconciliation.test.ts` Test 7.
  3. **[P2 #3] `resolveDocumentMapping` omitted `SALE_VOID`, `PURCHASE_VOID`, `EXPENSE_VOID`:** Fixed in `worker/src/tenant/reconciliationStore.ts` to resolve parent `SALE`/`PURCHASE`/`EXPENSE` `documentType` and current `documentVersion`. Added end-to-end void attribution assertions in `worker/test/phase7d1Reconciliation.test.ts` Test 7.
  4. **[P2 #4] `parseCsvRows` materialized unbounded row arrays before `MAX_STATEMENT_LINES` enforcement:** Fixed in `worker/src/domain/reconciliationValidation.ts` by filtering blank rows inline and bounding collection at `MAX_CSV_PARSED_ROWS = MAX_STATEMENT_LINES + 50` (with trailing non-blank detection emitting `TOO_MANY_ROWS`). Added overflow regression tests in `tests/phase7d1ReconciliationValidation.test.ts`.
  5. **[P2 #5] Inaccurate column, permission, helper, and diff-kind identifiers in Section 1 & Section 4 of this evidence document:** Updated against exact `migrations.ts`, `reconciliationStore.ts`, and `reconciliationValidation.ts` symbols.

### Pass 2 — `Phase 7D-1 Closing Verifier` (Fresh read-only `research` subagent)
- **Result:** `NOT CLEAN` — **0 P0**, **0 P1**, **2 remaining P2/doc items** (verified P1 #1, P1 #2, P2 #3, and scope cleanliness CLEAN):
  1. **`parseCsvRows` `flushRow()` boundary bug:** `if (rows.length >= maxRows) return true;` returned before clearing `row = []`, duplicating row `2050` at EOF when followed only by trailing whitespace/newlines. Fixed in `worker/src/domain/reconciliationValidation.ts` (`const current = row; row = [];` before checking `maxRows`), with an exact `2050`-row boundary test added to `tests/phase7d1ReconciliationValidation.test.ts`, and full test/coverage/typecheck/lint/build gates re-run and passed.
  2. **Evidence doc identifier alignment:** Updated `IDEMPOTENCY_CONFLICT` -> `IDEMPOTENCY_KEY_REUSED`, `within 2 days` -> `days <= 3` / `days <= 7`, and exact `computeReconciliationSummary` blocker names in this revision.

### Pass 3 — `Phase 7D-1 Final Closing Verifier` (Fresh read-only `research` subagent)
- **Result:** `CLEAN` — Verified the `parseCsvRows` exact-`2050`-row `flushRow()` fix + regression test, exact evidence doc identifiers & Istanbul coverage figures against `worker/coverage/coverage-summary.json`, and Phase 7D-1 scope cleanliness (`src/pages/Reconciliation.tsx`, `src/integration/moduleRegistry.ts`, `Vendors`, `Reports` untouched).
