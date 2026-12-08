import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { main } from '../src/cli.mjs';

export function tmpDir(prefix = 'lockin test ') {
  // A space in the path on purpose: every path in lockin must survive it.
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sink(chunks) {
  return new Writable({ write(c, _e, cb) { chunks.push(c.toString()); cb(); } });
}

/** Run the CLI in-process. Returns { code, out, err }. */
export async function cli(cwd, args, opts = {}) {
  const out = [];
  const err = [];
  const code = await main(args, {
    cwd,
    env: { ...process.env, ...(opts.env || {}) },
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    stdout: sink(out),
    stderr: sink(err),
    isTTY: Boolean(opts.isTTY),
    readStdin: async () => opts.stdin || '',
    prompt: async () => opts.answer || '',
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

export function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
}

/** A fresh git repo with the factory installed. */
export async function repo({ adapters, objectFormat } = {}) {
  const dir = tmpDir();
  git(dir, 'init', '-q', ...(objectFormat ? [`--object-format=${objectFormat}`] : []));
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'lockin test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  const r = await cli(dir, ['init', ...(adapters ? ['--adapters', adapters] : [])]);
  if (r.code !== 0) throw new Error(`init failed: ${r.err}`);
  // Two stub "models" (node scripts) so dispatch and independence run for real, offline.
  write(dir, 'fake-model.mjs', FAKE_MODEL);
  const cfg = JSON.parse(read(dir, 'factory/config.json'));
  cfg.adapters = {
    alpha: { cmd: 'node', args: ['fake-model.mjs', 'alpha'], model: 'acme/alpha' },
    beta: { cmd: 'node', args: ['fake-model.mjs', 'beta'], model: 'acme/beta' },
    strict: { cmd: 'node', args: ['fake-model.mjs', 'strict', 'REWORK'], model: 'acme/strict' },
    mute: { cmd: 'node', args: ['fake-model.mjs', 'mute', 'SILENT'], model: 'acme/mute' },
  };
  cfg.roles = { griller: 'alpha', planner: 'alpha', builder: 'alpha', verifier: 'beta' };
  write(dir, 'factory/config.json', JSON.stringify(cfg, null, 2));
  return dir;
}

export function write(dir, rel, content) {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}

export function read(dir, rel) {
  return fs.readFileSync(path.join(dir, rel), 'utf8');
}

export function runDir(dir) {
  const id = fs.readFileSync(path.join(dir, 'factory', 'runs', 'CURRENT'), 'utf8').trim();
  return path.join('factory', 'runs', id);
}

// A stub "model": echoes part of its prompt; as a verifier it decides argv[3] (default SHIP) for the proof it was given.
export const FAKE_MODEL = `let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{
  if (d.includes('LOCKIN_SMOKE_OK')) { process.stdout.write('LOCKIN_SMOKE_OK\\n'); return; }
  process.stdout.write('model=' + process.argv[2] + ' bytes=' + d.length + ' env=' + (process.env.LOCKIN_APPROVE_NONINTERACTIVE || 'none') + '\\n' + d.slice(0, 400) + '\\n');
  const m = d.match(/The latest proof hash is ([0-9a-f]{64})/);
  if (m && process.argv[3] !== 'SILENT') process.stdout.write('LOCKIN_VERDICT ' + JSON.stringify({ verdict: process.argv[3] || 'SHIP', proof: m[1] }) + '\\n');
});`;

export const APPROVE_ENV = { LOCKIN_APPROVE_NONINTERACTIVE: '1', LOCKIN_APPROVER: 'tester' };

export const GRILL = `# Grill: greeting
## Intent
A greet(name) function.
## Decisions
- D1: greet returns "Hello, \`<name>\`!". Why: simplest useful behavior.
## Open questions
none
`;

export const SPEC = `# Spec: greeting
## Problem
No greeting exists.
## Goals
- greet(name) returns a greeting
## Non-goals
- localization
## Acceptance criteria
- [ ] greet("Ada") returns "Hello, Ada!"
`;

export const SLICES = {
  slices: [
    {
      id: 'greet',
      title: 'greet(name)',
      blocked_by: [],
      files: ['greet.mjs', 'greet.test.mjs'],
      acceptance: ['greet("Ada") returns "Hello, Ada!"'],
      verify: [['node', '--test', 'greet.test.mjs']],
    },
  ],
};

export const TEST_SRC = `import test from 'node:test';
import assert from 'node:assert';
import { greet } from './greet.mjs';
test('greets', () => assert.strictEqual(greet('Ada'), 'Hello, Ada!'));
`;

/** Drive a fresh repo to the start of the given stage, the honest way. */
export async function advanceTo(dir, stageId) {
  const order = ['01-grill', '02-spec', '03-slice', '04-build', '05-prove', '06-ship', '07-retro', 'done'];
  const target = order.indexOf(stageId);
  await cli(dir, ['new', 'greeting']);
  const rd = runDir(dir);
  const step = async (i) => {
    const r = await cli(dir, ['gate'], { env: APPROVE_ENV });
    if (r.code !== 0 && r.code !== 3) throw new Error(`gate ${order[i]} failed: ${r.err}`);
    if (r.code === 3) {
      const a = await cli(dir, ['approve'], { env: APPROVE_ENV });
      if (a.code !== 0) throw new Error(`approve failed: ${a.err}`);
      const g = await cli(dir, ['gate']);
      if (g.code !== 0) throw new Error(`gate after approve failed: ${g.err}`);
    }
  };
  for (let i = 0; i < target; i++) {
    const s = order[i];
    if (s === '01-grill') write(dir, `${rd}/01-grill/grill.md`, GRILL);
    if (s === '02-spec') write(dir, `${rd}/02-spec/spec.md`, SPEC);
    if (s === '03-slice') write(dir, `${rd}/03-slice/slices.json`, JSON.stringify(SLICES, null, 2));
    if (s === '04-build') {
      write(dir, 'greet.test.mjs', TEST_SRC);
      write(dir, 'greet.mjs', 'export const greet = () => "";\n');
      await cli(dir, ['verify', '--slice', 'greet']); // RED
      write(dir, 'greet.mjs', 'export const greet = (n) => `Hello, ${n}!`;\n');
      const v = await cli(dir, ['verify', '--slice', 'greet']); // GREEN
      if (v.code !== 0) throw new Error(`verify green failed: ${v.out}`);
    }
    if (s === '05-prove') {
      const p = await cli(dir, ['prove']);
      const hash = p.out.match(/proof ([0-9a-f]{64})/)[1];
      const d = await cli(dir, ['dispatch', 'verifier']);
      if (d.code !== 0) throw new Error(`verifier dispatch failed: ${d.err}`);
      write(dir, `${rd}/05-prove/proof.md`, '# Proof\n- greet("Ada") checked by running node: Hello, Ada!\n');
      write(dir, `${rd}/05-prove/verdict.json`, JSON.stringify({ verdict: 'SHIP', proof: hash, builder_model: 'acme/alpha', verifier_model: 'acme/beta' }));
    }
    if (s === '06-ship') {
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'greet');
      write(dir, `${rd}/06-ship/ship.md`, `# Ship\nCommit ${git(dir, 'rev-parse', 'HEAD')}\n`);
    }
    if (s === '07-retro') write(dir, `${rd}/07-retro/retro.md`, '# Retro\n## Corrections\nnone\n');
    await step(i);
  }
  return rd;
}

// The 05-prove contract's opening before R31 qualified it for single-adapter mode, to rebuild text lockin
// shipped earlier from the current template.
export const OLD_05_OPENING = '# 05-prove: an independent model proves it works\n\nYou are not the builder. Assume nothing the builder said is true.';
export const NEW_05_OPENING = "# 05-prove: a verifier proves it works\n\nYou are not the builder: a different model, unless `independence` is off in `factory/config.json` (a single adapter), in which case judge the work as a stranger's. Assume nothing the builder said is true.";
// R33 qualified the gate's dispatch requirement with requireDispatchedVerifier.
export const QUALIFIER_33 = ' (unless `requireDispatchedVerifier` is `false` in `factory/config.json`, for a verifier outside lockin)';
export const before33 = (contract) => contract.replace(QUALIFIER_33, '');
export const before31 = (contract) => before33(contract).replace(NEW_05_OPENING, OLD_05_OPENING);

// ---------- process-group fixtures (POSIX) ----------

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A runner that starts a worker and waits forever. The worker writes worker.pid, then a heartbeat
 * (worker.beat) every 100 ms; `stubborn` makes it ignore SIGINT and SIGTERM. `opts` is the worker's spawn
 * options, as source text.
 */
export function workerRunner(dir, opts, { stubborn = false, broken = false } = {}) {
  // A stubborn worker acknowledges each signal (worker.ack) and keeps going; a broken one never starts.
  const ack = "fs.appendFileSync('worker.ack',String(Date.now())+'\\n')";
  const worker = broken ? 'process.exit(3)' : `const fs=require('fs');${stubborn ? `process.on('SIGINT',()=>${ack});process.on('SIGTERM',()=>${ack});` : ''}fs.writeFileSync('worker.pid',String(process.pid));setInterval(()=>fs.writeFileSync('worker.beat',String(Date.now())),100);`;
  write(dir, 'runner.mjs', `import { spawn } from 'node:child_process';\nimport fs from 'node:fs';\nfs.writeFileSync('runner.pid', String(process.pid));\nspawn(process.execPath, ['-e', ${JSON.stringify(worker)}], ${opts});\nsetInterval(() => {}, 1000);\n`);
}

/** Kill what a fixture left behind, whether or not its worker ever started: the runner's group, then the worker. */
export function cleanupRunner(dir) {
  const pid = (f) => { try { return Number(fs.readFileSync(path.join(dir, f), 'utf8')) || null; } catch { return null; } };
  const runner = pid('runner.pid');
  if (runner) {
    try { process.kill(-runner, 'SIGKILL'); } catch { /* not a group leader, or gone */ }
    try { process.kill(runner, 'SIGKILL'); } catch { /* gone */ }
  }
  const worker = pid('worker.pid');
  if (worker) killWorker(worker);
}

/** Whether a process is gone (polled; the runner's parent reaps it). */
export async function gone(pid, ms = 5000) {
  for (const t = Date.now(); Date.now() - t < ms; await sleep(50)) {
    try { process.kill(pid, 0); } catch { return true; }
  }
  return false;
}

/** The worker's pid once it has written it. */
export async function workerPid(dir, ms = 10000) {
  const file = path.join(dir, 'worker.pid');
  for (const t = Date.now(); Date.now() - t < ms; await sleep(50)) {
    const s = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (s) return Number(s);
  }
  throw new Error('the worker never started');
}

/** True when the worker's heartbeat has stopped (a zombie writes nothing, so this never mistakes one for alive). */
export async function workerStopped(dir) {
  const file = path.join(dir, 'worker.beat');
  await sleep(300);
  const a = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  await sleep(600);
  const b = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  return a === b;
}

export function killWorker(pid) {
  try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
}
