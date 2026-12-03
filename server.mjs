import http from 'node:http';
import https from 'node:https';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONFIG_PATH = join(__dirname, 'config.json');
const EXAMPLE_CONFIG_PATH = join(__dirname, 'config.example.json');
const ADMIN_HTML_PATH = join(__dirname, 'public', 'index.html');

const CERT_DIR = join(__dirname, 'certs');
const CERT_PFX_PATH = join(CERT_DIR, 'localhost.pfx');
const CERT_CER_PATH = join(CERT_DIR, 'localhost.cer');
const CERT_PASSWORD = 'claude-gateway-proxy-local';
const CERT_FRIENDLY_NAME = 'Claude Gateway Proxy Local';

const HOP_BY_HOP_REQ = new Set(['host', 'content-length', 'connection', 'keep-alive', 'transfer-encoding']);
const HOP_BY_HOP_RES = new Set(['transfer-encoding', 'content-length', 'content-encoding', 'connection', 'keep-alive']);

export const DEFAULT_CLAUDE_MODELS = [
  { id: 'claude-opus-4-5', label: 'Claude Opus 4.5', enabled: true },
  { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', enabled: true },
  { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', enabled: true },
  { id: 'claude-opus-4-1', label: 'Claude Opus 4.1', enabled: true },
  { id: 'claude-sonnet-4-0', label: 'Claude Sonnet 4', enabled: true },
  { id: 'claude-3-7-sonnet-20250219', label: 'Claude 3.7 Sonnet', enabled: true },
  { id: 'claude-3-5-sonnet-20241022', label: 'Claude 3.5 Sonnet', enabled: true },
  { id: 'claude-3-5-haiku-20241022', label: 'Claude 3.5 Haiku', enabled: true },
];

export function normalizePortProxy(value, base) {
  const v = value && typeof value === 'object' ? value : {};
  const b = base && typeof base === 'object' ? base : {};
  const toHost = (x, fallback) => (typeof x === 'string' && x.trim() ? x.trim() : fallback);
  const toPort = (x, fallback) => {
    const n = Number(x);
    return Number.isInteger(n) && n > 0 && n < 65536 ? n : fallback;
  };
  return {
    listenHost: toHost(v.listenHost, toHost(b.listenHost, '127.0.0.1')),
    listenPort: toPort(v.listenPort, toPort(b.listenPort, 5559)),
    connectHost: toHost(v.connectHost, toHost(b.connectHost, '')),
    connectPort: toPort(v.connectPort, toPort(b.connectPort, 5559)),
    updatedAt: typeof v.updatedAt === 'string' ? v.updatedAt : (typeof b.updatedAt === 'string' ? b.updatedAt : ''),
  };
}

export function readPortProxyRules() {
  const result = spawnSync('netsh', ['interface', 'portproxy', 'show', 'v4tov4'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.status !== 0 || !result.stdout) return [];
  return result.stdout
    .split(/\r?\n/)
    .map(line => line.trim().match(/^(\d{1,3}(?:\.\d{1,3}){3})\s+(\d+)\s+(\d{1,3}(?:\.\d{1,3}){3})\s+(\d+)$/))
    .filter(Boolean)
    .map(m => ({
      listenHost: m[1],
      listenPort: Number(m[2]),
      connectHost: m[3],
      connectPort: Number(m[4]),
    }));
}

export function loadConfig(configPath = DEFAULT_CONFIG_PATH) {
  const sourcePath = existsSync(configPath) ? configPath : EXAMPLE_CONFIG_PATH;
  const fileConfig = JSON.parse(readFileSync(sourcePath, 'utf8'));
  return {
    host: process.env.PROXY_HOST || fileConfig.host || '127.0.0.1',
    port: Number(process.env.PROXY_PORT || fileConfig.port || 4000),
    httpsPort: Number(process.env.PROXY_HTTPS_PORT || fileConfig.httpsPort || 4443),
    httpsEnabled: fileConfig.httpsEnabled === true,
    upstream: (process.env.UPSTREAM_URL || fileConfig.upstream || 'http://127.0.0.1:5559').replace(/\/+$/, ''),
    apiKey: process.env.UPSTREAM_API_KEY ?? fileConfig.apiKey ?? '',
    defaultModel: process.env.TARGET_MODEL || fileConfig.defaultModel || 'glm-5.3',
    rewriteAllClaudeModels: fileConfig.rewriteAllClaudeModels !== false,
    exposeClaudeModelsOnV1Models: fileConfig.exposeClaudeModelsOnV1Models !== false,
    showMappedModelInName: fileConfig.showMappedModelInName !== false,
    claudeModels: Array.isArray(fileConfig.claudeModels) && fileConfig.claudeModels.length
      ? fileConfig.claudeModels
      : DEFAULT_CLAUDE_MODELS,
    upstreamModels: Array.isArray(fileConfig.upstreamModels) ? fileConfig.upstreamModels : [],
    modelMap: fileConfig.modelMap && typeof fileConfig.modelMap === 'object' ? fileConfig.modelMap : {},
    portProxy: normalizePortProxy(fileConfig.portProxy),
  };
}

function saveConfig(configPath, config) {
  const toSave = {
    host: config.host,
    port: config.port,
    httpsPort: config.httpsPort,
    httpsEnabled: config.httpsEnabled === true,
    upstream: config.upstream,
    apiKey: config.apiKey || '',
    defaultModel: config.defaultModel,
    rewriteAllClaudeModels: config.rewriteAllClaudeModels,
    exposeClaudeModelsOnV1Models: config.exposeClaudeModelsOnV1Models,
    showMappedModelInName: config.showMappedModelInName !== false,
    claudeModels: config.claudeModels,
    upstreamModels: config.upstreamModels,
    modelMap: config.modelMap,
    portProxy: normalizePortProxy(config.portProxy),
  };
  writeFileSync(configPath, JSON.stringify(toSave, null, 2) + '\n', 'utf8');
}

export function resolveModel(model, config) {
  if (typeof model !== 'string' || !model) return model;
  if (Object.hasOwn(config.modelMap, model) && config.modelMap[model]) return config.modelMap[model];
  const bare = model.replace(/^anthropic\//i, '');
  if (Object.hasOwn(config.modelMap, bare) && config.modelMap[bare]) return config.modelMap[bare];
  if (config.rewriteAllClaudeModels && /^(anthropic\/)?claude-/i.test(model)) {
    return config.defaultModel;
  }
  return model;
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  });
  res.end(body);
}

export async function fetchUpstreamModels(upstreamUrl, apiKey) {
  const base = upstreamUrl.replace(/\/+$/, '');
  const headers = {
    accept: 'application/json',
    'anthropic-version': '2023-06-01',
  };
  if (apiKey) {
    headers['x-api-key'] = apiKey;
    headers['authorization'] = `Bearer ${apiKey}`;
  }
  const res = await fetch(`${base}/v1/models`, { method: 'GET', headers });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`上游返回 HTTP ${res.status}${text ? ': ' + text.slice(0, 200) : ''}`);
  }
  const payload = await res.json();
  const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : [];
  const ids = [...new Set(list.map(item => (typeof item === 'string' ? item : item?.id || item?.name)).filter(Boolean))];
  return ids;
}

