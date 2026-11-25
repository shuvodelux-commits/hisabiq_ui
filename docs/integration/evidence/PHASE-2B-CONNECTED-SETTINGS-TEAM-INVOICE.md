# Phase 2B Evidence: Connected Settings, Cash Session Toggle, Team/Roles Management & Invoice Studio UI

*Issue: `#690` · Decision: `D19` / `MOD-001` · Branch: `issue-690-phase2b-connected-settings-team-invoice-ui` · Base `main`: `90b65bd` · Date: 2026-11-25.*

## 1. Scope Delivered (Zero UI Redesign — Preview Mode 100% Preserved)

- **Connected Settings Shell & Authority Watcher (`src/integration/ConnectedAppShell.tsx`, `src/integration/ConnectedSettingsWorkspace.tsx`, `src/settings/TenantSettingsProvider.tsx`):**
  - Replaced the Phase 1B placeholder summary panel with live `<ConnectedSettingsWorkspace embedded />` inside `ConnectedAppShell`.
  - Enabled `watchConnectedAuthority` (`pollAuthority={pathname.startsWith('/app/settings')}`) on connected Settings routes with clean reset of `connectedAuthorizationPending` when leaving Settings.
  - Unlocked `business`, `finance` (`cash_session_enabled` ON/OFF), `team`, and `invoices` tabs strictly gated by verified `snapshot.permissions`; zero-permission `/app/settings` root renders `role="alert"` permission-denied; Dashboard & Pending-module Settings links route to `/app/settings` and hide when unauthorized.
  - Keyed `PageBoundary` and settings sections by `tenantId:userId` (`principalKey`) so same-principal profile revalidation refreshes `TopBar`/`Dashboard` without wiping save confirmations.
- **Business Profile & Cash Session Switch (`src/settings/magic/GeneralSettingsSection.tsx`):**
  - Live `PATCH /api/v1/settings/business` and `POST /api/v1/settings/value` (`cash_session_enabled` `on`/`off`) with `.catch(() => undefined)` on `store.revalidateAccess()` and split abort vs principal-feedback cleanup.
- **Team & Custom Roles Management (`src/integration/settings-team.ts`, `src/settings/magic/TeamSettings.tsx`, `src/settings/magic/invoice/Ui.tsx`):**
  - Added strict `exactKeys` adapters: `createTenantUser`, `updateTenantUserRole`, `createTenantRole`, `updateTenantRole` (zero retries, bounded abort timeouts, phone space/hyphen stripping, permission deduplication).
  - Connected **Add team member**, **Edit member** (name, role with step-up, enable/disable with step-up), and **Create/Edit custom role** (delegated permission ceiling + independent per-return/per-day Taka→poisha refund caps + untouched fractional minor preservation) using existing shared `Modal`, `Button` (now forwarding `aria-label`), `AppSelect`, `SettingsToggle`, and `SettingCard` controls.
  - Step-up `setTenantUserDisabled` executes first when `disabledChanged`, partial commits report clearly and trigger `live.reload()`, `confirmPassword` clears unconditionally on error / identity change / toggle revert, and unknown non-HTTP outcomes lock saves behind an explicit `Refresh from server` action.
- **Invoice Studio & Private R2 Logo (`src/settings/magic/invoice/InvoiceStudio.tsx`):**
  - Unlocked live preference updates (`PUT /api/v1/sales/invoice-settings`) and private R2 logo upload/render/delete (`POST/GET/DELETE /api/v1/sales/invoice-logo`) gated by verified `settings.setting.edit`.
  - Replaced native `<select>` elements with shared `<AppSelect>`, added synchronous `activeOperation.current !== null` double-submit guards in `save()` & `refresh()`, and surfaced feedback when `confirmLogoCurrent` denies refresh.
- **CI Workflow (`.github/workflows/cloudflare-worker-ci.yml`, `package.json`):**
  - Added `npm run test:e2e:phase2b` (`scripts/phase2b-connected-settings-team-invoice-e2e.cjs`) and wired `src/settings/**`, `tests/phase2bConnectedSettingsTeamInvoice.test.ts`, and `test:e2e:phase2b` into `Cloudflare Worker & Connected E2E CI`.

---

## 2. Business Scenario → Test Case → Result Matrix

