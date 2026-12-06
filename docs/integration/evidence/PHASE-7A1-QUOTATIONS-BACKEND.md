# Phase 7A-1 (MOD-010) — Quotations Worker Backend, Atomic POS Conversion & D20 Evidence

- **Issue:** `#730`
- **Branch:** `issue-730-phase7a1-quotations-backend`
- **Base `main` SHA:** `c7dcddd`
- **Governance:** D19 (Cloudflare Workers + per-business SQLite `TenantDO` + shared Control D1 + R2), D20 (Exhaustive Backend Business-Rule Testing + Istanbul Coverage Floor `90/85/95/90`), Gemini Neon `/super-build` (`vendor/super-board @ d0b7d5a6850614ca809477c1af43d5d7da408726`, Draft PR only)
- **Super Build Preflight:** `df -h /` = `84G` free (≥ 23 GB), host = `gemini-neon`, `super-board-github-read.py --check` = exit `0`
- **Locked Owner Decisions (`/grill-me` A1–A5):**
  - **A1 (Sequence):** `7A Quotations → 7B Vendors → 7C Warranty → 7D Reconciliation → 7E Online Sales/COD & Notifications → 7F Installments → 7G Bundles`.
  - **A2 (Conversion Path — D11):** `ACCEPTED` quotation converts directly into posted POS Sale via atomic `sourceQuotationId` inside `POST /api/v1/sales` → terminal `CONVERTED` (`convertedSaleId`, `convertedSaleNumber`, `convertedAt`). Online Order conversion unlocks in `7E`.
  - **A3 (Pricing & Post-Void Policy):** `GET /api/v1/quotations/:id/conversion-preview` pre-fills quoted prices/lines with explicit warnings (`PRICE_CHANGED`, `INSUFFICIENT_STOCK`, `UNIT_INVALID`, `PRODUCT_INACTIVE`, `PRODUCT_MISSING`, `PARTY_INACTIVE`, `PARTY_MISSING`) allowing cashier adjustments before commit; voiding a converted sale leaves the quotation terminal `CONVERTED` (use `duplicate` to re-quote).
  - **A4 (Entitlement & RBAC):** Enabled on all active plans; reuses `sale.invoice.view` (list/detail/preview/Global Search/Recycle Bin read) and `sale.invoice.create` (create/update/status/duplicate/delete/convert/restore), plus `party.customer.view` phone privacy redaction.
  - **A5 (Two-PR Split):** `7A-1` ships backend, atomic conversion, migrations, backup/reset, recycle bin, search & D20 tests as Draft PR first; `7A-2` connects Quotations UI + Wrangler Dev E2E. `src/integration/moduleRegistry.ts` preserves `quotations: 'pending'`.

---

## 1. Delivered Capabilities

1. **TenantDO Migration 12 & Backup/Reset Parity (`worker/src/tenant/migrations.ts`, `worker/src/tenant/backupPeriodStore.ts`):**
   - Added Migration `12` (`0012_quotations`): `quotations`, `quotation_lines` (`product_id REFERENCES products(id)`, `unit_id REFERENCES units(id)`), `sales.source_quotation_id REFERENCES quotations(id)` + `sales.source_quotation_number` + unique partial index `idx_sales_source_quotation` + unique partial index `idx_quotations_converted_sale`, rebuilt `recycle_bin_entries` via `recycle_bin_entries_v12` adding `'QUOTATION'` to `entity_kind` CHECK, and seeded `qt_seq = '0'`.
   - Updated `CURRENT_SCHEMA_VERSION = 12`, added `'quotations'` & `'quotation_lines'` to `BACKUP_TABLES_PARENT_FIRST` (before `'sales'`) and `RESET_WIPE_TABLES_CHILD_FIRST` (after `'sales'`), and added `'qt_seq'` to `RESET_SEQUENCE_KEYS`.
