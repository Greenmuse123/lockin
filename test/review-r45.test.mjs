// Regression tests for the forty-fifth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { _initWrite, init } from '../src/commands/factory.mjs';
import { cli, read, repo, runDir, tmpDir, write } from './helpers.mjs';

const WIN = process.platform === 'win32';
const POSIX_ONLY = WIN && 'POSIX resolves each component as it goes';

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
async function quick(title) {
  const dir = await repo();
  await cli(dir, ['new', '--quick', title]);
  keepPrompt(dir, 'planner');
  return { dir, rd: runDir(dir) };
}

test('R45-1: a new file whose write fails part way is removed by rollback', async (t) => {
  const dir = tmpDir();
  const realWrite = _initWrite.write;
  t.after(() => { _initWrite.write = realWrite; });
  _initWrite.write = (fd) => {
    fs.writeSync(fd, 'PARTIAL'); // some bytes reach the disk, then it fills
    throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  };
  const io = { cwd: dir, env: process.env, isTTY: false, out() {}, err() {} };
  await assert.rejects(init({ flags: {}, io }), /rolled back/);
  assert.equal(fs.existsSync(path.join(dir, 'AGENTS.md')), false, 'the partial file is gone');
});

test('R45-2: a link that leads into a skipped folder, followed by `..`, does not skip a shared file', { skip: POSIX_ONLY }, async () => {
  const { dir, rd } = await quick('up and out');
  fs.mkdirSync(path.join(dir, 'docs'));
  fs.symlinkSync(path.join(dir, rd, '02-spec'), path.join(dir, 'docs', 'current'));
  declare(dir, '03-slice', 'docs/current/../policy.md'); // the kernel reads {run}/policy.md
  const missing = await cli(dir, ['dispatch', 'planner']);
  assert.notEqual(missing.code, 0);
  assert.match(missing.err, /required input missing/);
  write(dir, `${rd}/policy.md`, 'RUN-POLICY\n');
  assert.equal((await cli(dir, ['dispatch', 'planner'])).code, 0);
  assert.match(read(dir, 'prompt.txt'), /RUN-POLICY/);
});

test('R45-3: a failed lookup is reported even after crossing a link in a skipped folder', { skip: POSIX_ONLY }, async () => {
  const { dir, rd } = await quick('failed after crossing');
  write(dir, 'docs/policy.md', 'DOCS-POLICY\n');
  fs.symlinkSync(path.join(dir, 'docs'), path.join(dir, rd, '02-spec', 'published'));
  declare(dir, '03-slice', '{run}/02-spec/published/missing/../policy.md');
  const r = await cli(dir, ['dispatch', 'planner']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /required input missing/);
});

test('R45-4: a trailing `/` or `/.` on a skipped-stage file is a failed lookup, reported', { skip: POSIX_ONLY }, async () => {
  const { dir, rd } = await quick('dir required');
  write(dir, `${rd}/02-spec/spec.md`, 'SPEC-FILE\n');
  for (const spelled of ['{run}/02-spec/spec.md/', '{run}/02-spec/spec.md/.']) {
    const f = path.join(dir, 'factory', 'stages', '03-slice', 'CONTEXT.md');
    const before = fs.readFileSync(f, 'utf8');
    declare(dir, '03-slice', spelled);
    const r = await cli(dir, ['dispatch', 'planner']);
    assert.notEqual(r.code, 0, spelled);
    assert.match(r.err, /required input missing/, spelled);
    fs.writeFileSync(f, before);
  }
});

test('R45-5: a link target that is not UTF-8 is refused before dispatch', { skip: POSIX_ONLY }, async (t) => {
  const { dir, rd } = await quick('raw bytes');
  write(dir, `${rd}/02-spec/spec.md`, 'SKIPPED-SPEC\n');
  fs.mkdirSync(path.join(dir, 'docs'));
  const hop = Buffer.concat([Buffer.from(`${dir}/docs/hop-`), Buffer.from([0xff])]); // an intermediate name that is not UTF-8
  try {
    fs.symlinkSync(Buffer.from(path.join(dir, rd, '02-spec', 'spec.md')), hop);
  } catch (e) {
    return t.skip(`this file system refuses a name that is not UTF-8 (${e.code})`);
  }
  fs.symlinkSync(hop, Buffer.from(`${dir}/docs/current.md`));
  declare(dir, '03-slice', 'docs/current.md');
  const r = await cli(dir, ['dispatch', 'planner']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /not valid UTF-8/);
  assert.equal(fs.existsSync(path.join(dir, 'prompt.txt')), false, 'nothing was sent');
});
