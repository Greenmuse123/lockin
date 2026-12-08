// Regression tests for the forty-fourth independent code review (one test per finding).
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
const link = (t, target, at, type) => {
  try { fs.symlinkSync(target, at, type); return true; } catch (e) { t.skip(`cannot create a link here (${e.code})`); return false; }
};
const dirType = WIN ? 'junction' : 'dir';

test('R44-1: a read-only file that init cannot edit does not stop rollback of the others', async (t) => {
  const dir = tmpDir();
  write(dir, 'AGENTS.md', 'ORIGINAL AGENTS\n');
  write(dir, 'CLAUDE.md', 'our notes\n');
  fs.chmodSync(path.join(dir, 'CLAUDE.md'), 0o444);
  t.after(() => fs.chmodSync(path.join(dir, 'CLAUDE.md'), 0o644));
  try { fs.appendFileSync(path.join(dir, 'CLAUDE.md'), ''); return t.skip('read-only files are writable here (running as root?)'); } catch { /* read-only, as intended */ }
  const r = await cli(dir, ['init']);
  assert.equal(r.code, 1);
  assert.match(r.err, /rolled back/);
  assert.equal(read(dir, 'AGENTS.md'), 'ORIGINAL AGENTS\n', 'the earlier edit was undone');
  assert.equal(read(dir, 'CLAUDE.md'), 'our notes\n');
});

test('R44-2: a `v1/..` inside a link target does not hide a crossing through a skipped folder', async (t) => {
  const dir = await repo();
  await cli(dir, ['new', '--quick', 'nested links']);
  const rd = runDir(dir);
  write(dir, 'archive/spec.md', 'SKIPPED-SPEC\n');
  fs.mkdirSync(path.join(dir, 'archive', 'v1'));
  write(dir, 'docs/other.md', 'SIBLING-DOC\n');
  fs.mkdirSync(path.join(dir, 'aliases'));
  if (!link(t, path.join(dir, 'archive'), path.join(dir, rd, '02-spec', 'published'), dirType)) return;
  if (!link(t, path.join(dir, rd, '02-spec', 'published'), path.join(dir, 'aliases', 'latest'), dirType)) return;
  if (!link(t, `${dir}/aliases/latest/v1/../spec.md`, path.join(dir, 'docs', 'current.md'), 'file')) return;
  keepPrompt(dir, 'planner');
  declare(dir, '03-slice', 'docs/');
  const r = await cli(dir, ['dispatch', 'planner']);
  assert.equal(r.code, 0, r.err);
  const prompt = read(dir, 'prompt.txt');
  assert.match(prompt, /SIBLING-DOC/);
  assert.doesNotMatch(prompt, /SKIPPED-SPEC/);
});

test('R44-3: a `..` inside a file link target resolves where the kernel goes, so a shared policy is required', { skip: WIN && 'POSIX applies `..` after each component' }, async () => {
  const dir = await repo();
  await cli(dir, ['new', '--quick', 'linked policy']);
  const rd = runDir(dir);
  fs.mkdirSync(path.join(dir, 'docs', 'v2'), { recursive: true });
  fs.symlinkSync(path.join(dir, 'docs', 'v2'), path.join(dir, rd, 'current'));
  fs.symlinkSync(`${dir}/${rd}/current/../02-spec/policy.md`, path.join(dir, 'policy.md'));
  keepPrompt(dir, 'planner');
  declare(dir, '03-slice', 'policy.md');
  const missing = await cli(dir, ['dispatch', 'planner']);
  assert.notEqual(missing.code, 0, 'a missing shared policy is reported, not skipped');
  assert.match(missing.err, /required input missing/);
  write(dir, 'docs/02-spec/policy.md', 'SHARED-POLICY\n');
  assert.equal((await cli(dir, ['dispatch', 'planner'])).code, 0);
  assert.match(read(dir, 'prompt.txt'), /SHARED-POLICY/);
});

test('R44-4: a `..` after a missing name or a file is a failed lookup, reported, never skipped', { skip: WIN && 'POSIX applies `..` after each component' }, async () => {
  const dir = await repo();
  await cli(dir, ['new', '--quick', 'failed lookup']);
  const rd = runDir(dir);
  write(dir, `${rd}/02-spec/policy.md`, 'RUN-POLICY\n');
  write(dir, `${rd}/retired-file`, 'x\n');
  keepPrompt(dir, 'planner');
  for (const spelled of ['{run}/retired/../02-spec/policy.md', '{run}/retired-file/../02-spec/policy.md']) {
    const f = path.join(dir, 'factory', 'stages', '03-slice', 'CONTEXT.md');
    const before = fs.readFileSync(f, 'utf8');
    declare(dir, '03-slice', spelled);
    const r = await cli(dir, ['dispatch', 'planner']);
    assert.notEqual(r.code, 0, spelled);
    assert.match(r.err, /required input missing/, spelled);
    fs.writeFileSync(f, before);
  }
});

test('R44-5: init refuses a BOM-less UTF-16 AGENTS.md and leaves its bytes as they were', async () => {
  const dir = tmpDir();
  const original = Buffer.from('# Our agents\n', 'utf16le');
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), original);
  const r = await cli(dir, ['init']);
  assert.equal(r.code, 1);
  assert.match(r.err, /AGENTS\.md is not UTF-8 text/);
  assert.ok(fs.readFileSync(path.join(dir, 'AGENTS.md')).equals(original));
});

test('R44-6: rollback removes a file init created even when a link led init to edit it', async (t) => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'factory'));
  if (!link(t, path.join(dir, 'factory', 'CONTEXT.md'), path.join(dir, 'CLAUDE.md'), 'file')) return; // created by init, then imported through
  if (!link(t, path.join(tmpDir('lockin elsewhere '), 'gemini.md'), path.join(dir, 'GEMINI.md'), 'file')) return; // dangling: a late failure
  const r = await cli(dir, ['init', '--gemini']);
  assert.equal(r.code, 1);
  assert.match(r.err, /rolled back/);
  assert.equal(fs.existsSync(path.join(dir, 'factory', 'CONTEXT.md')), false, 'the created file is gone again');
  assert.ok(fs.lstatSync(path.join(dir, 'CLAUDE.md')).isSymbolicLink(), 'the link survives');
});

test('R44-7: a CLAUDE.md hard-linked to AGENTS.md gets no self-import', async () => {
  const dir = tmpDir();
  write(dir, 'AGENTS.md', '# Ours\n');
  fs.linkSync(path.join(dir, 'AGENTS.md'), path.join(dir, 'CLAUDE.md'));
  assert.equal((await cli(dir, ['init'])).code, 0);
  assert.doesNotMatch(read(dir, 'AGENTS.md'), /^@AGENTS\.md/m);
});
