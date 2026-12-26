import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { buildPrompt, listPresets, validateName } from '../src/prompt.mjs';
import { getConfigStatus, resolveDefaultOutDir, setOutDir } from '../src/config.mjs';
import { aspectDrift, claimImagePaths, imageDimensions, imageOk, parseImageBuffer } from '../src/image.mjs';
import { codexQuota, doctor, newestCodexImage, QUOTA_EXIT } from '../src/codex.mjs';
import { resolveApiSize, validateApiKey, validateLocalTestUrl } from '../src/openai.mjs';
import { runImage } from '../src/run.mjs';

function makePng(w, h, padBytes = 12_000) {
  const buf = Buffer.alloc(Math.max(32, padBytes));
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(w, 16);
  buf.writeUInt32BE(h, 20);
  return buf;
}

function makeJpeg(w, h) {
  // SOI + APP0 (length 4) + SOF0 (length 11: precision, H, W, ...) + EOI
  const buf = Buffer.alloc(24);
  let i = 0;
  buf[i++] = 0xff; buf[i++] = 0xd8;
  buf[i++] = 0xff; buf[i++] = 0xe0; buf.writeUInt16BE(4, i); i += 2; i += 2;
  buf[i++] = 0xff; buf[i++] = 0xc0; buf.writeUInt16BE(11, i); i += 2;
  buf[i++] = 8;
  buf.writeUInt16BE(h, i); i += 2;
  buf.writeUInt16BE(w, i); i += 2;
  return buf;
}

function makeWebpVp8x(w, h) {
  const buf = Buffer.alloc(32);
  buf.write('RIFF', 0, 'ascii');
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8X', 12, 'ascii');
  const wm = w - 1;
  const hm = h - 1;
  buf[24] = wm & 0xff; buf[25] = (wm >> 8) & 0xff; buf[26] = (wm >> 16) & 0xff;
  buf[27] = hm & 0xff; buf[28] = (hm >> 8) & 0xff; buf[29] = (hm >> 16) & 0xff;
  return buf;
}

function makeFakeCodex(dir, scriptBody, fileName = 'fake-codex') {
  const bin = path.join(dir, process.platform === 'win32' ? `${fileName}.cmd` : fileName);
  if (process.platform === 'win32') {
    const js = path.join(dir, `${fileName}.mjs`);
    fs.writeFileSync(js, scriptBody);
    fs.writeFileSync(bin, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);
  } else {
    fs.writeFileSync(bin, `#!${process.execPath}\n${scriptBody}`, { mode: 0o755 });
  }
  return bin;
}

