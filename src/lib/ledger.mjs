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

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Run fn while holding `<file>.lock`, so concurrent lockin processes append one at a time. */
function withLock(file, fn) {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const deadline = Date.now() + 15000;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx'));
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 60000) { fs.rmSync(lock, { force: true }); continue; } // left by a crash
      } catch { continue; }
      if (Date.now() > deadline) throw new LockinError(`ledger is locked by another lockin process: ${lock}`, 'E_LEDGER_LOCKED', 'wait for it, or delete the .lock file if no lockin process is running');
      sleep(25);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

export function appendEvent(file, event) {
  // Read, hash and append as one step: two processes must never chain onto the same predecessor.
  return withLock(file, () => {
    const events = assertChain(file);
    const prev = events.length ? events[events.length - 1].hash : GENESIS;
    const body = { ...event, ts: event.ts ?? new Date().toISOString(), prev };
    const record = { ...body, hash: hashEvent(prev, body) };
    fs.appendFileSync(file, JSON.stringify(record) + '\n');
    return record;
  });
}
