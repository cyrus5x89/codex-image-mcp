import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const script = fileURLToPath(new URL('../setup.mjs', import.meta.url));
const repoDir = path.dirname(script);
const mcp = fileURLToPath(new URL('../scripts/mcp.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../scripts/cli.mjs', import.meta.url));
const skillsRoot = path.join(repoDir, 'skills');
const expectedSkills = ['codex-image', 'codex-image-accounts', 'codex-image-login'];
const skillDirs = [
  '.gemini/config/skills',
  '.config/opencode/skills',
  '.codex/skills',
];
const names = [
  '.gemini/config/mcp_config.json',
  '.config/opencode/opencode.json',
  '.codex/config.toml',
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
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

function checkConfigs(f, nodePath = process.execPath, homeDir = f.home) {
  const read = (rel) => fs.readFileSync(path.join(homeDir, rel), 'utf8');
  const anti = JSON.parse(read(names[0]));
  const open = JSON.parse(read(names[1]));
  assert.deepEqual(anti.mcpServers['codex-image'], { command: nodePath, args: [mcp], disabled: false });
  assert.deepEqual(open.mcp.servers['codex-image'], { type: 'local', command: [nodePath, mcp] });
  const toml = read(names[2]);
  assert(toml.includes(`command = ${JSON.stringify(nodePath.replaceAll('\\', '/'))}`));
  assert(toml.includes(`args = [${JSON.stringify(mcp.replaceAll('\\', '/'))}]`));
  assert.equal((toml.match(/^\[mcp_servers\.codex-image\]$/gm) || []).length, 1);
  assert(!fs.existsSync(path.join(homeDir, '.claude.json')));
}

function checkBinAndSkills(homeDir) {
  const binLink = path.join(homeDir, '.local/bin/codex-image');
  assert.equal(fs.lstatSync(binLink).isSymbolicLink(), true, 'expected bin symlink');
  assert.equal(fs.realpathSync(binLink), fs.realpathSync(cli));

  const sharedRefReal = fs.realpathSync(path.join(skillsRoot, 'codex-image/references/accounts-and-login.md'));
  for (const relDir of skillDirs) {
    for (const skillName of expectedSkills) {
      const dest = path.join(homeDir, relDir, skillName);
      assert.equal(fs.lstatSync(dest).isSymbolicLink(), true, `expected skill symlink at ${dest}`);
      assert.equal(fs.realpathSync(dest), fs.realpathSync(path.join(skillsRoot, skillName)));
      if (skillName !== 'codex-image') {
        const refLink = path.join(dest, 'references/accounts-and-login.md');
        assert.equal(fs.realpathSync(refLink), sharedRefReal);
      }
    }
  }
}

test('setup creates all three configs, bin symlink, and 3x3 skill symlinks; dry-run writes nothing; reruns are idempotent', (t) => {
  const f = fixture(t);
  const preview = success(f.run('--all', '--dry-run'));
  for (const name of names) assert(preview.includes(path.join(f.home, name)));
  assert(preview.includes(path.join(f.home, '.local/bin/codex-image')));
  for (const relDir of skillDirs) {
    for (const skillName of expectedSkills) {
      assert(preview.includes(path.join(f.home, relDir, skillName)));
    }
  }
  assert.deepEqual(fs.readdirSync(f.home).filter((e) => e !== 'Library'), []);

  success(f.run('--all'));
  checkConfigs(f);
  checkBinAndSkills(f.home);

  const before = names.map(f.read);
  success(f.run('--all'));
  assert.deepEqual(names.map(f.read), before);
  checkBinAndSkills(f.home);
});

test('setup preserves unrelated JSON, OpenCode disabled/enabled keys, and exact other TOML tables including multiline strings and CRLF', (t) => {
  const f = fixture(t);
  const anti = { other: true, mcpServers: { keep: { command: 'keep' }, 'codex-image': { command: 'old' } } };
  const open = {
    mcp: {
      enabled: true,
      servers: {
        keep: { type: 'local', command: ['keep'] },
        'codex-image': { type: 'local', command: ['old'], enabled: false },
      },
    },
  };
  f.put(names[0], JSON.stringify(anti));
  f.put(names[1], JSON.stringify(open));

  const prefix = '# keep comment\r\nnote = """\r\n[mcp_servers.codex-image]\r\nnot a table\r\n"""\r\n[mcp_servers.keep]\r\ncommand = "keep"\r\n\r\n';
  const suffix = '[mcp_servers.after]\r\ncommand = "after"\r\n';
  f.put(names[2], `${prefix}[mcp_servers."codex-image"] # replace\r\ncommand = "old"\r\nargs = []\r\n\r\n${suffix}`);

  success(f.run());
  const openAfter = JSON.parse(f.read(names[1]));
  assert.deepEqual(openAfter.mcp.servers['codex-image'], {
    type: 'local',
    command: [process.execPath, mcp],
    enabled: false,
  });
  assert.equal(Object.hasOwn(openAfter.mcp.servers['codex-image'], 'disabled'), false);

  const toml = f.read(names[2]);
  assert(toml.startsWith(prefix));
  assert(toml.endsWith(suffix));
  assert(!toml.includes('command = "old"'));
  assert(!/(?<!\r)\n/.test(toml));
  checkBinAndSkills(f.home);

  const snapshot = names.map(f.read);
  success(f.run());
  assert.deepEqual(names.map(f.read), snapshot);

  // Also preserve explicit disabled: true on OpenCode entry
  openAfter.mcp.servers['codex-image'] = { type: 'local', command: ['old'], disabled: true };
  f.put(names[1], JSON.stringify(openAfter, null, 2));
  success(f.run());
  const openDisabled = JSON.parse(f.read(names[1]));
  assert.deepEqual(openDisabled.mcp.servers['codex-image'], {
    type: 'local',
    command: [process.execPath, mcp],
    disabled: true,
  });
});

test('setup refuses malformed JSON before modifying any config or symlinks', (t) => {
  const f = fixture(t);
  f.put(names[0], '{}');
  f.put(names[1], '{broken');
  const res = f.run('--all');
  assert.notEqual(res.status, 0);
  assert.equal(f.read(names[0]), '{}');
  assert(!fs.existsSync(path.join(f.home, names[2])));
  assert(!fs.existsSync(path.join(f.home, '.local/bin/codex-image')));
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

  // Dangling symlink for Antigravity config
  const realTarget = path.join(f.home, 'dotfiles', 'mcp_config.json');
  fs.mkdirSync(path.dirname(realTarget), { recursive: true });
  const agyConfig = path.join(f.home, '.gemini/config/mcp_config.json');
  fs.mkdirSync(path.dirname(agyConfig), { recursive: true });
  fs.symlinkSync(realTarget, agyConfig);

  success(f.run());
  const updatedToml = f.read(names[2]);
  assert(!updatedToml.includes('[not_a_table]'));
  assert(updatedToml.includes('[mcp_servers.after]'));
  assert(fs.lstatSync(agyConfig).isSymbolicLink());
  assert(fs.existsSync(realTarget));
  assert.equal(JSON.parse(fs.readFileSync(realTarget, 'utf8')).mcpServers['codex-image'].disabled, false);
});

test('setup --home isolates writes from HOME and --check verifies configs, bin, and 3x3 skill symlinks', (t) => {
  const f = fixture(t);
  const targetHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-image-flag-home-'));
  t.after(() => fs.rmSync(targetHome, { recursive: true, force: true }));

  // --help exits 0
  const helpOut = success(f.run('--help'));
  assert.match(helpOut, /--check/);
  assert.match(helpOut, /--home/);

  // --check before install fails cleanly and writes nothing
  const preCheck = f.run('--check', '--all', '--home', targetHome);
  assert.notEqual(preCheck.status, 0);
  assert.match(preCheck.stdout, /FAIL bin:/);
  assert.deepEqual(fs.readdirSync(targetHome), []);
  assert.deepEqual(fs.readdirSync(f.home).filter((e) => e !== 'Library'), []);

  // Install into --home (including --out ~/ScopedOut) while HOME points at f.home
  success(f.runWithEnv({ XDG_CONFIG_HOME: '', CODEX_IMAGE_CONFIG_PATH: '' }, '--all', '--home', targetHome, '--out', '~/ScopedOut'));
  assert.deepEqual(fs.readdirSync(f.home).filter((e) => e !== 'Library'), []);
  checkConfigs(f, process.execPath, targetHome);
  checkBinAndSkills(targetHome);
  const savedOut = JSON.parse(fs.readFileSync(path.join(targetHome, '.config/codex-image-mcp/config.json'), 'utf8'));
  assert.equal(savedOut.out_dir, path.join(targetHome, 'ScopedOut'));

  // --check passes with both --all and auto-detected clients
  const checkAll = success(f.run('--check', '--all', `--home=${targetHome}`));
  assert.match(checkAll, /Check passed: bin \+ 3 client\(s\) x 3 skill\(s\)/);
  success(f.run('--check', '--home', targetHome));

  // Missing bin symlink makes --check fail
  const binLink = path.join(targetHome, '.local/bin/codex-image');
  fs.unlinkSync(binLink);
  const missingBin = f.run('--check', '--home', targetHome);
  assert.notEqual(missingBin.status, 0);
  assert.match(missingBin.stdout, /FAIL bin:/);
  fs.symlinkSync(cli, binLink);
  success(f.run('--check', '--home', targetHome));

  // Replacing OpenCode skill symlink with a regular directory makes --check fail
  const ocLoginSkill = path.join(targetHome, '.config/opencode/skills/codex-image-login');
  fs.unlinkSync(ocLoginSkill);
  fs.mkdirSync(ocLoginSkill, { recursive: true });
  const badSkill = f.run('--check', '--home', targetHome);
  assert.notEqual(badSkill.status, 0);
  assert.match(badSkill.stdout, /FAIL skill\(opencode\/codex-image-login\):/);

  // Combining --check with --out fails fast
  const badCombo = f.run('--check', '--out', targetHome);
  assert.notEqual(badCombo.status, 0);
  assert.match(badCombo.stderr, /--check cannot be combined/);
});