async function withEnv(overrides, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = Object.hasOwn(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('listPresets exposes all 20 presets (12 generate, 8 edit) and 4 look groups', () => {
  const listed = listPresets();
  assert.equal(listed.ok, true);
  const all = Object.values(listed.presets);
  assert.equal(all.length, 20);
  assert.equal(all.filter((p) => p.kind === 'generate').length, 12);
  assert.equal(all.filter((p) => p.kind === 'edit').length, 8);
  assert.deepEqual(Object.keys(listed.looks), ['lens', 'format', 'light', 'finish']);
  assert.equal(listed.schema_order.length, 14);
});

test('buildPrompt compiles canonical spec, enforces look groups, edit refs, and auto no-text', () => {
  const ok = buildPrompt({
    preset: 'photorealistic-natural',
    request: 'barista pouring espresso',
    looks: ['/35mm', 'hero', 'window', 'film'],
    sets: { Subject: 'barista in linen apron' },
  });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.aspect, '16:9');
  assert.match(ok.spec, /^Use case: photorealistic-natural/m);
  assert.match(ok.spec, /Subject: barista in linen apron/);
  assert.match(ok.spec, /Constraints: .*no text in the image/);
  assert.match(ok.spec, /Composition\/framing: .*aspect ratio 16:9/);

  // Conflicting looks in same group rejected
  const conflict = buildPrompt({
    preset: 'photorealistic-natural',
    request: 'a chair',
    looks: ['35mm', '85mm'],
  });
  assert.equal(conflict.errors.length, 1);
  assert.match(conflict.errors[0].msg, /both 'lens'/);

  // Edit preset without refs rejected; compositing requires 2
  const editNoRef = buildPrompt({ preset: 'identity-preserve', request: 'change jacket', refs: [] });
  assert.match(editNoRef.errors[0].msg, /needs at least 1 ref/);

  const compOneRef = buildPrompt({ preset: 'compositing', request: 'place lamp', refs: ['/tmp/a.png'] });
  assert.match(compOneRef.errors[0].msg, /needs at least 2 ref/);

  const compTwoRefs = buildPrompt({ preset: 'compositing', request: 'place lamp', refs: ['/tmp/a.png', '/tmp/b.png'] });
  assert.deepEqual(compTwoRefs.errors, []);
  assert.match(compTwoRefs.spec, /Input images: Image 1: edit target; Image 2: reference/);

  // Explicit words overrides no-text constraint
  const withWords = buildPrompt({
    preset: 'ads-marketing',
    request: 'minimal bottle ad',
    words: 'PURE STILL',
  });
  assert.deepEqual(withWords.errors, []);
  assert.match(withWords.spec, /Text \(verbatim\): "PURE STILL"/);
  assert.doesNotMatch(withWords.spec, /no text in the image/);

  // Explicit set["Input images"] is preserved; ambiguous prefix rejected; storyboard allows text
  const customInput = buildPrompt({
    preset: 'compositing',
    request: 'merge foreground',
    refs: ['/tmp/a.png', '/tmp/b.png'],
    sets: { 'Input images': 'Image 1: room backdrop; Image 2: chair cutout' },
  });
  assert.deepEqual(customInput.errors, []);
  assert.match(customInput.spec, /Input images: Image 1: room backdrop; Image 2: chair cutout/);

  const ambig = buildPrompt({ preset: 'logo-brand', request: 'leaf', sets: ['C=something'] });
  assert.match(ambig.errors[0].msg, /ambiguous field prefix/);

  const story = buildPrompt({ preset: 'storyboard', request: 'four panels of morning commute' });
  assert.deepEqual(story.errors, []);
  assert.doesNotMatch(story.spec, /no text in the image/);

  // Stylized 2D/3D presets block live-action lens/film looks and optical camera specs
  const stylizedLens = buildPrompt({
    preset: 'stylized-concept',
    request: 'three-panel stylized 3D clay character sheet',
    looks: ['50mm'],
  });
  assert.equal(stylizedLens.errors.length, 1);
  assert.match(stylizedLens.errors[0].msg, /look 50mm \(lens\) does not apply to stylized-concept/);

  const stylizedFilm = buildPrompt({
    preset: 'stylized-concept',
    request: 'inked comic alley at night',
    looks: ['film'],
  });
  assert.equal(stylizedFilm.errors.length, 1);
  assert.match(stylizedFilm.errors[0].msg, /live-action photography only/);

  const stylizedOptics = buildPrompt({
    preset: 'stylized-concept',
    request: 'three-panel 3D clay character sheet under 5600K studio light, eyes directly to lens, 50mm',
    sets: { 'Composition/framing': 'eye-level medium shot, f/2.8' },
  });
  assert.equal(stylizedOptics.errors.length, 1);
  assert.match(stylizedOptics.errors[0].msg, /live-action camera optics/);
  assert.match(stylizedOptics.errors[0].msg, /5600K/);
  assert.match(stylizedOptics.errors[0].msg, /eyes directly to lens/);
  assert.match(stylizedOptics.errors[0].msg, /50mm/);
  assert.match(stylizedOptics.errors[0].msg, /f\/2\.8/);

  const stylizedClean = buildPrompt({
    preset: 'stylized-concept',
    request: 'three-panel 2D inked comic character sheet on plain neutral light-grey backdrop, soft flat diffused light, eyes facing straight ahead',
    looks: ['hero', 'studio', 'clay'],
    sets: { Avoid: 'glossy plastic skin, 35mm film grain, 5600K studio strobe, DSLR lens blur' },
  });
  assert.deepEqual(stylizedClean.errors, []);

  // Review regressions: live-action presets + finish looks + real-world materials stay live-action
  const clayMug = buildPrompt({
    preset: 'product-mockup',
    request: 'handmade terracotta clay mug on an oak bench',
    looks: ['50mm', 'clean'],
  });
  assert.deepEqual(clayMug.errors, []);

  const animatedChat = buildPrompt({
    preset: 'photorealistic-natural',
    request: 'two friends having an animated conversation at a corner cafe',
    looks: ['85mm', 'film'],
  });
  assert.deepEqual(animatedChat.errors, []);

  const meshShoe = buildPrompt({
    preset: 'ads-marketing',
    request: 'ergonomic 3D knitted mesh running shoe on wet concrete',
    looks: ['35mm', 'phone'],
  });
  assert.deepEqual(meshShoe.errors, []);

  const relightVase = buildPrompt({
    preset: 'lighting-weather',
    request: 'Relight this terracotta clay vase with warm 3200K lamp light, 50mm lens',
    refs: ['/tmp/vase.png'],
  });
  assert.deepEqual(relightVase.errors, []);

  // Engineering dimensions in mm pass on scientific-educational, while camera optics fail
  const sciPipe = buildPrompt({
    preset: 'scientific-educational',
    request: 'cutaway diagram of a 25mm copper pipe and 100mm brass valve',
  });
  assert.deepEqual(sciPipe.errors, []);

  const sciCamera = buildPrompt({
    preset: 'scientific-educational',
    request: 'cutaway diagram of a heart, 50mm prime lens, 5600K',
  });
  assert.equal(sciCamera.errors.length, 1);

  // Comma-list negation passes; unscanned fields (Color palette, Constraints) are caught
  const negatedList = buildPrompt({
    preset: 'stylized-concept',
    request: '2D inked comic alley at night, no photography, 35mm film grain, or 5600K lighting',
  });
  assert.deepEqual(negatedList.errors, []);

  const hiddenFieldLeak = buildPrompt({
    preset: 'stylized-concept',
    request: '2D inked comic alley at night',
    sets: { 'Color palette': 'neutral 5600K daylight balance', Constraints: 'eyes directly to lens' },
  });
  assert.equal(hiddenFieldLeak.errors.length, 1);
  assert.match(hiddenFieldLeak.errors[0].msg, /5600K/);
  assert.match(hiddenFieldLeak.errors[0].msg, /eyes directly to lens/);
});

test('image header parser handles PNG, JPEG, WebP, stub rejection, and aspect drift', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-img-hdr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(parseImageBuffer(makePng(1792, 1024)), { w: 1792, h: 1024, format: 'png' });
  assert.deepEqual(parseImageBuffer(makeJpeg(1024, 1536)), { w: 1024, h: 1536, format: 'jpeg' });
  assert.deepEqual(parseImageBuffer(makeWebpVp8x(1280, 720)), { w: 1280, h: 720, format: 'webp' });

  const stub = path.join(dir, 'stub.png');
  fs.writeFileSync(stub, makePng(1024, 1024, 128));
  assert.equal(imageOk(stub), null, 'files < 10 KB must fail stub check');

  const real = path.join(dir, 'real.png');
  fs.writeFileSync(real, makePng(1792, 1024, 15_000));
  assert.deepEqual(imageDimensions(real), { w: 1792, h: 1024, format: 'png' });
  assert.equal(imageOk(real)?.w, 1792);

  assert.equal(aspectDrift(1792, 1024, '16:9'), false);
  assert.equal(aspectDrift(1024, 1024, '16:9'), true);
});

