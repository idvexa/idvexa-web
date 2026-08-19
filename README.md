# IDVexa

IDVexa 是一版面向海外数字服务需求的 MVP。项目使用 Cloudflare Workers + Static Assets + D1 构建，提供订单提交、进度查询、管理员后台、自动化接口等基础能力。

## 已完成能力（第一版）

- 公开首页 `/`：服务入口 + 诊断 + 订单提交。
- 订单提交：服务端自动生成订单号（如 `IDV-YYYYMMDD-0001`）、随机查询码。
- 查询接口：`/order` + `/api/orders/lookup`（订单号 + 查询码双校验）。
- 管理后台：登录保护、订单列表、筛选、详情、状态更新、内部/公开备注。
- 事件日志：客户可见与内部日志分离。
- D1 数据持久化。
- 自动化接口：`/api/automation/jobs*`，支持 Bearer Token 保护。
- 基础隐私页与服务条款。

## 技术栈

- TypeScript
- Hono
- Cloudflare Workers
- Cloudflare Static Assets
- Cloudflare D1

## 本地开发

```bash
cd C:\Users\32440\OneDrive\文档\ChatGPT\客
npm install
npm run typecheck
npm run d1:migrate
npm run dev
```

## 数据库迁移

执行：

```bash
npm run d1:migrate
```

本地环境会在 `.wrangler/state` 下创建本地数据库。

## 环境变量 / Secrets

- `ADMIN_LOGIN_SECRET`：后台登录密钥
- `ADMIN_SESSION_SECRET`：管理员会话签名密钥
- `AUTOMATION_API_TOKEN`：自动化接口访问令牌
- `LOOKUP_CODE_PEPPER`：查询码哈希加盐（建议设置）
- `ENVIRONMENT`：本地/预发布环境标签（可选）

说明：`.env` 与 `.dev.vars` 未提交版本库。

生产环境中应使用 `wrangler secret put` 配置以下敏感项：

```bash
wrangler secret put ADMIN_LOGIN_SECRET
wrangler secret put ADMIN_SESSION_SECRET
wrangler secret put AUTOMATION_API_TOKEN
wrangler secret put LOOKUP_CODE_PEPPER
```

如需临时本地测试，可在命令行设置：

```bash
wrangler dev --local --var ADMIN_LOGIN_SECRET=xxx --var ADMIN_SESSION_SECRET=yyy --var AUTOMATION_API_TOKEN=zzz
```

## Cloudflare 配置（基础）

- Worker 名称建议：`idvexa-web`
- D1 数据库名称：`idvexa-db`
- Static Assets 指向 `./public`
- 建议新增 D1 绑定名：`DB`

## 部署

1. 推送到 GitHub（仓库 `idvexa/idvexa-web`）。
2. 通过 Cloudflare Pages/Workers 构建面板关联仓库并自动部署。
3. 绑定 D1 数据库与自定义环境变量/Secrets。
4. 在域名面板完成 `idvexa.xyz` 的站点绑定。

## 生产域名与跳转

- 主域名：`https://idvexa.xyz`
- 若启用 `www.idvexa.xyz`，请在 Cloudflare 的规则中将 `www` 转发到主域名。

## 测试命令

### 编译与静态检查

```bash
npm run typecheck
npm run lint
```

### 本地验收建议

- 创建订单：访问 `/` 提交表单。
- 查询订单：访问 `/order` 录入订单号和查询码。
- 错误查询码校验：使用错误查询码应返回 404。
- 管理登录：未配置 Secret 时应返回后端配置提示；配置后可登录。
- 修改状态：管理员修改订单状态应写入日志。
- 自动化鉴权：`/api/automation/jobs` 未带 Token 时应拒绝。
- 404：访问不存在页面应返回 `/404.html`。

## 已知限制（本版）

- 未接入支付，不涉及微信/支付宝；
- 自动化仅提供任务接口，不执行真实平台操作。
- 查询码采用哈希存储，查询接口不会返回原始哈希。

## 下一步建议

- 增加自动化 job 并发锁与重试策略可观测性；
- 增加管理员审计日志；
- 增加更完善的自动化失败分类与告警。

