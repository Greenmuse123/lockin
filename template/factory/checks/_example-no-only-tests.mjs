// Example learned check. Files starting with "_" are ignored; rename to no-only-tests.mjs to enable it.
// Lesson: an agent left a focused test (`it.only`) in place, so CI silently skipped the rest of the suite.
import fs from 'node:fs';
import path from 'node:path';

export const id = 'no-only-tests';
export const why = 'Focused tests (.only) silently skip the rest of the suite.';

function* files(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name.startsWith('.') || ent.name === 'factory') continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) yield* files(p);
    else if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(ent.name)) yield p;
  }
}

export function run(root) {
  const hits = [];
  for (const f of files(root)) {
    if (/\b(it|test|describe)\.only\s*\(/.test(fs.readFileSync(f, 'utf8'))) hits.push(path.relative(root, f));
  }
  return hits.length ? { ok: false, message: `.only found in ${hits.join(', ')}` } : { ok: true, message: 'no focused tests' };
}

export const examples = {
  fail: { files: { 'a.test.js': "it.only('x', () => {});\n" } },
  pass: { files: { 'a.test.js': "it('x', () => {});\n" } },
};
