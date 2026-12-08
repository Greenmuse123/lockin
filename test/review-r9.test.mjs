// Regression tests for the ninth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { appendEvent, readLedger } from '../src/lib/ledger.mjs';
import { _lineEndings, commitDrift, treeFingerprint } from '../src/lib/fingerprint.mjs';
import { _staged, stagedCheck } from '../src/lib/checks.mjs';
import { loadHoldout } from '../src/lib/holdout.mjs';
import { buildContext, runsLockinCheck } from '../src/commands/factory.mjs';
import { loadConfig, openRun } from '../src/lib/factory.mjs';
import { SLICES, TEST_SRC, advanceTo, cli, git, read, repo, runDir, tmpDir, write } from './helpers.mjs';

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
const ledgerFile = (dir) => path.join(dir, runDir(dir), 'ledger.ndjson');
const setCfg = (dir, patch) => write(dir, 'factory/config.json', JSON.stringify({ ...JSON.parse(read(dir, 'factory/config.json')), ...patch }, null, 2));

async function build(dir) {
  write(dir, 'greet.test.mjs', TEST_SRC);
  write(dir, 'greet.mjs', 'export const greet = () => "";\n');
  await cli(dir, ['verify', '--slice', 'greet']);
  write(dir, 'greet.mjs', 'export const greet = (n) => `Hello, ${n}!`;\n');
  assert.equal((await cli(dir, ['verify', '--slice', 'greet'])).code, 0);
}

async function holdoutRun() {
  const dir = await repo();
  setCfg(dir, { holdout: true });
  await cli(dir, ['new', '--quick', 'greet']);
  write(dir, `${runDir(dir)}/03-slice/slices.json`, JSON.stringify(SLICES, null, 2));
  return dir;
}

/** A holdout folder: files by name, and scenarios as [id, script file] pairs run with node. */
function holdoutFolder(files, list) {
  const dir = tmpDir('lockin holdout ');
  for (const [k, v] of Object.entries(files)) write(dir, k, v);
  write(dir, 'scenarios.json', JSON.stringify({ scenarios: list.map(([id, file]) => ({ id, verify: [['node', `{holdout}/${file}`]] })) }));
  return dir;
}
const HERE = "import fs from 'node:fs';\nimport path from 'node:path';\nimport { fileURLToPath } from 'node:url';\nconst here = (n) => path.join(path.dirname(fileURLToPath(import.meta.url)), n);\n";

test('R9-1: the legacy crlf attribute is read like text (crlf=auto keeps a NUL file as is)', () => {
  const dir = gitRepo();
  write(dir, '.gitattributes', 'fixture.dat crlf=auto eol=lf\n');
  bytes(dir, 'fixture.dat', 'a\0\nb\n');
  const lfCommit = commit(dir, 'LF');
  bytes(dir, 'fixture.dat', 'a\0\r\nb\r\n');
  const kept = commit(dir, 'git keeps these binary bytes');
  assert.match(commitDrift(dir, lfCommit, proven(dir).filter((e) => e.path === 'fixture.dat')), /fixture\.dat differs from the commit/);
  assert.equal(commitDrift(dir, kept, proven(dir)), null);
});

test('R9-2: a scenario that changes a later one\'s fixture fails the proof, even if it is restored', async () => {
  const dir = await holdoutRun();
  const h = holdoutFolder({
    'golden.txt': 'old',
    'setup.mjs': `${HERE}fs.writeFileSync(here('golden.txt'), 'new');\n`,
    'check.mjs': `${HERE}const ok = fs.readFileSync(here('golden.txt'), 'utf8') === 'new';\nfs.writeFileSync(here('golden.txt'), 'old');\nprocess.exit(ok ? 0 : 1);\n`,
  }, [['setup', 'setup.mjs'], ['check', 'check.mjs']]);
  const env = { LOCKIN_HOLDOUT: h };
  assert.equal((await cli(dir, ['gate'], { env })).code, 0);
  await build(dir);
  await cli(dir, ['gate']);
  const p = await cli(dir, ['prove'], { env });
  assert.equal(p.code, 1);
  assert.match(p.err, /changed while its scenarios ran/);
  assert.equal(read(h, 'golden.txt'), 'new', 'it stopped before the restoring scenario ran');
});

