// What a proof covers, and whether a commit holds exactly that.
//
// `prove` walks the real tree (git-ignored build output included) into a MANIFEST: every file's content
// hash, executable bit, and git blob id; every symlink's target; every submodule's commit, with the files
// inside it. The manifest is stored next to the proof. At 06-ship the named commit is compared against
// that stored manifest using git objects only, so nothing in the working tree is read twice.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { LockinError, sha256 } from './core.mjs';

// Repository administration entries are never content: `.git` is a folder, or a file in linked worktrees
// and submodules. `factory/runs/` holds the evidence itself.
export const DEFAULT_EXCLUDE = ['node_modules/', 'factory/runs/'];

// Executable bits come from the file system only where it has them; otherwise from git's index.
export const _fs = { modes: process.platform !== 'win32' };

/** Exclude entries: "dir/" excludes a folder prefix, anything else one exact path (".env"). */
export function isExcluded(rel, exclude, isDir) {
  for (const p of exclude) {
    if (p.endsWith('/')) {
      if ((isDir ? `${rel}/` : rel).startsWith(p)) return true;
    } else if (rel === p) return true;
  }
  return false;
}

function readDir(abs) {
  try {
    return fs.readdirSync(abs, { withFileTypes: true });
  } catch (e) {
    // A subtree we cannot read must not silently vanish from the proof.
    throw new LockinError(`cannot read ${abs} while fingerprinting (${e.code || e.message}); the proof would be incomplete`, 'E_FINGERPRINT');
  }
}

function git(cwd, args, input) {
  return execFileSync('git', args, {
    cwd, input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'], maxBuffer: 512 * 1024 * 1024,
  }).toString();
}

const isRepo = (abs) => fs.existsSync(path.join(abs, '.git'));
const under = (repo, p) => (repo ? p.slice(repo.length + 1) : p);
const normTarget = (t) => (process.platform === 'win32' ? t.replace(/\\/g, '/') : t); // keep POSIX bytes as-is

function fileModeTrusted(cwd) {
  if (!_fs.modes) return false;
  try {
    return git(cwd, ['config', '--bool', 'core.fileMode']).trim() !== 'false';
  } catch {
    return true;
  }
}

/** Modes git has staged, for platforms where the file system cannot say. */
function indexModes(cwd) {
  const modes = new Map();
  for (const rec of git(cwd, ['ls-files', '-s', '-z']).split('\0').filter(Boolean)) {
    const tab = rec.indexOf('\t');
    modes.set(rec.slice(tab + 1), rec.slice(0, tab).split(' ')[0]);
  }
  return modes;
}

/**
 * Every entry the proof covers. Each entry names its owning repository (`repo`: '' for the top level,
 * or a submodule's path). With `gitIds`, files also get the blob id their own repository would store.
 */
