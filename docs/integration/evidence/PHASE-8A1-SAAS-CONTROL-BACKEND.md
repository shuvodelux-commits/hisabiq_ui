# Phase 8A-1 Evidence — MOD-021 SaaS Control Center & Tenant Portal Backend

- **Issue:** #718
- **Branch:** `issue-718-phase8a1-saas-control-backend`
- **Base `main` SHA:** `282bf42`
- **Architecture:** D19 Cloudflare Workers + shared Control D1 (`0003_control_saas.sql`) + per-business SQLite `TenantDO` (dual-audit & diagnostics RPCs)
- **Super Build Preflight:** `df -h /` = `84G` free (≥ 23 GB), `vendor/super-board @ d0b7d5a6850614ca809477c1af43d5d7da408726`, host = `gemini-neon`, `super-board-github-read.py --check` = exit `0`

## Delivered Backend Surface

1. **Control D1 SaaS Schema & Seeds ([`0003_control_saas.sql`](../../../worker/src/control/migrations/0003_control_saas.sql)):**
   - Upgraded `subscriptions` CHECK constraint to support `ACTIVE`, `TRIAL`, `GRACE`, `PAST_DUE`, `EXPIRED`, `SUSPENDED`, `CANCELLED` + `grace_ends_at`, `expiry_note`.
   - Added 21 platform tables: `tenant_profiles`, `platform_staff`, `platform_staff_assignments`, `platform_refresh_tokens`, `platform_login_attempts`, `saas_addons`, `saas_offers`, `tenant_entitlements`, `saas_invoices`, `saas_payments`, `saas_refunds`, `sms_ledger`, `sms_sender_requests`, `support_tickets`, `ticket_messages`, `support_access_requests`, `service_requests`, `knowledge_articles`, `platform_announcements`, `data_requests`, `platform_settings`, `saas_audit_log`.
   - Seeded canonical plans (`FREE`, `COUNTER`, `PRO`, `PLUS`), SMS/feature add-ons (`SMS_500`, `SMS_2000`, `REPORTS_PLUS`), and default `platform_settings`.
2. **Strictly Isolated Operator Auth ([`authRoutes.ts`](../../../worker/src/saas/authRoutes.ts), [`jwt.ts`](../../../worker/src/auth/jwt.ts), [`saasMiddleware.ts`](../../../worker/src/http/saasMiddleware.ts)):**
   - Dedicated `aud: 'saas-operator'` vs `aud: 'tenant-erp'` JWT isolation with strict cross-audience rejection.
   - Secret-gated, one-time `POST /api/v1/saas/auth/bootstrap` (closed permanently once any `platform_staff` row exists, constant-time secret comparison, zero public signup).
   - Brute-force lockout (`429`), atomic CAS rotating refresh tokens with reuse family wipe (`401 TOKEN_REUSE_DETECTED`), and immediate disabled-staff rejection (`403`).
3. **9-Role Scoped RBAC & Global-Only Areas ([`saasRbac.ts`](../../../worker/src/domain/saasRbac.ts)):**
   - Exact 9 platform roles (`SUPER_ADMIN`, `OPS_ADMIN`, `FINANCE_MANAGER`, `PAYMENT_VERIFIER`, `SUPPORT_LEAD`, `SUPPORT_ENGINEER`, `MESSAGING_OPERATOR`, `SERVICE_COORDINATOR`, `ANALYST`) and 37 permissions.
   - Per-tenant scope enforcement across list/detail/mutation endpoints + `GLOBAL_ONLY_AREAS` (`plans`, `addons`, `offers`, `team`, `settings`, `announcements`, `reports`, global `kb.edit`).
   - Last active global `SUPER_ADMIN` protection (`409 LAST_SUPER_ADMIN`) & self-disable guard (`400`).
4. **Tiered Subscription Lifecycle & Plan Limits ([`tenantGuard.ts`](../../../worker/src/http/tenantGuard.ts)):**
   - `plans.max_users` hard cap (`403 PLAN_LIMIT_EXCEEDED`).
   - `EXPIRED` and past-`grace_ends_at` `GRACE` subscriptions enter automatic read-only mode (ERP reads `200`, ERP writes `402 SUBSCRIPTION_EXPIRED`, `/api/v1/tenant-portal/*` remains writable for renewal/support consent).
   - `SUSPENDED` / `CANCELLED` tenants locked out completely (`403 TENANT_SUSPENDED`).
5. **Manual Payment Verification, Atomic Activation, Refunds & SMS Ledger ([`commerceRoutes.ts`](../../../worker/src/saas/commerceRoutes.ts), [`tenantPortalRoutes.ts`](../../../worker/src/saas/tenantPortalRoutes.ts)):**
   - Owner-only Tenant Portal (`/api/v1/tenant-portal/{subscription,invoices,payments,tickets,support-access,kb}`).
   - Atomic CAS invoice claim + duplicate `trxId` guard (`409`), atomic CAS payment verification + activation of subscriptions, SMS credits, and feature entitlements, offer `max_redemptions` cap, and cumulative refund cap (`POST /api/v1/saas/refunds` & `POST /api/v1/saas/refunds/:id/process`).
