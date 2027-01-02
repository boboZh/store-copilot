# Store Copilot Server

> **IAM–Store RBAC**　按[空库说明](prisma/README.md)部署隔离测试库，核对目录版本 3。HTTP、语音、附件和导出代理已装配。后台另起进程，详见[接入手册](../docs/iam-integration.md)。正式环境联签前不发布。

基于 **Node.js 22 + TypeScript + NestJS (Fastify) + PostgreSQL (Prisma) + Redis (ioredis)** 的核心服务端骨架。

## 公共底座 V2 隔离联调

仅在独立测试环境使用。旧版对照环境继续使用原数据库和原启动入口，禁止混用数据库、缓存命名空间和登录会话。

1. 参考 [隔离测试脚本](test/platform-v2/run-db.sh) 建立空库 `store_v2_*`，预置 `store_seed_owner`、`rbac_runtime`、`store_directory_sync` 三个独立角色。部署账号执行 `npm run prisma:deploy`，依次应用 [目录与上下文](prisma/platform-v2/install.sql)、[上下文回执](prisma/platform-v2/context.sql)、[业务表与权限](prisma/platform-v2/business.sql)、[退役旧授权表](prisma/platform-v2/retire.sql)。最后一步仅在首次同步及登录之前的空库执行，遇到业务数据或未解开的依赖即终止。禁止对 V2 运行账号套用旧库全表授权或旧 RBAC 种子。
2. 构建后使用专用的 `DIRECTORY_DATABASE_URL`（用户为 `store_directory_sync`）、`IAM_DIRECTORY_URL`、`IAM_DIRECTORY_CERT`、`IAM_DIRECTORY_KEY` 和信任链配置执行 `node dist/sync-directory.js <租户 UUID>`。首次拉全量，后续按目录版本同步。业务账号只读副本。副本授权版本不符时暂停相关请求，完成同步后再试。
3. API 进程使用 `rbac_runtime`、`API_PREFIX=api/v2`、`REDIS_KEY_PREFIX=store_v2:<隔离环境>:`、`BASE_PLATFORM_MODE=http`、独立 Web 和小程序客户端及 store-api 证书，按 [入口校验](src/main-v2.ts) 配置，运行 `node dist/main-v2.js`。本人、工作交接人员和角标使用冻结的 V2 路径，原有业务、文件代理和语音保留 `/api/v1` 路径，授权统一使用 V2。配置 `PUBLIC_API_BASE_URL` 时需包含业务前缀。两端构建设置 `VITE_PLATFORM_V2=true`。
4. 启用后台时另起 `node dist/worker.js`，使用同一隔离库及缓存、独立的 `IAM_WORKER_CERT` 和 `IAM_WORKER_KEY`。按启用的作业配置 `IAM_AI_JOB_PURPOSE`、`IAM_NOTIFY_JOB_PURPOSE`，须与 IAM 针对 store-worker 登记的用途一致。缺少用途、证书或实时授权时停止相关作业，禁止借用前台会话。
5. 服务端目录执行 `bash test/platform-v2/run-db.sh` 使用一次性 PostgreSQL 验证目录、会话和业务一致性。该脚本模拟 IAM 与外部投递通道，执行 `npm run build` 后运行 `bash test/platform-v2/run-db.sh --joint` 连接临时 IAM 服务，详见 [M4-05 验证记录](../docs/iam-store-rbac/m4-cutover.md)。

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

Compose 已透传 IAM、BFF 和内网核验配置。按[部署说明](../docs/iam-integration.md)挂载只读证书并注入环境配置。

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

本机 HTTP 联调先运行 [IAM 内网脚本](../../iam-center/deploy/clients/store-copilot/local-internal.sh)，在 `server/.env.worker.local` 设置 `IAM_WORKER_CERT` 和 `IAM_WORKER_KEY`，分别指向 IAM 的 `deploy/tls/store-local/store-worker.pem`、`store-worker.key`。此文件仅由后台加载，优先于 `.env.local` 和 `.env`，已有进程环境变量优先。沿用 API 的 `IAM_MEMBERS_CA` 和 `IAM_MEMBERS_URL`。在 `server` 下构建后运行 `npm run worker:ai`。启动会处理本机共享队列，并将超时批次置为失败。已超时的记事可从原详情页重新解析。

