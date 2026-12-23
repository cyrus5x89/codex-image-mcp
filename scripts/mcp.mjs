#!/bin/sh
':' //; [ "${FORCE_NODE:-0}" != "1" ] && [ -z "${NODE_OPTIONS:-}" ] && command -v bun >/dev/null 2>&1 && exec bun "$0" "$@"; exec node "$0" "$@"
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { listPresets, loadPresets } from '../src/prompt.mjs';
import { doctor, loginCodex } from '../src/codex.mjs';
import { clearAccountCooldown, listAccounts, removeAccount, setActiveAccount } from '../src/accounts.mjs';
import { getConfigStatus, resolveDefaultOutDir, setOutDir } from '../src/config.mjs';
import { resolveOpenAiKey } from '../src/openai.mjs';
import { runImage } from '../src/run.mjs';

const PKG_PATH = fileURLToPath(new URL('../package.json', import.meta.url));
const GUIDE_PATH = fileURLToPath(new URL('../docs/GUIDE.md', import.meta.url));
const GUIDE_URI = 'codex-image://guide';

let VERSION = '0.2.0';
try {
  VERSION = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8')).version || VERSION;
} catch {}

const presetsData = loadPresets();
const GENERATE_PRESETS = Object.entries(presetsData.presets)
  .filter(([, v]) => v.kind === 'generate')
  .map(([k]) => k);
const EDIT_PRESETS = Object.entries(presetsData.presets)
  .filter(([, v]) => v.kind === 'edit')
  .map(([k]) => k);