export function buildClaudeModelsResponse(config) {
  const enabled = config.claudeModels.filter(m => m.enabled !== false);
  const showSuffix = config.showMappedModelInName !== false;
  const data = enabled.map(m => {
    const mapped = resolveModel(m.id, config);
    const showMapped = showSuffix && mapped && mapped !== m.id;
    return {
      id: m.id,
      type: 'model',
      object: 'model',
      display_name: showMapped ? `${m.label || m.id} (${mapped})` : (m.label || m.id),
      created: 1735689600,
      created_at: '2025-01-01T00:00:00Z',
      owned_by: 'anthropic',
    };
  });
  return {
    object: 'list',
    data,
    has_more: false,
    first_id: data[0]?.id || null,
    last_id: data.at(-1)?.id || null,
  };
}

export function ensureSelfSignedCert() {
  if (existsSync(CERT_PFX_PATH) && existsSync(CERT_CER_PATH)) return;
  mkdirSync(CERT_DIR, { recursive: true });
  const script = `
$ErrorActionPreference = 'Stop'
$cert = Get-ChildItem Cert:\\CurrentUser\\My | Where-Object { $_.FriendlyName -eq '${CERT_FRIENDLY_NAME}' } | Select-Object -First 1
if (-not $cert) {
  $cert = New-SelfSignedCertificate -Subject 'CN=localhost' -TextExtension @('2.5.29.17={text}DNS=localhost&IPAddress=127.0.0.1','2.5.29.37={text}1.3.6.1.5.5.7.3.1') -CertStoreLocation 'Cert:\\CurrentUser\\My' -NotAfter (Get-Date).AddYears(10) -KeyExportPolicy Exportable -KeyAlgorithm RSA -KeyLength 2048 -FriendlyName '${CERT_FRIENDLY_NAME}'
}
$pwd = ConvertTo-SecureString -String '${CERT_PASSWORD}' -AsPlainText -Force
Export-PfxCertificate -Cert $cert -FilePath '${CERT_PFX_PATH}' -Password $pwd | Out-Null
Export-Certificate -Cert $cert -FilePath '${CERT_CER_PATH}' | Out-Null
& certutil.exe -addstore -user Root '${CERT_CER_PATH}' | Out-Null
if ($LASTEXITCODE -ne 0) { throw '导入受信任根证书失败（certutil 返回 ' + $LASTEXITCODE + '）' }
`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.status !== 0 || !existsSync(CERT_PFX_PATH)) {
    const detail = `${result.stderr || ''} ${result.stdout || ''}`.trim().slice(0, 400) || '未知错误';
    throw new Error(`生成自签名证书失败：${detail}`);
  }
}

