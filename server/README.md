# Store Copilot Server

基于 **Node.js 22 + TypeScript + NestJS (Fastify) + PostgreSQL (Prisma) + Redis (ioredis)** 的核心服务端骨架。

## 已内置能力

- **基础配置**：`@nestjs/config` + `zod` 启动期环境变量强校验（`src/config/`）
- **数据库与缓存**：Prisma PostgreSQL（`src/infra/prisma/`）与 `ioredis` Redis（`src/infra/redis/`，含 JSON 存取与分布式锁）
- **统一响应**：`TransformResponseInterceptor` 统一返回 `{ code, message, data, requestId, timestamp }`，支持 `@SkipResponseWrap()`
- **统一异常**：`AllExceptionsFilter` 统一处理 `BusinessException`、`HttpException`、Prisma 异常与未知异常
- **日志与追踪**：`nestjs-pino`（`pino-http`）结构化 JSON 日志、开发环境彩色美化、敏感字段脱敏、`x-request-id` 与 `AsyncLocalStorage` 上下文透传
- **参数校验**：全局 `ValidationPipe`（自动类型转换、禁止未声明字段、字段级错误聚合输出）
- **健康检查与 API 文档**：`/api/v1/health/live`、`/api/v1/health/ready`（检查 PG + Redis）、`/api/v1/docs`（Swagger）
- **Docker 环境**：多阶段 `Dockerfile`、`docker-compose.yml`（全套启动）及 `docker-compose.deps.yml`（仅启 PG + Redis 供本地开发）

## 本地开发

```bash
# 1. 复制环境变量
cp .env.example .env

# 2. 启动本地 PostgreSQL & Redis
docker compose -f docker-compose.deps.yml up -d

# 3. 安装依赖并生成 Prisma Client
npm install
npm run prisma:generate

# 4. 启动开发服务
npm run dev
```

本地开发服务按顺序读取 `.env.local`、`.env`。仅运行依赖容器时，服务端配置不受全套 Compose 的环境变量列表限制。暂未申请成员目录客户端证书时，可在非生产环境用 `BASE_PLATFORM_MODE=mock` 和 `IAM_MEMBER_FIXTURES` 联调成员查询与绑定。管理端登录仍需可用的测试授权服务、BFF 客户端配置和身份校验数据，见下文。真实成员目录联调需另行准备双向 TLS 客户端证书和来源白名单。

## 全套 Docker 启动

当前全套 Compose 的 server 容器未透传 IAM、BFF 和管理员绑定配置。下方命令可启动基础服务，管理端认证联调请先使用上面的本地开发方式。

```bash
docker compose up -d --build
```

## 常用脚本

```bash
npm run typecheck   # TypeScript 类型检查
npm run lint        # ESLint 检查
npm run test        # Jest 单元测试与骨架集成测试
npm run build       # 构建生产产物
```

## AI 异步拆卡基础

M2-S04 提供 BullMQ 投递、独立 Nest Worker 启动函数、双轨上下文和结构化结果校验。HTTP 进程导入 [AiModule](src/modules/ai/ai.module.ts)，仅在首次投递时建立业务 Redis 队列连接。任务使用业务 Redis 配置和独立 BullMQ 前缀。词典继续使用既有的租户缓存 `t:{tenantId}:tags:{A|B}`。

