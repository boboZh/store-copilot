# 智能填报接入 IAM 2.1.0

适用范围为 [integration 工单](../../integration/IAM与智能填报跨项目契约差异清单.md) 的智能填报侧。以 [IAM 2.1.0 接入规范](../../iam-center/docs/iam-cross-language-integration-guide.md) 和 [17 个消费接口](contracts/base-platform.yaml) 为依据。原计划保留历史口径，开发与部署按本记录替换多租户二次登录、静态回源凭证和旧微信三态。本次为隔离开发，未完成的业务入口保持关闭。

## 部署与登记 · 01、07、09、12、16、25

每个环境单独登记同一启用产品下的 WEB 和 WECHAT_MINI。以下 FORM、地址和客户端 ID 仅用于说明。BFF_CLIENT_SECRET 及 IAM_REDIS_URL 由部署环境注入。Compose 透传服务端变量，证书目录需用部署覆盖文件只读挂载到容器。IAM 登记证书指纹、服务、对应产品及来源白名单。

```dotenv
BASE_PLATFORM_MODE=http
BASE_PLATFORM_URL=https://iam.example.com
IAM_ISSUER=https://iam.example.com
IAM_JWKS_URL=https://iam.example.com/.well-known/jwks.json
IAM_PRODUCT_CODE=FORM
IAM_MEMBERS_URL=https://iam-internal.example.com
IAM_MEMBERS_CERT=/run/iam/client.pem
IAM_MEMBERS_KEY=/run/iam/client.key
IAM_MEMBERS_CA=/run/iam/ca.pem
IAM_TIMEOUT_MS=3000
BFF_ORIGIN=https://store.example.com
BFF_CLIENT_ID=cli_00000000000040008000000000000001
BFF_SCOPE=openid
IAM_MINI_CLIENT_ID=cli_00000000000040008000000000000002
VITE_IAM_CLIENT_ID=cli_00000000000040008000000000000002
VITE_IAM_BASE_URL=https://iam.example.com/api
```

1. WEB 精确回调为 https://store.example.com/api/v1/bff/callback。登记 iam.invitation.entries.FORM.url 为 https://store.example.com/，client-id 为同一 WEB 标识。小程序构建只用两个 VITE_IAM 变量和业务服务地址。生产禁用测试登录。不得把 WEB 密钥或微信密钥发给前端。
2. 服务端构建后，在已注入上述环境变量的 server 目录运行 `node dist/config/check-iam.js /path/to/registration.json`。文件包含 IAM 公开 Product 对象 product、Client 数组 clients，以及从证书登记和 Redis 订阅键后缀核实的产品码 certificate_product、redis_product。不要提供密钥。检查配置和登记、发现元数据、回调、双端产品一致性。证书握手、网络白名单和 ACL 权限还需实测。
3. IAM_REDIS_URL 使用独立只读用户，订阅键只允许登记产品后缀，其余四类按规范，限 GET/MGET。业务 Redis 独立。回源、成员、邀请均用 IAM_MEMBERS_* 内网 mTLS，绝不透传用户凭证。只有明确 404 AUTH_CONTEXT_NOT_FOUND 视为撤销。普通网关 404、损坏快照和双故障均拒绝访问。缓存保护态不回源覆盖。
4. Store 仅执行[空库基线](../server/prisma/README.md)，IAM 走提供方升级路径。切换前排空旧写者、guard 和 Outbox，旧凭证失效。按 A/T/M/P/S 合并在途回源，成员键为 iam:membership:{A}:{T}:{M}。回源请求和普通 membership、session 均必有 membershipId。核验签名、登记端、四版本和时间窗，业务令牌包的租户、本次任职及版本必须匹配 AT。
5. 本仓执行 `python -m unittest discover -s docs/contracts`，使用 PyYAML、jsonschema 和 openapi-spec-validator。相邻 iam-center 存在时比较所有被消费的操作和引用组件。integration 原脚本的请求仍为旧版，旧请求必须被两边拒绝。不要用该脚本的退出码判定新版上线。

### 网关重发策略

业务入口的网关、反向代理和负载均衡器默认禁止自动重发非幂等 POST 请求。请求超时、连接中断、上游返回 5xx 或切换上游实例时均适用。只有接口契约明确保证幂等且已验证重复请求不会重复执行业务，才可按路由单独开启重试。

记事和巡查的 `POST /api/v1/memos/{id}/retry`、`POST /api/v1/inspections/{id}/retry` 必须关闭自动重发。请求结果不明时，小程序先回读原单，用户确认仍为失败后才能再次手动重试。此规则不改变 AI Worker 在同一批次内的执行预算。

上线前在测试环境分别向这两条路由发送一次请求，模拟上游已受理后响应超时、连接中断和返回 5xx。逐场景核对入口与所有上游实例的请求记录，确认一次入站请求只转发一次。

