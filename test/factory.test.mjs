import test from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { guardDecision } from '../src/commands/factory.mjs';
import { advanceTo, cli, git, read, repo, runDir, tmpDir, write } from './helpers.mjs';

// ---------- init ----------

test('init is non-destructive: appends to existing AGENTS.md and CLAUDE.md, then is idempotent', async () => {
  const dir = tmpDir();
  write(dir, 'AGENTS.md', '# Our rules\nUse tabs.\n');
  write(dir, 'CLAUDE.md', '# Claude notes\n');
  const first = await cli(dir, ['init']);
  assert.equal(first.code, 0);
  assert.match(first.out, /appended \(2\): AGENTS.md, CLAUDE.md/);
  assert.match(read(dir, 'AGENTS.md'), /^# Our rules\nUse tabs\.\n\n<!-- lockin:start -->/);
  assert.match(read(dir, 'CLAUDE.md'), /@AGENTS\.md/);
  const before = read(dir, 'AGENTS.md');
  const second = await cli(dir, ['init']);
  assert.equal(second.code, 0);
  assert.doesNotMatch(second.out, /created|appended/);
  assert.equal(read(dir, 'AGENTS.md'), before);
  assert.ok(!fs.existsSync(path.join(dir, 'GEMINI.md')));
});

test('init --adapters sets roles; one adapter disables independence explicitly', async () => {
  const dir = tmpDir();
  await cli(dir, ['init', '--adapters', 'codex,claude', '--gemini']);
  const cfg = JSON.parse(read(dir, 'factory/config.json'));
  assert.equal(cfg.roles.builder, 'codex');
  assert.equal(cfg.roles.verifier, 'claude');
  assert.ok(fs.existsSync(path.join(dir, 'GEMINI.md')));
  const solo = tmpDir();
  await cli(solo, ['init', '--adapters', 'claude']);
  assert.equal(JSON.parse(read(solo, 'factory/config.json')).independence, false);
  assert.match((await cli(dir, ['init', '--adapters', 'nope'])).err, /unknown adapter/);
});

test('init --upgrade replaces the vendored tool but keeps user files', async () => {
  const dir = tmpDir();
  await cli(dir, ['init']);
  write(dir, 'factory/tool/src/cli.mjs', '// stale\n');
  write(dir, 'factory/reference/GLOSSARY.md', '# mine\n');
  const kept = await cli(dir, ['init']);
  assert.match(kept.out, /--upgrade/);
  await cli(dir, ['init', '--upgrade']);
  assert.notEqual(read(dir, 'factory/tool/src/cli.mjs'), '// stale\n');
  assert.equal(read(dir, 'factory/reference/GLOSSARY.md'), '# mine\n');
});

test('init rolls back what it created when a write fails', async () => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'factory', 'config.json'), { recursive: true }); // a directory where a file must go
  write(dir, 'CLAUDE.md', 'keep me\n');
  const r = await cli(dir, ['init']);
  assert.equal(r.code, 1);
  assert.match(r.err, /rolled back/);
  assert.ok(!fs.existsSync(path.join(dir, 'AGENTS.md')));
  assert.equal(read(dir, 'CLAUDE.md'), 'keep me\n');
});

test('the vendored CLI runs standalone from the target repo', async () => {
  const dir = await repo();
  const { execFileSync } = await import('node:child_process');
  const out = execFileSync(process.execPath, ['factory/lockin.mjs', 'check'], { cwd: dir }).toString();
  assert.match(out, /4\/4 checks passed/);
});

// ---------- context ----------

test('context loads only the declared inputs and enforces the byte budget', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '02-spec');
  write(dir, 'src/secret-unrelated.js', 'should never be in context');
  const r = await cli(dir, ['context']);
  assert.equal(r.code, 0);
  assert.match(r.out, /===== factory\/stages\/02-spec\/CONTEXT\.md =====/);
  assert.match(r.out, new RegExp(`===== ${rd.replace(/\\/g, '/')}/01-grill/grill.md =====`));
  assert.doesNotMatch(r.out, /secret-unrelated/);
  assert.match(r.err, /bytes, ~\d+ tokens \(estimate/);
  const cfg = JSON.parse(read(dir, 'factory/config.json'));
  cfg.budgets.contextBytes = 200;
  write(dir, 'factory/config.json', JSON.stringify(cfg));
  const over = await cli(dir, ['context']);
  assert.equal(over.code, 1);
  assert.match(over.err, /over the 200-byte budget/);
});

// ---------- check / learn ----------

