// Regression tests for the one-hundred-third independent code review (one test per finding).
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
// A copy of the package in a folder whose name has a space, with only what the recorder needs.
const copyPackage = () => {
  const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lockin rec ')), 'work projects', 'lockin');
  for (const d of ['bin', 'src', 'template', 'scripts', 'hooks', 'skills', 'package.json']) fs.cpSync(path.join(PKG, d), path.join(dest, d), { recursive: true });
  return dest;
};
const record = (pkg, extraEnv = {}) => {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lockin-rec-out-')), 'T.md');
  const env = { ...process.env, LOCKIN_RECORD_OUT: out, ...extraEnv };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, [path.join(pkg, 'scripts', 'record-example.mjs')], { env, encoding: 'utf8' });
  return { ...r, out, written: fs.existsSync(out) };
};

test('R103-1: the recorder never reads a global git config, so a shared hooks folder stays empty', () => {
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'lockin-shared-hooks-'));
  const cfg = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lockin-gitcfg-')), 'config');
  const ignore = path.join(path.dirname(cfg), 'ignore');
  fs.writeFileSync(ignore, 'greet-empty.test.mjs\n');
  // A global config that would break the demo three ways, and the default per-user ignore file (read even
  // without any config) dropping a demo test from the commit.
  fs.writeFileSync(cfg, `[core]\n\thooksPath = ${shared.split(path.sep).join('/')}\n\texcludesFile = ${ignore.split(path.sep).join('/')}\n[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = lockin-no-such-gpg\n`);
  const xdg = fs.mkdtempSync(path.join(os.tmpdir(), 'lockin-xdg-'));
  fs.mkdirSync(path.join(xdg, 'git'));
  fs.writeFileSync(path.join(xdg, 'git', 'ignore'), 'greet-empty.test.mjs\n');
  const r = record(PKG, { GIT_CONFIG_GLOBAL: cfg, XDG_CONFIG_HOME: xdg });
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

test('R103-3: the recorder and its test run from a checkout path with spaces', () => {
  const pkg = copyPackage();
  assert.match(pkg, / /);
  const r = record(pkg);
  assert.equal(r.status, 0, r.stderr);
  const t = fs.readFileSync(r.out, 'utf8');
  assert.equal(t.split('\n').find((l) => l.startsWith('$ ')), '$ node <lockin-checkout>/bin/lockin.mjs init');
  assert.ok(!t.includes(pkg), 'the checkout path is never printed');
});

test('R103-4: a step with an unexpected exit status, or a run that does not finish, stops the recording', () => {
  const pkg = copyPackage();
  const script = path.join(pkg, 'scripts', 'record-example.mjs');
  const orig = fs.readFileSync(script, 'utf8');
  fs.writeFileSync(script, orig.replace("sh(L('gate'), {}, '', 1);", "sh(L('gate'));"));
  let r = record(pkg);
  assert.notEqual(r.status, 0);
  assert.equal(r.written, false);
  assert.match(r.stderr, /recording stopped: "node factory\/lockin\.mjs gate" exited 1, expected 0/);
  const lastGate = orig.lastIndexOf("sh(L('gate'));");
  fs.writeFileSync(script, orig.slice(0, lastGate) + orig.slice(lastGate + "sh(L('gate'));".length));
  r = record(pkg);
  assert.notEqual(r.status, 0);
  assert.equal(r.written, false);
  assert.match(r.stderr, /recording stopped: the run did not finish/);
});
