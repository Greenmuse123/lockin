// Regression tests for the forty-first independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { APPROVE_ENV, advanceTo, cli, git, read, repo, runDir, tmpDir, write } from './helpers.mjs';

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

test('R41-1: a proof manifest moved outside and linked back is refused by check and gate 06; prove never writes through a link', async (t) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '06-ship');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'greet');
  const proofs = path.join(dir, rd, 'proofs');
  const name = fs.readdirSync(proofs).find((f) => f.endsWith('.json'));
  const outside = path.join(tmpDir('lockin shared '), name);
  fs.copyFileSync(path.join(proofs, name), outside); // the same bytes: only the link gives it away
  fs.rmSync(path.join(proofs, name));
  if (!linkFile(t, outside, path.join(proofs, name))) return;
  const c = await cli(dir, ['check']);
  assert.notEqual(c.code, 0);
  assert.match(c.out + c.err, /reached through a link/);
  write(dir, `${rd}/06-ship/ship.md`, `# Ship\nCommit ${git(dir, 'rev-parse', 'HEAD')}\n`);
  const g = await cli(dir, ['gate'], { env: APPROVE_ENV });
  assert.equal(g.code, 1);
  // R42-3: the manifest refusal is a direct gate failure, not only the later artifacts-intact check.
  assert.match(g.err, /^  - proof manifest \S+ is reached through a link/m);

  // prove at 05 with the proofs folder linked to shared storage writes nothing there.
  const fresh = await repo();
  const frd = await advanceTo(fresh, '05-prove');
  const shared = tmpDir('lockin shared proofs ');
  const fproofs = path.join(fresh, frd, 'proofs');
  fs.rmSync(fproofs, { recursive: true, force: true });
  try {
    fs.symlinkSync(shared, fproofs, WIN ? 'junction' : 'dir');
  } catch (e) {
    return t.skip(`cannot link a folder here (${e.code})`);
  }
  const p = await cli(fresh, ['prove']);
  assert.notEqual(p.code, 0);
  assert.match(p.err, /reached through a link/);
  assert.deepEqual(fs.readdirSync(shared), [], 'the external destination is untouched');
});

test('R41-2: a folder input leaves out a child that reaches a skipped spec through a chain of links', async (t) => {
  const dir = await repo();
  await cli(dir, ['new', '--quick', 'link chain']);
  const rd = runDir(dir);
  write(dir, 'archive/spec.md', 'SKIPPED-SPEC\n');
  write(dir, 'docs/other.md', 'SIBLING-DOC\n');
  if (!linkFile(t, path.join(dir, 'archive', 'spec.md'), path.join(dir, rd, '02-spec', 'spec.md'))) return;
  if (!linkFile(t, path.join(dir, rd, '02-spec', 'spec.md'), path.join(dir, 'docs', 'current-spec.md'))) return;
  keepPrompt(dir, 'planner');
  declare(dir, '03-slice', 'docs/');
  const r = await cli(dir, ['dispatch', 'planner']);
  assert.equal(r.code, 0, r.err);
  const prompt = read(dir, 'prompt.txt');
  assert.match(prompt, /SIBLING-DOC/);
  assert.doesNotMatch(prompt, /SKIPPED-SPEC/);
});

test('R41-3: run 1000 does not make the next run reuse it', async () => {
  const dir = await repo();
  const runs = path.join(dir, 'factory', 'runs');
  fs.mkdirSync(path.join(runs, '999-before'), { recursive: true });
  fs.mkdirSync(path.join(runs, '1000-release'), { recursive: true });
  fs.writeFileSync(path.join(runs, '1000-release', 'ledger.ndjson'), 'ORIGINAL-LEDGER\n');
  const n = await cli(dir, ['new', 'release']);
  assert.equal(n.code, 0, n.err);
  assert.equal(read(dir, 'factory/runs/1000-release/ledger.ndjson'), 'ORIGINAL-LEDGER\n', 'the existing run is untouched');
  assert.ok(fs.existsSync(path.join(runs, '1001-release', 'ledger.ndjson')), 'the new run is 1001');
  assert.equal(read(dir, 'factory/runs/CURRENT').trim(), '1001-release');
});

test('R41-4: plain status reports a drifted slices.json at 04-build and exits cleanly', async (t) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '04-build');
  const slices = path.join(dir, rd, '03-slice', 'slices.json');
  const outside = path.join(tmpDir('lockin planning '), 'slices.json');
  fs.copyFileSync(slices, outside);
  fs.rmSync(slices);
  if (!linkFile(t, outside, slices)) return;
  const s = await cli(dir, ['status']);
  assert.equal(s.code, 0, s.err);
  assert.match(s.out, /DRIFT: 03-slice/);
});
