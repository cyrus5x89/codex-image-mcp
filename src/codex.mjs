import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { imageOk, isInsideDir } from './image.mjs';

const DEFAULT_CODEX_TIMEOUT_SEC = 900;
export const QUOTA_EXIT = 5;

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const WIN_CMD_META_RE = /["\r\n&|<>^%!]/;

function getCodexHome() {
  return process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME) : path.join(os.homedir(), '.codex');
}

function isExecutable(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findCodexBin() {
  const override = (process.env.CODEX_IMAGE_CODEX_BIN || '').trim();
  if (override) {
    return isExecutable(override) ? override : null;
  }
  const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex'] : ['codex'];
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const cand = path.join(dir, name);
      if (isExecutable(cand)) return cand;
    }
  }
  return null;
}

function resolveCodexTimeout(explicitSec = null) {
  const envVal = process.env.CODEX_IMAGE_CODEX_TIMEOUT || '';
  if (/^[1-9]\d{0,2}$/.test(envVal)) {
    const parsed = Number(envVal);
    if (parsed >= 1 && parsed < DEFAULT_CODEX_TIMEOUT_SEC) return parsed;
  }
  if (Number.isInteger(explicitSec) && explicitSec >= 1 && explicitSec <= DEFAULT_CODEX_TIMEOUT_SEC) {
    return explicitSec;
  }
  return DEFAULT_CODEX_TIMEOUT_SEC;
}

function formatLocalDateTime(epochSec) {
  const d = new Date(epochSec * 1000);
  if (Number.isNaN(d.getTime()) || d.getFullYear() > 9999) return null;
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function codexQuota(log) {
  if (!log.includes('usage_limit_reached') && !/\b429 Too Many Requests\b/.test(log)) {
    return null;
  }
  const m = log.match(/resets_at\\*"?\s*:\s*(\d{9,})/);
  if (!m) {
    return {
      msg: 'codex usage limit reached (429, no resets_at in log): stop retrying and wait, or opt in to api="openai" with OPENAI_API_KEY',
      resetsAt: null,
    };
  }
  const epoch = Number(m[1]);
  const formatted = formatLocalDateTime(epoch);
  if (!formatted) {
    return {
      msg: `codex usage limit reached (429, invalid resets_at ${m[1]}): stop retrying and wait`,
      resetsAt: null,
    };
  }
  return {
    msg: `codex usage limit reached (429): resets at ${formatted} local time; do not retry before ${formatted}`,
    resetsAt: formatted,
  };
}

function walkFiles(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/**
 * Recover an image Codex generated inside `$CODEX_HOME/generated_images/<session_id>/` when it failed to copy
 * the PNG to the requested target. Restricted strictly to UUID session IDs present in THIS call's log so
 * parallel jobs never cross-contaminate outputs.
 */
export function newestCodexImage(sinceMs, log, codexHome = getCodexHome()) {
  const root = path.join(codexHome, 'generated_images');
  if (!fs.existsSync(root)) return null;
  const seenDirs = new Set();
  const candidates = [];
  for (const m of log.matchAll(UUID_RE)) {
    for (const sid of new Set([m[0], m[0].toLowerCase()])) {
      const dir = path.join(root, sid);
      if (seenDirs.has(dir)) continue;
      seenDirs.add(dir);
      try {
        if (!fs.statSync(dir).isDirectory()) continue;
      } catch {
        continue;
      }
      for (const f of walkFiles(dir)) {
        if (!IMAGE_EXTS.has(path.extname(f).toLowerCase())) continue;
        try {
          const st = fs.statSync(f);
          if (st.mtimeMs >= sinceMs - 1000 && imageOk(f)) {
            candidates.push({ file: f, mtimeMs: st.mtimeMs });
          }
        } catch {}
      }
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.mtimeMs - b.mtimeMs);
  return candidates.at(-1).file;
}

function buildSpawnSpec(bin, args) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)) {
    if (WIN_CMD_META_RE.test(bin)) {
      return { error: `unsafe characters in Windows batch executable path: ${bin}` };
    }
    return {
      cmd: process.env.ComSpec || 'cmd.exe',
      argv: ['/d', '/s', '/c', `"${bin}" ${args.join(' ')}`],
      extra: { windowsVerbatimArguments: true },
    };
  }
  return { cmd: bin, argv: args, extra: {} };
}

function killTree(child, signal) {
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {}
  }
  try { child.kill(signal); } catch {}
}

