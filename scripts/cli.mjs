#!/bin/sh
':' //; [ "${FORCE_NODE:-0}" != "1" ] && [ -z "${NODE_OPTIONS:-}" ] && command -v bun >/dev/null 2>&1 && exec bun "$0" "$@"; exec node "$0" "$@"
import path from 'node:path';
import { listPresets } from '../src/prompt.mjs';
import { doctor, loginCodex } from '../src/codex.mjs';
import { clearAccountCooldown, listAccounts, removeAccount, setActiveAccount } from '../src/accounts.mjs';
import { getConfigStatus, resolveDefaultOutDir, setOutDir } from '../src/config.mjs';
import { expandHome, hasControlPathChars } from '../src/image.mjs';
import { resolveOpenAiKey } from '../src/openai.mjs';
import { runImage } from '../src/run.mjs';

const HELP = `codex-image — generate or edit images via Codex CLI built-in image_gen (ChatGPT subscription)

Usage:
  codex-image --list
  codex-image doctor [--text]
  codex-image login [name] [--device-auth] [--use] [--text]
  codex-image accounts [list | use <name> | remove <name> | clear-cooldown [name]] [--text]
  codex-image config [--out <dir> | --reset] [--text]
  codex-image <preset> "<request>" [options]

Options:
  --look <list>        Look shortcuts, comma-separated or repeated (max 1 per group: lens, format, light, finish)
  --words <text>       Exact verbatim text to render in the image
  --ref <path>         Input image path (repeatable; edit target first for edit presets)
  --set <Field=value>  Override one schema field (repeatable, e.g. --set "Subject=a red mug")
  --n <1..6>           Number of variants (default: 1)
  --name <stem>        Output filename stem (plain name, no path separators)
  --out <dir>          Output directory (default: configured out_dir, CODEX_IMAGE_OUT_DIR, or ./images)
  --account <name>     Use a specific Codex account (default: active account with automatic quota failover)
  --device-auth        Use Codex device-code login instead of browser OAuth (used with 'login')
  --use                Set logged-in account as active immediately (used with 'login')
  --reset              Reset saved default output directory (used with 'config')
  --cwd <dir>          Working directory (default: current directory)
  --dry, --dry-run     Print compiled spec without calling Codex or OpenAI API
  --api <codex|openai> Backend: "codex" (default, ChatGPT plan) or "openai" (opt-in OPENAI_API_KEY)
  --model <id>         OpenAI API model override (default: gpt-image-2; only for --api openai)
  --quality <level>    OpenAI API quality: low|medium|high|auto (only for --api openai)
  --size <WxH|auto>    OpenAI API size override (only for --api openai)
  --background <mode>  OpenAI API background: transparent|opaque|auto (only for --api openai)
  --text               Human-readable summary instead of JSON
  -h, --help           Show this help
`;

function parseArgs(argv) {
  const opts = {
    pos: [],
    list: false,
    help: false,
    dry: false,
    reset: false,
    deviceAuth: false,
    use: false,
    text: false,
    looks: [],
    refs: [],
    sets: [],
  };

  let afterDashDash = false;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (afterDashDash) {
      opts.pos.push(token);
      continue;
    }
    if (token === '--') {
      afterDashDash = true;
      continue;
    }
    if (token === '-h' || token === '--help') {
      opts.help = true;
      continue;
    }
    if (token === '--list') {
      opts.list = true;
      continue;
    }
    if (token === '--dry' || token === '--dry-run') {
      opts.dry = true;
      continue;
    }
    if (token === '--reset') {
      opts.reset = true;
      continue;
    }
    if (token === '--device-auth') {
      opts.deviceAuth = true;
      continue;
    }
    if (token === '--use') {
      opts.use = true;
      continue;
    }
    if (token === '--text') {
      opts.text = true;
      continue;
    }
    if (!token.startsWith('-')) {
      opts.pos.push(token);
      continue;
    }
    if (!token.startsWith('--')) {
      return { error: `unknown option ${token}` };
    }

    const eq = token.indexOf('=');
    const flag = eq >= 0 ? token.slice(0, eq) : token;
    let val;
    if (eq >= 0) {
      val = token.slice(eq + 1);
    } else {
      val = argv[++i];
      if (val === undefined || val.startsWith('--')) {
        return { error: `missing value for ${flag} (use ${flag}=<value> if value starts with --)` };
      }
    }

    switch (flag) {
      case '--look': opts.looks.push(val); break;
      case '--ref': opts.refs.push(val); break;
      case '--set': opts.sets.push(val); break;
      case '--words': opts.words = val; break;
      case '--n':
        if (!val.trim()) return { error: 'missing value for --n' };
        opts.n = Number(val);
        break;
      case '--name': opts.name = val; break;
      case '--out': opts.out = val; break;
      case '--account': opts.account = val; break;
      case '--cwd': opts.cwd = val; break;
      case '--api': opts.api = val; break;
      case '--model': opts.model = val; break;
      case '--quality': opts.quality = val; break;
      case '--size': opts.size = val; break;
      case '--background': opts.background = val; break;
      default: return { error: `unknown option ${flag}` };
    }
  }
  return { opts };
}

