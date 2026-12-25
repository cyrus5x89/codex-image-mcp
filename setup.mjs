#!/usr/bin/env bun
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setOutDir } from './src/config.mjs';
import { expandHome, hasControlPathChars } from './src/image.mjs';

const SERVER_NAME = 'codex-image';
const repo = path.dirname(fileURLToPath(import.meta.url));
const realRepo = fs.realpathSync(repo);
const mcpPath = path.resolve(repo, 'scripts/mcp.mjs');
const cliPath = path.resolve(repo, 'scripts/cli.mjs');
const skillsSrcDir = path.resolve(repo, 'skills');

const HELP = `codex-image-mcp setup

Usage:
  bun setup.mjs [--all] [--dry-run] [--check] [--home <dir>] [--out <dir>] [--update]

Options:
  --all           Configure or check all 3 clients (Antigravity, OpenCode, Codex)
  --dry-run       Preview changes without writing files or symlinks
  --check         Verify CLI bin symlink, client MCP configs, and skill symlinks (read-only)
  --home <dir>    Override target home directory (default: current user home)
  --out <dir>     Set persistent default image output directory
  --update        Run git pull --ff-only, update configs/links, and run test suite
  -h, --help      Show this help
`;

function resolveRuntimePath(homeDir) {
  if (process.env.CODEX_IMAGE_RUNTIME_BIN) return process.env.CODEX_IMAGE_RUNTIME_BIN;
  if (process.env.CODEX_IMAGE_NODE_BIN) return process.env.CODEX_IMAGE_NODE_BIN;
  if (process.platform !== 'win32') {
    const stableBun = [path.join(homeDir, '.bun/bin/bun'), '/opt/homebrew/bin/bun', '/usr/local/bin/bun'].find((c) => {
      try { fs.accessSync(c, fs.constants.X_OK); return true; } catch { return false; }
    });
    if (stableBun) return stableBun;
  }
  return process.execPath;
}

function asObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object; refusing to overwrite it`);
  }
  return value;
}

function jsonConfig(text, keys, value, preserveKeys = []) {
  const data = asObject(text === null ? {} : JSON.parse(text), 'Config');
  let parent = data;
  for (const key of keys.slice(0, -1)) {
    if (!Object.hasOwn(parent, key)) parent[key] = {};
    parent = asObject(parent[key], key);
  }
  const leaf = keys.at(-1);
  const existing = parent[leaf];
  const merged = { ...value };
  if (preserveKeys.length > 0 && existing && typeof existing === 'object' && !Array.isArray(existing)) {
    for (const key of preserveKeys) {
      if (Object.hasOwn(existing, key)) merged[key] = existing[key];
    }
  }
  parent[leaf] = merged;
  const indent = text?.match(/\n([ \t]+)"/)?.[1] || '  ';
  const newline = text?.includes('\r\n') ? '\r\n' : '\n';
  return JSON.stringify(data, null, indent).replaceAll('\n', newline) + newline;
}

function scanTomlTables(text) {
  const tables = [];
  let state = null;
  let bracketDepth = 0;
  let offset = 0;
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) || []) {
    if (state === null && bracketDepth === 0) {
      const header = line.trim().match(/^(\[\[?)([^\]\r\n]+)(\]\]?)\s*(?:#.*)?$/);
      if (header && header[1].length === header[3].length) {
        const tokens = header[2].match(/"(?:\\.|[^"\\])*"|'[^']*'|[\w-]+/g) || [];
        const keys = tokens.map((key) =>
          key[0] === '"' ? JSON.parse(key) : key[0] === "'" ? key.slice(1, -1) : key,
        );
        tables.push({
          offset,
          target: header[1].length === 1 && keys.length === 2 && keys[0] === 'mcp_servers' && keys[1] === SERVER_NAME,
        });
      }
    }
    for (let i = 0; i < line.length; ) {
      if (state === null) {
        if (line[i] === '#') break;
        if (line[i] === '"' || line[i] === "'") {
          state = line.startsWith(line[i].repeat(3), i) ? line[i].repeat(3) : line[i];
          i += state.length;
        } else {
          if (line[i] === '[') bracketDepth++;
          else if (line[i] === ']' && bracketDepth > 0) bracketDepth--;
          i++;
        }
      } else if (state[0] === '"' && line[i] === '\\') {
        i += 2;
      } else if (line.startsWith(state, i)) {
        const quote = state[0];
        const multiline = state.length === 3;
        i += state.length;
        if (multiline) {
          for (let extra = 0; extra < 2 && line[i] === quote; extra++) i++;
        }
        state = null;
      } else {
        i++;
      }
    }
    offset += line.length;
  }
  return tables;
}

// Splice only the [mcp_servers.codex-image] table without touching unrelated TOML bytes or multiline strings.
function tomlConfig(text, runtimePath) {
  text ??= '';
  const tables = scanTomlTables(text);
  const matches = tables.filter((table) => table.target);
  if (matches.length > 1) throw new Error(`Duplicate mcp_servers.${SERVER_NAME} tables; refusing to edit`);
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const block = [
    `[mcp_servers.${SERVER_NAME}]`,
    `command = ${JSON.stringify(runtimePath.replaceAll('\\', '/'))}`,
    `args = [${JSON.stringify(mcpPath.replaceAll('\\', '/'))}]`,
    '',
    '',
  ].join(newline);

  if (!matches.length) return text + (text && !text.endsWith('\n') ? newline : '') + block;
  const start = tables.indexOf(matches[0]);
  return text.slice(0, matches[0].offset) + block + text.slice(tables[start + 1]?.offset ?? text.length);
}

function atomicWrite(plan) {
  const { target, before, after } = plan;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = path.join(path.dirname(target), `.codex-image-setup-${randomUUID()}.tmp`);
  try {
    const mode = before === null ? 0o600 : fs.statSync(target).mode & 0o777;
    fs.writeFileSync(temp, after, { flag: 'wx', mode });
    const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
    if (current !== before) throw new Error(`Config changed during setup: ${target}; retry`);
    fs.renameSync(temp, target);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

function readFlagValue(argv, index, name) {
  const a = argv[index];
  if (a === name) {
    const next = argv[index + 1];
    if (!next || next.startsWith('--')) {
      throw new Error(`Missing directory after ${name} (use ${name}=<dir> for paths starting with --)`);
    }
    return { value: next, nextIndex: index + 1 };
  }
  const value = a.slice(name.length + 1);
  if (!value) throw new Error(`Missing directory after ${name}=`);
  return { value, nextIndex: index };
}

function parseSetupArgs(argv) {
  const flags = new Set();
  let outDirArg = null;
  let homeArg = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out' || a.startsWith('--out=')) {
      const parsed = readFlagValue(argv, i, '--out');
      outDirArg = parsed.value;
      i = parsed.nextIndex;
    } else if (a === '--home' || a.startsWith('--home=')) {
      const parsed = readFlagValue(argv, i, '--home');
      homeArg = parsed.value;
      i = parsed.nextIndex;
    } else {
      flags.add(a);
    }
  }
  return {
    flags,
    outDirArg,
    homeArg,
    dryRun: flags.has('--dry-run'),
    check: flags.has('--check'),
    help: flags.has('-h') || flags.has('--help'),
  };
}

function lstatOrNull(file) {
  try {
    return fs.lstatSync(file);
  } catch {
    return null;
  }
}

function realpathOrNull(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return null;
  }
}

function existsOrSymlink(file) {
  return lstatOrNull(file) !== null;
}

function resolveClientTarget(file) {
  const st = lstatOrNull(file);
  if (st?.isSymbolicLink()) {
    try {
      return fs.realpathSync(file);
    } catch {
      return path.resolve(path.dirname(file), fs.readlinkSync(file));
    }
  }
  return file;
}

function listBundledSkills() {
  if (!fs.existsSync(skillsSrcDir)) return [];
  return fs.readdirSync(skillsSrcDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(skillsSrcDir, e.name, 'SKILL.md')))
    .map((e) => e.name)
    .sort();
}

function linkItem(src, dest, label, dryRun) {
  const realSrc = fs.realpathSync(src);
  const linkType = fs.statSync(src).isDirectory()
    ? (process.platform === 'win32' ? 'junction' : 'dir')
    : 'file';
  const st = lstatOrNull(dest);
  if (st && st.isSymbolicLink()) {
    if (realpathOrNull(dest) === realSrc) {
      console.log(`Unchanged ${label}: ${dest}`);
      return;
    }
    if (dryRun) {
      console.log(`Would update ${label} link: ${dest} -> ${src}`);
      return;
    }
    fs.unlinkSync(dest);
    fs.symlinkSync(src, dest, linkType);
    console.log(`Updated ${label} link: ${dest}`);
    return;
  }
  if (st) {
    console.log(`Skip existing non-symlink ${label}: ${dest}`);
    return;
  }
  if (dryRun) {
    console.log(`Would link ${label}: ${dest} -> ${src}`);
    return;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.symlinkSync(src, dest, linkType);
  console.log(`Linked ${label}: ${dest}`);
}

function isInsideRoot(targetPath, rootPath) {
  const rel = path.relative(rootPath, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function checkClientConfig(client, target) {
  if (!fs.existsSync(target)) return `missing config: ${target}`;
  let text;
  try {
    text = fs.readFileSync(target, 'utf8');
  } catch (err) {
    return `unreadable config ${target}: ${err.message}`;
  }
  if (client.keys) {
    let data;
    try {
      data = asObject(JSON.parse(text), 'Config');
    } catch (err) {
      return `invalid JSON in ${target}: ${err.message}`;
    }
    let cur = data;
    for (const key of client.keys) {
      if (!cur || typeof cur !== 'object' || Array.isArray(cur) || !Object.hasOwn(cur, key)) {
        return `missing ${client.keys.join('.')} in ${target}`;
      }
      cur = cur[key];
    }
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) {
      return `invalid ${client.keys.join('.')} entry in ${target}`;
    }
    if (client.name === 'opencode') {
      if (cur.type !== 'local' || !Array.isArray(cur.command) || !cur.command.includes(mcpPath)) {
        return `stale OpenCode MCP entry in ${target} (expected ${mcpPath})`;
      }
    } else if (typeof cur.command !== 'string' || !Array.isArray(cur.args) || !cur.args.includes(mcpPath)) {
      return `stale MCP entry in ${target} (expected ${mcpPath})`;
    }
    return null;
  }
  const tables = scanTomlTables(text);
  const matches = tables.filter((table) => table.target);
  if (matches.length === 0) return `missing [mcp_servers.${SERVER_NAME}] in ${target}`;
  if (matches.length > 1) return `duplicate [mcp_servers.${SERVER_NAME}] tables in ${target}`;
  const startIdx = tables.indexOf(matches[0]);
  const slice = text.slice(matches[0].offset, tables[startIdx + 1]?.offset ?? text.length);
  const wantArg = JSON.stringify(mcpPath.replaceAll('\\', '/'));
  if (!slice.includes(wantArg)) {
    return `stale [mcp_servers.${SERVER_NAME}] in ${target} (expected ${wantArg})`;
  }
  return null;
}

function checkSkillReferences(skillDest) {
  const issues = [];
  const refsDir = path.join(skillDest, 'references');
  if (!fs.existsSync(refsDir)) return issues;
  for (const entry of fs.readdirSync(refsDir, { withFileTypes: true })) {
    if (!entry.isSymbolicLink()) continue;
    const full = path.join(refsDir, entry.name);
    const resolved = realpathOrNull(full);
    if (!resolved) {
      issues.push(`broken reference symlink: ${full}`);
    } else if (!isInsideRoot(resolved, realRepo)) {
      issues.push(`reference symlink escapes repo: ${full} -> ${resolved}`);
    }
  }
  return issues;
}

function runCheck(home, selectedClients, skillNames) {
  const issues = [];
  const record = (ok, label, detail) => {
    if (ok) console.log(`OK ${label}: ${detail}`);
    else {
      console.log(`FAIL ${label}: ${detail}`);
      issues.push(`${label}: ${detail}`);
    }
  };

  if (process.platform !== 'win32') {
    let execOk = false;
    try {
      fs.accessSync(cliPath, fs.constants.X_OK);
      execOk = true;
    } catch {}
    record(execOk, 'cli-exec', execOk ? cliPath : `${cliPath} is not executable`);
  }

  const binDest = path.join(home, '.local/bin/codex-image');
  const realCli = fs.realpathSync(cliPath);
  const binSt = lstatOrNull(binDest);
  const binOk = Boolean(binSt?.isSymbolicLink() && realpathOrNull(binDest) === realCli);
  record(binOk, 'bin', binOk ? `${binDest} -> ${cliPath}` : `${binDest} must symlink to ${cliPath}`);

  for (const client of selectedClients) {
    const target = resolveClientTarget(path.join(home, client.file));
    const cfgErr = checkClientConfig(client, target);
    record(!cfgErr, `config(${client.name})`, cfgErr || target);

    if (client.skillsDir) {
      const destRoot = path.join(home, client.skillsDir);
      for (const skillName of skillNames) {
        const src = path.join(skillsSrcDir, skillName);
        const dest = path.join(destRoot, skillName);
        const st = lstatOrNull(dest);
        const ok = Boolean(st?.isSymbolicLink() && realpathOrNull(dest) === fs.realpathSync(src));
        record(ok, `skill(${client.name}/${skillName})`, ok ? dest : `${dest} must symlink to ${src}`);
        if (ok) {
          for (const refErr of checkSkillReferences(dest)) {
            record(false, `ref(${client.name}/${skillName})`, refErr);
          }
        }
      }
    }
  }

  if (issues.length > 0) {
    throw new Error(`Check failed (${issues.length} issue${issues.length === 1 ? '' : 's'})`);
  }
  console.log(`Check passed: bin + ${selectedClients.length} client(s) x ${skillNames.length} skill(s)`);
}

function expandForHome(p, homeDir) {
  const s = String(p || '');
  if (s === '~') return homeDir;
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(homeDir, s.slice(2));
  return expandHome(s);
}

function run() {
  const { flags, outDirArg, homeArg, dryRun, check, help } = parseSetupArgs(process.argv.slice(2));
  if (help) {
    process.stdout.write(HELP);
    return;
  }
  for (const flag of flags) {
    if (!['--all', '--update', '--dry-run', '--check', '-h', '--help'].includes(flag)) {
      throw new Error(`Unknown option: ${flag}`);
    }
  }
  if (check && (flags.has('--update') || outDirArg !== null)) {
    throw new Error('--check cannot be combined with --update or --out');
  }
  if (outDirArg !== null && (!outDirArg.trim() || hasControlPathChars(outDirArg))) {
    throw new Error('Invalid --out directory path');
  }
  if (homeArg !== null && (!homeArg.trim() || hasControlPathChars(homeArg))) {
    throw new Error('Invalid --home directory path');
  }

  const home = homeArg !== null ? path.resolve(expandHome(homeArg)) : os.homedir();
  const runtimePath = resolveRuntimePath(home);

  if (!check && flags.has('--update')) {
    if (dryRun) console.log(`Would run: git pull --ff-only (in ${repo})`);
    else execFileSync('git', ['pull', '--ff-only'], { cwd: repo, stdio: 'inherit' });
  }
  if (!fs.existsSync(mcpPath)) throw new Error(`MCP entrypoint not found: ${mcpPath}`);
  if (!fs.existsSync(cliPath)) throw new Error(`CLI entrypoint not found: ${cliPath}`);

  const clients = [
    {
      name: 'antigravity',
      file: '.gemini/config/mcp_config.json',
      dir: '.gemini',
      skillsDir: '.gemini/config/skills',
      keys: ['mcpServers', SERVER_NAME],
      value: { command: runtimePath, args: [mcpPath], disabled: false },
      preserveKeys: [],
    },
    {
      name: 'opencode',
      file: '.config/opencode/opencode.json',
      dir: '.config/opencode',
      skillsDir: '.config/opencode/skills',
      keys: ['mcp', 'servers', SERVER_NAME],
      value: { type: 'local', command: [runtimePath, mcpPath] },
      preserveKeys: ['disabled', 'enabled'],
    },
    {
      name: 'codex',
      file: '.codex/config.toml',
      dir: '.codex',
      skillsDir: '.codex/skills',
    },
  ];

  const selectedClients = [];
  for (const client of clients) {
    const file = path.join(home, client.file);
    if (!flags.has('--all') && !existsOrSymlink(file) && !(client.dir && fs.existsSync(path.join(home, client.dir)))) {
      if (!check) console.log(`Skip (not installed): ${file}`);
      continue;
    }
    selectedClients.push(client);
  }

  const skillNames = listBundledSkills();
  if (check) {
    runCheck(home, selectedClients, skillNames);
    return;
  }

  // Parse and validate every selected client config before modifying any file or symlink.
  const plans = [];
  for (const client of selectedClients) {
    const target = resolveClientTarget(path.join(home, client.file));
    const before = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
    const after = client.keys
      ? jsonConfig(before, client.keys, client.value, client.preserveKeys)
      : tomlConfig(before, runtimePath);
    plans.push({ target, before, after });
  }

  for (const plan of plans) {
    if (plan.before === plan.after) console.log(`Unchanged: ${plan.target}`);
    else if (dryRun) console.log(`Would ${plan.before === null ? 'create' : 'update'}: ${plan.target}`);
    else {
      atomicWrite(plan);
      console.log(`Updated: ${plan.target}`);
    }
  }

  // Ensure scripts/cli.mjs is executable and symlinked to ~/.local/bin/codex-image
  if (!dryRun && process.platform !== 'win32') {
    fs.chmodSync(cliPath, 0o755);
  }
  linkItem(cliPath, path.join(home, '.local/bin/codex-image'), 'bin', dryRun);

  // Symlink bundled skills (codex-image, codex-image-login, codex-image-accounts) into detected client skill dirs
  for (const client of selectedClients) {
    if (!client.skillsDir) continue;
    const destRoot = path.join(home, client.skillsDir);
    for (const skillName of skillNames) {
      linkItem(path.join(skillsSrcDir, skillName), path.join(destRoot, skillName), 'skill', dryRun);
    }
  }

  if (outDirArg !== null) {
    const resolvedOut = path.resolve(expandForHome(outDirArg, home));
    if (dryRun) {
      console.log(`Would set default output dir: ${resolvedOut}`);
    } else {
      const prevCfgPath = process.env.CODEX_IMAGE_CONFIG_PATH;
      const overrideCfg = homeArg !== null && !process.env.CODEX_IMAGE_CONFIG_PATH && !process.env.XDG_CONFIG_HOME;
      if (overrideCfg) {
        process.env.CODEX_IMAGE_CONFIG_PATH = path.join(home, '.config/codex-image-mcp/config.json');
      }
      let saved;
      try {
        saved = setOutDir(resolvedOut);
      } finally {
        if (overrideCfg) {
          if (prevCfgPath === undefined) delete process.env.CODEX_IMAGE_CONFIG_PATH;
          else process.env.CODEX_IMAGE_CONFIG_PATH = prevCfgPath;
        }
      }
      if (!saved.ok) throw new Error(saved.errors?.[0]?.msg || 'Failed to save output directory');
      console.log(`Default output dir: ${saved.out_dir} (saved to ${saved.config_path})`);
    }
  }

  if (flags.has('--update')) {
    if (dryRun) console.log(`Would run: ${runtimePath} test test (in ${repo})`);
    else execFileSync(runtimePath, ['test', 'test'], { cwd: repo, stdio: 'inherit' });
  }
}

try {
  run();
} catch (error) {
  console.error(`Setup failed: ${error.message}`);
  process.exitCode = 1;
}
