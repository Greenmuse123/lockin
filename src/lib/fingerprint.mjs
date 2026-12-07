// Content fingerprint of the working tree, so proof can be rejected once the code changes.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from './core.mjs';

const EXCLUDE = [/^factory\/runs\//, /^\.git\//, /(^|\/)node_modules\//];

function gitFiles(root) {
  try {
    const out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 256 * 1024 * 1024,
    });
    return out.toString('utf8').split('\0').filter(Boolean);
  } catch {
    return null; // not a git repo, or git missing
  }
}

function walk(root, dir = '', acc = []) {
  for (const ent of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${ent.name}` : ent.name;
    if (EXCLUDE.some((re) => re.test(rel + (ent.isDirectory() ? '/' : '')))) continue;
    if (ent.isDirectory()) walk(root, rel, acc);
    else if (ent.isFile()) acc.push(rel);
  }
  return acc;
}

export function treeFingerprint(root) {
  const listed = gitFiles(root);
  const files = (listed ?? walk(root))
    .map((f) => f.replace(/\\/g, '/'))
    .filter((f) => !EXCLUDE.some((re) => re.test(f)))
    .sort();
  const lines = [];
  for (const rel of files) {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) continue; // deleted but still in the index
    lines.push(`${rel}\0${sha256(fs.readFileSync(abs))}`);
  }
  return { hash: sha256(lines.join('\n')), files: lines.length, source: listed ? 'git' : 'walk' };
}
