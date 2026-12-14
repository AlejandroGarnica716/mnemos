#!/usr/bin/env node
// Mnemos MCP server: newline-delimited JSON-RPC 2.0 over stdin/stdout, no dependencies.
// Claude Code starts it from the plugin's .mcp.json (server key "memory") with CLAUDE_PROJECT_DIR
// set; the memory engine resolves the project root from there.
//
// Rules: stdout carries protocol messages only; diagnostics go to stderr. The server never exits
// on a bad message; it answers with a JSON-RPC error and keeps going. It makes no network calls.

import { createInterface } from 'node:readline';
import { TOOLS, callTool } from './tools.mjs';

const SERVER_INFO = { name: 'mnemos-memory', title: 'Mnemos memory', version: '0.1.0' };
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const INSTRUCTIONS = [
  'Mnemos keeps this project\'s decisions, rules and lessons between sessions, in <project>/.mnemos/.',
  'Use remember when the person agrees or corrects something that should outlive this session (with the reason they gave, never an invented one, and the narrowest true scope);',
  'recall before deciding something the project may already have settled; update or retire when a memory changed or ended;',
  'report_violation when a remembered rule was broken. Never put secrets in a memory.',
].join(' ');

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const replyError = (id, code, message, data) => send({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } });
const log = (...a) => process.stderr.write(`[mnemos] ${a.join(' ')}\n`);

function handle(msg) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    if (msg && msg.id !== undefined) replyError(msg.id ?? null, -32600, 'Invalid Request');
    return;
  }
  const { id, method, params } = msg;
  const isNotification = id === undefined;
  if (isNotification) return; // notifications/initialized, notifications/cancelled, ...

  switch (method) {
    case 'initialize': {
      const asked = params?.protocolVersion;
      const protocolVersion = PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0];
      return reply(id, { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS });
    }
    case 'ping':
      return reply(id, {});
    case 'tools/list':
      return reply(id, {
        tools: TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations })),
      });
    case 'tools/call': {
      const name = params?.name;
      if (typeof name !== 'string') return replyError(id, -32602, 'Invalid params: tools/call needs a tool name');
      const result = callTool(name, params.arguments ?? {});
      if (result === null) return replyError(id, -32602, `Unknown tool: ${name}. Available: ${TOOLS.map((t) => t.name).join(', ')}`);
      return reply(id, result);
    }
    default:
      return replyError(id, -32601, `Method not found: ${method}`);
  }
}

function main() {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return replyError(null, -32700, 'Parse error'); }
    try {
      if (Array.isArray(msg)) msg.forEach(handle); else handle(msg);
    } catch (e) {
      log('unexpected error:', e?.stack || e);
      if (msg && msg.id !== undefined) replyError(msg.id, -32603, 'Internal error');
    }
  });
  rl.on('close', () => process.exit(0));
}

main();
