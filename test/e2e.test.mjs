import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  APPROVE_ENV, GRILL, SLICES, SPEC, TEST_SRC, advanceTo, cli, git, read, repo, runDir, write,
} from './helpers.mjs';

test('a full run passes all seven gates, honestly', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, 'done');
  const s = await cli(dir, ['status', '--json']);
  assert.equal(JSON.parse(s.out).stage, 'done');
  const all = await cli(dir, ['status', '--all', '--json']);
  const totals = JSON.parse(all.out).totals;
  assert.equal(totals.gatePasses, 7);
  assert.ok(totals.red >= 1 && totals.green >= 1);
  const ledger = read(dir, `${rd}/ledger.ndjson`).trim().split('\n').map(JSON.parse);
  const approvals = ledger.filter((e) => e.type === 'approve');
  assert.deepEqual(approvals.map((a) => [a.stage, a.mode, a.by]), [['01-grill', 'noninteractive', 'tester'], ['05-prove', 'noninteractive', 'tester']]);
});

test('01-grill: open questions, missing decisions, and placeholders block the gate', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'x']);
  const rd = runDir(dir);
  write(dir, `${rd}/01-grill/grill.md`, '# Grill\n## Decisions\n## Open questions\n- should it be async?\nTBD on naming\n');
  const r = await cli(dir, ['gate']);
  assert.equal(r.code, 1);
  assert.match(r.err, /Decisions/);
  assert.match(r.err, /open question/);
  assert.match(r.err, /placeholder/);
});

test('01-grill: a passing gate waits for a human; agents without a TTY cannot approve', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'x']);
  write(dir, `${runDir(dir)}/01-grill/grill.md`, GRILL);
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 3);
  assert.match(g.out, /waiting for human approval/);
  const a = await cli(dir, ['approve']);
  assert.equal(a.code, 1);
  assert.match(a.err, /interactive terminal/);
});

test('approve in a terminal requires typing the run id', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'x']);
  write(dir, `${runDir(dir)}/01-grill/grill.md`, GRILL);
  const wrong = await cli(dir, ['approve'], { isTTY: true, answer: 'yes' });
  assert.equal(wrong.code, 1);
  const right = await cli(dir, ['approve'], { isTTY: true, answer: path.basename(runDir(dir)) });
  assert.equal(right.code, 0);
  assert.equal((await cli(dir, ['gate'])).code, 0);
});

test('an approval is bound to the artifact: editing grill.md after approval voids it', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'x']);
  const f = `${runDir(dir)}/01-grill/grill.md`;
  write(dir, f, GRILL);
  await cli(dir, ['approve'], { env: APPROVE_ENV });
  write(dir, f, GRILL.replace('A greet(name) function.', 'A greet(name) function that also logs (edited after approval).'));
  assert.equal((await cli(dir, ['gate'])).code, 3);
});

test('02-spec needs checkbox acceptance criteria', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '02-spec');
  write(dir, `${rd}/02-spec/spec.md`, SPEC.replace('- [ ] greet', '- greet'));
  const r = await cli(dir, ['gate']);
  assert.equal(r.code, 1);
  assert.match(r.err, /checkbox/);
});

test('03-slice rejects cycles, unknown blockers, string commands, and missing verify', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '03-slice');
  write(dir, `${rd}/03-slice/slices.json`, JSON.stringify({
    slices: [
      { id: 'a', title: 'a', blocked_by: ['b'], acceptance: ['x'], verify: [['node', '-v']] },
      { id: 'b', title: 'b', blocked_by: ['a'], acceptance: ['x'], verify: [['node', '-v']] },
      { id: 'c', title: 'c', blocked_by: ['ghost'], acceptance: ['x'], verify: ['npm test'] },
      { id: 'd', title: 'd', acceptance: [], verify: [] },
    ],
  }));
  const r = await cli(dir, ['gate']);
  assert.equal(r.code, 1);
  assert.match(r.err, /unknown "ghost"/);
  assert.match(r.err, /argv array/);
  assert.match(r.err, /needs >= 1 verify/);
  assert.match(r.err, /needs >= 1 acceptance/);
  write(dir, `${rd}/03-slice/slices.json`, JSON.stringify({ slices: SLICES.slices.concat([
    { id: 'p', title: 'p', blocked_by: ['q'], acceptance: ['x'], verify: [['node', '-v']] },
    { id: 'q', title: 'q', blocked_by: ['p'], acceptance: ['x'], verify: [['node', '-v']] },
  ]) }));
  assert.match((await cli(dir, ['gate'])).err, /cycle: p -> q -> p|cycle: q -> p -> q/);
});

