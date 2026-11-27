# Phase 4A — Parties V2, Customer Groups, Role-Isolated Ledgers, Non-Cash Openings, Batch Import (Backend)

Issue: #696 · Branch: `issue-696-phase4a-parties-ledgers-backend` · Base: `main` @ `c2062a0df90d166d7aa041aeb7024a9674796eb2`
Architecture: D19 (Cloudflare Workers + per-business `TenantDO` SQLite + shared D1 `CONTROL_DB`). Draft PR only; no deploy, no merge.

## Super Build preflight (on `main` @ c2062a0)
| Check | Result |
|---|---|
| `df -h /` | 84 GB free (≥ 23 GB) |
| `vendor/super-board` | `d0b7d5a6850614ca809477c1af43d5d7da408726` |
| `.claude/bin/super-board-host-neon.sh` | `gemini-neon` |
| `super-board-github-read.py --check` | exit 0 |

## Scope implemented
- `TenantDO` migration v5 `0005_parties_and_ledgers`; `partyStore.ts`, `partyValidation.ts`, `parties/routes.ts`; 15 new TenantDO RPCs.
- Routes: `GET/PUT /api/v1/party-setup`, `/api/v1/customer-groups*`, `POST /api/v2/parties/import` (registered before `/:id`), `/api/v2/parties*` (list, create, detail, edit, status, ledger, historical opening create/correct).
- Settings registered: `customer_groups_enabled`, `vendors_enabled`, `party_field_{address,guardian_name,nid,email,notes}`.
- Historical openings are non-cash journals against Opening Equity: no cash session required. Corrections are source-linked (reversal on the original business date + replacement on the new date).
- Role isolation: roles are read from ALL `party_roles` (including LENDER/BORROWER/OWNER/PAYEE); `globalHistory` and private `profile` fail closed (`WITHHELD`) and identity-wide mutations return a non-disclosing 403 when the caller cannot see/manage every role.
- Contract: top-level `{data,page,summary}` and ledger DTOs verified by strict decoders (`worker/test/liveFrontendDecoders.mjs`) and `tests/workerPhase4Contract.test.ts`.

## Scenario → test → result
| Scenario | Test | Result |
|---|---|---|
| Party setup + Customer Groups CRUD via strict decoders | `phase4aPartiesLedgers.test.ts` Test 1 | PASS |
| Idempotent party create (ULID), list/detail decoders, Purchase Supplier projection | Test 2 | PASS |
| Strict RBAC + PII isolation (Cashier/Storekeeper WITHHELD, no role disclosure) | Test 3 | PASS |
| CAS edit, status no-op vs increment, multi-role RBAC, profile edit | Test 4 | PASS |
| Non-cash openings (session-free with cash session ON), cross-role balance isolation, CAS correction, role-isolated ledger, trial balance = 0 | Test 5 | PASS |
| Atomic batch import, real mid-tx rollback on duplicate phone, idempotent replay, cross-tenant isolation | Test 6 | PASS |
| Non-trading roles fail closed (globalHistory + profile PII, edit/status 403), non-disclosing 403s, manage-only profile edit, system-reserved/INACTIVE guards | Test 7 | PASS |
| LIKE wildcard escaping, formatted phone search, multiline text, duplicate query rejection, fail-closed cursors (list + ledger) | Test 8 | PASS |
| Party settings toggles, ROLE_IN_USE, cross-endpoint Idempotency-Key collision, disabled staff | Test 9 | PASS |
| DTO/validator contract vs `src/integration/party-*` | `tests/workerPhase4Contract.test.ts` | PASS |

## Adversarial review
- Round 1: 1 P0, 7 P1, 5 P2 — all fixed.
- Closing verification (read-only): P0-1, P1-1..P1-7, P2 items confirmed closed with file:line proof. New findings: 0 P0 / 0 P1 / 2 P2.
  - **P2-A (profile PII not fail-closed on non-trading roles): FIXED** — `mapPartyDto` withholds `profile` unless caller manages the selected role, the party has no non-trading role, and the caller can view/manage every trading role. Asserted in Test 7.
  - **P2-B (phone duplicates inconsistent): ACCEPTED, documented.** Manual create/edit intentionally allows a shared phone (e.g. family members/shops sharing a number; `phone_norm` index is non-unique). Batch import rejects intra-batch and existing duplicates to prevent accidental bulk duplication, and the whole batch rolls back atomically.
- P3 notes (non-blocking): PATCH 404/403 minor oracle only for callers with manage on the selected role; no-op opening correction still posts reversal+repost (audit-preserving); list/ledger paginate in memory (O(n) per page, single DO); SQLite `LOWER()` is ASCII-only (Bangla unaffected).

## Verification commands
Final exit codes are recorded in the PR description (run on the exact PR head).

## Known gaps / non-applicable
- Frontend wiring of parties is Phase 4B (not in scope). Offline sync, cash-session ON/OFF for actual receipts: N/A (no cash movement in this phase). LENDER/BORROWER/OWNER/PAYEE role creation: later phase; tests inject via raw SQL.
