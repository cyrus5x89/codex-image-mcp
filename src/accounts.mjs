import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getConfigDir, resolveWriteTarget } from './config.mjs';
import { expandHome, hasControlPathChars } from './image.mjs';

export const DEFAULT_ACCOUNT = 'default';
const DEFAULT_COOLDOWN_SEC = 3600;

const ACCOUNT_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

export function getDefaultCodexHome() {
  return process.env.CODEX_HOME
    ? path.resolve(expandHome(process.env.CODEX_HOME))
    : path.join(os.homedir(), '.codex');
}

function getAccountsRoot() {
  const explicit = (process.env.CODEX_IMAGE_ACCOUNTS_DIR || '').trim();
  if (explicit && !hasControlPathChars(explicit)) {
    return path.resolve(expandHome(explicit));
  }
  return path.join(getConfigDir(), 'accounts');
}

export function getAccountsStatePath() {
  return path.join(getConfigDir(), 'accounts.json');
}

export function validateAccountName(name) {
  if (typeof name !== 'string') {
    return { msg: 'account name cannot be empty', fix: 'pass a short lowercase name like "acc2", "work", or "default"' };
  }
  const s = name.trim();
  if (!s) {
    return { msg: 'account name cannot be empty', fix: 'pass a short lowercase name like "acc2", "work", or "default"' };
  }
  if (name !== s || s.endsWith('.') || !ACCOUNT_NAME_RE.test(s) || s.includes('..') || WIN_RESERVED_RE.test(s)) {
    return {
      msg: `invalid account name ${JSON.stringify(name)}`,
      fix: 'use lowercase letters, numbers, ".", "_", or "-" (1-64 chars, no leading/trailing spaces or trailing ".")',
    };
  }
  return null;
}

export function getAccountCodexHome(name) {
  if (name === DEFAULT_ACCOUNT) return getDefaultCodexHome();
  const err = validateAccountName(name);
  if (err) throw new Error(err.msg);
  return path.join(getAccountsRoot(), name);
}

export function formatLocalEpoch(epochSec) {
  if (!Number.isFinite(epochSec)) return null;
  const d = new Date(epochSec * 1000);
  if (Number.isNaN(d.getTime()) || d.getFullYear() > 9999) return null;
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Read non-secret display metadata from a Codex home's auth.json (never returns raw tokens).
 */
export function readAuthMeta(codexHome) {
  const authPath = path.join(codexHome, 'auth.json');
  if (!fs.existsSync(authPath)) {
    return { logged_in: false, auth_mode: null, email: null, plan: null };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    if (!raw || typeof raw !== 'object') {
      return { logged_in: false, auth_mode: null, email: null, plan: null };
    }
    const authMode = typeof raw.auth_mode === 'string' ? raw.auth_mode : null;
    const hasTokens = Boolean(raw.tokens && (raw.tokens.access_token || raw.tokens.id_token || raw.tokens.refresh_token));
    const hasKey = typeof raw.OPENAI_API_KEY === 'string' && raw.OPENAI_API_KEY.trim().length > 0;
    const loggedIn = hasTokens || hasKey;

    let email = null;
    let plan = null;
    const idToken = raw.tokens?.id_token;
    if (typeof idToken === 'string') {
      const parts = idToken.split('.');
      if (parts.length >= 2) {
        try {
          const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
          if (typeof payload.email === 'string' && payload.email.trim()) email = payload.email.trim();
          const authClaim = payload['https://api.openai.com/auth'];
          if (authClaim && typeof authClaim.chatgpt_plan_type === 'string' && authClaim.chatgpt_plan_type.trim()) {
            plan = authClaim.chatgpt_plan_type.trim();
          }
        } catch {}
      }
    }
    return { logged_in: loggedIn, auth_mode: authMode, email, plan };
  } catch {
    return { logged_in: false, auth_mode: null, email: null, plan: null };
  }
}

function emptyEntry() {
  return { added_at: null, cooldown_until: null, last_used_at: null, last_error: null };
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyEntry();
  const cd = Number(raw.cooldown_until);
  return {
    added_at: typeof raw.added_at === 'string' ? raw.added_at : null,
    cooldown_until: Number.isFinite(cd) && cd > 0 ? Math.floor(cd) : null,
    last_used_at: typeof raw.last_used_at === 'string' ? raw.last_used_at : null,
    last_error: typeof raw.last_error === 'string' ? raw.last_error : null,
  };
}

function discoverAccountDirs() {
  const root = getAccountsRoot();
  const names = [];
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return names;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (e.name === DEFAULT_ACCOUNT || validateAccountName(e.name)) continue;
    names.push(e.name);
  }
  return names.sort();
}

