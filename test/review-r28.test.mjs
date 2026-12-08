// Regression tests for the twenty-eighth independent code review (one test per finding).
// R28-1 and R28-4 were reworked in round 29: worker liveness is read from a heartbeat (a zombie is not
// alive), and every wait has its own deadline with the worker cleaned up whatever happens.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { guardDecision } from '../src/commands/factory.mjs';
import { runArgv } from '../src/lib/exec.mjs';
import { cli, killWorker, repo, sleep, tmpDir, workerPid, workerRunner, workerStopped, write } from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const POSIX_ONLY = process.platform === 'win32' && 'POSIX process groups';
const deadline = (ms) => sleep(ms).then(() => 'deadline');

test('R28-1: Ctrl-C forwards to a running command group and exits as interrupted', { skip: POSIX_ONLY }, async () => {
  const dir = tmpDir();
  workerRunner(dir, "{ stdio: 'ignore' }");
  write(dir, 'lockin-run.mjs', `import { runArgv } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src', 'lib', 'exec.mjs')).href)};
await runArgv(['node', 'runner.mjs'], { cwd: process.cwd(), timeoutSec: 60 });`);
  const p = spawn(process.execPath, ['lockin-run.mjs'], { cwd: dir, stdio: 'ignore' });
  const exited = new Promise((r) => p.on('exit', (c, s) => r(c ?? s)));
  let worker = null;
  try {
    worker = await workerPid(dir);
    p.kill('SIGINT');
    assert.equal(await Promise.race([exited, deadline(10000)]), 130);
    assert.equal(await workerStopped(dir), true, 'the worker stopped');
  } finally {
    if (worker) killWorker(worker);
    p.kill('SIGKILL');
  }
});

test('R28-2: a repository top ending in a space is compared exactly', { skip: POSIX_ONLY && 'names ending in a space' }, async () => {
  const top = path.join(tmpDir(), 'mono ');
  fs.mkdirSync(top);
  execFileSync('git', ['init', '-q'], { cwd: top });
  assert.equal((await cli(top, ['init'])).code, 0);
  const web = path.join(top, 'packages', 'web');
  fs.mkdirSync(web, { recursive: true });
  assert.equal((await cli(web, ['init'])).code, 0);
  const r = await cli(web, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1, 'the package is not the top');
  assert.match(r.err, /not at the top of its repository/);
  assert.equal((await cli(top, ['hooks', 'install', '--git'])).code, 0, 'the top itself is confirmed');
  assert.match((await cli(web, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(git runs it at /);
  assert.match((await cli(top, ['doctor'])).out, /OK\s+git pre-commit runs lockin check/);
});

test("R28-3: PowerShell's all-streams redirection never takes a nested option's value", () => {
  const base = tmpDir();
  write(base, 'src/lib/x.mjs', '');
  const holdout = [path.join(base, 'src', 'lib')];
  const ps = (command) => guardDecision({ tool_name: 'PowerShell', tool_input: { command } }, { holdout, cwd: base }).block;
  assert.equal(ps("pwsh -WorkingDirectory *> log.txt src -Command 'Get-Item lib'"), true);
  assert.equal(ps("pwsh -WorkingDirectory *>> log.txt src -Command 'Get-Item lib'"), true, 'appending');
  assert.equal(ps("pwsh -WorkingDirectory *> log.txt src -Command 'Get-Item docs'"), false);
});
test('R28-4a: a timeout stops a worker in the command group', { skip: POSIX_ONLY }, async () => {
  const dir = tmpDir();
  workerRunner(dir, "{ stdio: 'ignore' }");
  const run = runArgv(['node', 'runner.mjs'], { cwd: dir, timeoutSec: 1 });
  let worker = null;
  try {
    worker = await workerPid(dir);
    const r = await Promise.race([run, deadline(15000)]);
    assert.equal(r.timedOut, true);
    assert.equal(await workerStopped(dir), true, 'the group signal reached the worker');
  } finally {
    if (worker) killWorker(worker);
  }
});

test('R28-4b: a timeout returns 124 while a worker outside the group holds the output open', { skip: POSIX_ONLY }, async () => {
  const dir = tmpDir();
  workerRunner(dir, "{ stdio: 'inherit', detached: true }");
  const t = Date.now();
  const run = runArgv(['node', 'runner.mjs'], { cwd: dir, timeoutSec: 1 });
  let worker = null;
  try {
    worker = await workerPid(dir);
    const r = await Promise.race([run, deadline(15000)]);
    assert.notEqual(r, 'deadline', 'runArgv never returned');
    assert.equal(r.code, 124);
    assert.ok(Date.now() - t < 10000, `returned after ${Date.now() - t} ms`);
    assert.equal(await workerStopped(dir), false, 'the pipe really was held open by a live worker');
  } finally {
    if (worker) killWorker(worker);
  }
});

test('R28-5: the installed AGENTS.md gives gate 05 to the orchestrator', async () => {
  const dir = await repo();
  assert.match(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'), /At 05-prove the orchestrator gates after `dispatch verifier` returns; a dispatched verifier stops at its verdict\./);
});
