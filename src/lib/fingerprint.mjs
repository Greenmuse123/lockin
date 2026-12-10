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
import os from 'node:os';
import path from 'node:path';
import { LockinError, sha256 } from './core.mjs';

// Repository administration entries are never content: `.git` is a folder, or a file in linked worktrees
// and submodules. `factory/runs/` holds the evidence itself.
export const DEFAULT_EXCLUDE = ['node_modules/', 'factory/runs/'];

// Executable bits come from the file system wherever it has them (not Windows); otherwise from git's index.
export const _fs = { modes: process.platform !== 'win32' };

// One path segment against a pattern whose stars match any run of characters (never a slash): the greedy
// two-pointer wildcard walk, O(pattern * name), with no regex backtracking for crafted patterns to exploit.
function segMatch(pat, name) {
  let i = 0, j = 0, star = -1, mark = 0;
  while (j < name.length) {
    if (i < pat.length && pat[i] === '*') { star = i++; mark = j; }
    else if (i < pat.length && pat[i] === name[j]) { i++; j++; }
    else if (star >= 0) { i = star + 1; j = ++mark; }
    else return false;
  }
  while (i < pat.length && pat[i] === '*') i++;
  return i === pat.length;
}

// Pattern segments against path segments: a segment that is exactly two stars takes any number of whole
// segments (at least one when it is the last pattern segment). Memoized, so O(pattern * path) segment tests.
function segsMatch(pat, ss) {
  const ps = pat.filter((x, i) => !(x === '**' && pat[i - 1] === '**')); // a run of them matches as one
  const memo = new Map();
  const go = (i, j) => {
    const key = i * (ss.length + 1) + j;
    if (memo.has(key)) return memo.get(key);
    let r;
    if (i === ps.length) r = j === ss.length;
    else if (ps[i] === '**') r = i === ps.length - 1 ? j < ss.length : go(i + 1, j) || (j < ss.length && go(i, j + 1));
    else r = j < ss.length && segMatch(ps[i], ss[j]) && go(i + 1, j + 1);
    memo.set(key, r);
    return r;
  };
  return go(0, 0);
}

/**
 * Whether a glob (from `fingerprintExcludeGlobs`) matches. A star matches inside one path segment; a segment
 * that is exactly two stars matches any number of whole folders; every other character is literal. A folder
 * glob (trailing slash) matches whole leading segments, so it never excludes a file that merely starts with
 * the same text. `validateConfig` refuses a glob whose last segment is the double star, which would match
 * everything.
 */
function globMatches(glob, rel, isDir) {
  const parts = rel.split('/');
  if (!glob.endsWith('/')) return !isDir && segsMatch(glob.split('/'), parts);
  const segs = glob.slice(0, -1).split('/');
  for (let k = 1; k <= (isDir ? parts.length : parts.length - 1); k++) if (segsMatch(segs, parts.slice(0, k))) return true;
  return false;
}

/**
 * Exclude entries: "dir/" excludes a folder (and a submodule) at that path, any other string exactly one
 * non-folder path (".env"), with no wildcards: a star in a string entry is literal. An object `{ glob }`
 * (built by `loadConfig` from `fingerprintExcludeGlobs`) is a glob, folder or file by the same trailing
 * slash rule. The same rule applies when proving and when comparing a commit.
 */
