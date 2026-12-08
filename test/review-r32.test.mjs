// Regression tests for the thirty-second independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openRun } from '../src/lib/factory.mjs';
import { lockedSlices } from '../src/lib/gates.mjs';
import { planSpawn, runArgv } from '../src/lib/exec.mjs';
import {
  APPROVE_ENV, GRILL, SLICES, SPEC, TEST_SRC, cli, read, repo, runDir, tmpDir, write,
} from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const POSIX_ONLY = process.platform === 'win32' && 'POSIX applies `..` to the entry before it';

async function gateThrough(dir) {
  const r = await cli(dir, ['gate'], { env: APPROVE_ENV });
  if (r.code === 3) {
    assert.equal((await cli(dir, ['approve'], { env: APPROVE_ENV })).code, 0);
    assert.equal((await cli(dir, ['gate'])).code, 0);
  } else assert.equal(r.code, 0, r.err);
}

test('R32-1: a hooks path through a regular file is refused, even with a hook at the collapsed spelling', { skip: POSIX_ONLY }, async () => {
  const dir = await repo();
  fs.mkdirSync(path.join(dir, 'hooks'));
  // A valid lockin hook at the collapsed spelling (installed while the hooks path was plainly `hooks`).
  execFileSync('git', ['config', 'core.hooksPath', 'hooks'], { cwd: dir });
  assert.equal((await cli(dir, ['hooks', 'install', '--git'])).code, 0);
  assert.ok(fs.existsSync(path.join(dir, 'hooks', 'pre-commit')));
  execFileSync('git', ['config', 'core.hooksPath', 'AGENTS.md/../hooks'], { cwd: dir });
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /passes through AGENTS\.md, which is not a folder/);
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(git's hooks path/);
});

test('R32-2: a failing exit-127 record from before launch failures were told apart is not RED evidence', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'upgrade']);
  const rd = runDir(dir);
  write(dir, `${rd}/01-grill/grill.md`, GRILL);
  await gateThrough(dir);
  write(dir, `${rd}/02-spec/spec.md`, SPEC);
  await gateThrough(dir);
  write(dir, `${rd}/03-slice/slices.json`, JSON.stringify(SLICES, null, 2));
  await gateThrough(dir);
  // What an older lockin wrote for a test script the OS refused to start: failing, exit 127, no `started`.
  const run = openRun(dir);
  run.log({ type: 'verify', slice: 'greet', ok: false, slicesHash: lockedSlices(run).hash, results: [{ argv: SLICES.slices[0].verify[0], code: 127 }] });
  // R33-4: status does not call it RED before the user goes on to record GREEN.
  assert.match((await cli(dir, ['status'])).out, /slice greet\s+failed, not RED .*verify it RED again/);
  write(dir, 'greet.test.mjs', TEST_SRC);
  write(dir, 'greet.mjs', 'export const greet = (n) => `Hello, ${n}!`;\n');
  assert.equal((await cli(dir, ['verify', '--slice', 'greet'])).code, 0);
  const g = await cli(dir, ['gate'], { env: APPROVE_ENV });
  assert.notEqual(g.code, 0);
  assert.match(g.err + g.out, /no failing \(RED\) verify recorded before the first GREEN.*exit 127/s);
  assert.match((await cli(dir, ['status'])).out, /slice greet\s+GREEN \(no RED first\)/);

  // The way out: rewind to 03-slice, then real RED before GREEN.
  assert.equal((await cli(dir, ['rewind', '03-slice'])).code, 0);
  await gateThrough(dir);
  write(dir, 'greet.mjs', 'export const greet = () => "";\n');
  assert.equal((await cli(dir, ['verify', '--slice', 'greet'])).code, 1);
  assert.equal(openRun(dir).events.filter((e) => e.type === 'verify').pop().started, true, 'new records confirm their commands started');
  write(dir, 'greet.mjs', 'export const greet = (n) => `Hello, ${n}!`;\n');
  assert.equal((await cli(dir, ['verify', '--slice', 'greet'])).code, 0);
  await gateThrough(dir);
});

test('R32-3: runArgv launches the plan it was given, without looking the command up again', async () => {
  const dir = tmpDir();
  write(dir, 'ok.mjs', 'process.exit(0);\n');
  const plan = planSpawn(['node', 'ok.mjs'], process.env, dir);
  // The argv no longer resolves (as if the adapter were removed after dispatch checked it): the plan runs.
  const r = await runArgv(['definitely-not-a-real-command-xyz'], { cwd: dir, plan });
  assert.equal(r.code, 0);
  assert.match(read(ROOT, 'src/commands/dispatch.mjs'), /env, plan, tee:/, 'dispatch passes its checked plan');
});
