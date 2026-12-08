// Append-only, hash-chained ledger (newline-delimited JSON).
// Tamper-EVIDENT, not tamper-proof: an edit breaks the chain, but anyone with write
// access can recompute it. Human approvals exist for exactly that reason.
import fs from 'node:fs';
import path from 'node:path';
import { canonical, sha256, LockinError } from './core.mjs';

const GENESIS = '0'.repeat(64);

export function readLedger(file) {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const events = [];
  text.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    try {
      events.push(JSON.parse(line));
    } catch {
      throw new LockinError(`ledger line ${i + 1} is not JSON: ${file}`, 'E_LEDGER', 'restore the ledger from git');
    }
  });
  return events;
}

export function hashEvent(prev, body) {
  return sha256(prev + canonical(body));
}

/** Returns { ok: true } or { ok: false, index, reason }. */
export function verifyChain(events) {
  let prev = GENESIS;
  for (let i = 0; i < events.length; i++) {
    const { hash, ...body } = events[i];
    if (body.prev !== prev) return { ok: false, index: i, reason: 'prev hash does not match the previous event' };
    if (hashEvent(prev, body) !== hash) return { ok: false, index: i, reason: 'event content does not match its hash' };
    prev = hash;
  }
  return { ok: true };
}

export function assertChain(file) {
  const events = readLedger(file);
  const result = verifyChain(events);
  if (!result.ok) {
    throw new LockinError(
      `ledger tampered or corrupted at event ${result.index + 1}: ${result.reason} (${file})`,
      'E_LEDGER_CHAIN',
      'restore the ledger from git; never edit it by hand',
    );
  }
  return events;
}

/** How long an append waits for another process's lock (tests shorten it). */
export const _lock = { timeoutMs: 15000, win32: process.platform === 'win32', create: (p) => fs.closeSync(fs.openSync(p, 'wx')) };

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Run fn while holding `<file>.lock`, so concurrent lockin processes append one at a time. */
function withLock(file, fn) {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const deadline = Date.now() + _lock.timeoutMs;
  for (;;) {
    try {
      _lock.create(lock);
      break;
    } catch (e) {
      // On Windows a lock its owner is deleting cannot be opened yet (EPERM/EACCES): that is contention too.
      const denied = _lock.win32 && (e.code === 'EPERM' || e.code === 'EACCES');
      if (e.code !== 'EEXIST' && !denied) throw e;
      // Denied and no lock file there: nobody holds it, the folder refuses it. Say that, not "locked".
      if (denied && Date.now() > deadline && !fs.existsSync(lock)) throw new LockinError(`cannot create the ledger lock ${lock}: ${e.code} (access denied)`, 'E_LEDGER_ACCESS', `check that you may create files in ${path.dirname(lock)}`);
      // Never break a lock automatically: its owner may only be suspended or slow, and two writers
      // would then chain onto the same predecessor. A lock left by a crash is removed by a person.
      if (Date.now() > deadline) throw new LockinError(`ledger is locked by another lockin process: ${lock}`, 'E_LEDGER_LOCKED', `wait for it; if no lockin process is running (a crash left it), delete ${lock}`);
      sleep(25);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/** Whether a non-empty file's last byte is not a newline (a record must never be glued onto it). */
function endsOpen(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    if (!size) return false;
    const b = Buffer.alloc(1);
    fs.readSync(fd, b, 0, 1, size - 1);
    return b[0] !== 0x0a;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function appendEvent(file, event, guard = null) {
  // Read, hash and append as one step: two processes must never chain onto the same predecessor.
  return withLock(file, () => {
    const events = assertChain(file);
    if (guard) guard(events); // a precondition checked against the ledger as it is under the lock; throws to refuse
    const prev = events.length ? events[events.length - 1].hash : GENESIS;
    const body = { ...event, ts: event.ts ?? new Date().toISOString(), prev };
    const record = { ...body, hash: hashEvent(prev, body) };
    fs.appendFileSync(file, (endsOpen(file) ? '\n' : '') + JSON.stringify(record) + '\n');
    return record;
  });
}
