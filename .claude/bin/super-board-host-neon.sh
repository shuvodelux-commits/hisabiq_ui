#!/usr/bin/env bash
# super-board-host-neon.sh — detect Gemini Neon (Antigravity) host cleanly without
# modifying the pinned vendor/super-board submodule (d0b7d5a6850614ca809477c1af43d5d7da408726).
#
# Usage: super-board-host-neon.sh [--config <config.json>]
#   prints: gemini-neon | claude | codex | opencode
#   exit 0 on match · exit 64 invalid override/config · exit 65 unknown host (fail closed)
set -euo pipefail

config=
case "${1:-}" in
  --config) config=${2:-} ;;
  '') ;;
  *) echo "usage: super-board-host-neon.sh [--config <config.json>]" >&2; exit 64 ;;
esac

if [ "${SUPER_BOARD_HOST:-}" = "gemini-neon" ]; then
  echo "gemini-neon"
  exit 0
fi

# Detect Antigravity / Gemini Neon VM environment signals
if [ -n "${GEMINI_NEON:-}" ] || [ -n "${ANTIGRAVITY_CONVERSATION_ID:-}" ] || [ -d "/opt/antigravity" ]; then
  if [ -z "${SUPER_BOARD_HOST:-}" ]; then
    echo "gemini-neon"
    exit 0
  fi
fi

# Fall back to config host if explicitly set to gemini-neon
if [ -n "$config" ] && [ -f "$config" ]; then
  saved=$(jq -r '.host // empty' "$config" 2>/dev/null || true)
  if [ "$saved" = "gemini-neon" ]; then
    echo "gemini-neon"
    exit 0
  fi
fi

# Delegate claude / codex / opencode detection to pinned vendor script
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
VENDOR_HOST="$HERE/../../vendor/super-board/scripts/super-board-host.sh"
if [ -x "$VENDOR_HOST" ]; then
  if [ -n "$config" ]; then
    exec "$VENDOR_HOST" --config "$config"
  else
    exec "$VENDOR_HOST"
  fi
fi

echo "super-board-host-neon.sh: unknown agent host and vendor/super-board is uninitialized. Run: git submodule update --init -- vendor/super-board" >&2
exit 65
