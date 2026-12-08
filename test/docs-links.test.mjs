// The README and the reference point only at files and headings that exist.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// GitHub's heading anchors: lowercase, punctuation dropped, spaces to hyphens.
const slug = (h) => h.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-');
const anchors = (file) => new Set(fs.readFileSync(file, 'utf8').split('\n').filter((l) => /^#{1,6} /.test(l)).map((l) => slug(l.replace(/^#+ /, ''))));

for (const doc of ['README.md', 'docs/REFERENCE.md']) {
  test(`docs: every local link and image in ${doc} resolves`, () => {
    const text = fs.readFileSync(path.join(ROOT, doc), 'utf8').replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
    const targets = [...text.matchAll(/\]\(([^)\s]+)\)/g), ...text.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
    const local = targets.filter((t) => !/^[a-z]+:/i.test(t));
    assert.ok(local.length > 0, `${doc} has local links`);
    for (const t of local) {
      const [file, hash] = t.split('#');
      const target = file ? path.resolve(path.dirname(path.join(ROOT, doc)), file) : path.join(ROOT, doc);
      assert.ok(fs.existsSync(target), `${doc} -> ${t}: missing file`);
      if (hash) assert.ok(anchors(target).has(hash), `${doc} -> ${t}: missing heading`);
    }
  });
}
