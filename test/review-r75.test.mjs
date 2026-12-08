// Regression tests for the seventy-fifth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { headings, listItems } from '../src/lib/core.mjs';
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
const LAZY = /a lazy continuation is not supported/;
const PROBLEM = /needs a non-empty "## Problem" section/;
const DECISIONS = GRILL.match(/## Decisions\n[\s\S]*?(?=\n## |$)/)[0];

test('R75-1: a lazy line of a quoted paragraph is refused and keeps the list', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', '- > ...\n...\n  >     <!--\n  > Draft text -->'));
  assert.equal(g.code, 1);
  assert.match(g.err, LAZY);
  assert.match(g.err, /an HTML comment hides text from a reader/);
  const h = headings('- > ...\n...\n  >     x');
  assert.equal(h.lazy.size, 1);
  assert.equal(h.indented.size, 0);
});

test('R75-2: an inline code span is not a fence start, so the line is lazy', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', '1. ...\n```...```\n2. ~~~\n   Example only\n    ~~~'));
  assert.equal(g.code, 1);
  assert.match(g.err, LAZY);
  assert.equal(headings('1. ...\n```...```\n2. ~~~\n   x\n   ~~~').code.size, 1);
});

test('R75-3: a thematic break ends a paragraph before list items open', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', '***\n2. ~~~\n   Example only\n   ~~~'));
  assert.equal(g.code, 1);
  assert.match(g.err, PROBLEM);
  const ok = await specGate(SPEC.replace('No greeting exists.', '* * *\nSome context'));
  assert.equal(ok.code, 0, ok.err);
});

test('R75-4: decision items follow rules and an item\'s own headings', async () => {
  const bad = await grillGate(GRILL.replace(DECISIONS, '## Decisions\n- ...\n***\nA decision is still needed\n2. Keep the old format'));
  assert.equal(bad.code, 1, bad.err);
  assert.match(bad.err, /Decisions/);
  const ok = await grillGate(GRILL.replace(DECISIONS, '## Decisions\n1. ...\n   ### Context\n   Migration is pending\n2. Keep the old format. Why: no migration'));
  assert.equal(ok.code, 1, ok.err); // R77: the restricted layout refuses this construct
  assert.match(ok.err, /(?:block quote|nested list|indented code|list item holds plain text|fence must start)[^\n]*not supported|not supported in a governed document|holds plain text only/);
  assert.deepEqual(listItems('1. ...\n   ### Context\n   Migration\n2. Keep'), ['Keep']);
  assert.deepEqual(listItems('1. One\n\n   more\n2. Two'), ['One', 'Two']);
});

test('R75-5: a nested sibling item is a block start, never a lazy line', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', 'No greeting exists.\n\n- Plan\n  - Design\n    - First alternative\n    - Second alternative'));
  assert.equal(g.code, 1, g.err); // R77: the restricted layout refuses this construct
  assert.match(g.err, /(?:block quote|nested list|indented code|list item holds plain text|fence must start)[^\n]*not supported|not supported in a governed document|holds plain text only/);
});

test('R75-6: a quoted heading ends the paragraph, and a sibling item resets it', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', "> > Some context\n> ### Example\n> >     const tag = '<span ';"));
  assert.equal(g.code, 1, g.err); // R77: the restricted layout refuses this construct
  assert.match(g.err, /(?:block quote|nested list|indented code|list item holds plain text|fence must start)[^\n]*not supported|not supported in a governed document|holds plain text only/);
  assert.equal(headings('- > a\n- >     b').indented.size, 1);
});
