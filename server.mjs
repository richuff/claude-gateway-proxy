import http from 'node:http';
import https from 'node:https';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { Readable, Transform } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  sanitizeAnthropicRequest,
  anthropicToOpenAI,
  openAIToAnthropicResponse,
  createOpenAIToAnthropicStream,
} from './converter.mjs';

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

export function normalizeSanitize(value) {
  const v = value && typeof value === 'object' ? value : {};
  return {
    stripBetas: v.stripBetas === true,
    stripCacheControl: v.stripCacheControl === true,
    stripThinking: v.stripThinking === true,
  };
}

export function normalizeChannels(rawChannels, fallbackUpstream, fallbackKey, fallbackModels) {
  if (Array.isArray(rawChannels) && rawChannels.length > 0) {
    const seen = new Set();
    return rawChannels
      .filter(ch => ch && typeof ch === 'object' && typeof ch.baseUrl === 'string' && ch.baseUrl.trim())
      .map((ch, idx) => {
        let id = (typeof ch.id === 'string' && ch.id.trim()) ? ch.id.trim() : `ch-${idx + 1}`;
        while (seen.has(id)) id += '_';
        seen.add(id);
        return {
          id,
          name: (typeof ch.name === 'string' && ch.name.trim()) ? ch.name.trim() : id,
          protocol: ch.protocol === 'openai' ? 'openai' : 'anthropic',
          baseUrl: ch.baseUrl.trim().replace(/\/+$/, ''),
          apiKey: typeof ch.apiKey === 'string' ? ch.apiKey.trim() : '',
          models: Array.isArray(ch.models) ? [...new Set(ch.models.filter(x => typeof x === 'string' && x.trim()))] : [],
        };
      });
  }
  return [{
    id: 'default',
    name: '默认上游',
    protocol: 'anthropic',
    baseUrl: (fallbackUpstream || 'http://127.0.0.1:5559').replace(/\/+$/, ''),
    apiKey: fallbackKey || '',
    models: Array.isArray(fallbackModels) ? [...new Set(fallbackModels.filter(Boolean))] : [],
  }];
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
  const upstream = (process.env.UPSTREAM_URL || fileConfig.upstream || 'http://127.0.0.1:5559').replace(/\/+$/, '');
  const apiKey = process.env.UPSTREAM_API_KEY ?? fileConfig.apiKey ?? '';
  const upstreamModels = Array.isArray(fileConfig.upstreamModels) ? fileConfig.upstreamModels : [];
  const channels = normalizeChannels(fileConfig.channels, upstream, apiKey, upstreamModels);
  const defaultChannelId = channels.some(c => c.id === fileConfig.defaultChannelId)
    ? fileConfig.defaultChannelId
    : channels[0].id;

  return {
    host: process.env.PROXY_HOST || fileConfig.host || '127.0.0.1',
    port: Number(process.env.PROXY_PORT || fileConfig.port || 4000),
    httpsPort: Number(process.env.PROXY_HTTPS_PORT || fileConfig.httpsPort || 4443),
    httpsEnabled: fileConfig.httpsEnabled === true,
    upstream: channels.find(c => c.id === defaultChannelId)?.baseUrl || upstream,
    apiKey: channels.find(c => c.id === defaultChannelId)?.apiKey ?? apiKey,
    defaultChannelId,
    channels,
    defaultModel: process.env.TARGET_MODEL || fileConfig.defaultModel || 'glm-5.3',
    rewriteAllClaudeModels: fileConfig.rewriteAllClaudeModels !== false,
    exposeClaudeModelsOnV1Models: fileConfig.exposeClaudeModelsOnV1Models !== false,
    showMappedModelInName: fileConfig.showMappedModelInName !== false,
    sanitize: normalizeSanitize(fileConfig.sanitize),
    claudeModels: Array.isArray(fileConfig.claudeModels) && fileConfig.claudeModels.length
      ? fileConfig.claudeModels
      : DEFAULT_CLAUDE_MODELS,
    upstreamModels: [...new Set(channels.flatMap(c => c.models))],
    modelMap: fileConfig.modelMap && typeof fileConfig.modelMap === 'object' ? fileConfig.modelMap : {},
    portProxy: normalizePortProxy(fileConfig.portProxy),
  };
}

