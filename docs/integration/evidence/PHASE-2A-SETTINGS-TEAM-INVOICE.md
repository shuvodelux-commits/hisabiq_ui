# Phase 2A Evidence: Cloudflare Settings, Team/RBAC, Custom Roles, Invoice Settings & R2 Logo APIs

*Issue: `#688` · Decision: `D19` / `MOD-001` · Branch: `issue-688-phase2a-settings-team-invoice-backend` · Runtime: `workerd` via `@cloudflare/vitest-plugin@1.9.2` + `wrangler@4.148.0` · Date: 2026-11-25.*

## 1. Architecture & Endpoints Delivered (`worker/`)

- **`TenantDO` migration v3 (`0003_settings_roles_invoice`):**
  - Extends `roles` with `cash_refund_per_return_minor` and `cash_refund_per_day_minor` (nullable integer poisha: `NULL` = unlimited for `owner`/`manager`, `0` backfilled for all non-owner/non-manager roles).
  - Extends `tenant_users` with tenant-scoped `email` and `phone`.
  - Adds `invoice_settings` singleton table (`id = 1`, `settings_json`, `logo_r2_key`, `logo_mime`, `logo_size`, `updated_at`).
- **Shared Guard & Catalog Hardening (`worker/src/http/tenantGuard.ts`, `worker/src/domain/settingsCatalog.ts`):**
  - `assertActiveControlSession` enforces active user, tenant, membership, and `subscriptions.status NOT IN ('SUSPENDED', 'CANCELLED')` (`403 SUBSCRIPTION_INACTIVE`).
  - `assertPlanUserCapacity` enforces `plans.max_users` (`free_pilot = 5`) on active member creation and re-enable (`403 PLAN_LIMIT_EXCEEDED`).
  - `readJsonObject` enforces streaming byte ceilings (64 KiB default; 2.2 MB for `/api/v1/sales/invoice-logo`, returning `413 PAYLOAD_TOO_LARGE`).
  - `verifyCallerStepUpPassword` uses atomic SQL `RETURNING failed_count` with 5-strike 15-minute lockout (`429 ACCOUNT_LOCKED`).
  - `validateInvoiceSettingsPatch` uses `Object.prototype.hasOwnProperty.call` (immune to prototype keys), rejects unknown keys and derived `hasLogo`, and validates all 34 mutable invoice settings fields.
  - `validateLogoUpload` verifies strict canonical base64 padding, magic bytes (`PNG`, `JPEG`, `WebP`), and <= 1.5 MB binary size.
- **HTTP API (`/api/v1/*`, exact frontend `exactKeys` contracts preserved):**
  - `GET /api/v1/settings`, `PATCH /api/v1/settings/business`, `POST /api/v1/settings/value` — Business profile (syncing `TenantDO` `tenant_meta`, legacy `business_settings`, and Control D1 `tenants.business_name`) and `cash_session_enabled` (`on`/`off`) toggle.
  - `GET /api/v1/users`, `POST /api/v1/users`, `PATCH /api/v1/users/:id`, `POST /api/v1/users/:id/disabled` — Tenant-scoped team lifecycle with delegated-authority hierarchy enforcement (`assertCanDelegateRole` / `assertCanManageTargetUser`), Control D1-first creation with clean compensation, tenant-isolated `displayName` (never mutates global `CONTROL_DB.users.display_name`), atomic `stepUpVerified` verification inside `TenantDO.transactionSync`, last-Owner & self-disable protection, and atomic `CONTROL_DB.batch` membership + refresh-token revocation.
  - `GET /api/v1/roles`, `POST /api/v1/roles`, `PATCH /api/v1/roles/:id` — Canonical permission catalogue + custom role CRUD with delegated-authority ceiling (no non-owner escalation of permissions or refund caps, no self-role editing, locked `owner` role, case-insensitive unique `roles.name` returning `409 ROLE_NAME_TAKEN`, non-empty patch validation).
  - `GET /api/v1/sales/invoice-settings`, `PUT /api/v1/sales/invoice-settings` — Exact 35-key invoice settings envelope with derived `hasLogo`.
  - `POST /api/v1/sales/invoice-logo`, `GET /api/v1/sales/invoice-logo`, `DELETE /api/v1/sales/invoice-logo` — Private versioned R2 keys (`tenants/${tid}/invoice-logo/${ulid}`), tenant/MIME metadata verification on `GET`, DO-first `DELETE` ordering, and automatic cleanup of previous/orphan R2 objects.

---

## 2. Business Scenario → Test Case → Result Matrix

