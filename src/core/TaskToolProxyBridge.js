'use strict';

const http = require('node:http');
const crypto = require('node:crypto');

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_RESULT_BYTES = 2 * 1024 * 1024;

function json(res, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length,
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Task tool request exceeds the size limit.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (_) { reject(new Error('Task tool request must contain valid JSON.')); }
    });
    req.on('error', reject);
  });
}

function normalizeToolDefinitions(definitions) {
  if (!Array.isArray(definitions) || definitions.length > 128) throw new TypeError('Task tool definitions are invalid.');
  const tools = definitions.map(item => {
    const fn = item?.function;
    if (item?.type !== 'function' || typeof fn?.name !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(fn.name)
      || typeof fn.description !== 'string' || !fn.parameters || fn.parameters.type !== 'object') {
      throw new TypeError('Task tool definition is invalid.');
    }
    return { name: fn.name, description: fn.description, inputSchema: fn.parameters };
  });
  if (new Set(tools.map(item => item.name)).size !== tools.length) throw new TypeError('Task tool names must be unique.');
  return tools;
}

async function createTaskToolProxyBridge({ definitions, executeTool } = {}) {
  if (typeof executeTool !== 'function') throw new TypeError('Task tool executor is required.');
  const tools = normalizeToolDefinitions(definitions);
  const byName = new Map(tools.map(tool => [tool.name, tool]));
  const token = crypto.randomBytes(32).toString('hex');
  const server = http.createServer(async (req, res) => {
    if (req.socket.remoteAddress !== '127.0.0.1' && req.socket.remoteAddress !== '::ffff:127.0.0.1') {
      return json(res, 403, { error: 'Loopback clients only.' });
    }
    if (req.headers.authorization !== `Bearer ${token}`) return json(res, 401, { error: 'Unauthorized.' });
    if (req.method === 'GET' && req.url === '/tools') return json(res, 200, { tools });
    if (req.method !== 'POST' || req.url !== '/call') return json(res, 404, { error: 'Not found.' });
    try {
      const input = await readJson(req);
      if (typeof input?.name !== 'string' || !byName.has(input.name)
        || !input.arguments || typeof input.arguments !== 'object' || Array.isArray(input.arguments)) {
        return json(res, 400, { error: 'Tool is not on this task allowlist.' });
      }
      const result = await executeTool(input.name, input.arguments);
      const body = JSON.stringify({ result });
      if (Buffer.byteLength(body) > MAX_RESULT_BYTES) return json(res, 413, { error: 'Task tool result exceeds the size limit.' });
      return json(res, 200, { result });
    } catch (error) {
      return json(res, 200, { error: String(error?.message || error).slice(0, 4000) });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    token,
    tools,
    close: () => new Promise(resolve => server.close(() => resolve()))
  };
}

async function callParent(url, token, pathname, payload) {
  const response = await fetch(`${url}${pathname}`, {
    method: payload === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${token}`, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) },
    body: payload === undefined ? undefined : JSON.stringify(payload),
    signal: AbortSignal.timeout(10 * 60_000)
  });
  const value = await response.json();
  if (!response.ok) throw new Error(value?.error || `Task tool bridge returned HTTP ${response.status}.`);
  return value;
}

async function runMcpServer() {
  const url = String(process.env.ONLY_CHAT_TASK_TOOL_URL || '');
  const token = String(process.env.ONLY_CHAT_TASK_TOOL_TOKEN || '');
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(url) || !/^[a-f0-9]{64}$/.test(token)) {
    throw new Error('Only Chat task tool bridge is not configured.');
  }
  const readline = require('node:readline');
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const write = message => process.stdout.write(`${JSON.stringify(message)}\n`);
  input.on('line', async line => {
    let message;
    try { message = JSON.parse(line); } catch (_) { return; }
    const reply = (result, error) => write(error
      ? { jsonrpc: '2.0', id: message.id ?? null, error: { code: -32603, message: String(error.message || error) } }
      : { jsonrpc: '2.0', id: message.id, result });
    try {
      if (message.method === 'initialize') {
        reply({ protocolVersion: message.params?.protocolVersion || '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'onlychat-task-tools', version: '1.0.0' } });
      } else if (message.method === 'notifications/initialized' || message.method === 'notifications/cancelled') {
        return;
      } else if (message.method === 'ping') {
        reply({});
      } else if (message.method === 'tools/list') {
        const { tools } = await callParent(url, token, '/tools');
        reply({ tools });
      } else if (message.method === 'tools/call') {
        const { result, error } = await callParent(url, token, '/call', {
          name: message.params?.name,
          arguments: message.params?.arguments || {}
        });
        const failure = error || (result?.error ? String(result.error) : result?.blocked === true ? 'Only Chat blocked this tool action.' : '');
        if (failure) reply({ content: [{ type: 'text', text: failure }], structuredContent: result, isError: true });
        else reply({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError: false });
      } else if (message.id !== undefined) {
        reply(null, new Error(`Unsupported method: ${String(message.method)}`));
      }
    } catch (error) { reply(null, error); }
  });
}

if (require.main === module) runMcpServer().catch(error => {
  process.stderr.write(`${String(error?.message || error)}\n`);
  process.exitCode = 1;
});

module.exports = { createTaskToolProxyBridge, normalizeToolDefinitions, callParent, MAX_BODY_BYTES, MAX_RESULT_BYTES };
