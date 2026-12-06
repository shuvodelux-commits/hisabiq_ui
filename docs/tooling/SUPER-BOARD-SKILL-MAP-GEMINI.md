# Super Board Skill Map & Gemini Neon UI Refine Setup

- **Upstream Skill Map Reference:** <https://erictechpro.github.io/super-board/skill-map>
- **Pinned `vendor/super-board`:** `d0b7d5a6850614ca809477c1af43d5d7da408726`
- **Pinned `vendor/impeccable`:** `e89e3ada3e875a89ac2c5d33d11e65ebef6fe285` (skill 4.8.0)
- **Active Gemini Neon Config:** [`.claude/super-board/configs/hisabiq-ui-neon.json`](../../.claude/super-board/configs/hisabiq-ui-neon.json)

---

## 1. Why UI Refine Loop Did Not Run on PR #733 (and Why GitHub Showed `screenshots — skipping`)

1. **Feature builds (`/super-build`) vs. standalone UI refinement (`/ui-refine-loop`):**
   - PR #733 implemented **Phase 7A-2 (MOD-010)** via `/super-build`, which ships end-to-end connected ERP modules, Workers/Miniflare D20 coverage, and Playwright `wrangler dev` E2E verification — not standalone cosmetic polish rounds.
   - Upstream `ui-refine-loop` is explicitly **standalone-only** (`.claude/skills/ui-refine-loop/SKILL.md`: started on an isolated `refine/<slug>` branch only by explicit user request).
2. **Why GitHub showed `screenshots — skipping` (`ui-refine-chatgpt.yml`):**
   - `.github/workflows/ui-refine-chatgpt.yml` has a strict guard:
     `contains(github.event.pull_request.body, 'UI-REFINE-ROUTE:')`.
   - Because PR #733 is a feature integration PR rather than a UI-refinement PR (and had no `UI-REFINE-ROUTE:` marker in its PR body), GitHub Actions intentionally evaluated the `if:` condition to `false` and skipped the `screenshots` job.
3. **Why dedicated Gemini Neon support was needed (`ui-refine-gemini`):**
   - `.github/workflows/ui-refine-chatgpt.yml` was authored for the ChatGPT GitHub connector (`UI-REFINE-ROUTE:`), while `.claude/workflows/ui-refine-loop.js` expects Claude Code's `Workflow` host runtime.
   - Adding **`.claude/skills/ui-refine-gemini/SKILL.md`** + **`.github/workflows/ui-refine-gemini.yml`** gives Gemini Neon first-class isolated subagent (`invoke_subagent`) execution locally plus automatic GitHub Actions multi-viewport/dark-light comparison & Impeccable checks triggered by **`UI-REFINE-GEMINI-ROUTE:`** or manual `workflow_dispatch`.

---

## 2. Complete Super Board Skill Map Wiring in `hisabiq_ui`

Every skill, hook, script, and workflow from <https://erictechpro.github.io/super-board/skill-map> is linked under both `.agents/` (Gemini Neon / Codex discovery) and `.claude/` (Claude / shared tooling) without modifying pinned submodules:

| Family | Entries Linked | Target Source |
|---|---|---|
| **You type (Public)** | `super-board`, `super-collect`, `ui-refine-loop`, `ui-refine-gemini`, `visual`, `git-sync` | `vendor/super-board/skills/*` & `.claude/skills/ui-refine-*` |
| **Board runs (Lanes)** | `super-build` (Gemini Neon), `super-qa`, `super-review`, `pr-security-review` | `.claude/skills/super-build` & `vendor/super-board/skills/*` |
| **Design engine** | `impeccable` (`impeccable detect --json`, `context`, `engine-probe`) | `vendor/impeccable` (`e89e3ada3e875a89ac2c5d33d11e65ebef6fe285`) |
| **Guard hooks (`.claude/hooks/`)** | `guard-worktree-path.py`, `guard-secrets.py`, `guard-key-literals.py`, `guard-delete-outside.py`, `guard-protected-push.py`, `cleanup-wt.py` | `vendor/super-board/hooks/*` |
| **Workflows (`.claude/workflows/`)** | `ui-refine-loop.js`, `super-board-wave.js` | `.claude/workflows/ui-refine-loop.js` & `vendor/super-board/workflows/super-board-wave.js` |
| **Helpers (`.claude/bin/`)** | `super-board-host-neon.sh`, `super-board-skill-map-check.sh`, `super-board-preflight.sh`, `super-board-card.sh`, `super-board-gh-guard.sh`, `super-board-github-read.py`, `super-board-merge-gate.sh`, `super-board-pr-body.sh`, `super-board-skills-ready.py`, `super-board-verification-ready.py`, `super-qa-file-bug.sh`, `super-review-file-refactor.sh`, `super-board-env-check.sh`, `super-board-wave-plan.sh`, `super-board-status.py`, `super-board-stop.sh`, `super-board-merge-policy.py`, `super-board-deps.sh`, `super-board-agents-md.py` | `.claude/bin/` & `vendor/super-board/scripts/*` |

---

## 3. GitHub Actions Workflows Matrix (ChatGPT vs Gemini Neon)

| Workflow File | Audience / Host | Trigger Condition | Capabilities |
|---|---|---|---|
| `.github/workflows/ui-refine-chatgpt.yml` | ChatGPT GitHub Connector | `pull_request` body contains `UI-REFINE-ROUTE:` | Unchanged; 5-viewport × 2-theme comparison + Impeccable detector (`ui-refine-chatgpt-shots-*`) |
| `.github/workflows/ui-refine-gemini.yml` | Gemini Neon (`ui-refine-gemini`) | `pull_request` body contains `UI-REFINE-GEMINI-ROUTE:` OR `workflow_dispatch` (`route`, `scope`) | Validates route/scope (`ui-refine-gemini-verify.cjs`), verifies Skill Map preflight, runs `npm run check:ui-contract`, captures 5-viewport × 2-theme BEFORE/AFTER shots, runs pinned Impeccable detector, uploads `ui-refine-gemini-shots-*` |
| `.github/workflows/ui-refine-install-check.yml` | Shared CI Guard | PR modifying `.claude/`, `.agents/skills/`, `.github/workflows/ui-refine-*`, `vendor/*`, etc. | Verifies submodule SHAs, symlinks, syntax, `refine-setup.sh detect`, Impeccable `engine-probe`, `skill-map-check.sh`, and unit test suites |

---

## 4. Preflight Verification & Starting a Gemini UI Refine Loop

```bash
# 1. Initialize pinned submodules
git submodule update --init --recursive

# 2. Verify full Skill Map + Gemini Neon + Impeccable setup
bash .claude/bin/super-board-skill-map-check.sh

# 3. Validate a target route / scope
node scripts/ui-refine-gemini-verify.cjs --self-test
```

When asking Gemini Neon to visually refine a specific screen on an isolated `refine/<slug>` draft PR:
> *"Run `/ui-refine-gemini` on `#/app/quotations` (or any declared route in `src/App.tsx`)."*
