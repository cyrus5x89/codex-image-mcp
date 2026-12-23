#!/bin/sh
':' //; [ "${FORCE_NODE:-0}" != "1" ] && [ -z "${NODE_OPTIONS:-}" ] && command -v bun >/dev/null 2>&1 && exec bun "$0" "$@"; exec node "$0" "$@"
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
const home = os.homedir();

function resolveRuntimePath() {
  if (process.env.CODEX_IMAGE_RUNTIME_BIN) return process.env.CODEX_IMAGE_RUNTIME_BIN;
  if (process.env.CODEX_IMAGE_NODE_BIN) return process.env.CODEX_IMAGE_NODE_BIN;
  if (process.platform !== 'win32') {
    if (process.env.FORCE_NODE !== '1') {
      const stableBun = [path.join(home, '.bun/bin/bun'), '/opt/homebrew/bin/bun', '/usr/local/bin/bun'].find((c) => {
        try { fs.accessSync(c, fs.constants.X_OK); return true; } catch { return false; }
      });
      if (stableBun) return stableBun;
    }
    let realExec = process.execPath;
    try { realExec = fs.realpathSync(process.execPath); } catch {}
    const stable = [path.join(home, '.local/bin/node'), '/opt/homebrew/bin/node', '/usr/local/bin/node'].find((c) => {
      try {
        return fs.realpathSync(c) === realExec;
      } catch {
        return false;
      }
    });
    if (stable) return stable;
  }
  return process.execPath;
}

const runtimePath = resolveRuntimePath();
const mcpPath = path.resolve(repo, 'scripts/mcp.mjs');
const skillsSrcDir = path.resolve(repo, 'skills');

function asObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object; refusing to overwrite it`);
  }
  return value;
}

function jsonConfig(text, keys, value) {
  const data = asObject(text === null ? {} : JSON.parse(text), 'Config');
  let parent = data;
  for (const key of keys.slice(0, -1)) {
    if (!Object.hasOwn(parent, key)) parent[key] = {};
    parent = asObject(parent[key], key);
  }
  parent[keys.at(-1)] = value;
  const indent = text?.match(/\n([ \t]+)"/)?.[1] || '  ';
  const newline = text?.includes('\r\n') ? '\r\n' : '\n';
  return JSON.stringify(data, null, indent).replaceAll('\n', newline) + newline;
}

// Splice only the [mcp_servers.codex-image] table without touching unrelated TOML bytes or multiline strings.
function tomlConfig(text) {
  text ??= '';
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

function parseSetupArgs(argv) {
  const flags = new Set();
  let outDirArg = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) {
        throw new Error('Missing directory after --out (use --out=<dir> for paths starting with --)');
      }
      outDirArg = next;
    } else if (a.startsWith('--out=')) {
      outDirArg = a.slice('--out='.length);
      if (!outDirArg) throw new Error('Missing directory after --out=');
    } else {
      flags.add(a);
    }
  }
  return { flags, outDirArg, dryRun: flags.has('--dry-run') };
}

function existsOrSymlink(file) {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

function resolveClientTarget(file) {
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink()) {
      try {
        return fs.realpathSync(file);
      } catch {
        return path.resolve(path.dirname(file), fs.readlinkSync(file));
      }
    }
  } catch {}
  return file;
}

function run() {
  const { flags, outDirArg, dryRun } = parseSetupArgs(process.argv.slice(2));
  for (const flag of flags) {
    if (!['--all', '--update', '--dry-run'].includes(flag)) {
      throw new Error(`Unknown option: ${flag}`);
    }
  }
  if (outDirArg !== null && (!outDirArg.trim() || hasControlPathChars(outDirArg))) {
    throw new Error('Invalid --out directory path');
  }
  if (flags.has('--update')) {
    if (dryRun) console.log(`Would run: git pull --ff-only (in ${repo})`);
    else execFileSync('git', ['pull', '--ff-only'], { cwd: repo, stdio: 'inherit' });
  }
  if (!fs.existsSync(mcpPath)) throw new Error(`MCP entrypoint not found: ${mcpPath}`);

  const clients = [
    {
      file: '.gemini/config/mcp_config.json',
      dir: '.gemini',
      skillsDir: '.gemini/config/skills',
      keys: ['mcpServers', SERVER_NAME],
      value: { command: runtimePath, args: [mcpPath], disabled: false },
    },
    {
      file: '.config/opencode/opencode.json',
      dir: '.config/opencode',
      keys: ['mcp', 'servers', SERVER_NAME],
      value: { type: 'local', command: [runtimePath, mcpPath] },
    },
    {
      file: '.codex/config.toml',
      dir: '.codex',
      skillsDir: '.codex/skills',
    },
  ];

  // Parse and validate every selected client config before modifying any file.
  const plans = [];
  const selectedSkillDirs = [];
  for (const client of clients) {
    const file = path.join(home, client.file);
    if (!flags.has('--all') && !existsOrSymlink(file) && !(client.dir && fs.existsSync(path.join(home, client.dir)))) {
      console.log(`Skip (not installed): ${file}`);
      continue;
    }
    const target = resolveClientTarget(file);
    const before = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
    const after = client.keys ? jsonConfig(before, client.keys, client.value) : tomlConfig(before);
    plans.push({ target, before, after });
    if (client.skillsDir) selectedSkillDirs.push(path.join(home, client.skillsDir));
  }

  for (const plan of plans) {
    if (plan.before === plan.after) console.log(`Unchanged: ${plan.target}`);
    else if (dryRun) console.log(`Would ${plan.before === null ? 'create' : 'update'}: ${plan.target}`);
    else {
      atomicWrite(plan);
      console.log(`Updated: ${plan.target}`);
    }
  }

  // Symlink bundled skills (codex-image, codex-image-login, codex-image-accounts) into detected client skill dirs
  if (fs.existsSync(skillsSrcDir)) {
    const skillNames = fs.readdirSync(skillsSrcDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(skillsSrcDir, e.name, 'SKILL.md')))
      .map((e) => e.name)
      .sort();
    for (const destRoot of selectedSkillDirs) {
      for (const skillName of skillNames) {
        const src = path.join(skillsSrcDir, skillName);
        const dest = path.join(destRoot, skillName);
        let st = null;
        try { st = fs.lstatSync(dest); } catch {}
        if (st && st.isSymbolicLink()) {
          let current = null;
          try { current = fs.realpathSync(dest); } catch {}
          if (current === src) continue;
          if (dryRun) {
            console.log(`Would update skill link: ${dest} -> ${src}`);
          } else {
            fs.unlinkSync(dest);
            fs.symlinkSync(src, dest, process.platform === 'win32' ? 'junction' : 'dir');
            console.log(`Updated skill link: ${dest}`);
          }
        } else if (st) {
          console.log(`Skip existing non-symlink skill dir: ${dest}`);
        } else if (dryRun) {
          console.log(`Would link skill: ${dest} -> ${src}`);
        } else {
          fs.mkdirSync(destRoot, { recursive: true });
          fs.symlinkSync(src, dest, process.platform === 'win32' ? 'junction' : 'dir');
          console.log(`Linked skill: ${dest}`);
        }
      }
    }
  }

  if (outDirArg !== null) {
    const resolvedOut = path.resolve(expandHome(outDirArg));
    if (dryRun) {
      console.log(`Would set default output dir: ${resolvedOut}`);
    } else {
      const saved = setOutDir(outDirArg);
      if (!saved.ok) throw new Error(saved.errors?.[0]?.msg || 'Failed to save output directory');
      console.log(`Default output dir: ${saved.out_dir} (saved to ${saved.config_path})`);
    }
  }

  if (flags.has('--update')) {
    const isBun = /(?:^|[/\\])bun(?:\.exe)?$/i.test(runtimePath);
    const testArgs = isBun ? ['test', 'test'] : ['--test', 'test'];
    if (dryRun) console.log(`Would run: ${runtimePath} ${testArgs.join(' ')} (in ${repo})`);
    else execFileSync(runtimePath, testArgs, { cwd: repo, stdio: 'inherit' });
  }
}

try {
  run();
} catch (error) {
  console.error(`Setup failed: ${error.message}`);
  process.exitCode = 1;
}
