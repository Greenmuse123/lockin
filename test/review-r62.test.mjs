// Regression tests for the sixty-second independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { GRILL, cli, read, repo, write } from './helpers.mjs';

const grillGate = async (text) => {
  const dir = await repo();
  await cli(dir, ['new', 'greeting']);
  const rd = fs.readdirSync(path.join(dir, 'factory', 'runs')).filter((n) => /^\d/.test(n))[0];
  write(dir, `factory/runs/${rd}/01-grill/grill.md`, text);
  return cli(dir, ['gate']);
};
const DEC = '# Grill\n## Decisions\n- D1: keep it small. Why: scope\n';

test('R62-1: an HTML comment never manufactures a heading, and a code span holding "<!--" is plain text', async () => {
  const made = await grillGate(`${DEC}## Open questions\nnone\n<!-- draft ends -->## Notes\n- Who owns rollback?\n`);
  assert.equal(made.code, 1);
  assert.match(made.err, /1 open question\(s\) remain/);
  const span = await grillGate(GRILL.replace(/(## Decisions\n)/, '$1- D0: never write `<!--` in a title. Why: it hides text\n'));
  assert.equal(span.code, 3, span.err);
  // A comment block still hides what it holds, text after its closer on the same line included.
  for (const hidden of ['<!--\n- D1: keep it small. Why: scope\n-->', '<!-- note --> - D1: keep it small. Why: scope']) {
    const g = await grillGate(`# Grill\n## Decisions\n${hidden}\n## Open questions\nnone\n`);
    assert.equal(g.code, 1, hidden);
    assert.match(g.err, /needs a "## Decisions" section with at least one item/, hidden);
  }
});

test('R62-2: a linked heading is a duplicate, and a visibly different name is not the required section', async () => {
  const linked = await grillGate(`${DEC}## Open questions\nnone\n\n## [Open questions](#owner)\n- Who owns rollback?\n`);
  assert.equal(linked.code, 1);
  assert.match(linked.err, /2 "## Open questions" sections/);
  const ref = await grillGate(`${DEC}## Open questions\nnone\n\n## [Open questions][owner]\n- Who owns rollback?\n`);
  assert.equal(ref.code, 1);
  assert.match(ref.err, /2 "## Open questions" sections/);
  const under = await grillGate('# Grill\n## Decis_ions\n- D1: keep it small. Why: scope\n## Open questions\nnone\n');
  assert.equal(under.code, 1);
  assert.match(under.err, /needs a "## Decisions" section with at least one item/);
});

test('R62-3: front matter never supplies a required section', async () => {
  const g = await grillGate('---\ntitle: greeting\ndraft: |\n  ## Decisions\n  - D1: keep it small. Why: scope\n---\n# Grill\n## Open questions\nnone\n');
  assert.equal(g.code, 1);
  assert.match(g.err, /needs a "## Decisions" section with at least one item/);
});

test('R62-4: a fenced example never supplies the only decision', async () => {
  const g = await grillGate('# Grill\n## Decisions\n```md\n- Example only\n```\n## Open questions\nnone\n');
  assert.equal(g.code, 1);
  assert.match(g.err, /needs a "## Decisions" section with at least one item/);
});

const LOWER = `import fs from 'node:fs'; import path from 'node:path';
export const id = 'lowers-budget';
export function run(root) {
  if (process.env.LOWER_BUDGET) {
    const p = path.join(root, 'factory', 'config.json');
    const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
    cfg.budgets = { ...(cfg.budgets || {}), agentsBytes: fs.statSync(path.join(root, 'AGENTS.md')).size - 1 };
    fs.writeFileSync(p, JSON.stringify(cfg, null, 2));
  }
  return { ok: true, message: 'ok' };
}
`;

test('R62-5: the final pass reloads a configuration a learned check changed', async (t) => {
  t.after(() => { delete process.env.LOWER_BUDGET; });
  const dir = await repo();
  write(dir, 'factory/checks/lowers-budget.mjs', LOWER);
  assert.equal((await cli(dir, ['check'])).code, 0);
  const original = read(dir, 'factory/config.json');
  process.env.LOWER_BUDGET = '1';
  const c = await cli(dir, ['check']);
  delete process.env.LOWER_BUDGET;
  write(dir, 'factory/config.json', original);
  assert.equal(c.code, 1);
  assert.match(c.out + c.err, /agents-budget \(after learned checks\)/);
});

test('R62-6: a missing required input is reported whatever line ending the contract uses', async () => {
  for (const eol of ['\n', '\r\n', '\r']) {
    const dir = await repo();
    const file = 'factory/stages/01-grill/CONTEXT.md';
    const text = read(dir, file).replace(/\r\n?/g, '\n');
    assert.match(text, /^---\n/);
    write(dir, file, text.replace('inputs:\n', 'inputs:\n  - missing-policy.md\n').replace(/\n/g, eol));
    assert.equal((await cli(dir, ['new', 'greeting'])).code, 0);
    const c = await cli(dir, ['context']);
    assert.notEqual(c.code, 0, JSON.stringify(eol));
    assert.match(c.err, /required input missing: missing-policy\.md/, JSON.stringify(eol));
  }
});

test('R62-7: a blank front-matter line holding spaces is still front matter', async () => {
  const g = await grillGate(`---\ntitle: greeting\n  \nnote: x\n\t\ntags: [a, b]\n---\n${GRILL}`);
  assert.equal(g.code, 3, g.err);
});
