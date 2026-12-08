// Regression tests for the twenty-third independent code review (one test per finding).
// R23 also replaced the hook recognizer's list of refused shell constructs with a whitelist: before the
// check, only plain commands count, so these fixtures are refused by construction.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { guardDecision, lockinCheckLine, runsLockinCheck } from '../src/commands/factory.mjs';
import { cli, repo, tmpDir, write } from './helpers.mjs';

const check = 'exec node factory/lockin.mjs check --staged';

const installAndDoctor = async (hook) => {
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, hook);
  fs.chmodSync(file, 0o755);
  const r = await cli(dir, ['hooks', 'install', '--git']);
  const doctor = (await cli(dir, ['doctor'])).out;
  return { r, doctor, dir };
};

test('R23-1: a # inside a substitution in double quotes cannot hide a later exit, in install and doctor', async () => {
  const hook = `#!/bin/sh\necho "$(printf "%s #%s" build 42)"; [ -n "$CI" ] || exit 0\n${check}\n`;
  assert.equal(runsLockinCheck(hook), false);
  const { r, doctor } = await installAndDoctor(hook);
  assert.equal(r.code, 1);
  assert.match(r.err, /unverified/);
  assert.match(doctor, /WARN\s+git pre-commit runs lockin check \(your own hook; unverified/);
});

test('R23-2: a control word after a command separator is unverified', async () => {
  const hook = `#!/bin/sh\nbranch=main; case "$branch" in main)\n${check}\n;; esac\n`;
  assert.equal(runsLockinCheck(hook), false);
  assert.equal(runsLockinCheck(`#!/bin/sh\ntrue && if [ -n "$CI" ]; then\n${check}\nfi\n`), false);
  assert.equal(runsLockinCheck(`#!/bin/sh\necho a; while false; do :; done\n${check}\n`), false);
  assert.equal(runsLockinCheck(`#!/bin/sh\nnpm run lint && echo linted\n${check}\n`), true, 'plain commands joined by && are fine');
  assert.equal(runsLockinCheck(`#!/bin/sh\necho "case closed"; echo done\n${check}\n`), true, 'a control word as an argument is fine');
  const { r } = await installAndDoctor(hook);
  assert.equal(r.code, 1);
});

test('R23-3: a command string is found after the interpreter\'s own options', () => {
  const base = tmpDir();
  write(base, 'vault/scenarios.json', '{}');
  const vault = path.join(base, 'vault');
  const decide = (tool_name, command) => guardDecision({ tool_name, tool_input: { command } }, { holdout: [vault], cwd: base }).block;
  for (const cmd of ["bash -e -c 'ls vault'", "bash -o pipefail -c 'ls vault'", "bash -ce 'ls vault'", "bash --norc -c 'ls vault'", "sh -eu -c 'cat vault/scenarios.json'"]) {
    assert.equal(decide('Bash', cmd), true, cmd);
  }
  assert.equal(decide('PowerShell', "pwsh -NoProfile -Command 'Get-Item vault'"), true);
  assert.equal(decide('PowerShell', "pwsh -NoProfile -ExecutionPolicy Bypass -Command 'Get-Item vault'"), true);
  assert.equal(decide('Bash', "bash -o pipefail -c 'ls docs'"), false);
});

test('R23-4: a comment on a set line is not an option', () => {
  assert.equal(runsLockinCheck(`#!/bin/sh\nset -e # fail on error\nnode factory/lockin.mjs check --staged\nnpm test\n`), true);
  assert.equal(runsLockinCheck(`#!/bin/sh\nset -e # fail on error\n${check}\n`), true);
  assert.equal(runsLockinCheck(`#!/bin/sh\nset +e # keep going\nnode factory/lockin.mjs check --staged\nnpm test\n`), false, 'errexit off: the bare check is not last');
  assert.equal(runsLockinCheck(`#!/bin/sh\n  set -e\n${check}\n`), false, 'an indented set line');
});

test('R23-5: a parsed script\'s comment is not a path; its operands are', () => {
  const base = tmpDir();
  write(base, 'vault/scenarios.json', '{}');
  const vault = path.join(base, 'vault');
  const v = vault.replace(/\\/g, '/');
  const decide = (command) => guardDecision({ tool_name: 'Bash', tool_input: { command } }, { holdout: [vault], cwd: base }).block;
  assert.equal(decide(`sh -c 'echo docs # see "${v}/scenarios.json"'`), false, 'only the comment names it');
  assert.equal(decide(`sh -c 'cat "${v}/scenarios.json" # read it'`), true, 'an operand names it');
});

test('R23-6: the --staged warning comes from the check line, not a comment', async () => {
  const hook = '#!/bin/sh\nexec node factory/lockin.mjs check # TODO: add --staged\n';
  assert.deepEqual(lockinCheckLine(hook), { staged: false });
  assert.deepEqual(lockinCheckLine(`#!/bin/sh\n${check}\n`), { staged: true });
  const { r } = await installAndDoctor(hook);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /add --staged so it also verifies the staged run evidence/);
  const staged = await installAndDoctor(`#!/bin/sh\n${check} # staged index\n`);
  assert.doesNotMatch(staged.r.out, /add --staged/);
});