2. **8 Quotation HTTP Endpoints & Store (`worker/src/quotations/routes.ts`, `worker/src/domain/quotationValidation.ts`, `worker/src/tenant/quotationStore.ts`, `worker/src/tenant/TenantDO.ts`, `worker/src/index.ts`):**
   - Mounted `GET /api/v1/quotations`, `POST /api/v1/quotations`, `GET /api/v1/quotations/:id`, `PUT /api/v1/quotations/:id`, `POST /api/v1/quotations/:id/status`, `POST /api/v1/quotations/:id/duplicate`, `DELETE /api/v1/quotations/:id`, and `GET /api/v1/quotations/:id/conversion-preview`.
   - Enforced `requireAuth`, `assertActiveControlSession(c.env, auth, { isWrite: false | true })`, incremental streaming 160 KiB body limit (`readOptionalJsonObject`), `assertExactQueryParams`, compound multi-unit single-boundary BigInt half-up math (`computeQuotationLineAmounts`), offer window resolution, dynamic `EXPIRED` projection, state machine transitions, idempotency replay & 409 mismatch, non-posting behavior inside closed periods / cash-session ON, and duplicate-product stock sum checks in `conversion-preview`.
3. **Atomic POS Conversion & Contract Decoders (`worker/src/domain/salesValidation.ts`, `worker/src/tenant/saleStore.ts`, `worker/src/tenant/offlineSyncStore.ts`, `src/integration/sales-invoice-detail.ts`, `worker/test/liveFrontendDecoders.d.mts`):**
   - Added nullable ULID `sourceQuotationId` to `validateSaleCreateInput` and `ALLOWED_SALE_PATCH_KEYS`.
   - Inside `postSaleTx` single `transactionSync`: validates `ACCEPTED` non-deleted quotation upfront, creates posted sale linked to `sourceQuotationId`, and atomically transitions quotation `ACCEPTED → CONVERTED` (`UPDATE quotations ... WHERE id = ? AND status = 'ACCEPTED' AND deleted_at IS NULL RETURNING id`) + `quotation.converted` audit log. Any failure rolls back cleanly; idempotent replay succeeds `201`; duplicate convert fails `409 QUOTATION_ALREADY_CONVERTED`; voiding leaves quotation `CONVERTED` (A3).
   - Paired `sourceQuotationId`/`sourceQuotationNumber` decoded and strictly validated in `decodeSalesInvoiceDetail` (for both unredacted and cost-redacted payloads).
4. **Recycle Bin, Global Search & Catalog Unit FK Safety (`worker/src/tenant/recycleBinStore.ts`, `worker/src/tenant/opsStore.ts`, `worker/src/tenant/catalogStore.ts`, `src/integration/ops.ts`, `src/integration/recycle-offline.ts`, `src/integration/ConnectedRecycleBinWorkspace.tsx`):**
   - Added `'QUOTATION'` support to Recycle Bin (Draft-only soft delete, restore conflict checks against deleted products & inactive customers, `sale.invoice.view` gating on list/counts/detail, `sale.invoice.create` gating on archive/restore, 30-day expired purge reporting `purgedQuotations`, and `PRODUCT` purge FK check against `quotation_lines`).
   - Updated `removeCatalogEntryTx` (`kind === 'units'`) to count `quotation_lines.unit_id` references so units attached to quotations archive cleanly (`ARCHIVED`) without FK constraint failures.
   - Added optional `quotations` results to `GET /api/v1/search` (`opsStore.ts`) gated by `sale.invoice.view` and respecting `party.customer.view` phone privacy, matched in `decodeGlobalSearchEnvelope`.
   - Routed restored `QUOTATION` entries in Recycle Bin workspace to `/app/quotations`.

---

## 2. Route & Business Rule → Test Matrix (D20)

