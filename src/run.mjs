import fs from 'node:fs';
import path from 'node:path';
import { aspectDrift, claimImagePaths, expandHome, hasControlPathChars, imageOk } from './image.mjs';
import { resolveDefaultOutDir } from './config.mjs';
import { buildPrompt, loadPresets, parseLooks, slugifyName, validateName } from './prompt.mjs';
import { findCodexBin, QUOTA_EXIT, runCodex } from './codex.mjs';
import { resolveOpenAiKey, runOpenAi, validateApiKey, validateLocalTestUrl } from './openai.mjs';

const VALID_APIS = new Set(['codex', 'openai']);
const VALID_QUALITIES = new Set(['low', 'medium', 'high', 'auto']);
const VALID_BACKGROUNDS = new Set(['transparent', 'opaque', 'auto']);

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const count = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= items.length) break;
        results[idx] = await worker(items[idx], idx);
      }
    }),
  );
  return results;
}

function resolveMaxWorkers() {
  const raw = process.env.CODEX_IMAGE_MAX_WORKERS || '';
  if (/^[1-3]$/.test(raw)) return Number(raw);
  return 3;
}

export async function runImage(opts = {}) {
  const api = opts.api || 'codex';
  if (!VALID_APIS.has(api)) {
    return {
      ok: false,
      errors: [{ msg: `unknown api ${JSON.stringify(api)}`, fix: 'use "codex" (default ChatGPT subscription) or "openai" (opt-in OPENAI_API_KEY)' }],
    };
  }

  const n = opts.n == null ? 1 : Number(opts.n);
  if (!Number.isInteger(n) || n < 1 || n > 6) {
    return {
      ok: false,
      errors: [{ msg: `invalid n=${opts.n}: must be an integer between 1 and 6`, fix: 'pass n between 1 and 6 (1 recommended to conserve quota)' }],
    };
  }

  if (opts.quality && !VALID_QUALITIES.has(opts.quality)) {
    return {
      ok: false,
      errors: [{ msg: `invalid quality ${JSON.stringify(opts.quality)}`, fix: 'one of: low, medium, high, auto' }],
    };
  }

  if (opts.background && !VALID_BACKGROUNDS.has(opts.background)) {
    return {
      ok: false,
      errors: [{ msg: `invalid background ${JSON.stringify(opts.background)}`, fix: 'one of: transparent, opaque, auto' }],
    };
  }

  const nameErr = validateName(opts.name);
  if (nameErr) return { ok: false, errors: [nameErr] };

  if (opts.out && hasControlPathChars(opts.out)) {
    return { ok: false, errors: [{ msg: 'invalid out path containing control characters', fix: 'pass a normal directory path' }] };
  }
  if (opts.cwd && hasControlPathChars(opts.cwd)) {
    return { ok: false, errors: [{ msg: 'invalid cwd path containing control characters', fix: 'pass a normal directory path' }] };
  }

  const cwd = opts.cwd ? path.resolve(expandHome(opts.cwd)) : process.cwd();
  const rawRefs = Array.isArray(opts.refs) ? opts.refs : (opts.refs ? [opts.refs] : []);
  const refInputErrs = [];
  const refs = [];
  for (const rawRef of rawRefs) {
    const s = String(rawRef ?? '').trim();
    if (!s || hasControlPathChars(s)) {
      refInputErrs.push({ msg: `invalid ref path ${JSON.stringify(rawRef)}`, fix: 'pass a valid local image file path' });
      continue;
    }
    refs.push(path.resolve(cwd, expandHome(s)));
  }
  const looks = parseLooks(opts.looks);

  const built = buildPrompt({
    preset: opts.preset,
    request: opts.request,
    looks,
    words: opts.words ?? null,
    refs,
    sets: opts.set ?? opts.sets ?? [],
    kindFilter: opts.kindFilter ?? null,
  });

  const errs = [...refInputErrs, ...built.errors];
  for (const r of refs) {
    let isFile = false;
    try {
      isFile = fs.statSync(r).isFile();
    } catch {}
    if (!isFile) {
      errs.push({ msg: `ref image not found or not a regular file: ${r}`, fix: 'check the file path and try again' });
    }
  }
  if (errs.length > 0) {
    return {
      ok: false,
      errors: errs,
      next: 'fix the preset/looks/refs and try again (use codex_image_list or --list to inspect presets)',
    };
  }

  if (opts.dry_run || opts.dry) {
    return {
      ok: true,
      dry_run: true,
      api,
      preset: opts.preset,
      kind: built.kind,
      looks,
      aspect: built.aspect,
      refs,
      prompt: built.spec,
      next: 'run the same request without dry_run to generate',
    };
  }

  if (api === 'openai') {
    const urlCheck = validateLocalTestUrl('CODEX_IMAGE_OPENAI_URL');
    if (!urlCheck.ok) {
      return {
        ok: false,
        errors: [{ msg: urlCheck.error, fix: 'unset CODEX_IMAGE_OPENAI_URL or set it to http://127.0.0.1:<port>' }],
      };
    }
    const keyErr = validateApiKey(resolveOpenAiKey(), 'OPENAI_API_KEY');
    if (keyErr) {
      return {
        ok: false,
        errors: [{ msg: keyErr, fix: 'set OPENAI_API_KEY in your environment or ~/.env, or use default api="codex"' }],
      };
    }
  } else if (!findCodexBin()) {
    return {
      ok: false,
      errors: [{
        msg: 'codex CLI not found (install with: npm i -g @openai/codex, then run: codex login)',
        fix: 'npm install -g @openai/codex && codex login',
      }],
    };
  }

  const baseDir = opts.out
    ? path.resolve(cwd, expandHome(opts.out))
    : resolveDefaultOutDir(cwd).dir;
  const stem = opts.name ? String(opts.name) : slugifyName(opts.request, opts.preset);
  const { outs, promptFile } = claimImagePaths(baseDir, stem, n, built.spec);

  const presets = loadPresets();
  const maxWorkers = resolveMaxWorkers();
  const jobs = await runPool(outs, maxWorkers, async (outPath) => {
    if (api === 'openai') {
      return runOpenAi({
        spec: built.spec,
        out: outPath,
        refs,
        aspect: built.aspect,
        model: opts.model ?? null,
        quality: opts.quality ?? 'high',
        size: opts.size ?? null,
        background: opts.background ?? null,
        presets,
      });
    }
    return runCodex({
      spec: built.spec,
      out: outPath,
      refs,
      cwd,
      timeoutSec: opts.timeoutSec ?? null,
    });
  });

  const images = [];
  const runErrors = [];
  const warnings = [];
  let hitQuota = false;

  for (let i = 0; i < outs.length; i++) {
    const outPath = outs[i];
    const name = path.basename(outPath);
    const res = jobs[i];

    if (res.error) {
      if (res.quota) {
        hitQuota = true;
        runErrors.push({
          msg: `${name}: ${res.error}`,
          fix: api === 'codex'
            ? 'stop the batch and wait until resets_at, or explicitly opt in to api="openai" with OPENAI_API_KEY'
            : 'OpenAI API rate limit/quota hit; wait and retry later',
          quota: true,
          ...(res.resetsAt ? { resets_at: res.resetsAt } : {}),
        });
      } else {
        runErrors.push({
          msg: `${name}: ${res.error}`,
          fix: api === 'codex' ? 'retry or run codex_image_doctor to verify Codex CLI login' : 'check OPENAI_API_KEY, model, and parameters',
        });
      }
      continue;
    }

    const okInfo = imageOk(outPath);
    if (!okInfo) {
      let bytes = 0;
      try { bytes = fs.statSync(outPath).size; } catch {}
      try { fs.unlinkSync(outPath); } catch {}
      runErrors.push({
        msg: `${name}: saved file is empty or unreadable (${bytes} bytes)`,
        fix: 'retry generation (guards against 0-byte / truncated image writes)',
      });
      continue;
    }

    const row = {
      file: outPath,
      w: okInfo.w,
      h: okInfo.h,
      bytes: okInfo.bytes,
      format: okInfo.format,
      secs: res.secs,
      model: res.model,
      ...(res.recovered ? { recovered: true } : {}),
    };

    if (built.aspect && aspectDrift(okInfo.w, okInfo.h, built.aspect)) {
      row.aspect_off = true;
      warnings.push({
        msg: `${name} is ${okInfo.w}x${okInfo.h}, requested ${built.aspect} (>8% drift)`,
        fix: `crop to ${built.aspect} or regenerate`,
      });
    }

    images.push(row);
  }

  const out = {
    ok: images.length > 0 && runErrors.length === 0,
    api,
    preset: opts.preset,
    looks,
    images,
    prompt_file: promptFile,
    warnings,
    errors: runErrors,
    next: 'Inspect each generated image at 100% and thumbnail size; iterate one detail at a time via set overrides or codex_image_edit',
  };

  if (hitQuota) {
    out.quota = true;
    out.exit = QUOTA_EXIT;
    out.summary = runErrors.find((e) => e.quota)?.msg;
  }

  return out;
}