6. **Dual-Audited Support Access & `SUPER_ADMIN` Override ([`opsRoutes.ts`](../../../worker/src/saas/opsRoutes.ts), [`auditHelper.ts`](../../../worker/src/saas/auditHelper.ts), [`TenantDO.ts`](../../../worker/src/tenant/TenantDO.ts), [`auth/routes.ts`](../../../worker/src/auth/routes.ts)):**
   - Standard operators: tenant-consented, time-limited, Read-Only ERP tokens (`403 SUPPORT_READ_ONLY` on any write, immediate revocation check).
   - `SUPER_ADMIN` only: direct `READ_ONLY` / `READ_WRITE` override without waiting for owner consent, strictly blocked for non-`SUPER_ADMIN` (`403`).
   - Support sessions blocked (`403`) from `/api/v1/auth/tenants`, `/api/v1/auth/switch-tenant`, and `/api/v1/auth/pin` (preventing cross-tenant enumeration or session escape).
   - Dual-audited into BOTH Control D1 `saas_audit_log` AND target shop's `TenantDO` `audit_events`.

## Business Scenario → Test → Actual Result Matrix

| Scenario | Test File & Case | Actual Result |
| --- | --- | --- |
| Operator bootstrap secret guard, one-time lockout, cross-audience JWT rejection, login lockout (`429`), atomic refresh rotation & reuse family wipe, logout | `worker/test/phase8a1SaasControl.test.ts` — Test 1 | **PASS** |
| 9-role scoped RBAC, `globalOnlyAreas`, last `SUPER_ADMIN` guard, self-disable guard, manual payment reject/resubmit/approve atomic activation (PRO + SMS_500 + REPORTS_PLUS), refunds, SMS ledger & sender requests, platform reports | `worker/test/phase8a1SaasControl.test.ts` — Test 2 | **PASS** |
| Tiered subscription lifecycle: `FREE` `max_users = 1` cap (`403 PLAN_LIMIT_EXCEEDED`), `EXPIRED` read-only (`200` GET / `402 SUBSCRIPTION_EXPIRED` ERP write / `201` portal renewal), `SUSPENDED` full lockout (`403 TENANT_SUSPENDED`) | `worker/test/phase8a1SaasControl.test.ts` — Test 3 | **PASS** |
| Dual-audited Support Access: non-`SUPER_ADMIN` override blocked (`403`), owner consent → Read-Only token (`200` GET / `403 SUPPORT_READ_ONLY` POST) → instant revocation (`403`), `SUPER_ADMIN` `READ_WRITE` override + dual audit in `saas_audit_log` & `TenantDO` `audit_events`, plus Tickets, Services, KB, Announcements, Data Requests, Settings & Grants | `worker/test/phase8a1SaasControl.test.ts` — Test 4 | **PASS** |
| Exhaustive validation (`saasValidation.ts`), SQL `LIKE` escaping, `GRACE` past-deadline `402`, duplicate `trxId` `409`, cumulative refund cap `400`, mismatched invoice/addon kind `400`, support token blocked on `/auth/tenants`, `/auth/switch-tenant`, `/auth/pin` (`403`), scoped `SUPPORT_LEAD` blocked from global KB (`403`), non-owner portal guards (`403`), staff disable (`403`) | `worker/test/phase8a1SaasControl.test.ts` — Test 5 | **PASS** |
| All 13 prior Cloudflare Worker test suites (Phases 0–6A) | `worker/test/*.test.ts` (14 files, 104 tests total) | **PASS (104/104)** |

## Executed Commands & Results

| Command | Exit Code | Result |
| --- | --- | --- |
| `npx tsc --noEmit` | `0` | PASS (0 errors) |
| `npm run typecheck:worker` | `0` | PASS (0 errors) |
| `npm run lint` | `0` | PASS (0 errors) |
| `npm run check:ui-contract` | `0` | PASS |
| `npm test` | `0` | PASS (1951/1951 tests) |
| `npm run test:worker:coverage` | `0` | PASS (14/14 files, 104/104 tests) |
| `npx wrangler deploy --dry-run --outdir /tmp/hisabiq-cf-dryrun` | `0` | PASS (1058.26 KiB / gzip 182.88 KiB) |

## D20 Istanbul Coverage Summary (`npm run test:worker:coverage`)

- **Statements:** `95.59%` (`10226/10697`, floor `≥ 90%`)
- **Branches:** `86.71%` (`6038/6963`, floor `≥ 85%`)
- **Functions:** `98.27%` (`1252/1274`, floor `≥ 95%`)
- **Lines:** `96.23%` (`9863/10249`, floor `≥ 90%`)
- **New SaaS Modules:** `src/saas` (`92.72%` stmts / `96.73%` funcs / `95.14%` lines), `src/domain/saasRbac.ts` (`98.00%` stmts / `90.62%` branches / `100%` funcs / `100%` lines), `src/http/saasMiddleware.ts` (`95.83%` stmts / `93.75%` branches / `100%` funcs / `95.45%` lines)

## Adversarial Security & Accounting Review

- **Initial Review:** Identified 2 P0 (cumulative refund cap; support token session escape on `/api/v1/auth/{pin,tenants,switch-tenant}`), 4 P1 (atomic operator refresh CAS; atomic invoice/payment CAS & offer cap; invoice kind vs addon kind validation; `mint-token` owner restriction), and 4 P2 (global KB scope `null`; `platform_staff` bootstrap check; per-area permission gating on `work-queue` & tenant detail; `PATCH /team` `SUPER_ADMIN` assignment guard).
- **Resolution:** All 10 findings fixed and covered by regression assertions in `worker/test/phase8a1SaasControl.test.ts` Test 5.
- **Closing Adversarial Verifier:** **CLEAR** — all 10 findings verified fixed with `file:line` proof, zero remaining P0/P1/P2 issues.