function saveConfig(configPath, config) {
  const defCh = config.channels?.find(c => c.id === config.defaultChannelId) || config.channels?.[0];
  const toSave = {
    host: config.host,
    port: config.port,
    httpsPort: config.httpsPort,
    httpsEnabled: config.httpsEnabled === true,
    upstream: defCh?.baseUrl || config.upstream,
    apiKey: defCh?.apiKey ?? config.apiKey ?? '',
    defaultChannelId: config.defaultChannelId,
    channels: config.channels,
    defaultModel: config.defaultModel,
    rewriteAllClaudeModels: config.rewriteAllClaudeModels,
    exposeClaudeModelsOnV1Models: config.exposeClaudeModelsOnV1Models,
    showMappedModelInName: config.showMappedModelInName !== false,
    sanitize: normalizeSanitize(config.sanitize),
    claudeModels: config.claudeModels,
    upstreamModels: [...new Set((config.channels || []).flatMap(c => c.models || []))],
    modelMap: config.modelMap,
    portProxy: normalizePortProxy(config.portProxy),
  };
  writeFileSync(configPath, JSON.stringify(toSave, null, 2) + '\n', 'utf8');
}

export function getDefaultChannel(config) {
  const channels = normalizeChannels(config.channels, config.upstream, config.apiKey, config.upstreamModels);
  return channels.find(c => c.id === config.defaultChannelId) || channels[0];
}

export function resolveTarget(model, config) {
  const channels = normalizeChannels(config.channels, config.upstream, config.apiKey, config.upstreamModels);
  const defaultChannel = channels.find(c => c.id === config.defaultChannelId) || channels[0];

  const lookup = entry => {
    if (!entry) return null;
    if (typeof entry === 'string' && entry.trim()) {
      return { channel: defaultChannel, model: entry.trim() };
    }
    if (typeof entry === 'object' && typeof entry.model === 'string' && entry.model.trim()) {
      const ch = channels.find(c => c.id === entry.channelId) || defaultChannel;
      return { channel: ch, model: entry.model.trim() };
    }
    return null;
  };

  if (typeof model === 'string' && model) {
    const direct = lookup(Object.hasOwn(config.modelMap, model) ? config.modelMap[model] : null);
    if (direct) return direct;
    const bare = model.replace(/^anthropic\//i, '');
    const bareHit = lookup(Object.hasOwn(config.modelMap, bare) ? config.modelMap[bare] : null);
    if (bareHit) return bareHit;
    if (config.rewriteAllClaudeModels && /^(anthropic\/)?claude-/i.test(model)) {
      return { channel: defaultChannel, model: config.defaultModel };
    }
  }
  return { channel: defaultChannel, model };
}

export function resolveModel(model, config) {
  return resolveTarget(model, config).model;
}

function buildApiUrl(baseUrl, endpoint) {
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/v1') && endpoint.startsWith('/v1/')) {
    return `${clean}${endpoint.slice(3)}`;
  }
  return `${clean}${endpoint}`;
}

function redactSecrets(text, secrets = []) {
  let out = String(text || '');
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 6) {
      out = out.replaceAll(s, '***REDACTED***');
    }
  }
  return out;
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
  const url = buildApiUrl(upstreamUrl, '/v1/models');
  const headers = {
    accept: 'application/json',
    'anthropic-version': '2023-06-01',
  };
  if (apiKey) {
    headers['x-api-key'] = apiKey;
    headers['authorization'] = `Bearer ${apiKey}`;
  }
  const res = await fetch(url, { method: 'GET', headers });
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
    const target = resolveTarget(m.id, config);
    const mapped = target.model;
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

