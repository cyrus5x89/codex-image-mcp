import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mimeForPath } from './image.mjs';

const DEFAULT_OPENAI_MODEL = 'gpt-image-2';
const DEFAULT_BASE_URL = 'https://api.openai.com';
const KEY_HEADERS = new Set(['authorization', 'proxy-authorization', 'x-api-key', 'cookie']);
const FIXED_SIZE_MODELS = new Set(['gpt-image-1', 'gpt-image-1-mini', 'gpt-image-1.5']);

export function validateLocalTestUrl(varName, realBase = DEFAULT_BASE_URL) {
  const raw = process.env[varName];
  if (!raw) return { ok: true, url: realBase };
  const m = raw.match(/^(http:\/\/(?:127\.0\.0\.1|localhost):([1-9]\d{0,4}))\/?$/);
  if (m && Number(m[2]) <= 65_535) {
    return { ok: true, url: m[1] };
  }
  return {
    ok: false,
    error: `${varName} must be http://127.0.0.1:<port> or http://localhost:<port> (unset or empty to use ${realBase})`,
  };
}

function readDotEnvKey(filePath, keyName) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const text = fs.readFileSync(filePath, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq < 0) continue;
      const k = trimmed.slice(0, eq).trim();
      if (k !== keyName) continue;
      const v = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
      if (v) return v;
    }
  } catch {
    return null;
  }
  return null;
}

export function resolveOpenAiKey() {
  const envKey = process.env.OPENAI_API_KEY;
  if (envKey) return envKey;
  return readDotEnvKey(path.join(os.homedir(), '.env'), 'OPENAI_API_KEY');
}

export function validateApiKey(key, varName = 'OPENAI_API_KEY') {
  if (!key) {
    return `${varName} is not set (set ${varName} in your environment or ~/.env to use opt-in --api openai)`;
  }
  if (!/^[\x21-\x7e]+$/.test(key)) {
    return `${varName} is malformed (contains whitespace, newline, NUL, or non-ASCII characters): set it on one line`;
  }
  return null;
}

export function resolveApiSize(presets, aspect, model, explicitSize = null, hasRefs = false) {
  if (explicitSize && explicitSize !== 'auto') {
    return explicitSize;
  }
  if (explicitSize === 'auto' || (hasRefs && !aspect)) return 'auto';
  const [w, h] = presets.aspect_px?.[aspect || '1:1'] || [1024, 1024];
  if (FIXED_SIZE_MODELS.has(model)) {
    if (h > w) return '1024x1536';
    if (w > h) return '1536x1024';
    return '1024x1024';
  }
  return `${w}x${h}`;
}

async function safeFetch(url, init, { maxRedirects = 3, timeoutMs = 600_000, signal = null } = {}) {
  let currentUrl = url;
  let currentInit = { ...init };
  const sig = signal || AbortSignal.timeout(timeoutMs);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await fetch(currentUrl, { ...currentInit, redirect: 'manual', signal: sig });

    if (![301, 302, 303, 307, 308].includes(res.status)) {
      return res;
    }

    const loc = res.headers.get('location');
    if (!loc) return res;
    await res.body?.cancel();
    const prevOrigin = new URL(currentUrl).origin;
    const nextUrl = new URL(loc, currentUrl).toString();
    const nextOrigin = new URL(nextUrl).origin;
    const dropBody = res.status === 303 || ((res.status === 301 || res.status === 302) && currentInit.method === 'POST');

    const nextHeaders = {};
    for (const [k, v] of Object.entries(currentInit.headers || {})) {
      const lower = k.toLowerCase();
      if (prevOrigin !== nextOrigin && KEY_HEADERS.has(lower)) continue;
      if (dropBody && (lower === 'content-type' || lower === 'content-length')) continue;
      nextHeaders[k] = v;
    }

    currentInit = {
      ...currentInit,
      method: dropBody ? 'GET' : currentInit.method,
      body: dropBody ? undefined : currentInit.body,
      headers: nextHeaders,
    };
    currentUrl = nextUrl;
  }
  throw new Error('too many HTTP redirects');
}

