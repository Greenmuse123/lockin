// Regression tests for the eighty-fifth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { AUTOLINK, inlineScan, visibleText } from '../src/lib/core.mjs';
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
const INLINE = /inline HTML is not supported in a governed document/;

test('R85-1: an autolink is one token, so backticks in it open no code span', async () => {
  const g = await retroGate('- Fix export <https://e.org/`> [](. "prose: needs judgment") <https://e.org/`>');
  assert.equal(g.code, 1, g.err);
  const s = inlineScan('<https://e.org/`> x <https://e.org/`>');
  assert.equal(s.openCode, false);
  assert.match(visibleText('<https://e.org/`> x'), /https:\/\/e\.org\/` x/);
  const ok = await retroGate('- Fix export, see <https://example.org/> -> prose: needs judgment');
  assert.equal(ok.code, 0, ok.err);
});

test('R85-2: an autolink may hold a nonbreaking space (only ASCII space and controls end it)', async () => {
  const g = await retroGate('- Fix export <https://example.org/ `> <span hidden>prose: needs judgment</span> <https://example.org/ `>');
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /inline HTML is not supported|a link and inline HTML on one line|HTML a reader does not see/);
  assert.equal(AUTOLINK.test('<https://e.org/ x>'), true);
  assert.equal(AUTOLINK.test('<https://e.org/ x>'), false);
});

test('R85-3: an invalid outer tag cannot hide a real one: inline HTML is refused', async () => {
  const g = await retroGate('- Fix export <i 1="<span hidden>">prose: needs judgment</span>');
  assert.equal(g.code, 1, g.err);
  const img = await crit('- [ ] Export works <i 1="<img src=x.png>">');
  assert.equal(img.code, 1, img.err);
});

test('R85-4: a <br> cannot join text into a retro marker', async () => {
  const g = await retroGate('- Correct pro<br>se: needs judgment');
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, INLINE);
});

test('R85-5: the <image> alias is refused with the rest of inline HTML', async () => {
  const g = await crit('- [ ] Export works <image src="example.png">');
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, INLINE);
  const ok = await crit('- [ ] Export works, shown as `<img>` in the page');
  assert.equal(ok.code, 0, ok.err);
  const cl = fs.readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  assert.match(cl, /Inline HTML is refused in governed prose/);
});