export function isExcluded(rel, exclude, isDir) {
  for (const p of exclude) {
    if (typeof p === 'object') {
      if (globMatches(p.glob, rel, isDir)) return true;
    } else if (p.endsWith('/')) {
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

// Replacement refs (`git replace`) would let a local ref stand in for a commit's real objects: never honored.
const gitEnv = (extra) => ({ ...process.env, GIT_NO_REPLACE_OBJECTS: '1', ...extra });

function gitBuf(cwd, args) {
  return execFileSync('git', args, { cwd, env: gitEnv(), stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 512 * 1024 * 1024 });
}
const git = (cwd, args) => gitBuf(cwd, args).toString();

/** The canonical Git LFS pointer (spec v1, no extensions) git-lfs writes for content of this sha256 and size. */
// Anything git-lfs's decoder might read as a pointer (CRLF, no final newline, extensions, padding, old
// spec URLs): proving such text where a checkout would hydrate it means the proof never saw the real file.
// git-lfs reads at most the first 1024 bytes and accepts leading whitespace and older spec URLs, so any of
// those names in that prefix counts (false alarms only cost a rejected ship on pointer-like text).
const LFS_POINTER_TEXT = /(git-lfs|hawser)\.github\.com\/spec\/|git-media\.io\/v\//;

export function lfsPointer(sha, size) {
  return Buffer.from(`version https://git-lfs.github.com/spec/v1\noid sha256:${sha}\nsize ${size}\n`);
}

// The attributes that change what a checkout writes for a Git LFS path.
const CHECKED = ['filter', 'text', 'ident', 'working-tree-encoding'];
const OFF = new Set(['unset', 'unspecified']);
const MAX_ATTR_LINE = 2000; // git 2.40+ skips lines of 2048 bytes and more; older git reads them

// The token filter=lfs as git would read it: after a blank or a closing quote, ending at a blank.
const SETS_LFS = /(?:^|[ \t\r\n\0"])filter=lfs(?![^ \t\r\n\0])/; // NUL ends what git reads, so it ends a token too

/**
 * The attributes commit `commit` alone gives each of `paths`, as git itself resolves them: `git check-attr
 * --source` reads that commit's own .gitattributes blobs, in a scratch bare repository that borrows this
 * repository's objects, with HOME and every GIT_ setting of this process left out. So no local
 * (info/attributes), user or system attribute file and no local configuration takes part, and replacement
 * refs are off. `ignoreCase` as a core.ignoreCase checkout matches. Map path -> { attr: value }, or null
 * when git can't answer (a git older than 2.40, an object missing from a partial clone, anything else).
 */
function commitAttrs(cwd, commit, paths, ignoreCase, format, blobs) {
  let scratch;
  try {
    const objects = path.resolve(cwd, git(cwd, ['rev-parse', '--git-path', 'objects']).trim());
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lockin-attr-'));
    // Windows reads environment names without case: drop git_* spellings too, but keep the object stores
    // this process reads from (alternates), so git sees every blob lockin read.
    const alternates = Object.entries(process.env).find(([k]) => k.toUpperCase() === 'GIT_ALTERNATE_OBJECT_DIRECTORIES')?.[1];
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
    if (alternates) env.GIT_ALTERNATE_OBJECT_DIRECTORIES = alternates;
    Object.assign(env, { HOME: scratch, USERPROFILE: scratch, XDG_CONFIG_HOME: scratch, GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_NO_REPLACE_OBJECTS: '1' });
    const repo = path.join(scratch, 'r.git');
    execFileSync('git', ['init', '-q', '--bare', '--template=', `--object-format=${format}`, repo], { env, stdio: 'pipe' });
    const scoped = { ...env, GIT_DIR: repo, GIT_OBJECT_DIRECTORY: objects };
    // An attributes blob git can't read would count as absent: every one must be there first.
    const have = execFileSync('git', ['cat-file', '--batch-check=%(objecttype)'], { cwd, env: scoped, input: blobs.map((b) => `${b}\n`).join(''), stdio: ['pipe', 'pipe', 'pipe'] }).toString().split('\n').filter(Boolean);
    if (have.length !== blobs.length || have.some((t) => t !== 'blob')) return null;
    const out = execFileSync('git', ['-c', `core.ignoreCase=${ignoreCase}`, 'check-attr', '--source', commit, '-z', '--stdin', ...CHECKED], {
      cwd,
      env: scoped,
      input: paths.map((p) => `${p}\0`).join(''),
      maxBuffer: 1 << 30,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).toString('utf8');
    const res = new Map(paths.map((p) => [p, {}]));
    const f = out.split('\0');
    for (let i = 0; i + 2 < f.length; i += 3) if (res.has(f[i])) res.get(f[i])[f[i + 1]] = f[i + 2];
    return paths.every((p) => CHECKED.every((a) => a in res.get(p))) ? res : null;
  } catch {
    return null;
  } finally {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  }
}

// What each rule line of an attributes file assigns, as text: the part after the pattern, and a macro's
// name with its attributes. A quoted pattern ends at its closing quote when git accepts every escape in
// it; otherwise git falls back to splitting at the first blank, so the line is kept whole. Comments and blank lines assign nothing.
// The part of an attributes file git reads: after a UTF-8 byte-order mark, up to the first NUL.
const readText = (s) => s.replace(/^\xef\xbb\xbf/, '').split('\0')[0];

function attrParts(s) {
  return readText(s).split('\n').map((l) => l.replace(/^[ \t\r]+/, '')).filter((l) => l && !l.startsWith('#')).map((l) => {
    if (l.startsWith('[attr]')) return l.slice(6);
    if (l.startsWith('"')) {
      const q = /^"(?:[^"\\]|\\(?:[\\"abfnrtv]|[0-3][0-7]{2}))*"/.exec(l);
      return q ? l.slice(q[0].length) : l;
    }
    const blank = l.search(/[ \t\r]/);
    return blank < 0 ? '' : l.slice(blank);
  });
}

/**
 * Which of `paths` some checkout could write to the same file as another of them: names that differ only
 * in case, or any folder along them that does. Unicode equivalence and short (8.3) names are not
 * modelled, so a set with any non-ASCII name, a component with a tilde and a digit, or a component ending
 * in a period or a space (dropped by Windows and VFAT) counts as all aliased.
 */
function mayAlias(paths) {
  if (paths.some((k) => /[^\x00-\x7f]|~[0-9]|[. ](?:\/|$)/.test(k))) return () => true;
  const spellings = new Map();
  for (const k of paths) {
    const parts = k.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const pre = parts.slice(0, i).join('/');
      if (!spellings.has(pre.toLowerCase())) spellings.set(pre.toLowerCase(), new Set());
      spellings.get(pre.toLowerCase()).add(pre);
    }
  }
  return (path) => { const parts = path.split('/'); for (let i = 1; i <= parts.length; i++) if (spellings.get(parts.slice(0, i).join('/').toLowerCase()).size > 1) return true; return false; };
}

/**
 * Whether commit `commit` alone makes each path a Git LFS file that a fresh checkout hydrates: 'lfs', 'not',
 * or 'unknown'. git resolves the commit's attributes (commitAttrs), with and without case, and both readings
 * must agree. 'lfs' needs filter=lfs with text unset (the rule `git lfs track` writes, or the binary macro)
 * and neither ident nor working-tree-encoding. 'unknown' (never LFS): git can't answer; an attributes file
 * assigns a literal value spelled like a state (`text=unset`), which check-attr prints the same way; or,
 * for paths that would otherwise be LFS, a `.lfsconfig` that sets anything but a plain endpoint or that the
 * attributes would transform, a file name another path may alias, or an attributes file under another
 * spelling (`.GitAttributes`, or a folder whose name collides in case) that may apply on a case-insensitive
 * checkout, which git's own lookup in the commit never reads.
 */
function commitLfsState(cwd, commit, paths) {
  const tree = lsTree(cwd, commit).tree;
  const out = new Map();
  const text = (t) => { try { return gitBuf(cwd, ['cat-file', 'blob', t.id]).toString('latin1'); } catch { return null; } };
  const aliased = mayAlias([...tree.keys()]);
  const attrFiles = [...tree].filter(([k]) => k.slice(k.lastIndexOf('/') + 1).toLowerCase() === '.gitattributes').map(([k, t]) => [k, text(t)]);
  // Attributes files git's lookup in the commit skips but a case-insensitive checkout may read
  // (`.GitAttributes`, or one in a folder whose name collides in case with another): git may read such a
  // file from the working tree, as checkout wrote it (line by line past any NUL, possibly re-encoded), and
  // any rule in it may reach filter=lfs or a conversion. lockin does not model that: a non-empty one leaves
  // every path in its folder undecided, whatever else the commit says.
  const dirs = new Map();
  for (const k of tree.keys()) {
    const parts = k.split('/');
    for (let i = 1; i < parts.length; i++) {
      const d = parts.slice(0, i).join('/');
      if (!dirs.has(d.toLowerCase())) dirs.set(d.toLowerCase(), new Set());
      dirs.get(d.toLowerCase()).add(d);
    }
  }
  const variantDirs = [];
  const canonical = []; // the attributes files git's lookup in the commit reads; variants only touch their folder
  for (const [k, s] of attrFiles) {
    const dir = k.slice(0, -15);
    const variant = !k.endsWith('.gitattributes') || dir.split('/').some((_, i, a) => a[0] && dirs.get(a.slice(0, i + 1).join('/').toLowerCase())?.size > 1);
    if (!variant) { canonical.push([k, s]); continue; }
    if (s === '') continue; // empty: nothing to read
    variantDirs.push((dir.endsWith('/') ? dir.slice(0, -1) : dir).toLowerCase());
  }
  const within = (dirsList, p) => dirsList.some((d) => !d || p.toLowerCase().startsWith(`${d}/`));
  // Nothing can make a path LFS where no attributes file says lfs: the common case, decided without git.
  if (!canonical.some(([, s]) => s === null || attrParts(s).some((a) => SETS_LFS.test(a)))) { for (const p of paths) out.set(p, within(variantDirs, p) ? 'unknown' : 'not'); return out; }
  // check-attr prints `text=unset` (a value) exactly like `-text` (the state): spelled that way, undecided.
  // Only for the attributes lockin reads: a diff driver named `set` changes no checkout bytes.
  const stateSpelled = (tok) => { const i = tok.indexOf('='); return i >= 0 && CHECKED.includes(tok.slice(0, i).replace(/^[-!]/, '')) && ['set', 'unset', 'unspecified'].includes(tok.slice(i + 1)); };
  const ambiguous = canonical.some(([, s]) => s === null || attrParts(s).some((a) => a.split(/[ \t\r]+/).some(stateSpelled)));
  // `builtin_` names are rejected by newer git and ordinary attributes in older git, and lines near 2048
  // bytes are skipped only by git with the 2023 length limit: the same file reads two ways, nothing is decided.
  if (canonical.some(([, s]) => s === null || attrParts(s).some((a) => a.split(/[ \t\r]+/).some((tok) => tok.split('=')[0].replace(/^[-!]/, '').startsWith('builtin_'))) || readText(s).split('\n').some((l) => l.length >= MAX_ATTR_LINE && !/^[ \t\r]*#/.test(l)))) { for (const p of paths) out.set(p, 'unknown'); return out; }
  // git-lfs reads the root .lfsconfig, under any spelling: only a plain endpoint may be set.
  const lfsconfig = tree.get('.lfsconfig');
  let lfsconfigBad = [...tree.keys()].some((k) => k.toLowerCase() === '.lfsconfig' && k !== '.lfsconfig');
  if (lfsconfig) {
    const s = text(lfsconfig);
    lfsconfigBad ||= s === null || s.split(/\r?\n/).map((l) => l.trim())
      .some((l) => l && !/^[#;]/.test(l) && !/^\[lfs\]$/i.test(l) && !/^(url|pushurl)\s*=\s*[A-Za-z0-9:/._~%@+-]+$/i.test(l)); // plain values only: no quotes, escapes or continuations
  }
  const query = lfsconfig ? [...paths, '.lfsconfig'] : [...paths];
  const format = objectFormat(cwd);
  const blobs = [...tree].filter(([k]) => k === '.gitattributes' || k.endsWith('/.gitattributes')).map(([, t]) => t.id);
  const exact = commitAttrs(cwd, commit, query, false, format, blobs);
  const folded = exact && commitAttrs(cwd, commit, query, true, format, blobs);
  if (!exact || !folded) { for (const p of paths) out.set(p, 'unknown'); return out; }
  const classify = (a) => (a.filter !== 'lfs' ? 'not' : a.text === 'unset' && !ambiguous && OFF.has(a.ident) && OFF.has(a['working-tree-encoding']) ? 'lfs' : 'unknown');
  // A file the commit's attributes leave byte for byte: no filter driver, no conversion git-lfs would mind.
  const untouched = (a) => !ambiguous && OFF.has(a.filter) && OFF.has(a.ident) && OFF.has(a['working-tree-encoding']);
  if (lfsconfig && !(untouched(exact.get('.lfsconfig')) && untouched(folded.get('.lfsconfig')))) lfsconfigBad = true;
  for (const p of paths) {
    const e = classify(exact.get(p));
    const both = e === classify(folded.get(p)) ? e : 'unknown';
    if (within(variantDirs, p)) out.set(p, 'unknown');
    else if (both === 'not') out.set(p, 'not');
    else if (lfsconfigBad || aliased(p)) out.set(p, 'unknown');
    else out.set(p, both);
  }
  return out;
}

/**
 * For each item ({ path, id, sha, size }) whose blob id differs from the proven bytes: 'match' when commit
 * `commit` stores exactly the canonical Git LFS pointer to those bytes (its blob id is that pointer's id;
 * no object is read, so nothing local can stand in for it) AND the commit makes the path an LFS file a
 * checkout hydrates (commitLfsState); 'no-attr' when the pointer is right but the commit does not;
 * 'unknown' when lockin can't decide that exactly; otherwise null. Git LFS stores content by its sha256, so the pointer pins the proven bytes. An
 * empty file is never a pointer (git-lfs stores it as the empty blob), and a manifest from before sizes
 * were recorded never matches.
 */
export function lfsPointersMatch(cwd, commit, items, format = objectFormat(cwd)) {
  const result = items.map(() => null);
  const pointed = [];
  items.forEach((it, i) => {
    if (Number.isInteger(it.size) && it.size > 0 && /^[0-9a-f]{64}$/.test(it.sha || '') && blobId(lfsPointer(it.sha, it.size), format) === it.id) pointed.push([it, i]);
  });
  if (!pointed.length) return result;
  const attrs = commitLfsState(cwd, commit, pointed.map(([it]) => it.path));
  for (const [it, i] of pointed) {
    const a = attrs.get(it.path);
    result[i] = a === 'lfs' ? 'match' : a === 'unknown' ? 'unknown' : 'no-attr';
  }
  return result;
}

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
  const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' };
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
      e.size = bytes.length; // with `sha`, what a Git LFS pointer in the commit must name
      // An unhydrated LFS file? Also as git would store it with CRLF made LF (up to 2048 raw bytes fill 1024).
      const head = bytes.subarray(0, 2048).toString('latin1');
      if (LFS_POINTER_TEXT.test(head.slice(0, 1024)) || LFS_POINTER_TEXT.test(head.replace(/\r\n/g, '\n').slice(0, 1024))) e.pointer = true;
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
  const committed = []; // every path in the commit and its submodules, proven or excluded
  const lfsMatched = []; // entries accepted as Git LFS pointers, checked against `committed` at the end
  const unseen = []; // excluded submodules, whose own names lockin does not list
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
      for (const k of tree.keys()) committed.push(repo ? `${repo}/${k}` : k);
    } catch {
      problems.push(`${repo || 'the repository'} has no commit ${commit.slice(0, 12)}`);
      return;
    }
    for (const [p, t] of [...tree]) {
      if (!isExcluded(repo ? `${repo}/${p}` : p, all, t.type === 'commit')) continue;
      if (t.type === 'commit') unseen.push(repo ? `${repo}/${p}` : p); // its names are never listed
      tree.delete(p);
    }
    const mine = entries.filter((e) => e.repo === repo);
    const pending = []; // [entry, tree entry]: differs unless the commit holds a Git LFS pointer to these bytes
    const pointers = []; // [entry, tree entry] matched by blob id: fine unless the commit makes the path LFS
    for (const e of mine) {
      const t = tree.get(under(repo, e.path));
      if (e.kind === 'file') {
        if (!t) problems.push(`${e.path} was proven but is not in the commit`);
        else if (t.type !== 'blob' || t.mode === '120000') problems.push(`${e.path} is not a regular file in the commit`);
        else if (t.id !== e.gitId && t.id !== e.gitIdLf) pending.push([e, t]);
        else {
          pointers.push([e, t]); // judged below, against the commit's attributes
          if ((t.mode === '100755') !== e.exec) problems.push(`${e.path} has a different executable bit in the commit`);
        }
      } else if (e.kind === 'link') {
        if (!t || t.mode !== '120000') problems.push(`${e.path} (symlink) is not a symlink in the commit`);
        else if (gitBuf(cwd, ['cat-file', 'blob', t.id]).toString('hex') !== e.target) problems.push(`${e.path} points somewhere else in the commit`);
      } else if (e.kind === 'submodule') {
        if (!t || t.type !== 'commit') problems.push(`${e.path} (submodule) is not a submodule in the commit`);
        else if (t.id !== e.head) problems.push(`${e.path} is at ${e.head.slice(0, 12)} but the commit pins ${t.id.slice(0, 12)}`);
        else compare(e.path, e.head); // the files the proof saw inside it must be that commit's files
      }
    }
    if (pending.length) {
      const lfs = lfsPointersMatch(cwd, commit, pending.map(([e, t]) => ({ path: under(repo, e.path), id: t.id, sha: e.sha, size: e.size })));
      pending.forEach(([e, t], i) => {
        if (lfs[i] === 'match') lfsMatched.push(e);
        if (lfs[i] === 'no-attr') problems.push(`${e.path} is committed as a Git LFS pointer to the proven bytes, but the commit's own .gitattributes do not make it an LFS file (filter=lfs with -text), so a checkout leaves the pointer`);
        else if (lfs[i] === 'unknown') problems.push(`${e.path} is committed as a Git LFS pointer to the proven bytes, but lockin can't decide exactly what a checkout of that commit writes there (see docs/REFERENCE.md, Git LFS): use the plain rule git lfs track writes, or ship with a pull request URL`);
        else if (!lfs[i]) problems.push(`${e.path} differs from the commit (other content, or a git filter that changes it)`);
        else if ((t.mode === '100755') !== e.exec) problems.push(`${e.path} has a different executable bit in the commit`);
      });
    }
    if (pointers.length) {
      const state = commitLfsState(cwd, commit, pointers.map(([e]) => under(repo, e.path)));
      for (const [e, t] of pointers) {
        const st = state.get(under(repo, e.path));
        if (st === 'not') continue;
        if (t.id !== e.gitId) problems.push(`${e.path} matches the commit only after git's CRLF conversion, but the commit makes (or may make) it a Git LFS file, which a checkout writes without that conversion`);
        else if (e.pointer) problems.push(`${e.path} was proven as Git LFS pointer text, but a checkout of the commit would (or might) write the real file there: run git lfs pull, then prove again`);
        else if (e.size === undefined) problems.push(`${e.path} was proven by a lockin that did not record LFS details, and the commit makes it (or may make it) a Git LFS file: prove again`);
        else if (st === 'unknown') problems.push(`${e.path} matches the commit's blob, but lockin can't decide exactly what a checkout of that commit writes there, where a Git LFS rule may apply (see docs/REFERENCE.md, Git LFS): simplify the attributes, or ship with a pull request URL`);
        else lfsMatched.push(e); // LFS, and the commit holds these very bytes, which git-lfs passes through unchanged
      }
    }
    const proven = new Set(mine.map((e) => under(repo, e.path)));
    for (const p of tree.keys()) if (!proven.has(p)) problems.push(`${repo ? `${repo}/` : ''}${p} is in the commit but was not proven`);
  };
  if (!entries.some((e) => e.kind === 'file' || e.kind === 'link')) problems.push('the proof covers no files at all (fingerprintExclude or fingerprintExcludeGlobs excludes everything)');
  else compare('', sha);
  if (lfsMatched.length) {
    const aliased = mayAlias(committed);
    for (const e of lfsMatched) if (unseen.length) problems.push(`${e.path} is a Git LFS file in the commit, but the proof excludes submodule ${unseen[0]}, whose names lockin can't check for one that may be the same file: prove it, or ship with a pull request URL`);
    else if (aliased(e.path)) problems.push(`${e.path} is a Git LFS file in the commit, but another path in the commit or its submodules (proven or excluded) may be the same file on some checkouts: rename one`);
  }
  if (!problems.length) return null;
  return `${problems.slice(0, 3).join('; ')}${problems.length > 3 ? `; and ${problems.length - 3} more` : ''}`;
}
