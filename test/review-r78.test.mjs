// Regression tests for the seventy-eighth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { hasProse, headings, layoutProblems, section } from '../src/lib/core.mjs';
import { GRILL, SPEC, advanceTo, cli, repo, write } from './helpers.mjs';

const grillGate = async (text) => {
  const dir = await repo();
  await cli(dir, ['new', 'greeting']);
  const rd = fs.readdirSync(path.join(dir, 'factory', 'runs')).filter((n) => /^\d/.test(n))[0];
  write(dir, `factory/runs/${rd}/01-grill/grill.md`, text);
  return cli(dir, ['gate']);
};
const specGate = async (text) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '02-spec');
  write(dir, `${rd}/02-spec/spec.md`, text);
  return cli(dir, ['gate']);
};
const DECISIONS = GRILL.match(/## Decisions\n[\s\S]*?(?=\n## |$)/)[0];
const msgs = (md) => layoutProblems(md).map((p) => p.message).join('\n');

test('R78-1: an opening "---" block that is not plain metadata is refused', async () => {
  const doc = '---\n~~~markdown\n\n---\n## Decisions\n- Keep the format\n## Open questions\nnone\n## Notes\n~~~\n';
  const g = await grillGate(doc);
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /an opening "---" block must hold only plain "key: value" metadata/);
  assert.deepEqual(layoutProblems('---\ntitle: Greeting\n---\n## Decisions\n- Keep\n'), []);
});

test('R78-2: a line or paragraph separator inside a heading keeps it a heading', async () => {
  for (const sep of [' ', ' ']) {
    const g = await grillGate(GRILL.replace(DECISIONS, `## Decisions\n## Background${sep}notes\n- Keep the old format. Why: no migration`));
    assert.equal(g.code, 1, g.err);
    assert.match(g.err, /Decisions/);
    assert.equal(headings(`## Background${sep}notes`).list.length, 1);
  }
});

test('R78-3: the layout enforces margin fences, item content after padding, and heading indentation', async () => {
  assert.match(msgs('  ~~~\n  x\n  ~~~'), /a fence must start at the left margin/);
  assert.match(msgs('-    ___'), /a list item holds plain text only/);
  assert.match(msgs('Some context\n    ### Background\n- Keep'), /a list needs a blank line/);
  const g = await grillGate(GRILL.replace(DECISIONS, '## Decisions\nSome context\n    ### Background\n- Keep the old format. Why: no migration'));
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /a list needs a blank line/);
  assert.deepEqual(layoutProblems('~~~\nx\n~~~\n\n- item\n\n### Heading'), []);
});

test('R78-4: an empty fence still separates the blocks around it', async () => {
  const g = await grillGate(GRILL.replace(DECISIONS, '## Decisions\nWhy?\n~~~\n~~~\n2. Keep the old format. Why: no migration'));
  assert.equal(g.code, 3, g.err);
  assert.match(section('## A\nWhy?\n~~~\n~~~\n2. Keep\n', 'A', { evidence: true }), /Why\?\n\n\n2\. Keep/);
});

test('R78-5: a deeper line that continues a paragraph is prose', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', '...\n    Users cannot sign in.'));
  assert.equal(g.code, 0, g.err);
  assert.equal(hasProse('...\n    Users cannot sign in.'), true);
  assert.equal(hasProse('    Users cannot sign in.'), false); // indented code
  assert.equal(hasProse('...\n\n    Users cannot sign in.'), false); // a blank line ends the paragraph
  assert.equal(hasProse('***\n    Users cannot sign in.'), false); // a rule opens no paragraph
  assert.equal(hasProse('~~~\n    Users cannot sign in.'), false); // a fence line opens no paragraph
});

test('R78-6: the changelog states the final layout rules without contradicting them', () => {
  const cl = fs.readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  assert.doesNotMatch(cl, /nested items are decisions too/);
  assert.doesNotMatch(cl, /an unclosed tag in an example is fine/);
  assert.match(cl, /This supersedes the notes above about quotes, nested items, indented code and lazy lines/);
});
