---
name: super-build
description: Gemini Neon Super Build for HisabIQ — safely executes one explicitly authorized GitHub Issue / Project #2 Ready card using pinned vendor/super-board (d0b7d5a6850614ca809477c1af43d5d7da408726), test-first (TDD), isolated branch/worktree, draft PR only, human merge only.
---
# HisabIQ: Gemini Neon Super Build

**Scope:** `shuvodelux-commits/hisabiq_ui` (frontend + Cloudflare Workers backend in `worker/` per D19).
This skill runs **in-session on Gemini Neon** using the pinned `vendor/super-board` submodule (`d0b7d5a6850614ca809477c1af43d5d7da408726`). It never invokes legacy headless `claude -p` or `codex exec` dispatchers, never enumerates/runs the whole Ready queue without authorization, and never auto-merges or deploys.

> **Backup note:** The prior ChatGPT/Codex super-build skill and config are preserved verbatim in `.backup/super-build-chatgpt-codex/`.

## Mandatory preflight (fail closed)

1. **Read governance & scope:** Read current `AGENTS.md`, the assigned GitHub issue (and all comments), `docs/integration/DECISIONS.md` (including D19 for Cloudflare backend work), and the exact affected source files. Confirm scope/approval and classify `REUSE / ADAPT / EXTEND / BLOCK` before writing code.
2. **Initialize pinned `vendor/super-board`:** Ensure `vendor/super-board` is initialized at commit `d0b7d5a6850614ca809477c1af43d5d7da408726`:
   ```bash
   git submodule update --init -- vendor/super-board
   ```
   Verify host detection and read-only GitHub helper:
   ```bash
   .claude/bin/super-board-host-neon.sh --config .claude/super-board/configs/hisabiq-ui-neon.json
   python3 .claude/bin/super-board-github-read.py --check
   ```
   Fail closed if the submodule, host check (`gemini-neon`), `gh auth status`, or `jq`/`python3` is missing.
3. **Board & preflight guard:** Use `.claude/super-board/configs/hisabiq-ui-neon.json` (Project #2, `main`, `max_workers: 1`, `human_approves_merge: true`). For GitHub Project #2 cards, verify via `.claude/bin/super-board-card.sh` and `.claude/bin/super-board-preflight.sh` that the single requested issue is open, in **Ready** (or explicitly owner-authorized in the current session), and has no `loop:in-progress`, `loop:halted`, or `human-gated` label. A **Blocked** card is a STOP.
4. **Workspace & disk safety:** Check `df -h /` (target ≥ 23 GB free), `git status --porcelain`, and existing worktrees. Record exact base SHA and branch name. Never run `git clean -fdx` or mass `rm -rf`.

## Build and verification (TDD, single-issue, draft PR)

1. **One issue, one branch:** Create an isolated branch (e.g., `issue-<N>-<slug>` or scoped feature branch) from the verified base commit. Stay strictly inside the approved issue file allowlist.
2. **Test-first (RED → GREEN → refactor):**
   - Write meaningful automated tests covering the complete applicable scenario matrix (happy path, invalid input, boundary/rounding, missing/denied/inactive source, role/permission, tenant isolation, concurrency, idempotency, rollback, UI keyboard/touch/mobile/a11y where relevant).
   - For Cloudflare backend (`worker/`): run isolated Workers-runtime tests (`@cloudflare/vitest-pool-workers` / Miniflare) against fresh per-tenant `TenantDO` + Control D1 instances, contract decoder checks, and Playwright connected-mode E2E against `wrangler dev`.
   - For frontend UI: preserve Magic Patterns tokens, 36px/48px control heights, Products table typography, shared cart/picker components, and bilingual helpers.
3. **Mandatory verification gates (run all applicable commands and record exit codes):**
   - `node_modules/.bin/tsc --noEmit`
   - `npm run lint`
   - `npm run check:ui-contract`
   - `npm test`
   - `npm run build`
   - Worker/Miniflare test suite and relevant Playwright E2E scripts when touched.
   Any failing, skipped, or blocked required scenario means **NOT VERIFIED / NOT MERGE-READY**.
4. **Fresh self-review / QA pass:** Before opening the draft PR, review the full diff (or delegate a fresh read-only review subagent) against acceptance criteria, security/tenant isolation, accounting invariants, and UI contracts.
5. **Draft PR handoff (never merge or deploy):**
   - Push the branch and open a **draft PR** (`gh pr create --draft`) referencing the issue, mapping **business scenario → test file/case → actual result**, exact executed commands, exit codes, and base/head SHAs.
   - Move the Project #2 card to `QA` via `.claude/bin/super-board-card.sh` when operating on a board card.
   - **No merge**, no production deploy, no destructive migration, and no `Done` transition without explicit owner approval.