| Scenario | Test File & Case | Result |
|---|---|---|
| `createTenantUser` strict payload/decode, invalid inputs fail closed, extra keys rejected (`protocol`), phone space/hyphen stripping, HTTP 409 non-retry | `tests/phase2bConnectedSettingsTeamInvoice.test.ts` #1, #2, #5 | PASS |
| `updateTenantUserRole` step-up password requirement, response `id`/`roleId`/`displayName` mismatch rejection | `tests/phase2bConnectedSettingsTeamInvoice.test.ts` #3, #5 | PASS |
| `createTenantRole` & `updateTenantRole` strict decode, empty patch / negative / overflow cap rejection, permission deduplication, `null` unlimited caps, abort handling | `tests/phase2bConnectedSettingsTeamInvoice.test.ts` #4, #5 | PASS |
| Live Browser E2E: Owner signup → edit Business Name → save → reload persistence | `scripts/phase2b-connected-settings-team-invoice-e2e.cjs` Step 1–2 | PASS |
| Live Browser E2E: Expand Advanced on Finance → toggle `cash_session_enabled` ON → reload persists → toggle OFF | `scripts/phase2b-connected-settings-team-invoice-e2e.cjs` Step 3 | PASS |
| Live Browser E2E: Invoice Studio `AppSelect` (`BN`) save → real PNG upload to R2 → live `<img>` render → reload persistence → remove logo (`Not uploaded`, 0 imgs) | `scripts/phase2b-connected-settings-team-invoice-e2e.cjs` Step 4 | PASS |
| Live Browser E2E: Create custom role (`Counter Lead`) → edit role (`Senior Counter Lead`) → create Cashier staff → rename Cashier | `scripts/phase2b-connected-settings-team-invoice-e2e.cjs` Step 5 | PASS |
| Live Browser E2E: Second isolated browser context Cashier login → Dashboard `/app/settings` routes to read-only Invoices (`AppSelect` & file upload disabled) → Business & Team settings show permission-denied alert | `scripts/phase2b-connected-settings-team-invoice-e2e.cjs` Step 6 | PASS |
| Live Browser E2E: Wrong step-up password rejected & input cleared → valid step-up disable → Cashier reload bounced to `/login` → Owner re-enables + promotes to `Senior Counter Lead` | `scripts/phase2b-connected-settings-team-invoice-e2e.cjs` Step 7 | PASS |
| Live Browser E2E: Mobile `390×844` viewport zero horizontal overflow on Team & Invoices | `scripts/phase2b-connected-settings-team-invoice-e2e.cjs` Step 8 | PASS |
| Phase 1B connected auth/PIN/lock/shell regression E2E | `npm run test:e2e:phase1b` | PASS |
| Worker `workerd` Phase 0 + 1A + 2A regression suite | `npm run test:worker` (25/25) | PASS |
| Existing preview-mode & integration regression suite | `npm test` (1,899/1,899) | PASS |

---

## 3. Verification Commands & Exit Codes

| Command | Result | Exit Code |
|---|---|---|
| `node_modules/.bin/tsc --noEmit` | Clean | `0` |
| `npm run typecheck:worker` | Clean | `0` |
| `npm run lint` | `0 errors` | `0` |
| `npm run check:ui-contract` | Guide v2.2 + UI contract + 36px/48px sizing + focus contract PASS | `0` |
| `npm run test:worker` | `25 passed (25)` across 3 `workerd` suites | `0` |
| `npm run test:e2e:phase1b` | Desktop & mobile connected auth/shell E2E PASS | `0` |
| `npm run test:e2e:phase2b` | Full connected Settings/Cash/Invoice+R2/Team+Roles/Cashier RBAC/Mobile E2E PASS | `0` |
| `npm test` | `1899 passed, 0 failed, 0 skipped` | `0` |
| `npm run build` | Built `dist/` (163 assets) | `0` |
| `npx wrangler deploy --dry-run --outdir /tmp/hisabiq-phase2b-dryrun && rm -rf /tmp/hisabiq-phase2b-dryrun` | Bundle `206.87 KiB` / gzip `43.56 KiB` (`TENANT`, `CONTROL_DB`, `MEDIA`, `ASSETS`) | `0` |

## 4. Independent Adversarial Security & UI Review

- Initial review (`3b5f64e61d550a9c5e3269d5bb139dbd`) identified `1 P0`, `5 P1`, `6 P2`, and `5 P3` findings; all were fixed and covered by automated unit & live E2E tests.
- Fresh closing review (`ac876a0cd2362c43b92b3ed73435b17a`) verified **0 P0 / 0 P1 / 0 P2 findings remaining open**.