## 登录和错误处理 · 02–08、10–11、13–18、22

- Portal 负责个人账号短信登录、密码登录和找回。专用管理账号不进入本产品。Web 通过 BFF 处理授权码，客户端只持安全 Cookie，写请求沿用 Origin、CSRF 与页面身份检查。邀请入口先清片段，再以同源 POST /api/v1/bff/invitation 和 X-Invitation-Entry 头换授权跳转地址。禁止记录片段、回调查询串、请求体和跳转地址。失败终止，不自动进入其他企业。
- GET /api/v1/bff/session 按 [S2](iam-store-rbac/07-api-design.md) 返回 account_id、tenant_id、membership_id、会话与本端能力 和 X-CSRF-Token 响应头。GET /api/v1/bff/tenants 代理 IAM 本人候选，返回 account_id、tenant_id、tenants。POST /api/v1/bff/switch-tenant 接收 tenant_id，转 Bearer 和 target_tenant_id。退出见[管理端契约](contracts/README.md#016-管理授权与退出)。[微信登录、切换和刷新](微信小程序登录请求响应契约.md)单独说明。
- 只有 401 TOKEN_EXPIRED 可被动合并刷新一次。停用、撤销、版本变化和重放须重登。403 不刷新。保护态、回源失败返回 503 和 50003，暂缓访问。保留业务 requestId、可用的上游 request_id 和 Retry-After，不回显原始错误。请求结果不明时禁止重发一次性凭据。IAM 内网服务认证失败由部署方处理。

## 业务权限与回退

管理入口按本次任职、当前选角、端和操作展示。部署配置不授予组织、交接或词典权限。更新时配套使用目录版本 3 和两端 0.2.0 接口，旧上下文重新核验。回切只选支持同版任职、权限及会话校验的构建，禁止恢复旧授权、旧会话和岗位缓存。图片与 SOP 下载统一走业务域名，按 S6 传会话头并禁用代理缓存。

## 成员、定向邀请与离企 · 19–24

- [身份契约 C04–C06](../../integration/docs/iam-store-rbac/02-identity-contract.md) 规定核验时机和失败处理。目录返回 membership_id。按认证租户调用 POST /internal/iam/tenants/{tenant_id}/memberships/verify，每批 1–200 个互异 membership_ids。逐项匹配关系、账号，核对完整集合，不依赖顺序，不缓存。UNKNOWN、缺项或矛盾返回 503 MEMBERSHIP_UNCONFIRMED。服务异常或内网核验限流为 503 AUTH_STATE_UNAVAILABLE，用户检索限流保留 429。按服务单独配置核验额度并联签容量。
- GET /internal/iam/tenants/{tenant_id}/memberships/{membership_id}/invitation-grant 匹配账号和任职，invitation_id 允许 null，404 需重验关系。回执仅授予基础访问，重复消费不恢复撤销。产品管理身份按 product_admin 和 admin_version 实时映射，只能在 Web 选择。false 不影响独立授权。
- 临时禁用和停订保留授权，正式离企仅终止原任职，旧任务按原关系补交接。重新加入重新授予。无定时核对和离企推送。

## 联验边界 · 16、22–26

使用两个企业、零门店和有门店账号、独立产品、不同 AppID 核验偏好和撤销。确认旧标签写入被拒、跨企业草稿与离线队列不混用、授权变更后权限收回。服务端有流量时约每分钟输出 iam_auth_state，汇总缓存命中、合并数、实际回源次数、限流与回源 P95/P99 毫秒值。结合 IAM Outbox 最老积压，按环境联签时延。IAM 短信、真实微信绑定、证书、Redis ACL、SSO 和传播时间需要部署联验。[OQ-11](../../integration/docs/iam-store-rbac/08-wechat-subscription.md)已选 Store 后台直发。C07 专供 store-worker，store-api 证书无此授权。WX-05 验收前保留站内与受控模拟，测试范围外关闭真发。

## WX-03 服务身份

- API 只挂载 store-api 的 `IAM_MEMBERS_CERT`、`IAM_MEMBERS_KEY`。后台单独挂载 store-worker 的 `IAM_WORKER_CERT`、`IAM_WORKER_KEY`。使用独立密钥和证书指纹，禁止把对方的密钥挂载进本进程。后台的 C04 也使用后台证书。服务身份由启动入口确定。
- 两端按部署环境设置内网 HTTPS 源 `IAM_MEMBERS_URL`、信任根 `IAM_MEMBERS_CA`、产品 `IAM_PRODUCT_CODE`、`IAM_MINI_CLIENT_ID`。不使用公网代理、查询串或重定向。按 [IAM 登记示例](../../iam-center/deploy/clients/store-copilot/registration.example.json) 分别配置来源与操作。API 不登记微信权限。后台仅为指定小程序登记 WECHAT_RECIPIENT、WECHAT_TOKEN 和各自容量，给 C04 单独留量。共享进程内只有通知模块接入微信客户端，整个后台进程都属于凭据的信任范围。
- WX-04 后台按需调用 C07a，C07b 在核对意愿时使用单人会话模式，发送前使用离线解析模式。严禁记录原始响应、会话引用、openid 及令牌。

### WX-03 运行与发布

1. 保持 `WECHAT_SEND_ENABLED=false`。先按 [Prisma 说明](../server/prisma/README.md)升级隔离库并核对版本 3 目录、历史通知和运行角色权限。API、后台、小程序和管理端配套更新。新档案、任务和巡查预览移除了 `subscription_scenes`，旧的严格解析客户端不能混用。
2. 在 server 目录执行 `npm run build` 后使用 `npm run worker`。默认 `ENABLE_AI_WORKER=true`、`ENABLE_NOTIFICATION_WORKER=true`，共用一个进程与数据库连接池。两个队列由 `AI_WORKER_CONCURRENCY` 和 `NOTIFICATION_WORKER_CONCURRENCY` 分别限制并发，默认 3 和 2。两项都关闭时直接退出。`npm run worker:ai`、`npm run worker:notifications` 仅缩小启动范围，仍遵守各自开关。单独运行通知无需模型配置。关闭微信真发时保留通知 Worker，继续处理站内提醒和过期回执。
3. API 与后台的 `IAM_MINI_CLIENT_ID`、`WECHAT_APP_ID` 和 `WECHAT_ENV` 需与登记小程序和目标环境一致。环境仅用 `developer`、`trial`、`formal`。`WECHAT_SUBSCRIPTION_TEMPLATES` 为 JSON 数组，默认 `[]`。WX-03 的每项含非空字符串 `client_id`、`app_id`、`environment`、`scene`、`template_id`、`version` 和布尔值 `approved`。WX-04 还必须提供下文的 `fields`。仅在[审核台账](wechat-review.md)核实后才填入对应版本并标记为 true。场景限 `FOOD_SAFETY_DISPATCH`、`VERIFY_PENDING`、`OVERDUE_ALERT`。同一登记环境下场景或模板 ID 重复时，排除冲突项。
4. 关闭真发或无有效映射时本人预取返回空列表。受控测试中，申请有效期为 5 分钟，回执成功仅表示已记录。允许项需按原会话核对，拒绝立即生效。排查时核对申请序号和状态，勿将预取数、回执数或模拟投递数当作微信可用次数。WX-03 未接入真实发送，禁止将历史、模拟或停发事件转为真实来源。

## WX-04 后台直发与回退

**运行**　[配置示例](../server/worker.env.example)与 [Compose](../server/docker-compose.yml) 默认关闭微信。API 镜像入口为 `node dist/main.js`，同一镜像的后台入口为 `node dist/worker.js`，不监听 HTTP。后台在 Compose 的 worker profile 中，禁用镜像的 HTTP 健康检查，用队列消费、锁续期、最老待投时间和进程状态监测。部署前用 `docker compose --profile worker config --quiet` 校验，分别只读挂载 API 与后台证书，再用 `docker compose --profile worker up -d --build server worker`。示例数据库只供本地隔离使用，实际环境替换为受限运行账号，先单独部署迁移。不要向后台透传 API 私钥、BFF 密钥或小程序 AppSecret。仅通知可关闭 AI 且留空全部模型配置。

**启用**　在授权测试范围核实[台账](wechat-review.md)后，API 和所有副本同时配置同一客户端、AppID、环境、模板及 `WECHAT_SEND_ENABLED_AT`，取本次启用的带时区 ISO 8601 时刻。普通重启保留该值，每次从停发恢复必须更新。缺失、非法或未到时刻均停发。只有 `WECHAT_SEND_ENABLED=true` 且模板有效才下发申请。只消费启用后创建的 REAL 事件。同一 AppID 的所有租户和副本共用同一业务 Redis 实例、DB、键前缀和 QPS。配置不得混用不同环境的数据库与队列。

**三套整改模板**　[配置生成器](../server/src/config/wechat-templates.ts)对应 `wxce80debca7b67e81`，按[审核台账](wechat-review.md)核对目标登记、模板和页面。先在 server 目录执行 `npm run build`。在已导出目标环境 `IAM_MINI_CLIENT_ID`、`WECHAT_ENV` 的部署终端执行以下命令，给 API 和 Worker 注入相同值。生成器输出的 `approved: true` 表示该映射被选用，不能证明微信已受理消息。生成配置不会开启真发。

```sh
export WECHAT_APP_ID=wxce80debca7b67e81
WECHAT_SUBSCRIPTION_TEMPLATES="$(node dist/config/wechat-templates.js)" || exit 1
export WECHAT_SUBSCRIPTION_TEMPLATES
```

环境取 developer、trial 或 formal，分别生成版本 `20261230-v1-<环境>`。写入 .env 文件时将单行 JSON 用单引号包裹。关闭真发时预取仍返回空列表。更新映射时同步更新生成器版本，按新启用时间切换。后台需单独配置 store-worker 证书和私钥，核实 IAM 已授权该小程序的取证和收件解析操作。

**映射**　每个模板提供非空 `fields` 数组，每项只含 `key` 和 `source`。键和来源各自唯一。三套整改模板按 ID 校验 AppID、场景和完整字段映射。专用 thing 字段取 store（门店）、task（系统分类与任务类型）、notice（通知类型）、reason（通知原因）或 tip（提示语），最多 20 字。通用模板保留 summary（固定摘要）和 phrase 的 status（最多 5 个汉字）。time 或 date 取 deadline 或仅待验收的 submitted（北京时间到分）。按[发送接口](https://developers.weixin.qq.com/miniprogram/dev/server/API/mp-message-management/subscribe-message/api_sendmessage.html)填写原字段名。禁止发送任务原文、任意网址或拍摄内容。落点固定为 pages/todo/detail，只有 id、tenant 两个参数，页面复验当前任职及原单权限。

**保护与排查**　按登记客户端与 AppID 合并取证，本地最多缓存 60 秒并提前 5 秒失效。取证、收件、微信超时分别为 3、3、5 秒，独立熔断，连续 5 次依赖故障暂停 30 秒，单次半开。C04 站内核验默认每秒 1 批，按两仓容量配置 NOTIFICATION_VERIFY_QPS。晨扫每页 50 项。每 5 秒单飞补队，按派单、核对、定时三类各最多 100 条，每租户每类最多 50 条。消息任务只含租户和记录 ID。APM 和出口代理必须禁采微信 URL、报文、请求头及异常原文，禁止自动重试、代理改写与重定向。按尝试 ID、操作、错误类别和耗时定位，禁止复制凭证或用户标识。按[错误表](../../integration/docs/iam-store-rbac/08-wechat-subscription.md)核对映射、字段、页面及证书。暂态最多重试三次，按 5、30、120 秒加至多 20% 抖动，不早于 Retry-After。40001、42001 仅补发一次，43101 只暂停匹配版本，SENT 只表示平台受理。

**发送调度**　定时扫描只生成待发记录。行动计划和巡查确认事务提交后，API 立即把本次新增的真实红线记录 ID 和租户 ID 发布到同一队列。回滚的尝试不发布，发布超时或失败保留待发记录，由后台按相同任务 ID 补队。意愿核对与发送共用 notifications 队列及并发额度。已领取的核对串行执行，核对之间给待发消息一次调度机会。各 Worker 在 Redis 共享同一 AppID 的额度，额度恢复时重新比较已入队消息及其他 Worker 已领取但尚未写出的红线。预占额度时原子复核优先级，写出前再次复核。普通消息让位时保留原优先级返回就绪队列，不单独设置限速延时，不消耗业务重试次数。已写出请求继续等待回执，不阻塞后续额度。按每次领取的序号区分已写出的请求与换证重试。升级 BullMQ 时复测等待队列、优先级队列、活动任务锁、领取序号（ats）和失锁批量恢复（stc）的顺序。

**积压与恢复**　红线派单按租户和租户内记录分页轮转，本轮积压尚未扫描完时暂缓补充定时消息。重取凭据期间，待补发记录的 error_msg 用 TOKEN_REJECTED 加冒号和 C07a 不透明版本标识关联本次拒绝，便于其他副本接手续取。该标识不含令牌，不进入队列或应用日志，投递结束后清除或替换为终态原因。HTTPS 握手后按尝试标识和意愿版本短事务复查原任务、职责、授权和订阅状态，出事务后核对限速租约、时段、日期、凭据和配置。放弃写出不会重置熔断计数，写前断连按确定未发处理。实际写出时起算间隔。握手失败且明确未发可退避。已写出但无明确回执的调用保持未知。

**回退**　先停止所有旧副本的微信出站与新申请，将 API 和后台真发开关同时关闭并重启，保留通知和 AI 消费。确认不再调用 C07、微信和申请界面，复查站内、AI 和未决记录。需要时在 IAM 撤销后台 C07 权限并清空进程内存，按平台流程处置仍有效凭据。撤权不能召回已下发凭据和消息。回切兼容版本且保留新增列，禁止重建数据库、批改来源或重置 DELIVERY_UNKNOWN。恢复前核对停发时段、最新启用时间、客户端与映射版本，检查存量队列只引用合格新事件，历史、模拟和停发数据均不补发。