test('learn creates a failing stub; self-test demands fail-on-bad and pass-on-good', async () => {
  const dir = await repo();
  assert.equal((await cli(dir, ['learn', 'no-console-log', '--why', 'agents left console.log in src'])).code, 0);
  const stub = await cli(dir, ['check', '--self-test']);
  assert.equal(stub.code, 1);
  assert.match(stub.out, /still a stub/);

  // A "check" that catches nothing must not count as a lesson.
  write(dir, 'factory/checks/no-console-log.mjs', `export const id='no-console-log';
export const run = () => ({ ok: true });
export const examples = { fail: { files: { 'a.js': 'console.log(1)' } }, pass: { files: { 'a.js': '1' } } };`);
  assert.match((await cli(dir, ['check', '--self-test'])).out, /passed on examples\.fail/);

  write(dir, 'factory/checks/no-console-log.mjs', `import fs from 'node:fs'; import path from 'node:path';
export const id='no-console-log';
export function run(root) { const f = path.join(root, 'a.js'); const bad = fs.existsSync(f) && fs.readFileSync(f,'utf8').includes('console.log'); return { ok: !bad, message: bad ? 'console.log in a.js' : 'clean' }; }
export const examples = { fail: { files: { 'a.js': 'console.log(1)' } }, pass: { files: { 'a.js': '1' } } };`);
  const good = await cli(dir, ['check', '--self-test', '--json']);
  assert.equal(good.code, 0, good.out);
  assert.equal(JSON.parse(good.out).results.find((r) => r.id === 'no-console-log').selfTest.ok, true);
  assert.match((await cli(dir, ['learn', 'no-console-log', '--why', 'x'])).err, /already exists/);
  assert.match((await cli(dir, ['learn', 'Bad Id', '--why', 'x'])).err, /kebab-case/);
});

test('07-retro: corrections must map to a real, self-tested check; prose is capped', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '07-retro');
  const retro = (body) => write(dir, `${rd}/07-retro/retro.md`, `# Retro\n## Corrections\n${body}\n`);
  retro('- agent skipped RED');
  assert.match((await cli(dir, ['gate'])).err, /must end in "check: <id>" or "prose:/);
  retro('- left focused tests -> check: no-only-tests');
  assert.match((await cli(dir, ['gate'])).err, /no such check/);
  fs.copyFileSync(path.join(dir, 'factory/checks/_example-no-only-tests.mjs'), path.join(dir, 'factory/checks/no-only-tests.mjs'));
  retro('- naming needs taste -> prose: judgment call\n- tone was off -> prose: judgment call');
  assert.match((await cli(dir, ['gate'])).err, /prose-only lessons > maxProseLessonsPerRun/);
  retro('- left focused tests -> check: no-only-tests\n- naming needs taste -> prose: judgment call');
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 0, g.err);
  assert.match(g.out, /complete/);
});

// ---------- hooks + guard ----------

test('guard blocks approvals, hook bypass, force push, and edits to evidence and config', () => {
  const bash = (command) => guardDecision({ tool_name: 'Bash', tool_input: { command } }).block;
  const edit = (file_path) => guardDecision({ tool_name: 'Edit', tool_input: { file_path } }).block;
  assert.ok(bash('node factory/lockin.mjs approve'));
  assert.ok(bash('LOCKIN_APPROVE_NONINTERACTIVE=1 node factory/lockin.mjs approve'));
  assert.ok(bash('git commit --no-verify -m x'));
  assert.ok(bash('git push --force origin main'));
  assert.ok(bash('git push -f'));
  assert.ok(!bash('git push --force-with-lease origin feat'));
  assert.ok(bash('echo {} >> factory/runs/001-x/ledger.ndjson'));
  assert.ok(bash("sed -i 's/a/b/' factory/config.json"));
  assert.ok(!bash('node factory/lockin.mjs gate'));
  assert.ok(!bash('cat factory/runs/001-x/ledger.ndjson'));
  assert.ok(edit('C:\\repo\\factory\\runs\\001-x\\ledger.ndjson'));
  assert.ok(edit('/repo/factory/config.json'));
  assert.ok(edit('/repo/factory/tool/src/lib/gates.mjs'));
  assert.ok(edit('/repo/.claude/settings.json'));
  assert.ok(!edit('/repo/factory/runs/001-x/04-build/notes.md'));
  assert.ok(!edit('/repo/src/app.ts'));
});

test('guard command speaks the Claude Code hook protocol (exit 2 + reason)', async () => {
  const dir = tmpDir();
  const blocked = await cli(dir, ['guard'], { stdin: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git commit --no-verify' } }) });
  assert.equal(blocked.code, 2);
  assert.match(blocked.err, /never bypass git hooks/);
  assert.equal((await cli(dir, ['guard'], { stdin: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }) })).code, 0);
  assert.equal((await cli(dir, ['guard'], { stdin: 'not json' })).code, 0);
});

