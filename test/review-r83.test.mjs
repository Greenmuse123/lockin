// Regression tests for the eighty-third independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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
const MIX = /inline HTML is not supported in a governed document|a link and inline HTML on one line are not supported|HTML a reader does not see|a link in a governed document is plain/;

test('R83-1: a malformed link beside inline HTML is refused', async () => {
  for (const line of ['- [ ] []((. "<span hidden>")Export</span>', '- [ ] [](. ("<span hidden>(")Export</span>']) {
    const g = await crit(line);
    assert.equal(g.code, 1, g.err);
    assert.match(g.err, /inline HTML is not supported in a governed document|a link and inline HTML on one line are not supported|HTML a reader does not see|a link in a governed document is plain/);
  }
  const ok = await crit('- [ ] Export works, see [guide](/u)'); // R84: an angle destination counts as HTML beside a link
  assert.equal(ok.code, 0, ok.err);
});

test('R83-2: a nested link beside inline HTML is refused, an ordinary link passes', async () => {
  const g = await crit('- [ ] [[...](.)](. "<span hidden>")Export</span>');
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, MIX);
  const ok = await crit('- [ ] Export works, see [the guide](/guide)');
  assert.equal(ok.code, 0, ok.err);
});

test('R83-3: form controls are refused like other HTML a reader does not see', async () => {
  for (const line of ['- [ ] <progress>Export</progress>', '- [ ] <meter>Export</meter>', '- [ ] <select><option>...</option><option>Export</option></select>']) {
    const g = await crit(line);
    assert.equal(g.code, 1, g.err);
    assert.match(g.err, /HTML a reader does not see/);
  }
});

test('R83-4: an image is refused; its description is not visible text', async () => {
  const g = await crit('- [ ] ![Export](blank.png)');
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /an image is not supported in a governed document/);
  const p = await crit('- [ ] Export works ![screenshot](shot.png)');
  assert.equal(p.code, 1, p.err);
  const ok = await crit('- [ ] Export works! [guide](/guide)');
  assert.equal(ok.code, 0, ok.err);
});

test('R83-5: the retro accepts "none" in any case with an optional period, and says so', async () => {
  for (const n of ['NONE', 'none.']) {
    const g = await retroGate(n);
    assert.equal(g.code, 0, g.err);
  }
  const bad = await retroGate('none\n\n ');
  assert.match(bad.err, /exactly "none" \(any case, optional period\)/);
  const readme = fs.readFileSync(new URL('../docs/REFERENCE.md', import.meta.url), 'utf8');
  assert.match(readme, /exactly `none` \(any case, optional period\)/);
});
