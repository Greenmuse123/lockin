// Regression tests for the seventy-seventh independent code review (one test per finding).
// R77 adopts a restricted layout for governed documents: flat lists, no block quotes, no indented code,
// no empty items, and a blank line before a list. Each finding's construct is now refused with a reason.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { layoutProblems } from '../src/lib/core.mjs';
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
const QUOTE = /a block quote is not supported in a governed document/;
const EMPTY = /an empty list item is not supported/;
const NESTED = /a nested list is not supported in a governed document/;
const msgs = (md) => layoutProblems(md).map((p) => p.message).join('\n');

test('R77-1: an empty list item is refused, so a later section cannot lend it a decision', async () => {
  const g = await grillGate(GRILL.replace(DECISIONS, '## Decisions\n*\n\n  ## Background\n- Adopt the old format'));
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, EMPTY);
  const h = await grillGate(GRILL.replace(DECISIONS, '## Decisions\n*\n\n  Pending\n  2. Keep the old format'));
  assert.equal(h.code, 1, h.err);
  assert.match(h.err, EMPTY);
});

test('R77-2: a nested item is refused, so quoted code inside it is never a decision', async () => {
  const g = await grillGate(GRILL.replace(DECISIONS, '## Decisions\n- ...\n  - >     Code sample'));
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, QUOTE); // the quote inside the nested item is refused first
  assert.match(msgs('- ...\n  - Keep'), NESTED);
});

test('R77-3: a list item in a block quote is refused', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', '> - ### ...\n>     <!--\n>   Draft text -->'));
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, QUOTE);
});

test('R77-4: an ordered marker inside a quoted paragraph is refused with the quote', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', '> ...\n> 2. ### ...\n>     <!--\n> Draft text -->'));
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, QUOTE);
});

test('R77-5: a quote marker after four spaces cannot hide a fenced example', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', '> ...\n    > ...\n2. ~~~\n   Example only\n    ~~~'));
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, QUOTE);
});

test('R77-6: a deeply nested decision is refused with a flat-list reason, not silently dropped', async () => {
  const g = await grillGate(GRILL.replace(DECISIONS, '## Decisions\n- ...\n  - ...\n    - ...\n      - Keep the old format'));
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, NESTED);
});

test('R77-7: a quoted heading is refused, so no ordered decision is dropped after it', async () => {
  const g = await grillGate(GRILL.replace(DECISIONS, '## Decisions\n- ...\n> ### Context\n2. Keep the old format'));
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, QUOTE);
});

test('R77-8: a rule or heading behind quote and list markers gets a layout reason', async () => {
  for (const p of ['> - * * *\nSome context', '> - > ### Example\nSome context']) {
    const g = await specGate(SPEC.replace('No greeting exists.', p));
    assert.equal(g.code, 1, g.err);
    assert.match(g.err, QUOTE);
  }
});

test('R77: layoutProblems refuses each unsupported construct and accepts the flat layout', async () => {
  assert.match(msgs('Text\n- item'), /a list needs a blank line/);
  assert.match(msgs('-\n'), EMPTY);
  assert.match(msgs('- a\n  - b'), NESTED);
  assert.match(msgs('- a\n\n      code'), /indented code inside a list item is not supported/);
  assert.match(msgs('-      code'), /a list item that opens with indented code/);
  assert.match(msgs('- a\n  ### H'), /a list item holds plain text only/);
  assert.match(msgs('- ### H'), /no nested list, heading, rule or fence on its line/);
  assert.match(msgs('\n    code'), /indented code is not supported in a governed document/);
  assert.match(msgs('- a\n  ~~~\n  x\n  ~~~'), /a fence must start at the left margin/);
  assert.match(msgs('> quoted'), QUOTE);
  for (const ok of ['- One\n- Two', '1. Users cannot sign in', '### Storage\n2. Keep', 'Para\ncontinues\n\n- item\n  wraps',
    '~~~\nexample\n~~~', 'Text\n    still the paragraph', '***\n- item']) {
    assert.deepEqual(layoutProblems(ok), [], ok);
  }
  const g = await grillGate(GRILL.replace(DECISIONS, '## Decisions\n### Storage\n2. Keep the old format. Why: no migration'));
  assert.equal(g.code, 3, g.err);
});
