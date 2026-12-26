import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  clearAccountCooldown,
  getAccountCodexHome,
  getAccountsStatePath,
  listAccounts,
  markAccountCooldown,
  markAccountUsed,
  readAuthMeta,
  removeAccount,
  setActiveAccount,
  validateAccountName,
} from '../src/accounts.mjs';
import { loginCodex, QUOTA_EXIT } from '../src/codex.mjs';
import { runImage } from '../src/run.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cli.mjs', import.meta.url));

function makeFakeJwt(email, plan = 'plus') {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      email,
      'https://api.openai.com/auth': { chatgpt_plan_type: plan },
    }),
  ).toString('base64url');
  return `${header}.${payload}.sig`;
}

function writeFakeAuth(codexHome, email, plan = 'plus') {
  fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(codexHome, 'auth.json'),
    JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        id_token: makeFakeJwt(email, plan),
        access_token: 'fake-access-token',
        refresh_token: 'fake-refresh-token',
      },
    }),
    { mode: 0o600 },
  );
}

function makeFakeCodex(dir, scriptBody, fileName = 'fake-codex') {
  const bin = path.join(dir, process.platform === 'win32' ? `${fileName}.cmd` : fileName);
  if (process.platform === 'win32') {
    const js = path.join(dir, `${fileName}.mjs`);
    fs.writeFileSync(js, scriptBody);
    fs.writeFileSync(bin, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);
  } else {
    fs.writeFileSync(bin, `#!${process.execPath}\n${scriptBody}`, { mode: 0o755 });
  }
  return bin;
}

async function withEnv(overrides, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = Object.hasOwn(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('account name validation and auth metadata reader never expose secrets', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-acc-meta-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  for (const bad of ['', '   ', ' acc2 ', 'Acc2', 'acc2.', '../evil', 'a/b', 'a b', '.hidden', 'CON', 'nul.txt', 'a..b']) {
    assert.ok(validateAccountName(bad), `expected rejection for ${JSON.stringify(bad)}`);
  }
  for (const good of ['default', 'acc2', 'work-plus', 'team_1.a']) {
    assert.equal(validateAccountName(good), null, `expected acceptance for ${good}`);
  }

  writeFakeAuth(dir, 'alice@example.com', 'pro');
  const meta = readAuthMeta(dir);
  assert.deepEqual(meta, { logged_in: true, auth_mode: 'chatgpt', email: 'alice@example.com', plan: 'pro' });
  assert.equal(JSON.stringify(meta).includes('fake-access-token'), false);
  assert.equal(JSON.stringify(meta).includes('fake-refresh-token'), false);
});

test('loginCodex isolates CODEX_HOME, auto-names accounts, and manages active/remove state', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-acc-login-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const defaultHome = path.join(dir, 'default-codex');
  const cfgPath = path.join(dir, 'cfg', 'config.json');
  const logPath = path.join(dir, 'login-calls.jsonl');
  writeFakeAuth(defaultHome, 'main@example.com', 'plus');

  const fakeBin = makeFakeCodex(
    dir,
    `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const home = process.env.CODEX_HOME;
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, home }) + '\\n');
fs.mkdirSync(home, { recursive: true });
const tag = path.basename(home);
const payload = Buffer.from(JSON.stringify({ email: tag + '@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } })).toString('base64url');
fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: 'h.' + payload + '.s', access_token: 'tok-' + tag } }));
console.log('Signed in');
`,
  );

  await withEnv(
    {
      CODEX_HOME: defaultHome,
      CODEX_IMAGE_CONFIG_PATH: cfgPath,
      CODEX_IMAGE_ACCOUNTS_DIR: undefined,
      CODEX_IMAGE_CODEX_BIN: fakeBin,
      CODEX_IMAGE_CODEX_MODEL: '',
    },
    async () => {
      // Auto-name picks account-2 since default is already logged in
      const r1 = await loginCodex({ interactive: false });
      assert.equal(r1.ok, true, JSON.stringify(r1));
      assert.equal(r1.account, 'account-2');
      assert.equal(r1.email, 'account-2@example.com');
      assert.equal(r1.plan, 'plus');
      assert.equal(r1.active, 'default');

      // Non-interactive deviceAuth rejects fast with terminal hint
      const devBlocked = await loginCodex({ name: 'work', deviceAuth: true, interactive: false });
      assert.equal(devBlocked.ok, false);
      assert.match(devBlocked.errors[0].msg, /interactive terminal/);
      assert.equal(fs.existsSync(getAccountCodexHome('work')), false);

      // Explicit named account with activate
      const r2 = await loginCodex({ name: 'work', activate: true, interactive: false });
      assert.equal(r2.ok, true, JSON.stringify(r2));
      assert.equal(r2.account, 'work');
      assert.equal(r2.active, 'work');
      assert.equal(r2.ready_count, 3);

      const calls = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.deepEqual(calls[0].args, ['login', '-c', 'cli_auth_credentials_store=file']);
      assert.deepEqual(calls[1].args, ['login', '-c', 'cli_auth_credentials_store=file']);
      assert.equal(calls[1].home, getAccountCodexHome('work'));

      // Cannot remove built-in default
      assert.equal(removeAccount('default').ok, false);

      // Switch active and remove named account
      const switched = setActiveAccount('account-2');
      assert.equal(switched.ok, true);
      assert.equal(switched.active, 'account-2');

      const removed = removeAccount('work');
      assert.equal(removed.ok, true);
      assert.equal(removed.removed, 'work');
      assert.equal(fs.existsSync(getAccountCodexHome('work')), false);
      assert.equal(listAccounts().total_count, 2);
    },
  );
});

