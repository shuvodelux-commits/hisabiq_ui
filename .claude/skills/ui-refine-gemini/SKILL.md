---
name: ui-refine-gemini
description: Gemini Neon /ui-refine-loop — runs bounded Impeccable check -> fix rounds using true isolated Gemini subagents (Design Reviewer, Detector + Audit Auditor, Checker, Fixer, Finish Reviewer), Playwright desktop/mobile light/dark screenshots, and opens a Draft PR that automatically triggers ui-refine-gemini.yml. Standalone only; never merges or deploys.
---
# HisabIQ UI: Gemini Neon `/ui-refine-gemini`

**Explicit Gemini Neon runner** alongside upstream `.claude/skills/ui-refine-loop/SKILL.md` (which remains untouched for Claude Workflow / Codex hosts) and `.github/skills/github-only-ui-refine/SKILL.md` (ChatGPT GitHub connector).

> Reuses pinned `vendor/impeccable` (`e89e3ada3e875a89ac2c5d33d11e65ebef6fe285`), pinned `vendor/super-board` (`d0b7d5a6850614ca809477c1af43d5d7da408726`), `.claude/ui-refine.config.json`, `docs/design/taste.md`, and the canonical reference briefs in `.claude/skills/ui-refine-loop/references/`.

## Mandatory governance (fail closed)

1. Read first: `AGENTS.md`, `DESIGN.md`, `docs/design/taste.md`, `docs/ui/HISABIQ-DESIGN-GUIDE.md`, `docs/ui/UI-REFINEMENT-RULES.md`, `docs/ui/transaction-cart-design-contract.md`, `docs/ui/ui-refine-loop.md`, plus the exact target route/component source and Playwright tests.
2. **Preserve existing HisabIQ UI contracts:** 36px `--erp-control-height`, 48px reserved exclusively for `data-erp-workflow-action="complete"`, Products table typography (`13px`/`12px`/`11px`), searchable `role="combobox"` product pickers, no `font-mono` on numeric amounts, EN + clean concise Bangla helper copy.
3. **Strict UI-only boundary:** never change accounting, stock ledger, auth, tenant isolation, storage, backend `worker/` code, or persistence semantics under a polish task; never unpin submodules; never fabricate screenshots or `/40` scores; **Draft PR only** (`refine/<slug>`), never merge or deploy.

## 1. Preflight & setup

1. Initialize submodules and validate the Skill Map + Impeccable engine:
   ```bash
   git submodule update --init --recursive
   bash .claude/bin/super-board-skill-map-check.sh
   bash .claude/skills/ui-refine-loop/scripts/refine-setup.sh detect
   ```
   Confirm `"critic": "impeccable"` (non-null `impeccable.detect` & `impeccable.context`) and empty `warnings`. Fail closed if Impeccable or Playwright is unavailable rather than inventing silent rubric scores.
2. Validate the requested route & source scope against `src/App.tsx`:
   ```bash
   node scripts/ui-refine-gemini-verify.cjs --self-test
   ```
3. Run up to 10 concise interview questions using `.claude/skills/ui-refine-loop/references/grill.md` only for unresolved direction/taste choices (`"you pick"` / `"same look, cleaner"` accepted).
4. Start isolated worktree `refine/<slug>` from `main` via:
   ```bash
   bash .claude/skills/ui-refine-loop/scripts/refine-setup.sh up --slug <slug>
   ```
   Run Impeccable context once (`cd <wt> && .agents/skills/impeccable/scripts/impeccable context --target <scope>`) and capture **Round-0 (C0)** shots (`light` & `dark`, `1440x900` & `390x844`, plus section crops and interactive states when relevant):
   ```bash
   cd <wt> && node .claude/skills/ui-refine-loop/scripts/shoot.mjs \
     --base <baseUrl> --route <route> --out <run>/shots --label round-0
   ```
   Also run the pinned machine detector baseline:
   ```bash
   sh .agents/skills/impeccable/scripts/impeccable detect --json <scope> > <run>/detect-round-0.json || true
   ```

