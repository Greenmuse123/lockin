// Regression tests for the fifty-second independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { main } from '../src/cli.mjs';
import { appendEvent } from '../src/lib/ledger.mjs';
import { GRILL, SPEC, advanceTo, cli, read, repo, write } from './helpers.mjs';

const events = (dir, rd) => read(dir, `${rd}/ledger.ndjson`).trim().split('\n').map(JSON.parse);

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

test('R52-1: a prove that started but never recorded its result voids the earlier proof; a result already recorded stays', async () => {
  // An attempt whose result append never happened (the ledger lock timed out, say) leaves only its start.
  const a = await proven();
  appendEvent(path.join(a.dir, a.rd, 'ledger.ndjson'), { type: 'proof_started', stage: '05-prove' });
  const g = await cli(a.dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /latest prove did not record a result/);

  // An error after the result was appended (here, printing it) keeps that result.
  const b = await proven();
  const before = events(b.dir, b.rd).filter((e) => e.type === 'proof').length;
  await assert.rejects(main(['prove'], {
    cwd: b.dir,
    env: process.env,
    out: (line) => { if (/^proof [0-9a-f]{64} PASSED/.test(line)) throw new Error('output closed'); },
    err() {},
    isTTY: false,
    readStdin: async () => '',
    prompt: async () => '',
  }).then((code) => { if (code !== 0) throw new Error(`exit ${code}`); }), /output closed|exit/);
  const proofs = events(b.dir, b.rd).filter((e) => e.type === 'proof');
  assert.equal(proofs.length, before + 1);
  assert.equal(proofs.at(-1).ok, true, 'the recorded passing result is kept, not replaced by a failed one');
});

test('R52-2: R51-4 sets LEAVE_FIFO in the environment the slices inherit', () => {
  const text = fs.readFileSync(new URL('./review-r51.test.mjs', import.meta.url), 'utf8');
  const body = text.slice(text.indexOf("test('R51-4"));
  assert.match(body, /process\.env\.LEAVE_FIFO = '1'/);
  assert.doesNotMatch(body, /env: \{ LEAVE_FIFO/);
  assert.match(body, /last\.slices\[0\]\.ok, true/);
});

test('R52-3: an indented second Open questions heading counts; so does one in a code example (fail closed)', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'greeting']);
  const rd = fs.readdirSync(path.join(dir, 'factory', 'runs')).filter((n) => /^\d/.test(n))[0];
  const file = `factory/runs/${rd}/01-grill/grill.md`;
  write(dir, file, `${GRILL}\n## Notes\nsee below\n  ## Open questions\n- Who owns rollback?\n`);
  const indented = await cli(dir, ['gate']);
  assert.equal(indented.code, 1);
  assert.match(indented.err, /2 "## Open questions" sections/);
  write(dir, file, GRILL.replace('## Decisions', '## Notes\n```md\n## Open questions\n- an example only\n```\n\n## Decisions'));
  // Since R60 this fails closed: a governed name on a line of its own counts even in a code example
  // (parsing fences was the source of every hidden-section bypass). The message says how to fix it.
  const fenced = await cli(dir, ['gate']);
  assert.equal(fenced.code, 1);
  assert.match(fenced.err, /code examples included/);
  write(dir, file, GRILL.replace('## Decisions', '## Notes\n```md\nan example "## Open questions" heading\n```\n\n## Decisions'));
  const rephrased = await cli(dir, ['gate']);
  assert.equal(rephrased.code, 3, rephrased.err); // passes, waiting for a human
});

test('R52-4: gates 02 and 07 refuse a second governed section and keep a bullet with a pasted line separator', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '02-spec');
  const spec = `${rd}/02-spec/spec.md`;
  write(dir, spec, `${SPEC}\n## Acceptance criteria\n- [x] already done\n`);
  let g = await cli(dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /spec\.md has 2 "## Acceptance criteria" sections/);
  write(dir, spec, SPEC.replace(/(## Acceptance criteria\n)/, '$1- [x] pre ticked\n'));
  g = await cli(dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /start unchecked/);

  const dir7 = await repo();
  const rd7 = await advanceTo(dir7, '07-retro');
  write(dir7, `${rd7}/07-retro/retro.md`, '# Retro\n## Corrections\nnone\n\n## Corrections\n- use smaller slices\n');
  g = await cli(dir7, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /retro\.md has 2 "## Corrections" sections/);
  write(dir7, `${rd7}/07-retro/retro.md`, '# Retro\n## Corrections\n- use smaller slices\n');
  g = await cli(dir7, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /must end in "check: <id>" or "prose:/);
});
