// Regression tests for the ninety-first independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { placeholders } from '../src/lib/core.mjs';
import { GRILL, SPEC, advanceTo, cli, repo, write } from './helpers.mjs';

const grillGate = async (text) => {
  const dir = await repo();
  await cli(dir, ['new', 'greeting']);
  const rd = fs.readdirSync(path.join(dir, 'factory', 'runs')).filter((n) => /^\d/.test(n))[0];
  write(dir, `factory/runs/${rd}/01-grill/grill.md`, text);
  return cli(dir, ['gate']);
};
const specGate = async (text) => {
  const dir = await repo();
  const rd = await advanceTo(dir, '02-spec');
  write(dir, `${rd}/02-spec/spec.md`, text);
  return cli(dir, ['gate']);
};
const CRIT = SPEC.match(/## Acceptance criteria\n[\s\S]*?(?=\n## |$)/)[0];
const D1 = GRILL.match(/^- D1:.*$/m)[0];

test('R91-1: a placeholder inside emphasis underscores is still a placeholder', async () => {
  const g = await grillGate(GRILL.replace(D1, '- _TODO_'));
  assert.equal(g.code, 1, g.err);
  assert.match(g.err, /TODO/);
  const s = await specGate(SPEC.replace(CRIT, '## Acceptance criteria\n- [ ] __TBD__'));
  assert.equal(s.code, 1, s.err);
  assert.match(s.err, /TBD/);
  assert.equal(placeholders('- _TODO_').length, 1);
  assert.equal(placeholders('- **_FIXME_** later').length, 1);
  assert.equal(placeholders('- TODO_COUNT stays at zero').length, 0);
  assert.equal(placeholders('- a snake_TODO_name').length, 0);
  const ok = await specGate(SPEC.replace(CRIT, '## Acceptance criteria\n- [ ] TODO_COUNT stays at zero'));
  assert.equal(ok.code, 0, ok.err);
});

test('R91-2: placeholder lines are numbered the same for LF, CRLF and bare CR', () => {
  const lines = ['# Grill', 'a', 'b', 'c', 'TODO here', 'd'];
  for (const eol of ['\n', '\r\n', '\r']) {
    const hits = placeholders(lines.join(eol));
    assert.equal(hits.length, 1, JSON.stringify(eol));
    assert.equal(hits[0].line, 5, JSON.stringify(eol));
    assert.equal(hits[0].text, 'TODO here', JSON.stringify(eol));
  }
});

test('R91-3: the 03-slice contract asks for RED per slice, and an older unchanged copy upgrades', async () => {
  const ctx = fs.readFileSync(new URL('../template/factory/stages/03-slice/CONTEXT.md', import.meta.url), 'utf8');
  assert.match(ctx, /The slice must record a failing \(RED\) run before its first passing one, and every command must pass on GREEN\./);
  assert.doesNotMatch(ctx, /Each must fail before the slice is built/);
  const dir = await repo();
  const rel = 'factory/stages/03-slice/CONTEXT.md';
  const current = fs.readFileSync(path.join(dir, rel), 'utf8').replace(/\r\n/g, '\n');
  write(dir, rel, current.replace('The slice must record a failing (RED) run before its first passing one, and every command must pass on GREEN.', 'Each must fail before the slice is built and pass after.'));
  const r = await cli(dir, ['init', '--upgrade']);
  assert.equal(r.code, 0, r.err);
  assert.equal(fs.readFileSync(path.join(dir, rel), 'utf8').replace(/\r\n/g, '\n'), current);
});
