// Regression tests for the twenty-eighth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { guardDecision } from '../src/commands/factory.mjs';
import { runArgv } from '../src/lib/exec.mjs';
import { cli, repo, tmpDir, write } from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const POSIX_ONLY = process.platform === 'win32' && 'POSIX process groups';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function waitFor(file, ms = 10000) {
  for (const t = Date.now(); Date.now() - t < ms; await sleep(50)) if (fs.existsSync(file) && fs.readFileSync(file, 'utf8')) return Number(fs.readFileSync(file, 'utf8'));
  throw new Error(`no ${file}`);
}
// A runner that starts a worker in its own process group (stdio of the worker chosen by the caller).
const RUNNER = (opts) => `import { spawn } from 'node:child_process'; import fs from 'node:fs';
const w = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], ${opts});
fs.writeFileSync('worker.pid', String(w.pid)); setInterval(() => {}, 1000);`;

test('R28-1: Ctrl-C forwards to a running command group and exits as interrupted', { skip: POSIX_ONLY }, async () => {
  const dir = tmpDir();
  write(dir, 'runner.mjs', RUNNER("{ stdio: 'ignore' }"));
  write(dir, 'lockin-run.mjs', `import { runArgv } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src', 'lib', 'exec.mjs')).href)};
await runArgv(['node', 'runner.mjs'], { cwd: process.cwd(), timeoutSec: 60 });`);
  const p = spawn(process.execPath, ['lockin-run.mjs'], { cwd: dir, stdio: 'ignore' });
  const worker = await waitFor(path.join(dir, 'worker.pid'));
  const code = new Promise((r) => p.on('exit', (c, s) => r(c ?? s)));
  p.kill('SIGINT');
  try {
    assert.equal(await code, 130);
    await sleep(500);
    assert.equal(alive(worker), false, 'the worker stopped');
  } finally {
    try { process.kill(worker, 'SIGKILL'); } catch { /* gone */ }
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
  write(dir, 'runner.mjs', RUNNER("{ stdio: 'ignore' }"));
  const r = await runArgv(['node', 'runner.mjs'], { cwd: dir, timeoutSec: 1 });
  const worker = Number(fs.readFileSync(path.join(dir, 'worker.pid'), 'utf8'));
  try {
    assert.equal(r.timedOut, true);
    await sleep(500);
    assert.equal(alive(worker), false, 'the group signal reached the worker');
  } finally {
    try { process.kill(worker, 'SIGKILL'); } catch { /* gone */ }
  }
});

test('R28-4b: a timeout returns 124 while a worker outside the group holds the output open', { skip: POSIX_ONLY }, async () => {
  const dir = tmpDir();
  write(dir, 'runner.mjs', RUNNER("{ stdio: 'inherit', detached: true }"));
  const t = Date.now();
  const r = await runArgv(['node', 'runner.mjs'], { cwd: dir, timeoutSec: 1 });
  const worker = Number(fs.readFileSync(path.join(dir, 'worker.pid'), 'utf8'));
  try {
    assert.equal(r.code, 124);
    assert.ok(Date.now() - t < 10000, `returned after ${Date.now() - t} ms`);
    assert.equal(alive(worker), true, 'the pipe really was held open');
  } finally {
    try { process.kill(worker, 'SIGKILL'); } catch { /* gone */ }
  }
});

test('R28-5: the installed AGENTS.md gives gate 05 to the orchestrator', async () => {
  const dir = await repo();
  assert.match(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'), /At 05-prove the orchestrator gates after `dispatch verifier` returns; a dispatched verifier stops at its verdict\./);
});
