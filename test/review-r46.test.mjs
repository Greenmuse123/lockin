// Regression tests for the forty-sixth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { _initWrite, init } from '../src/commands/factory.mjs';
import { cli, read, repo, runDir, tmpDir, write } from './helpers.mjs';

const WIN = process.platform === 'win32';
const POSIX_ONLY = WIN && 'POSIX names and permissions';

function keepPrompt(dir, role) {
  write(dir, 'keep-prompt.mjs', "import fs from 'node:fs'; let d = ''; process.stdin.on('data', (c) => (d += c)).on('end', () => fs.writeFileSync('prompt.txt', d));\n");
  const cfg = JSON.parse(read(dir, 'factory/config.json'));
  cfg.adapters.keep = { cmd: 'node', args: ['keep-prompt.mjs'], model: 'acme/alpha' };
  cfg.roles[role] = 'keep';
  write(dir, 'factory/config.json', JSON.stringify(cfg, null, 2));
}
const contractOf = (dir) => path.join(dir, 'factory', 'stages', '03-slice', 'CONTEXT.md');
const declare = (dir, input) => {
  const f = contractOf(dir);
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('inputs:\n', `inputs:\n  - ${input}\n`));
};
async function quick(title) {
  const dir = await repo();
  await cli(dir, ['new', '--quick', title]);
  keepPrompt(dir, 'planner');
  return { dir, rd: runDir(dir) };
}
const prompt = (dir) => (fs.existsSync(path.join(dir, 'prompt.txt')) ? read(dir, 'prompt.txt') : '');

test('R46-1: a short write is continued until every byte is down, and a stalled one fails', async (t) => {
  const realWrite = _initWrite.write;
  t.after(() => { _initWrite.write = realWrite; });
  const io = (dir) => ({ cwd: dir, env: process.env, isTTY: false, out() {}, err() {} });
  const full = tmpDir();
  await init({ flags: {}, io: io(full) });
  const short = tmpDir();
  _initWrite.write = (fd, buf, off) => fs.writeSync(fd, buf, off, 1); // the disk takes one byte at a time
  await init({ flags: {}, io: io(short) });
  assert.equal(read(short, 'AGENTS.md'), read(full, 'AGENTS.md'), 'the whole file was written');
  const stalled = tmpDir();
  _initWrite.write = () => 0;
  await assert.rejects(init({ flags: {}, io: io(stalled) }), /rolled back/);
  assert.equal(fs.existsSync(path.join(stalled, 'AGENTS.md')), false);
});

test('R46-2: a skipped-stage file spelled as a folder is never read', async () => {
  const { dir, rd } = await quick('folder spelling');
  write(dir, `${rd}/02-spec/CONTEXT.md`, 'SKIPPED-SPEC\n');
  const f = contractOf(dir);
  const before = fs.readFileSync(f, 'utf8');
  for (const spelled of ['{run}/02-spec/CONTEXT.md/', '{run}/02-spec/CONTEXT.md/.']) {
    fs.writeFileSync(f, before);
    declare(dir, spelled);
    const r = await cli(dir, ['dispatch', 'planner']);
    assert.doesNotMatch(prompt(dir), /SKIPPED-SPEC/, spelled);
    assert.notEqual(r.code, 0, spelled);
    assert.match(r.err, /required input missing/, spelled);
  }
});

test('R46-3: another case of a linked skipped folder\'s name is the same entry', { skip: WIN && 'Windows applies .. to the spelling before any link is met' }, async (t) => {
  const { dir, rd } = await quick('case of the link');
  const probe = path.join(dir, 'CaseProbe');
  fs.writeFileSync(probe, '');
  const insensitive = fs.existsSync(path.join(dir, 'caseprobe'));
  fs.rmSync(probe);
  if (!insensitive) return t.skip('this volume is case-sensitive');
  write(dir, 'releases/current/spec.md', 'RELEASE-SPEC\n');
  write(dir, 'releases/policy.md', 'RELEASE-POLICY\n');
  const spec = path.join(dir, rd, '02-spec');
  fs.rmSync(spec, { recursive: true, force: true });
  fs.symlinkSync(path.join(dir, 'releases', 'current'), spec, WIN ? 'junction' : 'dir');
  const f = contractOf(dir);
  const before = fs.readFileSync(f, 'utf8');
  const seen = [];
  for (const spelled of ['{run}/02-spec/../policy.md?', '{run}/02-SPEC/../policy.md?']) {
    fs.writeFileSync(f, before);
    fs.rmSync(path.join(dir, 'prompt.txt'), { force: true });
    declare(dir, spelled);
    assert.equal((await cli(dir, ['dispatch', 'planner'])).code, 0, spelled);
    seen.push(/RELEASE-POLICY/.test(prompt(dir)));
  }
  assert.deepEqual(seen, [false, false], 'both spellings cross the skipped stage entry, so neither prompt holds the file');
});

test('R46-4: a POSIX file whose name ends in a backslash and a dot is a file, skipped in the quick lane', { skip: POSIX_ONLY }, async () => {
  const { dir, rd } = await quick('backslash dot');
  write(dir, `${rd}/02-spec/memo\\.`, 'SKIPPED-MEMO\n');
  declare(dir, '{run}/02-spec/memo\\.');
  assert.equal((await cli(dir, ['dispatch', 'planner'])).code, 0);
  assert.doesNotMatch(prompt(dir), /SKIPPED-MEMO/);
});

test('R46-5: a permission error in the lookup is reported, not taken as a missing name', { skip: POSIX_ONLY || (process.getuid && process.getuid() === 0 && 'root ignores permissions') }, async (t) => {
  const { dir, rd } = await quick('no search permission');
  write(dir, 'docs/private/policy.md', 'PRIVATE\n');
  fs.symlinkSync(path.join(dir, 'docs'), path.join(dir, rd, '02-spec', 'published'));
  fs.chmodSync(path.join(dir, 'docs', 'private'), 0o000);
  t.after(() => fs.chmodSync(path.join(dir, 'docs', 'private'), 0o755));
  declare(dir, '{run}/02-spec/published/private/policy.md');
  const r = await cli(dir, ['dispatch', 'planner']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /cannot be looked up: EACCES/);
});

test('R46-6: SECURITY.md says only the configured holdout route is checked', () => {
  const text = fs.readFileSync(new URL('../SECURITY.md', import.meta.url), 'utf8');
  assert.match(text, /checks the route you configure, not every route to the suite/);
  assert.match(text, /remove any such link yourself/);
});
