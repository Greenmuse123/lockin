// Regression tests for the forty-third independent code review (one test per finding).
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

test('R43-1: a link whose target passes through a skipped folder by a folder link is still left out', async (t) => {
  const dir = await repo();
  await cli(dir, ['new', '--quick', 'nested links']);
  const rd = runDir(dir);
  write(dir, 'archive/spec.md', 'SKIPPED-SPEC\n');
  write(dir, 'docs/other.md', 'SIBLING-DOC\n');
  fs.mkdirSync(path.join(dir, 'aliases'));
  // published (inside the skipped 02-spec) -> archive; aliases/latest -> 02-spec/published; docs/current.md -> aliases/latest/spec.md
  if (!link(t, path.join(dir, 'archive'), path.join(dir, rd, '02-spec', 'published'), dirType)) return;
  if (!link(t, path.join(dir, rd, '02-spec', 'published'), path.join(dir, 'aliases', 'latest'), dirType)) return;
  if (!link(t, path.join(dir, 'aliases', 'latest', 'spec.md'), path.join(dir, 'docs', 'current.md'), 'file')) return;
  keepPrompt(dir, 'planner');
  declare(dir, '03-slice', 'docs/');
  const r = await cli(dir, ['dispatch', 'planner']);
  assert.equal(r.code, 0, r.err);
  const prompt = read(dir, 'prompt.txt');
  assert.match(prompt, /SIBLING-DOC/);
  assert.doesNotMatch(prompt, /SKIPPED-SPEC/);
});

test('R43-2: a leading alias does not make a `..` after a link skip a required shared file', { skip: WIN && 'POSIX applies `..` after each component' }, async () => {
  const dir = await repo();
  await cli(dir, ['new', '--quick', 'aliased policy']);
  const rd = runDir(dir);
  fs.mkdirSync(path.join(dir, 'docs', 'v2'), { recursive: true });
  fs.symlinkSync(path.join(dir, 'docs', 'v2'), path.join(dir, rd, 'current'));
  fs.symlinkSync(path.join(dir, rd), path.join(dir, 'run-alias'));
  keepPrompt(dir, 'planner');
  declare(dir, '03-slice', 'run-alias/current/../02-spec/policy.md');
  const missing = await cli(dir, ['dispatch', 'planner']);
  assert.notEqual(missing.code, 0, 'a missing shared policy is reported, not skipped');
  assert.match(missing.err, /required input missing/);
  write(dir, 'docs/02-spec/policy.md', 'SHARED-POLICY\n');
  assert.equal((await cli(dir, ['dispatch', 'planner'])).code, 0);
  assert.match(read(dir, 'prompt.txt'), /SHARED-POLICY/);
});

test('R43-3: a CLAUDE.md linked to AGENTS.md keeps the original bytes when init fails late', async (t) => {
  const dir = tmpDir();
  write(dir, 'AGENTS.md', 'ORIGINAL AGENTS\n');
  if (!link(t, path.join(dir, 'AGENTS.md'), path.join(dir, 'CLAUDE.md'), 'file')) return;
  if (!link(t, path.join(tmpDir('lockin elsewhere '), 'gemini.md'), path.join(dir, 'GEMINI.md'), 'file')) return; // dangling: a late failure
  const r = await cli(dir, ['init', '--gemini']);
  assert.equal(r.code, 1);
  assert.match(r.err, /rolled back/);
  assert.equal(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'), 'ORIGINAL AGENTS\n', 'no managed block left behind');
  assert.ok(fs.lstatSync(path.join(dir, 'CLAUDE.md')).isSymbolicLink(), 'the link survives');

  // Without the late failure, the linked CLAUDE.md counts as already importing AGENTS.md.
  fs.rmSync(path.join(dir, 'GEMINI.md'));
  fs.rmSync(path.join(dir, 'factory'), { recursive: true, force: true });
  assert.equal((await cli(dir, ['init'])).code, 0);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'), /^@AGENTS\.md/m, 'AGENTS.md does not import itself');
});

test('R43-4: init refuses to edit a UTF-16 AGENTS.md and leaves its bytes as they were', async () => {
  const dir = tmpDir();
  const original = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('# Our agents\n', 'utf16le')]);
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), original);
  const r = await cli(dir, ['init']);
  assert.equal(r.code, 1);
  assert.match(r.err, /AGENTS\.md is not UTF-8 text/);
  assert.match(r.err, /rolled back/);
  assert.ok(fs.readFileSync(path.join(dir, 'AGENTS.md')).equals(original), 'the original bytes');
  assert.equal(fs.existsSync(path.join(dir, 'factory', 'config.json')), false, 'what init created was removed');
});

test('R43-5: a folder already occupying the next run name is never reused', async (t) => {
  const dir = await repo();
  assert.equal((await cli(dir, ['new', 'first'])).code, 0);
  const elsewhere = path.join(dir, 'factory', 'elsewhere');
  write(dir, 'factory/elsewhere/marker.txt', 'MARKER\n');
  // A folder link is not listed as a run, so it occupies the name `new` chooses next.
  if (!link(t, elsewhere, path.join(dir, 'factory', 'runs', '002-release'), dirType)) return;
  const n = await cli(dir, ['new', 'release']);
  assert.notEqual(n.code, 0);
  assert.match(n.err, /already exists/);
  assert.deepEqual(fs.readdirSync(elsewhere), ['marker.txt'], 'nothing was written into the occupied folder');
});