function readAccountsState() {
  const file = getAccountsStatePath();
  let raw = null;
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed;
    }
  } catch {}

  const accounts = {};
  accounts[DEFAULT_ACCOUNT] = normalizeEntry(raw?.accounts?.[DEFAULT_ACCOUNT]);

  if (raw?.accounts && typeof raw.accounts === 'object') {
    for (const [k, v] of Object.entries(raw.accounts)) {
      if (k === DEFAULT_ACCOUNT || validateAccountName(k)) continue;
      if (fs.existsSync(path.join(getAccountsRoot(), k))) {
        accounts[k] = normalizeEntry(v);
      }
    }
  }
  for (const name of discoverAccountDirs()) {
    if (!Object.hasOwn(accounts, name)) {
      accounts[name] = emptyEntry();
    }
  }

  const rawActive = typeof raw?.active === 'string' ? raw.active : DEFAULT_ACCOUNT;
  const active = Object.hasOwn(accounts, rawActive) ? rawActive : DEFAULT_ACCOUNT;
  return { active, accounts, persisted: Boolean(raw) };
}

function writeAccountsState(state) {
  const target = resolveWriteTarget(getAccountsStatePath());
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = path.join(dir, `.accounts-${randomUUID()}.tmp`);
  const payload = { active: state.active, accounts: state.accounts };
  try {
    fs.writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, target);
  } finally {
    if (fs.existsSync(temp)) {
      try { fs.unlinkSync(temp); } catch {}
    }
  }
}

function buildAccountInfo(name, entry, activeName, nowEpoch) {
  const isDefault = name === DEFAULT_ACCOUNT;
  const codexHome = getAccountCodexHome(name);
  const meta = readAuthMeta(codexHome);
  const cooldownUntil = entry.cooldown_until && entry.cooldown_until > nowEpoch ? entry.cooldown_until : null;
  const inCooldown = cooldownUntil !== null;
  return {
    name,
    is_default: isDefault,
    active: name === activeName,
    codex_home: codexHome,
    logged_in: meta.logged_in,
    auth_mode: meta.auth_mode,
    email: meta.email,
    plan: meta.plan,
    in_cooldown: inCooldown,
    cooldown_until: cooldownUntil,
    cooldown_until_local: cooldownUntil ? formatLocalEpoch(cooldownUntil) : null,
    ready: meta.logged_in && !inCooldown,
    last_used_at: entry.last_used_at,
    last_error: inCooldown ? entry.last_error : null,
  };
}

export function nextAutoAccountName() {
  const state = readAccountsState();
  const names = Object.keys(state.accounts);
  const defaultMeta = readAuthMeta(getDefaultCodexHome());
  if (!defaultMeta.logged_in && names.length === 1) {
    return DEFAULT_ACCOUNT;
  }
  for (let i = 2; i < 1000; i++) {
    const cand = `account-${i}`;
    if (!Object.hasOwn(state.accounts, cand)) return cand;
  }
  return `account-${Date.now()}`;
}

export function listAccounts({ nowEpoch = Math.floor(Date.now() / 1000) } = {}) {
  const state = readAccountsState();
  const items = Object.entries(state.accounts).map(([name, entry]) =>
    buildAccountInfo(name, entry, state.active, nowEpoch),
  );
  const loggedInCount = items.filter((a) => a.logged_in).length;
  const readyCount = items.filter((a) => a.ready).length;
  return {
    ok: true,
    active: state.active,
    accounts_dir: getAccountsRoot(),
    state_file: getAccountsStatePath(),
    total_count: items.length,
    logged_in_count: loggedInCount,
    ready_count: readyCount,
    accounts: items,
  };
}

