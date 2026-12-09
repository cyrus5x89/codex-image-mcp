#!/usr/bin/env node
import path from 'node:path';
import { listPresets } from '../src/prompt.mjs';
import { doctor } from '../src/codex.mjs';
import { getConfigStatus, resolveDefaultOutDir, setOutDir } from '../src/config.mjs';
import { expandHome, hasControlPathChars } from '../src/image.mjs';
import { resolveOpenAiKey } from '../src/openai.mjs';
import { runImage } from '../src/run.mjs';

const HELP = `codex-image — generate or edit images via Codex CLI built-in image_gen (ChatGPT subscription)

Usage:
  codex-image --list
  codex-image doctor [--text]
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

function emit(result, asText) {
  if (asText) {
    if (result.presets && result.summary) {
      console.log(result.summary);
    } else if (result.dry_run) {
      console.log(result.prompt);
    } else if (result.codex) {
      console.log(`codex: ${result.codex.installed ? `${result.codex.version || 'installed'} (${result.codex.bin})` : 'NOT FOUND'}`);
      console.log(`openai opt-in key: ${result.openai_api_opt_in.configured ? 'configured' : 'not set'}`);
      if (result.default_output) {
        console.log(`default output dir: ${result.default_output.dir} (${result.default_output.source})`);
      }
      for (const w of result.warnings || []) console.error(`WARN: ${w.msg}${w.fix ? ` — ${w.fix}` : ''}`);
      for (const e of result.errors || []) console.error(`ERROR: ${e.msg}${e.fix ? ` — ${e.fix}` : ''}`);
    } else if (Object.hasOwn(result, 'effective_out_dir')) {
      console.log(`default output dir: ${result.effective_out_dir} (${result.source})`);
      if (result.out_dir && result.effective_out_dir !== result.out_dir) {
        console.log(`saved config: ${result.out_dir} (overridden by ${result.source})`);
      }
      console.log(`config file: ${result.config_path}`);
    } else {
      for (const img of result.images || []) {
        console.log(`${img.file} (${img.w}x${img.h}, ${img.secs}s, ${img.model}${img.recovered ? ', recovered' : ''})`);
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