| Business Rule / Route | Test File & Case | Actual Result |
|---|---|---|
| Full CRUD, compound multi-unit math (`Box+Pcs`), Bangla inputs, `Idempotency-Key` replay & `409` mismatch, status transitions (`DRAFT ↔ SENT → ACCEPTED → DRAFT → DECLINED`), edit resets `ACCEPTED → DRAFT`, `duplicate`, dynamic `EXPIRED` display & acceptance `409`, SQL `LIKE` wildcard escaping, cursor pagination, closed-period + cash-session-ON non-posting (`0` journals/`0` movements) | `worker/test/phase7a1Quotations.test.ts` — Test 1 | PASS |
| Conversion preview warnings (`PRICE_CHANGED`, `canConvert`), `DRAFT` block `409`, injected DB rollback (`failAfterJournal`), `INSUFFICIENT_STOCK` rollback, atomic `sourceQuotationId` POS conversion + live `decodeSalesInvoiceDetail`, idempotent replay vs double-convert `409`, terminal `CONVERTED` preserved after `voidSaleTx`, Global Search, and v12 `backup/export` → `backup/reset` → `backup/restore` | `worker/test/phase7a1Quotations.test.ts` — Test 2 | PASS |
| Draft-only Recycle Bin delete (`SENT` blocked `409`), Global Search hide on delete, blocked restore while product archived (`409 RESTORE_CONFLICT`), product-first restore → quote restore, permanent purge & 30-day expired purge (`purgedQuotations >= 1`), `party.customer.view` phone redaction across list/detail/search/preview, RBAC role matrix (`viewer`/`cashier`/`storekeeper`), and cross-tenant isolation (`404`) | `worker/test/phase7a1Quotations.test.ts` — Test 3 | PASS |
| Strict HTTP boundary checks (`unknown` params `400`, duplicate query params `400`, malformed JSON `400`, >160 KiB `413`, invalid ULIDs `400`), offer price preview & `UNIT_INVALID` / `INSUFFICIENT_STOCK` / `PRODUCT_MISSING` / `PARTY_INACTIVE`, FK-safe `PRODUCT` purge keeping underlying row referenced by `quotation_lines`, duplicate body mismatches, and cash-session/closed-period conversion rollbacks leaving quotation `ACCEPTED` | `worker/test/phase7a1Quotations.test.ts` — Test 4 | PASS |
| D20 query & body bounds (`search`, `status=SENT`, `fromDate`/`toDate`, `limit`, array body, `discountMinor`, compound overflow, money overflow, invalid `operationId`), offer date windows (`before`/`inside`/`after`), RBAC phone redaction on `/status` & `/list?search=`, preview `PRODUCT_INACTIVE` + `PARTY_MISSING`, `CONVERTED` edit/status locks `409`, duplicate `413` streamed payload, and subscription `EXPIRED` (`402`) / `SUSPENDED` (`403`) | `worker/test/phase7a1Quotations.test.ts` — Test 5 | PASS |
| Adversarial regression suite: detached `quotation_lines.unit_id` archives unit (`200 ARCHIVED`) + backup/restore, Recycle Bin `sale.invoice.view` filtering + `403` detail/restore + inactive-customer `409 RESTORE_CONFLICT`, preview split-line duplicate-product stock sum (`INSUFFICIENT_STOCK`), cross-role idempotency phone redaction (`create` + `duplicate`), `duplicate` `409` mismatch, `SENT/ACCEPTED → DRAFT`, `DELETE` non-draft `409`s, malformed JSON/streamed `413` on `PUT` & `/status`, `decodeSalesInvoiceDetail` without `inventory.cost.view` & post-void, offline `SALE_CREATE` `RETRY_WITH_PATCH` `{ sourceQuotationId: null }`, live `v11 → v12` migration under `PRAGMA foreign_keys = ON`, and `schemaVersion: 11` archive → v12 restore | `worker/test/phase7a1Quotations.test.ts` — Test 6 | PASS |
| Domain validation & frontend contract decoders: half-up compound math overflow bounds, query/body validators, paired `sourceQuotationId`/`sourceQuotationNumber` decode/fail-closed guard, optional `quotations` in `decodeGlobalSearchEnvelope` preserving pre-7A callers | `tests/phase7a1QuotationValidation.test.ts` | PASS |

---

## 3. Executed Verification Commands & Exit Codes

| Command | Exit Code | Result Summary |
|---|---|---|
| `npm run test:worker:coverage` | `0` | **17 / 17** test files, **122 / 122** Workers-runtime tests passed |
| `npx tsc --noEmit` | `0` | 0 TypeScript errors across frontend & integration modules |
| `npm run typecheck:worker` | `0` | 0 TypeScript errors across `worker/` |
| `npm run lint` | `0` | 0 ESLint errors (0 warnings on all new Phase 7A-1 files + `tests/phase7a1QuotationValidation.test.ts`) |
| `npm run check:ui-contract` | `0` | Design guide, UI contract, focus, and ERP control checks green |
| `npm test` | `0` | **1,966 / 1,966** root unit & contract tests passed |
| `npm run build` | `0` | Vite production bundle built cleanly (`dist/`) |
| `npx wrangler deploy --dry-run --outdir /tmp/hisabiq-cf-dryrun` | `0` | `Total Upload: 1352.27 KiB / gzip: 235.87 KiB`, all 4 bindings (`TENANT`, `CONTROL_DB`, `MEDIA`, `ASSETS`) verified |

