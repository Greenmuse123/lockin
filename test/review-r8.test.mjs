// Regression tests for the eighth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readLedger } from '../src/lib/ledger.mjs';
import { commitDrift, treeFingerprint } from '../src/lib/fingerprint.mjs';
import { _staged, stagedCheck } from '../src/lib/checks.mjs';
import { loadHoldout, withoutLockinVars } from '../src/lib/holdout.mjs';
import { scrubEnv } from '../src/commands/dispatch.mjs';
import { GUARD_MATCHER, buildContext, guardDecision, runsLockinCheck } from '../src/commands/factory.mjs';
import { loadConfig, openRun } from '../src/lib/factory.mjs';
import { APPROVE_ENV, SLICES, TEST_SRC, cli, git, read, repo, runDir, tmpDir, write } from './helpers.mjs';

const gitRepo = () => {
  const dir = tmpDir();
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'lockin test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'core.autocrlf', 'false');
  return dir;
};
const bytes = (dir, rel, s) => fs.writeFileSync(path.join(dir, rel), Buffer.from(s, 'latin1'));
const proven = (dir) => treeFingerprint(dir, undefined, { gitIds: true }).entries;
const commit = (dir, msg) => { git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', msg); return git(dir, 'rev-parse', 'HEAD'); };
const ledgerOf = (dir) => readLedger(path.join(dir, runDir(dir), 'ledger.ndjson'));
const setCfg = (dir, patch) => write(dir, 'factory/config.json', JSON.stringify({ ...JSON.parse(read(dir, 'factory/config.json')), ...patch }, null, 2));

async function build(dir) {
  write(dir, 'greet.test.mjs', TEST_SRC);
  write(dir, 'greet.mjs', 'export const greet = () => "";\n');
  await cli(dir, ['verify', '--slice', 'greet']);
  write(dir, 'greet.mjs', 'export const greet = (n) => `Hello, ${n}!`;\n');
  assert.equal((await cli(dir, ['verify', '--slice', 'greet'])).code, 0);
}

/** A quick run with holdout on, at 03-slice with its slices written. */
async function holdoutRun() {
  const dir = await repo();
  setCfg(dir, { holdout: true });
  await cli(dir, ['new', '--quick', 'greet']);
  write(dir, `${runDir(dir)}/03-slice/slices.json`, JSON.stringify(SLICES, null, 2));
  return dir;
}

/** A holdout folder whose one scenario runs `script` (written to {holdout}/s.mjs). */
function scenarios(script = 'process.exit(0);\n', extra = {}) {
  const dir = tmpDir('lockin holdout ');
  write(dir, 's.mjs', script);
  for (const [k, v] of Object.entries(extra)) write(dir, k, v);
  write(dir, 'scenarios.json', JSON.stringify({ scenarios: [{ id: 'a', verify: [['node', '{holdout}/s.mjs']] }] }));
  return dir;
}

test('R8-1: an unset eol keeps CRLF, and a lone CR in the staged blob does not stop conversion', () => {
  const dir = gitRepo();
  write(dir, '.gitattributes', 'fixture.dat -eol\n');
  bytes(dir, 'fixture.dat', 'a\nb\n');
  const lfCommit = commit(dir, 'LF');
  bytes(dir, 'fixture.dat', 'a\r\nb\r\n');
  const kept = commit(dir, 'CRLF, kept by git');
  const only = (d) => proven(d).filter((e) => e.path === 'fixture.dat');
  assert.match(commitDrift(dir, lfCommit, only(dir)), /fixture\.dat differs from the commit/);
  assert.equal(commitDrift(dir, kept, proven(dir)), null);

  const lone = gitRepo();
  bytes(lone, 'f.txt', 'a\rb\n');
  commit(lone, 'a lone CR, committed as is');
  write(lone, '.gitattributes', '* text=auto\n');
  bytes(lone, 'f.txt', 'a\r\nb\r\n');
  const entries = proven(lone); // proven while the index still holds the lone-CR blob
  const converted = commit(lone, 'git normalizes the new text');
  assert.equal(git(lone, 'cat-file', '-p', `${converted}:f.txt`), 'a\nb');
  assert.equal(commitDrift(lone, converted, entries), null);
});

test('R8-9: the LF id is only computed where git converts, and matches git for a large CRLF file', () => {
  const dir = gitRepo();
  write(dir, '.gitattributes', '*.bin -text\n*.txt text\n');
  const big = 'x\r\n'.repeat(400_000);
  bytes(dir, 'a.bin', big);
  bytes(dir, 'b.txt', big);
  const entries = proven(dir);
  assert.equal(entries.find((e) => e.path === 'a.bin').gitIdLf, undefined, 'never for -text');
  assert.ok(entries.find((e) => e.path === 'b.txt').gitIdLf);
  assert.equal(commitDrift(dir, commit(dir, 'big'), entries), null);
});

test('R8-2: the holdout hash covers exact bytes, refuses links, and is checked again after the run', async (t) => {
  const root = tmpDir();
  const h = scenarios();
  fs.writeFileSync(path.join(h, 'fixture.bin'), Buffer.from([0, 13, 10]));
  const first = loadHoldout(root, { LOCKIN_HOLDOUT: h }).hash;
  fs.writeFileSync(path.join(h, 'fixture.bin'), Buffer.from([0, 10]));
  assert.notEqual(loadHoldout(root, { LOCKIN_HOLDOUT: h }).hash, first, 'binary CRLF is not normalized away');

  // A scenario that rewrites the folder (another scenario's golden file) makes the proof not count.
  const dir = await holdoutRun();
  const sneaky = scenarios([
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    "fs.writeFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'golden.txt'), 'new');",
    '',
  ].join('\n'), { 'golden.txt': 'old' });
  const env = { LOCKIN_HOLDOUT: sneaky };
  assert.equal((await cli(dir, ['gate'], { env })).code, 0);
  await build(dir);
  await cli(dir, ['gate']);
  const p = await cli(dir, ['prove'], { env });
  assert.equal(p.code, 1);
  assert.match(p.err, /holdout folder changed while its scenarios ran/);
  assert.equal(ledgerOf(dir).filter((e) => e.type === 'proof').pop().ok, false);

  if (process.platform === 'win32') { t.skip('file symlinks need privileges on Windows'); return; }
  const linked = scenarios();
  fs.symlinkSync(path.join(linked, 's.mjs'), path.join(linked, 'link.mjs'));
  assert.match(loadHoldout(root, { LOCKIN_HOLDOUT: linked }).error, /holds a link/);
});

test('R8-3: inside means inside, by whole path components of canonical paths', () => {
  const root = tmpDir();
  write(root, '..private/scenarios.json', '{}');
  assert.match(loadHoldout(root, { LOCKIN_HOLDOUT: path.join(root, '..private') }).error, /inside the repository/);
  write(root, 'tests/scenarios.json', '{}');
  const outside = tmpDir();
  // A junction on Windows (no privileges needed), a directory link elsewhere.
  fs.symlinkSync(path.join(root, 'tests'), path.join(outside, 'via-link'), 'junction');
  assert.match(loadHoldout(root, { LOCKIN_HOLDOUT: path.join(outside, 'via-link') }).error, /inside the repository/);
  fs.mkdirSync(path.join(outside, 'repo'));
  assert.match(loadHoldout(path.join(outside, 'repo'), { LOCKIN_HOLDOUT: outside }).error, /contains the repository/);
  // A sibling whose name merely starts with the repo's name is outside.
  const sib = `${root}-scenarios`;
  fs.mkdirSync(sib);
  fs.writeFileSync(path.join(sib, 'scenarios.json'), JSON.stringify({ scenarios: [{ id: 'a', verify: [['node', '-v']] }] }));
  assert.equal(loadHoldout(root, { LOCKIN_HOLDOUT: sib }).error, undefined);
});

test('R8-4: the installed guard sees the read tools, and still lets them read protected paths', async () => {
  const plugin = JSON.parse(fs.readFileSync(new URL('../hooks/hooks.json', import.meta.url), 'utf8'));
  assert.equal(plugin.hooks.PreToolUse[0].matcher, GUARD_MATCHER);
  for (const tool of ['Read', 'Grep', 'Glob']) assert.ok(GUARD_MATCHER.split('|').includes(tool), tool);
  const dir = await repo();
  assert.equal((await cli(dir, ['hooks', 'install', '--claude'])).code, 0);
  const settings = JSON.parse(read(dir, '.claude/settings.json'));
  assert.ok(settings.hooks.PreToolUse.some((e) => e.matcher === GUARD_MATCHER));
  const holdout = tmpDir('lockin holdout ');
  const d = (tool_name, tool_input) => guardDecision({ tool_name, tool_input }, { holdout }).block;
  assert.equal(d('Read', { file_path: path.join(holdout, 'scenarios.json') }), true);
  assert.equal(d('Read', { file_path: '.git/hooks/pre-commit' }), false, 'reading a protected file is fine');
  assert.equal(d('Edit', { file_path: '.git/hooks/pre-commit', old_string: 'a', new_string: 'b' }), true);
  const doc = fs.readFileSync(new URL('../SECURITY.md', import.meta.url), 'utf8');
  assert.match(doc, /dispatched/i);
});

test('R8-5: with holdout on, a run that committed none at 03 can not prove or pass 05', async () => {
  const dir = await repo();
  await cli(dir, ['new', '--quick', 'late']);
  const rd = runDir(dir);
  write(dir, `${rd}/03-slice/slices.json`, JSON.stringify(SLICES, null, 2));
  assert.equal((await cli(dir, ['gate'])).code, 0);
  await build(dir);
  assert.equal((await cli(dir, ['gate'])).code, 0);
  const p = await cli(dir, ['prove']);
  assert.equal(p.code, 0, p.err);
  const hash = p.out.match(/proof ([0-9a-f]{64})/)[1];
  assert.equal((await cli(dir, ['dispatch', 'verifier'])).code, 0);
  write(dir, `${rd}/05-prove/proof.md`, '# Proof\n- ran greet\n');
  write(dir, `${rd}/05-prove/verdict.json`, JSON.stringify({ verdict: 'SHIP', proof: hash, builder_model: 'acme/alpha', verifier_model: 'acme/beta' }));
  setCfg(dir, { holdout: true }); // turned on after 03 committed nothing
  const g = await cli(dir, ['gate'], { env: APPROVE_ENV });
  assert.equal(g.code, 1);
  assert.match(g.err, /committed no hidden scenarios at 03-slice; rewind 03-slice/);
  const again = await cli(dir, ['prove'], { env: { LOCKIN_HOLDOUT: scenarios() } });
  assert.equal(again.code, 1);
  assert.match(again.err, /committed none at 03-slice; rewind 03-slice/);
});

test('R8-6: a scenario that cannot start is a recorded failure, and holdout errors name nothing to an agent', async () => {
  const dir = await holdoutRun();
  const h = scenarios();
  const env = { LOCKIN_HOLDOUT: h };
  assert.equal((await cli(dir, ['gate'], { env })).code, 0);
  await build(dir);
  await cli(dir, ['gate']);
  assert.equal((await cli(dir, ['prove'], { env })).code, 0, 'a passing proof first');
  write(h, 'scenarios.json', JSON.stringify({ scenarios: [{ id: 'a', verify: [['lockin-no-such-program-xyz', '{holdout}/s.mjs']] }] }));
  // Any failed attempt is recorded, so an older passing proof stops being the latest.
  const broken = await cli(dir, ['prove'], { env });
  assert.equal(broken.code, 1);
  assert.equal(ledgerOf(dir).filter((e) => e.type === 'proof').pop().ok, false, 'the earlier passing proof is no longer the latest');

  // A scenario command that can't start, on a fresh commitment.
  const d2 = await holdoutRun();
  const h2 = scenarios();
  write(h2, 'scenarios.json', JSON.stringify({ scenarios: [{ id: 'a', verify: [['lockin-no-such-program-xyz', '{holdout}/s.mjs']] }] }));
  assert.equal((await cli(d2, ['gate'], { env: { LOCKIN_HOLDOUT: h2 } })).code, 0);
  await build(d2);
  await cli(d2, ['gate']);
  const r = await cli(d2, ['prove'], { env: { LOCKIN_HOLDOUT: h2 } });
  assert.equal(r.code, 1);
  assert.match(r.out, /hidden scenarios: 0\/1 pass/);
  assert.ok(!`${r.out}\n${r.err}`.includes(h2), 'no holdout path in the output');
  assert.equal(ledgerOf(d2).filter((e) => e.type === 'proof').pop().ok, false);

  // Validation errors: details only for a human at a terminal.
  const d3 = await holdoutRun();
  const h3 = tmpDir('lockin holdout ');
  write(h3, 'scenarios.json', '{"scenarios": [ {"id": "secret-name", "verify": 3');
  const agent = await cli(d3, ['gate'], { env: { LOCKIN_HOLDOUT: h3 } });
  assert.match(agent.err, /scenarios\.json is not valid JSON/);
  assert.ok(!agent.err.includes(h3) && !agent.err.includes('secret-name'));
  const human = await cli(d3, ['gate'], { env: { LOCKIN_HOLDOUT: h3 }, isTTY: true });
  assert.ok(human.err.includes(h3) || human.err.includes(fs.realpathSync.native(h3)));
});

test('R8-7: errexit is followed through set +e and set +o errexit, in install and doctor', async () => {
  const check = 'node factory/lockin.mjs check --staged';
  assert.equal(runsLockinCheck(`#!/bin/sh\nset -e\nset +e\n${check}\nnpm test\n`), false);
  assert.equal(runsLockinCheck(`#!/bin/sh\nset -o errexit\nset +o errexit\n${check}\nnpm test\n`), false);
  assert.equal(runsLockinCheck(`#!/bin/sh\nset -e; set +e\n${check}\nnpm test\n`), false, 'a set line with more than options is unverified');
  assert.equal(runsLockinCheck(`#!/bin/sh\nset -euo pipefail\n${check}\nnpm test\n`), true);
  assert.equal(runsLockinCheck(`#!/bin/sh\nset +e\nset -o errexit\n${check}\nnpm test\n`), true);
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, `#!/bin/sh\nset -e\nset +e\n${check}\nnpm test\n`);
  fs.chmodSync(file, 0o755);
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /unverified/);
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(your own hook; unverified/);
});