function printAccountLines(list) {
  for (const a of list || []) {
    const mark = a.active ? '*' : ' ';
    const status = !a.logged_in ? 'not logged in' : (a.in_cooldown ? `cooldown until ${a.cooldown_until_local || 'later'}` : 'ready');
    const id = [a.email, a.plan].filter(Boolean).join(' · ');
    console.log(`  ${mark} ${a.name} [${status}]${id ? ` — ${id}` : ''}`);
  }
}

function emit(result, asText) {
  if (asText) {
    if (result.presets && result.summary) {
      console.log(result.summary);
    } else if (result.dry_run) {
      console.log(result.prompt);
    } else if (result.codex) {
      console.log(`codex: ${result.codex.installed ? `${result.codex.version || 'installed'} (${result.codex.bin})` : 'NOT FOUND'}`);
      if (result.accounts) {
        console.log(`accounts: ${result.accounts.ready_count}/${result.accounts.total_count} ready (active: ${result.accounts.active})`);
        printAccountLines(result.accounts.list);
      }
      console.log(`openai opt-in key: ${result.openai_api_opt_in.configured ? 'configured' : 'not set'}`);
      if (result.default_output) {
        console.log(`default output dir: ${result.default_output.dir} (${result.default_output.source})`);
      }
      for (const w of result.warnings || []) console.error(`WARN: ${w.msg}${w.fix ? ` — ${w.fix}` : ''}`);
      for (const e of result.errors || []) console.error(`ERROR: ${e.msg}${e.fix ? ` — ${e.fix}` : ''}`);
    } else if (Object.hasOwn(result, 'account') && Object.hasOwn(result, 'codex_home')) {
      const id = [result.email, result.plan].filter(Boolean).join(' · ');
      console.log(`logged in account "${result.account}"${id ? ` (${id})` : ''} — active: ${result.active} (${result.ready_count}/${result.total_count} ready)`);
      console.log(`codex home: ${result.codex_home}`);
    } else if (Array.isArray(result.accounts) && Object.hasOwn(result, 'active')) {
      console.log(`Codex accounts (${result.ready_count}/${result.total_count} ready, active: ${result.active}):`);
      printAccountLines(result.accounts);
      if (result.switched_to) console.log(`active account set to: ${result.switched_to}`);
      if (result.removed) console.log(`removed account: ${result.removed}`);
    } else if (Object.hasOwn(result, 'effective_out_dir')) {
      console.log(`default output dir: ${result.effective_out_dir} (${result.source})`);
      if (result.out_dir && result.effective_out_dir !== result.out_dir) {
        console.log(`saved config: ${result.out_dir} (overridden by ${result.source})`);
      }
      console.log(`config file: ${result.config_path}`);
    } else {
      for (const img of result.images || []) {
        const extra = [
          img.account ? `account: ${img.account}` : null,
          img.switched_from ? `switched from ${img.switched_from.join(',')}` : null,
          img.recovered ? 'recovered' : null,
        ].filter(Boolean).join(', ');
        console.log(`${img.file} (${img.w}x${img.h}, ${img.secs}s, ${img.model}${extra ? `, ${extra}` : ''})`);
      }
      for (const w of result.warnings || []) console.error(`WARN: ${w.msg}`);
      for (const e of result.errors || []) console.error(`ERROR: ${e.msg}${e.fix ? ` — ${e.fix}` : ''}`);
    }
  } else {
    console.log(JSON.stringify(result, null, 2));
  }
  if (!result.ok) {
    process.exitCode = result.exit || 1;
  }
}

