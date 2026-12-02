# Phase 8A-2 Evidence — MOD-021 Connected SaaS Control Center & Tenant Portal UI

- **Issue:** #720
- **Branch:** `issue-720-phase8a2-saas-control-ui`
- **Base `main` SHA:** `13c3592`
- **Super Build Preflight:** `df -h /` = `84G` free (≥ 23 GB), `vendor/super-board @ d0b7d5a6850614ca809477c1af43d5d7da408726`, host = `gemini-neon`, `super-board-github-read.py --check` = exit `0`

## Delivered Surface

1. **Strict Connected Adapters & Runtime Decoders:**
   - [`src/integration/tenant-portal.ts`](../../../src/integration/tenant-portal.ts): Pure connected-mode adapter & strict runtime decoders for `/api/v1/tenant-portal/{subscription,invoices,payments,tickets,support-access,kb}` with runtime enum allowlists and `encodeURIComponent` path safety.
   - [`src/integration/saas-control.ts`](../../../src/integration/saas-control.ts): Strictly isolated Operator session manager (`memAccessToken` in memory + dedicated `hisabiq.saas.operator.refresh.v1` sessionStorage key, zero bleed with shop ERP `SessionStore`) + atomic single-flight refresh + strict decoders for `/api/v1/saas/*`.
2. **Connected Tenant Portal & Lifecycle Banner:**
   - [`src/integration/ConnectedTenantPortalWorkspace.tsx`](../../../src/integration/ConnectedTenantPortalWorkspace.tsx): Live `/app/subscription` (plan/usage/SMS overview, plan renewal & SMS/add-on invoice ordering, manual bKash/Nagad/Rocket/Bank payment submission, payment verification history), live `/app/support` (Owner Approve/Reject/Revoke support-access controls, tickets + replies, published KB), and live `SubscriptionLifecycleBanner` mounted in `ConnectedAppShell`.
   - [`src/integration/moduleRegistry.ts`](../../../src/integration/moduleRegistry.ts) & [`src/integration/ConnectedAppShell.tsx`](../../../src/integration/ConnectedAppShell.tsx): Activated `subscription` and `support` as `live` modules in connected mode.
3. **Connected 19-Screen SaaS Control Center (`/saas/*`):**
   - [`src/integration/ConnectedSaasControlCenter.tsx`](../../../src/integration/ConnectedSaasControlCenter.tsx) & [`src/integration/ConnectedSaasOpsPanels.tsx`](../../../src/integration/ConnectedSaasOpsPanels.tsx): Strictly isolated Operator Login screen + RBAC-filtered sidebar and direct-route permission guard across all 19 `/saas/*` screens (`home`, `tenants`, `tenants/:tenantId` with live `TenantDO` diagnostics, `subscriptions`, `invoices`, `payments` Approve/Reject, `refunds`, `plans`/`addons`/`offers`, `tickets`, `support` Read-Only request/mint/revoke + `SUPER_ADMIN`-only direct `READ_WRITE` override, `services`, `sms`, `data-requests`, `knowledge`, `team`, `announcements`, `reports`, `audit`, `settings`).
   - [`src/App.tsx`](../../../src/App.tsx): Mounts `ConnectedSaasControlCenter` on `/saas/*` in connected mode while keeping preview mode untouched.

## Business Scenario → Test → Actual Result Matrix

| Scenario | Test File & Case | Actual Result |
| --- | --- | --- |
| `moduleRegistry` marks `subscription` and `support` as `live` | `tests/phase8a2SaasControlContracts.test.mjs` — Test 1 | **PASS** |
| Strict `tenant-portal.ts` decoders accept exact Worker payloads & reject malformed payloads | `tests/phase8a2SaasControlContracts.test.mjs` — Test 2 | **PASS** |
| Strict `saas-control.ts` decoders accept exact Worker payloads (`account_status`, `sub_status`, `READ_WRITE` override, audit, reports) & reject malformed payloads | `tests/phase8a2SaasControlContracts.test.mjs` — Test 3 | **PASS** |
| Real Wrangler Dev Playwright E2E: Shop Owner signs in → orders `PRO` renewal invoice → submits manual bKash payment → Operator logs into isolated `/saas` in same browser (proving zero session bleed) → approves payment → Owner sees `PRO` + `ACTIVE` → Operator requests Read-Only support access → Owner approves → Operator mints token → Owner revokes → `SUPER_ADMIN` triggers direct `READ_WRITE` override → dual audit verified in `/saas/audit` AND shop `/app/audit-ledger` + Control Center screens smoke (0 page errors) | `scripts/phase8a2-connected-saas-portal-e2e.cjs` | **PASS (exit 0, 0 page errors)** |

## Executed Commands & Results

| Command | Exit Code | Result |
| --- | --- | --- |
| `npx tsc --noEmit` | `0` | PASS (0 errors) |
| `npm run lint` | `0` | PASS (0 errors) |
| `npm run check:ui-contract` | `0` | PASS |
| `node --test tests/phase8a2SaasControlContracts.test.mjs` | `0` | PASS (3/3) |
| `npm test` | `0` | PASS |
| `npm run build` | `0` | PASS |
| `node scripts/phase8a2-connected-saas-portal-e2e.cjs` | `0` | PASS (0 page errors) |

## Adversarial Security & UI Review

- **Initial Review:** 0 P0, 2 P1 (`/saas/offers` permission key `plans.view`; `encodeURIComponent` on dynamic path IDs), 3 P2 (clear stale `memAccessToken` when `!rt` & validate into locals before mutating; direct `/saas/*` URL RBAC guard; runtime enum allowlists & `asNum` in decoders).
- **Resolution:** All 5 findings fixed across `ConnectedSaasControlCenter.tsx`, `ConnectedSaasOpsPanels.tsx`, `saas-control.ts`, and `tenant-portal.ts`.
- **Closing Adversarial Verifier:** **CLEAR** (5/5 verified with `file:line` proof).
