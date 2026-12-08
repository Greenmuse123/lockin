// Regression tests for the one-hundred-third independent code review (one test per finding), as extended
// by the one-hundred-fourth (command-scope git config, an isolated home, the spaced-checkout test, cleanup).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig, openRun } from '../src/lib/factory.mjs';
import { validateStage } from '../src/lib/gates.mjs';
import { advanceTo, repo, write } from './helpers.mjs';

const PKG = fileURLToPath(new URL('..', import.meta.url));
// A temporary folder removed when the test ends, whatever the outcome.
const scratch = (t, prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
// A copy of the package in a folder whose name has a space.
const copyPackage = (t, parts = ['bin', 'src', 'template', 'scripts', 'hooks', 'skills', 'package.json']) => {
  const dest = path.join(scratch(t, 'lockin rec '), 'work projects', 'lockin');
  for (const d of parts) fs.cpSync(path.join(PKG, d), path.join(dest, d), { recursive: true });
  return dest;
};
// Runs the recorder with its own temp folder, so what it leaves behind can be counted.
const record = (t, pkg, extraEnv = {}) => {
  const out = path.join(scratch(t, 'lockin-rec-out-'), 'T.md');
  const tmp = scratch(t, 'lockin-rec-tmp-');
  const env = { ...process.env, LOCKIN_RECORD_OUT: out, TMPDIR: tmp, TEMP: tmp, TMP: tmp, ...extraEnv };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, [path.join(pkg, 'scripts', 'record-example.mjs')], { env, encoding: 'utf8' });
  return { ...r, out, written: fs.existsSync(out), left: fs.readdirSync(tmp) };
};

test('R103-1: the recorder reads no git config from outside its demo repo, so a shared hooks folder stays empty', (t) => {
  const shared = scratch(t, 'lockin-shared-hooks-');
  const cfgDir = scratch(t, 'lockin-gitcfg-');
  const ignore = path.join(cfgDir, 'ignore');
  fs.writeFileSync(ignore, 'greet-empty.test.mjs\n');
  const slash = (p) => p.split(path.sep).join('/');
  // A contributor's setup that would break the demo: a global config (hooks folder, ignore file, commit
  // signing with no signer), the same config in their home (read by git before 2.32), the default per-user
  // ignore file, and a command-scope hooks folder that outranks the repo's own config.
  const config = `[core]\n\thooksPath = ${slash(shared)}\n\texcludesFile = ${slash(ignore)}\n[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = lockin-no-such-gpg\n`;
  fs.writeFileSync(path.join(cfgDir, 'config'), config);
  const home = scratch(t, 'lockin-home-');
  fs.writeFileSync(path.join(home, '.gitconfig'), config);
  const xdg = scratch(t, 'lockin-xdg-');
  fs.mkdirSync(path.join(xdg, 'git'));
  fs.writeFileSync(path.join(xdg, 'git', 'ignore'), 'greet-empty.test.mjs\n');
  // Modern git still reads attributes from XDG_CONFIG_HOME: an unknown encoding makes staging fail.
  fs.writeFileSync(path.join(xdg, 'git', 'attributes'), '* working-tree-encoding=LOCKIN-NO-SUCH-ENC\n');
  const r = record(t, PKG, {
    GIT_CONFIG_GLOBAL: path.join(cfgDir, 'config'), HOME: home, XDG_CONFIG_HOME: xdg,
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: slash(shared),
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(shared), []);
  assert.match(fs.readFileSync(r.out, 'utf8'), /^\S+\s+done\s/m);
});

test('R103-2: a check-shaped prefix before a long blank run and a prose marker stays linear', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '07-retro');
  write(dir, `${rd}/07-retro/retro.md`, `# Retro\n\n## Corrections\n- No check: unit${' '.repeat(200000)}prose: manual review\n`);
  const t = Date.now();
  const r = await validateStage(dir, loadConfig(dir), openRun(dir));
  const ms = Date.now() - t;
  assert.equal(r.ok, true, JSON.stringify(r.failures));
  assert.ok(ms < 2000, `took ${ms} ms`);
});

test('R103-3: the recorder test itself (R102-2) passes from a checkout path with spaces', (t) => {
  const pkg = copyPackage(t, ['bin', 'src', 'template', 'scripts', 'hooks', 'skills', 'test', 'examples', 'package.json']);
  assert.match(pkg, / /);
  const tmp = scratch(t, 'lockin-nested-tmp-');
  const env = { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS; // an inherited --test-reporter would clash with the explicit one
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern=R102-2:', path.join('test', 'review-r102.test.mjs')], { cwd: pkg, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^# pass 1$/m);
  assert.deepEqual(fs.readdirSync(tmp), [], 'the nested run removes its transcript folder');
});

test('R103-4: a step with an unexpected exit status, or a run that does not finish, stops the recording and leaves nothing behind', (t) => {
  const pkg = copyPackage(t);
  const script = path.join(pkg, 'scripts', 'record-example.mjs');
  const orig = fs.readFileSync(script, 'utf8');
  fs.writeFileSync(script, orig.replace("sh(L('gate'), {}, '', 1);", "sh(L('gate'));"));
  let r = record(t, pkg);
  assert.notEqual(r.status, 0);
  assert.equal(r.written, false);
  assert.match(r.stderr, /recording stopped: "node factory\/lockin\.mjs gate" exited 1, expected 0/);
  assert.deepEqual(r.left, [], 'the demo repo and the git isolation folder are removed');
  const lastGate = orig.lastIndexOf("sh(L('gate'));");
  fs.writeFileSync(script, orig.slice(0, lastGate) + orig.slice(lastGate + "sh(L('gate'));".length));
  r = record(t, pkg);
  assert.notEqual(r.status, 0);
  assert.equal(r.written, false);
  assert.match(r.stderr, /recording stopped: the run did not finish/);
  assert.deepEqual(r.left, []);
  // A setup failure after the first temp folder exists (as a full disk would cause) leaves nothing either.
  const setup = "fs.writeFileSync(emptyFile, '');";
  assert.equal(orig.split(setup).length, 2);
  fs.writeFileSync(script, orig.replace(setup, "throw new Error('setup failed');"));
  r = record(t, pkg);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /setup failed/);
  assert.deepEqual(r.left, []);
});