M2-S04 提供 BullMQ 投递、独立 Nest Worker 启动函数、双轨上下文和结构化结果校验。HTTP 进程导入 [AiModule](src/modules/ai/ai.module.ts)，仅在首次投递时建立业务 Redis 队列连接。任务使用业务 Redis 配置和独立 BullMQ 前缀。词典继续使用既有的租户缓存 `t:{tenantId}:tags:{A|B}`。

- 业务事务提交后，在可信租户上下文调用 `AiQueue.enqueue(stream, sourceId, retryCount)`。队列按轨道、租户、原单 UUID、业务重试次数构造任务 ID。首次初始化失败后关闭该队列，下一次投递或查询重新连接。单次等待超时保留仍在连接的实例。队列去重只覆盖仍在队列中的同 ID 任务。已完成、失败任务会移除，最终幂等由业务状态和条件写保证。任务数据中不包含原文、花名册、凭据或模型结果。
- 独立 Node 进程调用 [startAiWorker(writer)](src/worker.ts)，无 HTTP 监听。仅导入模块不会消费任务。直接运行 `node dist/worker.js` 会连接数据库和 Redis、消费任务并启动巡检，请先核对目标环境和模型配置。默认按轨道使用记事或巡查写入器，允许显式传入处理器。启动连接失败时关闭已创建的资源。运行中收到 SIGTERM、SIGINT 或调用返回对象的 `close()` 时，先等待当前任务结束，再关闭 Nest 资源。
- [AiRuntime](src/modules/ai/ai-processor.ts) 的 `generate(request, validate)` 接收带有严格 JSON Schema 的消息请求，每次模型响应交由 validate 校验，返回该次校验产生的对象。只在原单仍为 A 轨 PENDING 或 B 轨 PROCESSING 且重试次数匹配时，才进入写入事务。批次服务锁定原单并复核状态、批号和轮次后调用 `writer.accept(job, result, tx)`。业务处理器须复用 tx 保存各卡首次生成快照和推进状态。A 轨预期 SUCCESS，B 轨预期 PENDING_CONFIRM，状态未推进或到期时回滚。
- 模型上下文含东八区当前时间、门店名称、提交时的门店阶段及启用标签。B 轨按本次操作和门店核对可评价、可派单的任职，只有明确点名才提取人员。映射使用同次请求的词典与人员快照。未知人员留空，未命中标签沿用两层兜底。保留用户手选巡查方式，无法推断时默认 REMOTE。
- 日期按东八区处理，单独日期补到 23:59:59，下班前补到 21:00:00。经营行动计划分开保留执行期限与复盘时间，不用执行期限填补空的复盘日。相对日期的语义识别由模型负责，代码校验格式、真实日期和适用字段。
- `npm test -- --runInBand ai-queue ai-context ai-output ai-worker` 覆盖任务、上下文、校验和处理流程。测试读取仓库内 50 份离线标注，核对 79 张卡的解析与映射，不调用外部模型。业务建卡分别属于 S06 和 S08，尚未启动生产消费。

### AI 主备模型与 Watchdog

M2-S05 执行[业务契约 0.1.8](../docs/contracts/README.md)。隔离库先核对[当前迁移](prisma/README.md)，再启动配有真实结果处理器的 Worker。API 进程不运行巡检。各进程与 PostgreSQL 应保持时钟同步。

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
| `Authorization` | `Bearer <小程序当前访问令牌>`，按 IAM 验签及授权状态校验，仅接受 WECHAT_MINI |
| `X-Store-Id` | 目标门店 UUID，服务端用当前在职权限复核 |
| `X-Workstream` | A 记事或计划，B 巡查 |
| `X-Session-Ref`、`X-Context-Version` | 本次会话引用和选角版本 |
| `X-Operation` | A 使用 memo.create、action.plan.progress 或 action.plan.review，B 使用 inspection.create |
| `X-Resource-Id` | 仅计划口述必填，指向原任务 |

