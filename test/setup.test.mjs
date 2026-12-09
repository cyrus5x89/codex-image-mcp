import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const script = fileURLToPath(new URL('../setup.mjs', import.meta.url));
const mcp = fileURLToPath(new URL('../scripts/mcp.mjs', import.meta.url));
const names = [
  '.gemini/config/mcp_config.json',
  '.config/opencode/opencode.json',
  '.codex/config.toml',
  '.claude.json',
];

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-image-setup-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return {
    home,
    put(name, text) {
      const file = path.join(home, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    },
    read: (name) => fs.readFileSync(path.join(home, name), 'utf8'),
    run(...args) {
      return this.runWithEnv({}, ...args);
    },
    runWithEnv(env, ...args) {
      return spawnSync(process.execPath, [script, ...args], {
        encoding: 'utf8',
        env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_IMAGE_NODE_BIN: process.execPath, ...env },
      });
    },
  };
}

function success(result) {
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function checkConfigs(f, nodePath = process.execPath) {
  const anti = JSON.parse(f.read(names[0]));
  const open = JSON.parse(f.read(names[1]));
  const claude = JSON.parse(f.read(names[3]));
  assert.deepEqual(anti.mcpServers['codex-image'], { command: nodePath, args: [mcp], disabled: false });
  assert.deepEqual(open.mcp.servers['codex-image'], { type: 'local', command: [nodePath, mcp] });
  assert.deepEqual(claude.mcpServers['codex-image'], { type: 'stdio', command: nodePath, args: [mcp] });
  const toml = f.read(names[2]);
  assert(toml.includes(`command = ${JSON.stringify(nodePath.replaceAll('\\', '/'))}`));
  assert(toml.includes(`args = [${JSON.stringify(mcp.replaceAll('\\', '/'))}]`));
  assert.equal((toml.match(/^\[mcp_servers\.codex-image\]$/gm) || []).length, 1);
}

test('setup creates all four configs; dry-run writes nothing; reruns are idempotent', (t) => {
  const f = fixture(t);
  const preview = success(f.run('--all', '--dry-run'));
  for (const name of names) assert(preview.includes(path.join(f.home, name)));
  assert.deepEqual(fs.readdirSync(f.home), []);
  success(f.run('--all'));
  checkConfigs(f);
  const before = names.map(f.read);
  success(f.run('--all'));
  assert.deepEqual(names.map(f.read), before);
});

test('setup preserves unrelated JSON and exact other TOML tables including multiline strings and CRLF', (t) => {
  const f = fixture(t);
  const anti = { other: true, mcpServers: { keep: { command: 'keep' }, 'codex-image': { command: 'old' } } };
  const open = { mcp: { enabled: true, servers: { keep: { type: 'local', command: ['keep'] }, 'codex-image': {} } } };
  const claude = { mcpServers: { keep: { command: 'keep' }, 'codex-image': {} } };
  f.put(names[0], JSON.stringify(anti));
  f.put(names[1], JSON.stringify(open));
  f.put(names[3], JSON.stringify(claude));

  const prefix = '# keep comment\r\nnote = """\r\n[mcp_servers.codex-image]\r\nnot a table\r\n"""\r\n[mcp_servers.keep]\r\ncommand = "keep"\r\n\r\n';
  const suffix = '[mcp_servers.after]\r\ncommand = "after"\r\n';
  f.put(names[2], `${prefix}[mcp_servers."codex-image"] # replace\r\ncommand = "old"\r\nargs = []\r\n\r\n${suffix}`);

  success(f.run());
  const toml = f.read(names[2]);
  assert(toml.startsWith(prefix));
  assert(toml.endsWith(suffix));
  assert(!toml.includes('command = "old"'));
  assert(!/(?<!\r)\n/.test(toml));

  const snapshot = names.map(f.read);
  success(f.run());
  assert.deepEqual(names.map(f.read), snapshot);
});

test('setup refuses malformed JSON before modifying any config', (t) => {
  const f = fixture(t);
  f.put(names[0], '{}');
  f.put(names[1], '{broken');
  const res = f.run('--all');
  assert.notEqual(res.status, 0);
  assert.equal(f.read(names[0]), '{}');
  assert(!fs.existsSync(path.join(f.home, names[2])));
});

test('setup --out saves default output dir and respects --dry-run', (t) => {
  const f = fixture(t);
  const targetDir = path.join(f.home, 'MyRenders');
  const dryOut = success(f.run('--out', targetDir, '--dry-run'));
  assert.match(dryOut, /Would set default output dir:/);
  assert(!fs.existsSync(targetDir));
  assert(!fs.existsSync(path.join(f.home, '.config/codex-image-mcp/config.json')));

  success(f.runWithEnv({ XDG_CONFIG_HOME: '', CODEX_IMAGE_CONFIG_PATH: '' }, '--out', targetDir));
  assert(fs.existsSync(targetDir));
  const saved = JSON.parse(f.read('.config/codex-image-mcp/config.json'));
  assert.equal(saved.out_dir, targetDir);

  // --out followed immediately by --dry-run must fail cleanly without writing files
  const badFlag = f.run('--out', '--dry-run');
  assert.notEqual(badFlag.status, 0);
  assert.match(badFlag.stderr, /Setup failed: Missing directory after --out/);
  assert(!fs.existsSync(path.join(f.home, '--dry-run')));
});

test('setup handles multiline TOML arrays and dangling config symlinks', (t) => {
  const f = fixture(t);
  const tomlWithArray = [
    '[mcp_servers.codex-image]',
    'command = "old"',
    'args = [',
    '  "[not_a_table]",',
    '  "arg2"',
    ']',
    '',
    '[mcp_servers.after]',
    'command = "after"',
    '',
  ].join('\n');
  f.put(names[2], tomlWithArray);

  // Dangling symlink for Claude config
  const realTarget = path.join(f.home, 'dotfiles', 'claude.json');
  fs.mkdirSync(path.dirname(realTarget), { recursive: true });
  fs.symlinkSync(realTarget, path.join(f.home, '.claude.json'));

  success(f.run());
  const updatedToml = f.read(names[2]);
  assert(!updatedToml.includes('[not_a_table]'));
  assert(updatedToml.includes('[mcp_servers.after]'));
  assert(fs.lstatSync(path.join(f.home, '.claude.json')).isSymbolicLink());
  assert(fs.existsSync(realTarget));
  assert.equal(JSON.parse(fs.readFileSync(realTarget, 'utf8')).mcpServers['codex-image'].type, 'stdio');
});
