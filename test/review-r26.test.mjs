// Regression tests for the twenty-sixth independent code review (one test per finding).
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

test('R26-1: a run stopped by the timeout fails even if the child exits 0', { skip: WIN && 'Windows kills without a catchable signal' }, async () => {
  const dir = tmpDir();
  write(dir, 'catch.mjs', "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);");
  const r = await runArgv(['node', 'catch.mjs'], { cwd: dir, timeoutSec: 1 });
  assert.equal(r.timedOut, true);
  assert.notEqual(r.code, 0);
});

test('R26-2: a hook that changes folder before the check is unverified, in install and doctor', async () => {
  for (const line of ['cd packages/web && npm run build', 'pushd packages/web', 'popd']) {
    assert.equal(runsLockinCheck(`#!/bin/sh\n${line}\n${check}\n`), false, line);
  }
  assert.equal(runsLockinCheck(`#!/bin/sh\nnpm run build\n${check}\n`), true);
  const dir = await repo();
  write(dir, 'packages/web/factory/lockin.mjs', '');
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, `#!/bin/sh\ncd packages/web && npm run build\n${check}\n`);
  fs.chmodSync(file, 0o755);
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /unverified/);
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(your own hook; unverified/);
});

test('R26-3: an outer redirection target is never a nested shell script', () => {
  const base = tmpDir();
  write(base, 'QA Vault/input.txt', '');
  const vault = path.join(base, 'QA Vault');
  const sh = (command) => guardDecision({ tool_name: 'Bash', tool_input: { command } }, { holdout: [vault], cwd: base }).block;
  assert.equal(sh("sh -c <'QA Vault/input.txt' 'cat'"), true);
  assert.equal(sh("bash -c < 'QA Vault/input.txt' 'cat'"), true, 'with a space');
  assert.equal(sh("sh <'QA Vault/input.txt' -c 'cat'"), true, 'before the option');
  assert.equal(sh("sh -c <'docs/input.txt' 'cat'"), false);
  assert.equal(sh("sh -c <'docs/input.txt' 'cat QA/Vault'"), false, 'the script is still split by sh');
  assert.equal(sh("sh -c <'docs/input.txt' \"cat 'QA Vault/input.txt'\""), true, 'and still read');
  const ps = (command) => guardDecision({ tool_name: 'PowerShell', tool_input: { command } }, { holdout: [vault], cwd: base }).block;
  assert.equal(ps("pwsh > 'QA Vault/out.txt' -Command 'Get-Date'"), true, 'pwsh too');
  assert.equal(ps("pwsh > out.txt -Command \"Get-Item 'QA Vault'\""), true, 'the script after a redirection is still found');
});

test('R26-4: a nested -WorkingDirectory keeps `..` for the file system on POSIX', { skip: WIN && 'Windows applies `..` lexically' }, () => {
  const base = tmpDir();
  const work = path.join(base, 'work');
  fs.mkdirSync(path.join(work, 'vault'), { recursive: true });
  fs.mkdirSync(path.join(base, 'releases', 'v1'), { recursive: true });
  fs.mkdirSync(path.join(base, 'releases', 'vault'));
  fs.symlinkSync(path.join(base, 'releases', 'v1'), path.join(work, 'current'));
  const holdout = [path.join(base, 'releases', 'vault')];
  const ps = (command) => guardDecision({ tool_name: 'PowerShell', tool_input: { command } }, { holdout, cwd: work }).block;
  assert.equal(ps("pwsh -WorkingDirectory current -Command 'Get-Item ../vault/input'"), true, 'that is releases/vault');
  assert.equal(ps("pwsh -WorkingDirectory . -Command 'Get-Item vault/input'"), false, 'work/vault');
});

test('R26-5: the verifier stops at its verdict; the orchestrator gates after dispatch', () => {
  const skill = fs.readFileSync(path.join(ROOT, 'skills', 'lockin-prove', 'SKILL.md'), 'utf8');
  assert.doesNotMatch(skill, /7\. Gate\. When it passes/);
  assert.match(skill, /Do not run the gate: lockin records your dispatch only after you return/);
  assert.doesNotMatch(skill, /the gate cannot pass from inside your session/); // not true with requireDispatchedVerifier off (R35-5)
  assert.match(skill, /after `dispatch verifier` returns, runs `node factory\/lockin\.mjs gate`/);
});

test('R26-6: the install hint says --staged verifies staged run evidence', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'commands', 'factory.mjs'), 'utf8');
  assert.doesNotMatch(src, /so it checks what is committed/);
  assert.match(src, /add --staged so it also verifies the staged run evidence/);
});