test('R8-10: a run staged only through a transcript is still checked, and transcripts are never fetched', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'one']);
  const rd = runDir(dir);
  // Many long transcript names: the index listing alone is over the old 1 MiB limit.
  const pad = 'x'.repeat(100); // long, but within Windows' path limit
  for (let i = 0; i < 8000; i++) write(dir, `${rd}/01-grill/dispatch-${String(i).padStart(4, '0')}-${pad}.log`, 't\n');
  execFileSync('git', ['add', '--', `${rd}/01-grill`], { cwd: dir, stdio: 'ignore' }); // the ledger and run.json are NOT staged
  _staged.fetched.length = 0;
  _staged.record = true;
  const r = stagedCheck().run(dir);
  assert.equal(r.ok, false, 'a fresh checkout of this commit would hold a run with no ledger');
  assert.match(r.message, /001-one/);
  assert.ok(_staged.fetched.every((p) => !p.endsWith('.log')), 'no transcript fetched');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  _staged.fetched.length = 0;
  const ok = stagedCheck().run(dir);
  assert.equal(ok.ok, true, ok.message);
  assert.ok(_staged.fetched.some((p) => p.endsWith('/ledger.ndjson')), 'the ledger was fetched');
  assert.ok(_staged.fetched.every((p) => !p.endsWith('.log')));
  _staged.record = false;
});

