#!/usr/bin/env bash
# super-board-skill-map-check.sh — fail-closed verification of the complete
# https://erictechpro.github.io/super-board/skill-map installation for HisabIQ (Gemini Neon).
#
# Usage: bash .claude/bin/super-board-skill-map-check.sh [--skip-engine-probe]
set -euo pipefail

SKIP_ENGINE_PROBE=0
for arg in "$@"; do
  case "$arg" in
    --skip-engine-probe) SKIP_ENGINE_PROBE=1 ;;
    *) echo "unknown option: $arg" >&2; exit 64 ;;
  esac
done

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

EXPECTED_SUPER_BOARD="d0b7d5a6850614ca809477c1af43d5d7da408726"
EXPECTED_IMPECCABLE="e89e3ada3e875a89ac2c5d33d11e65ebef6fe285"

actual_sb="$(git rev-parse HEAD:vendor/super-board 2>/dev/null || true)"
actual_imp="$(git rev-parse HEAD:vendor/impeccable 2>/dev/null || true)"
test "$actual_sb" = "$EXPECTED_SUPER_BOARD" || {
  echo "FAIL: vendor/super-board pin mismatch ($actual_sb != $EXPECTED_SUPER_BOARD)" >&2
  exit 1
}
test "$actual_imp" = "$EXPECTED_IMPECCABLE" || {
  echo "FAIL: vendor/impeccable pin mismatch ($actual_imp != $EXPECTED_IMPECCABLE)" >&2
  exit 1
}

test -s vendor/super-board/skills/super-board/SKILL.md || {
  echo "FAIL: vendor/super-board uninitialized. Run: git submodule update --init --recursive" >&2
  exit 1
}
test -s vendor/impeccable/.agents/skills/impeccable/SKILL.md || {
  echo "FAIL: vendor/impeccable uninitialized. Run: git submodule update --init --recursive" >&2
  exit 1
}

host="$("$ROOT/.claude/bin/super-board-host-neon.sh" --config "$ROOT/.claude/super-board/configs/hisabiq-ui-neon.json")"
test "$host" = "gemini-neon" || {
  echo "FAIL: expected gemini-neon host, got '$host'" >&2
  exit 1
}

SKILLS=(
  super-board
  super-collect
  ui-refine-loop
  ui-refine-gemini
  visual
  git-sync
  super-build
  super-qa
  super-review
  pr-security-review
  impeccable
)
for dir in .agents/skills .claude/skills; do
  for skill in "${SKILLS[@]}"; do
    test -s "$dir/$skill/SKILL.md" || {
      echo "FAIL: missing or unreadable $dir/$skill/SKILL.md" >&2
      exit 1
    }
  done
done

HOOKS=(
  guard-worktree-path.py
  guard-secrets.py
  guard-key-literals.py
  guard-delete-outside.py
  guard-protected-push.py
  cleanup-wt.py
)
for hook in "${HOOKS[@]}"; do
  test -e ".claude/hooks/$hook" || {
    echo "FAIL: missing .claude/hooks/$hook" >&2
    exit 1
  }
done
python3 - "${HOOKS[@]}" <<'PY'
import ast, os, sys
for hook in sys.argv[1:]:
    p = os.path.join(".claude/hooks", hook)
    with open(p, "r", encoding="utf-8") as fh:
        ast.parse(fh.read(), filename=p)
PY

WORKFLOWS=(ui-refine-loop.js super-board-wave.js)
for wf in "${WORKFLOWS[@]}"; do
  test -s ".claude/workflows/$wf" || {
    echo "FAIL: missing .claude/workflows/$wf" >&2
    exit 1
  }
done

BINS=(
  super-board-host-neon.sh
  super-board-preflight.sh
  super-board-card.sh
  super-board-gh-guard.sh
  super-board-github-read.py
  super-board-merge-gate.sh
  super-board-pr-body.sh
  super-board-skills-ready.py
  super-board-verification-ready.py
  super-qa-file-bug.sh
  super-review-file-refactor.sh
  super-board-env-check.sh
  super-board-wave-plan.sh
  super-board-status.py
  super-board-stop.sh
  super-board-merge-policy.py
  super-board-deps.sh
  super-board-agents-md.py
)
for bin in "${BINS[@]}"; do
  test -e ".claude/bin/$bin" || {
    echo "FAIL: missing .claude/bin/$bin" >&2
    exit 1
  }
done

detect_json="$(bash .claude/skills/ui-refine-loop/scripts/refine-setup.sh detect)"
printf '%s\n' "$detect_json" | node -e "
const fs = require('node:fs');
const d = JSON.parse(fs.readFileSync(0, 'utf8'));
if (d.critic !== 'impeccable') throw Error('Expected critic=impeccable, got ' + d.critic);
if (!d.impeccable || !d.impeccable.detect || !d.impeccable.context) throw Error('Missing impeccable launcher metadata');
if (Array.isArray(d.warnings) && d.warnings.length > 0) throw Error('Unexpected warnings: ' + d.warnings.join('; '));
"

if [ "$SKIP_ENGINE_PROBE" -eq 0 ]; then
  probe_out="$(sh .agents/skills/impeccable/scripts/impeccable engine-probe)"
  printf '%s\n' "$probe_out" | grep -q '^impeccable-engine ' || {
    echo "FAIL: impeccable engine-probe returned unexpected output: $probe_out" >&2
    exit 1
  }
  echo "skill-map-check: PASS (host=$host, skills=${#SKILLS[@]}, hooks=${#HOOKS[@]}, workflows=${#WORKFLOWS[@]}, critic=impeccable, engine=$probe_out)"
else
  echo "skill-map-check: PASS (host=$host, skills=${#SKILLS[@]}, hooks=${#HOOKS[@]}, workflows=${#WORKFLOWS[@]}, critic=impeccable, engine-probe=skipped)"
fi
