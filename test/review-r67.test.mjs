// Regression tests for the sixty-seventh independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { showsText } from '../src/lib/core.mjs';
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
const CRIT = /- \[ \] greet\("Ada"\) returns "Hello, Ada!"/;
const CHECKBOX = /every acceptance criterion is a "- \[ \]" checkbox/;

test('R67-1: a link destination is read to its matching ")" and text after the link is kept', async () => {
  const spaced = await specGate(SPEC.replace(CRIT, '- [ ] []( /guide )'));
  assert.equal(spaced.code, 1);
  assert.match(spaced.err, CHECKBOX);
  const after = await specGate(SPEC.replace(CRIT, '- [ ] [](/guide)works'));
  assert.equal(after.code, 0, after.err);
  for (const [t, want] of [['[](/a "title")', false], ['[](<a b>)', false], ['[](a(b(c)))', false], ['[](a(b)c)', false], ['[x](/a)', true], ['[](/a) y', true]]) {
    assert.equal(showsText(t), want, t);
  }
  // A decision whose only visible text is its link label is evidence.
  const label = await grillGate(GRILL.replace(/- D1:.*\n/, '- [greet returns Hello](https://example.org/adr/1)\n'));
  assert.equal(label.code, 3, label.err);
});

test('R67-2: inline tags and list numbers are not visible text', async () => {
  const tag = await specGate(SPEC.replace(CRIT, '- [ ] <span id="pending"></span>'));
  assert.equal(tag.code, 1);
  assert.match(tag.err, CHECKBOX);
  const num = await specGate(SPEC.replace('No greeting exists.', '1.'));
  assert.equal(num.code, 1);
  assert.match(num.err, /needs a non-empty "## Problem" section/);
  const okTag = await specGate(SPEC.replace(CRIT, '- [ ] <span>works</span>'));
  assert.equal(okTag.code, 1, okTag.err); // R85: inline HTML is refused in governed prose
  assert.match(okTag.err, /inline HTML is not supported in a governed document/);
  const okNum = await specGate(SPEC.replace('No greeting exists.', '1. Users cannot sign in'));
  assert.equal(okNum.code, 0, okNum.err);
});

test('R67-3: a quoted fence inside a list item is refused', async () => {
  const s = await specGate(SPEC.replace('No greeting exists.', '- > ~~~js\n  > sample output\n'));
  assert.equal(s.code, 1);
  assert.match(s.err, /a fence inside a block quote is not supported/);
});

test('R67-4: backticks next to reference or link syntax never hide a definition or a comment', async () => {
  const ref = await specGate(SPEC.replace('No greeting exists.', '[use`]: /guide "see`"'));
  assert.equal(ref.code, 1);
  assert.match(ref.err, /link reference definition/);
  const comment = await specGate(SPEC.replace(CRIT, '- [ ] [](/guide`v)<!-- ` unfinished -->'));
  assert.equal(comment.code, 1);
  assert.match(comment.err, /an HTML comment hides text from a reader/);
  const quoted = await specGate(SPEC.replace(CRIT, '- [ ] greet never prints `<!--` text'));
  assert.equal(quoted.code, 0, quoted.err);
});

test('R67-5: a prose lesson needs a reason a reader can see', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '07-retro');
  write(dir, `${rd}/07-retro/retro.md`, '# Retro\n## Corrections\n- Wording needs judgment -> prose: [](/policy)\n');
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /must end in "check: <id>" or "prose:/);
  write(dir, `${rd}/07-retro/retro.md`, '# Retro\n## Corrections\n- Wording needs judgment -> prose: [tone is a judgment call](/policy)\n');
  assert.equal((await cli(dir, ['gate'])).code, 0);
});