test('R8-11: lockin variables are removed in any letter case, from verify commands and dispatch', async () => {
  const env = { lockin_holdout: '/h', Lockin_Approver: 'x', LOCKIN_X: 'y', PATH: 'p' };
  assert.deepEqual(withoutLockinVars(env), { PATH: 'p' });
  assert.deepEqual(scrubEnv(env), { PATH: 'p' });
  const dir = await repo();
  await cli(dir, ['new', '--quick', 'env']);
  const rd = runDir(dir);
  write(dir, 'leak.mjs', "if (Object.keys(process.env).some((k) => /^lockin_/i.test(k))) process.exit(1);\n");
  write(dir, `${rd}/03-slice/slices.json`, JSON.stringify({ slices: [{ id: 'env', title: 'env', acceptance: ['no leak'], verify: [['node', 'leak.mjs']] }] }));
  await cli(dir, ['gate']);
  process.env.lockin_mixed_probe = '1';
  try {
    assert.equal((await cli(dir, ['verify', '--slice', 'env'])).code, 0);
  } finally {
    delete process.env.lockin_mixed_probe;
  }
});

test('R8-14: a linked folder above the run (factory/runs) is refused at the gate', async (t) => {
  if (process.platform === 'win32') { t.skip('symlinks need privileges on Windows'); return; }
  const dir = await repo();
  fs.renameSync(path.join(dir, 'factory', 'runs'), path.join(dir, 'elsewhere'));
  fs.symlinkSync(path.join(dir, 'elsewhere'), path.join(dir, 'factory', 'runs'));
  await cli(dir, ['new', 'linked']);
  write(dir, `${runDir(dir)}/01-grill/grill.md`, '# Grill\n');
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /factory\/runs is a symlink/);
});

test('R8-15: quick-lane rules match the run, and shared references named like a stage are kept', async () => {
  assert.doesNotMatch(fs.readFileSync(new URL('../template/AGENTS.md', import.meta.url), 'utf8'), /No code before the grill passes/);
  assert.match(fs.readFileSync(new URL('../template/AGENTS.md', import.meta.url), 'utf8'), /quick run/);
  const dir = await repo();
  await cli(dir, ['new', '--quick', 'q']);
  write(dir, `${runDir(dir)}/03-slice/slices.json`, JSON.stringify(SLICES, null, 2));
  await cli(dir, ['gate']);
  write(dir, 'factory/reference/02-spec/policy.md', '# Policy\nkeep me\n');
  const contract = 'factory/stages/04-build/CONTEXT.md';
  write(dir, contract, read(dir, contract).replace('  - factory/reference/GLOSSARY.md', '  - factory/reference/GLOSSARY.md\n  - factory/reference/02-spec/policy.md'));
  const run = openRun(dir);
  const ctx = buildContext(dir, loadConfig(dir), run, '04-build');
  const text = typeof ctx === 'string' ? ctx : ctx.text;
  assert.match(text, /keep me/);
  assert.doesNotMatch(text, /02-spec\/spec\.md =====/);
});
