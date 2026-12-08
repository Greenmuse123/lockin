// Regression tests for the eighty-fourth independent code review (one test per finding).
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
const HIDDEN = /HTML a reader does not see/;

test('R84-1: an angle-bracket destination beside a link is never exempt', async () => {
  const g = await crit('- [ ] [[...](.)](<span hidden>)Export');
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, MIX);
  const ok = await crit('- [ ] Export works, see [guide](/u)');
  assert.equal(ok.code, 0, ok.err);
});

test('R84-2: an image is found even when backticks sit in link titles', async () => {
  const g = await crit('- [ ] [](. "`")![Export](blank.png "`")');
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /an image is not supported in a governed document|a link in a governed document is plain/);
});

test('R84-3: textarea, xmp and plaintext are refused (they swallow the sections after them)', async () => {
  for (const tag of ['<textarea rows="1">', '<xmp>', '<plaintext>']) {
    const g = await specGate(SPEC.replace('No greeting exists.', `No greeting exists. Preview: ${tag}`));
    assert.equal(g.code, 1, tag);
    assert.match(g.err, HIDDEN, tag);
  }
});

test('R84-4: autolinks beside inline HTML are refused, so a hidden retro reason cannot pass', async () => {
  const g = await retroGate('- Fix export <https://example.org/`> <span hidden>prose: needs judgment</span> <https://example.org/`>');
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, MIX);
  const mail = await retroGate('- Fix export <me@example.org> <span hidden>prose: needs judgment</span>');
  assert.equal(mail.code, 1, mail.err);
  assert.match(mail.err, /a link and inline HTML on one line are not supported|HTML a reader does not see/);
  const ok = await retroGate('- Fix export, see <https://example.org/> -> prose: needs judgment');
  assert.equal(ok.code, 0, ok.err);
});

test('R84-5: an HTML image is refused like a Markdown image', async () => {
  const g = await crit('- [ ] Export works <img src="example.png">');
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, HIDDEN);
  const cl = fs.readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  assert.match(cl, /images \(Markdown or `img`\) are refused/);
});
