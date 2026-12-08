// Regression tests for the sixtieth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { nameLines } from '../src/lib/core.mjs';
import { APPROVE_ENV, GRILL, advanceTo, cli, git, read, repo, write } from './helpers.mjs';

const grillGate = async (text) => {
  const dir = await repo();
  await cli(dir, ['new', 'greeting']);
  const rd = fs.readdirSync(path.join(dir, 'factory', 'runs')).filter((n) => /^\d/.test(n))[0];
  write(dir, `factory/runs/${rd}/01-grill/grill.md`, text);
  return cli(dir, ['gate']);
};
const BASE = '# Grill\n## Decisions\n- D1: keep it small. Why: scope\n## Open questions\n';

test('R60-1: an underline under a quoted list item or an HTML comment never ends Open questions', async () => {
  for (const body of ['- > Who owns rollback?\n  ---\n', '<!-- notes -->\n---\n- Who owns rollback?\n']) {
    const g = await grillGate(BASE + body);
    assert.equal(g.code, 1, body);
    assert.match(g.err, /a line of only "-" or "=" right under text makes that text a heading/);
  }
});

test('R60-2: a Setext Open questions and a later emphasized one are both seen', async () => {
  const g = await grillGate(`# Grill\n## Decisions\n- D1: x. Why: y\n\nOpen\nquestions\n---\nnone\n\n## **Open questions**\n- Who owns rollback?\n`);
  assert.equal(g.code, 1);
  assert.match(g.err, /makes that text a heading/);
  assert.match(g.err, /2 "## Open questions" sections/);
});

test('R60-3: an indented fence and its closer never hide a later section name', async () => {
  const g = await grillGate(`${GRILL}\n## Notes\n  ~~~text\n  example\n~~~\n\n## **Open questions**\n- Who owns rollback?\n`);
  assert.equal(g.code, 1);
  assert.match(g.err, /2 "## Open questions" sections/);
  for (const fence of ['```', '~~~', '  ~~~text']) {
    // Parser-free: a name line inside any fence still counts.
    assert.deepEqual(nameLines(`${fence}\n## Open questions\n${fence.trim().slice(0, 3)}\n`, 'Open questions'), [1], fence);
  }
});

const SPOIL = `import fs from 'node:fs'; import path from 'node:path'; import { execFileSync } from 'node:child_process';
export const id = 'spoils';
export function run(root) {
  if (process.env.SPOIL === 'current') fs.writeFileSync(path.join(root, 'factory', 'runs', 'CURRENT'), 'no-such-run\\n');
  if (process.env.SPOIL === 'index') {
    const runs = path.join(root, 'factory', 'runs');
    for (const r of fs.readdirSync(runs).filter((n) => /^\\d/.test(n))) {
      const dir = path.join(runs, r, 'proofs');
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir)) {
        const p = path.join(dir, f);
        const good = fs.readFileSync(p);
        fs.writeFileSync(p, good.toString() + ' ');
        execFileSync('git', ['add', '--', p], { cwd: root });
        fs.writeFileSync(p, good); // the working copy is restored; only the index is spoiled
      }
    }
  }
  return { ok: true, message: 'ok' };
}
`;

async function shipped() {
  const dir = await repo();
  const rd = await advanceTo(dir, '05-prove');
  write(dir, 'factory/checks/spoils.mjs', SPOIL);
  const p = await cli(dir, ['prove']);
  assert.equal(p.code, 0, p.err);
  const hash = p.out.match(/proof ([0-9a-f]{64})/)[1];
  assert.equal((await cli(dir, ['dispatch', 'verifier'])).code, 0);
  write(dir, `${rd}/05-prove/proof.md`, '# Proof\n- greet("Ada") checked by running node: Hello, Ada!\n');
  write(dir, `${rd}/05-prove/verdict.json`, JSON.stringify({ verdict: 'SHIP', proof: hash, builder_model: 'acme/alpha', verifier_model: 'acme/beta' }));
  assert.equal((await cli(dir, ['gate'], { env: APPROVE_ENV })).code, 3);
  assert.equal((await cli(dir, ['approve'], { env: APPROVE_ENV })).code, 0);
  assert.equal((await cli(dir, ['gate'])).code, 0);
  return { dir, rd };
}

test('R60-4: a learned check that points CURRENT at a missing run fails check', async (t) => {
  t.after(() => { delete process.env.SPOIL; });
  const { dir } = await shipped();
  const before = read(dir, 'factory/runs/CURRENT');
  process.env.SPOIL = 'current';
  const c = await cli(dir, ['check']);
  delete process.env.SPOIL;
  write(dir, 'factory/runs/CURRENT', before);
  assert.equal(c.code, 1);
  assert.match(c.out + c.err, /ledgers-intact \(after learned checks\)/);
});

test('R60-5: a learned check that spoils only the staged copy fails check --staged after it', async (t) => {
  t.after(() => { delete process.env.SPOIL; });
  const { dir } = await shipped();
  git(dir, 'add', '-A');
  assert.equal((await cli(dir, ['check', '--staged'])).code, 0, 'the staged evidence is intact');
  process.env.SPOIL = 'index';
  const c = await cli(dir, ['check', '--staged']);
  delete process.env.SPOIL;
  assert.equal(c.code, 1);
  const out = c.out + c.err;
  assert.match(out, /runs-staged-as-checked \(after learned checks\)/);
  assert.doesNotMatch(out, /artifacts-intact \(after learned checks\)/, 'the working tree is intact');
});

test('R60-6: an autolink line does not change how a grill is read', async () => {
  const g = await grillGate(GRILL.replace('## Decisions', '## Notes\n<https://example.org/>\n\n## Decisions'));
  assert.equal(g.code, 3, g.err);
});