function spawnWithTimeout(bin, args, { cwd, stdin = null, timeoutMs }) {
  return new Promise((resolve) => {
    const spec = buildSpawnSpec(bin, args);
    if (spec.error) return resolve({ status: 'failed', error: spec.error });

    let head = '';
    let tail = '';
    let totalLen = 0;
    const HEAD_CAP = 16_384;
    const TAIL_CAP = 65_536;
    const append = (chunk) => {
      const text = chunk.toString('utf8').replace(/\r\n?/g, '\n');
      totalLen += text.length;
      if (head.length < HEAD_CAP) head += text.slice(0, HEAD_CAP - head.length);
      tail = (tail + text).slice(-TAIL_CAP);
    };

    let child;
    try {
      child = spawn(spec.cmd, spec.argv, {
        cwd,
        stdio: [stdin != null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        ...spec.extra,
      });
    } catch (err) {
      if (err && err.code === 'ENOENT') return resolve({ status: 'not_found' });
      return resolve({ status: 'failed', error: String(err.message || err) });
    }

    if (stdin != null && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdin);
    }

    let settled = false;
    let timedOut = false;
    let killTimer = null;
    const done = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve(res);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child, 'SIGTERM');
      killTimer = setTimeout(() => {
        killTree(child, 'SIGKILL');
        try { child.stdout?.destroy(); } catch {}
        try { child.stderr?.destroy(); } catch {}
        done({ status: 'timed_out' });
      }, 2000);
    }, timeoutMs);

    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.once('error', (err) => {
      if (err && err.code === 'ENOENT') return done({ status: 'not_found' });
      done({ status: 'failed', error: String(err.message || err) });
    });
    child.once('close', () => {
      if (timedOut) return done({ status: 'timed_out' });
      const log = totalLen <= TAIL_CAP ? tail : `${head}\n${tail}`;
      done({ status: 'done', log });
    });
  });
}

