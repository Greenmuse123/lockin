// Regression tests for the fourteenth independent code review (one test per finding).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { holdoutDir, holdoutSpellings, loadHoldout, spellings } from '../src/lib/holdout.mjs';
import { guardDecision, runsLockinCheck } from '../src/commands/factory.mjs';
import { cli, repo, tmpDir, write } from './helpers.mjs';

const WIN = process.platform === 'win32';
const suite = JSON.stringify({ scenarios: [{ id: 'a', verify: [['node', '-v']] }] });
const chain = () => {
  const root = tmpDir();
  const vault = tmpDir('lockin holdout ');
  write(vault, 'scenarios.json', suite);
  fs.symlinkSync(vault, path.join(root, 'hidden-tests'), 'junction');
  const shortcuts = tmpDir();
  fs.symlinkSync(path.join(root, 'hidden-tests'), path.join(shortcuts, 'qa'), 'junction');
  return { root, vault, shortcuts };
};

test('R14-1: `missing/../qa` is not a way around the walk', () => {
  const { root, vault, shortcuts } = chain();
  const sneaky = `${shortcuts}${path.sep}missing${path.sep}..${path.sep}qa`;
  const r = loadHoldout(root, { LOCKIN_HOLDOUT: sneaky });
  assert.ok(r.error, 'refused');
  // Windows reaches the vault (it applies `..` to the text): the walk must see the links inside the repo.
  // POSIX can't resolve a missing folder: the path does not exist.
  assert.match(r.error, WIN ? /inside the repository/ : /does not exist/);
  // The walk itself, given the raw spelling, follows the platform's rule.
  const walk = spellings(sneaky);
  if (WIN) assert.ok(walk.complete && walk.some((p) => p.toLowerCase().startsWith(root.toLowerCase())), 'the walk passes through the repo');
  else assert.equal(walk.complete, false);
  // A walk that can't reach the end is never accepted.
  const partial = spellings(`${shortcuts}${path.sep}nothing-here${path.sep}deeper`);
  assert.equal(partial.complete, false);
  assert.equal(spellings(vault).complete, true);
  assert.equal(loadHoldout(root, { LOCKIN_HOLDOUT: vault }).error, undefined);
});

test('R14-3: a hook that may hand control away before the check (`&& exec`, eval, source, .) is unverified', async () => {
  const check = 'exec node factory/lockin.mjs check --staged';
  for (const pre of ['[ -x ./shared-hook ] && exec ./shared-hook', 'true; exec ./shared-hook', 'eval "$HOOK"', 'source ./shared.sh', '. ./shared.sh', '[ -f x ] && . ./shared.sh']) {
    assert.equal(runsLockinCheck(`#!/bin/sh\n${pre}\n${check}\n`), false, pre);
  }
  assert.equal(runsLockinCheck(`#!/bin/sh\necho executing ./x.sh\n${check}\n`), true, 'words that only contain exec are fine');
  const dir = await repo();
  const file = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(file, `#!/bin/sh\n[ -x ./shared-hook ] && exec ./shared-hook\n${check}\n`);
  fs.chmodSync(file, 0o755);
  const r = await cli(dir, ['hooks', 'install', '--git']);
  assert.equal(r.code, 1);
  assert.match(r.err, /unverified/);
  assert.match((await cli(dir, ['doctor'])).out, /WARN\s+git pre-commit runs lockin check \(your own hook; unverified/);
});

test('R14-4: the guard refuses the holdout by its configured and its canonical spelling', () => {
  const vault = tmpDir('lockin holdout ');
  write(vault, 'scenarios.json', suite);
  const work = tmpDir();
  fs.symlinkSync(vault, path.join(work, 'current'), 'junction');
  fs.mkdirSync(path.join(work, 'other'));
  const holdout = holdoutSpellings({ LOCKIN_HOLDOUT: path.join(work, 'current') });
  const read = (p) => guardDecision({ tool_name: 'Read', tool_input: { file_path: p } }, { holdout }).block;
  assert.equal(read(path.join(work, 'current', 'scenarios.json')), true, 'as configured');
  assert.equal(read(path.join(fs.realpathSync.native(vault), 'scenarios.json')), true, 'canonical');
  assert.equal(read(path.join(work, 'other', 'x.txt')), false, 'an unrelated folder');
});

test('R14-4b: POSIX `..` after a link: the configured spelling and the real folder, not the lexical one', { skip: WIN && 'Windows applies `..` lexically' }, () => {
  const base = tmpDir('lockin holdout ');
  write(base, 'hidden/scenarios.json', suite);
  fs.mkdirSync(path.join(base, 'releases'));
  const work = tmpDir();
  fs.mkdirSync(path.join(work, 'hidden'));
  fs.symlinkSync(path.join(base, 'releases'), path.join(work, 'current'));
  const configured = `${work}/current/../hidden`;
  const holdout = holdoutSpellings({ LOCKIN_HOLDOUT: configured });
  const read = (p) => guardDecision({ tool_name: 'Read', tool_input: { file_path: p } }, { holdout }).block;
  assert.equal(read(`${configured}/scenarios.json`), true, 'as configured');
  assert.equal(read(`${fs.realpathSync.native(base)}/hidden/scenarios.json`), true, 'canonical');
  assert.equal(read(`${work}/hidden/notes.txt`), false, 'the lexical spelling names another folder');
});

test('R14-5: a Windows drive-relative holdout path uses that drive\'s current folder', { skip: !WIN && 'Windows paths' }, () => {
  const drive = process.cwd().slice(0, 2); // e.g. C:
  assert.equal(holdoutDir({ LOCKIN_HOLDOUT: `${drive}qa` }), path.resolve(`${drive}qa`));
  assert.equal(holdoutDir({ LOCKIN_HOLDOUT: `${drive}qa` }), path.join(process.cwd(), 'qa'));
});
