// The package owner is named everywhere a user copies an install command, and an upgrade replaces the
// shim an earlier version wrote while it still carried the OWNER placeholder.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { cli, repo } from './helpers.mjs';

test('owner: no OWNER placeholder is left in shipped files', () => {
  const files = execFileSync('git', ['ls-files'], { encoding: 'utf8' }).split('\n').filter((f) => f && !f.startsWith('test/') && f !== 'CHANGELOG.md');
  const hits = files.filter((f) => fs.existsSync(f) && /\bOWNER\b/.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(hits, []);
  assert.match(fs.readFileSync('README.md', 'utf8'), /npx github:Greenmuse123\/lockin init/);
});

test('owner: init --upgrade replaces a shim written with the OWNER placeholder', async () => {
  const dir = await repo();
  const shim = path.join(dir, 'factory', 'lockin.mjs');
  const current = fs.readFileSync(shim, 'utf8');
  fs.writeFileSync(shim, current.replace('github:Greenmuse123/lockin', 'github:OWNER/lockin'));
  const r = await cli(dir, ['init', '--upgrade']);
  assert.equal(r.code, 0, r.err);
  assert.equal(fs.readFileSync(shim, 'utf8'), current);
});
