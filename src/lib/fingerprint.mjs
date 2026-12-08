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

const utf8Name = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * A folder's entries, names read as bytes. A name that is not valid UTF-8 would decode to the same string
 * as another name (and the file opened would be that other one), so it stops the proof instead.
 */
function readDir(abs) {
  let ents;
  try {
    ents = fs.readdirSync(abs, { withFileTypes: true, encoding: 'buffer' });
  } catch (e) {
    // A subtree we cannot read must not silently vanish from the proof.
    throw new LockinError(`cannot read ${abs} while fingerprinting (${e.code || e.message}); the proof would be incomplete`, 'E_FINGERPRINT');
  }
  return ents.map((d) => {
    let name;
    try {
      name = utf8Name.decode(d.name);
    } catch {
      throw new LockinError(`a file name in ${abs} is not valid UTF-8 (bytes ${d.name.toString('hex')}); rename it so the proof can name it`, 'E_FINGERPRINT');
    }
    return { name, isDirectory: () => d.isDirectory(), isSymbolicLink: () => d.isSymbolicLink(), isFile: () => d.isFile() };
  });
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
  // Two passes with constant working memory: count the CRLFs (the blob header needs the length), then
  // hash the runs between them.
  let crlf = 0;
  for (let i = bytes.indexOf(13); i !== -1; i = bytes.indexOf(13, i + 1)) if (bytes[i + 1] === 10) crlf++;
  const h = crypto.createHash(format).update(`blob ${bytes.length - crlf}\0`);
  let from = 0;
  for (let i = bytes.indexOf(13); i !== -1; i = bytes.indexOf(13, i + 1)) {
    if (bytes[i + 1] !== 10) continue;
    h.update(bytes.subarray(from, i));
    from = i + 1; // drop the CR, keep the LF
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

/**
 * core.autocrlf as git reads it: `input`, or a boolean in any of git's spellings (true/yes/on/1,
 * false/no/off/0, empty). Parsed by git itself (`--type=bool`), so nothing is guessed.
 */
function autocrlfOf(cwd) {
  let raw;
  try { raw = git(cwd, ['config', 'core.autocrlf']).trim(); } catch { return false; } // unset
  if (raw.toLowerCase() === 'input') return 'input';
  try { return git(cwd, ['config', '--type=bool', 'core.autocrlf']).trim() === 'true'; } catch { return false; }
}

/** A boolean git setting, parsed by git; false when unset or not a boolean (such as `warn`). */
function boolConfig(cwd, key) {
  try { return git(cwd, ['config', '--type=bool', key]).trim() === 'true'; } catch { return false; }
}

/** Whether the bytes hold an LF that no CR precedes. */
function hasLoneLf(bytes) {
  for (let i = bytes.indexOf(10); i !== -1; i = bytes.indexOf(10, i + 1)) if (i === 0 || bytes[i - 1] !== 13) return true;
  return false;
}

/** For tests: when `record` is set, the path arguments of each git invocation, as passed to `exec`. */
export const _lineEndings = { record: false, queried: [], exec: execFileSync };

/** git with pathspecs read literally, however the caller's environment sets pathspec magic. */
function literalEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^GIT_(LITERAL|GLOB|NOGLOB|ICASE)_PATHSPECS$/i.test(k)) delete env[k];
  return env;
}

/**
 * git's own line-ending decision for each of these paths (`ls-files --eol`, run with literal pathspecs):
 *   attr/  the conversion the attributes ask for, as convert.c settles it (text, crlf, eol, `text=set`
 *          ignored as git ignores it): 'text', 'auto', null (-text), or undefined (no attribute);
 *   i/     whether the staged blob already has CRLF and is text, in which case automatic conversion keeps
 *          CRLF (convert.c has_crlf_in_index).
 * Paths are passed in batches bounded by count and command-line length (Windows caps a command line).
 */
