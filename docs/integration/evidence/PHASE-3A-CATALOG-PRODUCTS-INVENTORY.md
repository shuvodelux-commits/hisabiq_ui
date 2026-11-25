# Phase 3A Verification Evidence — Catalog, Multi-Unit Products (D03), Private R2 Product Images, Inventory, FIFO Lots & Balanced Stock Adjustments

- **Issue:** [#692](https://github.com/shuvodelux-commits/hisabiq_ui/issues/692)
- **Branch:** `issue-692-phase3a-catalog-products-inventory-backend`
- **Base SHA (`main`):** `ac90c81`
- **Architecture:** D19 Cloudflare Workers + per-business SQLite Durable Object (`TenantDO`, Migration v4) + shared Control D1 (`CONTROL_DB`) + private R2 (`MEDIA`)
- **Workflow:** Gemini Neon `/super-build` (pinned `vendor/super-board` @ `d0b7d5a6850614ca809477c1af43d5d7da408726`)
- **UI Scope:** Zero `src/**` edits (UI wiring reserved for Phase 3B)

---

## 1. Mandatory Gemini Neon `/super-build` Step 2 Preflight Log

Executed on clean `main` (`ac90c81`) before creating branch/code:

```text
$ df -h /
84G available

$ git submodule update --init -- vendor/super-board && git submodule status
 d0b7d5a6850614ca809477c1af43d5d7da408726 vendor/super-board (v3.1.2-47-gd0b7d5a)

$ .claude/bin/super-board-host-neon.sh --config .claude/super-board/configs/hisabiq-ui-neon.json
gemini-neon

$ python3 .claude/bin/super-board-github-read.py --check
exit 0
```

---

## 2. Implemented Scope

1. **TenantDO Migration v4 (`worker/src/tenant/migrations.ts`) & GL Chart of Accounts (`worker/src/domain/permissions.ts`):**
   - Added `INVENTORY_ADJUSTMENT` GL account for balanced stock adjustment journals.
   - Added `locations`, `units`, `brands`, `categories`, `product_unit_profiles` (D03 multilevel units with independent per-unit selling/purchase prices & barcodes), `stock_lots`, `product_serials`, `inventory_adjustments`.
   - Rebuilt `products`, `sale_lines`, `stock_movements` while preserving 100% compatibility with Phase 0 spike (`seedProduct`, `postSpikeSale`, `phase0Spike.test.ts`).
2. **Catalog APIs (`worker/src/catalog/routes.ts`, `worker/src/tenant/catalogStore.ts`):**
   - Legacy CRUD: `GET /api/v1/catalog`, `POST /api/v1/catalog/:kind`, `PATCH /api/v1/catalog/:kind/:id`, `POST /api/v1/catalog/:kind/:id/remove` (`DELETED` vs `ARCHIVED`).
   - Versioned bilingual metadata: `GET /api/v1/catalog/metadata-v1`, `POST /api/v1/catalog/metadata-v1/:kind`, `PATCH /api/v1/catalog/metadata-v1/:kind/:id` (CAS `expectedVersion`), `PATCH /api/v1/catalog/metadata-v1/:kind/:id/full-edit`.
   - Lifecycle roster & distinct-product usage census: `GET /api/v1/catalog/lifecycle-v1/:kind`, `GET /api/v1/catalog/settings-usage-v1`.
3. **Products, Multi-Unit D03, Private R2 Images & Batch Import (`worker/src/products/routes.ts`, `worker/src/tenant/productStore.ts`, `worker/src/domain/catalogValidation.ts`):**
   - Strict legacy endpoints: `GET /api/v1/products`, `GET /api/v1/products/:id`, `POST /api/v1/products` (idempotent), `PATCH /api/v1/products/:id` (version-locked CAS), `POST /api/v1/products/:id/status`, `POST /api/v1/products/:id/barcode` (server-owned EAN-13).
   - Private R2 product thumbnail: `POST/GET/DELETE /api/v1/products/:id/image` (tenant/product-scoped R2 prefix, magic-byte PNG/JPEG/WebP + canonical base64 check, permission+product check before R2 write, old-key cleanup, DO-first delete).
   - D03 rich multi-unit endpoints: `POST /api/v1/products/rich`, `GET/PATCH /api/v1/products/:id/rich`, `GET/PUT /api/v1/products/:id/unit-profiles`.
   - Atomic idempotent batch import: `POST /api/v1/products/import` (auto-resolves/creates masters with per-kind RBAC checks, creates products/profiles/lots/movements + balanced `DR INVENTORY / CR OPENING_EQUITY` journal, zero partial commits on any row error).
   - Strict `inventory.cost.view` permission enforcement across ALL product, unit-profile, import, inventory, lot, movement, and adjustment responses (including idempotent replays and `sort=purchasePrice`).
4. **Inventory, FIFO Lots & Balanced Stock Adjustments (`worker/src/inventory/routes.ts`, `worker/src/tenant/inventoryStore.ts`):**
   - `GET /api/v1/inventory`, `GET /api/v1/inventory/lots`, `GET /api/v1/inventory/adjustments`.
   - `POST /api/v1/inventory/adjustments` (idempotent, single `transactionSync`, FIFO owned-lot consumption with per-lot `stock_movements`, negative-stock `allow_negative_stock` setting guard & IN deficit netting, balanced `DR/CR INVENTORY` ↔ `INVENTORY_ADJUSTMENT` double-entry journal, exact `BigInt` integer math).

---

## 3. Business Scenario → Test Case → Actual Result Matrix

| Scenario | Test File & Case | Actual Result |
|---|---|---|
| Legacy catalog CRUD, duplicate rejection (`409`), hierarchy, delete-vs-archive (`DELETED` / `ARCHIVED`) | `worker/test/phase3aCatalogProductsInventory.test.ts` #1 | PASS |
| Bilingual `metadata-v1` create, CAS PATCH (`409 VERSION_CONFLICT`), atomic `full-edit`, `settings-usage-v1` subtree census | `worker/test/phase3aCatalogProductsInventory.test.ts` #2 | PASS |
| Products CRUD, idempotent create/replay/mismatch (`409 IDEMPOTENCY_KEY_REUSED`), version-locked PATCH, duplicate SKU, status toggle, server EAN-13 barcode | `worker/test/phase3aCatalogProductsInventory.test.ts` #3 | PASS |
| Strict `inventory.cost.view` gating (omits cost keys for Cashier/Viewer across products/inventory/lots/adjustments, denies `sort=purchasePrice` `403`, permits Storekeeper) | `worker/test/phase3aCatalogProductsInventory.test.ts` #4 | PASS |
| D03 multilevel units (`Pcs → Box(12) → Carton(120)`) with independent selling/purchase prices & unit barcodes | `worker/test/phase3aCatalogProductsInventory.test.ts` #5 | PASS |
| Private R2 product image upload, binary GET (`no-store, private`, `nosniff`), overwrite old-key cleanup, DO-first DELETE, magic-byte check | `worker/test/phase3aCatalogProductsInventory.test.ts` #6 | PASS |
| Stock adjustments `IN`/`OUT`, FIFO lot consumption/closure, balanced double-entry journal (`trialBalanceSignedSum === 0`), idempotent replay/mismatch, negative-stock guard, concurrent race serialization | `worker/test/phase3aCatalogProductsInventory.test.ts` #7 | PASS |
| Atomic idempotent batch import (`POST /api/v1/products/import`) with balanced `OPENING_EQUITY` journal & zero partial commit on row error | `worker/test/phase3aCatalogProductsInventory.test.ts` #8 | PASS |
| RBAC denials (Cashier/Viewer `403`), two-tenant physical isolation (`404` on cross-tenant products/R2 images), suspended subscription (`403 SUBSCRIPTION_INACTIVE`) | `worker/test/phase3aCatalogProductsInventory.test.ts` #9 | PASS |
| Negative-stock `IN` deficit netting (`allow_negative_stock=on`) reconciling `stock_lots`, `products.stockValueMinor`, `inventory.valueMinor`, and GL `INVENTORY` | `worker/test/phase3aCatalogProductsInventory.test.ts` #10 | PASS |
| Batch import per-kind `catalog.*.manage` RBAC enforcement, `openingStockValueMinor` cost-view stripping (fresh & replay), unknown `unit-profiles` key rejection (`400`), non-cost-view unit-profile cost mutation denial (`403`) | `worker/test/phase3aCatalogProductsInventory.test.ts` #11 | PASS |
| No zombie `'Piece'` resurrection after delete, fail-closed legacy 24-key validation, archived-master product edit, multi-lot FIFO per-lot `stock_movements`, max category nesting depth (16 allowed, 17 rejected `400`) | `worker/test/phase3aCatalogProductsInventory.test.ts` #12 | PASS |
| Live Worker HTTP responses decoded verbatim through ALL 11 strict frontend decoders (`src/integration/{catalog*,products,inventory*}.ts`) for both Owner and Cashier | `worker/test/phase3aCatalogProductsInventory.test.ts` #13 + `tests/workerPhase3Contract.test.ts` | PASS |
| Non-regression of Phases 0, 1A, 2A (`workerd`) & Phases 1B, 2B connected Playwright E2E | `phase0Spike.test.ts` (8/8), `phase1aAuth.test.ts` (10/10), `phase2SettingsTeamInvoice.test.ts` (7/7), `test:e2e:phase1b`, `test:e2e:phase2b` | PASS |

---

## 4. Independent Adversarial Review & Closing Verification

- **Round 1 Adversarial Audit (`research` subagent):** Identified 3 P0, 9 P1, and 6 P2 findings (negative-stock IN deficit netting, batch import catalog RBAC & cost-view stripping, SQLite 64-bit BigInt overflow, `Math.round` float removal, UNIQUE constraint crash paths, strict 24-key validation, archived-master edit deadlock, zombie `'Piece'` resurrection, category max depth + iterative BFS, `Map` sort lookups, owned-only FIFO + per-lot movements, live frontend decoder testing). All 18 addressed.
- **Round 2 Closing Verification (`research` subagent):** Verified 16/18 fully closed and flagged 2 remaining surgical gaps (1 P1 non-base `unitProfiles` cost mutation without `inventory.cost.view`, 1 P2 top-level key allowlist on `PUT /unit-profiles`). Both immediately fixed and covered by regression assertions in Test 11. **Final state: 0 P0 / 0 P1 / 0 P2.**

---

## 5. Verification Commands & Exit Codes

- `npx tsc --noEmit` → exit `0`
- `npm run typecheck:worker` → exit `0`
- `npm run lint` → exit `0`
- `npm run check:ui-contract` → exit `0`
- `npm run test:worker` → exit `0` (`38 passed / 38`, 4 files: Phase 0 + 1A + 2A + 3A)
- `npm test` → exit `0` (includes `tests/workerPhase3Contract.test.ts`)
- `npm run build` → exit `0`
- `npx wrangler deploy --dry-run --outdir /tmp/hisabiq-phase3a-dryrun && rm -rf /tmp/hisabiq-phase3a-dryrun` → exit `0` (`387.58 KiB / gzip 71.92 KiB`)
- `npm run test:e2e:phase1b && npm run test:e2e:phase2b` → verified green (connected `wrangler dev` + Playwright Chromium)

### Non-Applicable Scenarios
- UI visual/keyboard/touch/mobile interaction checks: N/A for Phase 3A (backend-only PR, zero `src/**` edits; deferred to Phase 3B).
- MOD-005 Cash Session ON/OFF: N/A for Phase 3A (stock adjustments and opening stock are non-cash inventory journals against `INVENTORY_ADJUSTMENT` / `OPENING_EQUITY`; cash sessions apply in Phase 4/5).
