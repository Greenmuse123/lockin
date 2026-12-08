// Core helpers: filesystem, hashing, markdown, and repo discovery. Zero dependencies.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const FACTORY_DIR = 'factory';

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function exists(p) {
  return fs.existsSync(p);
}

/** Read a text file with CRLF normalized to LF. Returns null when missing. */
export function readText(p) {
  if (!fs.existsSync(p)) return null;
  return fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
}

/** Read a Markdown file as written (no normalization: splitLines does that once). Null when missing. */
export function readMarkdown(p) {
  if (!fs.existsSync(p)) return null;
  return fs.readFileSync(p, 'utf8');
}

/** Read a text file raw and normalize its line endings once (see splitLines). Null when missing. */
export function readNormalized(p) {
  const raw = readMarkdown(p);
  return raw === null ? null : splitLines(raw).join('\n');
}

export function readJson(p) {
  const text = readText(p);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new LockinError(`invalid JSON in ${p}: ${err.message}`, 'E_JSON');
  }
}

export function writeText(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
}

export function writeJson(p, value) {
  writeText(p, JSON.stringify(value, null, 2) + '\n');
}

export class LockinError extends Error {
  constructor(message, code = 'E_LOCKIN', fix = null) {
    super(message);
    this.code = code;
    this.fix = fix;
  }
}

/** Walk up from `start` to the directory that holds factory/config.json. */
export function findRoot(start = process.cwd()) {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, FACTORY_DIR, 'config.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function requireRoot(start) {
  const root = findRoot(start);
  if (!root) {
    throw new LockinError('no factory found (looked for factory/config.json)', 'E_NO_FACTORY', 'run `lockin init` in your repo root');
  }
  return root;
}

const escapesText = (base, p) => {
  const back = path.relative(base, p);
  // Only a whole `..` component leaves: `..notes.md` is an ordinary name inside.
  return back === '..' || back.startsWith(`..${path.sep}`) || path.isAbsolute(back);
};

/** The kernel's canonical path (realpath.native); a name that is not UTF-8 cannot be compared as text. */
export function nativeReal(p, rel = p) {
  const b = fs.realpathSync.native(p, { encoding: 'buffer' });
  const s = b.toString();
  if (!Buffer.from(s).equals(b)) throw new LockinError(`path resolves through a name that is not valid UTF-8: ${rel}`, 'E_PATH');
  return s;
}

/**
 * Where the kernel takes `p`: the canonical path of its longest existing head, with the rest appended.
 * On POSIX `p` is used as spelled, so `..` after a link goes where open() goes. Null when a `..` follows a
 * component that is missing or not a folder: the kernel fails that lookup, so nothing is there to read.
 */
export function kernelPath(p, rel = p) {
  // A trailing `/` or `/.` asks for a folder: the lookup fails on a file, so the result must be a folder.
  const wantsDir = (process.platform === 'win32' ? /[\\/]\.?$/ : /\/\.?$/).test(p);
  const tail = [];
  let head = p;
  for (;;) {
    if (fs.existsSync(head)) {
      // `.` or `..` after a missing component fails in the kernel (path.join would quietly drop them).
      if (tail.includes('..') || tail.includes('.')) return null;
      const out = path.join(nativeReal(head, rel), ...tail.reverse());
      if (wantsDir && fs.existsSync(out) && !fs.statSync(out).isDirectory()) return null;
      return out;
    }
    const up = path.dirname(head);
    if (up === head) return path.join(head, ...tail.reverse());
    tail.push(path.basename(head));
    head = up;
  }
}

/** True when `dir` is `ancestor` or under it, by file identity (case-distinct folders on Windows differ). */
export function sameOrUnder(ancestor, dir) {
  if (escapesText(ancestor, dir)) return false;
  const id = (p) => { const s = fs.statSync(fs.realpathSync.native(p), { bigint: true }); return `${s.dev}:${s.ino}`; };
  const want = id(ancestor);
  let a = dir;
  // Text comparison may fold case (path.win32), so climb to the ancestor's depth and compare identities.
  while (a.length > ancestor.length && path.dirname(a) !== a) a = path.dirname(a);
  try { return id(a) === want; } catch { return false; }
}

/**
 * Resolve `rel` under `root` and refuse anything that escapes it. A POSIX `rel` with a `..` component is
 * resolved by the kernel (a link before `..` decides where it goes), and that resolved path is returned,
 * so the file checked is the file read.
 */
