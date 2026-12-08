// Regression tests for the sixteenth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { guardDecision, runsLockinCheck } from '../src/commands/factory.mjs';
import { cli, repo, tmpDir } from './helpers.mjs';

const check = 'exec node factory/lockin.mjs check --staged';

test('R16-1: `command -p exec` (any prefix) before the check is unverified, in install and doctor', async () => {
  for (const pre of ['command -p exec ./shared-hook', 'nice -n 5 exec ./shared-hook', 'env -i exec ./shared-hook']) {
    assert.equal(runsLockinCheck(`#!/bin/sh\n${pre}\n${check}\n`), false, pre);
  }
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, `#!/bin/sh\ncommand -p exec ./shared-hook\n${check}\n`);
  fs.chmodSync(file, 0o755);
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /unverified/);
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(your own hook; unverified/);
});

test('R16-2: a long quoted assignment is read in linear time', () => {
  const pkg = JSON.stringify(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')));
  for (const value of [pkg, pkg.repeat(40)]) {
    const hook = `#!/bin/sh\nPKG='${value.replace(/'/g, '')}'\n${check}\n`;
    const t0 = process.hrtime.bigint();
    assert.equal(runsLockinCheck(hook), true);
    assert.ok(Number(process.hrtime.bigint() - t0) / 1e6 < 200, `took too long for ${hook.length} bytes`);
  }
});

test('R16-3: the guard reads relative and ~ holdout paths the way the tool would', async (t) => {
  const dir = await repo();
  const name = `lockin-qa-${crypto.randomBytes(4).toString('hex')}`;
  const sibling = path.join(path.dirname(dir), name); // the holdout exists, as it would in use
  fs.mkdirSync(sibling);
  t.after(() => fs.rmSync(sibling, { recursive: true, force: true }));
  const bash = (env, command) => cli(dir, ['guard'], { env, stdin: JSON.stringify({ tool_name: 'Bash', cwd: dir, tool_input: { command } }) }).then((r) => r.code);
  const readF = (env, file_path) => cli(dir, ['guard'], { env, stdin: JSON.stringify({ tool_name: 'Read', cwd: dir, tool_input: { file_path } }) }).then((r) => r.code);
  const rel = { LOCKIN_HOLDOUT: `../${name}` };
  assert.equal(await bash(rel, `ls ../${name}/scenarios.json`), 2, 'relative, in a shell command');
  assert.equal(await readF(rel, `../${name}/scenarios.json`), 2, 'relative, as a file path');
  assert.equal(await readF(rel, path.join(path.dirname(dir), name, 'scenarios.json')), 2, 'absolute');
  assert.equal(await bash(rel, `ls ./${name}/notes.md`), 0, 'a same-named folder inside the checkout');
  const home = { LOCKIN_HOLDOUT: `~/${name}` };
  assert.equal(await bash(home, `cat ~/${name}/scenarios.json`), 2, '~ in a shell command');
  assert.equal(await bash(home, `cat ~/${name}-other/notes.md`), 0, 'a sibling under home');
});

test('R16-4: a structured file path matches only the folder or a path under it', () => {
  const vault = tmpDir('lockin holdout ');
  const v = vault.replace(/\\/g, '/');
  const block = (tool_name, tool_input) => guardDecision({ tool_name, tool_input }, { holdout: [vault] }).block;
  assert.equal(block('Read', { file_path: `${vault} notes/readme.md` }), false, 'a sibling with a space');
  assert.equal(block('Read', { file_path: `${vault},old/readme.md` }), false, 'a sibling with a comma');
  assert.equal(block('Read', { file_path: `${v}/scenarios.json` }), true);
  assert.equal(block('Bash', { command: `cat "${v}/scenarios.json"` }), true);
});

test('R16-5: the doctrine names every source of stage context', () => {
  const doctrine = fs.readFileSync(new URL('../DOCTRINE.md', import.meta.url), 'utf8');
  assert.doesNotMatch(doctrine, /plus declared inputs only/);
  assert.match(doctrine, /quick-lane run adds a note with the run title/);
  assert.match(doctrine, /`--slice` adds that slice's locked record/);
});
