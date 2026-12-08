// Regression tests for the second independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from '../src/lib/core.mjs';
import { appendEvent, readLedger } from '../src/lib/ledger.mjs';
import { loadConfig, openRun } from '../src/lib/factory.mjs';
import { commitDrift, treeFingerprint } from '../src/lib/fingerprint.mjs';
import { _platform, planSpawn, unwrapNpmShim } from '../src/lib/exec.mjs';
import { guardDecision } from '../src/commands/factory.mjs';
import { APPROVE_ENV, SPEC, advanceTo, cli, git, read, repo, runDir, tmpDir, write } from './helpers.mjs';

const setRoles = (dir, roles) => {
  const cfg = JSON.parse(read(dir, 'factory/config.json'));
  Object.assign(cfg.roles, roles);
  write(dir, 'factory/config.json', JSON.stringify(cfg, null, 2));
};
const lastGatePass = (dir) => readLedger(path.join(dir, runDir(dir), 'ledger.ndjson')).filter((e) => e.type === 'gate_pass').pop();
const trySymlink = (target, link) => {
  try {
    fs.symlinkSync(target, link, 'junction');
    return true;
  } catch {
    return false;
  }
};

test('R2-1: a proven git-ignored file missing from the commit blocks 06-ship', async () => {
  const dir = await repo();
  write(dir, '.gitignore', 'dist/\n');
  write(dir, 'dist/bundle.js', 'built');
  const rd = await advanceTo(dir, '06-ship');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'without the bundle');
  write(dir, `${rd}/06-ship/ship.md`, `# Ship\n${git(dir, 'rev-parse', 'HEAD')}\n`);
  assert.match((await cli(dir, ['gate'])).err, /dist\/bundle\.js was proven but is not in the commit/);
  git(dir, 'add', '-f', 'dist/bundle.js');
  git(dir, 'commit', '-q', '-m', 'with the bundle');
  write(dir, `${rd}/06-ship/ship.md`, `# Ship\n${git(dir, 'rev-parse', 'HEAD')}\n`);
  assert.equal((await cli(dir, ['gate'])).code, 0);
});

test('R2-2: after rewind, old proofs, dispatches, and approvals no longer count', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '06-ship');
  assert.equal((await cli(dir, ['rewind', '05-prove', '--why', 'recheck'])).code, 0);
  assert.match((await cli(dir, ['gate'])).err, /no proof recorded since this stage opened/);
  const p = await cli(dir, ['prove']);
  const hash = p.out.match(/proof ([0-9a-f]{64})/)[1];
  let g = await cli(dir, ['gate']);
  assert.match(g.err, /latest proof hash/);
  assert.match(g.err, /no successful verifier dispatch after the latest proof/);
  assert.equal((await cli(dir, ['dispatch', 'verifier'])).code, 0);
  const verdict = JSON.parse(read(dir, `${rd}/05-prove/verdict.json`));
  write(dir, `${rd}/05-prove/verdict.json`, JSON.stringify({ ...verdict, proof: hash }));
  g = await cli(dir, ['gate']);
  assert.equal(g.code, 3, g.err); // the pre-rewind approval does not carry over
});

test('R2-2c: an approval does not survive a rewind even when the artifact is unchanged', async () => {
  const dir = await repo();
  await advanceTo(dir, '02-spec');
  assert.equal((await cli(dir, ['rewind', '01-grill', '--why', 'rethink'])).code, 0);
  const g = await cli(dir, ['gate']); // grill.md is byte-for-byte what was approved
  assert.equal(g.code, 3, g.err);
  assert.equal((await cli(dir, ['approve'], { env: APPROVE_ENV })).code, 0);
  assert.equal((await cli(dir, ['gate'])).code, 0);
});

test('R2-2b: rewinding 04-build voids the old RED/GREEN record', async () => {
  const dir = await repo();
  await advanceTo(dir, '05-prove');
  assert.equal((await cli(dir, ['rewind', '04-build'])).code, 0);
  assert.match((await cli(dir, ['gate'])).err, /no passing verify recorded/);
});

