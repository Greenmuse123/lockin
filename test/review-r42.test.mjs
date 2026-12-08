// Regression tests for the forty-second independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { advanceTo, cli, read, repo, runDir, tmpDir, write } from './helpers.mjs';

function keepPrompt(dir, role) {
  write(dir, 'keep-prompt.mjs', "import fs from 'node:fs'; let d = ''; process.stdin.on('data', (c) => (d += c)).on('end', () => fs.writeFileSync('prompt.txt', d));\n");
  const cfg = JSON.parse(read(dir, 'factory/config.json'));
  cfg.adapters.keep = { cmd: 'node', args: ['keep-prompt.mjs'], model: 'acme/alpha' };
  cfg.roles[role] = 'keep';
  write(dir, 'factory/config.json', JSON.stringify(cfg, null, 2));
}
const linkFile = (t, target, at) => {
  try { fs.symlinkSync(target, at, 'file'); return true; } catch (e) { t.skip(`cannot create a file link here (${e.code})`); return false; }
};

test('R42-1: a folder input spelled `docs/./` leaves out a child that reaches a skipped spec through a link chain', async (t) => {
  for (const folder of ['docs/', 'docs/./']) {
    const dir = await repo();
    await cli(dir, ['new', '--quick', 'link chain']);
    const rd = runDir(dir);
    write(dir, 'archive/spec.md', 'SKIPPED-SPEC\n');
    write(dir, 'docs/other.md', 'SIBLING-DOC\n');
    if (!linkFile(t, path.join(dir, 'archive', 'spec.md'), path.join(dir, rd, '02-spec', 'spec.md'))) return;
    if (!linkFile(t, path.join(dir, rd, '02-spec', 'spec.md'), path.join(dir, 'docs', 'current-spec.md'))) return;
    keepPrompt(dir, 'planner');
    const f = path.join(dir, 'factory', 'stages', '03-slice', 'CONTEXT.md');
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('inputs:\n', `inputs:\n  - ${folder}\n`));
    const r = await cli(dir, ['dispatch', 'planner']);
    assert.equal(r.code, 0, r.err);
    const prompt = read(dir, 'prompt.txt');
    assert.match(prompt, /SIBLING-DOC/, folder);
    assert.doesNotMatch(prompt, /SKIPPED-SPEC/, folder);
  }
});

test('R42-2: init refuses a dangling link it would write through, and rollback keeps the link', async (t) => {
  const dir = tmpDir();
  const target = path.join(tmpDir('lockin elsewhere '), 'agents-target.md');
  if (!linkFile(t, target, path.join(dir, 'AGENTS.md'))) return; // dangling
  fs.mkdirSync(path.join(dir, 'factory', 'config.json'), { recursive: true }); // a later write fails too
  const r = await cli(dir, ['init']);
  assert.equal(r.code, 1);
  assert.match(r.err, /rolled back/);
  assert.ok(fs.lstatSync(path.join(dir, 'AGENTS.md')).isSymbolicLink(), 'the user\'s link survives');
  assert.equal(fs.existsSync(target), false, 'its target was never created');
});

test('R42-3: prove refuses a dangling manifest link and creates nothing at its target', async (t) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '05-prove');
  assert.equal((await cli(dir, ['prove'])).code, 0);
  const proofs = path.join(dir, rd, 'proofs');
  const name = fs.readdirSync(proofs).find((f) => f.endsWith('.json'));
  fs.rmSync(path.join(proofs, name));
  const outside = path.join(tmpDir('lockin shared '), name);
  if (!linkFile(t, outside, path.join(proofs, name))) return; // dangling, where the same tree's manifest goes
  const p = await cli(dir, ['prove']);
  assert.notEqual(p.code, 0);
  assert.match(p.err, /reached through a link/);
  assert.equal(fs.existsSync(outside), false, 'nothing was written through the link');
});

test('R42-4: an abbreviated run id matching two runs is refused; an occupied run folder name is never reused', async () => {
  const dir = await repo();
  assert.equal((await cli(dir, ['new', 'alpha'])).code, 0);
  fs.mkdirSync(path.join(dir, 'factory', 'runs', '001-beta')); // as two concurrent `new` commands would leave
  const s = await cli(dir, ['status', '--run', '001']);
  assert.notEqual(s.code, 0);
  assert.match(s.err, /ambiguous: 001-alpha, 001-beta/);
  assert.equal((await cli(dir, ['status', '--run', '001-alpha'])).code, 0, 'a full id still selects');

  const fresh = await repo();
  assert.equal((await cli(fresh, ['new', 'first'])).code, 0);
  fs.writeFileSync(path.join(fresh, 'factory', 'runs', '002-release'), 'NOT-A-RUN\n'); // occupies the next name
  const n = await cli(fresh, ['new', 'release']);
  assert.notEqual(n.code, 0);
  assert.match(n.err, /already exists/);
  assert.equal(read(fresh, 'factory/runs/002-release'), 'NOT-A-RUN\n');
});