test('runImage auto-switches to next account on 429 quota, persists cooldown, skips on next run, and fails fast when all exhausted', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-acc-failover-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const defaultHome = path.join(dir, 'default-codex');
  const cfgPath = path.join(dir, 'cfg', 'config.json');
  const accountsRoot = path.join(dir, 'cfg', 'accounts');
  const acc2Home = path.join(accountsRoot, 'acc2');
  const callsPath = path.join(dir, 'exec-calls.jsonl');
  const behaviorPath = path.join(dir, 'behavior.json');

  writeFakeAuth(defaultHome, 'one@example.com', 'plus');
  writeFakeAuth(acc2Home, 'two@example.com', 'plus');

  const futureEpoch1 = Math.floor(Date.now() / 1000) + 7200;
  const futureEpoch2 = Math.floor(Date.now() / 1000) + 3600;
  fs.writeFileSync(
    behaviorPath,
    JSON.stringify({
      [defaultHome]: { mode: 'quota', resetsAt: futureEpoch1 },
      [acc2Home]: { mode: 'ok' },
    }),
  );

  const fakeBin = makeFakeCodex(
    dir,
    `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const home = process.env.CODEX_HOME;
const beh = JSON.parse(fs.readFileSync(${JSON.stringify(behaviorPath)}, 'utf8'))[home] || { mode: 'ok' };
fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify({ home, args, mode: beh.mode }) + '\\n');
if (beh.mode === 'quota') {
  console.error('429 Too Many Requests: usage_limit_reached {"resets_at": ' + beh.resetsAt + '}');
  process.exit(1);
}
if (beh.mode === 'auth') {
  console.error('401 Unauthorized: token_expired');
  process.exit(1);
}
const cwd = process.cwd();
const msg = fs.readFileSync(0, 'utf8');
const outMatch = msg.match(/copy the final PNG to \\.\\/([^\\s]+)/);
const outFile = path.join(cwd, outMatch[1]);
fs.mkdirSync(path.dirname(outFile), { recursive: true });
const png = Buffer.alloc(13000);
Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]).copy(png, 0);
png.writeUInt32BE(13, 8); png.write('IHDR', 12, 'ascii');
png.writeUInt32BE(1024, 16); png.writeUInt32BE(1024, 20);
fs.writeFileSync(outFile, png);
console.log(outFile);
`,
  );

  await withEnv(
    {
      CODEX_HOME: defaultHome,
      CODEX_IMAGE_CONFIG_PATH: cfgPath,
      CODEX_IMAGE_ACCOUNTS_DIR: undefined,
      CODEX_IMAGE_CODEX_BIN: fakeBin,
      CODEX_IMAGE_CODEX_MODEL: '',
    },
    async () => {
      // Run 1: default hits 429 -> automatically fails over to acc2 in the SAME call
      const res1 = await runImage({
        preset: 'logo-brand',
        request: 'clean geometric mountain icon',
        cwd: dir,
        out: path.join(dir, 'out'),
        name: 'mtn',
      });
      assert.equal(res1.ok, true, JSON.stringify(res1));
      assert.equal(res1.images.length, 1);
      assert.equal(res1.images[0].account, 'acc2');
      assert.deepEqual(res1.images[0].switched_from, ['default']);
      assert.ok(res1.warnings.some((w) => w.msg.includes('auto-switched')));

      const state1 = listAccounts();
      assert.equal(state1.active, 'acc2');
      assert.equal(state1.accounts.find((a) => a.name === 'default').in_cooldown, true);
      assert.equal(state1.accounts.find((a) => a.name === 'acc2').ready, true);

      // Run 2: starts directly on acc2 without calling cooled-down default at all
      const callsBefore2 = fs.readFileSync(callsPath, 'utf8').trim().split('\n').length;
      const res2 = await runImage({
        preset: 'logo-brand',
        request: 'clean geometric wave icon',
        cwd: dir,
        out: path.join(dir, 'out'),
        name: 'wave',
      });
      assert.equal(res2.ok, true, JSON.stringify(res2));
      assert.equal(res2.images[0].account, 'acc2');
      assert.equal(res2.images[0].switched_from, undefined);
      const newCalls2 = fs.readFileSync(callsPath, 'utf8').trim().split('\n').slice(callsBefore2).map((l) => JSON.parse(l));
      assert.equal(newCalls2.length, 1);
      assert.equal(newCalls2[0].home, acc2Home);
      assert.deepEqual(newCalls2[0].args, [
        'exec',
        '--ignore-user-config',
        '-m',
        'gpt-6.2-sol',
        '-c',
        'model_reasoning_effort=low',
        '-c',
        'model_provider=openai',
        '-c',
        'approval_policy=never',
        '-c',
        'cli_auth_credentials_store=file',
        '-s',
        'workspace-write',
        '--skip-git-repo-check',
        '-',
      ]);

      // Run 3: now acc2 ALSO hits quota -> returns quota exit 5 with earliest resets_at
      fs.writeFileSync(
        behaviorPath,
        JSON.stringify({
          [defaultHome]: { mode: 'quota', resetsAt: futureEpoch1 },
          [acc2Home]: { mode: 'quota', resetsAt: futureEpoch2 },
        }),
      );
      const res3 = await runImage({
        preset: 'logo-brand',
        request: 'sun icon',
        cwd: dir,
        out: path.join(dir, 'out'),
        name: 'sun',
      });
      assert.equal(res3.ok, false);
      assert.equal(res3.quota, true);
      assert.equal(res3.exit, QUOTA_EXIT);
      assert.match(res3.errors[0].msg, /all 2 Codex accounts hit usage limit/);

      // Run 4: both accounts in cooldown -> fails fast BEFORE spawning codex or creating new output dir
      const callsBefore4 = fs.readFileSync(callsPath, 'utf8').trim().split('\n').length;
      const untouchedOut = path.join(dir, 'out-never-created');
      const res4 = await runImage({
        preset: 'logo-brand',
        request: 'moon icon',
        cwd: dir,
        out: untouchedOut,
        name: 'moon',
      });
      assert.equal(res4.ok, false);
      assert.equal(res4.quota, true);
      assert.equal(res4.exit, QUOTA_EXIT);
      assert.equal(fs.existsSync(untouchedOut), false);
      assert.equal(fs.readFileSync(callsPath, 'utf8').trim().split('\n').length, callsBefore4);

      // Clear cooldown & test auth error failover (acc2 returns 401 -> switches to default)
      clearAccountCooldown();
      fs.writeFileSync(
        behaviorPath,
        JSON.stringify({
          [defaultHome]: { mode: 'ok' },
          [acc2Home]: { mode: 'auth' },
        }),
      );
      const res5 = await runImage({
        preset: 'logo-brand',
        request: 'star icon',
        cwd: dir,
        out: path.join(dir, 'out'),
        name: 'star',
      });
      assert.equal(res5.ok, true, JSON.stringify(res5));
      assert.equal(res5.images[0].account, 'default');
      assert.deepEqual(res5.images[0].switched_from, ['acc2']);
      assert.ok(res5.warnings.some((w) => w.msg.includes('acc2 (auth)')));

      // Explicit unknown account rejected fast
      const badAcc = await runImage({
        preset: 'logo-brand',
        request: 'dot',
        account: 'nonexistent',
        cwd: dir,
        out: path.join(dir, 'never-bad'),
        name: 'dot',
      });
      assert.equal(badAcc.ok, false);
      assert.match(badAcc.errors[0].msg, /unknown account/);
      assert.equal(fs.existsSync(path.join(dir, 'never-bad')), false);
    },
  );
});