test('R2-3: the verdict must match what the dispatched verifier decided', async () => {
  const dir = await repo();
  setRoles(dir, { verifier: 'strict' }); // a verifier that answers REWORK
  const rd = await advanceTo(dir, '05-prove');
  const hash = (await cli(dir, ['prove'])).out.match(/proof ([0-9a-f]{64})/)[1];
  const d = await cli(dir, ['dispatch', 'verifier']);
  assert.match(d.err, /verifier verdict: REWORK/);
  write(dir, `${rd}/05-prove/proof.md`, '# Proof\n- looked\n');
  write(dir, `${rd}/05-prove/verdict.json`, JSON.stringify({ verdict: 'SHIP', proof: hash, builder_model: 'acme/alpha', verifier_model: 'acme/strict' }));
  assert.match((await cli(dir, ['gate'])).err, /dispatched verifier said "REWORK"/);

  setRoles(dir, { verifier: 'mute' }); // echoes its prompt but never decides
  await cli(dir, ['dispatch', 'verifier']);
  write(dir, `${rd}/05-prove/verdict.json`, JSON.stringify({ verdict: 'SHIP', proof: hash, builder_model: 'acme/alpha', verifier_model: 'acme/mute' }));
  assert.match((await cli(dir, ['gate'])).err, /printed no verdict line/);
});

test('R2-4: executable bits, symlink targets, and submodule commits are part of the proof', (t) => {
  const dir = tmpDir();
  git(dir, 'init', '-q');
  write(dir, 'run.sh', 'echo hi\n');
  if (process.platform !== 'win32') {
    const before = treeFingerprint(dir).hash;
    fs.chmodSync(path.join(dir, 'run.sh'), 0o755);
    assert.notEqual(treeFingerprint(dir).hash, before, 'mode change');
  }
  fs.mkdirSync(path.join(dir, 'a'));
  fs.mkdirSync(path.join(dir, 'b'));
  if (trySymlink(path.join(dir, 'a'), path.join(dir, 'link'))) {
    const before = treeFingerprint(dir).hash;
    fs.rmSync(path.join(dir, 'link'), { recursive: false, force: true });
    trySymlink(path.join(dir, 'b'), path.join(dir, 'link'));
    assert.notEqual(treeFingerprint(dir).hash, before, 'symlink retarget');
    fs.rmSync(path.join(dir, 'link'), { force: true });
  } else t.diagnostic('symlinks unavailable; retarget case skipped');

  const src = tmpDir();
  git(src, 'init', '-q');
  write(src, 'lib.txt', 'v1');
  git(src, 'add', '-A');
  git(src, 'commit', '-q', '-m', 'v1');
  git(dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', src, 'sub');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'pin sub');
  const pinned = git(dir, 'rev-parse', 'HEAD');
  const proven = treeFingerprint(dir, undefined, { gitIds: true });
  assert.equal(commitDrift(dir, pinned, proven.entries), null);
  git(path.join(dir, 'sub'), 'commit', '-q', '--allow-empty', '-m', 'same files, new commit');
  const moved = treeFingerprint(dir, undefined, { gitIds: true });
  assert.notEqual(moved.hash, proven.hash, 'submodule moved');
  assert.match(commitDrift(dir, pinned, moved.entries), /sub is at .* but the commit pins/);
});

test('R2-5: a stage contract linked outside the repo is refused', async (t) => {
  const dir = await repo();
  await cli(dir, ['new', 'x']);
  const outside = tmpDir();
  write(outside, 'CONTEXT.md', '---\ninputs: []\n---\nSECRET FROM OUTSIDE\n');
  fs.rmSync(path.join(dir, 'factory/stages/01-grill'), { recursive: true });
  if (!trySymlink(outside, path.join(dir, 'factory/stages/01-grill'))) { t.skip('symlinks unavailable'); return; }
  const r = await cli(dir, ['context']);
  assert.equal(r.code, 1);
  assert.match(r.err, /outside the repo/);
  assert.doesNotMatch(r.out, /SECRET FROM OUTSIDE/);
});

test('R2-6: records from before the hash-format change are read with their own algorithm', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'legacy']);
  const rd = runDir(dir);
  const grill = '# Grill\n## Decisions\n- D1: x. Why: y\n## Open questions\nnone\n';
  write(dir, `${rd}/01-grill/grill.md`, grill);
  write(dir, `${rd}/05-prove/verdict.json`, '{}');
  const ledger = path.join(dir, rd, 'ledger.ndjson');
  appendEvent(ledger, { type: 'gate_pass', stage: '01-grill', artifactHash: sha256(grill) }); // legacy: one file, no format
  let run = openRun(dir);
  assert.deepEqual(run.drift, [], 'an unchanged legacy grill is not drift');
  // (Passes count only in stage order, so the stages between are passed first.)
  for (const stage of ['02-spec', '03-slice', '04-build']) appendEvent(ledger, { type: 'gate_pass', stage });
  appendEvent(ledger, { type: 'gate_pass', stage: '05-prove', artifactHash: sha256('{}') }); // legacy 05 never covered proof.md
  run = openRun(dir);
  assert.ok(run.drift.includes('05-prove'), run.drift.join());
});