- 业务事务提交后，在可信租户上下文调用 `AiQueue.enqueue(stream, sourceId, retryCount)`。队列按轨道、租户、原单 UUID、业务重试次数构造任务 ID。首次初始化失败后关闭该队列，下一次投递或查询重新连接。单次等待超时保留仍在连接的实例。队列去重只覆盖仍在队列中的同 ID 任务。已完成、失败任务会移除，最终幂等由业务状态和条件写保证。任务数据中不包含原文、花名册、凭据或模型结果。
- 独立 Node 进程调用 [startAiWorker(writer)](src/worker.ts)，无 HTTP 监听。仅导入模块不会消费任务。直接运行 `node dist/worker.js` 会连接数据库和 Redis、消费任务并启动巡检，请先核对目标环境和模型配置。默认按轨道使用记事或巡查写入器，允许显式传入处理器。启动连接失败时关闭已创建的资源。运行中收到 SIGTERM、SIGINT 或调用返回对象的 `close()` 时，先等待当前任务结束，再关闭 Nest 资源。
- [AiRuntime](src/modules/ai/ai-processor.ts) 的 `generate(request, validate)` 接收带有严格 JSON Schema 的消息请求，每次模型响应交由 validate 校验，返回该次校验产生的对象。只在原单仍为 A 轨 PENDING 或 B 轨 PROCESSING 且重试次数匹配时，才进入写入事务。批次服务锁定原单并复核状态、批号和轮次后调用 `writer.accept(job, result, tx)`。业务处理器须复用 tx 保存各卡首次生成快照和推进状态。A 轨预期 SUCCESS，B 轨预期 PENDING_CONFIRM，状态未推进或到期时回滚。
- 模型上下文含东八区当前时间、门店名称、提交时的门店阶段及启用标签。B 轨附加当前门店在职店长、店员和兼职的短编号，以及督导 S1。映射使用同次请求的词典与人员快照。未知人员留空，未命中标签沿用两层兜底。保留用户手选巡查方式，无法推断时默认 REMOTE。
- 日期按东八区处理，单独日期补到 23:59:59，下班前补到 21:00:00。经营行动计划分开保留执行期限与复盘时间，不用执行期限填补空的复盘日。相对日期的语义识别由模型负责，代码校验格式、真实日期和适用字段。
- `npm test -- --runInBand ai-queue ai-context ai-output ai-worker` 覆盖任务、上下文、校验和处理流程。测试读取仓库内 50 份离线标注，核对 79 张卡的解析与映射，不调用外部模型。业务建卡分别属于 S06 和 S08，尚未启动生产消费。

### AI 主备模型与 Watchdog

M2-S05 执行[业务契约 0.1.8](../docs/contracts/README.md)。已有库先核对[批次迁移](prisma/README.md)，再启动配有真实结果处理器的 Worker。API 进程不运行巡检。各进程与 PostgreSQL 应保持时钟同步。

| Worker 环境变量 | 用途 |
| --- | --- |
| TEXT_BASE_URL、TEXT_API_KEY、TEXT_MODEL_MAJOR | 主通道的 HTTPS API 根地址、密钥、模型名。地址包含版本路径，代码追加 /chat/completions |
| TEXT_MODEL_FALLBACK_1 | 备用模型名，兼容 TEXT_MODEL_FALLBACK |
| TEXT_BACKUP_BASE_URL、TEXT_BACKUP_API_KEY | 备用通道独立地址及密钥。显式指定备用地址时必须单独提供密钥。共用主地址时可沿用主密钥 |
| TEXT_PREFERRED | 默认 primary。可设 backup 交换优先级 |

