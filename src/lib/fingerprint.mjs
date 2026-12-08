// Content fingerprint of the working tree, so proof can be rejected once anything changes.
// Walks the real tree (git-ignored build outputs included); only `fingerprintExclude` prefixes are skipped.
// The same manifest is compared against a commit at 06-ship, so "proven" and "shipped" mean one thing.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { LockinError, sha256 } from './core.mjs';

export const DEFAULT_EXCLUDE = ['.git/', 'node_modules/', 'factory/runs/'];

// Executable bits are tracked only where the file system has them (not on Windows).
export const _fs = { modes: process.platform !== 'win32' };

const excluded = (rel, exclude, dir) => exclude.some((p) => (dir ? `${rel}/` : rel).startsWith(p));

function readDir(abs) {
  try {
    return fs.readdirSync(abs, { withFileTypes: true });
  } catch (e) {
    // A subtree we cannot read must not silently vanish from the proof.
    throw new LockinError(`cannot read ${abs} while fingerprinting (${e.code || e.message}); the proof would be incomplete`, 'E_FINGERPRINT');
  }
}

function submoduleHead(abs) {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: abs, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return 'unknown';
  }
}

/**
 * Every entry the proof covers: { path, kind: 'file' | 'link' | 'submodule', exec, sha, target, head }.
 * Files under a submodule are listed too (with `inSubmodule`), so a dirty submodule still changes the hash.
 */
export function treeManifest(root, exclude = DEFAULT_EXCLUDE) {
  const all = [...new Set([...DEFAULT_EXCLUDE, ...exclude])];
  const out = [];
  const visit = (dir, inSubmodule) => {
    for (const ent of readDir(path.join(root, dir))) {
      const rel = dir ? `${dir}/${ent.name}` : ent.name;
      const abs = path.join(root, rel);
      if (ent.isSymbolicLink()) {
        if (excluded(rel, all, false)) continue;
        // Hash the link itself, never follow it (no loops, no reads outside the repo).
        out.push({ path: rel, kind: 'link', target: fs.readlinkSync(abs).replace(/\\/g, '/'), inSubmodule });
      } else if (ent.isDirectory()) {
        if (excluded(rel, all, true)) continue;
        const isSub = fs.existsSync(path.join(abs, '.git'));
        if (isSub) out.push({ path: rel, kind: 'submodule', head: submoduleHead(abs), inSubmodule });
        visit(rel, inSubmodule || isSub);
      } else if (ent.isFile()) {
        if (excluded(rel, all, false) || (inSubmodule && ent.name === '.git')) continue;
        const exec = _fs.modes ? Boolean(fs.statSync(abs).mode & 0o111) : false;
        out.push({ path: rel, kind: 'file', exec, sha: sha256(fs.readFileSync(abs)), inSubmodule });
      }
    }
  };
  visit('', false);
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function line(e) {
  if (e.kind === 'link') return `${e.path}\0link:${e.target}`;
  if (e.kind === 'submodule') return `${e.path}\0submodule:${e.head}`;
  return `${e.path}\0${e.exec ? 'x:' : ''}${e.sha}`;
}

export function treeFingerprint(root, exclude = DEFAULT_EXCLUDE) {
  const entries = treeManifest(root, exclude);
  return { hash: sha256(entries.map(line).join('\n')), files: entries.length };
}

// ---------- commit comparison (06-ship) ----------

function git(root, args, input) {
  return execFileSync('git', args, { cwd: root, input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024 }).toString();
}

/**
 * Why commit `sha` is not exactly the proven tree, or null when it is. Compares the same manifest the
 * proof used (ignored files included) against `git ls-tree`, using git's own blob ids so line-ending
 * filters are applied the way git applies them.
 */
export function commitDrift(root, sha, exclude = DEFAULT_EXCLUDE) {
  const all = [...new Set([...DEFAULT_EXCLUDE, ...exclude])];
  const manifest = treeManifest(root, exclude).filter((e) => !e.inSubmodule);
  const tree = new Map();
  for (const rec of git(root, ['ls-tree', '-r', '-z', '--full-tree', sha]).split('\0').filter(Boolean)) {
    const [meta, p] = rec.split('\t');
    const [mode, type, id] = meta.split(' ');
    if (!excluded(p, all, false)) tree.set(p, { mode, type, id });
  }
  const files = manifest.filter((e) => e.kind === 'file');
  const ids = files.length ? git(root, ['hash-object', '--stdin-paths'], files.map((e) => e.path).join('\n') + '\n').trim().split(/\r?\n/) : [];
  const filemode = (() => {
    try { return git(root, ['config', '--bool', 'core.fileMode']).trim() !== 'false'; } catch { return true; }
  })();
  const problems = [];
  files.forEach((e, i) => {
    const t = tree.get(e.path);
    if (!t) problems.push(`${e.path} was proven but is not in the commit`);
    else if (t.type !== 'blob' || t.mode === '120000') problems.push(`${e.path} is not a regular file in the commit`);
    else if (t.id !== ids[i]) problems.push(`${e.path} differs from the commit`);
    else if (filemode && _fs.modes && (t.mode === '100755') !== e.exec) problems.push(`${e.path} has a different executable bit in the commit`);
  });
  for (const e of manifest.filter((x) => x.kind === 'link')) {
    const t = tree.get(e.path);
    if (!t || t.mode !== '120000') problems.push(`${e.path} (symlink) is not a symlink in the commit`);
    else if (git(root, ['cat-file', 'blob', t.id]).replace(/\\/g, '/') !== e.target) problems.push(`${e.path} points somewhere else in the commit`);
  }
  for (const e of manifest.filter((x) => x.kind === 'submodule')) {
    const t = tree.get(e.path);
    if (!t || t.type !== 'commit') problems.push(`${e.path} (submodule) is not a submodule in the commit`);
    else if (t.id !== e.head) problems.push(`${e.path} is at ${e.head.slice(0, 12)} but the commit pins ${t.id.slice(0, 12)}`);
  }
  const proven = new Set(manifest.map((e) => e.path));
  for (const p of tree.keys()) if (!proven.has(p)) problems.push(`${p} is in the commit but was not proven`);
  if (!problems.length) return null;
  return `${problems.slice(0, 3).join('; ')}${problems.length > 3 ? `; and ${problems.length - 3} more` : ''}`;
}
