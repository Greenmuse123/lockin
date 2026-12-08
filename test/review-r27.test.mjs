// Regression tests for the twenty-seventh independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardDecision, runsLockinCheck } from '../src/commands/factory.mjs';
import { runArgv } from '../src/lib/exec.mjs';
import { cli, repo, tmpDir, write } from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const WIN = process.platform === 'win32';
const check = 'exec node factory/lockin.mjs check --staged';

test('R27-1: a nested -WorkingDirectory checks both the native and the PowerShell reading of `..`', { skip: WIN && 'Windows applies `..` lexically' }, () => {
  const base = tmpDir();
  const work = path.join(base, 'work');
  fs.mkdirSync(path.join(work, 'vault'), { recursive: true });
  fs.mkdirSync(path.join(base, 'releases', 'v1'), { recursive: true });
  fs.mkdirSync(path.join(base, 'releases', 'vault'));
  fs.symlinkSync(path.join(base, 'releases', 'v1'), path.join(work, 'current'));
  const ps = (holdout, command) => guardDecision({ tool_name: 'PowerShell', tool_input: { command } }, { holdout: [holdout], cwd: work }).block;
  const cmd = "pwsh -WorkingDirectory current -Command 'Get-Item ../vault/input'";
  assert.equal(ps(path.join(work, 'vault'), cmd), true, 'a cmdlet: work/vault');
  assert.equal(ps(path.join(base, 'releases', 'vault'), cmd), true, 'a native program: releases/vault');
  assert.equal(ps(path.join(base, 'elsewhere'), cmd), false);
});

test('R27-2: an outer redirection never takes the place of a nested option value', () => {
  const base = tmpDir();
  write(base, 'src/lib/x.mjs', '');
  write(base, 'lib/y.mjs', '');
  const holdout = [path.join(base, 'src', 'lib')];
  const ps = (command) => guardDecision({ tool_name: 'PowerShell', tool_input: { command } }, { holdout, cwd: base }).block;
  assert.equal(ps("pwsh -WorkingDirectory > log.txt src -Command 'Get-Item lib'"), true);
  assert.equal(ps("pwsh -ExecutionPolicy 2> log.txt Bypass -Command 'Get-Item src/lib'"), true, 'any valued option');
  const sh = (command) => guardDecision({ tool_name: 'Bash', tool_input: { command } }, { holdout, cwd: base }).block;
  assert.equal(sh("bash -o > log.txt pipefail -c 'ls src/lib'"), true);
  assert.equal(sh("bash --rcfile > log.txt /dev/null -c 'ls src/lib'"), true);
  assert.equal(sh("bash -o > log.txt pipefail -c 'ls lib'"), false);
});

test('R27-3: zsh chdir before the check makes a hook unverified, in install and doctor', async () => {
  assert.equal(runsLockinCheck(`#!/bin/zsh\nchdir packages/web\n${check}\n`), false);
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, `#!/bin/zsh\nchdir packages/web && npm run build\n${check}\n`);
  fs.chmodSync(file, 0o755);
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(your own hook; unverified/);
});

test('R27-4: a factory below the repository top is never certified by the stock hook', async () => {
  const dir = await repo();
  const web = path.join(dir, 'packages', 'web');
  fs.mkdirSync(web, { recursive: true });
  assert.equal((await cli(web, ['init'])).code, 0);
  const r = await cli(web, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /not at the top of its repository/);
  assert.equal(fs.existsSync(path.join(dir, '.git', 'hooks', 'pre-commit')), false, 'nothing written');
  assert.equal((await cli(dir, ['hooks', 'install', '--git'])).code, 0, 'the top factory installs');
  const doc = (await cli(web, ['doctor'])).out;
  assert.match(doc, /WARN\s+git pre-commit runs lockin check \(git runs it at /);
  assert.match((await cli(dir, ['doctor'])).out, /OK\s+git pre-commit runs lockin check/);
});

test('R27-5: a timeout returns even when a worker keeps the output pipe open', async () => {
  const dir = tmpDir();
  write(dir, 'worker.mjs', 'setTimeout(() => {}, 20000);');
  write(dir, 'runner.mjs', "import { spawn } from 'node:child_process'; spawn(process.execPath, ['worker.mjs'], { stdio: 'inherit' }); setInterval(() => {}, 1000);");
  const t = Date.now();
  const r = await runArgv(['node', 'runner.mjs'], { cwd: dir, timeoutSec: 1 });
  assert.equal(r.timedOut, true);
  assert.notEqual(r.code, 0);
  assert.ok(Date.now() - t < 12000, `returned after ${Date.now() - t} ms`);
});

test('R27-6: the router skill gives gate 05 to the orchestrator after dispatch', () => {
  const skill = fs.readFileSync(path.join(ROOT, 'skills', 'lockin', 'SKILL.md'), 'utf8');
  assert.match(skill, /at 05-prove the orchestrator runs it after `dispatch verifier` returns; a dispatched verifier stops at its verdict/);
});
