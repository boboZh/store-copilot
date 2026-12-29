# Store 本地 HTTPS 网关

在仓库根目录操作。网关只监听 127.0.0.1，不对局域网真机开放。无需修改全局 Nginx 或 IAM 网关。

1. 本机准备 Nginx 和 mkcert。macOS 可用 `brew install nginx mkcert`。新机器首次使用 mkcert 时运行 `mkcert -install`，让浏览器信任本机开发 CA。
2. 确认 /etc/hosts 有 `127.0.0.1 admin.store.test`。若浏览器报 ERR_CONNECTION_CLOSED，检查代理绕过名单，将 admin.store.test、auth.iam.test、admin.iam.test 设为直连。
3. 在 server/.env.local 设置 `BFF_ORIGIN=https://admin.store.test:8444`。保持前端 API 基址为 `/api`。分别在 server 和 admin-web 目录运行 `npm run dev`。已启动的后端需重新加载环境变量。
4. 运行 `./deploy/https.sh start`，打开 [管理端](https://admin.store.test:8444/)。首次运行自动签发域名证书。证书和私钥在 deploy/tls，进程文件在 deploy/run，均由 Git 忽略。

| 命令 | 用途 |
| --- | --- |
| `./deploy/https.sh check` | 证书不存在时生成并检查 Nginx 配置 |
| `./deploy/https.sh reload` | 校验后重载运行中的网关 |
| `./deploy/https.sh stop` | 停止本项目网关 |

页面和热更新转发到 localhost:2001，/api/ 原路径转发到 127.0.0.1:3000，支持 WebSocket。可直接核对依赖就绪状态。

```sh
curl --noproxy admin.store.test -fsS https://admin.store.test:8444/api/v1/health/ready
```

## IAM 联调

IAM 签发地址为 `https://auth.iam.test:8443`。WEB 客户端需精确登记 `https://admin.store.test:8444/api/v1/bff/callback`，在后端注入对应的 BFF_CLIENT_ID 和 BFF_CLIENT_SECRET。完整配置见 [IAM 接入说明](../docs/iam-integration.md)。本机网关证书仅用于 Store 站点，IAM 内网 mTLS 使用单独登记的客户端证书。

### 微信小程序联调

在 server/.env.local 设置 `IAM_MINI_CLIENT_ID`，值取自 IAM 为 STORE_COPILOT 登记的 WECHAT_MINI 客户端，与小程序构建时的 `VITE_IAM_CLIENT_ID` 一致。Web 的 `BFF_CLIENT_ID` 单独保留。修改后重启巡店后端，若改了小程序环境变量还需重新编译小程序。

微信登录成功后，若 `GET /api/v1/me` 返回 401 且原因为 `INVALID_TOKEN`，先核对这两个小程序标识。开发环境允许只配 Web 客户端，此时后端会拒绝小程序令牌。

### 小程序语音录入

“随手记事”和巡查通过 `wss://admin.store.test:8444/api/v1/voice/stream` 连接。按[语音网关配置说明](../server/README.md#识别与词表配置)在 `server/.env.local` 设置 `ASR_TENANT_VOCABULARIES`，键取小程序“我的”页面显示的企业 ID。每家企业分别指定与主备模型匹配的热词表。修改后重启巡店后端。

微信开发者工具可能只显示连接失败。若服务端提示“当前租户未配置 ASR_TENANT_VOCABULARIES”，说明握手已通过鉴权，但缺少该企业的映射，返回 503。仅设置调试入口的 `MAJOR_VOCABULARY_ID` 和 `FALLBACK_VOCABULARY_ID` 无法启用正式录入。连接正常时握手返回 101，收到 `ready` 后才会启动录音。

### 本机 Node.js 与 IAM 证书

在 macOS 上使用 Node.js 22.18+。从 server 目录执行 `npm run dev`，开发进程及 Nest 子进程通过 NODE_OPTIONS 加载 `--use-system-ca`，在 Node 内置根证书之外信任系统钥匙串已信任的 CA。该选项必须在 Node 启动前传入，写入 Nest 启动后读取的 .env.local 无法生效。未关闭域名和证书链校验。可用以下命令检查公钥端点，预期返回 200。

```sh
node --use-system-ca -e "fetch('https://auth.iam.test:8443/.well-known/jwks.json').then(r=>console.log(r.status))"
```

在相邻 iam-center 仓库启动 `./deploy/clients/store-copilot/local-internal.sh`，保持该终端运行。巡店 server/.env.local 使用 IAM_PRODUCT_CODE=STORE_COPILOT 和 IAM_MEMBERS_URL=https://127.0.0.1:9443，IAM_MEMBERS_CERT、IAM_MEMBERS_KEY、IAM_MEMBERS_CA 分别指向 IAM 仓库 deploy/tls/store-local 下的 store-api.pem、store-api.key、ca.pem 绝对路径。内网使用单独的双向 TLS。切勿把私钥或 BFF 密钥放入前端。

本地未设置 IAM_REDIS_URL 时，授权状态通过内网回源，受服务限流约束。巡店自身 Redis 仍用于保存登录事务和会话。生产环境需按接入手册配置独立产品只读账号。本机 DATABASE_URL 指向按 server/prisma/README.md 部署的新版空库，旧库保留，不能在旧库直接部署基线。