test('R2-7: an unreadable folder fails the fingerprint instead of vanishing from it', () => {
  const dir = tmpDir();
  write(dir, 'locked/secret.txt', 'x');
  // Simulate EACCES on every OS (chmod 000 does nothing on Windows or as root).
  const real = fs.readdirSync;
  fs.readdirSync = (p, ...rest) => {
    if (String(p).endsWith('locked')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    return real(p, ...rest);
  };
  try {
    assert.throws(() => treeFingerprint(dir), /cannot read .*locked.*EACCES/);
  } finally {
    fs.readdirSync = real;
  }
});

const NPM_SHIM = (tail) => [
  '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
  'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
  `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\tool\\cli.js" ${tail}`, '',
].join('\r\n');

test('R2-8: only real npm shims are unwrapped; wrappers with fixed flags keep cmd.exe semantics', () => {
  const dir = tmpDir();
  write(dir, 'node_modules/tool/cli.js', '');
  const npm = write(dir, 'tool.cmd', NPM_SHIM('%*'));
  const fixed = write(dir, 'report.cmd', NPM_SHIM('--summary %*'));
  const plain = write(dir, 'plain.cmd', '@echo off\r\nnode "%~dp0\\node_modules\\tool\\cli.js" --summary %*\r\n');
  const expected = path.join(dir, 'node_modules', 'tool', 'cli.js');
  assert.deepEqual(unwrapNpmShim(npm), { script: expected, node: null });
  assert.equal(unwrapNpmShim(fixed), null);
  assert.equal(unwrapNpmShim(plain), null);
  // Simulated Windows: give PATH a node.exe even where the real host's node has no extension (Linux, macOS).
  const bin = tmpDir();
  write(bin, 'node.exe', '');
  const env = { ...process.env, PATH: bin, Path: bin, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  const saved = _platform.win32;
  _platform.win32 = true;
  try {
    const p = planSpawn([npm, 'a prompt with spaces & ampersands'], env, dir);
    assert.deepEqual(p.args, [expected, 'a prompt with spaces & ampersands']);
    assert.match(path.basename(p.file), /^node(\.exe)?$/i);
    assert.equal(planSpawn([fixed, 'exec']).verbatim, true);
  } finally {
    _platform.win32 = saved;
  }
});

test('R2-9: drifted artifacts never reach a prompt, a commit, or CI', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '02-spec');
  write(dir, `${rd}/01-grill/grill.md`, read(dir, `${rd}/01-grill/grill.md`).replace('greet returns', 'greet RETURNS'));
  const c = await cli(dir, ['context']);
  assert.equal(c.code, 1);
  assert.match(c.err, /changed after their gate passed/);
  const k = await cli(dir, ['check']);
  assert.equal(k.code, 1);
  assert.match(k.out, /FAIL\s+artifacts-intact/);
});

test('R2-10: the guard protects the hook launcher, and shell writes to hook settings and git hooks', () => {
  const sh = (tool, command) => guardDecision({ tool_name: tool, tool_input: { command } }).block;
  const edit = (file_path) => guardDecision({ tool_name: 'Edit', tool_input: { file_path } }).block;
  assert.ok(edit('/repo/factory/lockin.mjs'));
  assert.ok(edit('C:\\Repo\\Factory\\Lockin.mjs'));
  assert.ok(!edit('/repo/factory/lockin.mjs.bak'));
  assert.ok(sh('Bash', 'echo "x" > factory/lockin.mjs'));
  assert.ok(sh('PowerShell', 'Set-Content .claude\\settings.json "{}"'));
  assert.ok(sh('Bash', 'printf x > .claude/settings.local.json'));
  assert.ok(sh('Bash', 'cp evil.sh .git/hooks/pre-commit'));
  assert.ok(sh('PowerShell', 'Copy-Item evil .git\\hooks\\pre-commit'));
  assert.ok(!sh('Bash', 'node factory/lockin.mjs gate'));
  assert.ok(!sh('Bash', 'cat .claude/settings.json'));
});

