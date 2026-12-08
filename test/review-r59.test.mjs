// Regression tests for the fifty-ninth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { appendEvent, assertChain } from '../src/lib/ledger.mjs';
import { headings } from '../src/lib/core.mjs';
import { APPROVE_ENV, GRILL, advanceTo, cli, read, repo, tmpDir, write } from './helpers.mjs';

const grillGate = async (text) => {
  const dir = await repo();
  await cli(dir, ['new', 'greeting']);
  const rd = fs.readdirSync(path.join(dir, 'factory', 'runs')).filter((n) => /^\d/.test(n))[0];
  write(dir, `factory/runs/${rd}/01-grill/grill.md`, text);
  return cli(dir, ['gate']);
};
const openCount = (md) => headings(md).list.filter((h) => h.level === 2 && h.name.toLowerCase() === 'open questions').length;

test('R59-1: a quoted question followed by a rule is not a Setext heading and stays in Open questions', async () => {
  const md = '# Grill\n## Decisions\n- D1: keep it small. Why: scope\n## Open questions\n> Who owns rollback?\n---\n';
  assert.equal(headings(md).list.length, 3, 'the quote and rule make no heading');
  const lazy = '# Grill\n## Open questions\n> Who owns\nrollback?\n---\n';
  assert.equal(headings(lazy).list.length, 2, 'a lazy line of the quote is not a heading either');
  const g = await grillGate(md);
  assert.equal(g.code, 1);
  assert.match(g.err, /"## Open questions" must be empty or say "none"/);
});

test('R59-2: a lone "-" underline and a tab-padded blank item do not hide a second Open questions', async () => {
  const dash = `${GRILL}\n## Notes\nOpen questions\n-\n- Who owns rollback?\n`;
  assert.equal(openCount(dash), 2, 'the parser reads the lone dash as an underline');
  let g = await grillGate(dash);
  assert.equal(g.code, 1);
  assert.match(g.err, /2 "## Open questions" sections/);
  const tab = `${GRILL}\n## Notes\n-\t\n  ~~~sh\n  echo hi\n    ~~~\n\n## Open questions\n- Who owns rollback?\n`;
  assert.equal(openCount(tab), 2, 'the parser measures the tab at a 4-column stop');
  g = await grillGate(tab);
  assert.equal(g.code, 1);
  assert.match(g.err, /2 "## Open questions" sections/);
  // Fail closed: a line a reader takes for a second section counts even when Markdown makes it no heading.
  g = await grillGate(`${GRILL}
**Open questions:**
- Who owns rollback?
`);
  assert.equal(g.code, 1);
  assert.match(g.err, /2 "## Open questions" sections/);
});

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

test('R59-3: check and check --staged look at run evidence again after learned checks', async (t) => {
  t.after(() => { delete process.env.FORMAT_MANIFEST; });
  const dir = await repo();
  const rd = await advanceTo(dir, '05-prove');
  write(dir, 'factory/checks/formats-json.mjs', REFORMAT);
  const p = await cli(dir, ['prove']);
  assert.equal(p.code, 0, p.err);
  const hash = p.out.match(/proof ([0-9a-f]{64})/)[1];
  assert.equal((await cli(dir, ['dispatch', 'verifier'])).code, 0);
  write(dir, `${rd}/05-prove/proof.md`, '# Proof\n- greet("Ada") checked by running node: Hello, Ada!\n');
  write(dir, `${rd}/05-prove/verdict.json`, JSON.stringify({ verdict: 'SHIP', proof: hash, builder_model: 'acme/alpha', verifier_model: 'acme/beta' }));
  assert.equal((await cli(dir, ['gate'], { env: APPROVE_ENV })).code, 3);
  assert.equal((await cli(dir, ['approve'], { env: APPROVE_ENV })).code, 0);
  assert.equal((await cli(dir, ['gate'])).code, 0);
  for (const args of [['check'], ['check', '--staged']]) {
    const manifest = fs.readdirSync(path.join(dir, rd, 'proofs'))[0];
    const original = read(dir, `${rd}/proofs/${manifest}`);
    process.env.FORMAT_MANIFEST = '1';
    const c = await cli(dir, args);
    delete process.env.FORMAT_MANIFEST;
    assert.equal(c.code, 1, args.join(' '));
    assert.match(c.out + c.err, /artifacts-intact \(after learned checks\)/);
    write(dir, `${rd}/proofs/${manifest}`, original);
  }
});

test('R59-4: an append after a record that lost its final newline leaves a readable chain', () => {
  const file = path.join(tmpDir(), 'ledger.ndjson');
  appendEvent(file, { type: 'run_created', run: 'r' });
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\n$/, ''));
  appendEvent(file, { type: 'note', run: 'r' });
  assert.equal(assertChain(file).length, 2);
});

test('R59-5: the build contract and skill say to rewind after a test that went GREEN first', () => {
  for (const f of ['../template/factory/stages/04-build/CONTEXT.md', '../skills/lockin-build/SKILL.md']) {
    const text = fs.readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.match(text, /rewind 03-slice`, pass that gate again, and record fresh RED then GREEN for every slice/, f);
  }
});
