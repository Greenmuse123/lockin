// Regression tests for the thirty-ninth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { insideRoot } from '../src/lib/core.mjs';
import { openRun } from '../src/lib/factory.mjs';
import { lockedSlices } from '../src/lib/gates.mjs';
import { APPROVE_ENV, GRILL, SLICES, SPEC, advanceTo, cli, read, repo, runDir, tmpDir, write } from './helpers.mjs';

const WIN = process.platform === 'win32';

function keepPrompt(dir, role) {
  write(dir, 'keep-prompt.mjs', "import fs from 'node:fs'; let d = ''; process.stdin.on('data', (c) => (d += c)).on('end', () => fs.writeFileSync('prompt.txt', d));\n");
  const cfg = JSON.parse(read(dir, 'factory/config.json'));
  cfg.adapters.keep = { cmd: 'node', args: ['keep-prompt.mjs'], model: 'acme/alpha' };
  cfg.roles[role] = 'keep';
  write(dir, 'factory/config.json', JSON.stringify(cfg, null, 2));
}
const declare = (dir, stage, input) => {
  const f = path.join(dir, 'factory', 'stages', stage, 'CONTEXT.md');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('inputs:\n', `inputs:\n  - ${input}\n`));
};
const linkFile = (t, target, at) => {
  try { fs.symlinkSync(target, at, 'file'); return true; } catch (e) { t.skip(`cannot create a file link here (${e.code})`); return false; }
};
async function gateThrough(dir) {
  const r = await cli(dir, ['gate'], { env: APPROVE_ENV });
  if (r.code === 3) {
    assert.equal((await cli(dir, ['approve'], { env: APPROVE_ENV })).code, 0);
    assert.equal((await cli(dir, ['gate'])).code, 0);
  } else assert.equal(r.code, 0, r.err);
}

test('R39-1: on POSIX a backslash is part of a filename, so a linked `notes\\` is checked like any file', { skip: WIN && 'a backslash separates components on Windows' }, async () => {
  const dir = await repo();
  const outside = path.join(tmpDir('lockin outside '), 'secret.md');
  fs.writeFileSync(outside, 'OUTSIDE-SECRET\n');
  fs.symlinkSync(outside, `${dir}/notes\\`);
  assert.throws(() => insideRoot(dir, 'notes\\'), /outside the repo root/);
  await cli(dir, ['new', 'probe']);
  keepPrompt(dir, 'griller');
  declare(dir, '01-grill', 'notes\\');
  const r = await cli(dir, ['dispatch', 'griller']);
  assert.notEqual(r.code, 0);
  assert.equal(fs.existsSync(path.join(dir, 'prompt.txt')), false, 'the adapter never started');
});

test('R39-2: a file linked straight to a skipped spec stays out of a quick-lane prompt', async (t) => {
  const dir = await repo();
  await cli(dir, ['new', '--quick', 'direct link']);
  const rd = runDir(dir);
  write(dir, `${rd}/02-spec/spec.md`, 'SKIPPED-SPEC\n');
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  if (!linkFile(t, path.join(dir, rd, '02-spec', 'spec.md'), path.join(dir, 'docs', 'current-spec.md'))) return;
  keepPrompt(dir, 'planner');
  declare(dir, '03-slice', 'docs/current-spec.md');
  const r = await cli(dir, ['dispatch', 'planner']);
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(read(dir, 'prompt.txt'), /SKIPPED-SPEC/);
});

