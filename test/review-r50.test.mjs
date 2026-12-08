// Regression tests for the fiftieth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { GRILL, advanceTo, cli, read, repo, write } from './helpers.mjs';

const WIN = process.platform === 'win32';
const POSIX_ONLY = WIN && 'needs a FIFO';
const events = (dir, rd) => read(dir, `${rd}/ledger.ndjson`).trim().split('\n').map(JSON.parse);

/** A run at 05-prove with a passing proof and a SHIP verdict for it, not yet gated. */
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

test('R50-1: a prove that cannot fingerprint the tree records a failed proof', { skip: POSIX_ONLY }, async () => {
  const { dir, rd } = await proven();
  const fifo = path.join(dir, 'events.fifo');
  execFileSync('mkfifo', [fifo]);
  const again = await cli(dir, ['prove']);
  assert.equal(again.code, 1);
  assert.match(again.err, /events\.fifo is not a file, folder or link/);
  fs.rmSync(fifo);
  const last = events(dir, rd).filter((e) => e.type === 'proof').pop();
  assert.equal(last.ok, false, 'the failed attempt is the latest proof');
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /latest proof failed/);
});

test('R50-2: "none" next to an open question does not resolve it', async () => {
  const dir = await repo();
  await cli(dir, ['new', 'greeting']);
  const rd = fs.readdirSync(path.join(dir, 'factory', 'runs')).filter((n) => /^\d/.test(n))[0];
  const md = GRILL.replace(/## Open questions[\s\S]*?(?=\n## |$)/, '## Open questions\n- none\nWho owns rollback?\n');
  assert.match(md, /Who owns rollback\?/);
  write(dir, `factory/runs/${rd}/01-grill/grill.md`, md);
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /must be empty or say "none" \(it also holds: Who owns rollback\?\)/);
});

test('R50-3: a FIFO that blocks gate 05 is recorded as a gate failure', { skip: POSIX_ONLY }, async () => {
  const { dir, rd } = await proven();
  const before = events(dir, rd).filter((e) => e.type === 'gate_fail').length;
  execFileSync('mkfifo', [path.join(dir, 'events.fifo')]);
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /events\.fifo is not a file, folder or link/);
  assert.equal(events(dir, rd).filter((e) => e.type === 'gate_fail').length, before + 1);
});

test('R50-4: R49-1 needs a produced prompt before it can pass', () => {
  const text = fs.readFileSync(new URL('./review-r49.test.mjs', import.meta.url), 'utf8');
  const body = text.slice(text.indexOf("test('R49-1"), text.indexOf("test('R49-2"));
  assert.match(body, /assert\.equal\(r\.code, 0/);
  assert.match(body, /quick-lane run/);
});

test('R50-5: SECURITY.md puts the command review before the 03-slice gate advances', () => {
  const text = fs.readFileSync(new URL('../SECURITY.md', import.meta.url), 'utf8');
  assert.match(text, /Read the commands in `slices\.json` before you let the 03-slice gate advance or run `verify`/);
  assert.doesNotMatch(text, /Read those commands before you approve a run/);
});