/**
 * Resolve ordered candidate accounts for a Codex image run.
 * - Explicit `account` pins that single account (fails fast if unknown).
 * - Default mode starts with `active`, then rotates through remaining logged-in accounts.
 * - Preserves single-account / OS-keychain / mock-test compatibility when no named accounts exist.
 */
export function getCandidateAccounts({ account = null, nowEpoch = Math.floor(Date.now() / 1000) } = {}) {
  const state = readAccountsState();
  const names = Object.keys(state.accounts);
  const namedLoggedIn = names.filter((n) => n !== DEFAULT_ACCOUNT && readAuthMeta(getAccountCodexHome(n)).logged_in);

  if (account !== null && account !== undefined && String(account).trim() !== '') {
    const target = String(account).trim();
    const err = validateAccountName(target);
    if (err) return { ok: false, error: err };
    if (!Object.hasOwn(state.accounts, target)) {
      return {
        ok: false,
        error: {
          msg: `unknown account ${JSON.stringify(target)}`,
          fix: `run 'codex-image accounts' to list accounts or 'codex-image login ${target}' to add it`,
        },
      };
    }
    const info = buildAccountInfo(target, state.accounts[target], state.active, nowEpoch);
    if (!info.is_default && !info.logged_in) {
      return {
        ok: false,
        error: {
          msg: `account ${JSON.stringify(target)} is not logged in`,
          fix: `run 'codex-image login ${target}' first`,
        },
      };
    }
    return {
      ok: true,
      explicit: true,
      ready: info.in_cooldown ? [] : [info],
      cooling: info.in_cooldown ? [info] : [],
      all: [info],
      hasMultiple: false,
    };
  }

  const orderedNames = [state.active, ...names.filter((n) => n !== state.active)];
  const eligible = [];
  for (const n of orderedNames) {
    const info = buildAccountInfo(n, state.accounts[n], state.active, nowEpoch);
    // Keep default eligible when no named accounts exist (supports OS keychain & tests without auth.json)
    if (info.logged_in || (info.is_default && namedLoggedIn.length === 0)) {
      eligible.push(info);
    }
  }

  const ready = eligible.filter((a) => !a.in_cooldown);
  const cooling = eligible
    .filter((a) => a.in_cooldown)
    .sort((a, b) => (a.cooldown_until ?? Infinity) - (b.cooldown_until ?? Infinity));

  return {
    ok: true,
    explicit: false,
    ready,
    cooling,
    all: eligible,
    hasMultiple: eligible.length > 1,
  };
}

export function registerLoggedInAccount(name, { activate = false } = {}) {
  const err = validateAccountName(name);
  if (err) return { ok: false, errors: [err] };
  const state = readAccountsState();
  const nowIso = new Date().toISOString();
  const prev = state.accounts[name] || emptyEntry();
  state.accounts[name] = {
    added_at: prev.added_at || nowIso,
    cooldown_until: null,
    last_used_at: prev.last_used_at,
    last_error: null,
  };

  const nowEpoch = Math.floor(Date.now() / 1000);
  const activeInfo = buildAccountInfo(state.active, state.accounts[state.active] || emptyEntry(), state.active, nowEpoch);
  if (activate || !activeInfo.ready) {
    state.active = name;
  }
  writeAccountsState(state);
  return { ok: true, account: name, active: state.active };
}

export function markAccountCooldown(name, { resetsAtEpoch = null, error = null, nowEpoch = Math.floor(Date.now() / 1000) } = {}) {
  const state = readAccountsState();
  if (!Object.hasOwn(state.accounts, name)) {
    if (name === DEFAULT_ACCOUNT) state.accounts[DEFAULT_ACCOUNT] = emptyEntry();
    else return;
  }
  const hasMultiple = Object.keys(state.accounts).length > 1;
  // Don't create accounts.json on disk for untouched single-account setups unless already persisted
  if (!hasMultiple && !state.persisted) return;

  const until = Number.isFinite(resetsAtEpoch) && resetsAtEpoch > nowEpoch
    ? Math.floor(resetsAtEpoch)
    : nowEpoch + DEFAULT_COOLDOWN_SEC;
  state.accounts[name] = {
    ...state.accounts[name],
    cooldown_until: until,
    last_error: error ? String(error).slice(0, 300) : 'usage limit reached',
  };

  if (state.active === name) {
    const nextReady = Object.keys(state.accounts).find((cand) => {
      if (cand === name) return false;
      const info = buildAccountInfo(cand, state.accounts[cand], state.active, nowEpoch);
      return info.ready;
    });
    if (nextReady) state.active = nextReady;
  }
  try {
    writeAccountsState(state);
  } catch {}
}

