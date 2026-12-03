# Phase 8C-2 Evidence — MOD-020 Connected Recycle Bin UI, Single-Writer Offline Device & Sync Conflict Workbench

- **Issue:** `#728`
- **Branch:** `issue-728-phase8c2-recycle-offline-ui`
- **Base `main` SHA:** `c189922` (Phase 8C-1 PR `#727` merged)
- **Super Build Route:** Gemini Neon Super Build (`vendor/super-board @ d0b7d5a6850614ca809477c1af43d5d7da408726`, `.claude/bin/super-board-host-neon.sh`, preflight disk `84G` free ≥ 23 GB, `super-board-github-read.py --check` exit `0`)
- **Governance:** D19 (Cloudflare Workers + per-business SQLite `TenantDO` + Control D1 + R2), D20 (exhaustive verification), HisabIQ UI Contracts (36px controls, Products-standard table typography, searchable product combobox, bilingual EN/BN, zero `font-mono` numeric violations, zero demo regressions), **Draft PR only** (human merge approval required).

---

## 1. Delivered Scope

| Area | Files | Key Capabilities |
|---|---|---|
| **Strict MOD-020 API Clients & Fail-Closed Decoders** | `src/integration/recycle-offline.ts` | 6 Recycle Bin + 18 Offline/Sync typed HTTP clients & fail-closed runtime decoders (`/api/v1/recycle-bin*`, `/api/v1/offline/*`, `/api/v1/sync/*`), ULID guards before network dispatch, exact `TenantDO.ts` response envelope decoding (`entry` + `hardDeletedSource`, `expiredCount` + `purgedPurchaseDrafts`, `OfflineDeviceDto`), and strict object validation on `snapshot` and `payload` fields. |
| **Tenant-Scoped Browser IndexedDB Vault & Outbox Engine** | `src/integration/offline-idb.ts` | Per-tenant IndexedDB vault (`hisabiq-offline-v1:<tenantId>`) with stores `device_meta`, `snapshot_cache` (zero credential hashes), and `outbox_ops`; persistent device identity, monotonic `localSeq`, `INV-OFF-<CODE>-xxxx` invoice numbering with rollover reset (`usedInvoiceCount: 0` when `invoiceBlockStart` advances), chunked `POST /api/v1/sync/push`, multi-page `GET /api/v1/sync/pull` (up to 10 pages before advancing `lastCursor`) merging `PRODUCT`/`PARTY` `UPSERT`/`ARCHIVED` deltas into `snapshot_cache`, and Node.js in-memory fallback for deterministic unit testing. |
| **Connected Recycle Bin Workspace** | `src/integration/ConnectedRecycleBinWorkspace.tsx`, `src/integration/moduleRegistry.ts`, `src/integration/ConnectedAppShell.tsx` | Flipped `'recycle-bin'` to `status: 'live'` (`targetPhase: 'Phase 8C'`) and mounted at `/app/recycle-bin`. Explicit `recovery.view` / `recovery.restore` / `recovery.purge` RBAC gates (permission-denied panel when `!canView`, zero `roleName === 'owner'` checks), `loadSeqRef` stale-request guard, D14 immutability banner, `Expiring ≤ 7d` KPI tile, module/state/search filters, cursor pagination, localized Detail modal, Restore, Permanent Delete & Purge Expired dialogs, and `await loadList()` before status notice. |
| **Connected Offline Selling & Sync Conflict Workbench** | `src/integration/ConnectedOfflineWorkspace.tsx`, `src/integration/ConnectedSettingsWorkspace.tsx` | Mounted at `/app/settings/offline` under `offline.*` RBAC gates (`offline.device.view`, `offline.device.manage`, `offline.sync.push`, `offline.conflict.resolve`, `sale.invoice.create`). Single-Writer hero card, Register/Approve/Rename/Allowed Staff/Drain/Replace Writer (requiring reason ≥ 3 chars when `forceOldDevice: true`)/Owner step-up Force Revoke (clearing passwords immediately on Cancel/dismiss), inline `role="alert"` `modalError` in all 5 dialogs, searchable cached product combobox (`ArrowUp`/`ArrowDown`/`Enter`/`Escape`, outside-click dismiss, empty state), `qtyMilli >= 1` & Walk-in `DUE` guards, IndexedDB outbox queue, and Typed Conflict Resolution Workbench (`Inspect`, `Retry as-is`, `Patch & retry`, `Discard`). |
| **Connected POS Offline Fallback & Banner** | `src/integration/ConnectedPosWorkspace.tsx` | Light offline-ready banner & IndexedDB fallback (`queueInIndexedDb(includeDraftId)` passing `false` while `!isOnline`, `true` with `draftId` on `ApiError('network')` lost-response fallback), canonical net `itemsTotalMinor` and capped `paidMinor = Math.min(...)`, `identityRef` guards across async callbacks, and post-sync `loadProducts` / `loadLookups` / `cash?.refresh()`. |
| **CI, Design Guide & Automated Tests** | `tests/phase8c2ConnectedRecycleOffline.test.ts`, `scripts/phase8c2-connected-recycle-offline-e2e.cjs`, `package.json`, `.github/workflows/cloudflare-worker-ci.yml`, `docs/ui/design-system.json`, `src/data/designGuide.json`, `src/data/designIconComponents.ts` | 7 unit/contract tests covering decoders, ULID guards, IndexedDB isolation/outbox/delta-merge, and design/RBAC invariants; 4-scenario live `wrangler dev` + Chromium E2E (`npm run test:e2e:phase8c2`); wired into `.github/workflows/cloudflare-worker-ci.yml`; regenerated Design Guide v2.2 artifacts. |