| Scenario | Test File & Case | Result |
|---|---|---|
| Settings `GET`, business profile `PATCH` (`TenantDO` + Control D1 `/me` & `/auth/tenants` sync), `cash_session_enabled` `on`/`off`, invalid timezone & value rejection | `worker/test/phase2SettingsTeamInvoice.test.ts` #1 | PASS |
| Team CRUD: create Cashier, Cashier RBAC denial on settings/team/invoice-write & allowed `GET /invoice-settings`, rename without step-up, role change step-up enforcement + refresh revocation, self-disable & last-Owner protection, disable/re-enable | `worker/test/phase2SettingsTeamInvoice.test.ts` #2 | PASS |
| Custom Role CRUD: unknown permission rejection, custom role creation with poisha refund caps, role update, locked `Owner` role protection | `worker/test/phase2SettingsTeamInvoice.test.ts` #3 | PASS |
| Invoice Settings `GET`/`PUT` partial update, derived `hasLogo` / unknown key rejection, magic-byte validation, R2 PNG upload/fetch/delete, cross-tenant physical isolation (`Tenant B` sees `404`) | `worker/test/phase2SettingsTeamInvoice.test.ts` #4 | PASS |
| Privilege escalation defense (`P0-1`/`P0-2`): Manager blocked from creating/renaming/disabling Owner (even with 2 active Owners); bounded delegated admin blocked from unheld perms, unlimited/higher refund caps, editing own role, or promoting to Owner; subordinate role creation allowed | `worker/test/phase2SettingsTeamInvoice.test.ts` #5 | PASS |
| Tenant-scoped `displayName` (`P1-1`), `free_pilot` `max_users = 5` enforcement on create & re-enable (`P1-6`), clean duplicate-phone `409` without ghost DO rows (`P1-5`), suspended subscription `403 SUBSCRIPTION_INACTIVE` (`P1-3`) | `worker/test/phase2SettingsTeamInvoice.test.ts` #6 | PASS |
| R2 PNG→JPEG overwrite cleanup & Cashier denial (`P2-1`), prototype key `toString` `400` (`P2-2`), `413 PAYLOAD_TOO_LARGE` (`P2-3`), pre-step-up permission order & 5-strike `429 ACCOUNT_LOCKED` (`P2-4`), case-insensitive `409 ROLE_NAME_TAKEN` (`P2-5`), strict email/empty-PATCH/base64 validation (`P3-1..4`), `TenantDO` audit trail count | `worker/test/phase2SettingsTeamInvoice.test.ts` #7 | PASS |
| Existing strict frontend decoders (`src/integration/settings-team.ts`, `src/integration/invoice-settings.ts`, `src/integration/invoice-logo.ts`, `src/services/cashSessionApi.ts`) against Worker Phase 2A payloads | `tests/workerPhase2Contract.test.ts` #1 | PASS |
| Phase 0 + Phase 1A `workerd` regression suite | `worker/test/phase0Spike.test.ts` #1–8, `worker/test/phase1aAuth.test.ts` #1–10 | PASS |
| Connected `wrangler dev` Playwright browser E2E (desktop 1280×800 & mobile 390×844) | `npm run test:e2e:phase1b` (`scripts/phase1b-connected-cloudflare-e2e.cjs`) | PASS |
| React UI wiring for Settings, Team, and Invoice Studio screens | Deferred to Phase 2B (`src/**` untouched in Phase 2A; zero UI design changes) | N/A (Phase 2B) |

---

## 3. Verification Commands & Exit Codes

| Command | Result | Exit Code |
|---|---|---|
| `node_modules/.bin/tsc --noEmit` | Clean | `0` |
| `npm run typecheck:worker` | Clean | `0` |
| `npm run lint` | Clean | `0` |
| `npm run check:ui-contract` | Clean | `0` |
| `npm run test:worker` | `25 passed (25)` across 3 `workerd` files | `0` |
| `npm test` | `1894 passed, 0 failed, 0 skipped` | `0` |
| `npm run test:e2e:phase1b` | Desktop & mobile connected `wrangler dev` E2E PASS | `0` |
| `npm run build` | Built `dist/` (163 assets) | `0` |
| `npx wrangler deploy --dry-run --outdir /tmp/hisabiq-phase2a-dryrun && rm -rf /tmp/hisabiq-phase2a-dryrun` | Bundle `206.81 KiB` / gzip `43.56 KiB` (`TENANT`, `CONTROL_DB`, `MEDIA`, `ASSETS`) | `0` |

## 4. Independent Adversarial Security Review

- Initial fresh review (`e53bd1dfed90875da31cff1e77ee32a5`) identified `2 P0`, `6 P1`, `6 P2`, and `4 P3` findings.
- All 18 findings were resolved and covered by executable tests in `worker/test/phase2SettingsTeamInvoice.test.ts`.
- Closing verification (`e53bd1dfed90875da31cff1e77ee32a5`) confirmed **0 P0, 0 P1, 0 P2, 0 P3 open** (plus optional defense-in-depth R2 prefix check on overwrite applied and re-verified).