function statMtimeMs(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

export async function runCodex({ spec, out, refs = [], cwd, timeoutSec = null }) {
  const bin = findCodexBin();
  if (!bin) {
    return {
      error: 'codex CLI not found (install with: npm i -g @openai/codex, then run: codex login)',
      secs: 0,
      model: null,
      quota: false,
    };
  }

  const timeout = resolveCodexTimeout(timeoutSec);
  const absOut = path.resolve(out);
  const execCwd = isInsideDir(absOut, cwd) ? path.resolve(cwd) : path.dirname(absOut);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });

  const relOut = path.relative(execCwd, absOut).replaceAll('\\', '/');
  const stem = path.basename(absOut, path.extname(absOut));
  const specName = `.codex-image-${stem}-${crypto.randomBytes(4).toString('hex')}.spec.txt`;
  const specPath = path.join(execCwd, specName);
  fs.writeFileSync(specPath, `${spec}\n`, 'utf8');

  const loadRefs = refs
    .map((r, i) => {
      const refArg = (isInsideDir(r, execCwd) ? path.relative(execCwd, r) : r).replaceAll('\\', '/');
      return `First load ${refArg} with your view_image tool (Image ${i + 1}). `;
    })
    .join('');
  const mode = refs.length > 0 ? 'EDIT flow' : 'tool';
  const msg = `${loadRefs}Read the image spec in ./${specName}. Use your built-in image_gen ${mode} to make exactly ONE image from that spec, then copy the final PNG to ./${relOut} and reply with that path only. Do not write code, HTML or SVG.\n`;

  const hadMtime = statMtimeMs(absOut);
  const sinceMs = Date.now();
  const t0 = performance.now();

  let run;
  try {
    const args = ['exec', '-s', 'workspace-write', '--skip-git-repo-check', '-'];
    run = await spawnWithTimeout(bin, args, { cwd: execCwd, stdin: msg, timeoutMs: timeout * 1000 });
  } finally {
    try { fs.unlinkSync(specPath); } catch {}
  }

  const secs = Math.round((performance.now() - t0) / 1000);
  if (run.status === 'not_found') {
    return {
      error: 'codex CLI not found (install with: npm i -g @openai/codex, then run: codex login)',
      secs: 0,
      model: null,
      quota: false,
    };
  }
  if (run.status === 'timed_out') {
    return { error: `codex timed out after ${timeout}s`, secs: timeout, model: null, quota: false };
  }
  if (run.status === 'failed') {
    return { error: `failed to spawn codex: ${run.error}`, secs, model: null, quota: false };
  }

  const log = run.log;
  const nowMtime = statMtimeMs(absOut);
  const fresh = nowMtime !== null && (hadMtime === null || nowMtime > hadMtime) && nowMtime >= sinceMs - 1000;
  if (fresh && imageOk(absOut)) {
    return { error: null, secs, model: 'codex image_gen (ChatGPT subscription)', quota: false, recovered: false };
  }

  const quota = codexQuota(log);
  if (quota) {
    if (fresh) {
      try { fs.unlinkSync(absOut); } catch {}
    }
    return { error: quota.msg, secs, model: null, quota: true, resetsAt: quota.resetsAt };
  }

  const rec = newestCodexImage(sinceMs, log);
  if (rec) {
    try { fs.unlinkSync(absOut); } catch {}
    fs.copyFileSync(rec, absOut);
    if (imageOk(absOut)) {
      return { error: null, secs, model: 'codex image_gen (ChatGPT subscription)', quota: false, recovered: true };
    }
  }

  const what = fresh ? 'an empty or unreadable file' : (nowMtime !== null ? 'no new file' : 'no file');
  if (fresh && !rec) {
    try { fs.unlinkSync(absOut); } catch {}
  }
  const said = log.slice(-400).trim().slice(-160);
  return {
    error: `codex finished but saved ${what} at ${relOut} (nothing recoverable in generated_images): ${said}`,
    secs,
    model: null,
    quota: false,
  };
}

export function doctor({ hasOpenAiKey = false, defaultOut = null } = {}) {
  const bin = findCodexBin();
  let version = null;
  if (bin) {
    const spec = buildSpawnSpec(bin, ['--version']);
    if (!spec.error) {
      const res = spawnSync(spec.cmd, spec.argv, { encoding: 'utf8', timeout: 5000, ...spec.extra });
      if (res.status === 0) version = (res.stdout || res.stderr || '').trim().split('\n')[0] || null;
    }
  }
  const codexHome = getCodexHome();
  const authPath = path.join(codexHome, 'auth.json');
  const genDir = path.join(codexHome, 'generated_images');
  const hasAuth = fs.existsSync(authPath);
  const hasGenDir = fs.existsSync(genDir);

  const issues = [];
  if (!bin) {
    issues.push({ msg: 'codex CLI not found on PATH', fix: 'npm install -g @openai/codex && codex login' });
  } else if (!hasAuth) {
    issues.push({ msg: `no auth.json found in ${codexHome} (may still be signed in via OS keychain)`, fix: 'run `codex login` if generation fails with auth error' });
  }

  return {
    ok: Boolean(bin),
    node: process.version,
    codex: {
      installed: Boolean(bin),
      bin,
      version,
      codex_home: codexHome,
      auth_file_present: hasAuth,
      generated_images_dir_present: hasGenDir,
    },
    openai_api_opt_in: {
      configured: hasOpenAiKey,
      note: 'Opt-in only via api="openai" / --api openai. Default path always uses ChatGPT subscription via Codex CLI.',
    },
    ...(defaultOut ? { default_output: defaultOut } : {}),
    warnings: bin && !hasAuth ? issues : [],
    errors: bin ? [] : issues,
  };
}
