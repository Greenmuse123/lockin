// Regression tests for the thirtieth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openRun } from '../src/lib/factory.mjs';
import {
  APPROVE_ENV, GRILL, SPEC, advanceTo, cli, cleanupRunner, gone, killWorker, read, repo, runDir, sleep, tmpDir, workerPid, workerRunner, workerStopped, write,
} from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin', 'lockin.mjs');
const POSIX_ONLY = process.platform === 'win32' && 'POSIX signals and process groups';
const deadline = (ms) => sleep(ms).then(() => 'deadline');

async function gateThrough(dir) {
  const r = await cli(dir, ['gate'], { env: APPROVE_ENV });
  if (r.code === 3) {
    assert.equal((await cli(dir, ['approve'], { env: APPROVE_ENV })).code, 0);
    assert.equal((await cli(dir, ['gate'])).code, 0);
  } else assert.equal(r.code, 0, r.err);
}

test('R30-1: an interrupted verify records nothing and starts no further slice', { skip: POSIX_ONLY }, async () => {
  const dir = await repo();
  await cli(dir, ['new', 'two']);
  const rd = runDir(dir);
  write(dir, `${rd}/01-grill/grill.md`, GRILL);
  await gateThrough(dir);
  write(dir, `${rd}/02-spec/spec.md`, SPEC);
  await gateThrough(dir);
  const slice = (id, file, blocked) => ({ id, title: id, blocked_by: blocked, files: [file], acceptance: [`${id} runs`], verify: [['node', file]] });
  write(dir, `${rd}/03-slice/slices.json`, JSON.stringify({ slices: [slice('a', 'a.mjs', []), slice('b', 'b.mjs', ['a'])] }, null, 2));
  await gateThrough(dir);
  // Slice a stops quickly when interrupted (within the grace period); slice b only marks that it started.
  write(dir, 'a.mjs', "import fs from 'node:fs'; fs.writeFileSync('a.started', '1'); process.on('SIGINT', () => setTimeout(() => process.exit(1), 100)); setInterval(() => {}, 1000);\n");
  write(dir, 'b.mjs', "import fs from 'node:fs'; fs.writeFileSync('b.started', '1');\n");
  const before = openRun(dir).events.length;
  const p = spawn(process.execPath, [CLI, 'verify'], { cwd: dir, stdio: 'ignore' });
  const exited = new Promise((r) => p.on('exit', (c, s) => r(c ?? s)));
  try {
    for (const t = Date.now(); !fs.existsSync(path.join(dir, 'a.started')); await sleep(50)) if (Date.now() - t > 10000) throw new Error('slice a never started');
    p.kill('SIGINT');
    assert.equal(await Promise.race([exited, deadline(10000)]), 130);
    assert.equal(fs.existsSync(path.join(dir, 'b.started')), false, 'slice b never launched');
    assert.deepEqual(openRun(dir).events.slice(before).filter((e) => e.type === 'verify'), [], 'no verify record for the cancelled slice');
  } finally {
    p.kill('SIGKILL');
  }
});

test('R30-2: a second Ctrl-C kills the groups at once, even after the runner closed', { skip: POSIX_ONLY }, async () => {
  const dir = tmpDir();
  workerRunner(dir, "{ stdio: 'ignore' }", { stubborn: true });
  // A long grace period: only the second signal can end this run within the time allowed below.
  write(dir, 'lockin-run.mjs', `import { _shutdown, runArgv } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src', 'lib', 'exec.mjs')).href)};
_shutdown.graceMs = 20000;
await runArgv(['node', 'runner.mjs'], { cwd: process.cwd(), timeoutSec: 60 });`);
  const p = spawn(process.execPath, ['lockin-run.mjs'], { cwd: dir, stdio: 'ignore' });
  const exited = new Promise((r) => p.on('exit', (c, s) => r(c ?? s)));
  let worker = null;
  try {
    worker = await workerPid(dir);
    const runner = Number(fs.readFileSync(path.join(dir, 'runner.pid'), 'utf8'));
    await sleep(300);
    p.kill('SIGINT'); // forwarded: the runner exits, the worker acknowledges and keeps going
    for (const t = Date.now(); !fs.existsSync(path.join(dir, 'worker.ack')); await sleep(50)) if (Date.now() - t > 5000) throw new Error('the first signal never reached the worker');
    assert.equal(await gone(runner), true, 'the runner exited on the first signal');
    assert.doesNotThrow(() => process.kill(worker, 0), 'the worker is still going');
    const t = Date.now();
    p.kill('SIGINT');
    assert.equal(await Promise.race([exited, deadline(5000)]), 130, 'ended by the second signal, long before the 20 s grace period');
    assert.ok(Date.now() - t < 1200, `the second signal acted at once (${Date.now() - t} ms)`);
    assert.equal(await workerStopped(dir), true, 'the worker was killed');
  } finally {
    cleanupRunner(dir);
    p.kill('SIGKILL');
  }
});

