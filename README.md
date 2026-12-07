# ChillEast AI 转发 与 ICS Worker

为 [ChillEast（自在东湖）](https://github.com/SoilZhu/ChillEast) 提供服务。

- **OpenAI 兼容 AI 转发（`chilleast-llm-api.soilzhu.su`）**：在更新客户端的前提下，通过修改 Worker 密钥切换上游运营商或模型。
- **基于 R2 的课表 ICS 订阅（`ics.chilleast.soilzhu.su`）**：通过 `chilleast-ics` R2 存储桶托管 `/{uuid}/timetable.ics` 订阅文件。

## 接口说明

- `GET /health`：健康检查。
- `GET /v1/models`：`Authorization: Bearer <WORKER_API_KEY>`，返回当前生效的 `UPSTREAM_MODEL`。
- `POST /v1/chat/completions`：`Authorization: Bearer <WORKER_API_KEY>`，配置 `UPSTREAM_MODEL` 后覆盖请求体中的 `model`，并流式透传上游响应与 CORS 头。
- `GET | HEAD | PUT | DELETE /{uuid}/timetable.ics`：`GET`/`HEAD` 公开读取；`PUT`/`DELETE` 需 `Authorization: Bearer <WORKER_API_KEY>`。

## 本地开发与校验

```bash
npm install
cp .dev.vars.example .dev.vars
npm run check
npm run dev
```

## 密钥配置与部署

```bash
wrangler secret put WORKER_API_KEY    # 客户端请求使用的共享密钥
wrangler secret put UPSTREAM_API_KEY  # 上游大模型服务商 API Key
npm run deploy:dry                    # 部署前预检
npm run deploy                        # 正式部署
```

> 将 Build command 设置为 `npm run check && npx wrangler deploy`，确保错误或失败时不会自动部署。

## 开源协议与商标声明

- **源代码协议**：采用 [MIT License](LICENSE) 开源。
- **商标与名称限制**：MIT 协议仅授权源代码本身，**不授予**使用 **ChillEast**、**自在东湖** 等项目名称、Logo、标识或相关域名的权利。详见 [TRADEMARK.md](TRADEMARK.md)。