test('CLI supports login and accounts subcommands end-to-end', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-acc-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const defaultHome = path.join(dir, 'default-codex');
  const cfgPath = path.join(dir, 'cfg', 'config.json');
  writeFakeAuth(defaultHome, 'cli-main@example.com', 'plus');

  const fakeBin = makeFakeCodex(
    dir,
    `
import fs from 'node:fs';
import path from 'node:path';
const home = process.env.CODEX_HOME;
fs.mkdirSync(home, { recursive: true });
const payload = Buffer.from(JSON.stringify({ email: 'cli-acc2@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'pro' } })).toString('base64url');
fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: 'h.' + payload + '.s', access_token: 'tok' } }));
`,
  );

  const env = {
    ...process.env,
    CODEX_HOME: defaultHome,
    CODEX_IMAGE_CONFIG_PATH: cfgPath,
    CODEX_IMAGE_CODEX_BIN: fakeBin,
  };

  const loginOut = JSON.parse(execFileSync(process.execPath, [cliPath, 'login', 'acc2', '--use'], { env, encoding: 'utf8' }));
  assert.equal(loginOut.ok, true);
  assert.equal(loginOut.account, 'acc2');
  assert.equal(loginOut.active, 'acc2');
  assert.equal(loginOut.email, 'cli-acc2@example.com');

  const listText = execFileSync(process.execPath, [cliPath, 'accounts', '--text'], { env, encoding: 'utf8' });
  assert.match(listText, /\* acc2 \[ready\] — cli-acc2@example\.com · pro/);
  assert.match(listText, /default \[ready\] — cli-main@example\.com · plus/);

  const rmOut = JSON.parse(execFileSync(process.execPath, [cliPath, 'accounts', 'remove', 'acc2'], { env, encoding: 'utf8' }));
  assert.equal(rmOut.ok, true);
  assert.equal(rmOut.removed, 'acc2');
});

