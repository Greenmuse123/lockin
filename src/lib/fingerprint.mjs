// What a proof covers, and whether a commit holds exactly that.
//
// `prove` walks the real tree (git-ignored build output included) into a MANIFEST: every file's content
// hash, executable bit, and git blob id; every symlink's target; every submodule's commit, with the files
// inside it. Each file is read ONCE: its content hash and its blob ids come from the same bytes. The
// manifest is stored next to the proof. At 06-ship the named commit is compared against that stored
// manifest using git objects only, so nothing in the working tree is read twice.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LockinError, sha256 } from './core.mjs';

// Repository administration entries are never content: `.git` is a folder, or a file in linked worktrees
// and submodules. `factory/runs/` holds the evidence itself.
export const DEFAULT_EXCLUDE = ['node_modules/', 'factory/runs/'];

// Executable bits come from the file system wherever it has them (not Windows); otherwise from git's index.
export const _fs = { modes: process.platform !== 'win32' };

/**
 * Exclude entries: "dir/" excludes a folder (and a submodule) at that path, anything else exactly one
 * non-folder path (".env"). The same rule applies when proving and when comparing a commit.
 */
export function isExcluded(rel, exclude, isDir) {
  for (const p of exclude) {
    if (p.endsWith('/')) {
      if ((isDir ? `${rel}/` : rel).startsWith(p)) return true;
    } else if (!isDir && rel === p) return true;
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

function gitBuf(cwd, args) {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 512 * 1024 * 1024 });
}
const git = (cwd, args) => gitBuf(cwd, args).toString();

const isRepo = (abs) => fs.existsSync(path.join(abs, '.git'));
const under = (repo, p) => (repo ? p.slice(repo.length + 1) : p);

/**
 * A link target read from the file system, as hex. POSIX keeps the bytes exactly; Windows reports "\"
 * where git stores "/", so only there (and only on this side) is it rewritten.
 */
function fsTargetHex(buf) {
  if (process.platform !== 'win32') return buf.toString('hex');
  return Buffer.from(buf.toString('utf8').replace(/\\/g, '/'), 'utf8').toString('hex');
}

/** Git's executable mode means the owner may execute (100755); group or other bits alone don't count. */
const ownerExec = (mode) => Boolean(mode & 0o100);

/**
 * Git's own binary test for automatic line-ending conversion (convert.c gather_stats/convert_is_binary):
 * a lone CR, a NUL, or too many non-printable bytes means git stores the bytes as they are.
 */
export function gitSeesBinary(bytes) {
  let lonecr = 0, nul = 0, printable = 0, nonprintable = 0;
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    if (c === 13) {
      if (bytes[i + 1] === 10) i++;
      else lonecr++;
      continue;
    }
    if (c === 10) continue;
    if (c === 127) nonprintable++;
    else if (c < 32) {
      if (c === 8 || c === 9 || c === 27 || c === 12) printable++;
      else { if (c === 0) nul++; nonprintable++; }
    } else printable++;
  }
  if (bytes.length && bytes[bytes.length - 1] === 26) nonprintable--; // a trailing EOF character doesn't count
  return lonecr > 0 || nul > 0 || (printable >> 7) < nonprintable;
}

/**
 * How `git add` treats CRLF for this path: 'text' (always converted: text, or eol without text),
 * 'auto' (converted unless git's binary test says otherwise: text=auto, core.autocrlf true/input),
 * or null (never: -text, binary, or no rule).
 */
