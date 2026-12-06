import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EXPECTED_SUPER_BOARD_SHA = 'd0b7d5a6850614ca809477c1af43d5d7da408726';
const EXPECTED_IMPECCABLE_SHA = 'e89e3ada3e875a89ac2c5d33d11e65ebef6fe285';

function readText(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), 'utf8');
}

function submodulesInitialized(): boolean {
  return (
    existsSync(resolve(ROOT, 'vendor/super-board/skills/super-board/SKILL.md')) &&
    existsSync(resolve(ROOT, 'vendor/impeccable/.agents/skills/impeccable/SKILL.md'))
  );
}

test('Pinned vendor/super-board and vendor/impeccable submodule commits are exact and unmutated', () => {
  const tree = execFileSync('git', ['ls-tree', 'HEAD', 'vendor/super-board', 'vendor/impeccable'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.match(tree, new RegExp(`^160000 commit ${EXPECTED_SUPER_BOARD_SHA}\\s+vendor/super-board`, 'm'));
  assert.match(tree, new RegExp(`^160000 commit ${EXPECTED_IMPECCABLE_SHA}\\s+vendor/impeccable`, 'm'));
});

test('Full Super Board Skill Map skills, hooks, workflows, and scripts are linked cleanly in .agents and .claude', () => {
  const vendorSkills = [
    'super-board',
    'super-collect',
    'visual',
    'git-sync',
    'super-qa',
    'super-review',
    'pr-security-review',
  ] as const;
  const hooks = [
    'guard-worktree-path.py',
    'guard-secrets.py',
    'guard-key-literals.py',
    'guard-delete-outside.py',
    'guard-protected-push.py',
    'cleanup-wt.py',
  ] as const;
  const vendorBins = [
    'super-board-github-read.py',
    'super-board-skills-ready.py',
    'super-board-gh-guard.sh',
    'super-board-card.sh',
    'super-board-pr-body.sh',
    'super-board-merge-gate.sh',
    'super-board-verification-ready.py',
    'super-qa-file-bug.sh',
    'super-review-file-refactor.sh',
    'super-board-env-check.sh',
    'super-board-wave-plan.sh',
    'super-board-status.py',
    'super-board-stop.sh',
    'super-board-merge-policy.py',
    'super-board-deps.sh',
    'super-board-agents-md.py',
  ] as const;

  const initialized = submodulesInitialized();

  for (const skill of vendorSkills) {
    for (const hostDir of ['.agents/skills', '.claude/skills'] as const) {
      const linkPath = resolve(ROOT, hostDir, skill);
      assert.ok(lstatSync(linkPath).isSymbolicLink(), `${hostDir}/${skill} must be a symlink`);
      assert.equal(readlinkSync(linkPath), `../../vendor/super-board/skills/${skill}`);
      if (initialized) {
        assert.equal(realpathSync(linkPath), resolve(ROOT, 'vendor/super-board/skills', skill));
        assert.ok(existsSync(resolve(linkPath, 'SKILL.md')), `${hostDir}/${skill}/SKILL.md must exist`);
      }
    }
  }

  for (const [hostDir, expectedTarget] of [
    ['.agents/skills/impeccable', '../../vendor/impeccable/.agents/skills/impeccable'],
    ['.claude/skills/impeccable', '../../vendor/impeccable/.claude/skills/impeccable'],
    ['.agents/skills/super-build', '../../.claude/skills/super-build'],
    ['.agents/skills/ui-refine-loop', '../../.claude/skills/ui-refine-loop'],
    ['.agents/skills/ui-refine-gemini', '../../.claude/skills/ui-refine-gemini'],
  ] as const) {
    const linkPath = resolve(ROOT, hostDir);
    assert.ok(lstatSync(linkPath).isSymbolicLink(), `${hostDir} must be a symlink`);
    assert.equal(readlinkSync(linkPath), expectedTarget);
    if (initialized || !expectedTarget.includes('vendor/')) {
      assert.ok(existsSync(resolve(linkPath, 'SKILL.md')), `${hostDir}/SKILL.md must be readable`);
    }
  }

  // Workflows (Claude/shared upstream ui-refine-loop.js + Super Board super-board-wave.js)
  assert.ok(existsSync(resolve(ROOT, '.claude/workflows/ui-refine-loop.js')));
  const waveWf = resolve(ROOT, '.claude/workflows/super-board-wave.js');
  assert.ok(lstatSync(waveWf).isSymbolicLink());
  assert.equal(readlinkSync(waveWf), '../../vendor/super-board/workflows/super-board-wave.js');
  if (initialized) {
    assert.equal(realpathSync(waveWf), resolve(ROOT, 'vendor/super-board/workflows/super-board-wave.js'));
  }

  // All 6 guard hooks
  for (const hook of hooks) {
    const hookLink = resolve(ROOT, '.claude/hooks', hook);
    assert.ok(lstatSync(hookLink).isSymbolicLink(), `.claude/hooks/${hook} must be a symlink`);
    assert.equal(readlinkSync(hookLink), `../../vendor/super-board/hooks/${hook}`);
    if (initialized) {
      assert.equal(realpathSync(hookLink), resolve(ROOT, 'vendor/super-board/hooks', hook));
    }
  }

  // Full bin scripts + Gemini Neon helpers
  for (const bin of vendorBins) {
    const binLink = resolve(ROOT, '.claude/bin', bin);
    assert.ok(lstatSync(binLink).isSymbolicLink(), `.claude/bin/${bin} must be a symlink`);
    assert.equal(readlinkSync(binLink), `../../vendor/super-board/scripts/${bin}`);
    if (initialized) {
      assert.equal(realpathSync(binLink), resolve(ROOT, 'vendor/super-board/scripts', bin));
    }
  }
  assert.ok(existsSync(resolve(ROOT, '.claude/bin/super-board-host-neon.sh')));
  assert.ok(existsSync(resolve(ROOT, '.claude/bin/super-board-skill-map-check.sh')));
});

test('Gemini Neon ui-refine-gemini skill, workflow, parser, and config satisfy isolation & safety invariants', () => {
  const skill = readText('.claude/skills/ui-refine-gemini/SKILL.md');
  assert.match(skill, /name:\s*ui-refine-gemini/);
  assert.match(skill, /invoke_subagent/);
  assert.match(skill, /UI-REFINE-GEMINI-ROUTE:/);
  assert.match(skill, /Draft PR/i);
  assert.match(skill, /never merge or deploy/i);
  assert.match(skill, /vendor\/impeccable/);

  const wf = readText('.github/workflows/ui-refine-gemini.yml');
  assert.match(wf, /contents:\s*read/);
  assert.match(wf, /UI-REFINE-GEMINI-ROUTE:/);
  assert.match(wf, /workflow_dispatch:/);
  assert.match(wf, /scripts\/ui-refine-gemini-verify\.cjs/);
  assert.match(wf, /scripts\/ui-refine-chatgpt-shots\.cjs/);
  assert.match(wf, /check:ui-contract/);
  assert.match(wf, /impeccable.*detect --json/s);
  assert.doesNotMatch(wf, /pull_request_target|OPENAI_API_KEY/);

  const cfg = JSON.parse(readText('.claude/super-board/configs/hisabiq-ui-neon.json'));
  assert.equal(cfg.host, 'gemini-neon');
  assert.equal(cfg.max_workers, 1);
  assert.equal(cfg.human_approves_merge, true);
  assert.equal(cfg.refine?.runner, 'gemini-neon-subagents');
  assert.equal(cfg.refine?.workflow, '.github/workflows/ui-refine-gemini.yml');
  assert.equal(cfg.refine?.pr_route_marker, 'UI-REFINE-GEMINI-ROUTE');
  assert.equal(cfg.skill_map?.url, 'https://erictechpro.github.io/super-board/skill-map');
  assert.equal(cfg.skill_map?.super_board_pin, EXPECTED_SUPER_BOARD_SHA);
  assert.equal(cfg.skill_map?.impeccable_pin, EXPECTED_IMPECCABLE_SHA);
  assert.ok(cfg.skill_map?.you_type.includes('ui-refine-gemini'));
  assert.equal(cfg.skill_map?.hooks?.length, 6);

  const verifyCheck = spawnSync('node', [resolve(ROOT, 'scripts/ui-refine-gemini-verify.cjs'), '--self-test'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(verifyCheck.status, 0, verifyCheck.stderr);

  const bashSyntax = spawnSync('bash', ['-n', resolve(ROOT, '.claude/bin/super-board-skill-map-check.sh')], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(bashSyntax.status, 0, bashSyntax.stderr);
});

test('Full super-board-skill-map-check.sh preflight passes when submodules are initialized', () => {
  if (!submodulesInitialized()) return;
  const res = spawnSync(
    'bash',
    [resolve(ROOT, '.claude/bin/super-board-skill-map-check.sh'), '--skip-engine-probe'],
    {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, SUPER_BOARD_HOST: 'gemini-neon' },
    },
  );
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /skill-map-check: PASS/);
});
