# D20 — Exhaustive Backend Functional & Business-Rule Test Suite + CI Coverage Gate

Issue: #698 · Branch: `issue-698-exhaustive-backend-tests-rule` · Base: `issue-696-phase4a-parties-ledgers-backend` (`42d1448`)
Architecture & Governance: D19 + **D20 (2026-11-26, binding owner directive)** in `AGENTS.md` and `docs/integration/DECISIONS.md`. Draft PR only; no auto-merge, no production Cloudflare deploy.

## Super Build preflight
| Check | Result |
|---|---|
| `df -h /` | 84 GB free (≥ 23 GB) |
| `vendor/super-board` | `d0b7d5a6850614ca809477c1af43d5d7da408726` |
| `.claude/bin/super-board-host-neon.sh` | `gemini-neon` |
| `python3 .claude/bin/super-board-github-read.py --check` | exit 0 |

## Governance & CI enforcement added
- `AGENTS.md`: added **BINDING OWNER OVERRIDE — Exhaustive Backend Business-Rule Testing & Coverage Gate (2026-11-26, D20)**.
- `docs/integration/DECISIONS.md`: recorded **D20** with complete mandatory testing checklist and coverage floor.
- `worker/vitest.config.ts`: enabled `@vitest/coverage-istanbul` across `src/**/*.ts` with CI-failing thresholds (`statements >= 90`, `branches >= 85`, `functions >= 95`, `lines >= 90`).
- `package.json` & `worker/package.json`: added `test:worker:coverage` / `test:coverage`.
- `.github/workflows/cloudflare-worker-ci.yml`: switched Worker CI job to `npm run test:worker:coverage` so any future PR dropping below D20 thresholds fails CI automatically.
- `.gitignore`: added `coverage/` and `worker/coverage/`.

## Istanbul Coverage Summary (`worker/src/**/*.ts`)
| Metric | Before D20 (47 tests) | After D20 (66 tests) | D20 CI Threshold | Status |
|---|---:|---:|---:|---|
| **Statements** | 84.2% (3947/4686) | **94.85% (4445/4686)** | ≥ 90% | PASS |
| **Branches** | 67.6% (2175/3216) | **85.72% (2757/3216)** | ≥ 85% | PASS |
| **Functions** | 94.8% (583/615) | **97.72% (601/615)** | ≥ 95% | PASS |
| **Lines** | ~85.4% | **95.45% (4241/4443)** | ≥ 90% | PASS |

### Per-module coverage highlights
- `src/domain/` (`permissions.ts`, `catalogValidation.ts`, `partyValidation.ts`, `settingsCatalog.ts`, `ulid.ts`): **95.54% stmts / 91.40% branches / 100% funcs**
- `src/inventory/routes.ts`: **100% / 100% / 100%** · `src/tenant/inventoryStore.ts`: **95.23% stmts / 88.82% branches / 100% funcs**
- `src/parties/routes.ts`: **100% stmts / 100% funcs** · `src/tenant/partyStore.ts`: **97.53% stmts / 90.50% branches / 100% funcs**
- `src/catalog/routes.ts`: **100% stmts / 100% funcs** · `src/tenant/catalogStore.ts`: **94.75% stmts / 81.93% branches / 97.22% funcs**
- `src/products/routes.ts`: **97.36% stmts / 85.05% branches** · `src/tenant/productStore.ts`: **93.43% stmts / 83.29% branches / 93.65% funcs**
- `src/auth/` (`jwt.ts`, `pbkdf2.ts`, `routes.ts`): **93.16% stmts / 86.07% branches / 100% funcs**
- `src/settings/routes.ts`: **100% stmts / 87.5% branches / 100% funcs** · `src/invoice/routes.ts`: **91.93% stmts / 95.23% branches**
- `src/team/routes.ts`: **92.5% stmts / 80.2% branches** · `src/tenant/TenantDO.ts`: **92.83% stmts / 99.53% funcs**

