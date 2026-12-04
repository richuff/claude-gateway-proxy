English | [简体中文](README.zh-CN.md)

# Claude Gateway Proxy

A lightweight local reverse proxy that transparently rewrites Claude Desktop's compliant model IDs
(such as `claude-sonnet-4-5` and `anthropic/claude-*`) to the actual upstream gateway model
(default: `glm-5.3`) and streams requests to `http://127.0.0.1:5559`.

## Start

Double-click `start.cmd`, or run:

```powershell
cd path\to\claude-gateway-proxy
npm start
```

Default listener: `http://127.0.0.1:4000`

## Claude Desktop configuration

- **Gateway base URL**: `http://127.0.0.1:4000`
- **Model ID**: `claude-sonnet-4-5`
- **Display name**: `glm-5.3`
- **Claude model behind this ID**: `claude-sonnet-4-5`

## Custom configuration

Before the first run, copy `config.example.json` to `config.json`, then adjust the listen port,
upstream URL, and model mapping rules as needed.

`config.json` and `certs/` are local files listed in `.gitignore`; they are never committed.
You can also provide the upstream API key through the `UPSTREAM_API_KEY` environment variable.
