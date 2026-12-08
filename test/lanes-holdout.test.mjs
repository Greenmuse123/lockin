// The quick lane, and hidden scenarios (holdout) the builder never sees.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readLedger } from '../src/lib/ledger.mjs';
import { guardDecision } from '../src/commands/factory.mjs';
import { APPROVE_ENV, SLICES, TEST_SRC, cli, git, read, repo, runDir, tmpDir, write } from './helpers.mjs';

const ledgerOf = (dir) => readLedger(path.join(dir, runDir(dir), 'ledger.ndjson'));

/** RED then GREEN for the one greet slice. */
async function build(dir) {
  write(dir, 'greet.test.mjs', TEST_SRC);
  write(dir, 'greet.mjs', 'export const greet = () => "";\n');
  await cli(dir, ['verify', '--slice', 'greet']);
  write(dir, 'greet.mjs', 'export const greet = (n) => `Hello, ${n}!`;\n');
  const v = await cli(dir, ['verify', '--slice', 'greet']);
  assert.equal(v.code, 0, v.out);
}

/** prove, dispatch the verifier, write its artifacts, gate, approve, gate. */
async function passProve(dir, env = {}) {
  const rd = runDir(dir);
  const p = await cli(dir, ['prove'], { env });
  assert.equal(p.code, 0, `${p.out}
${p.err}`);
  const hash = p.out.match(/proof ([0-9a-f]{64})/)[1];
  const d = await cli(dir, ['dispatch', 'verifier']);
  assert.equal(d.code, 0, d.err);
  write(dir, `${rd}/05-prove/proof.md`, '# Proof\n- ran greet\n');
  write(dir, `${rd}/05-prove/verdict.json`, JSON.stringify({ verdict: 'SHIP', proof: hash, builder_model: 'acme/alpha', verifier_model: 'acme/beta' }));
  assert.equal((await cli(dir, ['gate'], { env: { ...APPROVE_ENV, ...env } })).code, 3);
  assert.equal((await cli(dir, ['approve'], { env: { ...APPROVE_ENV, ...env } })).code, 0);
  const g = await cli(dir, ['gate'], { env });
  assert.equal(g.code, 0, g.err);
}

test('quick lane: slice, build, prove, ship; no grill, spec or retro', async () => {
  const dir = await repo();
  const n = await cli(dir, ['new', '--quick', 'fix greeting']);
  assert.match(n.out, /at 03-slice \(quick lane/);
  assert.equal(ledgerOf(dir)[0].lane, 'quick', 'the lane is in the hash-chained ledger');
  assert.match((await cli(dir, ['status'])).out, /stage 03-slice \(1\/4\), quick lane/);
  const rd = runDir(dir);
  write(dir, `${rd}/03-slice/slices.json`, JSON.stringify(SLICES, null, 2));
  assert.equal((await cli(dir, ['gate'])).code, 0);
  await build(dir);
  assert.equal((await cli(dir, ['gate'])).code, 0);
  assert.match((await cli(dir, ['rewind', '01-grill'])).err, /quick-lane run; it has no 01-grill/);
  await passProve(dir);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'greet');
  write(dir, `${rd}/06-ship/ship.md`, `# Ship\nCommit ${git(dir, 'rev-parse', 'HEAD')}\n`);
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 0, g.err);
  assert.match(g.out, /complete/);
  assert.match((await cli(dir, ['status'])).out, /stage done/);
  assert.equal((await cli(dir, ['check'])).code, 0);
});

test('quick lane: the verifier, approval and independence still apply', async () => {
  const dir = await repo();
  await cli(dir, ['new', '--quick', 'x']);
  const rd = runDir(dir);
  write(dir, `${rd}/03-slice/slices.json`, JSON.stringify(SLICES, null, 2));
  await cli(dir, ['gate']);
  await build(dir);
  await cli(dir, ['gate']);
  const p = await cli(dir, ['prove']);
  const hash = p.out.match(/proof ([0-9a-f]{64})/)[1];
  write(dir, `${rd}/05-prove/proof.md`, '# Proof\n- x\n');
  write(dir, `${rd}/05-prove/verdict.json`, JSON.stringify({ verdict: 'SHIP', proof: hash, builder_model: 'acme/alpha', verifier_model: 'acme/beta' }));
  assert.match((await cli(dir, ['gate'])).err, /no successful verifier dispatch/);
});

/** A folder outside the repo with one hidden scenario that checks greet() differently from the slice. */
function hiddenScenarios(check = 'Hello, Grace!') {
  const dir = tmpDir('lockin holdout ');
  write(dir, 'hidden.mjs', `import { greet } from '${'file:///'}' + process.cwd().replace(/\\\\/g, '/') + '/greet.mjs';\n`);
  // A self-contained check: imported from the repo it runs in (cwd), failing with exit 1.
  write(dir, 'hidden.mjs', [
    "import path from 'node:path';",
    "import { pathToFileURL } from 'node:url';",
    "const { greet } = await import(pathToFileURL(path.join(process.cwd(), 'greet.mjs')).href);",
    `if (greet('Grace') !== ${JSON.stringify(check)}) process.exit(1);`,
    '',
  ].join('\n'));
  write(dir, 'scenarios.json', JSON.stringify({ scenarios: [{ id: 'greets-anyone', title: 'any name', verify: [['node', '{holdout}/hidden.mjs']] }] }));
  return dir;
}

