import assert from 'node:assert/strict';
import { readFileSync, readlinkSync, lstatSync, realpathSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = (path: string) => readFileSync(resolve(root, path), 'utf8');
const expectedSubmoduleSha = 'd0b7d5a6850614ca809477c1af43d5d7da408726';

test('Gemini Neon super-build skill is installed and aliased from .agents/skills/super-build', () => {
  const skill = source('.claude/skills/super-build/SKILL.md');
  assert.match(skill, /Gemini Neon Super Build/);
  assert.match(skill, new RegExp(expectedSubmoduleSha));
  assert.match(skill, /hisabiq-ui-neon\.json/);
  assert.match(skill, /super-board-host-neon\.sh/);
  assert.match(skill, /draft PR/i);
  assert.match(skill, /No merge/i);
  assert.match(skill, /TDD|RED → GREEN/i);
  assert.match(skill, /Blocked/);
  const alias = resolve(root, '.agents/skills/super-build');
  assert.ok(lstatSync(alias).isSymbolicLink());
  assert.equal(realpathSync(alias), resolve(root, '.claude/skills/super-build'));
});

test('Legacy ChatGPT/Codex super-build skill and config are backed up in .backup/super-build-chatgpt-codex', () => {
  assert.equal(existsSync(resolve(root, '.backup/super-build-chatgpt-codex/SKILL.md')), true);
  assert.equal(existsSync(resolve(root, '.backup/super-build-chatgpt-codex/hisabiq-ui-mod001.json')), true);
  assert.equal(existsSync(resolve(root, '.backup/super-build-chatgpt-codex/README.md')), true);
  const backupSkill = source('.backup/super-build-chatgpt-codex/SKILL.md');
  assert.match(backupSkill, /gpt-6\.1-sol/);
});

test('Pinned vendor/super-board skills are linked into .agents/skills for Gemini Neon', () => {
  const tree = execFileSync('git', ['ls-tree', 'HEAD', 'vendor/super-board'], { cwd: root, encoding: 'utf8' });
  assert.match(tree, new RegExp(`^160000 commit ${expectedSubmoduleSha}\\s+vendor/super-board`, 'm'));
  const initialized = existsSync(resolve(root, 'vendor/super-board/skills/super-board/SKILL.md'));
  for (const name of ['super-board', 'super-qa', 'super-review'] as const) {
    const link = resolve(root, '.agents/skills', name);
    assert.ok(lstatSync(link).isSymbolicLink(), name);
    assert.equal(readlinkSync(link), `../../vendor/super-board/skills/${name}`);
    if (initialized) {
      assert.equal(realpathSync(link), resolve(root, 'vendor/super-board/skills', name), name);
    }
  }
});

test('Gemini Neon super-board config is single-worker, human-merge-only, and pinned', () => {
  const config = JSON.parse(source('.claude/super-board/configs/hisabiq-ui-neon.json'));
  assert.equal(config.host, 'gemini-neon');
  assert.equal(config.worker_backend, 'neon-in-session');
  assert.equal(config.super_board_pin, expectedSubmoduleSha);
  assert.equal(config.max_workers, 1);
  assert.equal(config.human_approves_merge, true);
  assert.equal(config.merge_policy.default, 'human');
  assert.equal(config.merge_policy.allow_auto_on_production, false);
  assert.ok(config.verify_commands.some((cmd: string) => /check:ui-contract/.test(cmd)));
  assert.ok(config.verify_commands.some((cmd: string) => /npm test/.test(cmd)));
  assert.ok(config.verify_commands.some((cmd: string) => /tsc --noEmit/.test(cmd)));
  assert.ok(config.verify_commands.every((cmd: string) => !/\bclaude\b|\bdeploy\b|\bmerge\b/i.test(cmd)));
});

test('super-board-host-neon.sh resolves gemini-neon cleanly and rejects invalid usage', () => {
  const script = resolve(root, '.claude/bin/super-board-host-neon.sh');
  const configPath = resolve(root, '.claude/super-board/configs/hisabiq-ui-neon.json');
  const ok = spawnSync(script, ['--config', configPath], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, SUPER_BOARD_HOST: 'gemini-neon' },
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), 'gemini-neon');

  const badArg = spawnSync(script, ['--bogus'], { cwd: root, encoding: 'utf8' });
  assert.equal(badArg.status, 64);
});
