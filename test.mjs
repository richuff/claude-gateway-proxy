import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createProxyServer, DEFAULT_CLAUDE_MODELS } from './server.mjs';

test('admin UI, upstream fetch, /v1/models discovery, and model rewrite SSE forwarding', async t => {
  let receivedBody;
  let receivedAuth;
  const upstream = http.createServer((req, res) => {
    receivedAuth = req.headers['x-api-key'];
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
      res.write('event: message_start\ndata: {"type":"message_start"}\n\n');
      res.end('data: [DONE]\n\n');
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

  // 5. /v1/messages rewrites claude-opus-4-5 to glm-4.5 and streams SSE
  const msgRes = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'test-key-123' },
    body: JSON.stringify({ model: 'claude-opus-4-5', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(msgRes.status, 200);
  assert.match(await msgRes.text(), /message_start/);
  assert.equal(receivedBody.model, 'glm-4.5');
  assert.equal(receivedAuth, 'test-key-123');
});
