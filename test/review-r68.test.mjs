// Regression tests for the sixty-eighth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import { containerCode, hasOpenLink, showsText, visibleText } from '../src/lib/core.mjs';
import { SPEC, advanceTo, cli, repo, write } from './helpers.mjs';

const specGate = async (text) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '02-spec');
  write(dir, `${rd}/02-spec/spec.md`, text);
  return cli(dir, ['gate']);
};
const CRIT = /- \[ \] greet\("Ada"\) returns "Hello, Ada!"/;
const CHECKBOX = /every acceptance criterion is a "- \[ \]" checkbox/;
const PROBLEM = /needs a non-empty "## Problem" section/;

test('R68-1: an escaped quote or ">" does not close a link title or destination', async () => {
  for (const crit of ['- [ ] [](/guide "See \\"guide\\"")', '- [ ] [](</docs/a\\>guide>)']) {
    const g = await specGate(SPEC.replace(CRIT, crit));
    assert.equal(g.code, 1, crit);
    assert.match(g.err, CHECKBOX);
  }
  assert.equal(showsText('[](/guide "See \\"guide\\"")'), false);
  assert.equal(showsText('[](</docs/a\\>guide>)'), false);
  assert.equal(showsText('[](/guide "t")works'), true); // text after the link is kept
  assert.equal(showsText('[](/a "unclosed'), true); // not a link: its text is seen
  assert.equal(hasOpenLink('[](/guide "t" x'), true); // no closing ")": not a link
});

test('R68-2: attribute values stay inside their tag; code-span contents stay literal', async () => {
  const attr = await specGate(SPEC.replace(CRIT, '- [ ] <span title="]("></span>'));
  assert.equal(attr.code, 1);
  assert.match(attr.err, CHECKBOX);
  const code = await specGate(SPEC.replace(CRIT, '- [ ] `<dialog>`'));
  assert.equal(code.code, 0, code.err);
  assert.equal(visibleText('`<dialog>` opens'), '<dialog> opens');
  assert.equal(showsText('<span title="]("></span>'), false);
  assert.equal(showsText('<x title="](" )>'), false); // tags first: a "](" in an attribute never starts a link
});

test('R68-3: a link split across lines is refused', async () => {
  const g = await specGate(SPEC.replace('No greeting exists.', '[](\n/guide\n)'));
  assert.equal(g.code, 1);
  assert.match(g.err, /a link that does not close on its line is not supported|a link in a governed document is plain/);
  assert.equal(hasOpenLink('[x](/a) and [y](/b)'), false);
  assert.equal(hasOpenLink('see [y]('), true);
});

test('R68-4: indented code inside a list item or quote is not prose', async () => {
  for (const p of ['-     sample output', '>     sample output']) {
    const g = await specGate(SPEC.replace('No greeting exists.', p));
    assert.equal(g.code, 1, p);
    assert.match(g.err, PROBLEM);
  }
  const ok = await specGate(SPEC.replace('No greeting exists.', '1. Users cannot sign in'));
  assert.equal(ok.code, 0, ok.err);
  assert.equal(containerCode('> - text'), false);
  assert.equal(containerCode('> -     out'), true);
  assert.equal(containerCode('- >     out'), true);
});

test('R68-5: a character reference beside a link is read on the raw line', async () => {
  const g = await specGate(SPEC.replace(CRIT, '- [ ] [](/v`1)&nbsp;[](/v`2)'));
  assert.equal(g.code, 1);
  assert.match(g.err, /a character reference/);
  const literal = await specGate(SPEC.replace(CRIT, '- [ ] greet escapes `&amp;` as written'));
  assert.equal(literal.code, 0, literal.err);
});

test('R68-6: a link title never supplies a retro prose reason', async () => {
  const dir = await repo();
  const rd = await advanceTo(dir, '07-retro');
  write(dir, `${rd}/07-retro/retro.md`, '# Retro\n## Corrections\n- Wording needs judgment [notes](/adr "prose: see policy")\n');
  const g = await cli(dir, ['gate']);
  assert.equal(g.code, 1);
  assert.match(g.err, /must end in "check: <id>" or "prose:/);
  write(dir, `${rd}/07-retro/retro.md`, '# Retro\n## Corrections\n- Wording needs judgment -> prose: tone is a judgment call [notes](/adr)\n');
  assert.equal((await cli(dir, ['gate'])).code, 0);
});