服务端通过 VoiceAccess 验当前任职、角色、操作、门店及计划职责。握手失败不连接云端。每次新建连接重新鉴权，连接期间按 AT 的 exp 截止。

首批音频等待 400 毫秒后核验，持续录音时同一连接的批次核验至少间隔 1 秒。核验期间到达的帧归入下一批，每批通过后才发送。停止时立即处理剩余帧，再单独核验结束指令。权限服务暂不可用时会中止录音，若 IAM 提供重试秒数，小程序会显示等待时间。

排查录音中断并伴随 `/me` 返回 503、50003 时，核对 IAM 审计中 `store-api` 的 `MEMBERSHIP_VERIFY` 和 `AUTH_STATE` 是否出现 `RATE_LIMITED`。单路连续录音每分钟约核验 60 批，握手、收尾和其他业务另计。两项额度按服务分别计算，IAM 只读缓存命中仅减少 `AUTH_STATE` 回源。多路并发时需要按实际峰值核定两项额度。

### 识别与词表配置

正式语音使用服务端 `ASR_API_KEY`、`DASHSCOPE_WS_URL`（WSS）、`ASR_MODEL_MAJOR` 和 `ASR_MODEL_FALLBACK`。租户热词表可选。`ASR_TENANT_VOCABULARIES` 默认为 `{}`，未列出的租户通过鉴权和门店授权后直接使用模型原生识别，主备模型均省略 `vocabulary_id`。

需要热词增强时，以小写租户 UUID 为键，分别填写与主备模型匹配的云端词表 ID。多个租户可以显式引用相同的词表。更新共享词表会影响所有引用它的租户，建议只收录适合共同使用的词条。下例中两家企业共用主备词表。

```dotenv
ASR_TENANT_VOCABULARIES='{"00000000-0000-4000-8000-000000000001":{"major":"example-major","backup":"example-backup"},"00000000-0000-4000-8000-000000000002":{"major":"example-major","backup":"example-backup"}}'
```

配置启动时加载。非法 JSON、租户条目缺少任一模型的词表 ID 或 ID 为空会导致启动失败。缺少 ASR 密钥或任一模型名时，已有租户词表配置会导致启动失败，空映射则允许服务启动，但语音握手在鉴权后返回 503。正式链路不读取 POC 令牌或其两份全局词表 ID。