async function holdoutRepo() {
  const dir = await repo();
  const cfg = JSON.parse(read(dir, 'factory/config.json'));
  cfg.holdout = true;
  write(dir, 'factory/config.json', JSON.stringify(cfg, null, 2));
  await cli(dir, ['new', '--quick', 'greet']);
  write(dir, `${runDir(dir)}/03-slice/slices.json`, JSON.stringify(SLICES, null, 2));
  return dir;
}

test('holdout: 03-slice commits to hidden scenarios that live outside the repo', async () => {
  const dir = await holdoutRepo();
  assert.match((await cli(dir, ['gate'])).err, /LOCKIN_HOLDOUT is not set/);
  write(dir, 'inside/scenarios.json', '{}');
  assert.match((await cli(dir, ['gate'], { env: { LOCKIN_HOLDOUT: path.join(dir, 'inside') } })).err, /inside the repository/);
  const hidden = hiddenScenarios();
  const g = await cli(dir, ['gate'], { env: { LOCKIN_HOLDOUT: hidden } });
  assert.equal(g.code, 0, g.err);
  assert.doesNotMatch(g.out, /hidden\.mjs|greets-anyone/, 'their commands are never printed');
  const pass = ledgerOf(dir).filter((e) => e.type === 'gate_pass').pop();
  assert.match(pass.holdoutHash, /^[0-9a-f]{64}$/);
  assert.equal(pass.holdoutCount, 1);
});

test('holdout: prove runs them, reports counts only, and 05 requires them', async () => {
  const dir = await holdoutRepo();
  const hidden = hiddenScenarios();
  const env = { LOCKIN_HOLDOUT: hidden };
  await cli(dir, ['gate'], { env });
  await build(dir);
  await cli(dir, ['gate']);

  // Without the scenarios, the proof fails.
  const blind = await cli(dir, ['prove']);
  assert.equal(blind.code, 1);
  assert.match(blind.err, /LOCKIN_HOLDOUT is not set/);

  // A build that passes its own slice but not the hidden scenario fails the proof, and says nothing of why.
  write(dir, 'greet.mjs', 'export const greet = (n) => n === "Ada" ? "Hello, Ada!" : "";\n');
  const caught = await cli(dir, ['prove'], { env });
  assert.equal(caught.code, 1);
  assert.match(caught.out, /hidden scenarios: 0\/1 pass/);
  assert.doesNotMatch(`${caught.out}\n${caught.err}`, /greets-anyone|any name|hidden\.mjs|Grace/);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, runDir(dir), 'ledger.ndjson'), 'utf8'), /greets-anyone|hidden\.mjs/);

  // Changing the scenarios after the commitment fails the proof.
  write(dir, 'greet.mjs', 'export const greet = (n) => `Hello, ${n}!`;\n');
  const other = hiddenScenarios('Hello, Grace!!');
  const changedRun = await cli(dir, ['prove'], { env: { LOCKIN_HOLDOUT: other } });
  assert.match(changedRun.err, /changed after the 03-slice gate/, changedRun.out);

  await passProve(dir, env);
  const proof = ledgerOf(dir).filter((e) => e.type === 'proof').pop();
  assert.deepEqual([proof.holdout.passed, proof.holdout.failed], [1, 0]);
});

test('holdout: verify commands and dispatched models never see LOCKIN_* settings', async () => {
  const dir = await repo();
  await cli(dir, ['new', '--quick', 'env']);
  const rd = runDir(dir);
  write(dir, 'leak.mjs', "if (process.env.LOCKIN_HOLDOUT) process.exit(1);\n");
  write(dir, `${rd}/03-slice/slices.json`, JSON.stringify({ slices: [{ id: 'env', title: 'env', acceptance: ['no leak'], verify: [['node', 'leak.mjs']] }] }));
  await cli(dir, ['gate']);
  process.env.LOCKIN_HOLDOUT = tmpDir();
  try {
    assert.equal((await cli(dir, ['verify', '--slice', 'env'])).code, 0);
  } finally {
    delete process.env.LOCKIN_HOLDOUT;
  }
});

test('holdout: the guard refuses agent tool calls that reach for the scenarios', () => {
  const holdout = 'C:\\Users\\me\\secret-scenarios';
  const call = (tool_name, tool_input) => guardDecision({ tool_name, tool_input }, { holdout }).block;
  assert.equal(call('Read', { file_path: 'C:\\Users\\me\\secret-scenarios\\scenarios.json' }), true);
  assert.equal(call('Bash', { command: 'cat c:/users/me/secret-scenarios/hidden.mjs' }), true);
  assert.equal(call('Bash', { command: 'echo $LOCKIN_HOLDOUT' }), true);
  assert.equal(call('PowerShell', { command: 'Get-ChildItem env:LOCKIN_HOLDOUT' }), true);
  assert.equal(call('Grep', { pattern: 'x', path: 'C:/Users/me/secret-scenarios' }), true);
  assert.equal(call('Read', { file_path: 'C:\\Users\\me\\repo\\greet.mjs' }), false);
  assert.equal(call('Bash', { command: 'node factory/lockin.mjs prove' }), false);
  assert.equal(call('Glob', { pattern: 'C:/Users/me/secret-scenarios/**' }), true);
  assert.equal(call('Edit', { file_path: 'C:\Users\me\repo\README.md', old_string: 'x', new_string: 'export LOCKIN_HOLDOUT=~/h' }), false, 'docs that mention it stay editable');
});
