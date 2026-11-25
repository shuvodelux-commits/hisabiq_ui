# Phase 1A Evidence: Cloudflare Control D1 Auth, Signup, JWT, Refresh Rotation & TenantDO Provisioning

*Issue: `#684` · Decision: `D19` / `MOD-000` · Runtime: `workerd` via `@cloudflare/vitest-plugin@1.9.2` + `wrangler@4.148.0` (root) / `4.168.0` (worker) · Date: 2026-11-25.*

## 1. Architecture & Endpoints Delivered (`worker/`)

- **Control D1 migration (`worker/src/control/migrations/0002_control_auth.sql`):** `users`, `memberships`, `refresh_tokens` (SHA-256 hash only; raw refresh secret never persisted), `login_attempts` (atomic SQL lockout), `plans` (seeded with `free_pilot`), `subscriptions`.
- **`TenantDO` migration v2 (`0002_foundation_auth_coa`):** `business_settings`, `roles`, `role_permissions`, `tenant_users`, `accounts_gl` (16 default Bangladeshi Chart of Accounts entries), `money_accounts` (default `Main Cash` drawer).
- **HTTP API (`/api/v1/*`, same-origin, `{ error: { code, message, details, traceId } }` envelope):**
  - `POST /api/v1/auth/signup` — BD mobile (`01XXXXXXXXX`, accepting Bangla digits, spaces, `+880`) + password (`>= 8`) + business name; atomically provisions `TenantDO` (idempotently) and Control D1 user/tenant/owner membership/subscription, returns `LoginResponse` + `tenant`.
  - `POST /api/v1/auth/login` — timing-safe PBKDF2 verify (runs dummy PBKDF2 on unknown identifier), atomic 5-strike 15-minute lockout, transparent PBKDF2 `needsRehash` upgrade on login (Free `10,000` → `$5` Paid `100,000`), subscription-aware default tenant selection.
  - `POST /api/v1/auth/pin` — authenticated 6-digit PIN setup/change with active membership re-check and `currentPin` brute-force lockout (`pin:${userId}`).
  - `POST /api/v1/auth/login/pin` — validates active refresh token + 6-digit PIN + lockout, rotates refresh token atomically (revoking entire family on concurrent replay), returns fresh `LoginResponse`.
  - `POST /api/v1/auth/refresh` — single-use rotating refresh token; replay of any used token revokes the entire `family_id` (`401 REFRESH_TOKEN_REUSED`).
  - `POST /api/v1/auth/logout` — revokes token family and returns `204 No Content` (matching `src/integration/auth.ts` `logoutSession`).
  - `GET /api/v1/me` — verifies HS256 JWT (`JWT_SECRET >= 32 bytes`, rejects `alg: none`/`RS256`/expired), enforces Control D1 active user/tenant/membership/subscription, re-verifies `tenantId` inside `TenantDO.getMemberAccess(auth.tid, auth.sub)`, returns exact `MyAccessResponse` matching `src/integration/auth.ts` `decodeMyAccess`.
  - `GET /api/v1/auth/tenants` & `POST /api/v1/auth/switch-tenant` — active-user membership list + safe tenant switch revoking prior session family (`auth.sid`) and denying foreign tenants (`403 FORBIDDEN`).

---

## 2. Business Scenario → Test Case → Result Matrix

| Scenario | Test File & Case | Result |
|---|---|---|
| Signup happy path (Bangla digits + `+880`, Control D1 + `TenantDO` COA/Cash/6 roles, SHA-256 hashed refresh token, `/me` verification) | `worker/test/phase1aAuth.test.ts` #1 | PASS |
| Signup validation & duplicate BD mobile rejection (`400` / `409 PHONE_ALREADY_REGISTERED`) | `worker/test/phase1aAuth.test.ts` #2 | PASS |
| Password login, atomic 5-strike lockout (`429 ACCOUNT_LOCKED`), lockout expiry & `+880` login | `worker/test/phase1aAuth.test.ts` #3 | PASS |
| 6-digit PIN setup, wrong PIN rejection, PIN unlock with refresh rotation, `CURRENT_PIN_REQUIRED` | `worker/test/phase1aAuth.test.ts` #4 | PASS |
| Refresh token rotation, replay theft detection (revokes full family), `204` logout invalidation | `worker/test/phase1aAuth.test.ts` #5 | PASS |
| Missing/tampered JWT (`401`), suspended tenant (`403 TENANT_SUSPENDED`), disabled user (`403 ACCOUNT_DISABLED`) on `/me` | `worker/test/phase1aAuth.test.ts` #6 | PASS |
| Multi-business listing, foreign tenant switch denial (`403 FORBIDDEN`), authorized switch to Manager role | `worker/test/phase1aAuth.test.ts` #7 | PASS |
| Expired JWT rejection (`401`) & disabled user password login denial (`403 ACCOUNT_DISABLED`) | `worker/test/phase1aAuth.test.ts` #8 | PASS |
| Security hardening: `alg: none`/`RS256` rejection, invalid IANA timezone (`Fake/Zone`), idempotent `provisionTenant`, `currentPin` 5-strike lockout, `switch-tenant` old-family revocation, `SUBSCRIPTION_INACTIVE`, disabled `/auth/tenants` | `worker/test/phase1aAuth.test.ts` #9 | PASS |
| Transparent PBKDF2 Free→Paid rehash (`10000` → `10001` on login in Control D1) | `worker/test/phase1aAuth.test.ts` #10 | PASS |
| Phase 0 regression suite (3-line sale atomicity, isolation, rollback, idempotency, concurrency, PBKDF2, R2) | `worker/test/phase0Spike.test.ts` #1–8 | PASS |
| Frontend `src/integration/auth.ts` decoders + full `SessionStore` lifecycle (`login → authenticated → lock → pin unlock → logout`) against Worker HS256 JWT & opaque refresh tokens | `tests/workerAuthContract.test.ts` #1 | PASS |
| React UI / browser E2E against `wrangler dev` | Deferred to Phase 1B (`src/**` is read-only in Phase 1A; existing `npm run check:ui-contract` and `npm test` verify zero UI regressions) | N/A (Phase 1B) |
