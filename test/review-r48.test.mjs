// Regression tests for the forty-eighth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runsLockinCheck } from '../src/commands/factory.mjs';
import { cli, read, repo, runDir, write } from './helpers.mjs';

const WIN = process.platform === 'win32';
const POSIX_ONLY = WIN && 'POSIX hard links to links, permissions and byte names';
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
const hookFile = (dir) => path.join(dir, '.git', 'hooks', 'pre-commit');

test('R48-1: a nonbreaking space before a comment makes the hook unverified', async () => {
  const hook = '#!/bin/sh\nexec node factory/lockin.mjs check --staged #snapshot\n';
  assert.equal(runsLockinCheck(hook), false);
  assert.equal(runsLockinCheck('#!/bin/sh\nexec node factory/lockin.mjs check --staged #snapshot\n'), true, 'an ASCII space is still fine');
  const dir = await repo();
  fs.writeFileSync(hookFile(dir), hook);
  fs.chmodSync(hookFile(dir), 0o755);
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /unverified/);
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(your own hook; unverified/);
});

test('R48-2: another name for the same link, in the same folder, is not the skipped stage entry', { skip: POSIX_ONLY }, async (t) => {
  const { dir, rd } = await quick('two names one link');
  const spec = path.join(dir, rd, '02-spec');
  fs.rmSync(spec, { recursive: true, force: true });
  write(dir, 'releases/current/spec.md', 'SPEC\n');
  write(dir, 'releases/policy.md', 'RELEASE-POLICY\n');
  fs.symlinkSync(path.join(dir, 'releases', 'current'), spec);
  try {
    fs.linkSync(spec, path.join(dir, rd, 'release'));
  } catch (e) {
    return t.skip(`this file system refuses a hard link to a link (${e.code})`);
  }
  declare(dir, '{run}/release/../policy.md');
  assert.equal((await cli(dir, ['dispatch', 'planner'])).code, 0);
  assert.match(prompt(dir), /RELEASE-POLICY/);
});

test('R48-3: hooks install refuses a pre-commit link whose target is missing', async (t) => {
  const dir = await repo();
  const target = path.join(dir, 'shared-hooks', 'pre-commit');
  fs.mkdirSync(path.dirname(target)); // the target's folder exists, so only the refusal keeps it absent
  try {
    fs.symlinkSync(target, hookFile(dir));
  } catch (e) {
    return t.skip(`cannot create a file link here (${e.code})`);
  }
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /link to a missing file/);
  assert.equal(fs.lstatSync(hookFile(dir)).isSymbolicLink(), true, 'the link is kept');
  assert.equal(fs.existsSync(target), false, 'nothing was written through it');
});

test('R48-4: lockin\'s own hook checked out with CRLF is rewritten with LF; a custom CRLF hook is told to convert', async () => {
  const dir = await repo();
  assert.equal((await cli(dir, ['hooks', 'install', '--git'])).code, 0);
  const lf = fs.readFileSync(hookFile(dir), 'utf8');
  fs.writeFileSync(hookFile(dir), lf.replace(/\n/g, '\r\n'));
  const again = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(again.code, 0, again.err);
  assert.equal(fs.readFileSync(hookFile(dir), 'utf8'), lf);
  fs.writeFileSync(hookFile(dir), '#!/bin/sh\r\necho mine\r\nnode factory/lockin.mjs check --staged || exit 1\r\n');
  const custom = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(custom.code, 1);
  assert.match(custom.err, /Convert it to LF line endings/);
});

test('R48-5: a final `/.` inside a folder that cannot be searched is reported', { skip: POSIX_ONLY || NOT_ROOT }, async (t) => {
  const { dir, rd } = await quick('dot permission');
  fs.mkdirSync(path.join(dir, 'docs', 'private'), { recursive: true });
  fs.symlinkSync(path.join(dir, 'docs'), path.join(dir, rd, '02-spec', 'published'));
  fs.chmodSync(path.join(dir, 'docs', 'private'), 0o000);
  t.after(() => fs.chmodSync(path.join(dir, 'docs', 'private'), 0o755));
  declare(dir, '{run}/02-spec/published/private/.');
  const r = await cli(dir, ['dispatch', 'planner']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /cannot be looked up: EACCES/);
});

test('R48-6: a folder input holding a name that is not UTF-8 is refused', { skip: POSIX_ONLY }, async (t) => {
  const { dir } = await quick('byte names');
  fs.mkdirSync(path.join(dir, 'docs'));
  try {
    fs.writeFileSync(Buffer.from(`${dir}/docs/a\xff.md`, 'latin1'), 'LEGACY\n');
  } catch (e) {
    return t.skip(`this file system refuses a name that is not UTF-8 (${e.code})`);
  }
  write(dir, 'docs/a�.md', 'VALID\n');
  declare(dir, 'docs/');
  const r = await cli(dir, ['dispatch', 'planner']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /not valid UTF-8/);
  assert.equal(fs.existsSync(path.join(dir, 'prompt.txt')), false);
});

test('R48-7: the changelog narrows which optional children are left out', () => {
  const text = fs.readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  assert.match(text, /missing or cannot be resolved \(a dangling link, a link loop\) is left out of an optional input/);
  assert.match(text, /a permission error on the way is reported either way/);
});
