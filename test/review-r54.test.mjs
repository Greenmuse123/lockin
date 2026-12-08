// Regression tests for the fifty-fourth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { _lock, appendEvent } from '../src/lib/ledger.mjs';
import { latestProof } from '../src/lib/factory.mjs';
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
  return { dir, rd, hash };
}

test('R54-1: the 05 pass names its proof, refuses a prove that started meanwhile, and 06 refuses a later one', async (t) => {
  const realCreate = _lock.create;
  t.after(() => { _lock.create = realCreate; });
  // A prove starts between validation and the pass append: the guard under the lock refuses the pass.
  const a = await proven();
  assert.equal((await cli(a.dir, ['gate'], { env: APPROVE_ENV })).code, 3);
  assert.equal((await cli(a.dir, ['approve'], { env: APPROVE_ENV })).code, 0);
  let armed = true;
  _lock.create = (p) => {
    if (armed && p.endsWith('ledger.ndjson.lock')) { armed = false; appendEvent(ledger(a.dir, a.rd), { type: 'proof_started', attempt: 'b-racing' }); }
    return realCreate(p);
  };
  const g = await cli(a.dir, ['gate']).catch((e) => ({ code: 99, err: e.message }));
  _lock.create = realCreate;
  assert.notEqual(g.code, 0);
  assert.match(g.err, /a prove started while this gate ran/);
  assert.equal(events(a.dir, a.rd).some((e) => e.type === 'gate_pass' && e.stage === '05-prove'), false);
  // A prove that starts after the pass: the pass named A, so 06 refuses to ship against B.
  const b = await proven();
  assert.equal((await cli(b.dir, ['gate'], { env: APPROVE_ENV })).code, 3);
  assert.equal((await cli(b.dir, ['approve'], { env: APPROVE_ENV })).code, 0);
  assert.equal((await cli(b.dir, ['gate'])).code, 0);
  const pass = events(b.dir, b.rd).filter((e) => e.type === 'gate_pass' && e.stage === '05-prove').pop();
  assert.equal(pass.proof, events(b.dir, b.rd).filter((e) => e.type === 'proof').pop().hash);
  const first = events(b.dir, b.rd).filter((e) => e.type === 'proof').pop();
  const { hash, prev, ts, ...body } = first;
  appendEvent(ledger(b.dir, b.rd), { type: 'proof_started', attempt: 'b-later' });
  appendEvent(ledger(b.dir, b.rd), { ...body, attempt: 'b-later' });
  write(b.dir, `${b.rd}/06-ship/ship.md`, '# Ship\nhttps://example.com/acme/x/pull/1\n');
  const s = await cli(b.dir, ['gate']);
  assert.equal(s.code, 1);
  assert.match(s.err, /ship only what was approved/);
  const c = await cli(b.dir, ['check']);
  assert.match(c.out + c.err, /a prove ran after 05-prove passed/);
});

test('R54-2: a result whose start is not in the evidence never counts; legacy results still do', () => {
  assert.deepEqual(latestProof([{ type: 'proof', attempt: 'orphan', ok: true }]), { proof: null, incomplete: false });
  const legacy = { type: 'proof', ok: true };
  assert.equal(latestProof([legacy]).proof, legacy);
  assert.equal(latestProof([{ type: 'proof_started' }, legacy, { type: 'proof', attempt: 'orphan', ok: true }]).proof, legacy);
});

test('R54-3: a fence opened on a list item and a pasted line separator do not hide Open questions', async () => {
  const late = '\n## Open questions\n- Who owns rollback?\n';
  for (const notes of ['- run it:\n  ```sh\n  npm test\n  ```\n- ```sh\n  npm test\n  ```\n', '```npm test```\n']) {
    const dir = await repo();
    await cli(dir, ['new', 'greeting']);
    const rd = fs.readdirSync(path.join(dir, 'factory', 'runs')).filter((n) => /^\d/.test(n))[0];
    write(dir, `factory/runs/${rd}/01-grill/grill.md`, `${GRILL}\n## Notes\n${notes}${late}`);
    const g = await cli(dir, ['gate']);
    assert.equal(g.code, 1, JSON.stringify(notes));
    assert.match(g.err, /2 "## Open questions" sections/);
  }
});

test('R54-4: an output error after a slice keeps that slice in the failed proof', async () => {
  const { dir, rd } = await proven();
  const before = events(dir, rd).filter((e) => e.type === 'proof').length;
  await assert.rejects(main(['prove'], {
    cwd: dir,
    env: process.env,
    out: (line) => { if (/^slice greet/.test(line)) throw new Error('output closed'); },
    err: (line) => { if (/^slice greet/.test(line)) throw new Error('output closed'); },
    isTTY: false,
    readStdin: async () => '',
    prompt: async () => '',
  }).then((code) => { if (code !== 0) throw new Error(`exit ${code}`); }), /output closed|exit/);
  const proofs = events(dir, rd).filter((e) => e.type === 'proof');
  assert.equal(proofs.length, before + 1);
  assert.equal(proofs.at(-1).error, 'output closed');
  assert.equal(proofs.at(-1).slices.length, 1, 'the completed slice is kept');
  assert.equal(proofs.at(-1).slices[0].slice, 'greet');
});