const S = (properties, required = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

const SHARED_PROPS = {
  looks: {
    type: 'array',
    items: { type: 'string' },
    description: 'Look shortcuts (max 1 per group: lens=24mm|35mm|50mm|85mm|macro, format=ads|story|thumb|square|hero, light=studio|golden|window|flash|night, finish=film|clean|phone|clay).',
  },
  words: {
    type: 'string',
    description: 'Exact verbatim text to render in the image. Omit on generate presets to enforce no text.',
  },
  set: {
    type: 'object',
    additionalProperties: { type: 'string' },
    description: 'Optional field overrides matching schema_order prefixes (e.g. {"Subject": "a matte black kettle", "Avoid": "glossy plastic"}).',
  },
  n: {
    type: 'integer',
    minimum: 1,
    maximum: 6,
    description: 'Number of variants to generate (default 1; 1 recommended to stay smooth on ChatGPT quotas).',
  },
  name: {
    type: 'string',
    description: 'Output filename stem (plain name without path separators; auto-versioned if already exists).',
  },
  out: {
    type: 'string',
    description: 'Output directory path (default: saved codex_image_config out_dir, CODEX_IMAGE_OUT_DIR, or <cwd>/images).',
  },
  cwd: {
    type: 'string',
    description: 'Working directory for resolving relative paths and running Codex workspace-write sandbox.',
  },
  dry_run: {
    type: 'boolean',
    description: 'Compile and return the structured 14-field prompt spec without invoking Codex or any API.',
  },
  account: {
    type: 'string',
    description: 'Optional Codex account name (e.g. "default", "acc2"). Omit to use the active account with automatic quota failover across all logged-in accounts.',
  },
  api: {
    type: 'string',
    enum: ['codex', 'openai'],
    description: 'Execution backend. Default "codex" uses your ChatGPT subscription via Codex CLI ($0 API key). Set "openai" only when explicitly opting in to paid OPENAI_API_KEY billing.',
  },
  model: {
    type: 'string',
    description: 'OpenAI Images API model (default "gpt-image-2"). Only applies when api="openai".',
  },
  quality: {
    type: 'string',
    enum: ['low', 'medium', 'high', 'auto'],
    description: 'OpenAI Images API quality (default "high"). Only applies when api="openai".',
  },
  size: {
    type: 'string',
    description: 'OpenAI Images API explicit WxH or "auto". Only applies when api="openai".',
  },
  background: {
    type: 'string',
    enum: ['transparent', 'opaque', 'auto'],
    description: 'OpenAI Images API background parameter (e.g. "transparent" with gpt-image-1.5). Only applies when api="openai".',
  },
};

const TOOLS = {
  codex_image_list: {
    description: 'List all 20 built-in presets (12 generate, 8 edit), 4 orthogonal look groups (19 looks), and 14 overridable prompt schema fields.',
    schema: S({}),
    async handler() {
      return listPresets();
    },
  },
  codex_image_generate: {
    description: 'Generate 1-6 raster images from a structured preset + looks via Codex CLI built-in image_gen (ChatGPT subscription, no API key needed). Supports optional style/subject refs, verbatim words, dry_run spec preview, atomic path claiming, session-scoped recovery, and opt-in api="openai".',
    schema: S(
      {
        preset: { type: 'string', enum: GENERATE_PRESETS, description: 'Generate preset slug.' },
        request: { type: 'string', description: 'Concise request: subject, action, setting, and details not already covered by preset/looks.' },
        refs: { type: 'array', items: { type: 'string' }, description: 'Optional local reference image paths (style, character, or material swatches).' },
        ...SHARED_PROPS,
      },
      ['preset', 'request'],
    ),
    async handler(args) {
      return runImage({ ...args, kindFilter: 'generate' });
    },
  },
  codex_image_edit: {
    description: 'Edit, relight, localize text, extract transparent background, or composite existing local images via Codex CLI built-in image_gen EDIT flow (preloads refs with view_image; Image 1 is the edit target). Supports opt-in api="openai" (/v1/images/edits).',
    schema: S(
      {
        preset: { type: 'string', enum: EDIT_PRESETS, description: 'Edit preset slug.' },
        request: { type: 'string', description: 'Exact change to apply while preserving invariants.' },
        refs: {
          type: 'array',
          minItems: 1,
          items: { type: 'string' },
          description: 'Local image paths. Image 1 = edit target; Image 2+ = references/inserts (compositing requires >= 2).',
        },
        ...SHARED_PROPS,
      },
      ['preset', 'request', 'refs'],
    ),
    async handler(args) {
      return runImage({ ...args, kindFilter: 'edit' });
    },
  },
  codex_image_doctor: {
    description: 'Check Codex CLI installation, version, multi-account pool status (ready/cooldown), default output folder, and whether opt-in OPENAI_API_KEY is configured (never exposes secret values).',
    schema: S({
      cwd: {
        type: 'string',
        description: 'Optional workspace directory used to resolve fallback <cwd>/images path.',
      },
    }),
    async handler(args) {
      return doctor({ hasOpenAiKey: Boolean(resolveOpenAiKey()), defaultOut: resolveDefaultOutDir(args.cwd || process.cwd()) });
    },
  },
  codex_image_login: {
    description: 'Sign in a new or existing ChatGPT Codex account into an isolated profile for automatic multi-account quota failover. Opens browser OAuth; for headless/SSH device-code login, run `codex-image login [name] --device-auth` in an interactive terminal.',
    schema: S({
      name: {
        type: 'string',
        description: 'Short lowercase account name (e.g. "acc2", "work", or "default"). Omit to auto-assign the next free name ("account-2", "account-3", ...).',
      },
      activate: {
        type: 'boolean',
        description: 'Set this account as the active account immediately after login.',
      },
      timeout_sec: {
        type: 'integer',
        minimum: 5,
        maximum: 600,
        description: 'Seconds to wait for OAuth completion (default 180).',
      },
    }),
    async handler(args) {
      return loginCodex({
        name: args.name ?? null,
        deviceAuth: false,
        interactive: false,
        activate: Boolean(args.activate),
        timeoutSec: args.timeout_sec ?? 180,
      });
    },
  },
  codex_image_accounts: {
    description: 'Manage multiple Codex ChatGPT accounts used for automatic image generation failover when an account hits its usage limit (list accounts, switch active account, remove a saved account, or clear cooldown).',
    schema: S({
      action: {
        type: 'string',
        enum: ['list', 'use', 'remove', 'clear_cooldown'],
        description: 'Action to perform (default "list").',
      },
      name: {
        type: 'string',
        description: 'Account name (required for "use" and "remove"; optional for "clear_cooldown").',
      },
    }),
    async handler(args) {
      const action = args.action || 'list';
      if (action === 'list') return listAccounts();
      if (action === 'use') return setActiveAccount(args.name);
      if (action === 'remove') return removeAccount(args.name);
      if (action === 'clear_cooldown') return clearAccountCooldown(args.name ?? null);
      return { ok: false, errors: [{ msg: `unknown action ${JSON.stringify(action)}` }] };
    },
  },
  codex_image_config: {
    description: 'View, set, or reset the persistent default output directory where generated images are saved when `out` is not passed (stored in ~/.config/codex-image-mcp/config.json; supports ~ expansion, e.g. "~/Pictures/codex-image").',
    schema: S({
      out_dir: {
        type: 'string',
        description: 'Absolute or ~ folder path to save images by default (created if missing, e.g. "~/Pictures/codex-image"). Omit to view current config.',
      },
      cwd: {
        type: 'string',
        description: 'Optional workspace directory when resolving a relative out_dir or viewing fallback <cwd>/images.',
      },
      reset: {
        type: 'boolean',
        description: 'Set true to clear the saved output folder and fall back to <cwd>/images.',
      },
    }),
    async handler(args) {
      if (args.reset && args.out_dir !== undefined) {
        return { ok: false, errors: [{ msg: 'cannot pass both reset=true and out_dir', fix: 'pass either out_dir or reset=true' }] };
      }
      const cwd = args.cwd || process.cwd();
      if (args.reset) return setOutDir(null, { cwd });
      if (args.out_dir !== undefined) return setOutDir(args.out_dir, { cwd, requireAbsolute: !args.cwd });
      return getConfigStatus(cwd);
    },
  },
};

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } };
  }
  const { id, method, params } = msg;

  if (method === 'initialize') {
    const requested = params?.protocolVersion;
    const protocolVersion = ['2025-03-26', '2025-06-18', '2025-11-25'].includes(requested)
      ? requested
      : '2025-11-25';
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'codex-image', version: VERSION },
        instructions: 'Read codex-image://guide for Look Bible & ingredient-first prompting rules. Default backend uses Codex CLI built-in image_gen (ChatGPT subscription, $0 API key) with automatic multi-account failover on quota limits (add accounts via codex_image_login or `codex-image login [name]`). Use api="openai" only when the user explicitly opts in to paid OPENAI_API_KEY calls.',
      },
    };
  }

  if (method === 'notifications/initialized' || id === undefined) {
    return null;
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'resources/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        resources: [
          {
            uri: GUIDE_URI,
            name: 'Codex Image Prompting & Visual QA Guide',
            mimeType: 'text/markdown',
          },
        ],
      },
    };
  }

  if (method === 'resources/read') {
    if (params?.uri !== GUIDE_URI || !fs.existsSync(GUIDE_PATH)) {
      return { jsonrpc: '2.0', id, error: { code: -32002, message: 'resource not found' } };
    }
    return {
      jsonrpc: '2.0',
      id,
      result: {
        contents: [
          {
            uri: GUIDE_URI,
            mimeType: 'text/markdown',
            text: fs.readFileSync(GUIDE_PATH, 'utf8'),
          },
        ],
      },
    };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: Object.entries(TOOLS).map(([name, t]) => ({
          name,
          description: t.description,
          inputSchema: t.schema,
        })),
      },
    };
  }

  if (method === 'tools/call') {
    const name = params?.name;
    const tool = TOOLS[name];
    if (!tool) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, errors: [{ msg: `unknown tool ${name}` }] }) }],
          isError: true,
        },
      };
    }
    const rawArgs = params?.arguments;
    if (rawArgs !== undefined && (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, errors: [{ msg: 'tool arguments must be a JSON object' }] }) }],
          isError: true,
        },
      };
    }
    try {
      const res = await tool.handler(rawArgs || {});
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(res) }],
          isError: res?.ok === false,
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, errors: [{ msg: String(err?.message || err) }] }) }],
          isError: true,
        },
      };
    }
  }

  return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } };
}