test('R39-3: a `..` after a link in a declared input is resolved where the kernel goes, never skipped by spelling', { skip: WIN && 'POSIX applies `..` after each component' }, async () => {
  const dir = await repo();
  await cli(dir, ['new', '--quick', 'shared policy']);
  const rd = runDir(dir);
  fs.mkdirSync(path.join(dir, 'docs', 'v2'), { recursive: true });
  fs.symlinkSync(path.join(dir, 'docs', 'v2'), path.join(dir, rd, 'current'));
  keepPrompt(dir, 'planner');
  declare(dir, '03-slice', '{run}/current/../02-spec/policy.md');
  const missing = await cli(dir, ['dispatch', 'planner']);
  assert.notEqual(missing.code, 0, 'a missing shared policy is reported, not skipped');
  assert.match(missing.err, /required input missing/);
  write(dir, 'docs/02-spec/policy.md', 'SHARED-POLICY\n');
  assert.equal((await cli(dir, ['dispatch', 'planner'])).code, 0);
  assert.match(read(dir, 'prompt.txt'), /SHARED-POLICY/);
});

test('R39-4: a gated slices.json moved outside and linked back never reaches the builder', async (t) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '04-build');
  const slices = path.join(dir, rd, '03-slice', 'slices.json');
  const outside = path.join(tmpDir('lockin planning '), 'slices.json');
  fs.copyFileSync(slices, outside); // the same bytes: drift and hash checks alone cannot tell
  fs.rmSync(slices);
  if (!linkFile(t, outside, slices)) return;
  keepPrompt(dir, 'builder');
  const r = await cli(dir, ['dispatch', 'builder', '--slice', 'greet']);
  assert.notEqual(r.code, 0);
  // R40-1: a linked artifact no longer hashes as its target, so the passed gate reports drift first.
  assert.match(r.err, /outside the repo root|artifacts changed after their gate passed: 03-slice/);
  assert.equal(fs.existsSync(path.join(dir, 'prompt.txt')), false, 'the builder never started');
});

test('R39-5: `new` and `check` refuse run evidence linked outside the repo, like dispatch', async (t) => {
  const dir = await repo();
  const shared = tmpDir('lockin shared runs ');
  const runs = path.join(dir, 'factory', 'runs');
  fs.rmSync(runs, { recursive: true, force: true });
  try {
    fs.symlinkSync(shared, runs, WIN ? 'junction' : 'dir');
  } catch (e) {
    return t.skip(`cannot link a folder here (${e.code})`);
  }
  const n = await cli(dir, ['new', 'outside']);
  assert.notEqual(n.code, 0, 'new refuses a runs folder linked outside');
  assert.match(n.err, /outside the repo root/);
  assert.deepEqual(fs.readdirSync(shared), [], 'nothing was written to shared storage');

  const fresh = await repo();
  assert.equal((await cli(fresh, ['new', 'ours'])).code, 0);
  const ledger = path.join(fresh, runDir(fresh), 'ledger.ndjson');
  const elsewhere = path.join(tmpDir('lockin evidence '), 'ledger.ndjson');
  fs.copyFileSync(ledger, elsewhere);
  fs.rmSync(ledger);
  if (!linkFile(t, elsewhere, ledger)) return;
  const c = await cli(fresh, ['check']);
  assert.notEqual(c.code, 0);
  assert.doesNotMatch(c.out + c.err, /all ledgers verify/);
  assert.match(c.out + c.err, /run evidence broken: .*outside the repo root/);
});

test('R39-6: status totals do not count an unconfirmed exit-127 record as RED', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'upgrade']);
  const rd = runDir(dir);
  write(dir, `${rd}/01-grill/grill.md`, GRILL);
  await gateThrough(dir);
  write(dir, `${rd}/02-spec/spec.md`, SPEC);
  await gateThrough(dir);
  write(dir, `${rd}/03-slice/slices.json`, JSON.stringify(SLICES, null, 2));
  await gateThrough(dir);
  const run = openRun(dir);
  run.log({ type: 'verify', slice: 'greet', ok: false, slicesHash: lockedSlices(run).hash, results: [{ argv: SLICES.slices[0].verify[0], code: 127 }] });
  const all = JSON.parse((await cli(dir, ['status', '--all', '--json'])).out);
  assert.equal(all.totals.red, 0);
});
