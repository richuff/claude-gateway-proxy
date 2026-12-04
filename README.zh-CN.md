[English](README.md) | 简体中文

# Claude Gateway Proxy

用于将 **Claude Desktop** 的合规模型名（如 `claude-sonnet-4-5`、`anthropic/claude-*`）在本地透明改写为上游网关实际模型名（默认 `glm-5.3`）并流式转发给 `http://127.0.0.1:5559`。

## 启动方式

双击运行 `start.cmd`，或在终端中执行：

```powershell
cd path\to\claude-gateway-proxy
npm start
```

默认监听：`http://127.0.0.1:4000`

## Claude Desktop 配置

- **Gateway base URL**：`http://127.0.0.1:4000`
- **Model ID**：`claude-sonnet-4-5`
- **Display name**：`glm-5.3`
- **Claude model behind this ID**：`claude-sonnet-4-5`

## 自定义配置

首次运行前可复制 `config.example.json` 为 `config.json`，再按需修改监听端口、上游地址与模型映射规则。

`config.json`、`certs/` 均为本地文件，已加入 `.gitignore`，不会提交到仓库；上游 API Key 也可通过环境变量 `UPSTREAM_API_KEY` 提供。
