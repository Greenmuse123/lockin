// Regression tests for the fifty-eighth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { appendEvent } from '../src/lib/ledger.mjs';
import { openRun, passedProof } from '../src/lib/factory.mjs';
import { APPROVE_ENV, GRILL, advanceTo, cli, read, repo, write } from './helpers.mjs';

const events = (dir, rd) => read(dir, `${rd}/ledger.ndjson`).trim().split('\n').map(JSON.parse);
const ledger = (dir, rd) => path.join(dir, rd, 'ledger.ndjson');

async function proven(before = () => {}) {
  const dir = await repo();
  const rd = await advanceTo(dir, '05-prove');
  before(dir);
  const p = await cli(dir, ['prove']);
  assert.equal(p.code, 0, p.err);
  const hash = p.out.match(/proof ([0-9a-f]{64})/)[1];
  assert.equal((await cli(dir, ['dispatch', 'verifier'])).code, 0);
  write(dir, `${rd}/05-prove/proof.md`, '# Proof\n- greet("Ada") checked by running node: Hello, Ada!\n');
  write(dir, `${rd}/05-prove/verdict.json`, JSON.stringify({ verdict: 'SHIP', proof: hash, builder_model: 'acme/alpha', verifier_model: 'acme/beta' }));
  return { dir, rd };
}
const grillGate = async (notes) => {
  const dir = await repo();
  await cli(dir, ['new', 'greeting']);
  const rd = fs.readdirSync(path.join(dir, 'factory', 'runs')).filter((n) => /^\d/.test(n))[0];
  write(dir, `factory/runs/${rd}/01-grill/grill.md`, `${GRILL}\n## Notes\n${notes}`);
  return cli(dir, ['gate']);
};

const REFORMAT = `import fs from 'node:fs'; import path from 'node:path';
export const id = 'formats-json';
export function run(root) {
  if (process.env.FORMAT_MANIFEST) {
    const runs = path.join(root, 'factory', 'runs');
    for (const r of fs.readdirSync(runs).filter((n) => /^\\d/.test(n))) {
      const dir = path.join(runs, r, 'proofs');
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir)) fs.writeFileSync(path.join(dir, f), JSON.stringify(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')), null, 2));
    }
  }
  return { ok: true, message: 'formatted' };
}
`;

test('R58-1: a check that reformats the sealed proof manifest during gate 06 voids the pass', async (t) => {
  t.after(() => { delete process.env.FORMAT_MANIFEST; });
  const { dir, rd } = await proven((d) => write(d, 'factory/checks/formats-json.mjs', REFORMAT));
  assert.equal((await cli(dir, ['gate'], { env: APPROVE_ENV })).code, 3);
  assert.equal((await cli(dir, ['approve'], { env: APPROVE_ENV })).code, 0);
  assert.equal((await cli(dir, ['gate'])).code, 0);
  write(dir, `${rd}/06-ship/ship.md`, '# Ship\nhttps://example.com/acme/x/pull/1\n');
  process.env.FORMAT_MANIFEST = '1';
  const g = await cli(dir, ['gate']).catch((e) => ({ code: 99, err: e.message }));
  delete process.env.FORMAT_MANIFEST;
  assert.notEqual(g.code, 0);
  assert.match(g.err, /(artifacts-intact \(after learned checks\)" fails|a check changed run evidence while gate 06 ran): .*proof manifest .* was edited/);
  assert.equal(events(dir, rd).some((e) => e.type === 'gate_pass' && e.stage === '06-ship'), false);
});

test('R58-2: a late pass of a stage that was not open does not count on replay', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '04-build');
  assert.equal((await cli(dir, ['rewind', '03-slice'])).code, 0);
  appendEvent(ledger(dir, rd), { type: 'gate_pass', stage: '04-build', artifactHash: null }); // a slow 04 gate finishing late
  assert.equal((await cli(dir, ['gate'])).code, 0, '03 passes again');
  assert.equal(openRun(dir, path.basename(rd)).stageId, '04-build');
});

test('R58-3: a proof recorded before the 04 pass in effect is not evidence for 05', async () => {
  const { dir, rd } = await proven();
  const old = events(dir, rd).filter((e) => e.type === 'proof').pop();
  assert.equal((await cli(dir, ['rewind', '03-slice'])).code, 0);
  // An attempt an older lockin started after that rewind, finishing while 03 is open.
  const { hash, prev, ts, ...body } = old;
  appendEvent(ledger(dir, rd), { type: 'proof_started', attempt: 'late' });
  appendEvent(ledger(dir, rd), { ...body, attempt: 'late' });
  assert.equal((await cli(dir, ['gate'])).code, 0); // 03
  write(dir, 'greet.mjs', 'export const greet = () => "";\n');
  await cli(dir, ['verify', '--slice', 'greet']);
  write(dir, 'greet.mjs', 'export const greet = (n) => `Hello, ${n}!`;\n');
  assert.equal((await cli(dir, ['verify', '--slice', 'greet'])).code, 0);
  assert.equal((await cli(dir, ['gate'])).code, 0); // 04
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /no proof recorded since this stage opened/);
  const d = await cli(dir, ['dispatch', 'verifier']);
  assert.notEqual(d.code, 0);
});

test('R58-4: a blank list item and a Setext Open questions heading do not hide an open question', async () => {
  let g = await grillGate('-   \n  ~~~sh\n  echo hi\n    ~~~\n\n## Open questions\n- Who owns rollback?\n');
  assert.equal(g.code, 1);
  assert.match(g.err, /2 "## Open questions" sections/);
  g = await grillGate('Open questions\n--------------\n- Who owns rollback?\n');
  assert.equal(g.code, 1);
  assert.match(g.err, /2 "## Open questions" sections/);
});

test('R58-5: a 05 pass names the approval it validated, which then decides across hash formats', async () => {
  const A = { type: 'proof', hash: 'a', ok: true };
  const legacy = { type: 'approve', stage: '05-prove', artifactHash: 'raw', hashFormat: 2, hash: 'ap' };
  const pass = { type: 'gate_pass', stage: '05-prove', artifactHash: 'norm', hashFormat: 3, proof: 'a', approval: 'ap' };
  const r = passedProof([A, legacy, pass], { readVerdict: () => 'a', sameFiles: () => false });
  assert.equal(r.unknown, false);
  assert.equal(r.proof, A);
  const { dir, rd } = await proven();
  assert.equal((await cli(dir, ['gate'], { env: APPROVE_ENV })).code, 3);
  assert.equal((await cli(dir, ['approve'], { env: APPROVE_ENV })).code, 0);
  assert.equal((await cli(dir, ['gate'])).code, 0);
  const ev = events(dir, rd);
  assert.equal(ev.filter((e) => e.type === 'gate_pass' && e.stage === '05-prove').pop().approval, ev.filter((e) => e.type === 'approve').pop().hash);
});

test('R58-6: status totals say they cover the whole ledger history', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'greeting']);
  assert.match(JSON.parse((await cli(dir, ['status', '--json'])).out).countsCover, /whole ledger history/);
  assert.match(JSON.parse((await cli(dir, ['status', '--all', '--json'])).out).countsCover, /whole ledger history/);
  assert.match((await cli(dir, ['status', '--all'])).out, /whole ledger history/);
});