test('claimImagePaths never overwrites existing files and validateName blocks traversal', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-img-claim-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  for (const bad of ['a/b', 'a\\b', '..', '../outside', 'a..b', 'a\0b', '.', 'a b', 'foo&calc', 'CON', 'nul.txt', '.hidden']) {
    assert.ok(validateName(bad), `expected rejection for ${JSON.stringify(bad)}`);
  }
  assert.equal(validateName('hero-still_01'), null);

  fs.writeFileSync(path.join(dir, 'same.png'), 'ORIGINAL');
  const first = claimImagePaths(dir, 'same', 1, 'spec 1');
  assert.equal(first.outs[0], path.join(dir, 'same-2.png'));
  assert.equal(first.promptFile, path.join(dir, 'same-2.prompt.txt'));
  assert.equal(fs.readFileSync(path.join(dir, 'same.png'), 'utf8'), 'ORIGINAL');

  const second = claimImagePaths(dir, 'same', 1, 'spec 2');
  assert.equal(second.outs[0], path.join(dir, 'same-3.png'));
  assert.equal(fs.readFileSync(first.promptFile, 'utf8'), 'spec 1\n');
  assert.equal(fs.readFileSync(second.promptFile, 'utf8'), 'spec 2\n');

  // Multi-variant runs use -v1/-v2 so they never collide with -2/-3 version stems
  const batch = claimImagePaths(dir, 'multi', 2, 'spec multi');
  assert.deepEqual(batch.outs, [path.join(dir, 'multi-v1.png'), path.join(dir, 'multi-v2.png')]);
});