test('loginCodex cleans up ghost dir when exit 0 writes no auth.json, and accounts.json preserves symlinks', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-acc-edge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const defaultHome = path.join(dir, 'default-codex');
  const cfgDir = path.join(dir, 'cfg');
  const cfgPath = path.join(cfgDir, 'config.json');
  const realStatePath = path.join(dir, 'external-accounts.json');
  writeFakeAuth(defaultHome, 'main@example.com', 'plus');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(realStatePath, JSON.stringify({ active: 'default', accounts: {} }));
  fs.symlinkSync(realStatePath, path.join(cfgDir, 'accounts.json'));

  const emptyLoginBin = makeFakeCodex(dir, 'console.log("cancelled");');

  await withEnv(
    {
      CODEX_HOME: defaultHome,
      CODEX_IMAGE_CONFIG_PATH: cfgPath,
      CODEX_IMAGE_ACCOUNTS_DIR: undefined,
      CODEX_IMAGE_CODEX_BIN: emptyLoginBin,
    },
    async () => {
      const ghostRes = await loginCodex({ name: 'ghost', interactive: false });
      assert.equal(ghostRes.ok, false);
      assert.match(ghostRes.errors[0].msg, /no credentials were saved/);
      assert.equal(fs.existsSync(getAccountCodexHome('ghost')), false);
      assert.equal(listAccounts().total_count, 1);

      // Symlinked accounts.json stays a symlink after state updates
      writeFakeAuth(getAccountCodexHome('acc2'), 'two@example.com', 'plus');
      const sw = setActiveAccount('acc2');
      assert.equal(sw.ok, true);
      assert.equal(fs.lstatSync(getAccountsStatePath()).isSymbolicLink(), true);
      assert.equal(JSON.parse(fs.readFileSync(realStatePath, 'utf8')).active, 'acc2');
    },
  );
});

