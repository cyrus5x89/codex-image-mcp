import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const serverPath = fileURLToPath(new URL('../scripts/mcp.mjs', import.meta.url));

function makePng(w, h) {
  const buf = Buffer.alloc(12_000);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(w, 16);
  buf.writeUInt32BE(h, 20);
  return buf;
}

test('MCP stdio server handles initialize, resources, tools/list, dry_run, kind guards, and doctor', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-mcp-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fakeBin = path.join(dir, process.platform === 'win32' ? 'fake-codex.cmd' : 'fake-codex');
  const script = `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.99.0-test'); process.exit(0); }
if (args[0] === 'login') {
  const home = process.env.CODEX_HOME;
  fs.mkdirSync(home, { recursive: true });
  const payload = Buffer.from(JSON.stringify({ email: 'mcp-acc@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } })).toString('base64url');
  fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: 'h.' + payload + '.s', access_token: 'tok' } }));
  console.log('Logged in');
  process.exit(0);
}
const cwd = process.cwd();
const msg = fs.readFileSync(0, 'utf8');
const outMatch = msg.match(/copy the final PNG to \\.\\/([^\\s]+)/);
const outFile = path.join(cwd, outMatch[1]);
fs.mkdirSync(path.dirname(outFile), { recursive: true });
const png = Buffer.alloc(12000);
Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]).copy(png, 0);
png.writeUInt32BE(13, 8); png.write('IHDR', 12, 'ascii');
png.writeUInt32BE(1024, 16); png.writeUInt32BE(1024, 20);
fs.writeFileSync(outFile, png);
console.log(outFile);
`;
  if (process.platform === 'win32') {
    const js = path.join(dir, 'fake-codex.mjs');
    fs.writeFileSync(js, script);
    fs.writeFileSync(fakeBin, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);
  } else {
    fs.writeFileSync(fakeBin, `#!${process.execPath}\n${script}`, { mode: 0o755 });
  }

  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      HOME: dir,
      USERPROFILE: dir,
      CODEX_IMAGE_CODEX_BIN: fakeBin,
      CODEX_IMAGE_CODEX_MODEL: '',
      CODEX_HOME: path.join(dir, 'codex-home'),
      CODEX_IMAGE_CONFIG_PATH: path.join(dir, 'config.json'),
      CODEX_IMAGE_OUT_DIR: '',
      OPENAI_API_KEY: '',
    },
  });
  const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (msg) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
  const recv = async () => JSON.parse((await lines.next()).value);
  const parsePayload = (reply) => JSON.parse(reply.result.content[0].text);

  try {
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
    const init = await recv();
    assert.equal(init.result.serverInfo.name, 'codex-image');
    assert.equal(init.result.protocolVersion, '2025-11-25');

    send({ id: 2, method: 'tools/list' });
    const tools = (await recv()).result.tools.map((x) => x.name);
    assert.deepEqual(tools, [
      'codex_image_list',
      'codex_image_generate',
      'codex_image_edit',
      'codex_image_doctor',
      'codex_image_login',
      'codex_image_accounts',
      'codex_image_config',
    ]);

    send({ id: 3, method: 'resources/list' });
    assert.equal((await recv()).result.resources[0].uri, 'codex-image://guide');

    send({ id: 4, method: 'resources/read', params: { uri: 'codex-image://guide' } });
    assert.match((await recv()).result.contents[0].text, /Look Bible/);

    send({ id: 5, method: 'tools/call', params: { name: 'codex_image_doctor', arguments: {} } });
    const doc = parsePayload(await recv());
    assert.equal(doc.ok, true);
    assert.equal(doc.codex.version, 'codex-cli 0.99.0-test');
    assert.equal(doc.codex.model, 'gpt-6.2-sol');

    send({
      id: 6,
      method: 'tools/call',
      params: {
        name: 'codex_image_generate',
        arguments: {
          preset: 'product-mockup',
          request: 'matte aluminum flashlight on concrete',
          looks: ['50mm', 'square', 'studio', 'clean'],
          dry_run: true,
        },
      },
    });
    const dry = parsePayload(await recv());
    assert.equal(dry.ok, true);
    assert.equal(dry.dry_run, true);
    assert.match(dry.prompt, /Use case: product-mockup/);

    // Kind mismatch guard: generate tool refuses edit preset
    send({
      id: 7,
      method: 'tools/call',
      params: {
        name: 'codex_image_generate',
        arguments: { preset: 'identity-preserve', request: 'swap shirt' },
      },
    });
    const badKind = await recv();
    assert.equal(badKind.result.isError, true);
    assert.match(parsePayload(badKind).errors[0].fix, /codex_image_edit/);

    // Real generation via fake codex
    send({
      id: 8,
      method: 'tools/call',
      params: {
        name: 'codex_image_generate',
        arguments: {
          preset: 'logo-brand',
          request: 'minimal geometric compass',
          cwd: dir,
          out: path.join(dir, 'out'),
          name: 'compass',
        },
      },
    });
    const gen = parsePayload(await recv());
    assert.equal(gen.ok, true, JSON.stringify(gen));
    assert.equal(gen.images[0].w, 1024);

    // Edit tool via fake codex
    const ref = path.join(dir, 'base.png');
    fs.writeFileSync(ref, makePng(1024, 1024));
    send({
      id: 9,
      method: 'tools/call',
      params: {
        name: 'codex_image_edit',
        arguments: {
          preset: 'precise-object-edit',
          request: 'remove the mug on the right',
          refs: [ref],
          cwd: dir,
          out: path.join(dir, 'out'),
          name: 'edited',
        },
      },
    });
    const edited = parsePayload(await recv());
    assert.equal(edited.ok, true, JSON.stringify(edited));
    assert.equal(edited.images[0].w, 1024);

    // Configure persistent default output folder via MCP and verify generate uses it without explicit `out`
    const customOut = path.join(dir, 'custom-library');
    send({
      id: 10,
      method: 'tools/call',
      params: { name: 'codex_image_config', arguments: { out_dir: customOut } },
    });
    const cfgSet = parsePayload(await recv());
    assert.equal(cfgSet.ok, true);
    assert.equal(cfgSet.effective_out_dir, customOut);

    send({
      id: 11,
      method: 'tools/call',
      params: {
        name: 'codex_image_generate',
        arguments: { preset: 'logo-brand', request: 'simple pine tree mark', cwd: dir, name: 'pine' },
      },
    });
    const genCfg = parsePayload(await recv());
    assert.equal(genCfg.ok, true, JSON.stringify(genCfg));
    assert.equal(path.dirname(genCfg.images[0].file), customOut);

    // Multi-account login & accounts management via MCP
    send({
      id: 120,
      method: 'tools/call',
      params: { name: 'codex_image_login', arguments: { name: 'acc2', activate: true } },
    });
    const loginRes = parsePayload(await recv());
    assert.equal(loginRes.ok, true, JSON.stringify(loginRes));
    assert.equal(loginRes.account, 'acc2');
    assert.equal(loginRes.email, 'mcp-acc@example.com');
    assert.equal(loginRes.plan, 'plus');
    assert.equal(loginRes.active, 'acc2');

    send({
      id: 121,
      method: 'tools/call',
      params: { name: 'codex_image_accounts', arguments: { action: 'list' } },
    });
    const listAcc = parsePayload(await recv());
    assert.equal(listAcc.ok, true);
    assert.equal(listAcc.active, 'acc2');
    assert.ok(listAcc.accounts.some((a) => a.name === 'acc2' && a.ready));

    send({
      id: 122,
      method: 'tools/call',
      params: { name: 'codex_image_accounts', arguments: { action: 'remove', name: 'acc2' } },
    });
    const rmAcc = parsePayload(await recv());
    assert.equal(rmAcc.ok, true);
    assert.equal(rmAcc.removed, 'acc2');

    // Relative out_dir without cwd rejected in MCP mode
    send({
      id: 12,
      method: 'tools/call',
      params: { name: 'codex_image_config', arguments: { out_dir: 'relative/path' } },
    });
    const relErr = await recv();
    assert.equal(relErr.result.isError, true);

    // Malformed JSON line returns JSON-RPC -32700 parse error without poisoning stream
    child.stdin.write('{not valid json\n');
    const parseErr = await recv();
    assert.equal(parseErr.error.code, -32700);

    // Unknown tool returns isError
    send({ id: 13, method: 'tools/call', params: { name: 'nope', arguments: {} } });
    const unk = await recv();
    assert.equal(unk.result.isError, true);

    // Trailing request without newline before EOF still flushes response cleanly
    child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 14, method: 'ping' }));
    const pong = await recv();
    assert.equal(pong.id, 14);
    assert.deepEqual(pong.result, {});
  } finally {
    if (!child.stdin.writableEnded) child.stdin.end();
  }
});
