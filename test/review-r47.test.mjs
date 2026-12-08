// Regression tests for the forty-seventh independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runsLockinCheck } from '../src/commands/factory.mjs';
import { cli, read, repo, runDir, write } from './helpers.mjs';

const WIN = process.platform === 'win32';
const POSIX_ONLY = WIN && 'POSIX resolves `..` and hard links to links';

function keepPrompt(dir, role) {
  write(dir, 'keep-prompt.mjs', "import fs from 'node:fs'; let d = ''; process.stdin.on('data', (c) => (d += c)).on('end', () => fs.writeFileSync('prompt.txt', d));\n");
  const cfg = JSON.parse(read(dir, 'factory/config.json'));
  cfg.adapters.keep = { cmd: 'node', args: ['keep-prompt.mjs'], model: 'acme/alpha' };
  cfg.roles[role] = 'keep';
  write(dir, 'factory/config.json', JSON.stringify(cfg, null, 2));
}
const declare = (dir, input) => {
  const f = path.join(dir, 'factory', 'stages', '03-slice', 'CONTEXT.md');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('inputs:\n', `inputs:\n  - ${input}\n`));
};
async function quick(title) {
  const dir = await repo();
  await cli(dir, ['new', '--quick', title]);
  keepPrompt(dir, 'planner');
  return { dir, rd: runDir(dir) };
}
const prompt = (dir) => (fs.existsSync(path.join(dir, 'prompt.txt')) ? read(dir, 'prompt.txt') : '');

test('R47-1: a hook whose check line ends in a carriage return is unverified, not left as installed', async () => {
  const hook = '#!/bin/sh\nexec node factory/lockin.mjs check --staged\r\n';
  assert.equal(runsLockinCheck(hook), false);
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, hook);
  fs.chmodSync(file, 0o755);
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.out, /already runs lockin check/);
  assert.equal(fs.readFileSync(file, 'utf8'), hook, 'the owner\'s hook is left as is');
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(your own hook; unverified/);
});

test('R47-2: a hard link to the same link elsewhere is not the skipped stage entry', { skip: POSIX_ONLY }, async (t) => {
  const { dir, rd } = await quick('hard-linked link');
  const spec = path.join(dir, rd, '02-spec');
  fs.rmSync(spec, { recursive: true, force: true });
  write(dir, 'docs/current/policy.md', 'DOCS-POLICY\n');
  write(dir, `${rd}/current/policy.md`, 'RUN-POLICY\n');
  fs.symlinkSync('current', spec); // relative: resolves next to wherever its entry sits
  try {
    fs.linkSync(spec, path.join(dir, 'docs', 'release'));
  } catch (e) {
    return t.skip(`this file system refuses a hard link to a link (${e.code})`);
  }
  declare(dir, 'docs/release/policy.md');
  assert.equal((await cli(dir, ['dispatch', 'planner'])).code, 0);
  assert.match(prompt(dir), /DOCS-POLICY/, 'the shared input is kept');
});

test('R47-3: a `..` out of a folder that cannot be searched is reported', { skip: POSIX_ONLY || (process.getuid && process.getuid() === 0 && 'root ignores permissions') }, async (t) => {
  const { dir, rd } = await quick('dot-dot permission');
  write(dir, 'docs/policy.md', 'DOCS-POLICY\n');
  fs.mkdirSync(path.join(dir, 'docs', 'private'));
  fs.symlinkSync(path.join(dir, 'docs'), path.join(dir, rd, '02-spec', 'published'));
  fs.chmodSync(path.join(dir, 'docs', 'private'), 0o000);
  t.after(() => fs.chmodSync(path.join(dir, 'docs', 'private'), 0o755));
  declare(dir, '{run}/02-spec/published/private/../policy.md');
  const r = await cli(dir, ['dispatch', 'planner']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /cannot be looked up: EACCES/);
});

test('R47-4: a folder input child that cannot be looked up is left out (optional) or named (required)', async (t) => {
  const { dir } = await quick('looping child');
  write(dir, 'docs/keep.md', 'KEEP\n');
  try {
    fs.symlinkSync('legacy.md', path.join(dir, 'docs', 'legacy.md')); // a link to itself
  } catch (e) {
    return t.skip(`cannot create a file link here (${e.code})`);
  }
  const f = path.join(dir, 'factory', 'stages', '03-slice', 'CONTEXT.md');
  const before = fs.readFileSync(f, 'utf8');
  declare(dir, 'docs/?');
  const opt = await cli(dir, ['dispatch', 'planner']);
  assert.equal(opt.code, 0, opt.err);
  assert.match(prompt(dir), /KEEP/);
  fs.writeFileSync(f, before);
  declare(dir, 'docs/');
  const req = await cli(dir, ['dispatch', 'planner']);
  assert.notEqual(req.code, 0);
  assert.match(req.err, /required input missing: docs\/legacy\.md/);
  assert.doesNotMatch(req.err, /TypeError/);
});
