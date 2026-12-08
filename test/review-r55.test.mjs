// Regression tests for the fifty-fifth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { _lock, appendEvent } from '../src/lib/ledger.mjs';
import { passedProof } from '../src/lib/factory.mjs';
import { main } from '../src/cli.mjs';
import { APPROVE_ENV, GRILL, advanceTo, cli, read, repo, write } from './helpers.mjs';

const events = (dir, rd) => read(dir, `${rd}/ledger.ndjson`).trim().split('\n').map(JSON.parse);
const ledger = (dir, rd) => path.join(dir, rd, 'ledger.ndjson');

async function proven() {
  const dir = await repo();
  const rd = await advanceTo(dir, '05-prove');
  const p = await cli(dir, ['prove']);
  assert.equal(p.code, 0, p.err);
  const hash = p.out.match(/proof ([0-9a-f]{64})/)[1];
  assert.equal((await cli(dir, ['dispatch', 'verifier'])).code, 0);
  write(dir, `${rd}/05-prove/proof.md`, '# Proof\n- greet("Ada") checked by running node: Hello, Ada!\n');
  write(dir, `${rd}/05-prove/verdict.json`, JSON.stringify({ verdict: 'SHIP', proof: hash, builder_model: 'acme/alpha', verifier_model: 'acme/beta' }));
  return { dir, rd };
}

/** Run fn once, inside the next ledger lock acquisition (between a command's validation and its append). */
function onNextLock(t, fn) {
  const real = _lock.create;
  t.after(() => { _lock.create = real; });
  let armed = true;
  _lock.create = (p) => {
    if (armed && p.endsWith('ledger.ndjson.lock')) { armed = false; _lock.create = real; fn(); }
    return real(p);
  };
}

test('R55-1: a rewind between ship validation and its append voids the 06 pass', async (t) => {
  const { dir, rd } = await proven();
  await cli(dir, ['gate'], { env: APPROVE_ENV });
  await cli(dir, ['approve'], { env: APPROVE_ENV });
  assert.equal((await cli(dir, ['gate'])).code, 0);
  write(dir, `${rd}/06-ship/ship.md`, '# Ship\nhttps://example.com/acme/x/pull/1\n');
  onNextLock(t, () => appendEvent(ledger(dir, rd), { type: 'rewind', to: '05-prove' }));
  const g = await cli(dir, ['gate']).catch((e) => ({ code: 99, err: e.message }));
  assert.notEqual(g.code, 0);
  assert.match(g.err, /ledger changed while/);
  assert.equal(events(dir, rd).some((e) => e.type === 'gate_pass' && e.stage === '06-ship'), false);
});

test('R55-2: a rewind between reading the slice plan and the proof start records no attempt', async (t) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '05-prove');
  onNextLock(t, () => appendEvent(ledger(dir, rd), { type: 'rewind', to: '03-slice' }));
  const p = await cli(dir, ['prove']).catch((e) => ({ code: 99, err: e.message }));
  assert.notEqual(p.code, 0);
  assert.match(p.err, /ledger changed while/);
  const ev = events(dir, rd);
  const at = ev.findLastIndex((e) => e.type === 'rewind');
  assert.equal(ev.slice(at).some((e) => e.type === 'proof_started' || e.type === 'proof'), false);
});

test('R55-3: a legacy (unnamed) 05 pass approved the proof its verdict names', async () => {
  const A = { type: 'proof', hash: 'a', ok: true };
  const B = { type: 'proof', hash: 'b', ok: true };
  const pass = { type: 'gate_pass', stage: '05-prove', artifactHash: 'h' };
  const ok = { type: 'approve', stage: '05-prove', artifactHash: 'h' };
  // B failed after the pass for A: A is superseded.
  const failedLater = passedProof([A, ok, pass, { type: 'proof_started', attempt: 'x' }, { type: 'proof', hash: 'c', attempt: 'x', ok: false }], { readVerdict: () => 'a' });
  assert.equal(failedLater.proof, A);
  assert.equal(failedLater.superseded, true);
  // B finished before the unnamed pass, but the approved verdict names A.
  const between = passedProof([A, B, ok, pass], { readVerdict: () => 'a' });
  assert.equal(between.proof, A);
  assert.equal(between.superseded, true);
  // No verdict proof in the ledger: unknown.
  assert.equal(passedProof([A, ok, pass], { readVerdict: () => null }).unknown, true);
  // Through gate 06 and the check: a legacy pass whose approved proof is not in the evidence.
  return (async () => {
    const dir = await repo();
    const rd = await advanceTo(dir, '06-ship');
    write(dir, `${rd}/06-ship/ship.md`, '# Ship\nhttps://example.com/acme/x/pull/1\n');
    appendEvent(ledger(dir, rd), { type: 'rewind', to: '05-prove' });
    appendEvent(ledger(dir, rd), { type: 'gate_pass', stage: '05-prove' });
    const g = await cli(dir, ['gate']);
    assert.equal(g.code, 1);
    assert.match(g.err, /the proof 05-prove approved is not in the ledger/);
    const c = await cli(dir, ['check']);
    assert.match(c.out + c.err, /the proof 05-prove approved is not in the ledger/);
  })();
});

test('R55-4: fences inside list items, closed by indent or by the item ending, do not hide Open questions', async () => {
  const late = '\n## Open questions\n- Who owns rollback?\n';
  for (const notes of ['1. step\n   ```sh\n   npm test\n     ```\n', '1. ```sh\n   npm test\n']) {
    const dir = await repo();
    await cli(dir, ['new', 'greeting']);
    const rd = fs.readdirSync(path.join(dir, 'factory', 'runs')).filter((n) => /^\d/.test(n))[0];
    write(dir, `factory/runs/${rd}/01-grill/grill.md`, `${GRILL}\n## Notes\n${notes}${late}`);
    const g = await cli(dir, ['gate']);
    assert.equal(g.code, 1, JSON.stringify(notes));
    assert.match(g.err, /2 "## Open questions" sections/);
  }
});

test('R55-5: files replaced while the approval prompt is open are not approved', async () => {
  const { dir, rd } = await proven();
  assert.equal((await cli(dir, ['gate'], { env: APPROVE_ENV })).code, 3);
  const id = path.basename(rd);
  const errs = [];
  const r = await main(['approve'], {
    cwd: dir,
    env: process.env,
    out() {},
    err: (line) => errs.push(line),
    isTTY: true,
    readStdin: async () => '',
    prompt: async () => { write(dir, `${rd}/05-prove/proof.md`, '# Proof\n- swapped while the prompt was open\n'); return id; },
  }).then((code) => ({ code, err: errs.join('\n') }), (e) => ({ code: 99, err: e.message }));
  assert.notEqual(r.code, 0);
  assert.match(r.err, /changed while approval was pending/);
  assert.equal(events(dir, rd).some((e) => e.type === 'approve' && e.stage === '05-prove'), false);
  // An approval names the proof it approved.
  write(dir, `${rd}/05-prove/proof.md`, '# Proof\n- greet("Ada") checked by running node: Hello, Ada!\n');
  assert.equal((await cli(dir, ['approve'], { env: APPROVE_ENV })).code, 0);
  const ap = events(dir, rd).filter((e) => e.type === 'approve').pop();
  assert.equal(ap.proof, events(dir, rd).filter((e) => e.type === 'proof').pop().hash);
});