test('codexQuota detects 429 and resets_at epoch', () => {
  assert.equal(codexQuota('normal completion log'), null);
  const q1 = codexQuota('error: usage_limit_reached {"resets_at": 1800000000}');
  assert.ok(q1?.msg.includes('resets at '));
  assert.ok(q1?.resetsAt);
  const q2 = codexQuota('HTTP 429 Too Many Requests');
  assert.ok(q2?.msg.includes('no resets_at'));
});

test('runImage (Codex path): generates PNG, preloads refs with view_image, cleans temp spec', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-img-run-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const refPath = path.join(dir, 'input.png');
  fs.writeFileSync(refPath, makePng(1024, 1024));
  const capturePath = path.join(dir, 'captured.json');

  const fakeBin = makeFakeCodex(
    dir,
    `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const cwd = process.cwd();
const msg = fs.readFileSync(0, 'utf8');
const specMatch = msg.match(/\\.\\/(\\.codex-image-[^\\s]+\\.spec\\.txt)/);
const outMatch = msg.match(/copy the final PNG to \\.\\/([^\\s]+)/);
const specText = fs.readFileSync(path.join(cwd, specMatch[1]), 'utf8');
fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ args, msg, specText }));
const outFile = path.join(cwd, outMatch[1]);
fs.mkdirSync(path.dirname(outFile), { recursive: true });
const png = Buffer.alloc(14000);
Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]).copy(png, 0);
png.writeUInt32BE(13, 8); png.write('IHDR', 12, 'ascii');
png.writeUInt32BE(1536, 16); png.writeUInt32BE(1024, 20);
fs.writeFileSync(outFile, png);
console.log(outFile);
`,
  );

  const isolatedCfg = { XDG_CONFIG_HOME: path.join(dir, 'xdg'), CODEX_IMAGE_CONFIG_PATH: '', CODEX_IMAGE_ACCOUNTS_DIR: '', CODEX_IMAGE_CODEX_MODEL: '' };
  const res = await withEnv({ ...isolatedCfg, CODEX_IMAGE_CODEX_BIN: fakeBin, CODEX_HOME: path.join(dir, 'codex-home') }, () =>
    runImage({
      preset: 'identity-preserve',
      request: 'swap jacket to charcoal wool coat',
      refs: [refPath],
      cwd: dir,
      out: path.join(dir, 'out'),
      name: 'coat-edit',
    }),
  );

  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.images.length, 1);
  assert.equal(res.images[0].w, 1536);
  assert.equal(res.images[0].h, 1024);
  assert.equal(res.images[0].model, 'codex image_gen (gpt-6.2-sol, ChatGPT subscription)');

  const captured = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
  assert.deepEqual(captured.args, [
    'exec',
    '--ignore-user-config',
    '-m',
    'gpt-6.2-sol',
    '-c',
    'model_reasoning_effort=low',
    '-c',
    'model_provider=openai',
    '-c',
    'approval_policy=never',
    '-s',
    'workspace-write',
    '--skip-git-repo-check',
    '-',
  ]);
  assert.match(captured.msg, /view_image tool \(Image 1\)/);
  assert.match(captured.msg, /EDIT flow/);
  assert.match(captured.msg, /never copy any pre-existing image/);
  assert.match(captured.specText, /Input images: Image 1: edit target/);

  // Explicit `model` option is OpenAI-API-only and must never override the locked Codex model
  const ignoredModelRes = await withEnv({ ...isolatedCfg, CODEX_IMAGE_CODEX_BIN: fakeBin, CODEX_HOME: path.join(dir, 'codex-home'), CODEX_IMAGE_CODEX_MODEL: undefined }, () =>
    runImage({
      preset: 'logo-brand',
      request: 'minimal leaf emblem',
      model: 'gpt-6.3-astra',
      cwd: dir,
      out: path.join(dir, 'out'),
      name: 'lock-check',
    }),
  );
  assert.equal(ignoredModelRes.ok, true, JSON.stringify(ignoredModelRes));
  assert.equal(ignoredModelRes.images[0].model, 'codex image_gen (gpt-6.2-sol, ChatGPT subscription)');
  const capturedLocked = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
  assert.equal(capturedLocked.args[capturedLocked.args.indexOf('-m') + 1], 'gpt-6.2-sol');

  // Valid CODEX_IMAGE_CODEX_MODEL env override works
  const envOverrideRes = await withEnv({ ...isolatedCfg, CODEX_IMAGE_CODEX_BIN: fakeBin, CODEX_HOME: path.join(dir, 'codex-home'), CODEX_IMAGE_CODEX_MODEL: 'gpt-6.1-terra' }, () =>
    runImage({
      preset: 'logo-brand',
      request: 'minimal wave emblem',
      cwd: dir,
      out: path.join(dir, 'out'),
      name: 'override-check',
    }),
  );
  assert.equal(envOverrideRes.ok, true, JSON.stringify(envOverrideRes));
  assert.equal(envOverrideRes.images[0].model, 'codex image_gen (gpt-6.1-terra, ChatGPT subscription)');
  const capturedOverride = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
  assert.equal(capturedOverride.args[capturedOverride.args.indexOf('-m') + 1], 'gpt-6.1-terra');

  // Invalid or Images-API-only CODEX_IMAGE_CODEX_MODEL fails fast before claiming paths and in doctor()
  for (const badModel of ['gpt-image-2', 'gpt-image-1.5', 'chatgpt-image-latest', 'dall-e-3', 'dall-e-2', '-m evil', 'bad model', 'foo&calc']) {
    const untouchedBadModelOut = path.join(dir, `never-bad-model-${badModel.replace(/[^a-z0-9]/gi, '_')}`);
    const badRes = await withEnv({ ...isolatedCfg, CODEX_IMAGE_CODEX_BIN: fakeBin, CODEX_HOME: path.join(dir, 'codex-home'), CODEX_IMAGE_CODEX_MODEL: badModel }, () =>
      runImage({ preset: 'logo-brand', request: 'leaf', cwd: dir, out: untouchedBadModelOut, name: 'x' }),
    );
    assert.equal(badRes.ok, false, `must reject CODEX_IMAGE_CODEX_MODEL=${badModel}`);
    assert.equal(fs.existsSync(untouchedBadModelOut), false);
    const badDoc = await withEnv({ ...isolatedCfg, CODEX_IMAGE_CODEX_BIN: fakeBin, CODEX_HOME: path.join(dir, 'codex-home'), CODEX_IMAGE_CODEX_MODEL: badModel }, () =>
      doctor(),
    );
    assert.equal(badDoc.ok, false);
    assert.equal(badDoc.codex.model, null);
    assert.ok(badDoc.errors.length >= 1);
  }

  // Older Codex CLI builds without --ignore-user-config automatically fall back while keeping model/provider/approval locked
  const legacyCallsPath = path.join(dir, 'legacy-calls.jsonl');
  const fakeLegacyCodex = makeFakeCodex(
    dir,
    `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(legacyCallsPath)}, JSON.stringify(args) + '\\n');
if (args.includes('--ignore-user-config')) {
  console.error("error: unexpected argument '--ignore-user-config' found");
  process.exit(2);
}
const cwd = process.cwd();
const msg = fs.readFileSync(0, 'utf8');
const specMatch = msg.match(/\\.\\/(\\.codex-image-[^\\s]+\\.spec\\.txt)/);
const outMatch = msg.match(/copy the final PNG to \\.\\/([^\\s]+)/);
if (!fs.existsSync(path.join(cwd, specMatch[1]))) process.exit(3);
const outFile = path.join(cwd, outMatch[1]);
fs.mkdirSync(path.dirname(outFile), { recursive: true });
const png = Buffer.alloc(14000);
Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]).copy(png, 0);
png.writeUInt32BE(13, 8); png.write('IHDR', 12, 'ascii');
png.writeUInt32BE(1024, 16); png.writeUInt32BE(1024, 20);
fs.writeFileSync(outFile, png);
console.log(outFile);
`,
    'fake-legacy-codex',
  );
  const legacyRes = await withEnv({ ...isolatedCfg, CODEX_IMAGE_CODEX_BIN: fakeLegacyCodex, CODEX_HOME: path.join(dir, 'codex-home') }, () =>
    runImage({
      preset: 'logo-brand',
      request: 'minimal legacy emblem',
      cwd: dir,
      out: path.join(dir, 'out'),
      name: 'legacy-fallback',
    }),
  );
  assert.equal(legacyRes.ok, true, JSON.stringify(legacyRes));
  assert.equal(legacyRes.images[0].model, 'codex image_gen (gpt-6.2-sol, ChatGPT subscription)');
  const legacyCalls = fs.readFileSync(legacyCallsPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(legacyCalls.length, 2);
  assert.equal(legacyCalls[0].includes('--ignore-user-config'), true);
  assert.deepEqual(legacyCalls[1], [
    'exec',
    '-m',
    'gpt-6.2-sol',
    '-c',
    'model_reasoning_effort=low',
    '-c',
    'model_provider=openai',
    '-c',
    'approval_policy=never',
    '-s',
    'workspace-write',
    '--skip-git-repo-check',
    '-',
  ]);

  // CLI doctor --text displays locked codex model and fails closed on invalid CODEX_IMAGE_CODEX_MODEL
  const cliPath = fileURLToPath(new URL('../scripts/cli.mjs', import.meta.url));
  const docOk = spawnSync(process.execPath, [cliPath, 'doctor', '--text'], {
    env: { ...process.env, ...isolatedCfg, CODEX_IMAGE_CODEX_BIN: fakeBin, CODEX_HOME: path.join(dir, 'codex-home') },
    encoding: 'utf8',
  });
  assert.equal(docOk.status, 0, docOk.stderr);
  assert.match(docOk.stdout, /^codex model: gpt-6\.2-sol$/m);
  const docBad = spawnSync(process.execPath, [cliPath, 'doctor', '--text'], {
    env: { ...process.env, ...isolatedCfg, CODEX_IMAGE_CODEX_BIN: fakeBin, CODEX_HOME: path.join(dir, 'codex-home'), CODEX_IMAGE_CODEX_MODEL: 'chatgpt-image-latest' },
    encoding: 'utf8',
  });
  assert.equal(docBad.status, 1);
  assert.match(docBad.stderr, /OpenAI Images API model/);

  // Temp spec file must be cleaned up
  const leftoverSpecs = fs.readdirSync(dir).filter((f) => f.startsWith('.codex-image-'));
  assert.deepEqual(leftoverSpecs, []);

  // Preflight rejects missing codex binary before claiming any files or directories
  const untouchedOut = path.join(dir, 'never-created');
  const noBin = await withEnv({ ...isolatedCfg, CODEX_IMAGE_CODEX_BIN: path.join(dir, 'missing-codex') }, () =>
    runImage({ preset: 'logo-brand', request: 'leaf', cwd: dir, out: untouchedOut, name: 'x' }),
  );
  assert.equal(noBin.ok, false);
  assert.equal(fs.existsSync(untouchedOut), false);
});