---

## 2. Scenario → Test → Actual Result Matrix

| Business / Security / UI Scenario | Test File & Case | Actual Result |
|---|---|---|
| `moduleRegistry` flips `recycle-bin` to `live` for Phase 8C | `tests/phase8c2ConnectedRecycleOffline.test.ts` (Test 1) | **PASS** |
| Recycle Bin runtime decoders accept valid payloads and fail closed on malformed data (`entry` + `hardDeletedSource`, `expiredCount` + `purgedPurchaseDrafts`) | `tests/phase8c2ConnectedRecycleOffline.test.ts` (Test 2) | **PASS** |
| Offline & Sync runtime decoders validate all 18 route DTOs and reject malformed responses | `tests/phase8c2ConnectedRecycleOffline.test.ts` (Test 3) | **PASS** |
| Client helpers reject malformed ULIDs before issuing network calls | `tests/phase8c2ConnectedRecycleOffline.test.ts` (Test 4) | **PASS** |
| Offline IndexedDB vault enforces tenant isolation, monotonic `localSeq`, `INV-OFF-<CODE>-xxxx` invoice numbering, invoice block rollover reset, chunked push, and multi-page pull delta merging into `snapshot_cache` | `tests/phase8c2ConnectedRecycleOffline.test.ts` (Test 5) | **PASS** |
| Decoders fail closed when Recycle Bin `snapshot` or Sync Conflict `payload` is non-object (`null`, array, primitive) | `tests/phase8c2ConnectedRecycleOffline.test.ts` (Test 6) | **PASS** |
| Phase 8C-2 connected workspaces obey design, RBAC (`recovery.*` / `offline.*` without `roleName === 'owner'`), `data-erp-table`, 36px controls, and isolation contracts | `tests/phase8c2ConnectedRecycleOffline.test.ts` (Test 7) | **PASS** |
| Live `wrangler dev` E2E — Connected Recycle Bin (`/app/recycle-bin`): Details modal, Restore, reload persistence, and Permanent Delete | `scripts/phase8c2-connected-recycle-offline-e2e.cjs` (Step 6) | **PASS** |
| Live `wrangler dev` E2E — Single-Writer Offline Device (`/app/settings/offline`): Register, Approve, Download Snapshot into browser IndexedDB, queue offline sale (`INV-OFF-*`), full page reload verifying IndexedDB persistence, and Sync Replay creating real server sale in `/api/v1/sales` | `scripts/phase8c2-connected-recycle-offline-e2e.cjs` (Step 7) | **PASS** |
| Live `wrangler dev` E2E — Typed Sync Conflict Resolution (`INSUFFICIENT_STOCK` → `Patch & retry` → `RESOLVED`) & Owner Step-Up Force Revoke | `scripts/phase8c2-connected-recycle-offline-e2e.cjs` (Step 8) | **PASS** |
| Live `wrangler dev` E2E — 390px mobile layout zero horizontal overflow across `/app/recycle-bin` and `/app/settings/offline` | `scripts/phase8c2-connected-recycle-offline-e2e.cjs` (Step 9) | **PASS** (0 browser `pageerror`s) |
| Full root unit suite (demo & connected regression guard) | `npm test` | **PASS** (**1962/1962** passed, 0 failed, 0 skipped) |
| HisabIQ UI design contract & control sizing guard | `npm run check:ui-contract` | **PASS** (guide v2.2 verified, 36px controls + focus + table contracts pass) |
| TypeScript (frontend + Worker), ESLint, Vite production build & Cloudflare Worker bundle dry-run | `npx tsc --noEmit`, `npm run typecheck:worker`, `npm run lint`, `npm run build`, `npx wrangler deploy --dry-run` | **PASS** (0 TS errors, 0 ESLint errors/warnings in Phase 8C-2 files, Worker dry-run `1280.24 KiB / gzip 224.17 KiB`) |

