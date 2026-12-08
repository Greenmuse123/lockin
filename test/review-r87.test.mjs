// Regression tests for the eighty-seventh independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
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
const DEL = String.fromCharCode(127);

test('R87-1: a balanced bracket pair before an inner link is still a nested link', async () => {
  const g = await crit(`- [ ] [[.] [](.)](${BT}) ${BT} [](works) ${BT} [](${BT})`);
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, PLAIN);
  const n = await crit('- [ ] [[.] [](.)](/b) works');
  assert.equal(n.code, 1, n.err);
  assert.match(n.err, PLAIN);
  const ok = await crit('- [ ] Export works, see [the guide](/guide#export) and [notes](/notes)');
  assert.equal(ok.code, 0, ok.err);
  const code = await crit(`- [ ] Explain ${BT}&amp;${BT} and ${BT}[x]${BT} in [the guide](/guide)`);
  assert.equal(code.code, 0, code.err);
});

test('R87-2: an ASCII control character ends a plain link address', async () => {
  for (const c of [DEL, String.fromCharCode(1)]) {
    const g = await crit(`- [ ] [](${c}${BT}) ${BT} [](works) ${BT} [](${BT})`);
    assert.equal(g.code, 1, g.err);
    assert.match(g.err, PLAIN);
  }
  const t = await crit(`- [ ] see [guide](/u${DEL}x) works`);
  assert.equal(t.code, 1, t.err);
  assert.match(t.err, PLAIN);
});

test('R87-3: a prose marker cannot be completed inside an autolink', async () => {
  const g = await retroGate('- Fix export pro<se:%20>');
  assert.equal(g.code, 1, g.err);
  const ok = await retroGate('- Fix export, see <https://e.org/a> -> prose: needs judgment');
  assert.equal(ok.code, 0, ok.err);
});

test('R87-4: code-span padding cannot put a marker inside a word', async () => {
  const g = await retroGate(`- Name the publisher Micro${BT} Prose: ${BT} Software.`);
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /must end in "check: <id>" or "prose: <why it cannot be a check>"/);
  const reason = await retroGate(`- Choice of control -> prose: ${BT}<dialog>${BT} needs judgment`);
  assert.equal(reason.code, 0, reason.err);
});
