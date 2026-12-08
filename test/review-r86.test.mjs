// Regression tests for the eighty-sixth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import { AUTOLINK, layoutProblems } from '../src/lib/core.mjs';
import { SPEC, advanceTo, cli, repo, write } from './helpers.mjs';

const specGate = async (text) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '02-spec');
  write(dir, `${rd}/02-spec/spec.md`, text);
  return cli(dir, ['gate']);
};
const retroGate = async (corrections) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '07-retro');
  write(dir, `${rd}/07-retro/retro.md`, `# Retro\n\n## Corrections\n${corrections}\n`);
  return cli(dir, ['gate']);
};
const CRIT = SPEC.match(/## Acceptance criteria\n[\s\S]*?(?=\n## |$)/)[0];
const crit = (line) => specGate(SPEC.replace(CRIT, `## Acceptance criteria\n${line}`));
const PLAIN = /a link in a governed document is plain/;

test('R86-1: a link with a title or a parenthesis in its address is refused', async () => {
  for (const line of ['- [ ] [](( "[](. \'") works\')', '- [ ] [](. ([](. ")) works"))', '- [ ] see [guide](/u "Guide")', '- [ ] see [guide](/a(b))']) {
    const g = await crit(line);
    assert.equal(g.code, 1, line);
    assert.match(g.err, PLAIN, line);
  }
  const ok = await crit('- [ ] Export works, see [the guide](/guide#export)');
  assert.equal(ok.code, 0, ok.err);
});

test('R86-2: nested link brackets are refused, so a title cannot hold a retro reason', async () => {
  const g = await retroGate('- Fix export [[a](.)](u \'[doc](. "old\') prose: needs judgment")');
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, PLAIN);
  const n = await crit('- [ ] [[a](.)](/b) works');
  assert.equal(n.code, 1, n.err);
  assert.match(n.err, PLAIN);
  const ok = await retroGate('- Fix export, see [doc](/doc) -> prose: needs judgment');
  assert.equal(ok.code, 0, ok.err);
});

test('R86-3: NUL is refused, and an autolink address stops at DEL', async () => {
  const g = await retroGate('- Fix export <https://e.org/\u0000`> [](. "prose: needs judgment") <https://e.org/\u0000`>');
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /a NUL character is not supported/);
  assert.equal(layoutProblems('Text \u0000 here').length, 1);
  assert.equal(AUTOLINK.test('<https://e.org/\u007fx>'), false);
  assert.equal(AUTOLINK.test('<https://e.org/~x>'), true);
  assert.equal(AUTOLINK.test('<https://e.org/ x>'), true);
});

test('R86-4: a retro marker inside an autolink address is not a marker', async () => {
  const g = await retroGate('- Fix export <https://e.org/prose:%20>');
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /a marker inside a link address/);
  const ok = await retroGate('- Fix export, see <https://e.org/a> -> prose: needs judgment');
  assert.equal(ok.code, 0, ok.err);
});

test('R86-5: a marker must start the text or follow a space, never sit inside a word', async () => {
  const g = await retroGate('- Name the publisher Micro**Prose:** Software.');
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /must end in "check: <id>" or "prose: <why it cannot be a check>"/);
  const ok = await retroGate('- Name the publisher -> prose: Software naming needs judgment');
  assert.equal(ok.code, 0, ok.err);
});
