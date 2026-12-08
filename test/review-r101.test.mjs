// Regression tests for the one-hundred-first independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadConfig, openRun } from '../src/lib/factory.mjs';
import { validateStage } from '../src/lib/gates.mjs';
import { advanceTo, cli, repo, write } from './helpers.mjs';

const retroDir = async (corrections) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '07-retro');
  write(dir, `${rd}/07-retro/retro.md`, `# Retro\n\n## Corrections\n${corrections}\n`);
  return dir;
};
const retroGate = async (corrections) => cli(await retroDir(corrections), ['gate']);
const BT = String.fromCharCode(96);

test('R101-1: a tag shown in a code span beside a link or autolink is text, not inline HTML', async () => {
  for (const item of [
    `- Help prose: document ${BT}<urn:check:status>${BT} beside ${BT}<code>${BT}`,
    `- Help prose: see [the guide](guide.md) and ${BT}<button>${BT}`,
    `- Help prose: see <https://example.org/a> and ${BT}<b>${BT}`,
  ]) {
    const g = await retroGate(item);
    assert.equal(g.code, 0, `${item}\n${g.err}`);
  }
  const bad = await retroGate('- Help prose: see [the guide](guide.md) and <b');
  assert.equal(bad.code, 1, bad.err);
  assert.match(bad.err, /a link and inline HTML on one line/);
});

test('R101-2: each autolink address is checked alone, so adjacent autolinks never join into a marker', async () => {
  const ok = await retroGate('- Naming prose: see <https://example.org/p><rose:status>');
  assert.equal(ok.code, 0, ok.err);
  const bad = await retroGate('- Naming <urn:prose:status> prose: why');
  assert.equal(bad.code, 1, bad.err);
  assert.match(bad.err, /marker inside a link address/);
});

test('R101-3: the whole retro gate stays linear on a long internal run of spaces', async () => {
  const dir = await retroDir('- Fix prose: a' + ' '.repeat(200000) + 'b');
  const run = openRun(dir);
  const t = Date.now();
  const r = await validateStage(dir, loadConfig(dir), run);
  const ms = Date.now() - t;
  assert.equal(r.ok, true, JSON.stringify(r.failures));
  assert.ok(ms < 2000, `took ${ms} ms`);
  const none = await retroDir('None.' + ' '.repeat(64000) + '\n\n');
  const t2 = Date.now();
  assert.equal((await validateStage(none, loadConfig(none), openRun(none))).ok, true);
  assert.ok(Date.now() - t2 < 1500, `none took ${Date.now() - t2} ms`);
});

test('R101-4: the transcript shows the command the recorder ran, and names npx as the public equivalent', () => {
  const t = fs.readFileSync(new URL('../examples/hello-run/TRANSCRIPT.md', import.meta.url), 'utf8');
  assert.doesNotMatch(t, /^\$ npx /m);
  assert.match(t, /^\$ node <lockin-checkout>\/bin\/lockin\.mjs init$/m);
  assert.match(t, /The public install is `npx github:Greenmuse123\/lockin init`/);
});