## 2. True isolated multi-agent rounds (`C1`..`C3` + closing `C4`)

Because Gemini Neon exposes `invoke_subagent` (without relying on Claude's `Workflow` host function), enforce strict context isolation per round:

1. **Parallel check (`C<n>`):** Spawn **two separate fresh `research` subagents (`Model: "inherit"`)** concurrently — neither sees the other or previous fixer intent:
   - **Design Reviewer (`research`):** Read actual PNG pixels via `view_file` (C0 vs current `round-<n-1>` & `cmp-*` sheets across desktop/mobile and light/dark), follow `.claude/skills/ui-refine-loop/references/checker-brief.md` Assessment A, score `designTotal /20` across specificity, hierarchy, typography, color, and composition. Never guess scores for unviewed screenshots.
   - **Detector & Implementation Auditor (`research`):** Read real `detect-round-<n-1>.json` output plus `<scope>` source & check results; score `auditTotal /20` across accessibility, performance, responsive, theming, and integrity.
2. **Checker merge:** Combine Design Reviewer + Auditor outputs into ≤ 8 ranked typed problems (`P0`–`P3`) with stable IDs and `better | same | worse` vs C0 per `.claude/skills/ui-refine-loop/references/ledger.md`.
3. **Fix round (`self` subagent):** Spawn a **fresh** fixer subagent (`TypeName: "self"`, `Model: "inherit"`). It reads ONLY the ranked problem list + `.claude/skills/ui-refine-loop/references/fixer-brief.md` + `routing.md`, chains matching Impeccable verbs (`polish` last), runs every check command (`npx tsc --noEmit`, `npm run lint`, `npm run check:ui-contract`, `CI=1 npm test`, `npm run build` + target Playwright check), **reverts if any check fails**, lands one coherent commit, captures updated shots (`--compare round-0`), and refreshes `detect-round-<n>.json`.
4. **Stop rules:** Stop at earliest of:
   - 3 fix rounds completed (`C1`–`C3`), always followed by closing check **`C4`** (read-only);
   - 2 consecutive checks with 0 actionable `P0`/`P1` problems;
   - 2 consecutive fix rounds reverted;
   - Any essential Playwright/detector/build prerequisite fails.

## 3. Fresh Finish Review & Draft PR (triggers `ui-refine-gemini.yml`)

1. Spawn a **fresh** `research` **Finish Reviewer** subagent (`.claude/skills/ui-refine-loop/references/finish-reviewer-brief.md`) comparing `round-0` vs final PNGs pixel-by-pixel to grade every claimed fix `fixed | partial | not-fixed` and list up to 3 regressions.
2. Run `bash .claude/skills/ui-refine-loop/scripts/refine-setup.sh down --run <run>` and `bash .claude/skills/ui-refine-loop/scripts/pr-shots.sh --worktree <wt> --run <run> --slug <slug> --final <finalLabel>` to commit only reviewed `before-*` / `after-*` screenshots + `ledger.md` under `docs/ui-refine/<slug>/`.
3. Push **only** `refine/<slug>` (`git -C <wt> push -u origin refine/<slug>`) and open a **Draft PR** against `main` (`gh pr create --draft`).
4. Include these exact unformatted markers on separate lines in the PR body so `.github/workflows/ui-refine-gemini.yml` automatically captures GitHub-hosted 5-viewport × 2-theme comparison artifacts (`ui-refine-chatgpt-shots` compatible manifest + `compare.html`), runs `npm run check:ui-contract`, and runs the pinned Impeccable source detector:
   ```text
   UI-REFINE-GEMINI-ROUTE: #/app/quotations
   UI-REFINE-SCOPE: src/integration/ConnectedQuotationsWorkspace.tsx
   ```
   Wait for owner review and explicit merge approval. Never merge or deploy.