function eolInfo(cwd, paths) {
  const info = new Map();
  const env = literalEnv();
  const LIMIT = 6000; // characters of path arguments per call, well under any platform's limit
  for (let i = 0; i < paths.length;) {
    const chunk = [];
    let len = 0;
    while (i < paths.length && chunk.length < 200 && (!chunk.length || len + paths[i].length + 3 <= LIMIT)) {
      chunk.push(paths[i]);
      len += paths[i].length + 3;
      i++;
    }
    let text;
    try {
      const argv = ['--literal-pathspecs', 'ls-files', '--eol', '-z', '-c', '-o', '--', ...chunk];
      if (_lineEndings.record) _lineEndings.queried.push(argv.slice(argv.indexOf('--') + 1)); // what git receives
      text = _lineEndings.exec('git', argv, {
        cwd, env, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024,
      }).toString();
    } catch (e) {
      throw new LockinError(`cannot ask git about line endings in ${cwd} (${e.message})`, 'E_FINGERPRINT');
    }
    for (const rec of text.split('\0').filter(Boolean)) {
      const tab = rec.indexOf('\t');
      const head = rec.slice(0, tab);
      const p = rec.slice(tab + 1);
      const idx = head.trim().split(/\s+/)[0];
      const attr = (head.match(/attr\/(.*)$/) || [, ''])[1].trim();
      const prev = info.get(p);
      info.set(p, {
        attr: attr === '' ? undefined : attr === '-text' ? null : attr.startsWith('text=auto') ? 'auto' : attr.startsWith('text') ? 'text' : undefined,
        keepsCrlf: (prev && prev.keepsCrlf) || idx === 'i/crlf' || idx === 'i/mixed',
        eol: /\beol=crlf\b/.test(attr) ? 'crlf' : /\beol=lf\b/.test(attr) ? 'lf' : undefined,
      });
    }
  }
  return info;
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
  const files = new Map(); // file entry -> its absolute path (kept out of the manifest)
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
        const e = { path: rel, repo, kind: 'file', exec: false };
        files.set(e, abs);
        out.push(e);
      } else {
        // A FIFO, socket or device has no content the proof can hash, and a commit cannot hold it: refused,
        // never silently left out.
        throw new LockinError(`${rel} is not a file, folder or link (a FIFO, socket or device), so the proof cannot cover it`, 'E_FINGERPRINT', 'remove it, or add it to fingerprintExclude in factory/config.json');
      }
    }
  };
  visit('', '');

  // Per repository: every file is read once, and its content hash and blob ids come from that one buffer.
  // Only files holding a CRLF can have a converted form; git is then asked how it treats those paths.
  for (const repo of new Set(out.map((e) => e.repo))) {
    const cwd = path.join(root, repo);
    const mine = out.filter((e) => e.repo === repo && e.kind === 'file');
    if (!mine.length) continue;
    const format = gitIds ? formatOf(repo) : null;
    const index = isRepo(cwd) && !_fs.modes ? indexEntries(cwd) : null;
    const withCrlf = []; // [entry, git's binary verdict for its bytes]
    for (const e of mine) {
      const abs = files.get(e);
      const bytes = fs.readFileSync(abs);
      e.sha = sha256(bytes);
      if (_fs.modes) e.exec = ownerExec(fs.statSync(abs).mode);
      else if (index) e.exec = (index.get(under(repo, e.path)) || {}).mode === '100755';
      if (!format) continue;
      e.gitId = blobId(bytes, format);
      if (bytes.includes('\r\n')) {
        e.gitIdLf = blobIdLf(bytes, format); // kept below only where git would convert these bytes
        withCrlf.push([e, gitSeesBinary(bytes), hasLoneLf(bytes)]);
      }
    }
    if (!withCrlf.length) continue;
    // convert.c crlf_to_git: attributes decide first (text: always; -text: never; text=auto: unless the
    // bytes look binary or the staged blob keeps CRLF); with no attribute, core.autocrlf true or input
    // means automatic detection, anything else means no conversion.
    const info = eolInfo(cwd, withCrlf.map(([e]) => under(repo, e.path)));
    const autocrlf = autocrlfOf(cwd);
    const safecrlf = boolConfig(cwd, 'core.safecrlf'); // `warn` and unset only warn; true refuses
    // core.eol unset or `native` means the platform's own ending (convert.c text_eol_is_crlf; git for
    // Windows is built with CRLF as native).
    const coreEol = (() => {
      let v = '';
      try { v = git(cwd, ['config', 'core.eol']).trim().toLowerCase(); } catch { /* unset */ }
      return v === 'crlf' || v === 'lf' ? v : v === '' || v === 'native' ? (process.platform === 'win32' ? 'crlf' : 'lf') : null;
    })();
    for (const [e, binary, loneLf] of withCrlf) {
      const i = info.get(under(repo, e.path));
      // A path git did not report on is not converted: no LF id rather than a guess.
      const rule = !i ? null : i.attr !== undefined ? i.attr : autocrlf ? 'auto' : null;
      if (!rule || (rule === 'auto' && (binary || i.keepsCrlf))) { delete e.gitIdLf; continue; }
      if (safecrlf) {
        // core.safecrlf=true: git refuses a conversion that checkout would not undo (convert.c
        // check_global_conv_flags_eol). Checking out LF loses every CRLF; checking out CRLF turns every
        // lone LF into CRLF. Where the checkout line ending can't be settled here, assume the refusal.
        const out = i.eol || (i.attr === undefined ? (autocrlf === true ? 'crlf' : 'lf')
          : autocrlf === true ? 'crlf' : autocrlf === 'input' ? 'lf' : coreEol);
        if (out !== 'crlf' || loneLf) delete e.gitIdLf;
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

/**
 * The commit's entries by path. Path names are decoded strictly: a name that is not valid UTF-8 would
 * decode to the same string as a different name, so it is reported (`undecodable`) instead of mapped.
 */
function lsTree(cwd, commit) {
  const tree = new Map();
  const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }); // ignoreBOM: keep a leading U+FEFF
  let undecodable = 0;
  const buf = gitBuf(cwd, ['ls-tree', '-r', '-z', '--full-tree', commit]);
  for (let at = 0; at < buf.length;) {
    let end = buf.indexOf(0, at);
    if (end === -1) end = buf.length;
    const rec = buf.subarray(at, end);
    at = end + 1;
    const tab = rec.indexOf(9); // the path may itself contain tabs; the first one ends the header
    const [mode, type, id] = rec.subarray(0, tab).toString('latin1').split(' ');
    let name;
    try {
      name = strict.decode(rec.subarray(tab + 1));
    } catch {
      undecodable++;
      continue;
    }
    tree.set(name, { mode, type, id });
  }
  return { tree, undecodable };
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
      const listed = lsTree(cwd, commit);
      if (listed.undecodable) {
        problems.push(`${repo || 'the repository'} commit ${commit.slice(0, 12)} has ${listed.undecodable} file name(s) that are not valid UTF-8, which can't be compared exactly (rename them, or ship with a pull request URL)`);
        return;
      }
      tree = listed.tree;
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