test('runImage (Codex path): session-scoped recovery ignores other sessions and cleans unrecoverable stubs', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-img-rec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const codexHome = path.join(dir, 'codex-home');
  const mySid = '11111111-2222-3333-4444-555555555555';
  const otherSid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  fs.mkdirSync(path.join(codexHome, 'generated_images', mySid), { recursive: true });
  fs.mkdirSync(path.join(codexHome, 'generated_images', otherSid), { recursive: true });

  // Fake codex writes a 0-byte stub to target, but leaves real PNG in its own session dir and another image in another session dir
  const fakeRecover = makeFakeCodex(
    dir,
    `
import fs from 'node:fs';
import path from 'node:path';
const cwd = process.cwd();
const msg = fs.readFileSync(0, 'utf8');
const outMatch = msg.match(/copy the final PNG to \\.\\/([^\\s]+)/);
const outFile = path.join(cwd, outMatch[1]);
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, Buffer.alloc(0)); // 0-byte stub!
const myPng = Buffer.alloc(13000);
Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]).copy(myPng, 0);
myPng.writeUInt32BE(13, 8); myPng.write('IHDR', 12, 'ascii');
myPng.writeUInt32BE(1024, 16); myPng.writeUInt32BE(1280, 20);
fs.writeFileSync(${JSON.stringify(path.join(codexHome, 'generated_images', mySid, 'real.png'))}, myPng);
const otherPng = Buffer.alloc(13000);
Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]).copy(otherPng, 0);
otherPng.writeUInt32BE(13, 8); otherPng.write('IHDR', 12, 'ascii');
otherPng.writeUInt32BE(999, 16); otherPng.writeUInt32BE(999, 20);
fs.writeFileSync(${JSON.stringify(path.join(codexHome, 'generated_images', otherSid, 'foreign.png'))}, otherPng);
console.log('session id: ${mySid}');
`,
  );

  const isolatedCfg = { XDG_CONFIG_HOME: path.join(dir, 'xdg'), CODEX_IMAGE_CONFIG_PATH: '', CODEX_IMAGE_ACCOUNTS_DIR: '', CODEX_IMAGE_CODEX_MODEL: '' };
  const recovered = await withEnv({ ...isolatedCfg, CODEX_IMAGE_CODEX_BIN: fakeRecover, CODEX_HOME: codexHome }, () =>
    runImage({
      preset: 'ads-marketing',
      request: 'minimal skincare dropper',
      cwd: dir,
      out: path.join(dir, 'out'),
      name: 'rec-test',
    }),
  );

  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.images[0].recovered, true);
  assert.equal(recovered.images[0].w, 1024);
  assert.equal(recovered.images[0].h, 1280);
  // Ensure foreign session image was NOT picked even if searched directly with wrong log
  assert.equal(newestCodexImage(Date.now() - 5000, 'session id: 00000000-0000-0000-0000-000000000000', codexHome), null);

  // Quota exit code 5
  const fakeQuota = makeFakeCodex(
    dir,
    `console.error('429 Too Many Requests: usage_limit_reached resets_at: 1800000000'); process.exit(1);`,
  );
  const quotaRes = await withEnv({ ...isolatedCfg, CODEX_IMAGE_CODEX_BIN: fakeQuota, CODEX_HOME: codexHome }, () =>
    runImage({ preset: 'logo-brand', request: 'geometric leaf mark', cwd: dir, out: path.join(dir, 'out'), name: 'q' }),
  );
  assert.equal(quotaRes.ok, false);
  assert.equal(quotaRes.quota, true);
  assert.equal(quotaRes.exit, QUOTA_EXIT);
});