test('03-slice gate prints and locks the commands; editing slices.json afterwards is refused', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '03-slice');
  write(dir, `${rd}/03-slice/slices.json`, JSON.stringify(SLICES));
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 0);
  assert.match(g.out, /greet: node --test greet.test.mjs/);
  const tampered = JSON.parse(JSON.stringify(SLICES));
  tampered.slices[0].verify = [['node', '-e', 'process.exit(0)']];
  write(dir, `${rd}/03-slice/slices.json`, JSON.stringify(tampered));
  const v = await cli(dir, ['verify']);
  assert.equal(v.code, 1);
  assert.match(v.err, /changed after the 03-slice gate/);
});

test('04-build: GREEN without a prior RED fails the gate (test-first is enforced)', async () => {
  const dir = await repo();
  await advanceTo(dir, '04-build');
  write(dir, 'greet.test.mjs', TEST_SRC);
  write(dir, 'greet.mjs', 'export const greet = (n) => `Hello, ${n}!`;\n');
  assert.equal((await cli(dir, ['verify', '--slice', 'greet'])).code, 0);
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /no failing \(RED\) verify recorded before the first GREEN/);
});

test('04-build: the gate re-runs verify, so a regression after GREEN fails', async () => {
  const dir = await repo();
  await advanceTo(dir, '04-build');
  write(dir, 'greet.test.mjs', TEST_SRC);
  write(dir, 'greet.mjs', 'export const greet = () => "";\n');
  await cli(dir, ['verify', '--slice', 'greet']);
  write(dir, 'greet.mjs', 'export const greet = (n) => `Hello, ${n}!`;\n');
  await cli(dir, ['verify', '--slice', 'greet']);
  write(dir, 'greet.mjs', 'export const greet = () => "broken";\n');
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /verify fails now/);
});

test('05-prove: stale proof, wrong proof hash, same models, and REWORK are all rejected', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '05-prove');
  const p = await cli(dir, ['prove']);
  assert.equal(p.code, 0);
  const hash = p.out.match(/proof ([0-9a-f]{64})/)[1];
  write(dir, `${rd}/05-prove/proof.md`, '# Proof\n');
  const verdict = (o) => write(dir, `${rd}/05-prove/verdict.json`, JSON.stringify({ verdict: 'SHIP', proof: hash, builder_model: 'anthropic/claude', verifier_model: 'openai/codex', ...o }));

  verdict({ verifier_model: 'Anthropic/Claude' });
  assert.match((await cli(dir, ['gate'])).err, /independence/);
  verdict({ proof: 'f'.repeat(64) });
  assert.match((await cli(dir, ['gate'])).err, /latest proof hash/);
  verdict({ verdict: 'REWORK' });
  assert.match((await cli(dir, ['gate'])).err, /not "SHIP"/);

  verdict({});
  write(dir, 'greet.mjs', 'export const greet = (n) => `Hello, ${n}!!`;\n'); // code changed after proof
  assert.match((await cli(dir, ['gate'])).err, /changed after the latest proof/);
  write(dir, 'untracked-new-file.txt', 'x'); // untracked files count too
  write(dir, 'greet.mjs', 'export const greet = (n) => `Hello, ${n}!`;\n');
  assert.match((await cli(dir, ['gate'])).err, /changed after the latest proof/);
  fs.rmSync(path.join(dir, 'untracked-new-file.txt'));
  assert.equal((await cli(dir, ['gate'])).code, 3); // fresh again; waits for the human
});

test('a hand-edited ledger stops every command', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '04-build');
  const f = path.join(dir, rd, 'ledger.ndjson');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('"stage":"01-grill"', '"stage":"01-grilled"'));
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /tampered or corrupted/);
  assert.equal((await cli(dir, ['check'])).code, 1);
});

test('stage order: verify and prove refuse to run outside their stage', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'x']);
  assert.match((await cli(dir, ['verify'])).err, /verify runs in 04-build/);
  assert.match((await cli(dir, ['prove'])).err, /prove runs in 05-prove/);
});

test('06-ship needs a SHA or URL and green checks', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '06-ship');
  write(dir, `${rd}/06-ship/ship.md`, '# Ship\nshipped it\n');
  assert.match((await cli(dir, ['gate'])).err, /SHA or the PR URL/);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'greet');
  write(dir, `${rd}/06-ship/ship.md`, `# Ship\n${git(dir, 'rev-parse', 'HEAD')}\n`);
  await cli(dir, ['learn', 'pending-lesson', '--why', 'not encoded yet']);
  assert.match((await cli(dir, ['gate'])).err, /check "pending-lesson" fails/);
});