test('concurrent batch preserves resets_at & active state, and pinned --account does not flip active or mislabel quota', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-acc-batch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const defaultHome = path.join(dir, 'default-codex');
  const cfgPath = path.join(dir, 'cfg', 'config.json');
  const acc2Home = path.join(dir, 'cfg', 'accounts', 'acc2');
  const behaviorPath = path.join(dir, 'behavior.json');
  writeFakeAuth(defaultHome, 'one@example.com', 'plus');
  writeFakeAuth(acc2Home, 'two@example.com', 'plus');

  const futureEpoch = Math.floor(Date.now() / 1000) + 5400;
  fs.writeFileSync(
    behaviorPath,
    JSON.stringify({
      [defaultHome]: { mode: 'ok' },
      [acc2Home]: { mode: 'quota', resetsAt: futureEpoch },
    }),
  );

  const fakeBin = makeFakeCodex(
    dir,
    `
import fs from 'node:fs';
import path from 'node:path';
const home = process.env.CODEX_HOME;
const beh = JSON.parse(fs.readFileSync(${JSON.stringify(behaviorPath)}, 'utf8'))[home] || { mode: 'ok' };
if (beh.mode === 'quota') {
  console.error('429 Too Many Requests: usage_limit_reached {"resets_at": ' + beh.resetsAt + '}');
  process.exit(1);
}
const cwd = process.cwd();
const msg = fs.readFileSync(0, 'utf8');
const outMatch = msg.match(/copy the final PNG to \\.\\/([^\\s]+)/);
const outFile = path.join(cwd, outMatch[1]);
fs.mkdirSync(path.dirname(outFile), { recursive: true });
const png = Buffer.alloc(13000);
Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]).copy(png, 0);
png.writeUInt32BE(13, 8); png.write('IHDR', 12, 'ascii');
png.writeUInt32BE(1024, 16); png.writeUInt32BE(1024, 20);
fs.writeFileSync(outFile, png);
console.log(outFile);
`,
  );

  await withEnv(
    {
      CODEX_HOME: defaultHome,
      CODEX_IMAGE_CONFIG_PATH: cfgPath,
      CODEX_IMAGE_ACCOUNTS_DIR: undefined,
      CODEX_IMAGE_CODEX_BIN: fakeBin,
      CODEX_IMAGE_CODEX_MODEL: '',
    },
    async () => {
      setActiveAccount('default');

      // 1. Pinned --account acc2 hits 429: reports single-account error (not "all 1 Codex accounts") and leaves active="default"
      const pinnedQuota = await runImage({
        preset: 'logo-brand',
        request: 'pinned quota test',
        account: 'acc2',
        cwd: dir,
        out: path.join(dir, 'out-pinned'),
        name: 'pq',
      });
      assert.equal(pinnedQuota.ok, false);
      assert.equal(pinnedQuota.quota, true);
      assert.equal(pinnedQuota.errors[0].msg.includes('all 1 Codex accounts'), false, pinnedQuota.errors[0].msg);
      assert.ok(pinnedQuota.errors[0].resets_at);
      assert.equal(listAccounts().active, 'default');

      // 2. Pinned --account acc2 succeeds: leaves active="default" unchanged
      clearAccountCooldown();
      fs.writeFileSync(
        behaviorPath,
        JSON.stringify({
          [defaultHome]: { mode: 'ok' },
          [acc2Home]: { mode: 'ok' },
        }),
      );
      const pinnedOk = await runImage({
        preset: 'logo-brand',
        request: 'pinned ok test',
        account: 'acc2',
        cwd: dir,
        out: path.join(dir, 'out-pinned-ok'),
        name: 'pok',
      });
      assert.equal(pinnedOk.ok, true);
      assert.equal(pinnedOk.images[0].account, 'acc2');
      assert.equal(listAccounts().active, 'default');

      // 3. markAccountUsed on a cooled-down account never reverts active or erases last_error
      markAccountCooldown('default', { resetsAtEpoch: futureEpoch, error: 'limit hit' });
      assert.equal(listAccounts().active, 'acc2');
      markAccountUsed('default');
      const afterLateFinish = listAccounts();
      assert.equal(afterLateFinish.active, 'acc2');
      assert.equal(afterLateFinish.accounts.find((a) => a.name === 'default').last_error, 'limit hit');

      // 4. n=4 batch where all accounts hit quota preserves resets_at on ALL 4 failed items (including worker 4)
      clearAccountCooldown();
      fs.writeFileSync(
        behaviorPath,
        JSON.stringify({
          [defaultHome]: { mode: 'quota', resetsAt: futureEpoch },
          [acc2Home]: { mode: 'quota', resetsAt: futureEpoch + 1200 },
        }),
      );
      const batch = await runImage({
        preset: 'logo-brand',
        request: 'batch quota test',
        n: 4,
        cwd: dir,
        out: path.join(dir, 'out-batch'),
        name: 'bq',
      });
      assert.equal(batch.ok, false);
      assert.equal(batch.quota, true);
      assert.equal(batch.errors.length, 4);
      for (const e of batch.errors) {
        assert.ok(e.resets_at, `expected resets_at on ${JSON.stringify(e)}`);
      }
    },
  );
});

