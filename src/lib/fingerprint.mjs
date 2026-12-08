// Content fingerprint of the working tree, so proof can be rejected once anything changes.
// Walks the real tree (git-ignored build outputs included); only `fingerprintExclude` prefixes are skipped.
import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from './core.mjs';

export const DEFAULT_EXCLUDE = ['.git/', 'node_modules/', 'factory/runs/'];

function walk(root, exclude, dir, acc) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const ent of entries) {
    const rel = dir ? `${dir}/${ent.name}` : ent.name;
    const abs = path.join(root, rel);
    if (ent.isSymbolicLink()) {
      // Hash the link itself, never follow it (no loops, no reads outside the repo).
      acc.push(`${rel}\0link:${fs.readlinkSync(abs)}`);
    } else if (ent.isDirectory()) {
      if (exclude.some((p) => `${rel}/`.startsWith(p) || `${rel}/` === p)) continue;
      walk(root, exclude, rel, acc);
    } else if (ent.isFile()) {
      if (exclude.some((p) => rel.startsWith(p))) continue;
      acc.push(`${rel}\0${sha256(fs.readFileSync(abs))}`);
    }
  }
  return acc;
}

export function treeFingerprint(root, exclude = DEFAULT_EXCLUDE) {
  const all = [...new Set([...DEFAULT_EXCLUDE, ...exclude])];
  const lines = walk(root, all, '', []).sort();
  return { hash: sha256(lines.join('\n')), files: lines.length };
}