export function treeManifest(root, exclude = DEFAULT_EXCLUDE, { gitIds = false } = {}) {
  const all = [...new Set([...DEFAULT_EXCLUDE, ...exclude])];
  const out = [];
  const visit = (dir, repo) => {
    for (const ent of readDir(path.join(root, dir))) {
      const rel = dir ? `${dir}/${ent.name}` : ent.name;
      if (ent.name === '.git' && dir === repo) continue; // a repository's own administration, file or folder
      const abs = path.join(root, rel);
      if (isExcluded(rel, all, ent.isDirectory() && !ent.isSymbolicLink())) continue;
      if (ent.isSymbolicLink()) {
        // Hash the link itself, never follow it (no loops, no reads outside the repo).
        out.push({ path: rel, repo, kind: 'link', target: normTarget(fs.readlinkSync(abs)) });
      } else if (ent.isDirectory()) {
        if (isRepo(abs)) {
          let head;
          try { head = git(abs, ['rev-parse', 'HEAD']).trim(); } catch { head = 'none'; }
          out.push({ path: rel, repo, kind: 'submodule', head });
          visit(rel, rel);
        } else visit(rel, repo);
      } else if (ent.isFile()) {
        out.push({ path: rel, repo, kind: 'file', exec: false, sha: sha256(fs.readFileSync(abs)) });
      }
    }
  };
  visit('', '');

  for (const repo of new Set(out.map((e) => e.repo))) {
    const cwd = path.join(root, repo);
    const files = out.filter((e) => e.repo === repo && e.kind === 'file');
    if (!isRepo(cwd)) {
      for (const e of files) e.exec = _fs.modes && Boolean(fs.statSync(path.join(root, e.path)).mode & 0o111);
      continue;
    }
    if (fileModeTrusted(cwd)) {
      for (const e of files) e.exec = Boolean(fs.statSync(path.join(root, e.path)).mode & 0o111);
    } else {
      const modes = indexModes(cwd);
      for (const e of files) e.exec = modes.get(under(repo, e.path)) === '100755';
    }
    if (gitIds && files.length) {
      const bad = files.find((e) => /[\r\n]/.test(e.path));
      if (bad) throw new LockinError(`unsupported file name (contains a line break): ${JSON.stringify(bad.path)}`, 'E_FINGERPRINT');
      // git applies its own clean filters (line endings) here, exactly as `git add` would.
      const ids = git(cwd, ['hash-object', '--stdin-paths'], files.map((e) => under(repo, e.path)).join('\n') + '\n').trim().split('\n');
      files.forEach((e, i) => { e.gitId = ids[i]; });
    }
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function line(e) {
  if (e.kind === 'link') return `${e.path}\0link:${e.target}`;
  if (e.kind === 'submodule') return `${e.path}\0submodule:${e.head}`;
  return `${e.path}\0${e.exec ? 'x:' : ''}${e.sha}`;
}

export function manifestHash(entries) {
  return sha256(entries.map(line).join('\n'));
}

export function treeFingerprint(root, exclude = DEFAULT_EXCLUDE, opts = {}) {
  const entries = treeManifest(root, exclude, opts);
  return { hash: manifestHash(entries), files: entries.length, entries };
}

// ---------- commit comparison (06-ship) ----------

function lsTree(cwd, commit) {
  const tree = new Map();
  for (const rec of git(cwd, ['ls-tree', '-r', '-z', '--full-tree', commit]).split('\0').filter(Boolean)) {
    const tab = rec.indexOf('\t'); // the path may itself contain tabs
    const [mode, type, id] = rec.slice(0, tab).split(' ');
    tree.set(rec.slice(tab + 1), { mode, type, id });
  }
  return tree;
}

/**
 * Why commit `sha` is not exactly the stored proof manifest, or null when it is. Reads only git objects,
 * and recurses into each submodule at the commit the parent pins.
 */
export function commitDrift(root, sha, entries, exclude = DEFAULT_EXCLUDE) {
  const all = [...new Set([...DEFAULT_EXCLUDE, ...exclude])];
  if (entries.some((e) => e.kind === 'file' && !e.gitId)) return 'the proof was taken outside a git repository; prove again inside it';
  const problems = [];
  const compare = (repo, commit) => {
    const cwd = path.join(root, repo);
    let tree;
    try {
      tree = lsTree(cwd, commit);
    } catch {
      problems.push(`${repo || 'the repository'} has no commit ${commit.slice(0, 12)}`);
      return;
    }
    for (const p of [...tree.keys()]) if (isExcluded(repo ? `${repo}/${p}` : p, all, false)) tree.delete(p);
    const mine = entries.filter((e) => e.repo === repo);
    for (const e of mine) {
      const t = tree.get(under(repo, e.path));
      if (e.kind === 'file') {
        if (!t) problems.push(`${e.path} was proven but is not in the commit`);
        else if (t.type !== 'blob' || t.mode === '120000') problems.push(`${e.path} is not a regular file in the commit`);
        else if (t.id !== e.gitId) problems.push(`${e.path} differs from the commit`);
        else if ((t.mode === '100755') !== e.exec) problems.push(`${e.path} has a different executable bit in the commit`);
      } else if (e.kind === 'link') {
        if (!t || t.mode !== '120000') problems.push(`${e.path} (symlink) is not a symlink in the commit`);
        else if (normTarget(git(cwd, ['cat-file', 'blob', t.id])) !== e.target) problems.push(`${e.path} points somewhere else in the commit`);
      } else if (e.kind === 'submodule') {
        if (!t || t.type !== 'commit') problems.push(`${e.path} (submodule) is not a submodule in the commit`);
        else if (t.id !== e.head) problems.push(`${e.path} is at ${e.head.slice(0, 12)} but the commit pins ${t.id.slice(0, 12)}`);
        else compare(e.path, e.head); // the files the proof saw inside it must be that commit's files
      }
    }
    const proven = new Set(mine.map((e) => under(repo, e.path)));
    for (const p of tree.keys()) if (!proven.has(p)) problems.push(`${repo ? `${repo}/` : ''}${p} is in the commit but was not proven`);
  };
  compare('', sha);
  if (!problems.length) return null;
  return `${problems.slice(0, 3).join('; ')}${problems.length > 3 ? `; and ${problems.length - 3} more` : ''}`;
}