test('OpenAI opt-in API: validates loopback URL, generates & edits with refs, strips auth on cross-origin redirect', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-img-oai-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Loopback test URL guard
  for (const bad of ['https://127.0.0.1:8080', 'http://evil.example', 'http://localhost:80/x', 'http://127.0.0.1:0', 'http://localhost:@evil:80']) {
    const check = await withEnv({ CODEX_IMAGE_OPENAI_URL: bad }, () => validateLocalTestUrl('CODEX_IMAGE_OPENAI_URL'));
    assert.equal(check.ok, false, `must reject ${bad}`);
  }
  assert.match(validateApiKey('bad\nkey'), /malformed/);
  assert.match(validateApiKey('   '), /malformed/);
  assert.equal(resolveApiSize({ aspect_px: { '16:9': [1792, 1024] } }, '16:9', 'gpt-image-2'), '1792x1024');
  assert.equal(resolveApiSize({ aspect_px: { '16:9': [1792, 1024] } }, '16:9', 'gpt-image-1.5'), '1536x1024');
  assert.equal(resolveApiSize({ aspect_px: {} }, null, 'gpt-image-2', null, true), 'auto');

  // Local stub OpenAI server + second server to verify cross-host redirect strips Authorization
  const pngB64 = makePng(1024, 1024, 12_000).toString('base64');
  let redirectSawAuth = 'NOT_CALLED';
  const targetServer = http.createServer((req, res) => {
    redirectSawAuth = req.headers.authorization || '';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ b64_json: pngB64 }] }));
  });
  await new Promise((r) => targetServer.listen(0, '127.0.0.1', r));
  t.after(() => targetServer.close());
  const targetPort = targetServer.address().port;

  const seen = [];
  const apiServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      seen.push({ url: req.url, contentType: req.headers['content-type'], auth: req.headers.authorization, bodyLen: body.length });
      if (req.url === '/v1/images/generations' && body.toString().includes('TRIGGER_REDIRECT')) {
        res.writeHead(307, { Location: `http://localhost:${targetPort}/v1/images/generations` });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: pngB64 }] }));
    });
  });
  await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));
  t.after(() => apiServer.close());
  const apiPort = apiServer.address().port;

  const env = {
    OPENAI_API_KEY: 'sk-test-secret-key',
    CODEX_IMAGE_OPENAI_URL: `http://127.0.0.1:${apiPort}`,
  };

  // 1. Generate via opt-in OpenAI API
  const genRes = await withEnv(env, () =>
    runImage({
      preset: 'product-mockup',
      request: 'ceramic espresso cup',
      api: 'openai',
      cwd: dir,
      out: path.join(dir, 'out'),
      name: 'cup',
    }),
  );
  assert.equal(genRes.ok, true, JSON.stringify(genRes));
  assert.equal(genRes.api, 'openai');
  assert.equal(genRes.images[0].model, 'gpt-image-2');
  assert.equal(seen[0].url, '/v1/images/generations');
  assert.equal(seen[0].auth, 'Bearer sk-test-secret-key');

  // 2. Edit with ref uses multipart /v1/images/edits
  const ref = path.join(dir, 'ref.png');
  fs.writeFileSync(ref, makePng(1024, 1024));
  const editRes = await withEnv(env, () =>
    runImage({
      preset: 'lighting-weather',
      request: 'shift to overcast light',
      refs: [ref],
      api: 'openai',
      cwd: dir,
      out: path.join(dir, 'out'),
      name: 'cup-edit',
    }),
  );
  assert.equal(editRes.ok, true, JSON.stringify(editRes));
  assert.equal(seen[1].url, '/v1/images/edits');
  assert.match(seen[1].contentType, /multipart\/form-data/);

  // 3. Cross-origin redirect (127.0.0.1 -> localhost) must strip Authorization header
  const redirRes = await withEnv(env, () =>
    runImage({
      preset: 'logo-brand',
      request: 'TRIGGER_REDIRECT',
      api: 'openai',
      cwd: dir,
      out: path.join(dir, 'out'),
      name: 'redir',
    }),
  );
  assert.equal(redirRes.ok, true, JSON.stringify(redirRes));
  assert.equal(redirectSawAuth, '', 'Authorization header must be stripped on cross-origin redirect');
});

