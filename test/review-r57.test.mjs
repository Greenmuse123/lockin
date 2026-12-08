// Regression tests for the fifty-seventh independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { _lock, appendEvent } from '../src/lib/ledger.mjs';
import { bundleHash, openRun, passedProof, proofReaders, stageById } from '../src/lib/factory.mjs';
import { APPROVE_ENV, GRILL, TEST_SRC, advanceTo, cli, read, repo, write } from './helpers.mjs';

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

/** Run fn once, inside the next ledger lock acquisition. */
function onNextLock(t, fn) {
  const real = _lock.create;
  t.after(() => { _lock.create = real; });
  let armed = true;
  _lock.create = (p) => {
    if (armed && p.endsWith('ledger.ndjson.lock')) { armed = false; _lock.create = real; fn(); }
    return real(p);
  };
}

const FORMATTER = `import fs from 'node:fs'; import path from 'node:path';
export const id = 'formats-proof';
export function run(root) {
  if (process.env.FORMAT_PROOF) {
    const runs = path.join(root, 'factory', 'runs');
    for (const r of fs.readdirSync(runs).filter((n) => /^\\d/.test(n))) {
      const f = path.join(runs, r, '05-prove', 'proof.md');
      if (fs.existsSync(f)) fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('# Proof', '# Proof\\n'));
    }
  }
  return { ok: true, message: 'formatted' };
}
`;

test('R57-1: a check that rewrites approved evidence during gate 06 voids the pass', async (t) => {
  t.after(() => { delete process.env.FORMAT_PROOF; });
  const { dir, rd } = await proven((d) => write(d, 'factory/checks/formats-proof.mjs', FORMATTER));
  assert.equal((await cli(dir, ['gate'], { env: APPROVE_ENV })).code, 3);
  assert.equal((await cli(dir, ['approve'], { env: APPROVE_ENV })).code, 0);
  assert.equal((await cli(dir, ['gate'])).code, 0);
  write(dir, `${rd}/06-ship/ship.md`, '# Ship\nhttps://example.com/acme/x/pull/1\n');
  process.env.FORMAT_PROOF = '1';
  const g = await cli(dir, ['gate']).catch((e) => ({ code: 99, err: e.message }));
  delete process.env.FORMAT_PROOF;
  assert.notEqual(g.code, 0);
  // Caught by the evidence check rerun after learned checks (R59-3), or by the append guard.
  assert.match(g.err, /artifacts-intact \(after learned checks\)" fails: .*05-prove|changed after their gate passed while this gate ran: 05-prove/);
  assert.equal(events(dir, rd).some((e) => e.type === 'gate_pass' && e.stage === '06-ship'), false);
});

test('R57-2: five or more spaces after a list marker give the item a one-space content indent', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'greeting']);
  const rd = fs.readdirSync(path.join(dir, 'factory', 'runs')).filter((n) => /^\d/.test(n))[0];
  write(dir, `factory/runs/${rd}/01-grill/grill.md`, `${GRILL}\n## Notes\n-     npm ci\n  ~~~sh\n  echo hi\n    ~~~\n\n## Open questions\n- Who owns rollback?\n`);
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /2 "## Open questions" sections/);
});

test('R57-3: a RED recorded before the 03 pass in effect does not count (ledgers written before the guard)', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '04-build');
  const slicesHash = events(dir, rd).filter((e) => e.type === 'gate_pass' && e.stage === '03-slice').pop().slicesHash;
  assert.ok(slicesHash);
  write(dir, 'greet.test.mjs', TEST_SRC);
  assert.equal((await cli(dir, ['rewind', '03-slice'])).code, 0);
  // The old RED lands while 03 is open (as a verify started before the rewind would have, before R56).
  appendEvent(ledger(dir, rd), { type: 'verify', slice: 'greet', ok: false, started: true, slicesHash, results: [{ argv: ['node', '--test'], code: 1 }] });
  assert.equal((await cli(dir, ['gate'])).code, 0, '03 passes again with the same slices');
  write(dir, 'greet.mjs', 'export const greet = (n) => `Hello, ${n}!`;\n');
  assert.equal((await cli(dir, ['verify', '--slice', 'greet'])).code, 0);
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /no failing \(RED\) verify recorded before the first GREEN/);
  assert.match((await cli(dir, ['status'])).out, /GREEN \(no RED first\)/);
});

test('R57-4: a named 05 pass also needs an approval of the same files that approved its proof', () => {
  const A = { type: 'proof', hash: 'a', ok: true };
  const pass = { type: 'gate_pass', stage: '05-prove', artifactHash: 'hB', proof: 'a' };
  assert.equal(passedProof([A, { type: 'approve', stage: '05-prove', artifactHash: 'hA' }, pass]).unknown, true, 'approval of other files');
  assert.equal(passedProof([A, { type: 'approve', stage: '05-prove', artifactHash: 'hB', proof: 'z' }, pass]).unknown, true, 'approval of another proof');
  assert.equal(passedProof([A, { type: 'approve', stage: '05-prove', artifactHash: 'hB' }, pass], { readVerdict: () => 'z' }).unknown, true, 'older approval whose verdict names another proof');
  const ok = passedProof([A, { type: 'approve', stage: '05-prove', artifactHash: 'hB' }, pass], { readVerdict: () => 'a' });
  assert.equal(ok.unknown, false);
  assert.equal(ok.proof, A);
});

test('R57-5: an approval and a pass recorded under different hash formats still match the same files', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '06-ship');
  write(dir, `${rd}/05-prove/proof.md`, '# Proof\r\n- greet("Ada") checked by running node: Hello, Ada!\r\n');
  const run = openRun(dir, path.basename(rd));
  const stage = stageById('05-prove');
  const raw = bundleHash(run.dir, stage, { raw: true });
  const norm = bundleHash(run.dir, stage);
  assert.notEqual(raw, norm);
  const A = { type: 'proof', hash: 'a', ok: true };
  const ev = [A, { type: 'approve', stage: '05-prove', artifactHash: raw, hashFormat: 2 }, { type: 'gate_pass', stage: '05-prove', artifactHash: norm, hashFormat: 3 }];
  assert.equal(passedProof(ev, { ...proofReaders(run), readVerdict: () => 'a' }).unknown, false);
  assert.equal(passedProof(ev, { readVerdict: () => 'a' }).unknown, true, 'comparing raw hashes would refuse it');
});

test('R57-6: a slice plan changed at the moment prove takes the ledger lock is refused', async (t) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '05-prove');
  const before = events(dir, rd).filter((e) => e.type === 'proof_started').length;
  onNextLock(t, () => write(dir, `${rd}/03-slice/slices.json`, read(dir, `${rd}/03-slice/slices.json`).replace('"greet"', '"greet" ')));
  const p = await cli(dir, ['prove']).catch((e) => ({ code: 99, err: e.message }));
  assert.notEqual(p.code, 0);
  assert.match(p.err, /slices\.json changed while prove started/);
  assert.equal(events(dir, rd).filter((e) => e.type === 'proof_started').length, before);
});