test('R9-3: a commitment from before exact-byte hashing must be redone', async () => {
  const dir = await holdoutRun();
  const h = holdoutFolder({ 'ok.mjs': 'process.exit(0);\n' }, [['a', 'ok.mjs']]);
  const env = { LOCKIN_HOLDOUT: h };
  assert.equal((await cli(dir, ['gate'], { env })).code, 0);
  // Replay the 03 pass as an older lockin recorded it: same hash, no format.
  const pass = readLedger(ledgerFile(dir)).filter((e) => e.type === 'gate_pass').pop();
  const { hash, prev, ts, holdoutFormat, ...old } = pass;
  assert.equal(holdoutFormat, 2);
  appendEvent(ledgerFile(dir), { run: pass.run, type: 'rewind', to: '03-slice' });
  appendEvent(ledgerFile(dir), old);
  await build(dir);
  assert.equal((await cli(dir, ['gate'])).code, 0);
  const p = await cli(dir, ['prove'], { env });
  assert.equal(p.code, 1);
  assert.match(p.err, /before exact-byte hashing; rewind 03-slice/);
});

test('R9-4: a link inside the repo pointing at an outside folder is refused', () => {
  const root = tmpDir();
  const outside = holdoutFolder({ 'ok.mjs': '' }, [['a', 'ok.mjs']]);
  fs.symlinkSync(outside, path.join(root, 'hidden-tests'), 'junction');
  assert.match(loadHoldout(root, { LOCKIN_HOLDOUT: path.join(root, 'hidden-tests') }).error, /inside the repository/);
  assert.equal(loadHoldout(root, { LOCKIN_HOLDOUT: outside }).error, undefined, 'the real folder itself is fine');
});

test('R9-5: `set -- -e` sets arguments, not errexit, so the hook is unverified in install and doctor', async () => {
  const check = 'node factory/lockin.mjs check --staged';
  const hook = `#!/bin/sh\nset -- -e\n${check}\nnpm test\n`;
  assert.equal(runsLockinCheck(hook), false);
  assert.equal(runsLockinCheck(`#!/bin/sh\nset -e foo\n${check}\nnpm test\n`), false);
  assert.equal(runsLockinCheck(`#!/bin/sh\nset -euo pipefail\n${check}\nnpm test\n`), true);
  assert.equal(runsLockinCheck(`#!/bin/sh\nset -o\n${check}\nnpm test\n`), false);
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, hook);
  fs.chmodSync(file, 0o755);
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /unverified/);
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(your own hook; unverified/);
});

test('R9-6: only eligible paths are classified in the index, and a large CRLF file fits a small heap', () => {
  const dir = gitRepo();
  write(dir, '.gitattributes', '* text=auto\n');
  bytes(dir, 'blob.bin', 'a\0\r\nb\r\n');
  bytes(dir, 'notes.txt', 'a\r\nb\r\n');
  bytes(dir, 'lone.bin', 'a\0\rb\n'.repeat(1000)); // a CR but no CRLF: never converted, never asked about
  bytes(dir, 'plain.txt', 'a\nb\n');
  commit(dir, 'all');
  _lineEndings.queried.length = 0;
  _lineEndings.record = true;
  proven(dir);
  _lineEndings.record = false;
  // What reached git's own invocations: only files holding a CRLF.
  assert.deepEqual(_lineEndings.queried.flat().sort(), ['blob.bin', 'notes.txt']);

  const big = gitRepo();
  write(big, '.gitattributes', '* text\n');
  bytes(big, 'big.txt', 'x\r\n'.repeat(8_000_000));
  const mod = new URL('../src/lib/fingerprint.mjs', import.meta.url).href;
  const out = execFileSync(process.execPath, ['--max-old-space-size=40', '--input-type=module', '-e',
    `import { treeFingerprint } from '${mod}'; const e = treeFingerprint(process.cwd(), undefined, { gitIds: true }).entries.find((x) => x.path === 'big.txt'); console.log(e.gitIdLf ? 'ok' : 'none');`,
  ], { cwd: big }).toString().trim();
  assert.equal(out, 'ok');
});