function lineEndingRules(cwd, paths) {
  let autocrlf = 'false';
  try { autocrlf = git(cwd, ['config', 'core.autocrlf']).trim().toLowerCase(); } catch { /* unset */ }
  const attrs = new Map();
  if (paths.length) {
    const out = execFileSync('git', ['check-attr', '-z', '--stdin', 'text', 'eol'], {
      cwd, input: `${paths.join('\0')}\0`, stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: 512 * 1024 * 1024,
    }).toString().split('\0');
    for (let i = 0; i + 2 < out.length; i += 3) {
      const a = attrs.get(out[i]) || {};
      a[out[i + 1]] = out[i + 2];
      attrs.set(out[i], a);
    }
  }
  return (p) => {
    const a = attrs.get(p) || {};
    if (a.text === 'unset') return null; // -text, binary: stored exactly as is
    if (a.text === 'set') return 'text';
    if (a.text === 'auto') return 'auto';
    if (a.eol && a.eol !== 'unspecified') return 'text'; // eol without text implies text
    return autocrlf === 'true' || autocrlf === 'input' ? 'auto' : null;
  };
}

function objectFormat(cwd) {
  try {
    return git(cwd, ['rev-parse', '--show-object-format']).trim() === 'sha256' ? 'sha256' : 'sha1';
  } catch {
    return 'sha1';
  }
}

