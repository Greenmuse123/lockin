// Regression tests for the eighty-second independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { layoutProblems } from '../src/lib/core.mjs';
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

test('R82-1: a title needs a space after an angle-bracket destination', async () => {
  const g = await crit('- [ ] [](<u>"<span hidden>")Export</span>');
  assert.equal(g.code, 1, g.err);
  const ok = await crit('- [ ] Export works, see [guide](/u)'); // R84: an angle destination counts as HTML beside a link
  assert.equal(ok.code, 0, ok.err);
});

test('R82-2: rp and details are refused like other HTML a reader does not see', async () => {
  for (const line of ['- [ ] <ruby>...<rp>Export</rp></ruby>', '- [ ] <details><summary>...</summary>Export</details>']) {
    const g = await crit(line);
    assert.equal(g.code, 1, g.err);
    assert.match(g.err, /HTML a reader does not see/);
  }
  const ok = await crit('- [ ] <ruby>Export<rt>ex</rt></ruby> works');
  assert.equal(ok.code, 1, ok.err); // R85: inline HTML is refused in governed prose
  assert.match(ok.err, /inline HTML is not supported in a governed document/);
});

test('R82-3: a nonbreaking-space paragraph after "none" is stray text', async () => {
  const g = await retroGate('none\n\n ');
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /must be a list or exactly "none"/);
  const ok = await retroGate('none');
  assert.equal(ok.code, 0, ok.err);
});

test('R82-4: the paragraph diagnostic says continuation lines may be indented', () => {
  const m = layoutProblems('  Indented start').map((p) => p.message).join('\n');
  assert.match(m, /a new paragraph outside a list item starts at the left margin; continuation lines may be indented/);
  assert.doesNotMatch(m, /indent only the lines of a list item/);
});

test('R82-5: the README states that approval normalizes CRLF to LF', () => {
  const readme = fs.readFileSync(new URL('../docs/REFERENCE.md', import.meta.url), 'utf8');
  assert.match(readme, /CRLF reads as LF, so a Windows checkout keeps the approval/);
  assert.doesNotMatch(readme, /this exact file \(editing it afterward voids the approval\)/);
});
