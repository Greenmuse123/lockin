// Regression tests for the fifty-third independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { appendEvent } from '../src/lib/ledger.mjs';
import { planSpawn } from '../src/lib/exec.mjs';
import { GRILL, SPEC, advanceTo, cli, read, repo, tmpDir, write } from './helpers.mjs';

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
  verdictFor(dir, rd, hash);
  return { dir, rd };
}
const verdictFor = (dir, rd, hash) => write(dir, `${rd}/05-prove/verdict.json`, JSON.stringify({ verdict: 'SHIP', proof: hash, builder_model: 'acme/alpha', verifier_model: 'acme/beta' }));
const lastPassing = (dir, rd) => events(dir, rd).filter((e) => e.type === 'proof' && e.ok).pop();
/** Re-append a passing result of an earlier attempt, as an overlapping prove finishing late would. */
function lateResult(dir, rd, of) {
  const { hash, prev, ts, ...body } = of;
  const rec = appendEvent(ledger(dir, rd), body);
  verdictFor(dir, rd, rec.hash);
}

test('R53-1: overlapping proves: the latest started attempt decides, in both orders', async () => {
  const a = await proven();
  const first = lastPassing(a.dir, a.rd);
  assert.ok(first.attempt, 'prove records its attempt id on the result');
  assert.ok(events(a.dir, a.rd).some((e) => e.type === 'proof_started' && e.attempt === first.attempt), 'and on its start');
  // A started, B started, A finished: B never recorded a result.
  appendEvent(ledger(a.dir, a.rd), { type: 'proof_started', attempt: 'b-unfinished' });
  lateResult(a.dir, a.rd, first);
  let g = await cli(a.dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /latest prove did not record a result/);
  // A started, B started, B failed, A finished.
  const b = await proven();
  const second = lastPassing(b.dir, b.rd);
  appendEvent(ledger(b.dir, b.rd), { type: 'proof_started', attempt: 'b-failed' });
  appendEvent(ledger(b.dir, b.rd), { type: 'proof', attempt: 'b-failed', ok: false, error: 'interrupted', slices: [] });
  lateResult(b.dir, b.rd, second);
  g = await cli(b.dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /latest proof failed/);
});

test('R53-2: an inline code span with three backticks does not open a fence', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'greeting']);
  const rd = fs.readdirSync(path.join(dir, 'factory', 'runs')).filter((n) => /^\d/.test(n))[0];
  write(dir, `factory/runs/${rd}/01-grill/grill.md`, `${GRILL}\n## Notes\n\`\`\`npm test\`\`\`\n\n## Open questions\n- Who owns rollback?\n`);
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /2 "## Open questions" sections/);
});

test('R53-3: a relative command plan names the same file on every platform', () => {
  const dir = tmpDir();
  write(dir, 'bin/tool.mjs', '');
  const plan = planSpawn(['./bin/tool.mjs'], process.env, dir);
  assert.equal(fs.realpathSync.native(plan.file), fs.realpathSync.native(path.join(dir, 'bin', 'tool.mjs')));
});

test('R53-4: a fault before the result append leaves an incomplete attempt; one after it keeps the single result', async (t) => {
  const realAppend = fs.appendFileSync;
  const realRm = fs.rmSync;
  t.after(() => { fs.appendFileSync = realAppend; fs.rmSync = realRm; });
  // Before: the result bytes never land.
  const a = await proven();
  const resultsA = events(a.dir, a.rd).filter((e) => e.type === 'proof').length;
  fs.appendFileSync = (file, data, ...rest) => {
    if (String(file).endsWith('ledger.ndjson') && /"type":"proof",/.test(String(data))) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return realAppend(file, data, ...rest);
  };
  const p = await cli(a.dir, ['prove']).catch((e) => ({ code: 99, err: e.message }));
  fs.appendFileSync = realAppend;
  assert.notEqual(p.code, 0);
  assert.equal(events(a.dir, a.rd).filter((e) => e.type === 'proof').length, resultsA, 'no result was recorded');
  const g = await cli(a.dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /latest prove did not record a result/);
  // After: the result is appended, then releasing the ledger lock fails.
  const b = await proven();
  const resultsB = events(b.dir, b.rd).filter((e) => e.type === 'proof').length;
  let armed = false;
  fs.appendFileSync = (file, data, ...rest) => {
    const r = realAppend(file, data, ...rest);
    if (String(file).endsWith('ledger.ndjson') && /"type":"proof",/.test(String(data))) armed = true;
    return r;
  };
  fs.rmSync = (p2, ...rest) => {
    if (armed && String(p2).endsWith('.lock')) { armed = false; realRm(p2, ...rest); throw Object.assign(new Error('lock release failed'), { code: 'EIO' }); }
    return realRm(p2, ...rest);
  };
  const q = await cli(b.dir, ['prove']).catch((e) => ({ code: 99, err: e.message }));
  fs.appendFileSync = realAppend;
  fs.rmSync = realRm;
  assert.notEqual(q.code, 0);
  const after = events(b.dir, b.rd).filter((e) => e.type === 'proof');
  assert.equal(after.length, resultsB + 1, 'exactly one result, never a second failed one');
  assert.equal(after.at(-1).ok, true);
});

test('R53-5: status and dispatch verifier see an unfinished prove', async () => {
  const { dir, rd } = await proven();
  appendEvent(ledger(dir, rd), { type: 'proof_started', attempt: 'never-finished' });
  const s = await cli(dir, ['status']);
  assert.match(s.out, /latest prove did not record a result/);
  assert.doesNotMatch(s.out, /\(passed\)/);
  const d = await cli(dir, ['dispatch', 'verifier']);
  assert.notEqual(d.code, 0);
  assert.match(d.err, /no proof to verify/);
});

test('R53-6: a bare marker is an empty item in gates 02 and 07; a prose reason may hold a pasted line separator', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '02-spec');
  write(dir, `${rd}/02-spec/spec.md`, SPEC.replace(/(## Acceptance criteria\n)/, '$1- \n'));
  const g2 = await cli(dir, ['gate']);
  assert.equal(g2.code, 1);
  assert.match(g2.err, /empty list item/);
  const dir7 = await repo();
  const rd7 = await advanceTo(dir7, '07-retro');
  write(dir7, `${rd7}/07-retro/retro.md`, '# Retro\n## Corrections\n- \n- keep slices small prose: it is judgment\n');
  let g7 = await cli(dir7, ['gate']);
  assert.equal(g7.code, 1);
  assert.match(g7.err, /empty list item/);
  write(dir7, `${rd7}/07-retro/retro.md`, '# Retro\n## Corrections\n- keep slices small prose: it is judgment\n');
  g7 = await cli(dir7, ['gate']);
  assert.doesNotMatch(g7.err, /must end in/);
});

test('R53-7: R31-6 waits for a positive runner pid', () => {
  const text = fs.readFileSync(new URL('./review-r31.test.mjs', import.meta.url), 'utf8');
  const body = text.slice(text.indexOf("test('R31-6"));
  assert.match(body, /!\(runner > 0\)/);
});