- 热切仅识别业务 Redis 的 `<REDIS_KEY_PREFIX>ai:preferred` 值 primary 或 backup，下轮生效。删除键恢复环境变量顺序。Redis 不能指定地址或凭证。相同服务商主机、模型、凭证共享健康记录，主备配置完全相同时每轮只请求一次。共享键中没有租户业务数据。
- [路由](src/modules/ai/llm-router.service.ts)按通道记录 llm_call。p95_ms 为单进程单通道最近最多 100 次调用的 P95，超过 8000 毫秒标记 p95_over_target。跨进程统计请汇总 latency_ms 原值。按服务商、模型汇总 input_tokens、output_tokens，分别乘对应单价核算成本。缺失用量记 null，不能当作零成本。llm_circuit 记录熔断与恢复。健康统计写入失败记录 llm_health_write_failed，已校验的结果继续走批次时限和事务检查，切备仍须取得备用通道许可。日志不包含完整请求、响应、密钥或错误正文。
- [批次执行](src/modules/ai/ai-batch.ts)每批最多两轮。先占用轮次再请求，崩溃接管沿用原起点。BullMQ 锁 30 秒，每 15 秒续租，每 30 秒检测丢锁。前端持续等待最多 60 秒，后台执行最多 120 秒，含排队总计最多 180 秒。批次超时后禁止继续调用和提交成功，故障恢复与分钟巡检可能使失败状态稍后可见。
- [Watchdog](src/modules/ai/ai-watchdog.ts)启动即查，之后每分钟按已初始化租户分页处理。先对所有租户按截止时间条件更新，再按租户和轨道轮流检查超 60 秒无进展的任务。每组最多并行处理 4 个租户，每个租户持锁分批核对，每批最多 8 条。每轨处理满 1 秒后在批次间让出执行机会。巡检开始 48 秒后不再启动新组，下一轮优先检查未轮到的组。Worker 在内存中按租户和轨道记录尚未扫完的位置，下轮从后续记录开始，扫到末尾再回绕检查前段，进程重启后从头扫描。如果一组检查全部失败，本轮停止检查该租户的该轨道。Redis 不可达时保留未到期记录。只有队列确认丢失或已结束时才同批补投，轮次耗尽则标记失败。
- `npm test -- --runInBand ai-` 运行 AI 专项测试。设置 AI_TEST_REDIS_SOCKET 指向临时 Redis Unix 套接字时，同时覆盖 Lua 滑窗、分布式半开和探测租约。无需云模型或真实业务密钥。

## 正式流式语音网关

默认 WebSocket 地址为 `wss://业务域名/api/v1/voice/stream`，路径跟随 `API_PREFIX`。部署入口终止 TLS 并转发 WebSocket Upgrade 和下列请求头。微信端的 socket 合法域名应与部署地址一致。禁止把凭证放在 URL。

| 握手头 | 含义 |
| --- | --- |
| `Authorization` | `Bearer <小程序当前访问令牌>`，按 IAM 验签及授权状态校验，仅接受 WX_MINI |
| `X-Store-Id` | 目标门店 UUID，服务端用当前在职权限复核 |
| `X-Workstream` | A 或 B，B 必须为管辖该店的督导 |

服务端仅从已验证身份取得租户和账号，在同一租户上下文内调用 `StoreAccessService.requireStore`。握手失败不连接云端。参数错误返回 400，无效身份 401，门店越权 403，IAM 双故障返回 503 并保留 50003 和 AUTH_STATE_UNAVAILABLE。每次新建连接重新鉴权，连接期间按 AT 的 exp 截止，过期停止转发并提示核对后续录。长连接内不逐帧查询 IAM 或数据库。

### 识别与词表配置

复用服务端 `ASR_API_KEY`、`DASHSCOPE_WS_URL`（WSS）、`ASR_MODEL_MAJOR` 和 `ASR_MODEL_FALLBACK`。在服务端环境单独配置 `ASR_TENANT_VOCABULARIES`，以小写租户 UUID 为键，值为各模型对应的云端热词表 ID。下例仅示意结构。

```dotenv
ASR_TENANT_VOCABULARIES='{"00000000-0000-4000-8000-000000000001":{"major":"example-major","backup":"example-backup"}}'
```

配置启动时加载，缺项、非法 JSON 或不同租户共用同一热词表 ID 会拒绝启动。默认空映射，未配置的租户鉴权后返回 503，不回退到开发词表。映射不包含热词内容，需事先在对应模型下建表。正式链路不读取 POC 令牌或其两份全局词表 ID。