function blobId(bytes, format) {
  return crypto.createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

/**
 * The blob id of these bytes with every CRLF turned into LF (what git's conversion stores), hashed in
 * pieces straight from the buffer: no string copy, so any file size works.
 */
function blobIdLf(bytes, format) {
  const cuts = [];
  for (let i = bytes.indexOf(13); i !== -1; i = bytes.indexOf(13, i + 1)) if (bytes[i + 1] === 10) cuts.push(i);
  const h = crypto.createHash(format).update(`blob ${bytes.length - cuts.length}\0`);
  let from = 0;
  for (const c of cuts) {
    h.update(bytes.subarray(from, c));
    from = c + 1; // drop the CR, keep the LF
  }
  return h.update(bytes.subarray(from)).digest('hex');
}

/** What git has staged per path: mode and blob id. */
function indexEntries(cwd) {
  const entries = new Map();
  for (const rec of git(cwd, ['ls-files', '-s', '-z']).split('\0').filter(Boolean)) {
    const tab = rec.indexOf('\t');
    const [mode, id] = rec.slice(0, tab).split(' ');
    entries.set(rec.slice(tab + 1), { mode, id });
  }
  return entries;
}

/** Staged paths whose blob contains a CR (git keeps CRLF for them). One `git grep` over the index. */
function stagedPathsWithCr(cwd) {
  try {
    return new Set(gitBuf(cwd, ['grep', '--cached', '-l', '-z', '--no-color', '-F', '-e', '\r']).toString().split('\0').filter(Boolean));
  } catch (e) {
    if (e.status === 1) return new Set(); // no matches
    throw new LockinError(`cannot read the git index in ${cwd} (${e.message})`, 'E_FINGERPRINT');
  }
}

/**
 * Every entry the proof covers. Each entry names its owning repository (`repo`: '' for the top level,
 * or a submodule's path). With `gitIds`, files also get the blob ids their repository could store for
 * exactly these bytes: `gitId` (as is) and, for text with CRLF line endings, `gitIdLf` (git's line-ending
 * conversion). No other git filter is assumed to preserve the proven content.
 */
export function treeManifest(root, exclude = DEFAULT_EXCLUDE, { gitIds = false } = {}) {
  const all = [...new Set([...DEFAULT_EXCLUDE, ...exclude])];
  const out = [];
  const autoBinary = new Map(); // entry -> git's binary verdict for its bytes (CRLF files only)
  const formats = new Map(); // repo -> object format, or null outside git
  const formatOf = (repo) => {
    if (!formats.has(repo)) formats.set(repo, isRepo(path.join(root, repo)) ? objectFormat(path.join(root, repo)) : null);
    return formats.get(repo);
  };
  const visit = (dir, repo) => {
    for (const ent of readDir(path.join(root, dir))) {
      const rel = dir ? `${dir}/${ent.name}` : ent.name;
      if (ent.name === '.git' && dir === repo) continue; // a repository's own administration, file or folder
      const abs = path.join(root, rel);
      if (isExcluded(rel, all, ent.isDirectory() && !ent.isSymbolicLink())) continue;
      if (ent.isSymbolicLink()) {
        // Hash the link itself, never follow it (no loops, no reads outside the repo).
        out.push({ path: rel, repo, kind: 'link', target: fsTargetHex(fs.readlinkSync(abs, { encoding: 'buffer' })) });
      } else if (ent.isDirectory()) {
        if (isRepo(abs)) {
          let head;
          try { head = git(abs, ['rev-parse', 'HEAD']).trim(); } catch { head = 'none'; }
          out.push({ path: rel, repo, kind: 'submodule', head });
          visit(rel, rel);
        } else visit(rel, repo);
      } else if (ent.isFile()) {
        // Every hash of this file comes from this one buffer, which is dropped before the next file.
        const bytes = fs.readFileSync(abs);
        const e = { path: rel, repo, kind: 'file', exec: false, sha: sha256(bytes) };
        if (_fs.modes) e.exec = ownerExec(fs.statSync(abs).mode);
        const format = gitIds ? formatOf(repo) : null;
        if (format) {
          e.gitId = blobId(bytes, format);
          if (bytes.includes('\r\n')) {
            e.gitIdLf = blobIdLf(bytes, format);
            autoBinary.set(e, gitSeesBinary(bytes)); // decided from these same bytes, kept out of the manifest
          }
        }
        out.push(e);
      }
    }
  };
  visit('', '');

  for (const repo of new Set(out.map((e) => e.repo))) {
    const cwd = path.join(root, repo);
    const files = out.filter((e) => e.repo === repo && e.kind === 'file');
    if (!isRepo(cwd) || !files.length) continue;
    const withLf = files.filter((e) => e.gitIdLf);
    const index = _fs.modes ? null : indexEntries(cwd);
    const staged = (e) => index.get(under(repo, e.path));
    if (!_fs.modes) for (const e of files) e.exec = (staged(e) || {}).mode === '100755';
    // The LF blob id is acceptable only where git itself would convert these bytes (convert.c,
    // crlf_to_git): never for -text; under automatic detection only if git would not call them binary
    // (a lone CR, a NUL, ...) and the blob already staged for the path has no CR (git then keeps CRLF).
    if (withLf.length) {
      const rule = lineEndingRules(cwd, withLf.map((e) => under(repo, e.path)));
      const crInIndex = withLf.some((e) => rule(under(repo, e.path)) === 'auto') ? stagedPathsWithCr(cwd) : new Set();
      for (const e of withLf) {
        const r = rule(under(repo, e.path));
        if (!r || (r === 'auto' && (autoBinary.get(e) || crInIndex.has(under(repo, e.path))))) delete e.gitIdLf;
      }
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
    for (const [p, t] of [...tree]) if (isExcluded(repo ? `${repo}/${p}` : p, all, t.type === 'commit')) tree.delete(p);
    const mine = entries.filter((e) => e.repo === repo);
    for (const e of mine) {
      const t = tree.get(under(repo, e.path));
      if (e.kind === 'file') {
        if (!t) problems.push(`${e.path} was proven but is not in the commit`);
        else if (t.type !== 'blob' || t.mode === '120000') problems.push(`${e.path} is not a regular file in the commit`);
        else if (t.id !== e.gitId && t.id !== e.gitIdLf) problems.push(`${e.path} differs from the commit (other content, or a git filter that changes it)`);
        else if ((t.mode === '100755') !== e.exec) problems.push(`${e.path} has a different executable bit in the commit`);
      } else if (e.kind === 'link') {
        if (!t || t.mode !== '120000') problems.push(`${e.path} (symlink) is not a symlink in the commit`);
        else if (gitBuf(cwd, ['cat-file', 'blob', t.id]).toString('hex') !== e.target) problems.push(`${e.path} points somewhere else in the commit`);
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
