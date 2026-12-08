// Regression tests for the fortieth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { advanceTo, cli, read, repo, runDir, tmpDir, write } from './helpers.mjs';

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
const events = (dir, rd) => read(dir, `${rd}/ledger.ndjson`).trim().split('\n').map(JSON.parse);

test('R40-1: a passed artifact moved outside and linked back with the same bytes is drift for status and check', async (t) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '02-spec');
  const grill = path.join(dir, rd, '01-grill', 'grill.md');
  const outside = path.join(tmpDir('lockin shared '), 'grill.md');
  fs.copyFileSync(grill, outside);
  fs.rmSync(grill);
  if (!linkFile(t, outside, grill)) return;
  const s = JSON.parse((await cli(dir, ['status', '--json'])).out);
  assert.deepEqual(s.drift, ['01-grill'], 'the external file is never hashed as the artifact');
  const c = await cli(dir, ['check']);
  assert.notEqual(c.code, 0);
  assert.match(c.out + c.err, /01-grill/);
});

test('R40-2: a directory input leaves out a child linked to a skipped spec and keeps its siblings', async (t) => {
  const dir = await repo();
  await cli(dir, ['new', '--quick', 'folder input']);
  const rd = runDir(dir);
  write(dir, `${rd}/02-spec/spec.md`, 'SKIPPED-SPEC\n');
  write(dir, 'docs/other.md', 'SIBLING-DOC\n');
  if (!linkFile(t, path.join(dir, rd, '02-spec', 'spec.md'), path.join(dir, 'docs', 'current-spec.md'))) return;
  keepPrompt(dir, 'planner');
  declare(dir, '03-slice', 'docs/');
  const r = await cli(dir, ['dispatch', 'planner']);
  assert.equal(r.code, 0, r.err);
  const prompt = read(dir, 'prompt.txt');
  assert.match(prompt, /SIBLING-DOC/);
  assert.doesNotMatch(prompt, /SKIPPED-SPEC/);
});

test('R40-3: a `.` in an input named under a skipped stage does not change whether it is skipped', { skip: WIN && 'POSIX resolves `.` through links' }, async () => {
  const dir = await repo();
  await cli(dir, ['new', '--quick', 'dot spelling']);
  const rd = runDir(dir);
  write(dir, 'docs/policy.md', 'DOCS-POLICY\n');
  fs.symlinkSync(path.join(dir, 'docs'), path.join(dir, rd, '02-spec', 'ref'));
  keepPrompt(dir, 'planner');
  for (const spelled of ['{run}/02-spec/ref/policy.md', '{run}/02-spec/ref/./policy.md']) {
    const f = path.join(dir, 'factory', 'stages', '03-slice', 'CONTEXT.md');
    const before = fs.readFileSync(f, 'utf8');
    declare(dir, '03-slice', spelled);
    assert.equal((await cli(dir, ['dispatch', 'planner'])).code, 0);
    assert.doesNotMatch(read(dir, 'prompt.txt'), /DOCS-POLICY/, spelled);
    fs.writeFileSync(f, before);
  }
});

test('R40-4: a CURRENT that is a link is refused, dangling or not, by new, status and check', async (t) => {
  const dir = await repo();
  assert.equal((await cli(dir, ['new', 'first'])).code, 0);
  const current = path.join(dir, 'factory', 'runs', 'CURRENT');
  const shared = tmpDir('lockin shared ');
  fs.rmSync(current);
  if (!linkFile(t, path.join(shared, 'pointer.txt'), current)) return; // dangling
  const n = await cli(dir, ['new', 'second']);
  assert.notEqual(n.code, 0);
  assert.match(n.err, /CURRENT must be a regular file/);
  assert.equal(fs.existsSync(path.join(shared, 'pointer.txt')), false, 'nothing was created through the link');
  fs.writeFileSync(path.join(shared, 'pointer.txt'), 'OUTSIDE-POINTER\n'); // now it leads to a real file
  const s = await cli(dir, ['status']);
  assert.notEqual(s.code, 0);
  assert.doesNotMatch(s.out + s.err, /OUTSIDE-POINTER/);
  const c = await cli(dir, ['check']);
  assert.notEqual(c.code, 0);
  assert.match(c.out + c.err, /ledgers-intact .*CURRENT (must be a regular file|$)|outside the repo root.*CURRENT/m);
  assert.doesNotMatch(c.out + c.err, /OUTSIDE-POINTER/);
  // R41 review: a valid run id behind the link is still refused, so run selection itself is tested.
  fs.writeFileSync(path.join(shared, 'pointer.txt'), '001-first\n');
  assert.ok(fs.existsSync(path.join(dir, 'factory', 'runs', '001-first')), 'the pointer names a real local run');
  const v = await cli(dir, ['status']);
  assert.notEqual(v.code, 0);
  assert.match(v.err, /CURRENT/);
});

test('R40-5: a gate refused for a linked artifact records its gate_fail', async (t) => {
  const dir = await repo();
  await cli(dir, ['new', 'linked grill']);
  const rd = runDir(dir);
  const outside = path.join(tmpDir('lockin shared '), 'grill.md');
  fs.writeFileSync(outside, '# Grill\n');
  if (!linkFile(t, outside, path.join(dir, rd, '01-grill', 'grill.md'))) return;
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /is a symlink/);
  assert.equal(events(dir, rd).filter((e) => e.type === 'gate_fail').length, 1);
});
