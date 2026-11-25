# Backup: Legacy ChatGPT / Codex Super Build

Backed up on **2026-11-24** from `hisabiq_ui` `main` (`e42a00a`) when setting up `vendor/super-board` (`d0b7d5a6850614ca809477c1af43d5d7da408726`) and `/super-build` for **Gemini Neon**.

## Files preserved
- `SKILL.md` — previous `.claude/skills/super-build/SKILL.md` (single-issue native Codex `gpt-6.1-sol` / MOD-001 #548 / NestSherERP PG16 builder skill).
- `hisabiq-ui-mod001.json` — previous `.claude/super-board/configs/hisabiq-ui-mod001.json` (Codex host config).

## Restore instructions (if ever needed)
```bash
cp .backup/super-build-chatgpt-codex/SKILL.md .claude/skills/super-build/SKILL.md
cp .backup/super-build-chatgpt-codex/hisabiq-ui-mod001.json .claude/super-board/configs/hisabiq-ui-mod001.json
```