export function markAccountUsed(name, { nowEpoch = Math.floor(Date.now() / 1000), updateActive = true } = {}) {
  const state = readAccountsState();
  if (!Object.hasOwn(state.accounts, name)) return;
  const hasMultiple = Object.keys(state.accounts).length > 1;
  if (!hasMultiple && !state.persisted) return;

  const entry = state.accounts[name];
  const inCooldown = Boolean(entry.cooldown_until && entry.cooldown_until > nowEpoch);
  state.accounts[name] = {
    ...entry,
    cooldown_until: inCooldown ? entry.cooldown_until : null,
    last_used_at: new Date(nowEpoch * 1000).toISOString(),
    last_error: inCooldown ? entry.last_error : null,
  };
  if (updateActive && !inCooldown) {
    state.active = name;
  }
  try {
    writeAccountsState(state);
  } catch {}
}

export function setActiveAccount(name) {
  const target = String(name ?? '').trim();
  const err = validateAccountName(target);
  if (err) return { ok: false, errors: [err] };
  const state = readAccountsState();
  if (!Object.hasOwn(state.accounts, target)) {
    return {
      ok: false,
      errors: [{ msg: `unknown account ${JSON.stringify(target)}`, fix: `run 'codex-image login ${target}' to add it` }],
    };
  }
  const info = buildAccountInfo(target, state.accounts[target], state.active, Math.floor(Date.now() / 1000));
  if (!info.is_default && !info.logged_in) {
    return {
      ok: false,
      errors: [{ msg: `account ${JSON.stringify(target)} is not logged in`, fix: `run 'codex-image login ${target}' first` }],
    };
  }
  state.active = target;
  writeAccountsState(state);
  return { ...listAccounts(), switched_to: target };
}

export function removeAccount(name) {
  const target = String(name ?? '').trim();
  const err = validateAccountName(target);
  if (err) return { ok: false, errors: [err] };
  if (target === DEFAULT_ACCOUNT) {
    return {
      ok: false,
      errors: [{
        msg: 'cannot remove the built-in "default" account (~/.codex)',
        fix: 'run `codex logout` if you want to sign out of ~/.codex',
      }],
    };
  }
  const state = readAccountsState();
  const dir = getAccountCodexHome(target);
  const exists = Object.hasOwn(state.accounts, target) || fs.existsSync(dir);
  if (!exists) {
    return {
      ok: false,
      errors: [{ msg: `account ${JSON.stringify(target)} does not exist`, fix: 'run `codex-image accounts` to inspect saved accounts' }],
    };
  }
  try {
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    return { ok: false, errors: [{ msg: `failed to remove account dir: ${e.message}` }] };
  }
  delete state.accounts[target];
  if (state.active === target) {
    const named = Object.keys(state.accounts)
      .filter((k) => k !== DEFAULT_ACCOUNT)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const nextLoggedIn = named.find((k) => readAuthMeta(getAccountCodexHome(k)).logged_in);
    state.active = nextLoggedIn || named[0] || DEFAULT_ACCOUNT;
  }
  writeAccountsState(state);
  return { ...listAccounts(), removed: target };
}

export function clearAccountCooldown(name = null) {
  const state = readAccountsState();
  if (name !== null && name !== undefined && String(name).trim() !== '') {
    const target = String(name).trim();
    const err = validateAccountName(target);
    if (err) return { ok: false, errors: [err] };
    if (!Object.hasOwn(state.accounts, target)) {
      return { ok: false, errors: [{ msg: `unknown account ${JSON.stringify(target)}` }] };
    }
    state.accounts[target] = { ...state.accounts[target], cooldown_until: null, last_error: null };
  } else {
    for (const k of Object.keys(state.accounts)) {
      state.accounts[k] = { ...state.accounts[k], cooldown_until: null, last_error: null };
    }
  }
  writeAccountsState(state);
  return listAccounts();
}
