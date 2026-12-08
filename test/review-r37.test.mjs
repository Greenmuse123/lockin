// Regression tests for the thirty-seventh independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { insideRoot } from '../src/lib/core.mjs';
import { APPROVE_ENV, SLICES, cli, read, repo, runDir, tmpDir, write } from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const WIN = process.platform === 'win32';

/** Point a role at an adapter that keeps the whole prompt in prompt.txt. */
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

test('R37-1: a `..` after a missing or non-folder component is a missing input, never the collapsed file', { skip: WIN && 'POSIX applies `..` after each component' }, async () => {
  const dir = await repo();
  write(dir, 'reference/design.md', 'COLLAPSED-DESIGN\n');
  write(dir, 'reference/file-not-folder', 'x\n');
  for (const spelled of ['reference/retired/../design.md', 'reference/file-not-folder/../design.md']) {
    assert.equal(fs.existsSync(`${dir}/${spelled}`), false, `the kernel fails ${spelled}`);
    assert.equal(fs.existsSync(insideRoot(dir, spelled)), false, `insideRoot keeps it unresolvable: ${spelled}`);
  }
  await cli(dir, ['new', 'probe']);
  keepPrompt(dir, 'griller');
  declare(dir, '01-grill', 'reference/retired/../design.md?');
  declare(dir, '01-grill', 'reference/file-not-folder/../design.md?');
  assert.equal((await cli(dir, ['dispatch', 'griller'])).code, 0, 'optional inputs are omitted');
  assert.doesNotMatch(read(dir, 'prompt.txt'), /COLLAPSED-DESIGN/);
  declare(dir, '01-grill', 'reference/retired/../design.md');
  const r = await cli(dir, ['dispatch', 'griller']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /required input missing: reference\/retired\/\.\.\/design\.md/);
});

test('R37-2: the quick-lane title comes from the ledger, not a run.json linked outside', async (t) => {
  const dir = await repo();
  assert.equal((await cli(dir, ['new', '--quick', 'ledger title'])).code, 0);
  const rd = runDir(dir);
  const outside = path.join(tmpDir('lockin outside '), 'run.json');
  fs.writeFileSync(outside, JSON.stringify({ title: 'EXTERNAL-TITLE' }));
  const runJson = path.join(dir, rd, 'run.json');
  const original = fs.readFileSync(runJson, 'utf8');
  fs.rmSync(runJson);
  try {
    fs.symlinkSync(outside, runJson);
  } catch (e) {
    fs.writeFileSync(runJson, original);
    return t.skip(`cannot create a file link here (${e.code})`);
  }
  keepPrompt(dir, 'planner');
  const r = await cli(dir, ['dispatch', 'planner']);
  assert.notEqual(r.code, 0, 'a run whose metadata links outside is refused');
  assert.match(r.err, /outside the repo root/);
  assert.equal(fs.existsSync(path.join(dir, 'prompt.txt')), false, 'nothing was sent');
  // With the real file back, the title in the prompt is the ledger's.
  fs.rmSync(runJson);
  fs.writeFileSync(runJson, JSON.stringify({ ...JSON.parse(original), title: 'EDITED-TITLE' }));
  assert.equal((await cli(dir, ['dispatch', 'planner'])).code, 0);
  const prompt = read(dir, 'prompt.txt');
  assert.match(prompt, /What it is for: "ledger title"/);
  assert.doesNotMatch(prompt, /EDITED-TITLE|EXTERNAL-TITLE/);
});

test('R37-3a: a link to a skipped stage folder is still skipped in a quick-lane prompt', { skip: WIN && 'directory symlinks need privileges on Windows' }, async () => {
  const dir = await repo();
  await cli(dir, ['new', '--quick', 'linked spec']);
  const rd = runDir(dir);
  write(dir, `${rd}/02-spec/spec.md`, 'SKIPPED-SPEC\n');
  fs.symlinkSync(path.join(dir, rd, '02-spec'), path.join(dir, 'spec-link'));
  keepPrompt(dir, 'planner');
  declare(dir, '03-slice', 'spec-link/spec.md');
  assert.equal((await cli(dir, ['dispatch', 'planner'])).code, 0);
  assert.doesNotMatch(read(dir, 'prompt.txt'), /SKIPPED-SPEC/);
});

test('R37-3b: a case-distinct folder beside a skipped stage folder is not skipped', { skip: !WIN && 'Windows per-folder case sensitivity' }, async (t) => {
  const dir = await repo();
  // Set before the run exists: new folders inherit it (fsutil may refuse a folder that has entries).
  const runs = path.join(dir, 'factory', 'runs');
  fs.mkdirSync(runs, { recursive: true });
  try {
    execFileSync('fsutil.exe', ['file', 'setCaseSensitiveInfo', runs, 'enable'], { stdio: 'ignore' });
  } catch {
    return t.skip('per-folder case sensitivity is not available here');
  }
  await cli(dir, ['new', '--quick', 'case spec']);
  const rd = runDir(dir);
  fs.mkdirSync(path.join(dir, rd, '02-spec'), { recursive: true });
  write(dir, `${rd}/02-SPEC/notes.md`, 'DISTINCT-NOTES\n');
  if (fs.existsSync(path.join(dir, rd, '02-spec', 'notes.md'))) return t.skip('the run folder did not become case-sensitive (fsutil may refuse a folder that already has entries)');
  keepPrompt(dir, 'planner');
  declare(dir, '03-slice', '{run}/02-SPEC/notes.md');
  assert.equal((await cli(dir, ['dispatch', 'planner'])).code, 0);
  assert.match(read(dir, 'prompt.txt'), /DISTINCT-NOTES/);
});

test('R37-4: a file whose name starts with two dots is inside the repo', async () => {
  const dir = await repo();
  write(dir, '..notes.md', 'DOTS\n');
  assert.equal(fs.readFileSync(insideRoot(dir, '..notes.md'), 'utf8'), 'DOTS\n');
  assert.throws(() => insideRoot(dir, '../outside.md'), /escapes the repo root/);
});

test('R37-5: the verifier skill gives the gate, approve, gate sequence', () => {
  const skill = read(ROOT, 'skills/lockin-prove/SKILL.md');
  assert.match(skill, /Exit 3 means it is waiting for approval.*runs `node factory\/lockin\.mjs approve`, then the orchestrator runs `gate` again, which advances the run to 06-ship/s);
  assert.match(skill, /Exit 1 means the gate failed \(a REWORK verdict.*act on the reported failures, do not ask for approval/s);
});

void APPROVE_ENV; void SLICES;