export function insideRoot(root, rel) {
  // `..`, a `.` component or a trailing `/` changes what the POSIX kernel looks up: resolve those its way.
  const win = process.platform === 'win32';
  // On POSIX a backslash is an ordinary filename character; only `/` separates components.
  const parts = String(rel).split(win ? /[\\/]/ : /\//);
  const posixDots = !win && (parts.includes('..') || parts.slice(1).includes('.') || String(rel).endsWith('/'));
  const spelled = path.isAbsolute(rel) ? rel : `${root}/${rel}`;
  const abs = posixDots ? kernelPath(spelled, rel) : path.resolve(root, rel);
  const realRoot = nativeReal(root, rel);
  if (abs === null) {
    // The kernel cannot resolve it (missing or non-folder before `..`): return the spelling as written, which
    // open() and exists() fail on too, so a required input is reported missing and an optional one omitted.
    if (escapesText(root, path.resolve(root, rel))) throw new LockinError(`path escapes the repo root: ${rel}`, 'E_PATH');
    // Only a lookup the kernel really fails may be returned unchecked; anything readable is refused.
    if (fs.existsSync(spelled)) throw new LockinError(`path could not be resolved inside the repo root: ${rel}`, 'E_PATH');
    return spelled;
  }
  if (escapesText(posixDots ? realRoot : root, abs)) throw new LockinError(`path escapes the repo root: ${rel}`, 'E_PATH');
  // Symlinks must not lead outside the repo either (their content could end up in a model prompt).
  // Check the nearest existing ancestor, so a not-yet-created file under a linked folder is caught too.
  let probe = abs;
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  if (!sameOrUnder(realRoot, nativeReal(probe, rel))) {
    throw new LockinError(`path resolves outside the repo root through a symlink: ${rel}`, 'E_PATH');
  }
  return abs;
}

/** Deterministic JSON: object keys sorted at every level. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function estimateTokens(text) {
  return Math.ceil(text.length / 4);
}

// ---------- markdown ----------

/** Parse a small YAML subset: `key: value`, `key: [a, b]`, and `key:` followed by `  - item` lines. */
export function parseFrontMatter(text) {
  const lines = splitLines(text); // a leading byte-order mark is dropped there
  if (lines[0] !== '---') return { data: {}, body: lines.join('\n') };
  const close = lines.indexOf('---', 1); // the closer is a whole line: "----" is not one
  if (close === -1) throw new LockinError('front matter has no closing "---"', 'E_FRONTMATTER');
  const block = lines.slice(1, close).join('\n');
  const body = lines.slice(close + 1).join('\n');
  const data = {};
  let listKey = null;
  for (const raw of block.split('\n')) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const item = raw.match(/^\s+-\s+(.*)$/);
    if (item && listKey) {
      data[listKey].push(scalar(item[1]));
      continue;
    }
    const kv = raw.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) throw new LockinError(`front matter line not understood: "${raw}"`, 'E_FRONTMATTER');
    const [, key, value] = kv;
    if (value === '') {
      data[key] = [];
      listKey = key;
    } else if (value.startsWith('[') && value.endsWith(']')) {
      data[key] = value.slice(1, -1).split(',').map((s) => s.trim()).filter(Boolean).map(scalar);
      listKey = null;
    } else {
      data[key] = scalar(value);
      listKey = null;
    }
  }
  return { data, body };
}