test('R9-7: doctor --smoke does not hand lockin variables (any case) to the model', async () => {
  const dir = await repo();
  write(dir, 'careful-model.mjs', "if (Object.keys(process.env).some((k) => /^lockin_/i.test(k))) process.exit(7);\nprocess.stdin.resume();\nprocess.stdin.on('end', () => process.stdout.write('LOCKIN_SMOKE_OK\\n'));\n");
  const cfg = JSON.parse(read(dir, 'factory/config.json'));
  cfg.adapters = { careful: { cmd: 'node', args: ['careful-model.mjs'], model: 'acme/careful' }, other: { cmd: 'node', args: ['careful-model.mjs'], model: 'acme/other' } };
  cfg.roles = { griller: 'careful', planner: 'careful', builder: 'careful', verifier: 'other' };
  write(dir, 'factory/config.json', JSON.stringify(cfg, null, 2));
  const r = await cli(dir, ['doctor', '--smoke'], { env: { lockin_holdout: tmpDir(), LOCKIN_APPROVER: 'x' } });
  assert.match(r.out, /OK\s+smoke careful \(acme\/careful\): exit 0/, r.out);
});

test('R9-8: staged-check instrumentation is off unless a test turns it on', async () => {
  const dir = await repo();
  await advanceTo(dir, '02-spec');
  git(dir, 'add', '-A');
  _staged.fetched.length = 0;
  _staged.reads.length = 0;
  assert.equal(_staged.record, false);
  assert.equal(stagedCheck().run(dir).ok, true);
  assert.deepEqual([_staged.fetched.length, _staged.reads.length], [0, 0]);
});

test('R9-9: a linked stage folder is refused even for 04-build, which has no artifacts', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '04-build');
  write(dir, 'greet.test.mjs', TEST_SRC);
  write(dir, 'greet.mjs', 'export const greet = () => "";\n');
  await cli(dir, ['verify', '--slice', 'greet']);
  write(dir, 'greet.mjs', 'export const greet = (n) => `Hello, ${n}!`;\n');
  await cli(dir, ['verify', '--slice', 'greet']);
  fs.renameSync(path.join(dir, rd, '04-build'), path.join(dir, 'moved-build'));
  fs.symlinkSync(path.join(dir, 'moved-build'), path.join(dir, rd, '04-build'), 'junction');
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /04-build is a symlink/);
});

test('R9-10: quick-lane input skipping does not depend on how the path is spelled', async () => {
  const dir = await repo();
  await cli(dir, ['new', '--quick', 'q']);
  write(dir, `${runDir(dir)}/03-slice/slices.json`, JSON.stringify(SLICES, null, 2));
  await cli(dir, ['gate']);
  write(dir, 'factory/reference/02-spec/policy.md', '# Policy\nkeep me\n');
  const contract = 'factory/stages/04-build/CONTEXT.md';
  write(dir, contract, read(dir, contract)
    .replace('  - {run}/02-spec/spec.md', '  - ./{run}/02-spec/spec.md')
    .replace('  - factory/reference/GLOSSARY.md', '  - factory/reference/GLOSSARY.md\n  - factory/reference/02-spec/policy.md'));
  const ctx = buildContext(dir, loadConfig(dir), openRun(dir), '04-build');
  const text = typeof ctx === 'string' ? ctx : ctx.text;
  assert.match(text, /keep me/);
});

test('R9-11: the docs say where hidden scenarios run and that a PR URL ships unverified', () => {
  const security = fs.readFileSync(new URL('../SECURITY.md', import.meta.url), 'utf8');
  assert.match(security, /from the repository root \(name their own files as `\{holdout\}\/\.\.\.`\)/);
  const doctrine = fs.readFileSync(new URL('../DOCTRINE.md', import.meta.url), 'utf8');
  assert.match(doctrine, /pull request URL is accepted and recorded as unverified/);
});
