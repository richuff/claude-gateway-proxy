import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createProxyServer, DEFAULT_CLAUDE_MODELS } from './server.mjs';

test('admin UI, upstream fetch, /v1/models discovery, and model rewrite SSE forwarding', async t => {
  let receivedBody;
  let receivedAuth;
  let receivedHeaders;
  const upstream = http.createServer((req, res) => {
    receivedAuth = req.headers['x-api-key'];
    receivedHeaders = req.headers;
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'glm-5.3' }, { id: 'glm-4.5' }] }));
      return;
    }
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      receivedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":12}}}\n\n');
      res.end('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":34}}\n\n');
    });
  });

  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;

  const proxy = createProxyServer({
    host: '127.0.0.1',
    port: 0,
    upstream: `http://127.0.0.1:${upstreamPort}`,
    apiKey: '',
    defaultModel: 'glm-5.3',
    rewriteAllClaudeModels: true,
    exposeClaudeModelsOnV1Models: true,
    sanitize: { stripBetas: true, stripCacheControl: true, stripThinking: true },
    claudeModels: DEFAULT_CLAUDE_MODELS,
    upstreamModels: [],
    modelMap: { 'claude-sonnet-4-5': 'glm-5.3' },
  });

  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const proxyPort = proxy.address().port;
  const base = `http://127.0.0.1:${proxyPort}`;

  t.after(() => {
    proxy.close();
    upstream.close();
  });

  // 1. Admin UI serves HTML
  const htmlRes = await fetch(`${base}/`);
  assert.equal(htmlRes.status, 200);
  assert.match(await htmlRes.text(), /Claude Gateway Proxy/);

  // 2. One-click fetch upstream models
  const fetchRes = await fetch(`${base}/__admin/api/fetch-upstream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ apiKey: 'admin-key' }),
  });
  const fetched = await fetchRes.json();
  assert.equal(fetched.ok, true);
  assert.deepEqual(fetched.models, ['glm-5.3', 'glm-4.5']);

  // 3. Claude Desktop /v1/models discovery returns all enabled Claude models
  const modelsRes = await fetch(`${base}/v1/models`);
  const modelsData = await modelsRes.json();
  assert.equal(modelsData.data.length, DEFAULT_CLAUDE_MODELS.length);
  assert.ok(modelsData.data.some(m => m.id === 'claude-sonnet-4-5'));

  // 4. Save custom mapping for claude-opus-4-5 -> glm-4.5
  await fetch(`${base}/__admin/api/config`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ modelMap: { 'claude-opus-4-5': 'glm-4.5' } }),
  });

  // 5. /v1/messages sanitizes beta/cache_control/thinking and rewrites model
  const msgRes = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': 'test-key-123',
      'anthropic-beta': 'interleaved-thinking-2025-05-14',
    },
    body: JSON.stringify({
      model: 'claude-opus-4-5',
      stream: true,
      thinking: { type: 'enabled', budget_tokens: 1024 },
      system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }] }],
    }),
  });
  assert.equal(msgRes.status, 200);
  assert.match(await msgRes.text(), /message_start/);
  assert.equal(receivedBody.model, 'glm-4.5');
  assert.equal(receivedAuth, 'test-key-123');
  assert.equal(receivedHeaders['anthropic-beta'], undefined);
  assert.equal(receivedBody.thinking, undefined);
  assert.equal(receivedBody.system[0].cache_control, undefined);
  assert.equal(receivedBody.messages[0].content[0].cache_control, undefined);
});

test('multi-channel OpenAI protocol translation (streaming + error logging)', async t => {
  let openaiPath;
  let openaiBody;
  let openaiAuth;

  const openaiUpstream = http.createServer((req, res) => {
    openaiPath = req.url;
    openaiAuth = req.headers['authorization'];
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      openaiBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (openaiBody.model === 'bad-model') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'invalid model with secret sk-supersecretkey' } }));
        return;
      }
      if (openaiBody.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"content":"OpenAI"},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2}}\n\n');
        res.end('data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-1',
          choices: [{ message: { role: 'assistant', content: 'Sync OK' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 4, completion_tokens: 2 },
        }));
      }
    });
  });

  await new Promise(resolve => openaiUpstream.listen(0, '127.0.0.1', resolve));
  const oaiPort = openaiUpstream.address().port;

  const proxy = createProxyServer({
    host: '127.0.0.1',
    port: 0,
    defaultChannelId: 'oai',
    channels: [{
      id: 'oai',
      name: 'OpenAI Channel',
      protocol: 'openai',
      baseUrl: `http://127.0.0.1:${oaiPort}/v1`,
      apiKey: 'sk-supersecretkey',
      models: ['deepseek-chat'],
    }],
    defaultModel: 'deepseek-chat',
    rewriteAllClaudeModels: true,
    exposeClaudeModelsOnV1Models: true,
    claudeModels: DEFAULT_CLAUDE_MODELS,
    modelMap: {
      'claude-sonnet-4-5': { channelId: 'oai', model: 'deepseek-chat' },
      'claude-haiku-4-5': { channelId: 'oai', model: 'bad-model' },
    },
  });

  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${proxy.address().port}`;

  t.after(() => {
    proxy.close();
    openaiUpstream.close();
  });

  // 1. Streaming Anthropic -> OpenAI -> Anthropic
  const streamRes = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'claude-sonnet-4-5',
      stream: true,
      system: 'Be brief',
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(streamRes.status, 200);
  const sseText = await streamRes.text();
  assert.equal(openaiPath, '/v1/chat/completions');
  assert.equal(openaiAuth, 'Bearer sk-supersecretkey');
  assert.equal(openaiBody.model, 'deepseek-chat');
  assert.equal(openaiBody.messages[0].role, 'system');
  assert.match(sseText, /event: message_start/);
  assert.match(sseText, /"text":"Hello "/);
  assert.match(sseText, /"text":"OpenAI"/);
  assert.match(sseText, /event: message_stop/);

  // 2. Non-streaming Anthropic -> OpenAI -> Anthropic
  const syncRes = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'claude-sonnet-4-5',
      stream: false,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(syncRes.status, 200);
  const syncJson = await syncRes.json();
  assert.equal(syncJson.type, 'message');
  assert.equal(syncJson.content[0].text, 'Sync OK');
  assert.equal(syncJson.usage.input_tokens, 4);

  // 3. Error detail capture & secret redaction
  const errRes = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'claude-haiku-4-5',
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(errRes.status, 400);
  const stateRes = await (await fetch(`${base}/__admin/api/state`)).json();
  const errLog = stateRes.logs.find(l => l.status === 400);
  assert.ok(errLog);
  assert.ok(!errLog.errorDetail.includes('sk-supersecretkey'));
  assert.match(errLog.errorDetail, /\*\*\*REDACTED\*\*\*/);
});
