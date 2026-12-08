// Regression tests for the sixty-first independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { headings, nameLines, section } from '../src/lib/core.mjs';
import { GRILL, cli, read, repo, write } from './helpers.mjs';

const grillGate = async (text) => {
  const dir = await repo();
  await cli(dir, ['new', 'greeting']);
  const rd = fs.readdirSync(path.join(dir, 'factory', 'runs')).filter((n) => /^\d/.test(n))[0];
  write(dir, `factory/runs/${rd}/01-grill/grill.md`, text);
  return cli(dir, ['gate']);
};

test('R61-1: a rule at the top is not front matter and never switches the underline check off', async () => {
  const g = await grillGate('---\n# Grill\n## Decisions\n- D1: keep it small. Why: scope\n## Open questions\n- > Who owns rollback?\n  ---\n');
  assert.equal(g.code, 1);
  assert.match(g.err, /makes that text a heading/);
  // A complete front-matter block still passes.
  const ok = await grillGate(`---\ntitle: greeting\ntags: [a, b]\n---\n${GRILL}`);
  assert.equal(ok.code, 3, ok.err);
});

test('R61-2: emphasis on one word of a heading never hides a duplicate section', async () => {
  for (const dup of ['## Open **questions**', '## _Open_ questions', '## `Open questions`']) {
    const g = await grillGate(`# Grill\n## Decisions\n- D1: keep it small. Why: scope\n## Open questions\nnone\n\n${dup}\n- Who owns rollback?\n`);
    assert.equal(g.code, 1, dup);
    assert.match(g.err, /2 "## Open questions" sections/, dup);
    assert.equal(nameLines(dup, 'Open questions').length, 1, dup);
    // Since R62 a required section is found only by its exact name; formatting makes it a duplicate, never the section.
    assert.equal(section(`${dup}\n- x`, 'Open questions'), null, dup);
  }
});

test('R61-3: a commented-out Decisions section or decision is no decision', async () => {
  const heading = await grillGate('# Grill\n<!--\n## Decisions\n- D1: keep it small. Why: scope\n-->\n## Open questions\nnone\n');
  assert.equal(heading.code, 1);
  assert.match(heading.err, /needs a "## Decisions" section with at least one item/);
  const item = await grillGate('# Grill\n## Decisions\n<!-- - D1: keep it small. Why: scope -->\n## Open questions\nnone\n');
  assert.equal(item.code, 1);
  assert.match(item.err, /needs a "## Decisions" section with at least one item/);
  // An unclosed comment hides everything after it.
  const unclosed = await grillGate('# Grill\n## Open questions\nnone\n## Notes\n<!-- draft\n## Decisions\n- D1: keep it small. Why: scope\n');
  assert.equal(unclosed.code, 1);
  assert.match(unclosed.err, /needs a "## Decisions" section with at least one item/);
});

const GROW = `import fs from 'node:fs'; import path from 'node:path';
export const id = 'grows-agents';
export function run(root) {
  if (process.env.GROW_AGENTS) {
    const p = path.join(root, 'AGENTS.md');
    const size = fs.statSync(p).size;
    fs.appendFileSync(p, 'x'.repeat(Number(process.env.GROW_AGENTS) + 1 - size));
  }
  return { ok: true, message: 'ok' };
}
`;

test('R61-4: a learned check that pushes AGENTS.md one byte over budget fails check', async (t) => {
  t.after(() => { delete process.env.GROW_AGENTS; });
  const dir = await repo();
  write(dir, 'factory/checks/grows-agents.mjs', GROW);
  const before = await cli(dir, ['check']);
  assert.equal(before.code, 0, before.out + before.err);
  const limit = Number((before.out + before.err).match(/AGENTS\.md \d+\/(\d+) bytes/)[1]);
  const original = read(dir, 'AGENTS.md');
  process.env.GROW_AGENTS = String(limit);
  const c = await cli(dir, ['check']);
  delete process.env.GROW_AGENTS;
  assert.equal(fs.statSync(path.join(dir, 'AGENTS.md')).size, limit + 1);
  write(dir, 'AGENTS.md', original);
  assert.equal(c.code, 1);
  assert.match(c.out + c.err, /agents-budget \(after learned checks\)/);
});

test('R61-5: a bare CR splits lines the same way for both section readers', async () => {
  const md = GRILL.replace('A greet(name) function.', 'A greet(name)\rfunction.');
  const h = headings(md).list.filter((x) => x.name === 'Open questions').map((x) => x.line);
  assert.deepEqual(nameLines(md, 'Open questions'), h);
  const g = await grillGate(md);
  assert.equal(g.code, 3, g.err);
});

test('R61-6: an autolink never changes how a fenced section name is counted', async () => {
  const fenced = GRILL.replace('## Decisions', '## Notes\n```md\n## Open questions\n```\n\n## Decisions');
  for (const md of [fenced, `<https://example.org/>\n\n${fenced}`, fenced.replace('## Notes', '## Notes\n<https://example.org/>')]) {
    const g = await grillGate(md);
    assert.equal(g.code, 1);
    assert.match(g.err, /code examples included/);
  }
});

test('R61-7: the CHANGELOG no longer promises an exception for fenced examples', () => {
  const text = fs.readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  assert.doesNotMatch(text, /except inside a plain unindented fence/);
  assert.match(text, /code examples included/);
});
