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

小程序只向 `VITE_API_BASE_URL` 下的文件代理发送登录凭证。开发环境未配置 `PUBLIC_API_BASE_URL` 时，后端会用 HTTPS 的 `BFF_ORIGIN` 和 `API_PREFIX` 拼出文件代理根地址，本机为 `https://admin.store.test:8444/api/v1`。如果小程序使用独立网关，或部署到生产环境，请显式设置 `PUBLIC_API_BASE_URL`，与小程序业务根地址保持一致。修正配置并重启后端后，刷新原记录即可获取新的图片链接，无需重新上传。

### 小程序语音录入

“随手记事”和巡查通过 `wss://admin.store.test:8444/api/v1/voice/stream` 连接。按[语音网关配置说明](../server/README.md#识别与词表配置)设置 ASR 密钥、WSS 地址及主备模型。未配置热词表的企业直接使用模型原生识别。

如需启用热词，在 `server/.env.local` 的 `ASR_TENANT_VOCABULARIES` 中以小程序“我的”页面显示的企业 ID 为键，指定与主备模型匹配的热词表。修改后重启巡店后端。正式录入不会使用调试入口的 `MAJOR_VOCABULARY_ID` 和 `FALLBACK_VOCABULARY_ID`。

连接正常时握手返回 101，收到 `ready` 后才会启动录音。微信开发者工具若只显示连接失败，请查看巡店后端日志。若提示缺少 ASR 密钥或主备模型配置，核对 `ASR_API_KEY`、`ASR_MODEL_MAJOR` 和 `ASR_MODEL_FALLBACK`。

### 本机 Node.js 与 IAM 证书

在 macOS 上使用 Node.js 22.18+。从 server 目录执行 `npm run dev`，开发进程及 Nest 子进程通过 NODE_OPTIONS 加载 `--use-system-ca`，在 Node 内置根证书之外信任系统钥匙串已信任的 CA。该选项必须在 Node 启动前传入，写入 Nest 启动后读取的 .env.local 无法生效。未关闭域名和证书链校验。可用以下命令检查公钥端点，预期返回 200。

```sh
node --use-system-ca -e "fetch('https://auth.iam.test:8443/.well-known/jwks.json').then(r=>console.log(r.status))"
```

在相邻 iam-center 仓库启动 `./deploy/clients/store-copilot/local-internal.sh`，保持该终端运行。巡店 server/.env.local 使用 IAM_PRODUCT_CODE=STORE_COPILOT 和 IAM_MEMBERS_URL=https://127.0.0.1:9443，IAM_MEMBERS_CERT、IAM_MEMBERS_KEY、IAM_MEMBERS_CA 分别指向 IAM 仓库 deploy/tls/store-local 下的 store-api.pem、store-api.key、ca.pem 绝对路径。内网使用单独的双向 TLS。切勿把私钥或 BFF 密钥放入前端。

本地未设置 IAM_REDIS_URL 时，授权状态通过内网回源，受服务限流约束。巡店自身 Redis 仍用于保存登录事务和会话。生产环境需按接入手册配置独立产品只读账号。本机 DATABASE_URL 指向按 server/prisma/README.md 部署的新版空库，旧库保留，不能在旧库直接部署基线。

### 本机微信订阅与真实推送

仅用于已授权的开发版联调。API 与 AI 继续使用原 9443。通知专用 IAM 监听 127.0.0.1:9444，使用原 CA 和 store-worker 证书，仅登记当前小程序客户端。每分钟取证 30 次、收件核验 360 次。与原 IAM 共用本机数据和凭据缓存。

1. 保持 IAM 本机依赖与证书就绪。确保 server 已构建，server/.env.local 包含本机小程序登记和[模板配置](../docs/iam-integration.md#wx-04-后台直发与回退)，server/.env.worker.local 仅放后台证书和私钥路径。
2. 在仓库根目录首次运行或 IAM 源码更新时，先停止本脚本的 9444 进程，再运行 `sh deploy/wechat-local.sh build`。使用相邻 iam-center 源码独立打包，避免使用缺少微信请求长度修复的旧包。另开终端运行 `sh deploy/wechat-local.sh iam`，等 9444 启动完成。
3. 在已授权范围内设置 WECHAT_ENV=developer、WECHAT_SEND_ENABLED=true 和带时区的 WECHAT_SEND_ENABLED_AT。重载 API，另开终端运行 `sh deploy/wechat-local.sh worker`。仅启动通知消费者，避免同时启动另一份共用后台。切回「我的」点击「订阅微信提醒」。一次申请有效期五分钟，过期后重新进入页面再申请。
4. 停发时先停止上述通知进程，关闭本机真发开关并重载 API，再停止 9444。普通重启保留原启用时间，停发后恢复使用新的启用时间。不要把本机配置复制到生产。