---

## 3. Executed Commands & Exit Codes

| Command | Exit Code | Result Summary |
|---|---|---|
| `node scripts/sync-design-guide.cjs` | `0` | Generated guide v2.2: 32 chapters, 433 component files, 206 Lucide imports, 59 colors per theme |
| `npx tsc --noEmit` | `0` | 0 errors |
| `npm run typecheck:worker` | `0` | 0 errors |
| `npm run lint` | `0` | 0 errors, 0 warnings in Phase 8C-2 files |
| `npm run check:ui-contract` | `0` | All UI contract & 36px control checks passed |
| `npm test` | `0` | **1962/1962** passed, 0 failed, 0 skipped |
| `npm run test:e2e:phase8c2` | `0` | All 9 live `wrangler dev` + Chromium E2E steps passed, 0 `pageerror`s |
| `npm run build` | `0` | Built in 51.09s (`204` asset files) |
| `npx wrangler deploy --dry-run --outdir /tmp/hisabiq-cf-dryrun` | `0` | Total Upload `1280.24 KiB / gzip 224.17 KiB` |

---

## 4. Independent Adversarial Review & Closing Verification Log

- **Round 1 Independent Adversarial Reviewer (`ee974164af69215a4bec0072d6f7c5b2`):**
  - Found **0 P0, 6 P1, 6 P2** issues (12 total), all fixed with regression coverage:
    - **P1-1:** Hardened RBAC gating in `ConnectedRecycleBinWorkspace.tsx` (`recovery.view` denied panel, removed `roleName === 'owner'` shortcuts) and aligned explicit permission gates across `ConnectedOfflineWorkspace.tsx` (`offline.device.view`, `offline.device.manage`, `offline.sync.push`, `offline.conflict.resolve`, `sale.invoice.create`).
    - **P1-2:** Added `loadSeqRef` stale-request cancellation guards to both `ConnectedRecycleBinWorkspace.tsx` and `ConnectedOfflineWorkspace.tsx` so out-of-order responses never overwrite newer filter/tenant state.
    - **P1-3:** Surfaced dialog-local `role="alert"` `modalError` inside all 5 offline management/conflict dialogs and cleared Owner step-up passwords immediately on Cancel/Escape/backdrop dismiss.
    - **P1-4:** Enforced mandatory reason (≥ 3 chars) when `forceOldDevice: true` in Replace Writer, plus `qtyMilli >= 1` and Walk-in `DUE` guards on offline sale queuing.
    - **P1-5:** Fixed `ConnectedPosWorkspace.tsx` offline queuing semantics (`queueInIndexedDb(includeDraftId)` omits `draftId` while `!isOnline`, preserves `draftId` on `ApiError('network')` lost-response retry; canonical net `itemsTotalMinor` & capped `paidMinor = Math.min(...)`; `identityRef` guards + post-sync `loadProducts`/`loadLookups`/`cash?.refresh()`).
    - **P1-6:** Fixed `saveOfflineSnapshotCache` to reset `usedInvoiceCount: 0` on `invoiceBlockStart` rollover and implemented multi-page `GET /api/v1/sync/pull` (up to 10 pages) merging `PRODUCT`/`PARTY` `UPSERT`/`ARCHIVED` deltas into `snapshot_cache` before advancing `lastCursor`.
    - **P2-1..P2-6:** Upgraded cached product selector to searchable combobox (`productComboRef` outside-click, `ArrowUp`/`ArrowDown`/`Enter`/`Escape`, empty state); added `backup.view`/`periods.view`/`offline.*` to `hasAnySettingsAccess` in `ConnectedAppShell.tsx`; awaited `loadList()`/`loadAll()` before setting success notices; tightened `decodeRecycleBinDetail` and `decodeSyncConflict` to fail closed on non-object `snapshot`/`payload`; expanded unit tests to 7 suites.
- **Independent Closing Verifier (`d35d9316a16467bc94fa9aac61d9e4c2`):**
  - Independently verified all **12/12** fixes (`P1-1`..`P1-6`, `P2-1`..`P2-6`) with `file:line` proof, confirmed `7/7` Phase 8C-2 unit/contract tests pass and `npx tsc --noEmit` exits `0`, zero new P0/P1/P2 defects → **Final Verdict: `CLEAR`**.
