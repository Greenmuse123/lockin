// Regression tests for the seventy-second independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { headings, inlineScan } from '../src/lib/core.mjs';
import { SPEC, advanceTo, cli, repo, write } from './helpers.mjs';

const specGate = async (text) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '02-spec');
  write(dir, `${rd}/02-spec/spec.md`, text);
  return cli(dir, ['gate']);
};
const CRIT = /- \[ \] greet\("Ada"\) returns "Hello, Ada!"/;
const HIDDEN = /HTML a reader does not see/;

test('R72-1: an ordered item not starting at 1 does not interrupt a paragraph', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', 'No greeting exists.\n2.     <div hidden>'));
  assert.equal(g.code, 1);
  assert.match(g.err, /HTML/);
  assert.equal(headings('Text\n2.     code').indented.size, 0);
  assert.equal(headings('Text\n-     code').indented.size, 1); // a bullet item does interrupt
  assert.equal(headings('Text\n1.     code').indented.size, 1);
});

test('R72-2: a nonbreaking space is text, not a blank line', async () => {
  // U+00A0: the next line continues a paragraph, so "<!--" opens a comment and is refused.
  const nbsp = await specGate(SPEC.replace('No greeting exists.', '> \n>     <!--\n> Draft text -->'));
  assert.equal(nbsp.code, 1);
  assert.match(nbsp.err, /an HTML comment hides text from a reader/);
  // An ordinary space: a blank quoted line, then a literal code line, then visible prose.
  const sp = await specGate(SPEC.replace('No greeting exists.', '> \n>     <!--\n> Draft text -->'));
  assert.equal(sp.code, 1, sp.err); // R77: the restricted layout refuses this construct
  assert.match(sp.err, /(?:block quote|nested list|indented code|list item holds plain text|fence must start)[^\n]*not supported|not supported in a governed document|holds plain text only/);
  assert.equal(headings('> \n>     code').indented.size, 0);
  assert.equal(headings('> \n>     code').indented.size, 1);
  assert.equal(headings('Text\n \n    code').indented.size, 0); // outside a quote too
});

test('R72-3: a popover attribute is refused', async () => {
  const g = await specGate(SPEC.replace(CRIT, '- [ ] <span popover>Preview</span>'));
  assert.equal(g.code, 1);
  assert.match(g.err, HIDDEN);
  const d = await specGate(SPEC.replace(CRIT, '- [ ] <datalist><option>Preview</option></datalist>'));
  assert.equal(d.code, 1);
  assert.match(d.err, HIDDEN);
});

test('R72-4: nested quoted code is classified at the innermost content column', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', "No greeting exists.\n\n> >     const open = '<span ';\n"));
  assert.equal(g.code, 1, g.err); // R77: the restricted layout refuses this construct
  assert.match(g.err, /(?:block quote|nested list|indented code|list item holds plain text|fence must start)[^\n]*not supported|not supported in a governed document|holds plain text only/);
  const lazy = await specGate(SPEC.replace('No greeting exists.', '> > ...\n> >     <span\n> > title="tooltip"></span>'));
  assert.equal(lazy.code, 1);
  assert.match(lazy.err, /an HTML tag that does not close on its line/);
});

test('R72-5: a code span separates plain-text segments', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', 'Use &copy`=1`; continue.'));
  assert.equal(g.code, 0, g.err);
  assert.doesNotMatch(inlineScan('&copy`=1`;').plain, /&copy;/);
  const ref = await specGate(SPEC.replace('No greeting exists.', 'Use &copy; here.'));
  assert.equal(ref.code, 1);
  assert.match(ref.err, /a character reference/);
});

test('R72-6: a literal code-span reference beside a link passes, and the CHANGELOG says so', async () => {
  const g = await specGate(SPEC.replace(CRIT, '- [ ] Explain `&amp;` in [the guide](/guide)'));
  assert.equal(g.code, 0, g.err);
  const cl = fs.readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  assert.doesNotMatch(cl, /refused whatever the backticks/);
});
