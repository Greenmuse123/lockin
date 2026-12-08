// Regression tests for the forty-ninth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { treeFingerprint } from '../src/lib/fingerprint.mjs';
import { cli, read, repo, runDir, tmpDir, write } from './helpers.mjs';

const WIN = process.platform === 'win32';
const POSIX_ONLY = WIN && 'POSIX permissions, `..` and FIFOs';
const NOT_ROOT = process.getuid && process.getuid() === 0 && 'root ignores permissions';

function keepPrompt(dir, role) {
  write(dir, 'keep-prompt.mjs', "import fs from 'node:fs'; let d = ''; process.stdin.on('data', (c) => (d += c)).on('end', () => fs.writeFileSync('prompt.txt', d));\n");
  const cfg = JSON.parse(read(dir, 'factory/config.json'));
  cfg.adapters.keep = { cmd: 'node', args: ['keep-prompt.mjs'], model: 'acme/alpha' };
  cfg.roles[role] = 'keep';
  write(dir, 'factory/config.json', JSON.stringify(cfg, null, 2));
}
const contract = (dir) => path.join(dir, 'factory', 'stages', '03-slice', 'CONTEXT.md');
const declare = (dir, input) => {
  const f = contract(dir);
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('inputs:\n', `inputs:\n  - ${input}\n`));
};
async function quick(title) {
  const dir = await repo();
  await cli(dir, ['new', '--quick', title]);
  keepPrompt(dir, 'planner');
  return { dir, rd: runDir(dir) };
}
const prompt = (dir) => (fs.existsSync(path.join(dir, 'prompt.txt')) ? read(dir, 'prompt.txt') : '');

test('R49-1: a run folder that can be searched but not listed still skips a crossed stage link', { skip: POSIX_ONLY || NOT_ROOT }, async (t) => {
  const { dir, rd } = await quick('unlistable run');
  const spec = path.join(dir, rd, '02-spec');
  fs.rmSync(spec, { recursive: true, force: true });
  write(dir, 'releases/current/spec.md', 'SPEC\n');
  write(dir, 'releases/policy.md', 'RELEASE-POLICY\n');
  fs.symlinkSync(path.join(dir, 'releases', 'current'), spec);
  declare(dir, '{run}/02-spec/../policy.md?');
  fs.chmodSync(path.join(dir, rd), 0o311); // search, no listing
  t.after(() => fs.chmodSync(path.join(dir, rd), 0o755));
  const r = await cli(dir, ['dispatch', 'planner']);
  assert.equal(r.code, 0, r.err);
  assert.match(prompt(dir), /quick-lane run/, 'a prompt was produced');
  assert.doesNotMatch(prompt(dir), /RELEASE-POLICY/);
});

test('R49-2: a dangling child of a required folder, reached through a stage link, is named', async () => {
  const { dir, rd } = await quick('dangling child');
  fs.mkdirSync(path.join(dir, 'shared'));
  fs.symlinkSync(path.join(dir, 'shared'), path.join(dir, rd, '02-spec', 'published'), WIN ? 'junction' : 'dir');
  write(dir, 'docs/keep.md', 'KEEP\n');
  fs.symlinkSync(path.join(dir, rd, '02-spec', 'published', 'gone.md'), path.join(dir, 'docs', 'policy.md'));
  const f = contract(dir);
  const before = fs.readFileSync(f, 'utf8');
  declare(dir, 'docs/');
  const req = await cli(dir, ['dispatch', 'planner']);
  assert.notEqual(req.code, 0);
  assert.match(req.err, /required input missing: docs\/policy\.md/);
  fs.writeFileSync(f, before);
  declare(dir, 'docs/?');
  assert.equal((await cli(dir, ['dispatch', 'planner'])).code, 0);
  assert.match(prompt(dir), /KEEP/);
});

test('R49-3: a FIFO in the tree stops the proof until it is excluded', { skip: POSIX_ONLY }, () => {
  const dir = tmpDir();
  write(dir, 'a.txt', 'A\n');
  execFileSync('mkfifo', [path.join(dir, 'events.fifo')]);
  assert.throws(() => treeFingerprint(dir), /events\.fifo is not a file, folder or link/);
  assert.doesNotThrow(() => treeFingerprint(dir, ['events.fifo']));
});

test('R49-4: `/./` at the end still looks `.` up inside the folder', { skip: POSIX_ONLY || NOT_ROOT }, async (t) => {
  const { dir, rd } = await quick('dot slash permission');
  fs.mkdirSync(path.join(dir, 'docs', 'private'), { recursive: true });
  fs.symlinkSync(path.join(dir, 'docs'), path.join(dir, rd, '02-spec', 'published'));
  fs.chmodSync(path.join(dir, 'docs', 'private'), 0o000);
  t.after(() => fs.chmodSync(path.join(dir, 'docs', 'private'), 0o755));
  declare(dir, '{run}/02-spec/published/private/./');
  const r = await cli(dir, ['dispatch', 'planner']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /cannot be looked up: EACCES/);
});

test('R49-5: a hook with a nonbreaking space is told to replace it', async () => {
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, '#!/bin/sh\nexec node factory/lockin.mjs check --staged #snapshot\n');
  fs.chmodSync(file, 0o755);
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /Replace it with an ASCII space or tab/);
});