test('default output dir config precedence: explicit out > env > config.json > <cwd>/images', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-img-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfgPath = path.join(dir, 'cfg', 'config.json');
  const savedOut = path.join(dir, 'MyImages');
  const envOut = path.join(dir, 'EnvImages');

  await withEnv({ CODEX_IMAGE_CONFIG_PATH: cfgPath, CODEX_IMAGE_OUT_DIR: undefined }, async () => {
    assert.equal(resolveDefaultOutDir(dir).dir, path.join(dir, 'images'));

    const setRes = setOutDir(savedOut, { cwd: dir });
    assert.equal(setRes.ok, true);
    assert.equal(fs.existsSync(savedOut), true);
    assert.equal(getConfigStatus(dir).effective_out_dir, savedOut);

    // Env overrides saved config
    await withEnv({ CODEX_IMAGE_OUT_DIR: envOut }, () => {
      assert.equal(resolveDefaultOutDir(dir).dir, envOut);
      assert.equal(resolveDefaultOutDir(dir).source, 'env:CODEX_IMAGE_OUT_DIR');
    });

    // Reset restores fallback
    const resetRes = setOutDir(null, { cwd: dir });
    assert.equal(resetRes.ok, true);
    assert.equal(resetRes.out_dir, null);
    assert.equal(resolveDefaultOutDir(dir).dir, path.join(dir, 'images'));

    // Rejects existing regular file, control chars, and relative paths when requireAbsolute=true
    const blockingFile = path.join(dir, 'not-a-dir.txt');
    fs.writeFileSync(blockingFile, 'hi');
    assert.equal(setOutDir(blockingFile, { cwd: dir }).ok, false);
    assert.equal(setOutDir('bad\npath', { cwd: dir }).ok, false);
    assert.equal(setOutDir('relative/dir', { cwd: dir, requireAbsolute: true }).ok, false);
  });
});
