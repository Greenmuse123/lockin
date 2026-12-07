// Run argv arrays without a shell. The prompt or any untrusted text travels over stdin only.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { LockinError } from './core.mjs';

const SAFE_ARG = /^[A-Za-z0-9_./:=@,+-]+$/;
const KEEP = 2048;

export function resolveCommand(cmd, env = process.env) {
  if (cmd === 'node') return process.execPath;
  if (cmd.includes('/') || cmd.includes('\\')) return fs.existsSync(cmd) ? path.resolve(cmd) : null;
  const dirs = (env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? ['', ...(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map((e) => e.toLowerCase())]
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, cmd + ext);
      try {
        if (fs.statSync(candidate).isFile()) {
          // On Windows an extensionless match (e.g. an sh shim) is not runnable; prefer a real extension.
          if (process.platform === 'win32' && ext === '' && !/\.(exe|com|bat|cmd)$/i.test(candidate)) continue;
          return candidate;
        }
      } catch {
        /* not here */
      }
    }
  }
  return null;
}

/** Build the actual spawn call. Windows .cmd/.bat shims need cmd.exe, so their args must be shell-safe. */
export function planSpawn(argv, env = process.env) {
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((a) => typeof a !== 'string')) {
    throw new LockinError(`command must be a non-empty array of strings, got ${JSON.stringify(argv)}`, 'E_ARGV');
  }
  const [cmd, ...args] = argv;
  const resolved = resolveCommand(cmd, env);
  if (!resolved) {
    throw new LockinError(`command not found on PATH: ${cmd}`, 'E_NOT_FOUND', `install ${cmd} or fix factory/config.json`);
  }
  if (!SAFE_ARG.test(cmd) && cmd !== 'node' && !path.isAbsolute(cmd)) {
    throw new LockinError(`unsafe command name: ${cmd}`, 'E_UNSAFE_ARG');
  }
  if (isShim(resolved)) {
    if (/["%!^&|<>()]/.test(resolved)) {
      throw new LockinError(`refusing to run a .cmd/.bat shim whose path has shell metacharacters: ${resolved}`, 'E_UNSAFE_ARG');
    }
    const bad = args.find((a) => !SAFE_ARG.test(a));
    if (bad !== undefined) {
      throw new LockinError(
        `refusing to pass "${bad}" through cmd.exe to ${path.basename(resolved)} (only [A-Za-z0-9_./:=@,+-] is allowed for .cmd shims)`,
        'E_UNSAFE_ARG',
        'use a node entry point instead, e.g. ["node", "path/to/script.js", ...]',
      );
    }
    return {
      file: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', `""${resolved}" ${args.join(' ')}"`],
      verbatim: true,
      display: argv.join(' '),
    };
  }
  return { file: resolved, args, verbatim: false, display: argv.join(' ') };
}

// Exported for tests: lets the shim path be exercised on any OS.
export const _platform = { win32: process.platform === 'win32' };

function isShim(resolved) {
  return _platform.win32 && /\.(cmd|bat)$/i.test(resolved);
}

function bounded(buf) {
  const s = buf.toString('utf8');
  if (s.length <= KEEP * 2) return s;
  return `${s.slice(0, KEEP)}\n…[${s.length - KEEP * 2} chars elided]…\n${s.slice(-KEEP)}`;
}

/**
 * Run argv. Resolves { code, stdout, stderr, timedOut } with bounded output.
 * `tee` streams child output to the given writable streams as it arrives.
 */
export function runArgv(argv, { cwd, input = null, timeoutSec = 600, env = process.env, tee = null } = {}) {
  const plan = planSpawn(argv, env);
  return new Promise((resolve) => {
    const child = spawn(plan.file, plan.args, {
      cwd,
      env,
      shell: false,
      windowsVerbatimArguments: plan.verbatim,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out = [];
    const err = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 3000).unref();
    }, timeoutSec * 1000);
    child.stdout.on('data', (d) => { out.push(d); if (tee) tee.stdout.write(d); });
    child.stderr.on('data', (d) => { err.push(d); if (tee) tee.stderr.write(d); });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout: '', stderr: String(e.message), timedOut, display: plan.display, fullStdout: '' });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const full = Buffer.concat(out);
      resolve({
        code: code ?? (signal ? 128 : 1),
        stdout: bounded(full),
        stderr: bounded(Buffer.concat(err)),
        timedOut,
        display: plan.display,
        fullStdout: full.toString('utf8'),
      });
    });
    child.stdin.on('error', () => {}); // child may exit before reading stdin
    if (input !== null) child.stdin.end(input);
    else child.stdin.end();
  });
}
