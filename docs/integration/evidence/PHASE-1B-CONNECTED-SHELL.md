# Phase 1B Verification Evidence — Connected Signup UI, Progressive `ConnectedAppShell` & Wrangler Dev Playwright E2E

**Issue:** `#686` (`Phase 1B (D19 / MOD-000): Connected Signup UI, Progressive ConnectedAppShell & Wrangler Dev Playwright E2E`)  
**Architecture Decision:** [D19 — Cloudflare Workers + per-business SQLite Durable Objects](../DECISIONS.md#d19--cloudflare-workers--per-business-sqlite-durable-objects-backend-2026-11-24)  
**Workflow:** Gemini Neon `/super-build` (`vendor/super-board` @ `d0b7d5a6850614ca809477c1af43d5d7da408726`)  
**Base `main` SHA:** `383198c`

---

## 1. Delivered Scope

| Area | Files | Key Capabilities |
|---|---|---|
| **Auth & Session Transport** | `src/integration/auth.ts`, `src/integration/session.ts`, `src/integration/SessionProvider.tsx` | Strict decoders for `signupAccount`, `configurePin`, `listMyTenants`, `switchTenant`; rollback-safe `SessionStore.switchTenant()` preserving active session on pre-switch failures and verifying `tenantId`; `SessionStore.loginWithPin()` failing closed on revoked refresh tokens; reload hydration without `/login` flicker; proactive 12-min silent refresh before 15-min JWT TTL expires. |
| **Progressive Connected Shell & RBAC** | `src/integration/ConnectedAppShell.tsx`, `src/integration/moduleRegistry.ts`, `src/integration/usePermissions.ts`, `src/navigation/useVisibleErpNavigation.ts`, `src/integration/ConnectedSettingsWorkspace.tsx`, `src/settings/TenantSettingsProvider.tsx`, `src/contexts/CashSessionContext.tsx`, `src/App.tsx` | Mounts real `Sidebar` + `TopBar` in connected mode with `pollAuthority={false}` (zero 3s polling burn on Workers Free) and without `CashSessionProvider` until Phase 4 (zero `/api/v1/money/day` 404s); live `/app/dashboard` & `/app/settings/*` summary backed strictly by verified `SessionSnapshot`; honest bilingual pending panel for Phases 2–6 modules; server-verified RBAC navigation via `resolveConnectedNavAccess()`. |
| **Live Shell & Auth UI** | `src/components/layout/TopBar.tsx`, `src/components/layout/Sidebar.tsx`, `src/components/layout/GlobalSearchBox.tsx`, `src/components/layout/Calculator.tsx`, `src/features/auth/AuthLayout.tsx`, `src/features/auth/AuthFlowPage.tsx`, `src/features/auth/LoginPreviewPage.tsx` | Connected `ConnectedSignupScreen` (BD mobile + Bangla digits, backend-aligned length caps, localized error mapping); `ConnectedLoginScreen` auto-navigation + `ApiError.code` mapping (`ACCOUNT_LOCKED`, `PIN_NOT_CONFIGURED`, `ACCOUNT_DISABLED`, `INVALID_REFRESH_TOKEN`) + `hidePreviewFooter`; `TopBar` live identity, empty notifications state, abort-safe `listMyTenants` switcher with Retry, 6-digit PIN setup/change `Dialog`, Lock screen, and Sign out; tenant+user scoped `Calculator` scratchpad; preview mode 100% preserved. |
| **Automated Tests & E2E** | `tests/phase1bConnectedAppShell.test.ts`, `scripts/phase1b-connected-cloudflare-e2e.cjs`, `package.json` | 5 unit test suites covering decoders/malformed rejection, `signup` & `switchTenant` epoch/storage/rollback/mismatch, `loginWithPin` revocation vs wrong PIN, `moduleRegistry`, and connected RBAC; real same-origin Playwright Chromium E2E (`npm run test:e2e:phase1b`) against local `wrangler dev` + Control D1 + `TenantDO` at desktop (`1280×800`) and mobile (`390×844`) failing on any unexpected `4xx`/`5xx`. |

---

## 2. Scenario Matrix → Executable Tests → Results

| Business / Security Scenario | Test File / Case | Result |
|---|---|---|
| Signup, PIN setup/change, list tenants, switch tenant strict decoders + malformed payload rejection | `tests/phase1bConnectedAppShell.test.ts` (Case 1) | PASS |
| `SessionStore.signup()` & `switchTenant()` epoch advance, `sessionStorage` persistence, pre-switch `403` rollback preserving active session, `tenantId` mismatch fail-closed + candidate token revocation | `tests/phase1bConnectedAppShell.test.ts` (Case 2) | PASS |
| `SessionStore.loginWithPin()` stays locked on wrong PIN (`INVALID_CREDENTIALS`), fails closed to `signed-out` on revoked refresh token (`INVALID_REFRESH_TOKEN`) | `tests/phase1bConnectedAppShell.test.ts` (Case 3) | PASS |
| `moduleRegistry` live (`dashboard`, `settings`) vs pending (`pos`, `products`, `purchases`, `finance`, unknown) classification | `tests/phase1bConnectedAppShell.test.ts` (Case 4) | PASS |
| Server-verified RBAC (`resolveEffectivePermissions` & `resolveConnectedNavAccess`): Owner vs Cashier vs signed-out | `tests/phase1bConnectedAppShell.test.ts` (Case 5) | PASS |
| Real same-origin connected flow against local `wrangler dev` (D1 + `TenantDO`): unauthenticated redirect, Bangla-digit signup, zero `Rahman Hardware` / `Nawabpur Hardware House` / preview footer / Brand guide leakage, empty live notifications & search, `/app/pos` & `/app/unknown-route` pending panels, `/app/settings/business` single `<main>` with zero 404s, initial PIN (Bangla digits) + PIN change + Lock + PIN unlock, `page.reload()` rotating refresh restore, Sign out + post-logout guard, duplicate phone `409`, password re-login, mobile `390×844` zero overflow & drawer Escape | `scripts/phase1b-connected-cloudflare-e2e.cjs` (`npm run test:e2e:phase1b`) | PASS (0 unexpected `4xx`/`5xx`, 0 `pageerror`) |
| Preview mode untouched (`VITE_HISABIQ_INTEGRATION_MODE=preview`): Login/Signup/PIN/Recovery preview, 120 state/viewport/language/theme combos + WCAG AA, Calculator scratchpad (12 viewport/theme combos), Settings security preview | `npm run test:auth-login`, `npm run test:calculator-scratchpad`, `npm run test:auth-settings` | PASS |
| Phase 0 & Phase 1A Cloudflare Workers / `TenantDO` / Control D1 suites | `npm run test:worker` (18/18) | PASS |
| Full frontend unit & contract regression suite | `npm test` (1,893/1,893) | PASS |
| UI Design Contract, 36px controls, focus ring, synced Design Guide v2.2 | `npm run check:ui-contract` | PASS |
| TypeScript (`tsc --noEmit`, `typecheck:worker`), ESLint, Vite preview build, Wrangler bundle dry-run | Executed in full gate pass | PASS |

---

## 3. Adversarial Review Resolution Summary

Fresh read-only adversarial review identified 3 P0, 4 P1, 5 P2, and 3 P3 findings; all resolved before PR creation:
- **P0 #1 (`switchTenant` session wipe & unverified `tenantId`):** Rewrote `SessionStore.switchTenant()` to preserve active session on pre-switch non-401 errors and assert `switched.data.tenant.id === tenantId && access.data.tenantId === tenantId`.
- **P0 #2 (3s polling / 15-min forced logout / `/api/v1/money/day` 404):** Added `pollAuthority={false}` on `TenantSettingsProvider` inside `ConnectedAppShell`, added proactive 12-min silent `store.refresh()` in `SessionProvider`, removed premature `CashSessionProvider` mount via `useOptionalCashSession()`.
- **P0 #3 (Broken connected sidebar RBAC):** Wired `useSession()` + `resolveEffectivePermissions()` + `resolveConnectedNavAccess()` into `useVisibleErpNavigation.ts`.
- **P1 #4–#7:** Added `AbortController` + identity guards + loading/retry UI for `TopBar` tenant switcher; replaced 404-firing settings form with verified `ConnectedSettingsSummaryPanel` for Phase 1B; mapped all auth `ApiError.code` values and revoked-token signout; replaced nested `<Link><Button>` with `<Button onClick={() => navigate(...)}>`.
- **P2 #8–#12 & P3 #13–#15:** Added `AuthLayout` `hidePreviewFooter`, scoped `Calculator` `localStorage` by `tenantId:userId`, hid Brand guide in connected `Sidebar`, added PIN dialog refs/ARIA/`type="button"`/abort/reset, added backend length caps & localized validation focus in `ConnectedSignupScreen`, deduplicated `ConnectedSettingsWorkspace`, added `/app/*` wildcard child route, and hardened both unit tests and E2E (`0` unexpected `4xx`/`5xx`).