export function createProxyServer(initialConfig, options = {}) {
  const config = { ...initialConfig };
  const configPath = options.configPath || null;
  const recentLogs = [];
  const pushLog = entry => {
    recentLogs.unshift({ time: new Date().toISOString(), ...entry });
    if (recentLogs.length > 30) recentLogs.length = 30;
  };

  let httpsServer = null;
  let httpsError = '';
  const getHttpsInfo = () => ({
    enabled: !!httpsServer,
    port: config.httpsPort,
    url: `https://${config.host}:${config.httpsPort}`,
    certExists: existsSync(CERT_PFX_PATH),
    error: httpsError,
  });

  const handler = async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    const method = req.method || 'GET';

    try {
      // 1. Admin Web UI
      if (method === 'GET' && (urlPath === '/' || urlPath === '/admin')) {
        const html = readFileSync(ADMIN_HTML_PATH, 'utf8');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(html);
        return;
      }

      // 2. Admin API: Get State
      if (method === 'GET' && urlPath === '/__admin/api/state') {
        return sendJson(res, 200, {
          config: { ...config },
          https: getHttpsInfo(),
          portProxyRules: readPortProxyRules(),
          logs: recentLogs,
        });
      }

      // 3. Admin API: Save Config & Mappings
      if (method === 'POST' && urlPath === '/__admin/api/config') {
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}');
        if (typeof body.upstream === 'string' && body.upstream.trim()) {
          config.upstream = body.upstream.trim().replace(/\/+$/, '');
        }
        if (typeof body.apiKey === 'string') config.apiKey = body.apiKey.trim();
        if (typeof body.defaultModel === 'string' && body.defaultModel.trim()) {
          config.defaultModel = body.defaultModel.trim();
        }
        if (typeof body.rewriteAllClaudeModels === 'boolean') {
          config.rewriteAllClaudeModels = body.rewriteAllClaudeModels;
        }
        if (typeof body.exposeClaudeModelsOnV1Models === 'boolean') {
          config.exposeClaudeModelsOnV1Models = body.exposeClaudeModelsOnV1Models;
        }
        if (typeof body.showMappedModelInName === 'boolean') {
          config.showMappedModelInName = body.showMappedModelInName;
        }
        if (Array.isArray(body.claudeModels)) {
          config.claudeModels = body.claudeModels
            .filter(m => m && typeof m.id === 'string' && m.id.trim())
            .map(m => ({ id: m.id.trim(), label: (m.label || m.id).trim(), enabled: m.enabled !== false }));
        }
        if (Array.isArray(body.upstreamModels)) {
          config.upstreamModels = [...new Set(body.upstreamModels.filter(x => typeof x === 'string' && x.trim()))];
        }
        if (body.modelMap && typeof body.modelMap === 'object' && !Array.isArray(body.modelMap)) {
          const cleanMap = {};
          for (const [k, v] of Object.entries(body.modelMap)) {
            if (typeof k === 'string' && k.trim() && typeof v === 'string' && v.trim()) {
              cleanMap[k.trim()] = v.trim();
            }
          }
          config.modelMap = cleanMap;
        }
        if (body.portProxy && typeof body.portProxy === 'object' && !Array.isArray(body.portProxy)) {
          const prev = normalizePortProxy(config.portProxy);
          const next = normalizePortProxy(body.portProxy, prev);
          const changed = prev.listenHost !== next.listenHost
            || prev.listenPort !== next.listenPort
            || prev.connectHost !== next.connectHost
            || prev.connectPort !== next.connectPort;
          next.updatedAt = changed ? new Date().toISOString() : prev.updatedAt;
          config.portProxy = next;
        }
        if (configPath) saveConfig(configPath, config);
        return sendJson(res, 200, { ok: true, config });
      }

      // 4. Admin API: Enable / Disable HTTPS
      if (method === 'POST' && urlPath === '/__admin/api/https') {
        const raw = await readRawBody(req);
        const body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
        try {
          if (body.enabled === true) {
            await enableHttps();
            config.httpsEnabled = true;
          } else if (body.enabled === false) {
            await disableHttps();
            config.httpsEnabled = false;
          }
          httpsError = '';
          if (configPath) saveConfig(configPath, config);
          return sendJson(res, 200, { ok: true, https: getHttpsInfo(), config });
        } catch (err) {
          httpsError = err.message;
          return sendJson(res, 500, {
            ok: false,
            error: { type: 'https_error', message: err.message },
            https: getHttpsInfo(),
          });
        }
      }

      // 5. Admin API: Fetch Upstream Models
      if (method === 'POST' && urlPath === '/__admin/api/fetch-upstream') {
        const raw = await readRawBody(req);
        const body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
        const upstream = (body.upstream || config.upstream).replace(/\/+$/, '');
        const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : config.apiKey;
        const models = await fetchUpstreamModels(upstream, apiKey);
        config.upstream = upstream;
        if (typeof body.apiKey === 'string') config.apiKey = apiKey;
        config.upstreamModels = models;
        if (models.length && !models.includes(config.defaultModel)) {
          config.defaultModel = models[0];
        }
        if (configPath) saveConfig(configPath, config);
        return sendJson(res, 200, { ok: true, models, config });
      }

      // 5. Claude Desktop Model Discovery: GET /v1/models
      if (method === 'GET' && urlPath === '/v1/models' && config.exposeClaudeModelsOnV1Models) {
        const payload = buildClaudeModelsResponse(config);
        pushLog({ method, path: req.url, originalModel: '-', mappedModel: `exposed ${payload.data.length} models`, status: 200 });
        return sendJson(res, 200, payload);
      }

      // 6. Standard Proxy Forwarding (with model rewrite)
      const targetUrl = `${config.upstream}${req.url || '/'}`;
      const headers = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (!HOP_BY_HOP_REQ.has(k.toLowerCase()) && v !== undefined) {
          headers[k] = v;
        }
      }

      let bodyToSend;
      let originalModel = '';
      let mappedModel = '';
      const hasBody = !['GET', 'HEAD'].includes(method);
      if (hasBody) {
        const raw = await readRawBody(req);
        if (raw.length > 0) {
          const contentType = String(req.headers['content-type'] || '');
          if (contentType.includes('application/json')) {
            try {
              const parsed = JSON.parse(raw.toString('utf8'));
              if (parsed && typeof parsed === 'object' && typeof parsed.model === 'string') {
                originalModel = parsed.model;
                mappedModel = resolveModel(parsed.model, config);
                if (mappedModel !== parsed.model) {
                  console.log(`[proxy] ${method} ${req.url} | model: ${parsed.model} -> ${mappedModel}`);
                  parsed.model = mappedModel;
                }
              }
              bodyToSend = Buffer.from(JSON.stringify(parsed), 'utf8');
            } catch {
              bodyToSend = raw;
            }
          } else {
            bodyToSend = raw;
          }
        }
      }

      const upstreamRes = await fetch(targetUrl, {
        method,
        headers,
        body: bodyToSend,
      });

      if (originalModel) {
        pushLog({ method, path: req.url, originalModel, mappedModel, status: upstreamRes.status });
      }

      const resHeaders = {};
      upstreamRes.headers.forEach((value, key) => {
        if (!HOP_BY_HOP_RES.has(key.toLowerCase())) {
          resHeaders[key] = value;
        }
      });
      res.writeHead(upstreamRes.status, resHeaders);

      if (upstreamRes.body) {
        const nodeStream = Readable.fromWeb(upstreamRes.body);
        nodeStream.on('error', err => {
          console.error('[proxy] stream error:', err.message);
          if (!res.writableEnded) res.end();
        });
        nodeStream.pipe(res);
      } else {
        res.end();
      }
    } catch (err) {
      console.error('[proxy] error:', err.message);
      if (!res.headersSent) {
        sendJson(res, 502, {
          type: 'error',
          error: { type: 'proxy_error', message: err.message },
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  };

  const enableHttps = async () => {
    ensureSelfSignedCert();
    if (httpsServer) return;
    const pfx = readFileSync(CERT_PFX_PATH);
    const instance = https.createServer({ pfx, passphrase: CERT_PASSWORD }, handler);
    await new Promise((resolve, reject) => {
      const onError = err => {
        instance.off('error', onError);
        reject(err);
      };
      instance.once('error', onError);
      instance.listen(config.httpsPort, config.host, () => {
        instance.off('error', onError);
        resolve();
      });
    });
    instance.on('error', err => console.error('[https] server error:', err.message));
    httpsServer = instance;
  };

  const disableHttps = async () => {
    if (!httpsServer) return;
    const instance = httpsServer;
    httpsServer = null;
    await new Promise(resolve => instance.close(resolve));
  };

  const server = http.createServer(handler);
  server.enableHttps = enableHttps;
  server.disableHttps = disableHttps;
  server.getHttpsInfo = getHttpsInfo;
  server.on('close', () => {
    if (httpsServer) {
      httpsServer.close();
      httpsServer = null;
    }
  });
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const config = loadConfig();
  const server = createProxyServer(config, { configPath: DEFAULT_CONFIG_PATH });
  server.listen(config.port, config.host, async () => {
    console.log(`Claude Gateway Proxy listening on http://${config.host}:${config.port}`);
    console.log(`Admin UI: http://${config.host}:${config.port}/`);
    console.log(`Forwarding -> ${config.upstream} (default: ${config.defaultModel})`);
    if (config.httpsEnabled) {
      try {
        await server.enableHttps();
        console.log(`HTTPS: https://${config.host}:${config.httpsPort}`);
      } catch (err) {
        console.error('[https] 启动失败:', err.message);
      }
    }
  });
}