升级成功后沿用[语音流事件格式](../docs/poc/uni-app-voice-stream.md#本项目协议)。收到 ready 后发送 16 kHz 单声道、16 位小端 PCM 二进制帧，单帧最多 64 KiB，结束只发送 `{"type":"finish"}`。按 segmentId 替换修订，等待 finished。云端主备切换只在内存保留有限未确认帧。录音和转写不写日志、数据库或对象存储。正式入口不使用 POC 的 15 分钟时限和 4 连接调试限制。

## 语音流最小 POC

开发开关 `VOICE_POC_ENABLED=true` 注册 `/api/poc/voice`，将小程序 PCM 流在内存中转发至 Fun-ASR，主备模型分别绑定对应的热词表。默认关闭，生产环境禁止启用。配置、开发令牌边界及验证见 [语音 POC 文档](../docs/poc/uni-app-voice-stream.md)。

## 管理端单点登录

管理端使用同源 /api/v1/bff。服务端 .env.local 配置示例如下，密钥由部署环境注入。

```dotenv
BASE_PLATFORM_URL=http://localhost:9000
BFF_ORIGIN=http://localhost:2001
BFF_CLIENT_ID=store-web
BFF_SCOPE=openid profile
BASE_PLATFORM_MODE=http
IAM_ISSUER=http://localhost:9000
IAM_JWKS_URL=http://localhost:9000/oauth2/jwks
IAM_PRODUCT_CODE=store
IAM_TIMEOUT_MS=3000
```

- 在 SAS 注册机密客户端，设置服务端 BFF_CLIENT_SECRET，启用 Basic、授权码、PKCE S256 和刷新授权。回调地址为 `http://localhost:2001/api/v1/bff/callback`。生产环境所有 HTTP 地址均使用 HTTPS，站点部署在根路径，Origin 不带尾斜杠。网关需保留 Origin 和 Set-Cookie，关闭回调查询串日志。
- 配置 IAM_JWKS_URL 后，BFF 与 GET /api/v1/me 复用服务端验签和门店查询。BFF 另外要求 WEB 和对应的 BFF_CLIENT_ID，只向浏览器返回 user_id、tenant_id、permissions。单独部署资源服务时可不设置本地 JWKS，改用 BFF_ME_URL 指定可信的远程 /me，此模式不启用本地资源鉴权。
- GET login 发起授权，GET callback 一次性兑换，GET session 重新读取权限。POST switch-tenant 仅接受 tenant_id，POST logout 先请求撤销当前 sid，再清理 Redis 会话和本站 Cookie。成功后发起页顶层跳往 `${IAM_ISSUER}/logout`，无查询参数。生产 BFF 必须配置 HTTPS 的 IAM_ISSUER，地址不得含查询、片段或凭据。撤销未确认时完成本地退出并提示用户。Portal 独立管理 CSRF 和确认页面，不传登录提示参数或退出回跳地址。见[退出契约](../docs/contracts/README.md#016-管理授权与退出)。管理端 Cookie 写请求均校验 Origin 和 GET session 响应头中的 X-CSRF-Token。切换请求按底座契约使用 Basic，刷新按 IAM POC 使用 /oauth2/token。租户列表尚无 Web 契约。
- 需要 Redis 6.2 以上，使用独立受限的业务键空间。登录状态 5 分钟、会话 8 小时，Cookie 设置 Secure、HttpOnly、SameSite=Lax。刷新前原子替换 Redis 中的令牌对，刷新结果不确定时要求重新登录，避免重放。当前上游单次请求超时 5 秒，具体预算待联调。

## IAM 请求认证与个人信息

- 按注册信息替换示例的 issuer、产品码、JWKS 和客户端信息。服务端注入 IAM_INTERNAL_TOKEN、IAM_REDIS_URL，后者使用独立只读 ACL 用户，例如 `rediss://reader:<密码>@<主机>:6379/0`。只授予冻结契约五类 iam 键的 MGET 权限。业务 Redis 仍使用 REDIS_* 配置，不能共用权限。IAM_TIMEOUT_MS 为本地暂定的单次超时，回源预算与撤销传播窗口尚待联调。
- GET /api/v1/me 使用 Authorization Bearer。验签后从 sub 和 tenant_id 建立请求身份，忽略客户端租户头。IAM 缓存缺失、损坏或不可用时以内部凭证 POST /internal/iam/auth-state，不转发用户令牌。明确撤销和版本不匹配返回 401，双故障或回源不全返回 503、50003、AUTH_STATE_UNAVAILABLE。
- 每次按租户、账号、在职绑定及启用门店查询。无绑定时普通业务返回 403。指定 WEB 客户端的组织或交接管理员可读取自身管理权限，门店列表按实际范围返回。角色保留在职绑定，门店合并非督导直接归属与督导当前管辖范围后去重。业务契约 0.1.7 的 supervised_store_ids 单独返回同一快照下的督导管辖门店 ID，无管辖时为空数组。仅有督导角色且无可用管辖门店时仍拒绝门店业务访问。有效用户获得 home:view，组织管理员的附加权限见下文。
- 测试手机号默认关闭，仅在隔离的非生产环境使用 BASE_PLATFORM_MODE=mock 与 IAM_TEST_PHONE_ENABLED=true。IAM_TEST_PHONE_FIXTURES 为 JSON 数组，每项配置 phone、account_id、tenant_id、tenant_name、scope、access_token、refresh_token。仅使用测试签发的 WX_MINI 令牌对和测试 Redis 中匹配的五类状态，禁止写入仓库。POST /api/v1/auth/test-phone 提交 phone，可选 tenant_id。多个可用租户返回 TENANT_SELECTION_REQUIRED，选定后返回对应测试令牌对。fixture 不签发或轮换令牌，过期后需更换。真实小程序按冻结契约通过 IAM 微信登录，未引入生产手机号登录接口。

## 多租户与门店授权

- HTTP 业务入口使用 `IamGuard`。Worker 从可信任务元数据取得租户，在 `requestContext.runForTenant(tenantId, async () => { ... }, userId)` 内执行。纯租户任务可以省略 userId，门店权限判断必须有已核实的用户。禁止直接使用请求头或正文指定任务身份。
- 业务模块注入 PrismaService。扩展在执行时补齐或校验租户，覆盖按 ID 查询、聚合、游标、批量写入和两种事务。生成的 TypeScript 创建类型如要求 tenantId，传 `requestContext.requireTenant()`。关系写入使用标量外键，禁止嵌套关系写入与原生 SQL。涉及多态引用的关联变更同时传类型与目标 ID，多步操作使用交互式事务，使校验能看到同事务中新建的记录。隔离位于应用层，禁止业务模块自行创建 PrismaClient。
- RedisService 接收未加前缀的业务键，读写和锁统一加 `t:{tenantId}:`，外层保留部署级 REDIS_KEY_PREFIX。BFF 仅通过受限的登录和会话键接口工作，IAM 继续使用独立只读连接。
- 门店业务先调用 `StoreAccessService.requireStore(storeId, stream)`。A 轨允许非督导直接归属或当前督导管辖，B 轨要求在职督导且目标在管辖内。区域按完整路径段展开。门店、区域、角色、管辖写入提交后失效本租户督导缓存，事务内直接查库。缓存有效期 120 秒，命中仍复核授权。Redis 失效通知失败时，新增授权可能延迟到缓存过期。
- 历史记事列表每次使用 `await access.memoCardWhere(storeId)` 生成卡片查询条件。交接仅限本店在职兼职、店员和店长，其他备忘仅本人可见，普通卡片允许本人、本店店长和管辖督导。非作者只投影可见卡片和姓名快照，不返回整条原文或原图。后续业务接口仍须接入这些校验。

## 组织、门店与角色绑定

### 授权与成员目录

正式管理员权限码待底座确认。当前通过服务端 `ORG_ADMIN_BINDINGS` 逐租户授权，格式为 `租户UUID:账号UUID`，多项用英文逗号分隔，使用小写 UUID。默认拒绝，和工作交接授权独立。首位组织管理员无需预先绑定门店，可创建首家门店。初始化种子不代建账号或授予权限。门店角色本身不授予企业管理权限。

组织接口接受 BFF 会话或当前 BFF_CLIENT_ID 对应的 WEB Bearer。Cookie 写请求须携带匹配 BFF_ORIGIN 的 Origin。使用内置 IAM 验签时，管理账号的 /me 和 BFF 会话额外返回 `organization:manage` 与 `member:manage`。

组织、人员、交接、标签和规则的 Cookie 请求按[管理端身份同步契约](../docs/contracts/README.md#管理端身份同步)同时校验 `X-Expected-Tenant-Id` 和 `X-Expected-User-Id`。前后端需同步更新。成员绑定创建后仅可启停，换岗或调店请另建或重新启用目标绑定。

本仓库冻结契约未包含 IAM 内部成员目录。HTTP 模式按 IAM V1 的租户成员检索和批量回填接口适配，真实环境需联调。设置 `BASE_PLATFORM_MODE=http`，`IAM_MEMBERS_URL` 为 HTTPS 服务源地址，`IAM_MEMBERS_CERT` 和 `IAM_MEMBERS_KEY` 分别为客户端 PEM 证书和私钥文件路径。使用私有 CA 时设置 `IAM_MEMBERS_CA` 证书路径。部署时需申请产品证书及来源白名单。目录不可用时拒绝新绑定，已离职人员可单独将绑定状态改为 DISABLED。

非生产 mock 模式可通过 `IAM_MEMBER_FIXTURES` 注入 JSON 数组，字段为 tenant_id、account_id、display_name、member_status 和可选 phone。默认空数组。仅使用测试数据，搜索结果只返回 user_id 和 name。绑定与授予管辖时按当前租户和账号重新核实 ACTIVE 状态，姓名快照取自目录。

### 接口与行为

接口前缀为 `/api/v1`。列表默认每页 20 条，limit 取 1 至 100，下一页传回 next_cursor。区域列表按 ID 稳定分页，客户端收齐后按 parent_id 组树、sort_order 排序。

| 资源 | 方法 | 行为 |
| --- | --- | --- |
| regions | GET、POST、PATCH /{id}、DELETE /{id} | 路径采用 /祖先UUID/自身UUID/，创建时指定上级，之后不可移动。普通 PATCH 仅更新 name、sort_order，启停用 PATCH /{id}/status，传入 parent_id 或 path 返回 400。禁止删除仍有关联的区域 |
| stores | GET、POST、PATCH /{id} | 启停和调区分别用 PATCH /{id}/status、PATCH /{id}/region。门店变更与系统审计同事务，生命周期变化记录 STORE_LIFECYCLE_CHANGED |
| members | GET | keyword 搜索已有成员，支持姓名、手机号全号或后四位，无建号入口 |
| user-store-roles | GET、POST、PATCH /{id} | 五类角色支持跨店兼任。数据库约束限制单店在职店长，冲突返回 409 |
| supervisor-scopes | GET、POST、DELETE /{id} | 按区域子树或单店授权。关系固定，改派需新增和解除。区域新增门店自动纳入，变更提交后失效缓存 |

角色变更不会自动交接待办。离职、调店或督导换区时，使用[工作交接接口](../docs/work-handover.md#pc-交接接口)分门店、分职责处理。服务端通过 `WORK_ADMIN_BINDINGS` 独立授权，格式为逗号分隔的 `租户UUID:账号UUID`，默认拒绝。接收资格依据业务库的有效角色与管辖范围，离职后应及时停用绑定。

## 两级词典、自由词与租户规则

新租户先按[契约说明](../docs/contracts/README.md)初始化词典和规则。种子仅供初始化，改名后重跑可能重新插入旧名称。管理接口沿用组织接口的 Web 身份验证，并要求有效业务绑定和独立的 `TAG_ADMIN_BINDINGS` 授权。按逗号分隔填写 `租户UUID:账号UUID`，默认拒绝。内置 IAM 对应的 Web 权限为 `tags:manage` 和 `rules:manage`。

以下路径统一以 `/api/v1` 开头，字段见 [OpenAPI](../docs/contracts/openapi.yaml)。

- `GET /tags` 可按 workstream 选择 A 或 B，包含停用项。一级类目只读。通过 `POST /tag-items` 新增、`PATCH /tag-items/{id}` 调整名称、提示、排序和状态。同类名称去除首尾空白后唯一，系统「其他」不可改名、停用或删除。
- `GET /free-keywords` 按频次降序返回待处理词，可按 category_id 筛选。分页时保持筛选条件不变。通过 `POST /free-keywords/{id}/promote` 在原大类创建标签并标记转正，历史卡片原词保留。
- `GET /rules` 读取规则，`PUT /rules` 整组更新。默认单店近 7 天报损 ≥5 条，SOP 近 30 天 ≥2 店累计 ≥3 次。天数与数量为正整数，每类启用上限 1–20，默认 20，含系统「其他」。下调导致任一大类超限时整组拒绝。此处仅配置阈值，报损按记事还是卡片统计待 OQ-09 确认。

生成 Prompt 使用 `TagsService.forPrompt`，只返回启用项。按租户和轨道缓存 300 秒，读取异常回源数据库，写入时无法使缓存失效则回滚并返回 503。业务服务完成权限校验后，通过 `TagRelationsService.resolve` 解析类别编码、标签名与自由词，将结果中的 categoryId 和 freeKeywords 存入卡片，并在同一建卡事务调用 `attach` 写入标签 ID 和统计新卡自由词。复制到待办时不重复计频。历史展示使用 `history`，按标签筛选时给 `filter` 传入已经授权的业务 ID。

## 阿里云 OSS 私有图片（M1-S07）

当前只面向企业内部成员，暂不调用微信文本或图片内容安全接口。微信登录、IAM 鉴权、业务权限和文件格式校验继续生效。

- 使用私有读写 Bucket，开启阻止公共访问。为保证禁止覆盖生效，使用未开启版本控制的桶。RAM 账号仅授予目标桶所需的读写权限，禁止修改 ACL。服务端设置 `OSS_BUCKET`、`OSS_REGION`（如 `oss-cn-hangzhou`）、`OSS_ACCESS_KEY_ID`、`OSS_ACCESS_KEY_SECRET`。读取时长 `OSS_READ_TTL_SECONDS` 为 900–1800 秒，默认 1200 秒。不要将密钥放入小程序。
- 在微信后台将实际桶的 HTTPS 域名加入 request 和 downloadFile 合法域名。小程序 [uploadPrivateImage](../miniapp/src/api/files.ts) 调用 `POST /api/v1/files/presign`，提交 biz_type、content_type、size_bytes。服务端校验 IAM 和有效业务绑定，按租户、业务类型、上海日期及 UUID 生成对象键。上传限制为单图 1–5242880 字节。
- 5 分钟内使用 [V4 签名](https://help.aliyun.com/zh/oss/developer-reference/add-signatures-to-urls)直传原始字节。PUT 须携带申请时的 Content-Type 和 `x-oss-forbid-overwrite: true`，网络栈生成的 Content-Length 必须匹配。业务请求只传 object_key。签名 URL 在到期前可被持有者使用，不得转发、写入日志或数据库。
- 业务写入先验证目标门店和操作权限，再调用 `FilesService.verifyUploads` 校验上传人、对象前缀、实际格式和大小，使用返回的键数组保存。该方法调用 OSS [image/info](https://help.aliyun.com/zh/oss/user-guide/query-the-exif-data-of-an-image-4/) 获取图片信息，不保留 EXIF。伪造 MIME 的文件可能先到达桶，需定期清理未关联的上传对象。
- 业务读取调用 `FilesService.images(type, id, thumbnail)`，按当前门店和记录权限从数据库取键并签发临时链接。记事限作者，巡查限有权的当前负责人，待办证据限所在门店的创建、执行和复核人员。默认缩略图，传 false 取原图。解绑后禁止重新签发，已签链接在到期前仍可使用。
- 本次未迁移云端对象。若已有腾讯云 COS 图片，切换前应按原 object_key 复制并核验。上线前用实际桶和小程序真机验证上传、拒绝覆盖、匿名访问拒绝、过期及图片处理。