test('R2-11: a PR-only ship is printed and recorded as unverified', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '06-ship');
  write(dir, `${rd}/06-ship/ship.md`, '# Ship\nhttps://github.com/acme/app/pull/12\n');
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 0, g.err);
  assert.match(g.out, /pull request URL, NOT verified offline/);
  const ev = lastGatePass(dir);
  assert.equal(ev.shipVerified, false);
  assert.match(ev.shipped, /pull\/12/);
});

test('R2-12: loadConfig validates the file as written, before defaults are merged', async () => {
  const dir = await repo();
  const good = read(dir, 'factory/config.json');
  for (const [content, re] of [
    ['[]', /must be a JSON object/],
    ['{"budgets":"typo"}', /budgets must be an object/],
    [JSON.stringify({ ...JSON.parse(good), roles: { builder: ['alpha'] } }), /roles\.builder must be an adapter name/],
  ]) {
    write(dir, 'factory/config.json', content);
    assert.throws(() => loadConfig(dir), re, content);
  }
  write(dir, 'factory/config.json', good);
  assert.doesNotThrow(() => loadConfig(dir));
});

test('R2-13: every acceptance criterion is a checkbox; an empty Corrections section fails', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '02-spec');
  write(dir, `${rd}/02-spec/spec.md`, `${SPEC}- greet also handles empty names\n`);
  assert.match((await cli(dir, ['gate'])).err, /this one is not: "greet also handles empty names"/);

  const dir2 = await repo();
  const rd2 = await advanceTo(dir2, '07-retro');
  write(dir2, `${rd2}/07-retro/retro.md`, '# Retro\n## Corrections\n\n## Notes\nfine\n');
  assert.match((await cli(dir2, ['gate'])).err, /"## Corrections" is empty/);
});

test('R2-14: doctor resolves repo-relative adapters from a subfolder, like dispatch does', async () => {
  const dir = await repo();
  write(dir, 'tools/run-model', '');
  const cfg = JSON.parse(read(dir, 'factory/config.json'));
  cfg.adapters.alpha = { cmd: 'tools/run-model', args: [], model: 'acme/alpha' };
  write(dir, 'factory/config.json', JSON.stringify(cfg, null, 2));
  fs.mkdirSync(path.join(dir, 'deep', 'er'), { recursive: true });
  const r = await cli(path.join(dir, 'deep', 'er'), ['doctor']);
  assert.match(r.out, /OK\s+adapter alpha: tools\/run-model at /);
});

test('R2-15: an edited guard hook is reported and repaired by reinstall', async () => {
  const dir = await repo();
  const other = { type: 'command', command: 'echo', args: ['mine'] };
  const narrowed = { type: 'command', command: 'node', args: ['${CLAUDE_PROJECT_DIR}/factory/lockin.mjs', 'guard'] };
  write(dir, '.claude/settings.json', JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [narrowed, other] }] } }));
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+Claude Code guard hook/);
  assert.equal((await cli(dir, ['hooks', 'install', '--claude'])).code, 0);
  const s = JSON.parse(read(dir, '.claude/settings.json'));
  const lockinHooks = s.hooks.PreToolUse.flatMap((e) => e.hooks.filter((h) => h.command === 'node').map((h) => ({ matcher: e.matcher, ...h })));
  assert.equal(lockinHooks.length, 1);
  assert.equal(lockinHooks[0].matcher, 'Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit|Read|Grep|Glob');
  assert.equal(lockinHooks[0].onFailure, 'block');
  assert.ok(s.hooks.PreToolUse.some((e) => e.hooks.some((h) => h.command === 'echo')), 'the user hook survives');
  assert.match((await cli(dir, ['doctor'])).out, /OK\s+Claude Code guard hook/);
});

test('R2-16: a SHA-256 repository ships with its full 64-character commit id', async (t) => {
  let dir;
  try {
    dir = await repo({ objectFormat: 'sha256' });
  } catch (e) {
    // Skip only when this git cannot create a SHA-256 repository; any other setup failure is a failure.
    const why = `${e.message}\n${e.stderr || ''}`;
    if (!/object.?format|sha256|unknown option/i.test(why) || /init failed/.test(why)) throw e;
    t.skip(`git without sha256 support: ${e.message.split('\n')[0]}`);
    return;
  }
  await advanceTo(dir, '07-retro'); // the 06 gate parses a 64-hex id and checks the commit
  const ev = lastGatePass(dir);
  assert.equal(ev.stage, '06-ship');
  assert.match(ev.shipped, /^commit [0-9a-f]{64}$/);
  assert.equal(ev.shipVerified, true);
});

