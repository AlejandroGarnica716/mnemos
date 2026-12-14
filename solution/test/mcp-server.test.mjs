// The MCP server as Claude Code sees it: a child process speaking JSON-RPC over stdio.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempProject } from './helpers.mjs';

const SERVER = fileURLToPath(new URL('../mcp/server.mjs', import.meta.url));

function startServer(projectDir) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: projectDir };
  delete env.CLAUDE_PLUGIN_ROOT;
  const child = spawn(process.execPath, [SERVER], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = [];
  const waiters = [];
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      lines.push(line);
      const msg = JSON.parse(line); // every stdout line must be JSON
      const w = waiters.findIndex((x) => x.id === msg.id);
      if (w >= 0) waiters.splice(w, 1)[0].resolve(msg);
    }
  });
  let nextId = 1;
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    waiters.push({ id, resolve });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 5000).unref();
  });
  const raw = (text, id) => new Promise((resolve) => { waiters.push({ id, resolve }); child.stdin.write(`${text}\n`); });
  const notify = (method) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  const stop = () => new Promise((resolve) => { child.on('exit', resolve); child.stdin.end(); });
  return { request, raw, notify, stop, lines };
}

test('handshake, tool list, a real remember/recall round trip, and protocol errors', async () => {
  const dir = tempProject();
  fs.mkdirSync(path.join(dir, '.git'));
  const s = startServer(path.join(dir));
  try {
    const init = await s.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
    assert.equal(init.result.serverInfo.name, 'mnemos-memory');
    assert.match(init.result.instructions, /remember/);
    s.notify('notifications/initialized');

    const old = await s.request('initialize', { protocolVersion: '1999-01-01' });
    assert.equal(old.result.protocolVersion, '2025-06-18');

    const list = await s.request('tools/list', {});
    assert.equal(list.result.tools.length, 11);
    assert.ok(list.result.tools.every((t) => t.inputSchema && t.description && t.annotations));

    const saved = await s.request('tools/call', { name: 'remember', arguments: {
      statement: 'Never edit files in .portalconfig/: pac regenerates them.',
      rationale: 'pac pages download overwrites them.',
      scope: { paths: ['**/.portalconfig/**'] },
      source: { who: 'user' },
    } });
    assert.equal(saved.result.isError, undefined);
    const id = saved.result.content[0].text.match(/mn_\d{8}_[0-9a-f]{6}/)[0];
    assert.ok(fs.existsSync(path.join(dir, '.mnemos', 'memories', `${id}.json`)), 'memory file written in the project');

    const found = await s.request('tools/call', { name: 'recall', arguments: { path: path.join(dir, 'site', '.portalconfig', 'a.yml') } });
    assert.match(found.result.content[0].text, new RegExp(id));

    const bad = await s.request('tools/call', { name: 'remember', arguments: { statement: 'x', scope: {} } });
    assert.equal(bad.result.isError, true);

    const unknownTool = await s.request('tools/call', { name: 'nope', arguments: {} });
    assert.equal(unknownTool.error.code, -32602);
    const unknownMethod = await s.request('resources/list', {});
    assert.equal(unknownMethod.error.code, -32601);
    assert.deepEqual((await s.request('ping')).result, {});
    const parse = await s.raw('{ not json', null);
    assert.equal(parse.error.code, -32700);
  } finally {
    await s.stop();
  }
  assert.ok(s.lines.every((l) => l.startsWith('{"jsonrpc":"2.0"')), 'stdout holds protocol messages only');
});