升级成功后沿用[语音流事件格式](../docs/poc/uni-app-voice-stream.md#本项目协议)。收到 ready 后发送 16 kHz 单声道、16 位小端 PCM 二进制帧，单帧最多 64 KiB，结束只发送 `{"type":"finish"}`。按 segmentId 替换修订，等待 finished。云端主备切换只在内存保留有限未确认帧。录音和转写不写日志、数据库或对象存储。正式入口不使用 POC 的 15 分钟时限和 4 连接调试限制。

## 语音流最小 POC

开发开关 `VOICE_POC_ENABLED=true` 注册 `/api/poc/voice`，将小程序 PCM 流在内存中转发至 Fun-ASR，主备模型分别绑定对应的热词表。默认关闭，生产环境禁止启用。配置、开发令牌边界及验证见 [语音 POC 文档](../docs/poc/uni-app-voice-stream.md)。

## 管理端单点登录

管理端使用同源 /api/v1/bff，部署示例、发现检查、凭证与客户端登记、回调、邀请接续和离企交接见 [IAM 2.1.0 实施手册](../docs/iam-integration.md)。BFF 始终验证本地 JWKS 配置对应的远程公钥和五类授权状态。若设置 BFF_ME_URL，另向指定的可信业务 /me 获取权限并核对本人和企业。严禁将该变量指向 IAM 的候选接口。

- 需要 Redis 6.2 以上，使用独立受限的业务键空间。登录状态 5 分钟、会话 8 小时，Cookie 设置 Secure、HttpOnly、SameSite=Lax。刷新前原子替换 Redis 中的令牌对，刷新结果不确定时要求重新登录，避免重放。当前上游单次请求超时 5 秒，具体预算待联调。

## IAM 请求认证与个人信息

- 按注册信息替换示例的 issuer、产品码、JWKS 和客户端信息。服务端注入 IAM_MEMBERS_* 内网证书配置和 IAM_REDIS_URL，后者使用独立只读 ACL 用户，例如 `rediss://reader:<密码>@<主机>:6379/0`。只授予冻结契约五类 iam 键的 MGET 权限。业务 Redis 仍使用 REDIS_* 配置，不能共用权限。IAM_TIMEOUT_MS 为本地暂定的单次超时，回源预算与撤销传播窗口尚待联调。
- GET /api/v1/me 使用 Authorization Bearer。验签后从 sub 和 tenant_id 建立请求身份，忽略客户端租户头。IAM 缓存缺失、损坏或不可用时以内部凭证 POST /internal/iam/auth-state，不转发用户令牌。明确撤销和版本不匹配返回 401，双故障或回源不全返回 503、50003、AUTH_STATE_UNAVAILABLE。
- 按租户和本次任职建档。选角前无业务权限。两端的操作和范围只取当前角色，按[本人和选择](../docs/iam-store-rbac/07-api-design.md#s2本人和选择)处理会话版本。
- 测试手机号默认关闭，仅在隔离的非生产环境使用 BASE_PLATFORM_MODE=mock 与 IAM_TEST_PHONE_ENABLED=true。IAM_TEST_PHONE_FIXTURES 为 JSON 数组，每项配置 phone、account_id、tenant_id、membership_id、membership_version、tenant_name、scope、access_token、refresh_token。仅使用测试签发的 WECHAT_MINI 令牌对和测试 Redis 中匹配的五类状态，禁止写入仓库。POST /api/v1/auth/test-phone 提交 phone，可选 tenant_id。多个可用租户返回 TENANT_SELECTION_REQUIRED，选定后返回对应测试令牌对。fixture 不签发或轮换令牌，过期后需更换。真实小程序按冻结契约通过 IAM 微信登录，未引入生产手机号登录接口。

## 多租户与门店授权

- HTTP 操作由 OperationGuard 统一检查，WebIdentity 绑定已验证的会话。Worker 在可信租户上下文内复验操作人任职、完整来源和实际职责。
- 业务模块注入 PrismaService。扩展在执行时补齐或校验租户，覆盖按 ID 查询、聚合、游标、批量写入和两种事务。生成的 TypeScript 创建类型如要求 tenantId，传 `requestContext.requireTenant()`。关系写入使用标量外键，禁止嵌套关系写入与原生 SQL。涉及多态引用的关联变更同时传类型与目标 ID，多步操作使用交互式事务，使校验能看到同事务中新建的记录。隔离位于应用层，禁止业务模块自行创建 PrismaClient。
- RedisService 接收未加前缀的业务键，读写和锁统一加 `t:{tenantId}:`，外层保留部署级 REDIS_KEY_PREFIX。BFF 仅通过受限的登录和会话键接口工作，IAM 继续使用独立只读连接。
- [AuthorizationService](src/modules/permissions/store-access.service.ts) 在事务快照内验证当前角色、授权及 USE 范围。角色名称不授予权限。多来源资源须单个授权覆盖全部来源。Redis 不保存可用于放行的人员范围。

## 组织、门店与角色授权

IAM 仅指定产品管理员。本人选择 Web 管理身份后可在零门店时建区、建店。其他人员按 [S3](../docs/iam-store-rbac/07-api-design.md) 的 roles、grants 和 delegation 分别管理定义、任职授权与委派。门店默认人只作预选，角色变更不自动移交任务。普通交接按[完整批次](../docs/work-handover.md)提交，离职按 S5 清余项。

管理端按[身份同步约定](../docs/contracts/README.md#管理端身份同步)发送账号和租户预期头、会话引用与上下文版本。Cookie 写入另验 Origin、CSRF。HTTP 模式通过内网 mTLS 检索和核验任职，详见[接入手册](../docs/iam-integration.md)。非生产 mock 的 IAM_MEMBER_FIXTURES 按 tenant_id、membership_id、account_id、display_name、member_status 配置，可附测试手机号。

## 两级词典、自由词与租户规则

租户首次初始化写入字典与规则。重复执行不覆盖已改名的词条。管理操作按当前角色分别核验标签、自由词和规则权限及租户范围。

以下路径统一以 `/api/v1` 开头，字段见 [OpenAPI](../docs/contracts/openapi.yaml)。

- `GET /tags` 可按 workstream 选择 A 或 B，包含停用项。一级类目只读。通过 `POST /tag-items` 新增、`PATCH /tag-items/{id}` 调整名称、提示、排序和状态。同类名称去除首尾空白后唯一，系统「其他」不可改名、停用或删除。
- `GET /free-keywords` 按频次降序返回待处理词，可按 category_id 筛选。分页时保持筛选条件不变。通过 `POST /free-keywords/{id}/promote` 在原大类创建标签并标记转正，历史卡片原词保留。
- `GET /rules` 读取规则，`PUT /rules` 整组更新。默认单店近 7 天报损 ≥5 条，SOP 近 30 天 ≥2 店累计 ≥3 次。天数与数量为正整数，每类启用上限 1–20，默认 20，含系统「其他」。下调导致任一大类超限时整组拒绝。此处仅配置阈值，报损按符合条件的卡片统计。

生成 Prompt 使用 `TagsService.forPrompt`，只返回启用项。按租户和轨道缓存 300 秒，读取异常回源数据库，写入时无法使缓存失效则回滚并返回 503。业务服务完成权限校验后，通过 `TagRelationsService.resolve` 解析类别编码、标签名与自由词，将结果中的 categoryId 和 freeKeywords 存入卡片，并在同一建卡事务调用 `attach` 写入标签 ID 和统计新卡自由词。复制到待办时不重复计频。历史展示使用 `history`，按标签筛选时给 `filter` 传入已经授权的业务 ID。

## 阿里云 OSS 私有图片（M1-S07）

当前只面向企业内部成员，暂不调用微信文本或图片内容安全接口。微信登录、IAM 鉴权、业务权限和文件格式校验继续生效。

- 使用私有读写 Bucket，开启阻止公共访问。为保证禁止覆盖生效，使用未开启版本控制的桶。RAM 账号仅授予目标桶所需的读写权限，禁止修改 ACL。服务端设置 `OSS_BUCKET`、`OSS_REGION`（如 `oss-cn-hangzhou`）、`OSS_ACCESS_KEY_ID`、`OSS_ACCESS_KEY_SECRET`。读取时长 `OSS_READ_TTL_SECONDS` 为 900–1800 秒，默认 1200 秒。不要将密钥放入小程序。
- 直传使用私有桶 HTTPS 域名，下载使用业务代理域名。按 [S6](../docs/iam-store-rbac/07-api-design.md) 调用 `POST /api/v1/files/presign`，传 biz_type、content_type、size_bytes、store_id、operation 和可空 resource_id。单图 1–5242880 字节。
- 5 分钟内使用 [V4 签名](https://help.aliyun.com/zh/oss/developer-reference/add-signatures-to-urls)直传原始字节。PUT 须携带申请时的 Content-Type 和 `x-oss-forbid-overwrite: true`，网络栈生成的 Content-Length 必须匹配。业务请求只传 object_key。签名 URL 在到期前可被持有者使用，不得转发、写入日志或数据库。
- 业务写入先验证目标门店和操作权限，再调用 `FilesService.verify` 校验上传人、对象前缀、实际格式和大小，通过后保存原键。该方法调用 OSS [image/info](https://help.aliyun.com/zh/oss/user-guide/query-the-exif-data-of-an-image-4/) 获取图片信息，不保留 EXIF。伪造 MIME 的文件可能先到达桶，需定期清理未关联的上传对象。
- 记事、巡查、待办证据与 SOP 导出统一通过 `GET /api/v1/files/{ref}` 读取。每次请求复核原任职、会话、角色、上下文及资源权限。撤权后旧引用也拒绝，禁止代理缓存、跳转或回退为桶直链。
- 本次未迁移云端对象。若已有腾讯云 COS 图片，切换前应按原 object_key 复制并核验。上线前用实际桶和小程序真机验证上传、拒绝覆盖、匿名访问拒绝、过期及图片处理。