export async function runOpenAi({
  spec,
  out,
  refs = [],
  aspect = null,
  model = null,
  quality = 'high',
  size = null,
  background = null,
  presets,
}) {
  const key = resolveOpenAiKey();
  const keyErr = validateApiKey(key, 'OPENAI_API_KEY');
  if (keyErr) {
    return { error: keyErr, secs: 0, model: null, quota: false };
  }

  const baseCheck = validateLocalTestUrl('CODEX_IMAGE_OPENAI_URL', DEFAULT_BASE_URL);
  if (!baseCheck.ok) {
    return { error: baseCheck.error, secs: 0, model: null, quota: false };
  }

  const chosenModel = model || process.env.CODEX_IMAGE_OPENAI_MODEL || DEFAULT_OPENAI_MODEL;
  const chosenSize = resolveApiSize(presets, aspect, chosenModel, size, refs.length > 0);
  const chosenQuality = quality || 'high';
  const t0 = performance.now();

  let res;
  let rawBody;
  const apiSignal = AbortSignal.timeout(600_000);
  try {
    if (refs.length > 0) {
      const form = new FormData();
      form.append('model', chosenModel);
      form.append('prompt', spec);
      form.append('size', chosenSize);
      form.append('quality', chosenQuality);
      form.append('n', '1');
      form.append('output_format', 'png');
      if (background) form.append('background', background);
      const fieldName = refs.length > 1 ? 'image[]' : 'image';
      for (const refPath of refs) {
        const bytes = fs.readFileSync(refPath);
        const blob = new Blob([bytes], { type: mimeForPath(refPath) });
        form.append(fieldName, blob, path.basename(refPath));
      }
      res = await safeFetch(`${baseCheck.url}/v1/images/edits`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}` },
        body: form,
      }, { signal: apiSignal });
    } else {
      const body = {
        model: chosenModel,
        prompt: spec,
        size: chosenSize,
        quality: chosenQuality,
        n: 1,
        output_format: 'png',
        ...(background ? { background } : {}),
      };
      res = await safeFetch(`${baseCheck.url}/v1/images/generations`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      }, { signal: apiSignal });
    }
    rawBody = await res.text();
  } catch (err) {
    const secs = Math.round((performance.now() - t0) / 1000);
    return { error: `openai ${chosenModel}: ${err.message || err}`, secs, model: chosenModel, quota: false };
  }

  const secs = Math.round((performance.now() - t0) / 1000);
  if (!res.ok) {
    const isQuota = res.status === 429;
    return {
      error: `openai ${chosenModel} HTTP ${res.status}: ${rawBody.slice(0, 240)}`,
      secs,
      model: chosenModel,
      quota: isQuota,
    };
  }

  let json;
  try {
    json = JSON.parse(rawBody);
  } catch (err) {
    return { error: `openai ${chosenModel}: invalid JSON response (${err.message})`, secs, model: chosenModel, quota: false };
  }

  const item = json?.data?.[0];
  if (!item || typeof item !== 'object') {
    return { error: `openai ${chosenModel}: missing data[0] in response`, secs, model: chosenModel, quota: false };
  }

  let imgBytes;
  if (typeof item.b64_json === 'string' && item.b64_json.length > 0) {
    imgBytes = Buffer.from(item.b64_json, 'base64');
  } else if (typeof item.url === 'string' && item.url.length > 0) {
    const allowHttp = baseCheck.url !== DEFAULT_BASE_URL;
    const validScheme = allowHttp ? /^https?:\/\//i.test(item.url) : /^https:\/\//i.test(item.url);
    if (!validScheme) {
      return { error: `openai ${chosenModel}: unsupported image url scheme`, secs, model: chosenModel, quota: false };
    }
    try {
      const dlSignal = AbortSignal.timeout(120_000);
      const imgRes = await safeFetch(item.url, { method: 'GET', headers: {} }, { signal: dlSignal });
      if (!imgRes.ok) {
        return { error: `openai ${chosenModel}: HTTP ${imgRes.status} downloading image url`, secs, model: chosenModel, quota: false };
      }
      imgBytes = Buffer.from(await imgRes.arrayBuffer());
    } catch (err) {
      return { error: `openai ${chosenModel}: failed downloading image url (${err.message || err})`, secs, model: chosenModel, quota: false };
    }
  } else {
    return { error: `openai ${chosenModel}: response has neither b64_json nor url`, secs, model: chosenModel, quota: false };
  }

  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, imgBytes);
  return { error: null, secs, model: chosenModel, quota: false };
}