test('R30-3: an adapter that cannot start is not recorded; one that starts finds its record already there', async () => {
  const dir = await repo();
  await advanceTo(dir, '04-build');
  const ledger = path.join(runDir(dir), 'ledger.ndjson').replace(/\\/g, '/');
  write(dir, 'check-start.mjs', `import fs from 'node:fs';
const last = JSON.parse(fs.readFileSync(process.argv[2], 'utf8').trim().split('\\n').pop());
process.stdin.resume().on('end', () => process.exit(last.type === 'dispatch_start' && last.model === 'acme/check' ? 0 : 7));`);
  const cfg = JSON.parse(read(dir, 'factory/config.json'));
  cfg.adapters.missing = { cmd: 'definitely-not-a-real-command-xyz', args: [], model: 'acme/missing' };
  cfg.adapters.check = { cmd: 'node', args: ['check-start.mjs', ledger], model: 'acme/check' };
  cfg.roles.builder = 'missing';
  write(dir, 'factory/config.json', JSON.stringify(cfg, null, 2));
  assert.notEqual((await cli(dir, ['dispatch', 'builder'])).code, 0);
  assert.equal(openRun(dir).events.some((e) => e.model === 'acme/missing'), false, 'a missing executable never built anything');
  cfg.roles.builder = 'check';
  write(dir, 'factory/config.json', JSON.stringify(cfg, null, 2));
  assert.equal((await cli(dir, ['dispatch', 'builder'])).code, 0, 'the start record was written before the adapter ran');
});

test('R30-4: the hook goes where git opens it when the hooks path has `..` after a link', { skip: POSIX_ONLY && 'POSIX resolves `..` after links' }, async () => {
  const dir = await repo();
  const team = path.join(tmpDir(), 'team');
  fs.mkdirSync(path.join(team, 'current'), { recursive: true });
  fs.mkdirSync(path.join(team, 'hooks'));
  fs.symlinkSync(path.join(team, 'current'), path.join(dir, 'shared'));
  execFileSync('git', ['config', 'core.hooksPath', 'shared/../hooks'], { cwd: dir });
  assert.equal((await cli(dir, ['hooks', 'install', '--git'])).code, 0);
  assert.ok(fs.existsSync(path.join(team, 'hooks', 'pre-commit')), 'where git looks');
  assert.equal(fs.existsSync(path.join(dir, 'hooks', 'pre-commit')), false, 'not the textual path');

  const top = path.join(tmpDir(), 'mono\r');
  fs.mkdirSync(top);
  execFileSync('git', ['init', '-q'], { cwd: top });
  assert.equal((await cli(top, ['init'])).code, 0);
  assert.equal((await cli(top, ['hooks', 'install', '--git'])).code, 0, 'a top name ending in a carriage return is confirmed');
});

test('R30-5: single-adapter mode is described as it works, prompt included', async () => {
  const agents = fs.readFileSync(path.join(ROOT, 'template', 'AGENTS.md'), 'utf8');
  assert.match(agents, /different model from the builder \(unless `independence` is off/);
  assert.match(fs.readFileSync(path.join(ROOT, 'skills', 'lockin', 'SKILL.md'), 'utf8'), /A same-model verifier is refused, unless `independence` is off/);
  const dir = await repo();
  await advanceTo(dir, '05-prove');
  assert.equal((await cli(dir, ['prove'])).code, 0);
  const cfg = JSON.parse(read(dir, 'factory/config.json'));
  cfg.independence = false;
  cfg.roles.verifier = 'alpha';
  write(dir, 'factory/config.json', JSON.stringify(cfg, null, 2));
  assert.equal((await cli(dir, ['dispatch', 'verifier'])).code, 0);
  const ev = openRun(dir).events.filter((e) => e.type === 'dispatch').pop();
  const transcript = read(dir, `${runDir(dir)}/05-prove/${ev.transcript}`);
  assert.match(transcript, /Independence is off in this factory/);
  assert.doesNotMatch(transcript, /You did not write this code/);
});
