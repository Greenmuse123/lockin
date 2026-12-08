// Regression tests for the thirty-third independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openRun } from '../src/lib/factory.mjs';
import { resolveCommand } from '../src/lib/exec.mjs';
import {
  APPROVE_ENV, GRILL, SPEC, QUALIFIER_33, before33, cli, read, repo, runDir, tmpDir, write, advanceTo,
} from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const WIN = process.platform === 'win32';

async function gateThrough(dir) {
  const r = await cli(dir, ['gate'], { env: APPROVE_ENV });
  if (r.code === 3) {
    assert.equal((await cli(dir, ['approve'], { env: APPROVE_ENV })).code, 0);
    assert.equal((await cli(dir, ['gate'])).code, 0);
  } else assert.equal(r.code, 0, r.err);
}

test('R33-1: a relative PATH entry is read against the folder the command runs in', () => {
  const root = tmpDir();
  const name = WIN ? 'adapter.cmd' : 'adapter';
  write(root, `tools/${name}`, WIN ? '@echo off\r\n' : '#!/bin/sh\n');
  if (!WIN) fs.chmodSync(path.join(root, 'tools', name), 0o755);
  // lockin itself runs from elsewhere (this test's cwd has no tools/adapter); the child runs in root.
  assert.notEqual(path.resolve(process.cwd()), path.resolve(root));
  const found = resolveCommand('adapter', { PATH: 'tools', PATHEXT: '.CMD' }, root);
  assert.ok(found && path.isAbsolute(found), `absolute: ${found}`);
  assert.equal(found.toLowerCase(), path.join(root, 'tools', name).toLowerCase());
});

test('R33-2: hook execution is checked for the user running git, not the file owner', () => {
  const src = read(ROOT, 'src/commands/factory.mjs');
  const fn = src.slice(src.indexOf('function hookRunnable'), src.indexOf('function hasHook'));
  assert.match(fn, /fs\.accessSync\(file, fs\.constants\.X_OK\)/);
  assert.doesNotMatch(fn, /0o100/);
});

test('R33-3: an undecodable hooks path is refused by install and flagged by doctor', async () => {
  const dir = await repo();
  // git config takes the bytes as written; a 0xff byte is not UTF-8.
  fs.appendFileSync(path.join(dir, '.git', 'config'), Buffer.concat([Buffer.from('[core]\n\thooksPath = h'), Buffer.from([0xff]), Buffer.from('oks\n')]));
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /not valid UTF-8/);
  assert.equal(fs.readdirSync(dir).some((n) => n.includes('�')), false, 'no folder made under the substituted name');
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(git's hooks path is not valid UTF-8/);
});

test('R33-5: the installed 05 contract and the dispatch note qualify the dispatched verdict', async () => {
  const dir = await repo();
  const rel = 'factory/stages/05-prove/CONTEXT.md';
  const gate = read(dir, rel).split('\n').find((l) => l.startsWith('The latest proof passed'));
  assert.ok(gate.includes(`LOCKIN_VERDICT line said SHIP for that proof${QUALIFIER_33}.`), gate);
  // The contract shipped just before this one upgrades in place.
  const current = read(dir, rel);
  write(dir, rel, before33(current));
  assert.equal((await cli(dir, ['init', '--upgrade'])).code, 0);
  assert.equal(read(dir, rel), current);

  await advanceTo(dir, '05-prove');
  assert.equal((await cli(dir, ['prove'])).code, 0);
  const cfg = JSON.parse(read(dir, 'factory/config.json'));
  cfg.requireDispatchedVerifier = false;
  cfg.roles.verifier = 'mute';
  write(dir, 'factory/config.json', JSON.stringify(cfg, null, 2));
  const d = await cli(dir, ['dispatch', 'verifier']);
  assert.match(d.err, /no LOCKIN_VERDICT line; requireDispatchedVerifier is off/);
});

test('R33-6: a test command that genuinely exits 127, then passes, is RED before GREEN', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'genuine127']);
  const rd = runDir(dir);
  write(dir, `${rd}/01-grill/grill.md`, GRILL);
  await gateThrough(dir);
  write(dir, `${rd}/02-spec/spec.md`, SPEC);
  await gateThrough(dir);
  const slice = { id: 'check', title: 'check', blocked_by: [], files: ['check.mjs'], acceptance: ['check passes'], verify: [['node', 'check.mjs']] };
  write(dir, `${rd}/03-slice/slices.json`, JSON.stringify({ slices: [slice] }, null, 2));
  await gateThrough(dir);
  write(dir, 'check.mjs', 'process.exit(127);\n');
  assert.equal((await cli(dir, ['verify', '--slice', 'check'])).code, 1);
  const red = openRun(dir).events.filter((e) => e.type === 'verify').pop();
  assert.deepEqual([red.ok, red.started, red.results[0].code], [false, true, 127]);
  assert.match((await cli(dir, ['status'])).out, /slice check\s+RED/);
  write(dir, 'check.mjs', 'process.exit(0);\n');
  assert.equal((await cli(dir, ['verify', '--slice', 'check'])).code, 0);
  await gateThrough(dir);
});