test('removeAccount picks next remaining named account in natural order before falling back to default', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-acc-rm-order-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const defaultHome = path.join(dir, 'default-codex');
  const cfgPath = path.join(dir, 'cfg', 'config.json');
  const accountsRoot = path.join(dir, 'cfg', 'accounts');
  writeFakeAuth(defaultHome, 'main@example.com', 'plus');
  writeFakeAuth(path.join(accountsRoot, 'account-2'), 'two@example.com', 'plus');
  writeFakeAuth(path.join(accountsRoot, 'account-3'), 'three@example.com', 'plus');
  writeFakeAuth(path.join(accountsRoot, 'account-10'), 'ten@example.com', 'plus');

  await withEnv(
    {
      CODEX_HOME: defaultHome,
      CODEX_IMAGE_CONFIG_PATH: cfgPath,
      CODEX_IMAGE_ACCOUNTS_DIR: undefined,
    },
    async () => {
      setActiveAccount('account-2');
      const res1 = removeAccount('account-2');
      assert.equal(res1.ok, true);
      assert.equal(res1.active, 'account-3');

      const res2 = removeAccount('account-3');
      assert.equal(res2.ok, true);
      assert.equal(res2.active, 'account-10');

      const res3 = removeAccount('account-10');
      assert.equal(res3.ok, true);
      assert.equal(res3.active, 'default');
    },
  );
});