## Exhaustive Business-Rule & Scenario → Test → Result Matrix
| Module / Endpoints | Business Rules & Edge Scenarios Covered | Test File & Cases | Result |
|---|---|---|---|
| **Auth, Control D1, JWT, PBKDF2, TenantGuard & HTTP** (`/api/v1/health`, `/api/v1/auth/signup`, `/login`, `/pin`, `/login/pin`, `/refresh`, `/logout`, `/switch-tenant`, `/me`, 404 fallback) | Full signup/login validation bounds, duplicate phone `409`, malformed/array JSON `400`, declared & streamed oversized payload `413`, unknown-user timing-safe denial, missing auth `401`, PIN validation, expired/revoked/reused token family wipe `401`, PIN lockout `429`, PIN PBKDF2 iteration upgrade rehash, disabled user `403`, step-up password 5-try lockout `429`, disabled step-up `403`, JWT/PBKDF2/ULID/timezone/phone primitives, corrupted plan `features_json` safe fallback | `worker/test/phase1aAuth.test.ts` (10) + `worker/test/exhaustiveAuthControl.test.ts` (5) | PASS |
| **Settings, Team/RBAC, Roles, Invoice Studio & R2 Logo** (`/api/v1/settings*`, `/users*`, `/roles*`, `/sales/invoice-settings`, `/sales/invoice-logo`) | Business profile/timezone/unknown-key/non-string validation, setting toggle persistence, staff create validation (displayName, phone, password, roleId, email), nonexistent role `404`, duplicate phone `409`, `GET /users`, staff edit validation/role-change `STEP_UP_REQUIRED` `400`, missing `user.role.manage` `403`, `CANNOT_DISABLE_SELF` `400`, `LAST_OWNER_PROTECTED` `409`, co-owner disable/re-enable, custom role CRUD validation/duplicate `ROLE_NAME_TAKEN` `409`/refund ceilings, every invoice setting field + `INT_BOUNDS` + `contactPhones`/`mfsNumbers`/`terms`, R2 logo PNG/JPEG/GIF87a/GIF89a/WEBP upload + old R2 cleanup + delete + missing/empty/mismatched-tenant R2 `404` | `worker/test/phase2SettingsTeamInvoice.test.ts` (7) + `worker/test/exhaustiveSettingsTeamInvoice.test.ts` (4) | PASS |
| **Catalog, Multi-Unit Products (D03), R2 Images, Batch Import & Inventory** (`/api/v1/catalog*`, `/products*`, `/inventory*`) | `GET /catalog/metadata-v1` (newly covered), category hierarchy cycle detection, duplicate sibling `409`, archived parent rejection, strict keys, CAS `VERSION_CONFLICT`, delete-vs-archive outcome & archived edit `409`, product list filters/sorts/cursor pagination & query validation, simple & rich PATCH `VERSION_CONFLICT`, non-cost-viewer `purchasePriceMinor` & `unitProfiles` cost tamper `403` vs clean cost-omitted save, R2 product image PNG(IHDR)/JPEG/WEBP upload, GIF `400`, corrupt/empty/missing R2 `404`, barcode idempotency & cross-product/profile collision `409`, product batch import missing key/mismatch/INACTIVE master `409`/RBAC `403`, inventory report/lots/adjustments query validation + `EXPIRED`/`SOON`/`MISSING`/`OPEN`/`CLOSED` expiry buckets + FIFO lot closing + all 5 lot sort columns + cursor pagination + trial balance = 0, full `catalogValidation.ts` D03/discount/conversion/math/overflow matrix | `worker/test/phase3aCatalogProductsInventory.test.ts` (13) + `worker/test/exhaustiveCatalogProductsInventory.test.ts` (6) | PASS |
| **Parties V2, Customer Groups, Role-Isolated Ledgers, Non-Cash Openings & Batch Import** (`/api/v1/party-setup`, `/customer-groups*`, `/api/v2/parties*`) | `GET /party-setup` zero-party-perm `403`, `GET /customer-groups` (newly covered) + strict keys + duplicate rename `409` + invalid ULID/404, party list `status`/`groupId` filters + all 6 sort columns ASC/DESC + `assertSingleRoleParam`, invalid ULID `400` & wrong-role `404` across all endpoints, CUSTOMER phone clearing `400`, CAS `VERSION_CONFLICT` on profile/status/opening correction, missing `Idempotency-Key` `400`, correcting missing opening `404`, batch import reusing existing group + `vendors_enabled=off` `409 FEATURE_DISABLED`, double-entry trial balance = 0, full `partyValidation.ts` boundary matrix | `worker/test/phase4aPartiesLedgers.test.ts` (9) + `worker/test/exhaustivePartiesLedgers.test.ts` (4) | PASS |
| **Phase 0 Accounting & Concurrency Spike** | 3-line split-pay sale, rowsWritten/CPU benchmark, PBKDF2 latency, rollback atomicity, tenant isolation | `worker/test/phase0Spike.test.ts` (8) | PASS |

## Remaining uncovered branches (defensive / non-error-injectable)
- R2 network/DO failure rollback `catch` cleanup blocks (`invoice/routes.ts:70-71`, `products/routes.ts:208-209`, `team/routes.ts:134-138`) and top-level 500 `app.onError` (`index.ts:56`), plus Hono `c.req.param('id') ?? ''` defensive fallbacks on matched route params. None represent untested business rules or user workflows.