---

## 4. D20 Istanbul Coverage Summary (`npm run test:worker:coverage`)

| Metric | Actual | D20 Minimum Floor | Status |
|---|---|---|---|
| **Statements** | **95.58%** (`12953 / 13551`) | `≥ 90%` | PASS |
| **Branches** | **86.13%** (`7621 / 8848`) | `≥ 85%` | PASS |
| **Functions** | **98.54%** (`1631 / 1655`) | `≥ 95%` | PASS |
| **Lines** | **96.20%** (`12531 / 13025`) | `≥ 90%` | PASS |

Per-module Istanbul coverage for Phase 7A-1 files:
- `worker/src/domain/quotationValidation.ts`: **96.49% stmts / 95.09% branches / 100.00% funcs / 96.47% lines**
- `worker/src/quotations/routes.ts`: **97.19% stmts / 77.50% branches / 90.90% funcs / 99.03% lines**
- `worker/src/tenant/quotationStore.ts`: **98.24% stmts / 89.81% branches / 100.00% funcs / 98.17% lines**
- `worker/src/tenant/migrations.ts`: **100.00% stmts / 100.00% branches / 100.00% funcs / 100.00% lines**
- `worker/src/tenant/saleStore.ts`: **95.88% stmts / 86.55% branches / 96.87% funcs / 96.66% lines**
- `worker/src/tenant/recycleBinStore.ts`: **91.68% stmts / 80.13% branches / 100.00% funcs / 92.06% lines**
- `worker/src/tenant/backupPeriodStore.ts`: **94.14% stmts / 81.08% branches / 100.00% funcs / 94.84% lines**
- `worker/src/tenant/catalogStore.ts`: **94.78% stmts / 81.93% branches / 97.22% funcs / 96.12% lines**
- `worker/src/tenant/offlineSyncStore.ts`: **93.66% stmts / 83.09% branches / 98.73% funcs / 93.71% lines**
- `worker/src/tenant/opsStore.ts`: **93.65% stmts / 82.35% branches / 100.00% funcs / 93.38% lines**
- `worker/src/tenant/TenantDO.ts`: **94.83% stmts / 77.62% branches / 99.79% funcs / 95.49% lines**

---

## 5. Independent Adversarial Review & Closing Verifier Log

- **Round 1 Adversarial Security & Accounting Reviewer (`39aa8f21c18c0d4c9d1419b7e832f811`):** Surfaced **3 P1** and **4 P2** findings:
  - **P1-1:** `removeCatalogEntryTx` (`worker/src/tenant/catalogStore.ts`) omitted `quotation_lines.unit_id` when counting unit references → **Fixed (`quotationUnitRefs` added so used units archive cleanly into `ARCHIVED`).**
  - **P1-2:** Recycle Bin list & detail endpoints omitted `sale.invoice.view` filtering on `QUOTATION` entries → **Fixed (`canViewQuotationRecycle` applied to `listRecycleBinEntries` items + all counts, and `getRecycleBinEntry` `403`).**
  - **P1-3:** Missing D20 evidence doc, live `v11 → v12` migration test, `schemaVersion: 11` backup restore test, and edge assertions → **Fixed (Test 6 regression suite added in `worker/test/phase7a1Quotations.test.ts` + this evidence doc).**
  - **P2-1:** Buffered `request.text()` before byte check in `readOptionalJsonObject` → **Fixed (incremental `request.body.getReader()` with immediate `reader.cancel()` >160 KiB).**
  - **P2-2:** Per-line stock check missed duplicate-product total in `readQuotationConversionPreview` → **Fixed (aggregated `totalRequestedByProduct` map).**
  - **P2-3:** Restored `QUOTATION` Recycle Bin link pointed to `/app/pos` → **Fixed (routes to `/app/quotations`).**
  - **P2-4:** `ALLOWED_SALE_PATCH_KEYS` omitted `sourceQuotationId` & `purgeExpiredRecycleBinTx` omitted `purgedQuotations` in return payload → **Fixed (`sourceQuotationId` allowed in `RETRY_WITH_PATCH`; `purgedQuotations` returned + decoded).**
- **Closing Adversarial Verifier (`5be27882dee6c2c9f8590c53fd362268`):** Re-audited full `git diff main` and all new/modified source and test files — verdict: **`CLEAR`** (zero remaining P0, P1, or P2 defects).
