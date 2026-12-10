import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { expandHome, hasControlPathChars } from './image.mjs';

export function getConfigPath() {
  const explicit = (process.env.CODEX_IMAGE_CONFIG_PATH || '').trim();
  if (explicit && !hasControlPathChars(explicit)) {
    return path.resolve(expandHome(explicit));
  }
  const xdg = (process.env.XDG_CONFIG_HOME || '').trim();
  const base = xdg && !hasControlPathChars(xdg)
    ? path.resolve(expandHome(xdg))
    : path.join(os.homedir(), '.config');
  return path.join(base, 'codex-image-mcp', 'config.json');
}

export function getConfigDir() {
  return path.dirname(getConfigPath());
}

export function resolveWriteTarget(file) {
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

function readConfig() {
  const file = getConfigPath();
  try {
    if (!fs.existsSync(file)) return { out_dir: null };
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { out_dir: null };
    const outDir = typeof raw.out_dir === 'string' && raw.out_dir.trim() && !hasControlPathChars(raw.out_dir)
      ? raw.out_dir.trim()
      : null;
    return { out_dir: outDir };
  } catch {
    return { out_dir: null };
  }
}

export function resolveDefaultOutDir(cwd = process.cwd()) {
  const envOut = (process.env.CODEX_IMAGE_OUT_DIR || '').trim();
  if (envOut && !hasControlPathChars(envOut)) {
    return { dir: path.resolve(cwd, expandHome(envOut)), source: 'env:CODEX_IMAGE_OUT_DIR' };
  }
  const cfg = readConfig();
  if (cfg.out_dir) {
    return { dir: path.resolve(expandHome(cfg.out_dir)), source: getConfigPath() };
  }
  return { dir: path.join(path.resolve(cwd), 'images'), source: 'default:<cwd>/images' };
}

export function setOutDir(outDir, { cwd = process.cwd(), mkdir = true, requireAbsolute = false } = {}) {
  const configPath = getConfigPath();
  if (outDir === null) {
    try {
      const target = resolveWriteTarget(configPath);
      if (fs.existsSync(target)) fs.unlinkSync(target);
      else if (fs.existsSync(configPath)) fs.unlinkSync(configPath);
    } catch (err) {
      return { ok: false, errors: [{ msg: `failed to reset config: ${err.message}` }] };
    }
    const eff = resolveDefaultOutDir(cwd);
    return {
      ok: true,
      config_path: configPath,
      out_dir: null,
      effective_out_dir: eff.dir,
      source: eff.source,
    };
  }

  const raw = String(outDir ?? '').trim();
  if (!raw || hasControlPathChars(raw)) {
    return {
      ok: false,
      errors: [{ msg: 'invalid output directory path', fix: 'pass a valid folder path such as ~/Pictures/codex-image' }],
    };
  }

  const expanded = expandHome(raw);
  if (requireAbsolute && !path.isAbsolute(expanded)) {
    return {
      ok: false,
      errors: [{
        msg: `relative out_dir ${JSON.stringify(raw)} requires cwd in MCP mode`,
        fix: 'pass an absolute or ~ path (e.g. ~/Pictures/codex-image) or also pass cwd',
      }],
    };
  }

  const resolved = path.resolve(cwd, expanded);
  const target = resolveWriteTarget(configPath);
  let temp = null;
  try {
    if (mkdir) {
      fs.mkdirSync(resolved, { recursive: true });
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    temp = path.join(path.dirname(target), `.config-${randomUUID()}.tmp`);
    fs.writeFileSync(temp, `${JSON.stringify({ out_dir: resolved }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, target);
    temp = null;
  } catch (err) {
    return {
      ok: false,
      errors: [{ msg: `failed to save output directory: ${err.message}`, fix: 'check folder permissions and ensure the path is not an existing file' }],
    };
  } finally {
    if (temp && fs.existsSync(temp)) {
      try { fs.unlinkSync(temp); } catch {}
    }
  }

  const eff = resolveDefaultOutDir(cwd);
  return {
    ok: true,
    config_path: configPath,
    out_dir: resolved,
    effective_out_dir: eff.dir,
    source: eff.source,
  };
}

export function getConfigStatus(cwd = process.cwd()) {
  const configPath = getConfigPath();
  const cfg = readConfig();
  const eff = resolveDefaultOutDir(cwd);
  return {
    ok: true,
    config_path: configPath,
    out_dir: cfg.out_dir,
    effective_out_dir: eff.dir,
    source: eff.source,
  };
}