function cleanModelMap(rawMap) {
  const cleanMap = {};
  for (const [k, v] of Object.entries(rawMap)) {
    const key = typeof k === 'string' ? k.trim() : '';
    if (!key) continue;
    if (typeof v === 'string' && v.trim()) {
      cleanMap[key] = v.trim();
    } else if (v && typeof v === 'object' && typeof v.model === 'string' && v.model.trim()) {
      cleanMap[key] = {
        channelId: typeof v.channelId === 'string' && v.channelId.trim() ? v.channelId.trim() : 'default',
        model: v.model.trim(),
      };
    }
  }
  return cleanMap;
}

export function createProxyServer(initialConfig, options = {}) {
  const config = {
    ...initialConfig,
    channels: normalizeChannels(initialConfig.channels, initialConfig.upstream, initialConfig.apiKey, initialConfig.upstreamModels),
    sanitize: normalizeSanitize(initialConfig.sanitize),
  };
  if (!config.defaultChannelId && config.channels[0]) config.defaultChannelId = config.channels[0].id;

  const configPath = options.configPath || null;
  const recentLogs = [];
  const pushLog = entry => {
    const item = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, time: new Date().toISOString(), ...entry };
    recentLogs.unshift(item);
    if (recentLogs.length > 50) recentLogs.length = 50;
    return item;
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

  const AUTOSTART_TASK_NAME = 'ClaudeGatewayProxy';
  const getAutoStartStatus = () => {
    if (process.platform !== 'win32') return { supported: false, enabled: false, state: '' };
    const r = spawnSync('schtasks.exe', ['/Query', '/TN', AUTOSTART_TASK_NAME, '/FO', 'LIST'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (r.status !== 0) return { supported: true, enabled: false, state: '' };
    const m = (r.stdout || '').match(/(?:Status|状态):\s*(.+)/i);
    return { supported: true, enabled: true, state: m ? m[1].trim() : 'Ready' };
  };

  const setAutoStart = enabled => {
    if (process.platform !== 'win32') throw new Error('仅支持 Windows 任务计划程序');
    const nodeExe = process.execPath.replace(/'/g, "''");
    const workDir = __dirname.replace(/'/g, "''");
    const script = enabled
      ? `
$ErrorActionPreference = 'Stop'
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Days 0) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -Command \`"& '${nodeExe}' server.mjs\`"" -WorkingDirectory '${workDir}'
Register-ScheduledTask -TaskName '${AUTOSTART_TASK_NAME}' -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Claude Gateway Proxy' -Force | Out-Null
`
      : `Unregister-ScheduledTask -TaskName '${AUTOSTART_TASK_NAME}' -Confirm:$false -ErrorAction SilentlyContinue`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (r.status !== 0) {
      throw new Error((r.stderr || r.stdout || '操作失败').trim().slice(0, 300));
    }
    return getAutoStartStatus();
  };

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
          autoStart: getAutoStartStatus(),
          portProxyRules: readPortProxyRules(),
          logs: recentLogs,
        });
      }

      // 3. Admin API: Save Config & Mappings
      if (method === 'POST' && urlPath === '/__admin/api/config') {
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}');

        if (Array.isArray(body.channels) && body.channels.length > 0) {
          config.channels = normalizeChannels(body.channels);
        } else {
          if (typeof body.upstream === 'string' && body.upstream.trim()) {
            const defCh = getDefaultChannel(config);
            defCh.baseUrl = body.upstream.trim().replace(/\/+$/, '');
          }
          if (typeof body.apiKey === 'string') {
            const defCh = getDefaultChannel(config);
            defCh.apiKey = body.apiKey.trim();
          }
        }

        if (typeof body.defaultChannelId === 'string' && config.channels.some(c => c.id === body.defaultChannelId)) {
          config.defaultChannelId = body.defaultChannelId;
        } else if (!config.channels.some(c => c.id === config.defaultChannelId)) {
          config.defaultChannelId = config.channels[0].id;
        }

        const defCh = getDefaultChannel(config);
        config.upstream = defCh.baseUrl;
        config.apiKey = defCh.apiKey;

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
        if (body.sanitize && typeof body.sanitize === 'object') {
          config.sanitize = normalizeSanitize(body.sanitize);
        }
        if (Array.isArray(body.claudeModels)) {
          config.claudeModels = body.claudeModels
            .filter(m => m && typeof m.id === 'string' && m.id.trim())
            .map(m => ({ id: m.id.trim(), label: (m.label || m.id).trim(), enabled: m.enabled !== false }));
        }
        if (Array.isArray(body.upstreamModels)) {
          config.upstreamModels = [...new Set(body.upstreamModels.filter(x => typeof x === 'string' && x.trim()))];
        } else {
          config.upstreamModels = [...new Set(config.channels.flatMap(c => c.models || []))];
        }
        if (body.modelMap && typeof body.modelMap === 'object' && !Array.isArray(body.modelMap)) {
          config.modelMap = cleanModelMap(body.modelMap);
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

      // 4.5 Admin API: Enable / Disable Windows Scheduled Task Auto-Start
      if (method === 'POST' && urlPath === '/__admin/api/autostart') {
        const raw = await readRawBody(req);
        const body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
        try {
          const autoStart = setAutoStart(body.enabled === true);
          return sendJson(res, 200, { ok: true, autoStart });
        } catch (err) {
          return sendJson(res, 500, {
            ok: false,
            error: { type: 'autostart_error', message: err.message },
            autoStart: getAutoStartStatus(),
          });
        }
      }

      // 5. Admin API: Fetch Upstream Models (supports channelId or legacy single-upstream)
      if (method === 'POST' && urlPath === '/__admin/api/fetch-upstream') {
        const raw = await readRawBody(req);
        const body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
        const ch = body.channelId
          ? config.channels.find(c => c.id === body.channelId) || getDefaultChannel(config)
          : getDefaultChannel(config);

        const baseUrl = (body.baseUrl || body.upstream || ch.baseUrl || config.upstream).replace(/\/+$/, '');
        const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : (ch.apiKey || config.apiKey);
        const models = await fetchUpstreamModels(baseUrl, apiKey);

        ch.baseUrl = baseUrl;
        if (typeof body.apiKey === 'string') ch.apiKey = apiKey;
        ch.models = models;

        const defCh = getDefaultChannel(config);
        config.upstream = defCh.baseUrl;
        config.apiKey = defCh.apiKey;
        config.upstreamModels = [...new Set(config.channels.flatMap(c => c.models || []))];
        if (ch.id === defCh.id && models.length && !models.includes(config.defaultModel)) {
          config.defaultModel = models[0];
        }
        if (configPath) saveConfig(configPath, config);
        return sendJson(res, 200, { ok: true, channelId: ch.id, models, config });
      }

      // 6. Claude Desktop Model Discovery: GET /v1/models
      if (method === 'GET' && urlPath === '/v1/models' && config.exposeClaudeModelsOnV1Models) {
        const payload = buildClaudeModelsResponse(config);
        pushLog({
          method,
          path: req.url,
          channel: 'local',
          protocol: 'anthropic',
          originalModel: '-',
          mappedModel: `exposed ${payload.data.length} models`,
          status: 200,
          durationMs: 0,
        });
        return sendJson(res, 200, payload);
      }

      // 7. Proxy Forwarding (Multi-channel, Sanitization, Optional OpenAI Translation)
      const startAt = Date.now();
      const headers = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (!HOP_BY_HOP_REQ.has(k.toLowerCase()) && v !== undefined) {
          headers[k] = v;
        }
      }

      let rawBody = Buffer.alloc(0);
      let parsedBody = null;
      let originalModel = '';
      let targetChannel = getDefaultChannel(config);
      let mappedModel = '';
      const hasBody = !['GET', 'HEAD'].includes(method);

      if (hasBody) {
        rawBody = await readRawBody(req);
        if (rawBody.length > 0 && String(req.headers['content-type'] || '').includes('application/json')) {
          try {
            parsedBody = JSON.parse(rawBody.toString('utf8'));
            if (parsedBody && typeof parsedBody === 'object' && typeof parsedBody.model === 'string') {
              originalModel = parsedBody.model;
              const resolved = resolveTarget(parsedBody.model, config);
              targetChannel = resolved.channel;
              mappedModel = resolved.model;
            }
          } catch {
            parsedBody = null;
          }
        }
      }

      const incomingAuth = headers['x-api-key'] || (typeof headers['authorization'] === 'string' ? headers['authorization'].replace(/^Bearer\s+/i, '') : '');
      const effectiveKey = targetChannel.apiKey || incomingAuth;
      const secretList = [targetChannel.apiKey, config.apiKey, incomingAuth];

      const isOpenAIMessages = targetChannel.protocol === 'openai' && method === 'POST' && urlPath === '/v1/messages' && parsedBody;
      let targetUrl = buildApiUrl(targetChannel.baseUrl, req.url || '/');
      let bodyToSend = rawBody.length ? rawBody : undefined;

      if (isOpenAIMessages) {
        const sanitized = sanitizeAnthropicRequest(parsedBody, headers, config.sanitize);
        const openaiPayload = anthropicToOpenAI(sanitized, mappedModel || parsedBody.model);
        targetUrl = buildApiUrl(targetChannel.baseUrl, '/v1/chat/completions');
        bodyToSend = Buffer.from(JSON.stringify(openaiPayload), 'utf8');

        delete headers['x-api-key'];
        delete headers['anthropic-version'];
        delete headers['anthropic-beta'];
        headers['content-type'] = 'application/json';
        if (effectiveKey) headers['authorization'] = `Bearer ${effectiveKey}`;
      } else if (parsedBody) {
        const sanitized = sanitizeAnthropicRequest(parsedBody, headers, config.sanitize);
        if (mappedModel && mappedModel !== sanitized.model) {
          console.log(`[proxy] ${method} ${req.url} | ${targetChannel.name} | model: ${originalModel} -> ${mappedModel}`);
          sanitized.model = mappedModel;
        }
        if (targetChannel.apiKey && !headers['x-api-key'] && !headers['authorization']) {
          headers['x-api-key'] = targetChannel.apiKey;
        } else if (targetChannel.apiKey && targetChannel.id !== config.defaultChannelId) {
          headers['x-api-key'] = targetChannel.apiKey;
        }
        bodyToSend = Buffer.from(JSON.stringify(sanitized), 'utf8');
      } else if (targetChannel.apiKey && !headers['x-api-key'] && !headers['authorization']) {
        headers['x-api-key'] = targetChannel.apiKey;
      }

      const upstreamRes = await fetch(targetUrl, {
        method,
        headers,
        body: bodyToSend,
      });

      const logEntry = pushLog({
        method,
        path: req.url,
        channel: targetChannel.name,
        protocol: targetChannel.protocol,
        originalModel: originalModel || '-',
        mappedModel: mappedModel || '-',
        status: upstreamRes.status,
        durationMs: Date.now() - startAt,
        ttftMs: null,
        usage: null,
        errorDetail: '',
      });

      // Handle upstream errors cleanly and record error details
      if (upstreamRes.status >= 400) {
        const errBuf = Buffer.from(await upstreamRes.arrayBuffer());
        const errText = errBuf.toString('utf8');
        logEntry.durationMs = Date.now() - startAt;
        logEntry.errorDetail = redactSecrets(errText, secretList).slice(0, 1200);

        if (isOpenAIMessages) {
          return sendJson(res, upstreamRes.status, {
            type: 'error',
            error: {
              type: 'upstream_error',
              message: logEntry.errorDetail || `Upstream HTTP ${upstreamRes.status}`,
            },
          });
        }
        const errHeaders = {};
        upstreamRes.headers.forEach((value, key) => {
          if (!HOP_BY_HOP_RES.has(key.toLowerCase())) errHeaders[key] = value;
        });
        res.writeHead(upstreamRes.status, errHeaders);
        res.end(errBuf);
        return;
      }

      // OpenAI -> Anthropic Response Conversion
      if (isOpenAIMessages) {
        const isStream = Boolean(parsedBody.stream);
        if (isStream && upstreamRes.body) {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          });
          const nodeStream = Readable.fromWeb(upstreamRes.body);
          let firstChunk = true;
          const tap = new Transform({
            transform(chunk, _enc, cb) {
              if (firstChunk) {
                firstChunk = false;
                logEntry.ttftMs = Date.now() - startAt;
              }
              cb(null, chunk);
            },
          });
          const converterStream = createOpenAIToAnthropicStream(originalModel || mappedModel, usage => {
            logEntry.usage = usage;
          });
          converterStream.on('end', () => {
            logEntry.durationMs = Date.now() - startAt;
          });
          nodeStream.on('error', err => {
            logEntry.errorDetail = err.message;
            if (!res.writableEnded) res.end();
          });
          nodeStream.pipe(tap).pipe(converterStream).pipe(res);
          return;
        }
        const openaiJson = await upstreamRes.json();
        const anthropicJson = openAIToAnthropicResponse(openaiJson, originalModel || mappedModel);
        logEntry.durationMs = Date.now() - startAt;
        logEntry.usage = anthropicJson.usage;
        return sendJson(res, 200, anthropicJson);
      }

      // Native Anthropic Pass-through (streaming or JSON)
      const resHeaders = {};
      upstreamRes.headers.forEach((value, key) => {
        if (!HOP_BY_HOP_RES.has(key.toLowerCase())) {
          resHeaders[key] = value;
        }
      });
      res.writeHead(upstreamRes.status, resHeaders);

      if (upstreamRes.body) {
        const nodeStream = Readable.fromWeb(upstreamRes.body);
        let firstChunk = true;
        let sseTail = '';
        const inspector = new Transform({
          transform(chunk, _enc, cb) {
            if (firstChunk) {
              firstChunk = false;
              logEntry.ttftMs = Date.now() - startAt;
            }
            const text = sseTail + chunk.toString('utf8');
            const lines = text.split(/\r?\n/);
            sseTail = lines.pop() ?? '';
            for (const line of lines) {
              if (!line.startsWith('data:')) continue;
              const payload = line.slice(5).trim();
              if (!payload || payload === '[DONE]') continue;
              try {
                const obj = JSON.parse(payload);
                const u = obj.usage || obj.message?.usage;
                if (u && (u.input_tokens || u.output_tokens)) {
                  logEntry.usage = {
                    input_tokens: u.input_tokens ?? logEntry.usage?.input_tokens ?? 0,
                    output_tokens: u.output_tokens ?? logEntry.usage?.output_tokens ?? 0,
                  };
                }
              } catch {}
            }
            cb(null, chunk);
          },
          flush(cb) {
            logEntry.durationMs = Date.now() - startAt;
            cb();
          },
        });
        nodeStream.on('error', err => {
          console.error('[proxy] stream error:', err.message);
          logEntry.errorDetail = err.message;
          if (!res.writableEnded) res.end();
        });
        nodeStream.pipe(inspector).pipe(res);
      } else {
        logEntry.durationMs = Date.now() - startAt;
        res.end();
      }
    } catch (err) {
      console.error('[proxy] error:', err.message);
      pushLog({
        method,
        path: req.url,
        channel: '-',
        protocol: '-',
        originalModel: '-',
        mappedModel: '-',
        status: 502,
        durationMs: 0,
        errorDetail: err.message,
      });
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
    console.log(`Default channel: ${getDefaultChannel(config).name} -> ${getDefaultChannel(config).baseUrl} (${config.defaultModel})`);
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
