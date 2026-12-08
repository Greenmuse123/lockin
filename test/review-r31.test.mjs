// Regression tests for the thirty-first independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openRun } from '../src/lib/factory.mjs';
import { runArgv } from '../src/lib/exec.mjs';
import {
  APPROVE_ENV, GRILL, SPEC, TEST_SRC, advanceTo, before31, cleanupRunner, cli, gone, read, repo, runDir, tmpDir, workerPid, workerRunner, write,
} from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const POSIX_ONLY = process.platform === 'win32' && 'POSIX resolves `..` after the folder before it';
// A file that exists but is no program: the OS refuses to start it (EACCES on POSIX, EFTYPE on Windows).
const NOT_A_PROGRAM = './not-a-program.txt';

async function gateThrough(dir) {
  const r = await cli(dir, ['gate'], { env: APPROVE_ENV });
  if (r.code === 3) {
    assert.equal((await cli(dir, ['approve'], { env: APPROVE_ENV })).code, 0);
    assert.equal((await cli(dir, ['gate'])).code, 0);
  } else assert.equal(r.code, 0, r.err);
}
const setConfig = (dir, change) => {
  const cfg = JSON.parse(read(dir, 'factory/config.json'));
  change(cfg);
  write(dir, 'factory/config.json', JSON.stringify(cfg, null, 2));
};

test('R31-1: an adapter the OS never started is not a builder; its model stays eligible to verify', async () => {
  const dir = await repo();
  await advanceTo(dir, '04-build');
  write(dir, NOT_A_PROGRAM, 'just text\n');
  fs.chmodSync(path.join(dir, NOT_A_PROGRAM), 0o644);
  setConfig(dir, (c) => { c.adapters.broken = { cmd: NOT_A_PROGRAM, args: [], model: 'acme/beta' }; c.roles.builder = 'broken'; });
  assert.equal((await cli(dir, ['dispatch', 'builder'])).code, 1);
  const ev = openRun(dir).events;
  const start = ev.filter((e) => e.type === 'dispatch_start' && e.model === 'acme/beta').pop();
  assert.ok(start, 'the attempt was recorded before the launch');
  assert.ok(ev.some((e) => e.type === 'dispatch_failed' && e.attempt === start.attempt), 'and its failure, by the same attempt id');

  setConfig(dir, (c) => { c.roles.builder = 'alpha'; });
  assert.equal((await cli(dir, ['dispatch', 'builder'])).code, 0);
  write(dir, 'greet.test.mjs', TEST_SRC);
  write(dir, 'greet.mjs', 'export const greet = () => "";\n');
  await cli(dir, ['verify', '--slice', 'greet']);
  write(dir, 'greet.mjs', 'export const greet = (n) => `Hello, ${n}!`;\n');
  assert.equal((await cli(dir, ['verify', '--slice', 'greet'])).code, 0);
  await gateThrough(dir);
  assert.equal((await cli(dir, ['prove'])).code, 0);
  const r = await cli(dir, ['dispatch', 'verifier']);
  assert.equal(r.code, 0, `acme/beta never built anything: ${r.err}`);
});

test('R31-2: a verify command that never started is neither RED nor GREEN', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'launch']);
  const rd = runDir(dir);
  write(dir, `${rd}/01-grill/grill.md`, GRILL);
  await gateThrough(dir);
  write(dir, `${rd}/02-spec/spec.md`, SPEC);
  await gateThrough(dir);
  const slice = (id, verify) => ({ id, title: id, blocked_by: [], files: ['x.mjs'], acceptance: [`${id} runs`], verify: [verify] });
  write(dir, `${rd}/03-slice/slices.json`, JSON.stringify({ slices: [slice('unlaunchable', [NOT_A_PROGRAM]), slice('real127', ['node', '-e', 'process.exit(127)'])] }, null, 2));
  await gateThrough(dir);
  write(dir, NOT_A_PROGRAM, 'just text\n');
  fs.chmodSync(path.join(dir, NOT_A_PROGRAM), 0o644);
  const before = openRun(dir).events.length;
  const r = await cli(dir, ['verify', '--slice', 'unlaunchable']);
  assert.equal(r.code, 1);
  assert.match(r.err, /could not start .*nothing recorded/);
  assert.deepEqual(openRun(dir).events.slice(before).filter((e) => e.type === 'verify'), [], 'no RED record');
  assert.equal((await cli(dir, ['verify', '--slice', 'real127'])).code, 1);
  const red = openRun(dir).events.filter((e) => e.type === 'verify').pop();
  assert.deepEqual([red.slice, red.ok, red.results[0].code], ['real127', false, 127], 'a process that ran and exited 127 is RED');
});

test('R31-3: a hooks path through a missing folder is refused by install and doctor', { skip: POSIX_ONLY }, async () => {
  const dir = await repo();
  fs.mkdirSync(path.join(dir, 'hooks'));
  execFileSync('git', ['config', 'core.hooksPath', 'gone/../hooks'], { cwd: dir });
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /passes through .*gone, which does not exist/);
  assert.equal(fs.existsSync(path.join(dir, 'hooks', 'pre-commit')), false, 'nothing written where git never looks');
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(git's hooks path/);
});

