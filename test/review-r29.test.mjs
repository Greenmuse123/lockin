// Regression tests for the twenty-ninth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openRun } from '../src/lib/factory.mjs';
import { APPROVE_ENV, TEST_SRC, advanceTo, before31, cli, cleanupRunner, gone, killWorker, repo, sleep, tmpDir, workerPid, workerRunner, workerStopped, write } from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const POSIX_ONLY = process.platform === 'win32' && 'POSIX process groups';

test('R29-1: a builder that started but never finished still counts against the verifier', async () => {
  const dir = await repo();
  await advanceTo(dir, '04-build');
  const before = openRun(dir).events.length;
  assert.equal((await cli(dir, ['dispatch', 'builder'])).code, 0);
  const types = openRun(dir).events.slice(before).map((e) => e.type);
  assert.deepEqual(types, ['dispatch_start', 'dispatch'], 'the start is logged before the adapter runs');

  // Model B (beta, the configured verifier) was interrupted mid-build: only its start record exists.
  openRun(dir).log({ type: 'dispatch_start', stage: '04-build', role: 'builder', adapter: 'beta', model: 'acme/beta', slice: null });
  write(dir, 'greet.test.mjs', TEST_SRC);
  write(dir, 'greet.mjs', 'export const greet = () => "";\n');
  await cli(dir, ['verify', '--slice', 'greet']);
  write(dir, 'greet.mjs', 'export const greet = (n) => `Hello, ${n}!`;\n');
  assert.equal((await cli(dir, ['verify', '--slice', 'greet'])).code, 0);
  assert.equal((await cli(dir, ['gate'], { env: APPROVE_ENV })).code, 0);
  assert.equal((await cli(dir, ['prove'])).code, 0);
  const r = await cli(dir, ['dispatch', 'verifier']);
  assert.equal(r.code, 2);
  assert.match(r.err, /same model that built this \(acme\/beta\)/);
});

test('R29-2: Ctrl-C kills a worker that catches the signal, after a bounded grace period', { skip: POSIX_ONLY }, async () => {
  const dir = tmpDir();
  workerRunner(dir, "{ stdio: 'ignore' }", { stubborn: true });
  write(dir, 'lockin-run.mjs', `import { runArgv } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src', 'lib', 'exec.mjs')).href)};
await runArgv(['node', 'runner.mjs'], { cwd: process.cwd(), timeoutSec: 60 });`);
  const p = spawn(process.execPath, ['lockin-run.mjs'], { cwd: dir, stdio: 'ignore' });
  const exited = new Promise((r) => p.on('exit', (c, s) => r(c ?? s)));
  let worker = null;
  try {
    worker = await workerPid(dir);
    await sleep(300);
    p.kill('SIGINT');
    assert.equal(await Promise.race([exited, sleep(10000).then(() => 'deadline')]), 130);
    assert.equal(await workerStopped(dir), true, 'the stubborn worker was killed');
  } finally {
    cleanupRunner(dir);
    p.kill('SIGKILL');
  }
});

test('R29-3: the hook goes where git looks for it, whitespace in the hooks path included', async () => {
  const dir = await repo();
  execFileSync('git', ['config', 'core.hooksPath', ' hooks'], { cwd: dir });
  assert.equal((await cli(dir, ['hooks', 'install', '--git'])).code, 0);
  const actual = execFileSync('git', ['rev-parse', '--git-path', 'hooks'], { cwd: dir }).toString().replace(/\n$/, '');
  assert.ok(actual.startsWith(' '), 'git keeps the leading space');
  assert.ok(fs.existsSync(path.join(dir, actual, 'pre-commit')), 'written where git runs it');
  assert.equal(fs.existsSync(path.join(dir, 'hooks', 'pre-commit')), false, 'not beside it');
  assert.match((await cli(dir, ['doctor'])).out, /OK\s+git pre-commit runs lockin check/);
});

test('R29-6: the installed docs qualify independence for single-adapter mode', async () => {
  const dir = await repo();
  assert.match(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'), /independent model \(unless `independence` is off, as with a single adapter\)/);
  const contract = fs.readFileSync(path.join(dir, 'factory', 'stages', '05-prove', 'CONTEXT.md'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(contract, /The two models differ \(unless `independence` is off/);
  // The contract as the previous release shipped it is registered, so `init --upgrade` replaces it.
  const previous = before31(contract).replace(' (unless `independence` is off in `factory/config.json`, as `init --adapters` with one adapter sets it)', '');
  assert.equal(crypto.createHash('sha256').update(previous).digest('hex'), 'fedae48fdb72c2bca941657b286b92026ae148d27acddf353f2fd2871a271810');
  write(dir, 'factory/stages/05-prove/CONTEXT.md', previous);
  assert.equal((await cli(dir, ['init', '--upgrade'])).code, 0);
  assert.match(fs.readFileSync(path.join(dir, 'factory', 'stages', '05-prove', 'CONTEXT.md'), 'utf8'), /The two models differ \(unless/);
});
