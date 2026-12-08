// Regression tests for the thirty-eighth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cli, read, repo, runDir, tmpDir, write } from './helpers.mjs';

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

test('R38-1: a run ledger linked outside the repo is refused before the adapter starts', async (t) => {
  const dir = await repo();
  assert.equal((await cli(dir, ['new', '--quick', 'ours'])).code, 0);
  const ledger = path.join(dir, runDir(dir), 'ledger.ndjson');
  // A genuine ledger of a run with the same id, kept outside (a shared evidence folder).
  const outside = path.join(tmpDir('lockin evidence '), 'ledger.ndjson');
  fs.copyFileSync(ledger, outside);
  fs.rmSync(ledger);
  if (!linkFile(t, outside, ledger)) return;
  keepPrompt(dir, 'planner');
  const before = fs.readFileSync(outside, 'utf8');
  const r = await cli(dir, ['dispatch', 'planner']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /outside the repo root/);
  assert.equal(fs.existsSync(path.join(dir, 'prompt.txt')), false, 'the adapter never started');
  assert.equal(fs.readFileSync(outside, 'utf8'), before, 'nothing was appended to the outside ledger');
});

test('R38-2: a skipped-stage input that links elsewhere in the repo stays omitted', async (t) => {
  const dir = await repo();
  await cli(dir, ['new', '--quick', 'linked out']);
  const rd = runDir(dir);
  write(dir, 'docs/shared-design.md', 'SHARED-DESIGN\n');
  fs.mkdirSync(path.join(dir, rd, '02-spec'), { recursive: true });
  if (!linkFile(t, path.join(dir, 'docs', 'shared-design.md'), path.join(dir, rd, '02-spec', 'spec.md'))) return;
  keepPrompt(dir, 'planner');
  assert.equal((await cli(dir, ['dispatch', 'planner'])).code, 0); // the default contract names {run}/02-spec/spec.md
  assert.doesNotMatch(read(dir, 'prompt.txt'), /SHARED-DESIGN/);
});

test('R38-3: with the skipped folder absent, another folder name is required; an alias to the run still skips', async (t) => {
  const dir = await repo();
  await cli(dir, ['new', '--quick', 'absent spec']);
  const rd = runDir(dir);
  fs.rmSync(path.join(dir, rd, '02-spec'), { recursive: true, force: true });
  keepPrompt(dir, 'planner');
  declare(dir, '03-slice', '{run}/02-SPEC/notes.md');
  const r = await cli(dir, ['dispatch', 'planner']);
  assert.notEqual(r.code, 0, 'never silently dropped');
  assert.match(r.err, /required input missing: .*02-SPEC\/notes\.md/);

  const fresh = await repo();
  await cli(fresh, ['new', '--quick', 'alias']);
  const frd = runDir(fresh);
  fs.rmSync(path.join(fresh, frd, '02-spec'), { recursive: true, force: true });
  try {
    fs.symlinkSync(path.join(fresh, frd), path.join(fresh, 'runalias'), WIN ? 'junction' : 'dir');
  } catch (e) {
    return t.skip(`cannot link a folder here (${e.code})`);
  }
  keepPrompt(fresh, 'planner');
  declare(fresh, '03-slice', 'runalias/02-spec/spec.md');
  const a = await cli(fresh, ["dispatch", "planner"]); assert.equal(a.code, 0, a.err);
});

test('R38-4: a trailing `/.` or `/` on a file is a failed lookup, never the file', { skip: WIN && 'POSIX resolves each component' }, async () => {
  const dir = await repo();
  fs.mkdirSync(path.join(dir, 'reference', 'v1'), { recursive: true });
  write(dir, 'reference/design.md', 'FILE-DESIGN\n');
  for (const spelled of ['reference/v1/../design.md/.', 'reference/v1/../design.md/']) {
    assert.throws(() => fs.readFileSync(`${dir}/${spelled}`), /ENOTDIR/, `the kernel fails ${spelled}`);
  }
  await cli(dir, ['new', 'probe']);
  keepPrompt(dir, 'griller');
  declare(dir, '01-grill', 'reference/v1/../design.md/.?');
  declare(dir, '01-grill', 'reference/v1/../design.md/?');
  assert.equal((await cli(dir, ['dispatch', 'griller'])).code, 0, 'optional: omitted');
  assert.doesNotMatch(read(dir, 'prompt.txt'), /FILE-DESIGN/);
  declare(dir, '01-grill', 'reference/v1/../design.md/.');
  const r = await cli(dir, ['dispatch', 'griller']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /required input missing/);
});

test('R38-5: the verifier skill asks for approval only on exit 3 and acts on failures on exit 1', () => {
  const skill = fs.readFileSync(new URL('../skills/lockin-prove/SKILL.md', import.meta.url), 'utf8');
  assert.match(skill, /Exit 1 means the gate failed.*do not ask for approval/s);
  assert.match(skill, /Exit 3 means it is waiting for approval/);
  assert.doesNotMatch(skill, /fresh verdict.*exits 3/s);
});