test('hooks install: git pre-commit and merged, idempotent Claude settings', async () => {
  const dir = await repo();
  write(dir, '.claude/settings.json', JSON.stringify({ permissions: { allow: ['Bash(ls)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo bye' }] }] } }));
  assert.equal((await cli(dir, ['hooks', 'install'])).code, 0);
  await cli(dir, ['hooks', 'install']);
  const s = JSON.parse(read(dir, '.claude/settings.json'));
  assert.deepEqual(s.permissions, { allow: ['Bash(ls)'] });
  assert.equal(s.hooks.Stop.length, 1);
  assert.equal(s.hooks.PreToolUse.length, 1);
  assert.equal(s.hooks.SessionStart.length, 1);
  assert.match(read(dir, '.git/hooks/pre-commit'), /lockin\.mjs check/);

  // The pre-commit hook really blocks a commit while a check fails.
  await cli(dir, ['learn', 'pending', '--why', 'x']);
  write(dir, 'x.txt', 'x');
  git(dir, 'add', '-A');
  assert.throws(() => git(dir, 'commit', '-q', '-m', 'x'));
  fs.rmSync(path.join(dir, 'factory/checks/pending.mjs'));
  git(dir, 'add', '-A');
  assert.doesNotThrow(() => git(dir, 'commit', '-q', '-m', 'x'));
});

test('hooks install refuses to clobber a foreign pre-commit hook', async () => {
  const dir = await repo();
  write(dir, '.git/hooks/pre-commit', '#!/bin/sh\nnpm run lint\n');
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /left as is\. Add this/);
  assert.equal(read(dir, '.git/hooks/pre-commit'), '#!/bin/sh\nnpm run lint\n');
});

// ---------- status / cli ----------

test('status --brief works with and without a run (SessionStart hook)', async () => {
  const dir = await repo();
  assert.match((await cli(dir, ['status', '--brief'])).out, /no active run/);
  await cli(dir, ['new', 'x']);
  assert.match((await cli(dir, ['status', '--brief'])).out, /at 01-grill \(1\/7\)/);
  assert.match((await cli(tmpDir(), ['status'])).err, /no factory found/);
  const silent = await cli(tmpDir(), ['status', '--brief']);
  assert.deepEqual([silent.code, silent.out, silent.err], [0, '', '']);
});

test('cli: help, version, unknown command', async () => {
  const dir = tmpDir();
  assert.match((await cli(dir, ['--help'])).out, /verifiable software factory/);
  assert.equal((await cli(dir, ['--version'])).out, '0.1.0');
  assert.equal((await cli(dir, ['nope'])).code, 1);
  assert.ok(runDir);
});

test('guard covers PowerShell, short flags, mixed case, and Windows paths', () => {
  const ps = (command) => guardDecision({ tool_name: 'PowerShell', tool_input: { command } }).block;
  const bash = (command) => guardDecision({ tool_name: 'Bash', tool_input: { command } }).block;
  const edit = (file_path) => guardDecision({ tool_name: 'Write', tool_input: { file_path } }).block;
  assert.ok(ps('Set-Content Factory/Config.json "{}"'));
  assert.ok(ps('Add-Content factory/runs/001-x/ledger.ndjson "{}"'));
  assert.ok(ps('$env:LOCKIN_APPROVE_NONINTERACTIVE=1; node factory/lockin.mjs approve'));
  assert.ok(bash('git commit -n -m x'));
  assert.ok(bash('git commit -am x -n'));
  assert.ok(bash('git -c core.hooksPath=/dev/null commit -m x'));
  assert.ok(bash('GIT COMMIT --NO-VERIFY'));
  assert.ok(!bash('git commit --amend -m x'));
  assert.ok(!ps('Get-Content factory/config.json'));
  assert.ok(edit('C:/Repo/FACTORY/Config.json'));
  assert.ok(edit('C:/repo/factory/runs/CURRENT'));
  assert.ok(edit('C:/repo/.git/hooks/pre-commit'));
  assert.ok(edit('C:/repo/.claude/settings.local.json'));
});

test('hooks install writes exec-form hooks that block on failure', async () => {
  const dir = await repo();
  assert.equal((await cli(dir, ['hooks', 'install', '--claude'])).code, 0);
  const s = JSON.parse(read(dir, '.claude/settings.json'));
  const pre = s.hooks.PreToolUse[0];
  assert.equal(pre.matcher, 'Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit|Read|Grep|Glob');
  assert.equal(pre.hooks[0].command, 'node');
  assert.deepEqual(pre.hooks[0].args, ['${CLAUDE_PROJECT_DIR}/factory/lockin.mjs', 'guard']);
  assert.equal(pre.hooks[0].onFailure, 'block');
  assert.equal(s.hooks.SessionStart[0].hooks[0].command, 'node');
});

test('init --ci adds a workflow that runs the checks; without it, no workflow', async () => {
  const a = tmpDir();
  assert.equal((await cli(a, ['init', '--ci'])).code, 0);
  assert.match(read(a, '.github/workflows/lockin.yml'), /node factory\/lockin\.mjs check/);
  const b = tmpDir();
  assert.equal((await cli(b, ['init'])).code, 0);
  assert.ok(!fs.existsSync(path.join(b, '.github/workflows/lockin.yml')));
});

test('the vendored copy refuses init with a pointer to the package (it carries no templates)', async () => {
  const dir = await repo();
  const r = spawnSync(process.execPath, ['factory/lockin.mjs', 'init', '--ci'], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /runs from the lockin package/);
  assert.doesNotMatch(r.stderr, /unexpected error/);
});
