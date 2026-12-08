// Regression tests for the eighty-ninth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import { listItemText } from '../src/lib/core.mjs';
import { proseReason } from '../src/lib/gates.mjs';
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
const BT = String.fromCharCode(96);
const TAB = String.fromCharCode(9);
const DEL = String.fromCharCode(127);
const RETRO = /must end in "check: <id>" or "prose: <why it cannot be a check>"/;

test('R89-1: emphasis or an empty link before a final marker does not hide an empty reason', async () => {
  for (const line of ['- Rename the prose: field to **prose:**', '- Document the prose: field -> [](/guide)prose:', '- Rename the prose: field to **prose**:']) {
    const g = await retroGate(line);
    assert.equal(g.code, 1, line);
    assert.match(g.err, RETRO, line);
    assert.equal(proseReason(line), null, line);
  }
  const ok = await retroGate('- Rename the field -> prose: wording needs **judgment**');
  assert.equal(ok.code, 0, ok.err);
});

test('R89-2: a tab inside a code span is read as written, not expanded', async () => {
  const line = `- Fix prose: field -> ${BT}${TAB}field ${BT}prose:`;
  const g = await retroGate(line);
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, RETRO);
  assert.equal(listItemText(`- a${TAB}b`), `a${TAB}b`);
  assert.equal(listItemText(`-${TAB}a`), 'a');
  assert.equal(listItemText(`-${TAB}  ${TAB}a`), null);
  const ok = await retroGate(`- Fix it -> ${BT}${TAB}field ${BT} prose: needs judgment`);
  assert.equal(ok.code, 0, ok.err);
});

test('R89-3: a plain link label holds no DEL', async () => {
  const g = await crit(`- [ ] Read [the${DEL}guide](/guide)`);
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, PLAIN);
  const ok = await crit('- [ ] Read [the guide](/guide)');
  assert.equal(ok.code, 0, ok.err);
});