async function main() {
  const { opts, error } = parseArgs(process.argv.slice(2));
  if (error) {
    emit({ ok: false, errors: [{ msg: error, fix: 'run codex-image --help for usage' }] }, false);
    return;
  }
  if (opts.help) {
    process.stdout.write(HELP);
    return;
  }
  if (opts.cwd && hasControlPathChars(opts.cwd)) {
    emit({ ok: false, errors: [{ msg: 'invalid --cwd containing control characters', fix: 'pass a normal directory path' }] }, opts.text);
    return;
  }
  const effectiveCwd = opts.cwd ? path.resolve(expandHome(opts.cwd)) : process.cwd();
  if (opts.pos[0] === 'doctor') {
    emit(doctor({ hasOpenAiKey: Boolean(resolveOpenAiKey()), defaultOut: resolveDefaultOutDir(effectiveCwd) }), opts.text);
    return;
  }
  if (opts.pos[0] === 'login') {
    if (opts.pos.length > 2) {
      emit({ ok: false, errors: [{ msg: `unexpected positional argument(s): ${opts.pos.slice(2).join(' ')}`, fix: 'usage: codex-image login [name] [--device-auth] [--use]' }] }, opts.text);
      return;
    }
    const targetName = opts.account ?? opts.pos[1] ?? null;
    const res = await loginCodex({
      name: targetName,
      deviceAuth: opts.deviceAuth,
      interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      activate: opts.use,
    });
    emit(res, opts.text);
    return;
  }
  if (opts.pos[0] === 'accounts') {
    const sub = opts.pos[1] || 'list';
    const target = opts.pos[2] ?? opts.account ?? null;
    if (sub === 'list') {
      emit(listAccounts(), opts.text);
    } else if (sub === 'use') {
      emit(setActiveAccount(target), opts.text);
    } else if (sub === 'remove' || sub === 'rm' || sub === 'logout') {
      emit(removeAccount(target), opts.text);
    } else if (sub === 'clear-cooldown' || sub === 'clear_cooldown') {
      emit(clearAccountCooldown(target), opts.text);
    } else {
      emit({
        ok: false,
        errors: [{ msg: `unknown accounts action ${JSON.stringify(sub)}`, fix: 'use: list, use <name>, remove <name>, or clear-cooldown [name]' }],
      }, opts.text);
    }
    return;
  }
  if (opts.pos[0] === 'config') {
    if (opts.pos.length > 2) {
      emit({ ok: false, errors: [{ msg: `unexpected positional argument(s): ${opts.pos.slice(2).join(' ')}`, fix: 'usage: codex-image config [--out <dir> | --reset]' }] }, opts.text);
      return;
    }
    const targetDir = opts.out ?? opts.pos[1];
    if (opts.reset && targetDir !== undefined) {
      emit({ ok: false, errors: [{ msg: 'cannot combine --reset with an output directory', fix: 'use either --reset or --out <dir>' }] }, opts.text);
      return;
    }
    if (opts.reset) {
      emit(setOutDir(null, { cwd: effectiveCwd }), opts.text);
    } else if (targetDir !== undefined) {
      emit(setOutDir(targetDir, { cwd: effectiveCwd }), opts.text);
    } else {
      emit(getConfigStatus(effectiveCwd), opts.text);
    }
    return;
  }
  if (opts.list || opts.pos.length === 0) {
    emit(listPresets(), opts.text);
    return;
  }
  const [preset, request, ...extra] = opts.pos;
  if (extra.length > 0) {
    emit({ ok: false, errors: [{ msg: `unexpected positional argument(s): ${extra.join(' ')}`, fix: 'quote the request text as one argument' }] }, opts.text);
    return;
  }

  const res = await runImage({
    preset,
    request,
    looks: opts.looks,
    words: opts.words,
    refs: opts.refs,
    set: opts.sets,
    n: opts.n,
    name: opts.name,
    out: opts.out,
    cwd: opts.cwd,
    dry_run: opts.dry,
    account: opts.account,
    api: opts.api,
    model: opts.model,
    quality: opts.quality,
    size: opts.size,
    background: opts.background,
  });
  emit(res, opts.text);
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, errors: [{ msg: String(err?.message || err) }] }));
  process.exitCode = 1;
});