function scalar(v) {
  const s = v.trim().replace(/^["']|["']$/g, '');
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+$/.test(s)) return Number(s);
  return s;
}

/** Text under `## <name>` (case-insensitive) up to the next heading of level <= 2. null if absent. */
/**
 * The level-1 and level-2 headings of a markdown document, as CommonMark reads them: up to three leading
 * spaces, and never inside fenced code; Setext (underlined) headings too. Returns { level, name, line, end }:
 * line is the index of the heading's first line, end of its last (the underline of a Setext heading).
 */
export function headings(markdown) {
  const lines = splitLines(markdown);
  const fm = frontMatterEnd(lines, { loose: true });
  for (let i = 0; i < fm; i++) lines[i] = '';
  const delims = new Set(); // fence opener and closer lines
  const code = new Set(); // lines inside a fence
  const lazy = new Set(); // lazy continuation lines of a list item's paragraph
  const indented = new Set(); // lines of an indented code block (four or more columns past the container, no open paragraph)
  const out = [];
  let comment = false; // inside an HTML comment block, which ends on the line holding "-->"
  // list: the content columns of the (nested) list items the scan is in, outermost first. A non-blank
  // line leaves only the items it is indented less than. A fence remembers the column it is contained at
  // (base): its lines and closer are read from there, and a non-blank line indented less ends that item
  // and the fence with it, and is then read again in whatever items still contain it.
  const list = [];
  let fence = null; // { mark, base }
  let para = null; // the paragraph being read ({ start, base, text, quoted }), which an underline makes a Setext heading
  const lead = (s) => s.match(/^ */)[0].length;
  for (let i = 0; i < lines.length; i++) {
    if (comment) {
      if (lines[i].includes('-->')) comment = false;
      lines[i] = '';
      continue;
    }
    const line = expandTabs(lines[i]);
    const blank = /^[ \t]*$/.test(line); // Markdown's blank line: spaces and tabs only (U+00A0 is text)
    if (fence) {
      if (!blank && fence.base > 0 && lead(line) < fence.base) {
        fence = null;
      } else {
        const close = line.slice(fence.base).match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
        if (close && close[1][0] === fence.mark[0] && close[1].length >= fence.mark.length) { fence = null; delims.add(i); }
        else { lines[i] = ''; code.add(i); } // an example is not evidence (the fence lines themselves stay)
        continue;
      }
    }
    // A lazy line: no block start, and either less indented than the list item whose paragraph is open or
    // missing the quote marker of an open quoted paragraph, so it continues that paragraph (and keeps the
    // item). The restricted format refuses it (onlyOnce).
    const keep = list.filter((c) => c <= lead(line)); // the containers this line stays inside
    const rel = line.slice(keep.length ? keep[keep.length - 1] : 0).replace(/^ {0,3}/, ''); // Markdown spaces only
    const starts = !/^ /.test(rel) && (BLOCK_START.test(rel) || THEMATIC.test(rel));
    if (!blank && para && !starts && (para.quoted ? !/^[ \t]*>/.test(line) : para.base > 0 && lead(line) < para.base)) {
      lazy.add(i);
      continue;
    }
    if (!blank) while (list.length && lead(line) < list[list.length - 1]) list.pop();
    let base = blank || !list.length ? 0 : list[list.length - 1];
    let rest = line.slice(base);
    if (!blank && !para && /^ {4}/.test(rest)) { indented.add(i); continue; } // literal: never a paragraph line
    // An HTML comment block: the whole line it starts on through the line holding "-->" is hidden. Text
    // after "-->" on that line is part of the block, never a heading.
    if (/^ {0,3}<!--/.test(rest)) {
      comment = !rest.slice(rest.indexOf('<!--') + 4).includes('-->');
      lines[i] = '';
      para = null;
      continue;
    }
    // A Setext underline (= or -) ends the open paragraph as a heading. It is tested before list markers:
    // a lone "-" under a paragraph is an underline, never an empty list item. A quoted paragraph (and the
    // lazy lines that continue it) is never a heading: what follows it is a thematic break.
    const under = rest.match(/^ {0,3}(=+|-+)[ \t]*$/);
    if (under && para && para.base === base) { // a quoted paragraph has no base, so it never matches
      if (base === 0) out.push({ level: under[1][0] === '=' ? 1 : 2, name: para.text.join(' ').trim(), line: para.start, end: i });
      para = null;
      continue;
    }
    if (THEMATIC.test(rest)) { para = null; continue; } // a rule ("***", "* * *") is never a list item or paragraph text
    // List markers open (nested) items: "- ```sh" opens a fence inside one.
    let marked = false; // a list marker on this line starts a new item (its first line is never a continuation)
    for (let m; (m = rest.match(/^( {0,3})([-*+]|\d{1,9}[.)])( +|$)/)); ) {
      // In an open paragraph, an empty item or an ordered item not starting at 1 is a continuation line.
      if (!marked && para && !para.quoted && para.base === base && (/^[ \t]*$/.test(rest.slice(m[0].length)) || (/\d/.test(m[2]) && parseInt(m[2], 10) !== 1))) break;
      marked = true;
      // Content starts after 1-4 spaces of padding; with none, or five or more (indented code), after one.
      // A blank item (only spaces after the marker) also starts its content one column after the marker.
      const empty = /^[ \t]*$/.test(rest.slice(m[0].length)); // U+00A0 is content, not blank
      const w = m[1].length + m[2].length + (!empty && m[3].length >= 1 && m[3].length <= 4 ? m[3].length : 1);
      base += w;
      rest = rest.slice(w);
      list.push(base);
      if (empty || m[3].length >= 5) break;
    }
    if (marked) para = null; // a new item (a sibling too) starts without a paragraph
    if (/^ {0,3}>/.test(rest)) {
      // Inside a quote (also one opened on a list item's first line): a blank line ends its paragraph, and
      // four more columns are an indented code block unless they continue an open quoted paragraph at the
      // same or a greater depth (a deeper quote is a new container and starts fresh).
      const q = rest.match(/^(?: {0,3}> ?)+/)[0]; // every nested quote marker, each with its one space of padding
      const depth = (q.match(/>/g) || []).length;
      const inner = rest.slice(q.length);
      const cont = para && para.quoted && para.qbase === base && depth <= para.depth; // continues the open quoted paragraph
      const core = inner.replace(/^(?: {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$))+/, (mk) => (THEMATIC.test(inner) ? mk : '')); // its innermost block
      if (/^[ \t]*$/.test(inner) || /^ {0,3}#{1,6}(?:[ \t]|$)/.test(core) || FENCE_OPEN.test(core) || THEMATIC.test(core) || THEMATIC.test(inner)) para = null;
      else if (/^ {4}/.test(inner) && !cont) { indented.add(i); para = null; }
      else if (!cont) para = { quoted: true, depth, qbase: base }; // a lazy line keeps the paragraph's own depth
      continue;
    }
    if (marked && /^ {4}/.test(rest)) { indented.add(i); continue; } // "-     code": the item opens with code
    // A backtick opener has no backtick after it anywhere on the physical line (that is inline code).
    const open = rest.match(/^ {0,3}(`{3,}|~{3,})([\s\S]*)$/);
    if (open && (open[1][0] === '~' || !open[2].includes('`'))) {
      fence = { mark: open[1], base };
      delims.add(i);
      para = null;
      continue;
    }
    const h = lines[i].match(/^ {0,3}(#{1,2})(?:[ \t]+([\s\S]*?))?(?:[ \t]+#+)?[ \t]*$/);
    if (h && base === 0) { // a heading inside a list item is that item's, never a document section
      out.push({ level: h[1].length, name: (h[2] || '').trim(), line: i, end: i });
      para = null;
      continue;
    }
    if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(rest) || THEMATIC.test(rest)) { para = null; continue; } // any heading or rule ("- ***") ends a paragraph
    if (blank || (under && under[1] === '-')) para = null; // a lone "=" or "--" with nothing to underline is text
    else if (para && para.base === base) para.text.push(rest.trim());
    else para = { start: i, base, text: [rest.trim()] };
  }
  return { lines, list: out, delims, code, indented, lazy };
}

/** A line that starts a block (and so never lazily continues a paragraph): a list item, heading, quote or fence. */
/** A fence opener: three or more "~", or three or more backticks with no backtick later on the line. */
export const FENCE_OPEN = /^ {0,3}(?:~{3,}|`{3,}(?![^`]*`))/;

const BLOCK_START = /^(?:(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)|#{1,6}(?:[ \t]|$)|>|`{3,}(?![^`]*`)|~{3,})/;

/** Line endings normalized (CRLF and a bare CR are each one line break), the same for every reader. */
export function splitLines(markdown) {
  return String(markdown).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
}

/**
 * The number of lines a front-matter block takes at the top (0 if none): "---", then only "key: value",
 * indented, comment or blank (spaces and tabs) lines, then an exact "---". A lone "---" at the top is a
 * rule. With loose, any block closed by an exact "---" counts (used to keep metadata out of evidence).
 */
export function frontMatterEnd(lines, { loose = false } = {}) {
  if (lines[0] !== '---') return 0;
  const close = lines.indexOf('---', 1);
  if (close < 0) return 0;
  if (loose) return close + 1; // evidence never comes from anything a renderer could take for metadata
  let listKey = false; // a "key:" with nothing after it is open for "  - item" lines
  const yaml = (l) => {
    if (/^[ \t]*(?:#.*)?$/.test(l)) return true;
    const kv = l.match(/^[A-Za-z0-9_-]+:([ \t].*)?$/);
    if (kv) { listKey = /^[ \t]*$/.test(kv[1] || ''); return true; }
    return listKey && /^[ \t]+-[ \t]+\S.*$/.test(l);
  };
  return lines.slice(1, close).every(yaml) ? close + 1 : 0;
}

/** Markup a reader does not see in a name: link brackets and targets, emphasis and code marks. */
const TAG = /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^>]*)?\/?>/g;
const LINK_TARGET = /\]\((?:[^()\\]|\\.|\((?:[^()\\]|\\.)*\))*\)|\]\[[^\]]*\]/g;
const unmark = (s) => String(s).replace(/\\([!-/:-@[-`{-~])/g, '$1').replace(TAG, '').replace(LINK_TARGET, '').replace(/[*_`[\]]/g, '');
const MARKUP = /<[!/A-Za-z]|\]\(|\]\[|`/; // a tag or comment, a link, a code span

/**
 * A heading name read loosely, for counting duplicates (fail closed): markup dropped, spaces collapsed,
 * case ignored. A required section is looked up by its exact name instead (see section()).
 */
export function plainName(name) {
  return unmark(name).replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * True when a heading names the section: its visible text (tags, link targets and marks dropped) is the
 * section name, or it carries a tag, link or code span and mentions the name (fail closed where the visible
 * text needs a full parser). Parentheses alone are not markup.
 */
export function namesSection(heading, name) {
  const want = plainName(name);
  const loose = plainName(heading);
  return loose === want || (MARKUP.test(heading) && loose.includes(want));
}

/** A heading name read strictly, for finding a required section: only spaces and case are forgiven. */
const exactName = (name) => String(name).replace(/\s+/g, ' ').trim().toLowerCase();

/** A line with tabs expanded to 4-column stops (CommonMark reads structure that way). */
/**
 * The text of a list item that starts this line, as evidence: marker at 0-3 columns, then 1-4 columns of
 * space (tabs expanded; a nonbreaking space is not padding), '' for a bare marker, null otherwise (no
 * marker, or five or more columns of padding, which make the content an indented code block).
 */
export function listItemText(line) {
  if (THEMATIC.test(expandTabs(line))) return null; // "* * *" is a rule, not an item
  // Columns locate the prefix (tabs to 4-column stops); the content is returned as written, so a tab inside
  // a code span stays a tab, as a renderer keeps it.
  let col = 0;
  let i = 0;
  const step = () => { col = line[i] === '\t' ? col + 4 - (col % 4) : col + 1; i++; };
  while (line[i] === ' ' || line[i] === '\t') step();
  if (col > 3) return null;
  const marker = /^(?:[-*+]|\d{1,9}[.)])/.exec(line.slice(i));
  if (!marker) return null;
  for (let k = 0; k < marker[0].length; k++) step();
  const markEnd = col;
  while (line[i] === ' ' || line[i] === '\t') step();
  if (i === line.length) return ''; // a bare marker
  const pad = col - markEnd;
  if (pad < 1 || pad > 4) return null; // no padding, or an indented code block
  return trimBlanks(line.slice(i)); // only Markdown's own blanks end an item: U+2028 and NBSP stay
}

/** The text without leading and trailing ASCII spaces and tabs, found by one scan from each end (linear). */
export function trimBlanks(s) {
  let a = 0;
  let b = s.length;
  while (a < b && (s[a] === ' ' || s[a] === '\t')) a++;
  while (b > a && (s[b - 1] === ' ' || s[b - 1] === '\t')) b--;
  return s.slice(a, b);
}

/**
 * True when text shows a reader a letter or digit once link destinations and titles are removed (everything
 * from "](" to the next space, then an optional quoted title). Character references are refused in governed
 * documents, so they need no decoding here.
 */
export function showsText(text) {
  return /[\p{L}\p{N}]/u.test(visibleText(text));
}

/**
 * The text a reader sees, approximately: leading container markers removed, then one left-to-right pass over
 * inline tokens, the first to start winning: a complete inline tag is removed whole (backticks and "](" in
 * its attributes stay inside it), a code span keeps its contents literal (a `<dialog>` in backticks is
 * seen), and an inline link keeps its label and loses its destination and title, both read from the
 * original text (an angle destination is never taken for a tag).
 */
export function visibleText(text) {
  return visibleScan(text).out;
}

/** inlineScan of a line without its list marker and checkbox. */
export function visibleScan(text) {
  return inlineScan(String(text).replace(CONTAINER, '').replace(/^\[[ xX]\](?=[ \t]|$)/, ''));
}

/** True when a line opens an inline link ("](") that does not close on that line (a link split across lines). */
export function hasOpenLink(text) {
  return inlineScan(String(text)).open;
}

/** True when a line starts an inline tag ("<span ...") that does not close on that line. */
export function hasOpenTag(text) {
  return inlineScan(String(text)).openTag;
}

/**
 * One left-to-right pass over a line's inline tokens, the first to start winning. Returns out (the visible
 * text), plain (text outside tags and code spans, where a character reference would be decoded), tags (each
 * complete inline tag, raw), open (a link opened by an eligible "[" that does not close on the line),
 * openTag (a tag that does not close on the line) and openCode (a backtick run with no closing run on the
 * line: a code span that may cross lines). Also kinds (one letter per character of out: "p" plain text, "c"
 * code-span content, "a" autolink address, "e" an escape, "l" the brackets of a recognized link) and skel (the raw line with each escape, tag and
 * complete code span replaced by a space and each autolink by U+0001, so link syntax can be judged on the
 * same token boundaries a renderer uses).
 */
/** A character a backslash escapes: ASCII punctuation only (before anything else a backslash is literal). */
const ESCAPABLE = /^[!-/:-@[-`{-~]$/;

export function inlineScan(s) {
  let out = '';
  let plain = '';
  let kinds = '';
  let skel = '';
  const tags = [];
  const autolinks = []; // each recognized autolink address, as its own token
  let open = false;
  let openTag = false;
  let openCode = false;
  let brackets = 0; // unescaped "[" openers that a "](" may close
  const openers = []; // their positions in out
  const linkMarks = new Set(); // positions in out of the brackets of a recognized link
  let i = 0;
  const text = (t) => { out += t; plain += t; kinds += 'p'.repeat(t.length); };
  while (i < s.length) {
    if (s[i] === '\\' && ESCAPABLE.test(s[i + 1] || '')) { out += s.slice(i, i + 2); kinds += 'ee'; plain += ' '; skel += ' '; i += 2; continue; } // an escape is literal text (an escaped "&" starts no reference)
    if (s[i] === '<') {
      AUTOLINK_AT.lastIndex = i;
      const a = AUTOLINK_AT.exec(s);
      if (a) { const addr = a[0].slice(1, -1); autolinks.push(addr); out += addr; plain += addr; kinds += 'a'.repeat(addr.length); skel += '\u0001'; i += a[0].length; continue; } // an autolink shows its address
      TAG_AT.lastIndex = i;
      const t = TAG_AT.exec(s);
      if (t) { tags.push(t[0]); plain += ' '; skel += ' '; i += t[0].length; continue; } // a tag separates plain segments
      if (/^<\/?[A-Za-z][A-Za-z0-9-]*(?:\s|$)/.test(s.slice(i))) openTag = true; // may close on a later line
    }
    if (s[i] === '`') {
      let j = i;
      while (s[j] === '`') j++;
      const close = codeClose(s, j, j - i);
      if (close < 0) { openCode = true; text(s.slice(i, j)); skel += s.slice(i, j); i = j; continue; }
      let code = s.slice(j, close);
      if (/^ [\s\S]* $/.test(code) && /[^ ]/.test(code)) code = code.slice(1, -1); // one padding space each side is stripped
      out += code;
      kinds += 'c'.repeat(code.length);
      plain += ' '; // so does a code span: "&copy`=1`;" holds no reference
      skel += ' ';
      i = close + (j - i);
      continue;
    }
    if (s[i] === '[') { brackets++; openers.push(out.length); }
    if (s[i] === ']') {
      if (s[i + 1] === '(' && brackets > 0) {
        brackets--;
        const opener = openers.pop();
        const end = linkEnd(s, i + 2);
        if (end < 0) { open = true; text(']('); skel += ']('; i += 2; continue; } // not a link: "](" is text
        linkMarks.add(opener).add(out.length);
        text(']');
        skel += s.slice(i, end);
        i = end;
        continue;
      }
      if (brackets > 0) { brackets--; openers.pop(); }
    }
    skel += s[i];
    text(s[i++]);
  }
  if (linkMarks.size) kinds = [...kinds].map((k, j) => (linkMarks.has(j) ? 'l' : k)).join('');
  return { out, plain, kinds, skel, tags, autolinks, open: open || brackets > 0, openTag, openCode };
}

/** Where a code span whose opening run of n backticks ends at j closes (the start of the closing run), or -1. */
function codeClose(s, j, n) {
  for (let k = j; k < s.length; ) {
    if (s[k] !== '`') { k++; continue; }
    let m = k;
    while (s[m] === '`') m++;
    if (m - k === n) return k;
    k = m;
  }
  return -1;
}

/** Leading quote and list markers, in any mix ("- > ", "> 1. "). */
export const CONTAINER = /^(?:[ \t>]|(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$))*/;

/** A complete inline tag's element name and attribute names (lower case), read with the tag grammar. */
export function tagParts(tag) {
  const m = String(tag).match(/^<\/?([A-Za-z][A-Za-z0-9-]*)/);
  if (!m) return { name: '', attrs: [] };
  const attrs = [];
  const re = /\s+([^\s"'>/=]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?/y;
  re.lastIndex = m[0].length;
  for (let a; (a = re.exec(tag)); ) attrs.push(a[1].toLowerCase());
  return { name: m[1].toLowerCase(), attrs };
}

/** An inline HTML open or close tag, attribute values quoted or not. */
/** An autolink (CommonMark): a URI, or an email address, in angle brackets. */
export const AUTOLINK = /<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\x00-\x20\x7f<>]*|[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)>/;
const AUTOLINK_AT = new RegExp(AUTOLINK.source, 'y');
const TAG_AT = /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/y;

/** Where an inline link that starts its destination at j ends (past its ")"), or -1 when it is not a link. */
function linkEnd(s, j) {
  const spaces = (x) => { while (s[x] === ' ' || s[x] === '\t') x++; return x; };
  j = spaces(j);
  const dest = j;
  if (s[j] === '<') {
    j++;
    while (j < s.length && s[j] !== '>') {
      if (s[j] === '<' || s[j] === '\n') return -1;
      j += s[j] === '\\' ? 2 : 1; // an escaped ">" does not close the destination
    }
    if (j >= s.length) return -1;
    j++;
  } else {
    let depth = 0;
    while (j < s.length && s.charCodeAt(j) > 0x20 && s.charCodeAt(j) !== 0x7f) { // ends at ASCII space or control only
      if (s[j] === '\\') { j += 2; continue; }
      if (s[j] === '(') depth++;
      else if (s[j] === ')') { if (depth === 0) break; depth--; }
      j++;
    }
  }
  const after = j;
  j = spaces(j);
  if (s[j] === '"' || s[j] === "'" || s[j] === '(') {
    if (j === after && after > dest) return -1; // no space between destination and title: not a link
    const close = s[j] === '(' ? ')' : s[j];
    j++;
    while (j < s.length && s[j] !== close) j += s[j] === '\\' ? 2 : 1; // an escaped quote does not close the title
    if (j >= s.length) return -1;
    j = spaces(j + 1);
  }
  return s[j] === ')' ? j + 1 : -1;
}

/** A thematic break: three or more of one of "-", "*", "_" (spaces between allowed), at 0-3 columns. */
const THEMATIC = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;

/**
 * True when a block holds prose a reader sees: a line at 0-3 columns (not indented code), not a thematic
 * break, with a letter or digit. (Link reference definitions are refused in governed documents.)
 */
export function hasProse(text) {
  let open = false; // a paragraph is open, so a deeper line continues it rather than starting code
  return String(text || '').split('\n').some((l) => {
    const x = expandTabs(l);
    if (/^[ \t]*$/.test(x)) { open = false; return false; }
    const margin = /^ {0,3}[^ \t]/.test(x);
    if (!open && !margin) return false; // indented code
    if (margin && (THEMATIC.test(x) || /^ {0,3}#{1,6}(?:[ \t]|$)/.test(x) || FENCE_OPEN.test(x))) { open = false; return false; }
    open = true;
    return !containerCode(l) && showsText(l);
  });
}

/**
 * True when a line's content, read at its container's content column, is an indented code block: a list
 * marker followed by five or more spaces, or four or more spaces after a quote marker's one space of padding
 * or after a marker's padding ("-     out", ">     out", "> -     out").
 */
export function containerCode(line) {
  const s = expandTabs(line);
  let j = 0;
  let nested = false;
  for (;;) {
    let n = 0;
    while (s[j + n] === ' ') n++;
    if (n >= 4) return nested; // at the top level this is indented code (hasProse refuses it separately)
    j += n;
    if (s[j] === '>') { j++; if (s[j] === ' ') j++; nested = true; continue; }
    const m = s.slice(j).match(/^(?:[-*+]|\d{1,9}[.)])( +|$)/);
    if (!m || THEMATIC.test(s.slice(j))) return false;
    if (m[1].length >= 5) return true;
    j += m[0].length;
    nested = true;
  }
}

function expandTabs(line) {
  if (!line.includes('\t')) return line;
  let out = '';
  for (const ch of line) out += ch === '\t' ? ' '.repeat(4 - (out.length % 4)) : ch;
  return out;
}

/** How many "## name" sections a document has (case ignored). */
export function sectionCount(markdown, name) {
  const want = plainName(name);
  return headings(markdown).list.filter((h) => h.level === 2 && plainName(h.name) === want).length;
}

/**
 * A fail-closed reading that needs no Markdown parser: the indexes of the lines whose only words are the
 * section name (after any heading, quote, list, numbering or emphasis marks), wherever they are, code
 * examples included. A governed name on a line of its own appears once; rephrase an example that shows it.
 */
export function nameLines(markdown, name) {
  const want = name.trim().toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ +/g, '\\s+');
  const re = new RegExp(`^[\\s>#*+_\\-=.)\\d]*${want}[\\s#:*_]*$`, 'i');
  const out = [];
  splitLines(markdown).forEach((l, i) => {
    const h = l.match(/^[\s>*+\-\d.)]*#{1,6}[ \t]+(.*)$/);
    if (re.test(unmark(l)) || (h && namesSection(h[1], name))) out.push(i);
  });
  return out;
}

/**
 * Lines that would make the text above them a Setext heading: only "=" or "-" (after any quote or list
 * marks) directly under a non-blank line. Governed documents use "## " headings; a "---" rule needs a
 * blank line above it. A complete front-matter block at the top ("---", only "key: value" lines, "---") is
 * left alone; a lone "---" at the top is not front matter. Returns 0-based line indexes.
 */
export function underlineLines(markdown) {
  const lines = splitLines(markdown);
  let i = Math.max(1, frontMatterEnd(lines));
  const out = [];
  for (; i < lines.length; i++) {
    if (/[^ \t]/.test(lines[i - 1]) && isUnderline(lines[i])) out.push(i);
  }
  return out;
}

/**
 * True when a line reads /^[\s>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*[\s>]*(?:=+|-+)[ \t]*$/: a "=" or "-" run,
 * after quote marks, blanks and list markers. Scanned once from each end (that expression's two overlapping
 * blank classes backtrack quadratically on a long blank line).
 */
function isUnderline(line) {
  const blank = (c) => c === ' ' || c === '\t';
  const lead = (c) => c !== undefined && (/\s/.test(c) || c === '>');
  let t = line.length;
  while (t > 0 && blank(line[t - 1])) t--;
  const c = line[t - 1];
  if (c !== '=' && c !== '-') return false;
  let r = t; // the final run of c starts at r
  while (r > 0 && line[r - 1] === c) r--;
  let w = r; // everything from w up to the run is quote marks and blanks
  while (w > 0 && lead(line[w - 1])) w--;
  let p = 0;
  while (lead(line[p])) p++;
  for (;;) {
    if (p >= w) return true; // the rest is blanks and quote marks, then the run
    const m = /^(?:[-*+]|\d{1,9}[.)])/.exec(line.slice(p, p + 11));
    if (!m || !blank(line[p + m[0].length])) return false;
    p += m[0].length;
    while (blank(line[p])) p++;
  }
}

export function section(markdown, name, { evidence = false } = {}) {
  const { lines, list, delims, indented } = headings(markdown);
  const want = exactName(name);
  const k = list.findIndex((h) => h.level === 2 && exactName(h.name) === want);
  if (k < 0) return null;
  const start = list[k].end + 1;
  const end = k + 1 < list.length ? list[k + 1].line : lines.length;
  // As evidence (a required item or prose), fence delimiter and indented code lines become blank lines (they
  // still end the block above them); blank lines at either end are dropped, but the first line keeps its
  // indentation (four spaces make it code, not a list item).
  const body = lines.slice(start, end).map((l, j) => (evidence && (delims.has(start + j) || indented.has(start + j)) ? '' : l));
  const text = body.join('\n').replace(/^(?:[ \t]*\n)+/, '');
  let e = text.length; // trailing blanks found by one backward scan (a trailing regular expression retries per run: quadratic)
  while (e > 0 && (text[e - 1] === ' ' || text[e - 1] === '\t' || text[e - 1] === '\n')) e--;
  return text.slice(0, e).replace(/^[ \t]+$/, '');
}

/**
 * Every non-blank line of a markdown block, classified once: `item` is the text after a list marker ('' for
 * a marker with nothing after it), or null for a line that is not a list item.
 */
export function listLines(text) {
  // A list item whose content is indented code inside a container ("- >     text") says nothing: an empty item.
  return String(text || '').split('\n').filter((l) => /[^ \t]/.test(l)).map((l) => ({ raw: l.trim(), item: containerCode(l) ? '' : listItemText(l) }));
}

/** Bullet or numbered list items in a block of markdown. */
/**
 * The restricted layout of a governed document (grill, spec, retro), checked line by line outside fenced
 * code. Only these blocks are accepted: headings, paragraphs, rules and fences at the left margin, and flat
 * list items holding plain text (continuation lines indented to the item's text). Refused, each with a
 * message: block quotes, nested lists, empty items, an item that opens with or holds a heading, rule, fence,
 * list or indented code, a list directly under a paragraph line (put a blank line or a heading first), a fence
 * not at the left margin, and indented code outside a paragraph. Markdown that would need CommonMark's
 * container rules to read is refused rather than interpreted. Returns [{ line, message }] (0-based lines).
 */
export function layoutProblems(markdown) {
  const { lines, code, delims } = headings(markdown);
  const out = [];
  const bad = (i, message) => out.push({ line: i, message });
  const raw = splitLines(markdown);
  raw.forEach((l, i) => { if (l.includes('\u0000')) bad(i, 'a NUL character is not supported in a governed document; delete it'); });
  if (frontMatterEnd(raw, { loose: true }) !== frontMatterEnd(raw)) bad(0, 'an opening "---" block must hold only plain "key: value" metadata; start the document with a heading or text instead');
  const MARK = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
  const HEAD = /^#{1,6}(?:[ \t]|$)/;
  let prev = 'blank';
  let itemCol = -1; // the open list item's content column, -1 when none is open
  for (let i = 0; i < lines.length; i++) {
    if (code.has(i)) continue;
    const x = expandTabs(lines[i]);
    if (/^[ \t]*$/.test(x)) { prev = 'blank'; continue; }
    const ind = x.match(/^ */)[0].length;
    if (/^ *(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*>/.test(x)) {
      bad(i, 'a block quote is not supported in a governed document; write plain paragraphs (a fence for an example)');
      itemCol = -1; prev = 'para'; continue;
    }
    if (delims.has(i)) {
      if (ind > 0 || MARK.test(x.replace(/^[ \t]+/, ''))) bad(i, 'a fence must start at the left margin, outside a list item');
      itemCol = -1; prev = 'fence'; continue;
    }
    if (itemCol >= 0 && ind >= itemCol && prev !== 'para') { // the open item's own content
      const body = x.slice(itemCol);
      if (/^ {4}/.test(body)) bad(i, 'indented code inside a list item is not supported; use a fence at the left margin');
      else if (MARK.test(body.replace(/^[ \t]+/, ''))) bad(i, 'a nested list is not supported in a governed document; keep each list flat');
      else if (HEAD.test(body.replace(/^[ \t]+/, '')) || THEMATIC.test(body)) bad(i, 'a list item holds plain text only (no heading or rule inside it)');
      prev = 'item'; continue;
    }
    if (THEMATIC.test(x) && ind <= 3) { itemCol = -1; prev = 'rule'; continue; }
    const m = x.match(/^( {0,3})([-*+]|\d{1,9}[.)])(?=[ \t]|$)/);
    if (m) {
      const content = x.slice(m[0].length);
      if (prev === 'para') bad(i, 'a list needs a blank line (or a heading) before it, not a paragraph line');
      if (/^[ \t]*$/.test(content)) bad(i, 'an empty list item is not supported; write its text on the marker line');
      else if (/^ {5,}/.test(content)) bad(i, 'a list item that opens with indented code is not supported; use a fence at the left margin');
      else if (MARK.test(content.replace(/^[ \t]+/, '')) || HEAD.test(content.replace(/^[ \t]+/, '')) || THEMATIC.test(content.replace(/^[ \t]+/, '')) || /^(?:`{3,}|~{3,})/.test(content.replace(/^[ \t]+/, ''))) {
        bad(i, 'a list item holds plain text only (no nested list, heading, rule or fence on its line)');
      }
      itemCol = itemContentColumn(x); prev = 'item'; continue;
    }
    if (ind >= 4 && prev !== 'para') { bad(i, 'indented code is not supported in a governed document; use a fence'); itemCol = -1; prev = 'code'; continue; }
    if (ind > 0 && prev !== 'para') bad(i, 'a new paragraph outside a list item starts at the left margin; continuation lines may be indented');
    itemCol = -1;
    prev = ind <= 3 && HEAD.test(x.replace(/^[ \t]+/, '')) ? 'heading' : 'para';
  }
  return out;
}

/** The content column of a list item line, as headings() reads it: 1-4 spaces of padding, else one column. */
function itemContentColumn(x) {
  const m = x.match(/^( {0,3})([-*+]|\d{1,9}[.)])( *)/);
  const empty = /^[ \t]*$/.test(x.slice(m[0].length));
  return m[1].length + m[2].length + (!empty && m[3].length >= 1 && m[3].length <= 4 ? m[3].length : 1);
}

export function listItems(text) {
  if (!text) return [];
  // ctx: 'none' after a blank line, 'list' inside a list, 'para' inside a paragraph. In a paragraph an empty
  // item or an ordered item not starting at 1 continues the paragraph (CommonMark's interruption rule).
  let ctx = 'none';
  let itemCol = 0; // the content column of the last item
  return text
    .split('\n')
    .map((l) => {
      if (/^[ \t]*$/.test(l)) { ctx = ctx === 'list' || ctx === 'gap' ? 'gap' : 'none'; return null; } // a blank line inside a list keeps its item open
      const x = expandTabs(l);
      const inItem = (ctx === 'list' || ctx === 'gap') && x.match(/^ */)[0].length >= itemCol; // indented to the item's text: its own content
      if (!inItem && (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(x) || THEMATIC.test(x))) { ctx = 'none'; return null; } // a heading or rule ends a paragraph and a list
      if (inItem) {
        ctx = 'list';
        const nested = listItemText(x.slice(itemCol)); // a nested item is a decision too
        return nested && !THEMATIC.test(x.slice(itemCol)) ? nested : null;
      }
      if (containerCode(l)) return null; // indented code (in a container too) is not an item
      const item = listItemText(l); // every character, a pasted line separator too
      const m = expandTabs(l).match(/^ {0,3}(?:[-*+]|(\d{1,9})[.)])/);
      if (item !== null && ctx === 'para' && (item === '' || (m && m[1] !== undefined && parseInt(m[1], 10) !== 1))) return null;
      if (item !== null) { ctx = 'list'; itemCol = itemContentColumn(x); }
      else ctx = 'para'; // outdented prose is a new paragraph (a lazy continuation is refused by the gate)
      return item;
    })
    .filter(Boolean)
    .map((t) => t.trim())
    .filter(showsText); // an item a reader sees says something (an empty link label does not)
}

export const PLACEHOLDER = /\b(TBD|TODO|FIXME|XXX)\b|\bOPEN:/;

/**
 * A line marked for the placeholder check, which is deliberately fail-closed: whether a mark is rendered
 * depends on delimiter pairing, so each mark that might be emphasis or link syntax becomes MARK, and
 * MARKED_PLACEHOLDER reads every mark independently as nothing ("T**BD**", "T`BD`", "[OPEN](d.md):" read
 * TBD and OPEN:) or as a word boundary ("Status*_TODO_", "Status*[OPEN](u):"). An identifier that markup
 * could join into a placeholder (TO_`DO`) is reworded by its author. The line comes from one inlineScan
 * pass: link destinations are dropped, code-span and escaped characters stay literal. The marks are plain
 * asterisks, the brackets of a recognized link, and an underscore run unless it sits
 * between two word characters (CommonMark never opens or closes underscore emphasis inside a word, so
 * "TODO_COUNT" stays one word). Characters are compared as whole code points.
 */
const markedLine = (s) => {
  const { out, kinds } = visibleScan(s);
  const at = (j) => { // the whole character starting at, or (back = true) ending at, index j
    if (j < 0 || j >= out.length) return null;
    const lo = /[\uDC00-\uDFFF]/.test(out[j]) && j > 0 && /[\uD800-\uDBFF]/.test(out[j - 1]) ? j - 1 : j;
    return { ch: String.fromCodePoint(out.codePointAt(lo)), kind: kinds[lo] };
  };
  const word = (c) => c !== null && c.kind === 'p' && /^[\p{L}\p{N}]$/u.test(c.ch);
  let m = ''; // the visible line with each possible mark as MARK
  for (let i = 0; i < out.length; i++) {
    const k = kinds[i];
    if (k === 'e') { m += out[i + 1]; i++; continue; } // "\:" shows ":"
    if (k === 'l' || (k === 'p' && out[i] === '*')) { m += MARK; continue; }
    if (k === 'p' && out[i] === '_') {
      let j = i;
      while (j < out.length && kinds[j] === 'p' && out[j] === '_') j++;
      m += word(at(i - 1)) && word(at(j)) ? out.slice(i, j) : MARK; // inside a word: literal
      i = j - 1;
      continue;
    }
    m += out[i] === MARK ? '\uFFFD' : out[i]; // a literal MARK character in the text is never a mark
  }
  return m;
};
const MARK = '\u0006';
const W = '[\\p{L}\\p{N}_]';
const spread = (w) => [...w].join(`${MARK}*`); // a mark between two letters may show nothing
/**
 * A placeholder in the marked line, each mark read independently as nothing or as a word boundary: marks may
 * sit inside the word, and a mark beside it is not a word character, so it can supply the boundary.
 */
const MARKED_PLACEHOLDER = new RegExp(`(?<!${W})(?:${['TBD', 'TODO', 'FIXME', 'XXX'].map(spread).join('|')})(?!${W})|(?<!${W})${spread('OPEN:')}`, 'u');

export function placeholders(text) {
  const { code, delims, indented } = headings(String(text)); // code is literal: only the raw check applies there
  return splitLines(text)
    .map((line, i) => ({ line: i + 1, text: line, literal: code.has(i) || delims.has(i) || indented.has(i) }))
    .filter((l) => PLACEHOLDER.test(l.text) || (!l.literal && MARKED_PLACEHOLDER.test(markedLine(l.text))))
    .map(({ line, text: t }) => ({ line, text: t }));
}