test('R31-4: the whole single-adapter verifier prompt and the docs say independence is off', async () => {
  // Each corrected passage on its own: another qualified sentence in the same file must not mask it.
  const doc = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
  const line = (f, re) => doc(f).split('\n').filter((l) => re.test(l));
  const passages = [
    ['skills/lockin-prove/SKILL.md', /dispatch verifier` on a different model/, /with `independence` off, a single adapter, it may be the same model/],
    ['skills/lockin/SKILL.md', /quick-lane run/, /the verifier \(independent unless `independence` is off\)/],
    ['docs/REFERENCE.md', /^\| \*\*05-prove\*\*/, /differs from the builder's\*\* \(unless `independence` is off/],
    ['docs/REFERENCE.md', /^It skips 01-grill/, /the verifier \(independent unless `independence` is off\)/],
  ];
  for (const [f, where, says] of passages) {
    const found = line(f, where);
    assert.equal(found.length, 1, `${f}: one passage matches ${where}`);
    assert.match(found[0], says, f);
  }
  const dir = await repo();
  await advanceTo(dir, '05-prove');
  assert.equal((await cli(dir, ['prove'])).code, 0);
  write(dir, 'keep-prompt.mjs', "import fs from 'node:fs'; let d = ''; process.stdin.on('data', (c) => (d += c)).on('end', () => fs.writeFileSync('prompt.txt', d));\n");
  setConfig(dir, (c) => { c.independence = false; c.adapters.keep = { cmd: 'node', args: ['keep-prompt.mjs'], model: 'acme/alpha' }; c.roles.verifier = 'keep'; });
  await cli(dir, ['dispatch', 'verifier']);
  const prompt = read(dir, 'prompt.txt');
  assert.match(prompt, /a different model, unless `independence` is off/, 'the contract body in the prompt');
  assert.doesNotMatch(prompt, /an independent model proves it works/);
  assert.doesNotMatch(prompt, /You did not write this code/);
});

test('R31-6: a fixture whose worker never starts still cleans up its runner', async () => {
  const dir = tmpDir();
  workerRunner(dir, "{ stdio: 'ignore' }", { broken: true });
  const run = runArgv(['node', 'runner.mjs'], { cwd: dir, timeoutSec: 60 });
  let runner = null;
  try {
    // The file can exist before its digits are written: wait for a positive pid (pid 0 would name this group).
    for (const t = Date.now(); !(runner > 0); ) {
      if (Date.now() - t > 10000) throw new Error('no runner');
      const file = path.join(dir, 'runner.pid');
      runner = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : null;
    }
    await assert.rejects(workerPid(dir, 1000), /never started/);
  } finally {
    cleanupRunner(dir);
  }
  assert.equal(await gone(runner), true, 'the runner was killed without a worker pid');
  await run;
});

test('R31-7: many processes appending at once never crash on a lock that is being removed', async () => {
  const dir = tmpDir();
  const ledger = path.join(dir, 'ledger.ndjson');
  const lib = pathToFileURL(path.join(ROOT, 'src', 'lib', 'ledger.mjs')).href;
  const { appendEvent, readLedger, verifyChain } = await import(lib);
  appendEvent(ledger, { type: 'run_created', run: 'x' });
  const script = write(dir, 'append.mjs', `import { appendEvent } from ${JSON.stringify(lib)};\nfor (let i = 0; i < 40; i++) appendEvent(process.argv[2], { type: 'note', who: process.argv[3], i });\n`);
  const N = 12;
  const codes = await Promise.all(Array.from({ length: N }, (_, n) => new Promise((resolve) => {
    let err = '';
    const p = spawn(process.execPath, [script, ledger, `p${n}`], { stdio: ['ignore', 'ignore', 'pipe'] });
    p.stderr.on('data', (c) => (err += c));
    p.on('exit', (c) => resolve(c === 0 ? 'ok' : err.split('\n').find((l) => /Error/.test(l)) || `exit ${c}`));
  })));
  assert.deepEqual(codes.filter((c) => c !== 'ok'), []);
  const events = readLedger(ledger);
  assert.equal(events.length, 1 + N * 40);
  assert.equal(verifyChain(events).ok, true);
});

test('R31-4b: init --upgrade replaces the 05-prove contract shipped just before this one', async () => {
  const dir = await repo();
  const rel = 'factory/stages/05-prove/CONTEXT.md';
  const current = fs.readFileSync(path.join(ROOT, 'template', rel), 'utf8');
  const previous = before31(current);
  assert.notEqual(previous, current, 'the previous opening is reconstructed');
  write(dir, rel, previous);
  assert.equal((await cli(dir, ['init', '--upgrade'])).code, 0);
  assert.equal(read(dir, rel), current);
});

test('R31-8: a Windows lock that is always denied reports access, not another process', async () => {
  const { _lock, appendEvent } = await import(pathToFileURL(path.join(ROOT, 'src', 'lib', 'ledger.mjs')).href);
  const saved = { ..._lock };
  Object.assign(_lock, { timeoutMs: 200, win32: true, create: () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); } });
  try {
    const ledger = path.join(tmpDir(), 'ledger.ndjson');
    assert.throws(() => appendEvent(ledger, { type: 'note' }), (e) => e.code === 'E_LEDGER_ACCESS' && /access denied/.test(e.message) && !/another lockin process/.test(e.message));
  } finally {
    Object.assign(_lock, saved);
  }
});