let isMain = false;
try {
  isMain = Boolean(process.argv[1]) && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
} catch {}

if (isMain) {
  process.stdin.setEncoding('utf8');
  let chain = Promise.resolve();
  const pending = new Set();
  let buf = '';

  const dispatchLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
      return;
    }
    const runOne = () =>
      handleMessage(msg)
        .then((reply) => {
          if (reply) send(reply);
        })
        .catch((err) => {
          if (msg && typeof msg === 'object' && !Array.isArray(msg) && msg.id !== undefined) {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(err?.message || err) } });
          }
        });
    // Chain tools/call so quota stays smooth and stdin end waits for every tool reply
    if (msg && typeof msg === 'object' && !Array.isArray(msg) && msg.method === 'tools/call') {
      chain = chain.then(runOne);
    } else {
      const p = runOne().finally(() => pending.delete(p));
      pending.add(p);
    }
  };

  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      dispatchLine(line);
    }
  });

  const bye = () => process.exit(0);
  process.stdin.on('end', () => {
    if (buf.trim()) {
      dispatchLine(buf);
      buf = '';
    }
    Promise.all([chain, ...pending]).then(() => {
      process.stdout.end(() => process.exit(0));
    });
  });
  process.on('SIGTERM', bye);
  process.on('SIGINT', bye);
}
