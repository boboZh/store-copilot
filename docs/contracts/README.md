# Store Copilot · 契约基线 0.2.0

## 单条转派执行人

2026-12-28 已按确认规则实现，配套[目录版本 3](../../server/prisma/README.md#单条转派增量)。沿用 0.2.0 的路径、字段及成功响应结构，覆盖历史 0.1.16 对岗位、交接凭证和未闭环状态的规定。见 [R6](../store-rbac-requirements.md#单条转派执行人)、[权限矩阵](../iam-store-rbac/03-permission-matrix.md#单条转派目标矩阵)及 [S4](../iam-store-rbac/07-api-design.md#单条转派接口)。

- `GET /api/v1/actions/{id}/transfer-options` 和 `POST /api/v1/actions/{id}/transfer` 均要求当前同一授权具备 `action.read`、`action.transfer` 和完整范围，限当前执行人或复核人操作 TODO。提报 SOP 单店、多店均需池读权和完整来源。巡查直接建议按单店核验。
- 选人按执行资格，原执行人不可选，合格复核人可接单。提交接收任职、非空原因和原样字符串版本。写后返回可读详情或已提交最小回执，结果不明禁止自动重发。延期与 PC 整批交接维持各自条件。

## WX-03 契约配对

IAM 2.1.0 提供方 `ae11d06e71f2733e8bb255699eba862f1fdc6ba2`，[指纹](../../../iam-center/docs/tests/fixtures/wechat-c07.sha256)中的 OpenAPI 为 `8fde1357ce6fd668a6d84abda4e27e895e30f605878cee567db2b3f6e01c8998`。消费方保留原 15 项并新增 C07a 和 C07b，[配对样例](wechat-c07.json)和两份规范见[指纹](SHA256SUMS)。单人解析按请求区分是否允许 openid。S6 增加本人意愿预取、逐模板回执，示例与反例见 [test_contracts.py](test_contracts.py)。按 [K](../iam-store-rbac/09-test-plan.md) 运行并在 IAM 根目录执行 `python3 -B docs/tests/test_store_copilot.py ../store-copilot/docs/contracts/base-platform.yaml`。

## 0.2.0 任职身份与单角色会话

- IAM 2.1.0 消费子集按[接入说明](../iam-integration.md)核对。存储只用[空库基线](../../server/prisma/README.md)。以下 0.1 系列为历史记录，旧授权、账号版接口与增量迁移说明不适用于本次构建。
- [S1、S2](../iam-store-rbac/07-api-design.md) 生效。Bearer GET /me 和同源 Cookie GET /bff/session 返回相同档案。access 为 NONE、BASIC 或 AUTHORIZED，未选角色时无权限、门店与范围。客户端以字符串保留 context_version，按打开表单时的 X-Session-Ref、X-Context-Version 提交。过时返回 409，不重放。
- PUT /me/role 只接收 role_id，Cookie 另校验页面身份、Origin 和 CSRF。小程序 POST /me/close-context 使用原 Bearer、原会话头、空体。关闭只允许对同一会话幂等确认。Web 切企由 BFF 关闭来源，再轮换 Cookie。
- [S4 巡查确认](../iam-store-rbac/07-api-design.md)以二次确认的 decisions 为准。任务和对应卡片同事务保存派单时相同的执行人身份及姓名，不记录人选来源，后续转派不改卡片。首次 AI 快照保持只读。
- [S6 本人订阅](../iam-store-rbac/07-api-design.md)使用空对象预取模板，逐项回执。本人档案、确认预览与任务详情移除 subscription_scenes，服务和严格解析端配套更新。三个业务入口每次有效提交均申请，「我的」可手动订阅。原模拟证据只覆盖旧版。真发默认关闭。
- 重试沿用两条 POST /memos/{id}/retry、/inspections/{id}/retry。遵循 [S1](../iam-store-rbac/07-api-design.md) 的上下文和最小回执，按[方案 B](../open-questions.md)以服务端读取的失败批号防竞争。迟到请求跨批限制见[网关重发策略](../iam-integration.md#网关重发策略)。队列与回写另核原授权、批号和执行轮次。
- [S6](../iam-store-rbac/07-api-design.md) 私有图片与导出使用 GET /files/{ref}。引用只对原身份、授权、会话和上下文有效，过期后重读业务资源。生产 PUBLIC_API_BASE_URL 必须指向与小程序 VITE_API_BASE_URL 相同的 HTTPS 业务根地址，包含 /api/v1。配置私有桶及上传下载域名，禁止代理缓存与跳转。WS /voice/stream 使用相同版本头及门店、轨道、操作，计划口述必须带任务 ID。
- SOP 按 [F7](../iam-store-rbac/06-business-flow-design.md) 和 [S4、S6](../iam-store-rbac/07-api-design.md) 使用当前任职和完整来源。先以 `{"operation":"sop.promote","source_id":null,"payload":{"tag_item_id":"44444444-4444-4444-8444-444444444444","version":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","title":"效期","description":"交班前检查"}}` 预览高频提报。单条改为来源 ID 和互斥的 biz_type、biz_id。明确确认后仅向原 payload 增加 confirmation_id 提交，提报和评审均可返回最小回执。文件导出仅通过授权代理下载，未装配时拒绝交付。
- 离职预览、开始、完成按 S5 使用 /departures 和 /departures/{id}/complete。GET 按历史姓名分页检索，单传 membership_id 精确预览。仅服务端依据明确移除决定补办，沿用已有办理单。完成需带 If-Match。办理改变授权代次，后续操作先刷新本人。同一任职重复开始返回同一办理单。
- 普通交接按 [S5](../iam-store-rbac/07-api-design.md) 开放 /transfers 与 /work/members、/work/handover，账号入参退出。见[页面和批次约定](../work-handover.md)。管理授权和业务访问不读取部署名单。

| 文件 | 使用方式 |
| --- | --- |
| [base-platform.yaml](base-platform.yaml) | IAM 服务根地址，2.1.0 子集，17 个操作，独立响应格式 |
| [openapi.yaml](openapi.yaml) | 业务服务根地址，93 个操作，路径含 /api/v1。未在计划中命名的路径、字段及 HTTP 200 成功码为项目约定 |
| [schema.prisma](schema.prisma) | PostgreSQL 数据模型，业务表、建档与邀请记录、租户规则及审计表。仅在已确认的独立空库部署 |
| [constraints.sql](constraints.sql) | 随初始迁移执行一次，包含部分唯一索引、检查约束和不可变字段触发器 |
| [seed.sql](seed.sql) | 按租户初始化目录、内置角色、权限边、字典和阈值，零成员授权 |
| [test.sql](test.sql) | 仅用于空白临时库，含两租户样本和反例测试 |

## 0.1.21 IAM V1 业务适配

- 参见 [部署、分工与接口说明](../iam-integration.md) 和 [微信契约](../微信小程序登录请求响应契约.md)。覆盖 0.1.2 的令牌格式和旧多租户登录约定。业务 /me 增加 client_id、session_ref。BFF 和 IAM 的本人候选接口均不授予任何本地权限。
- 先执行增量迁移 202612250003_iam_profiles。按租户和账号建档，邀请基础资格按租户、账号和邀请 ID 去重，已有门店、角色、管理权限仍在每次业务访问时独立核对。
- [V1 正反例](test_iam_v1.py)验证接入子集和相邻仓库的一致性。环境证书及微信等真实链路单独验收。

## 0.1.20 站内消息和微信投递（M3-S06）

- OQ-08 方案 C。每日北京时间 09:00（含）至 09:30（不含）扫描。仅食安红线派给非本人的在职店长允许全天即时微信。整改待验收及超期微信只在该窗口发送，窗口外排至下一窗口，重试同样受限。发送前复验租户、任务状态、角色及职责，失效不补发。站内提醒不受微信窗口限制。
- OQ-09。同一小程序 AppID 下全部租户及 Worker 副本共享微信发送上限。默认每秒 5 条，服务端环境变量 WECHAT_SEND_QPS 仅允许 1～20 的整数。食安红线优先，超出速率排队，不丢弃，不增加后台配置页。
- 临期、当日复盘或截止、超期站内提醒发给当前有权执行人和复核人，同人合并。微信按实际投递的北京时间自然日去重，失效事件不补发。店长收食安红线派单及超期，督导收整改待验收及超期。其他场景仅站内。待验收及打回免发本人。43101 静默记录，发送失败不影响业务及站内通知。
- GET /notifications 和 POST /notifications/{id}/read 仅限当前租户、收件人和原业务可见范围。先过滤再分页和计数，unread_count 不随分页和筛选变化。可见记事卡返回所属 memo_id，其他为 null。重复标读幂等。数据模型及 IAM 接口不变。

## 0.1.19 SOP 多来源提报、建议池及线下评审回填（M3-S05）

2026-12-25 六项裁决已确认。只处理本租户、当前有效管辖门店。建议池、导出和评审要求覆盖建议的全部来源门店，不沿用历史任职。原始证据仍按各自详情权限读取。池内只返回建议和统计，不下发来源原文、图片或私有链接。

- 高频按北京时间含今天的 sop_days 个自然日、二级标签 ID、去重门店数和事件数计算，默认 30 天、2 店、3 次，均含边界。客诉按卡片创建时间，关联整改与原客诉只算一次，其他整改按任务创建时间。停用、改名不打断 ID 统计。排除已提报事件，管辖范围内同标签有未闭环建议时暂停高频条，采纳或关闭后仅累计最近一次评审后新发生的事件。筛选只在授权窗口内收窄候选，不绕过暂停规则。
- GET /sop/high-frequency-alerts 返回标签与计数、来源集合版本。POST /sop/promote 保留单来源 biz_type、biz_id，新增互斥的 tag_item_id、version 聚合方式。聚合以未筛选的当前管辖和租户阈值为准，重算全部命中来源。版本变化、来源已提报或并发冲突返回 409，刷新核对。单条整改仍需参与者身份，客诉要求原卡可见。详情按当前职责返回 canPromoteToSop、hitHighFrequency 和权限范围内的 promotedSopId。
- 提报人兼执行和复核，MANUAL、空 source_id、TODO、无截止时间。跨店建议以最新事件所属门店作为待办归属，同时间按来源 ID 升序。按门店 ID 排序加锁，复验后原子写入建议、标签及各来源 promoted_sop_id。客诉和转出整改共享结果，不影响一记事卡一直接待办。action_items.sop_snapshot 保存不可变的事件引用、发生时间、门店、统计区间、标签名和 ID、门店数与次数。旧巡查建议无快照，沿用原始归属和历史标签，不伪造聚合数据。
- 快照的 `sources` 每个事件一项，含 `biz_type`、`biz_id`、`store_id` 和 `occurred_at`。转整改的客诉以原卡为事件。聚合的 `from`、`to` 为实际统计起止时间，单条取事件时间。时间均为 RFC 3339。`tags` 保存标签的 `id`、`name`，`store_count` 按门店去重，`hit_count` 为事件数。服务端核对快照和来源关联，原始来源不随通用待办返回。
- GET /sop/suggestions 分页查询待评审及历史结果。PENDING 包含 TODO 和 IN_PROGRESS_OR_VERIFY，响应保留原状态。POST /sop/{id}/review 仅有管辖权的当前复核人可将未闭环建议更新为 DONE 或 CLOSED，必填意见。沿用 APPROVE 或 CLOSE 日志、操作人快照和时间，重复回填返回 409。普通完成、关闭、延期权限保持不变。POST /sop/export 按选定 ID 全量复验，任一无权则整批拒绝。TEXT 返回摘要，XLSX、PDF 返回私有桶短效地址和失效时间。
- 先部署增量迁移，再部署服务端及小程序。原有单条提报请求保持兼容，高频响应新增字段需同步读取端。配置私有 OSS 导出前缀清理规则和微信合法下载域名。未引入线上审批、知识库或执行总监汇总入口。

## 0.1.18 仅当前复核人可延期（M3-S03、M3-S04）

2026-12-25 确认。本节覆盖旧版延期权限及复盘原因格式。仅有该店访问权的当前复核人可延期未闭环整改、行动计划和筹备，不限制岗位。单有创建人、执行人或原复核人身份均无权延期。所有 Action 按此计算 canDefer。门店锁内复验租户、门店、当前职责和状态，越权 403，状态或期限冲突 409。转派规则不变。

- POST /api/v1/actions/{id}/defer 的新期限须晚于当前期限。按北京时间，行动计划复盘日前可普通延期，从该日起延期须分别传非空白 review_conclusion 和 reason。服务端按当前期限判断。普通延期不传结论，食安红线必须填原因。缺必填项或结论不适用返回 400。
- 同一事务内累计次数，保留首次期限、状态及证据。DEFER 日志保留操作人快照、前后期限及原因，复盘延期另将结论存入 meta.review_conclusion。失败不写入。无需新增数据库字段。
- 先部署服务端，再启用新版小程序。旧端到复盘日后仅提交原因会被拒绝，须刷新并使用新版表单。不从旧日志推断结论。

## 0.1.17 行动计划独立新建与新店筹备复核销项（M3-S04）

2026-12-25 确认。复盘和筹备复核按任务当前复核人授权，不额外限定岗位。操作时按门店锁约定在同一事务内复验租户、门店访问权、当前职责和状态，条件更新并写流转日志和操作人快照。交接后由接任人继续办理。越权返回 403，状态、并发或人选失效返回 409，失败不写部分结果。S03 单条转派不变，延期按 0.1.18。

### 经营行动计划

- 执行期当前执行人或复核人用 `POST /api/v1/actions/{id}/progress` 追加文字或语音转写的进展，记录 PROGRESS。从复盘日起，当前复核人须填写结论。「完成」调用 `complete`，用 `content_text` 记录结论，无图传 `image_urls: []`，进入 DONE 并记完成时间。「延期」调用 `defer`，用 `review_conclusion` 和 `reason` 分别记录结论与原因，复盘日向后调整，首次期限不变。
- 「完成并新建下一轮」先完成旧单，确认成功后才打开独立表单。旧单回执不明先回读核实。取消或创建失败均不撤销旧单。保留同门店，预填可编辑的标题、具体内容、分类、标签、自由关键词与风险，提交时重新校验。复盘日留空待选，旧图、流转记录、延期次数均不继承。
- `GET /api/v1/stores/{id}/action-plan-options` 按当前店与计划执行资格返回 assignees。复盘人明确选人，不套用门店默认值，无合格人选不能提交。
- `POST /api/v1/actions` 只接受独立 ACTION_PLAN。新单的创建人和复核人均为当前复盘人，初始状态 TODO，首次期限等于新复盘日，来源 MANUAL，`source_id` 为空。查询及创建均核对当前租户、该店访问权和该店行动计划复核职责，包含刚完成的计划。创建时复验执行人和表单内容。门店没有独立新建入口。请求和存储均无原计划 ID，服务端无法核验来自哪张旧单，不建立父子关系，也不限制相同内容或创建数量。记事每卡一单的约束不变。

### 仅防重复提交

- 独立创建时必传 UUID `client_msg_id`。提交中禁用重复点击，网络重试复用原键及原参数。租户、创建人、提交标识共同唯一。并发只写一份新单，重试先复验访问权限，同键同参返回首次创建的新单，同键异参返回 409。独立提交使用新键，内容完全相同也可成功。
- `create_payload_hash` 保存首次创建时除提交标识外的规范化请求的 SHA-256 小写十六进制摘要。对象键排序，时间统一为 UTC，数组保留顺序。比较首次请求，避免后续延期或转派影响重试。摘要本身不唯一。两个技术字段不可修改，不随 Action 返回。旧数据及其他来源允许两列同时为空。
- 本次仅冻结设计。上线前按环境增量迁移两列、组合唯一索引、成对取值及不可变约束，先更新数据库和服务端，再启用新版表单。不得向已有库重放整份初始建表脚本。

### 新店筹备

下表操作均为 `POST /api/v1/actions/{id}/` 下的路径，说明、意见和原因均用非空白的 `content_text`。

| 操作 | 当前有权操作人及输入 | 状态变化 | 日志 |
| --- | --- | --- | --- |
| `submit-prep` | 执行人提交完成说明，可附本人 ACTION 照片，`image_urls` 可省略或传空数组 | TODO → IN_PROGRESS_OR_VERIFY（待复核） | SUBMIT_VERIFY |
| `approve` | 复核人核对最新提交并填写意见 | 待复核 → DONE | APPROVE |
| `reject` | 复核人填写打回原因，执行人可重提 | 待复核 → TODO | REJECT |
| `complete` | 复核人直接填写完成说明，无图传 `image_urls: []` | TODO 或待复核 → DONE | PROGRESS，meta 标明直接完成 |
| `close` | 复核人填写关闭原因，同时写入 `close_reason` | TODO 或待复核 → CLOSED | CLOSE |

完成时写入 `completed_at`，行动计划复盘完成也使用 PROGRESS 并在 meta 标明复盘完成。打回后保留历次提交和原因，详情按日志展示，筹备的 `is_rejected` 始终为假。筹备提交后列表与详情均显示待复核。督导视图将本人待复核的筹备列入 ATTENTION，其他复核人通过 MINE 进入详情。回执不明时回读详情和日志，不自动重发流转操作。合规整改仍须使用 `submit-verify` 提交至少一张照片和说明，禁止直接完成。微信提醒白名单不变。

## 0.1.16 单条转派与统一延期（M3-S03）

> 历史记录。单条转派的准入、任职字段与回执以[最新契约](#单条转派执行人)为准。

2026-12-25 确认。小程序使用待办接口，原 /work/mine 页面接口提案作废。PC 批量交接协议不变。单条转派提交新增必填 version，客户端与服务端需同步升级，不接收缺少版本的旧请求。复用现有 revision 触发器，无数据库变更。

- POST /api/v1/actions/{id}/defer 沿用 canDefer。仅当前有本店访问权的复核人可延期未闭环整改、行动计划和新店筹备，复核人不限督导。提交 deadline_at，须晚于已有期限。食安红线必填非空 reason，复盘延期另按 0.1.18 双项必填。只更新当前期限和次数，保留 original_deadline_at，DEFER 记录前后期限、原因及操作人。
- 两类操作均在同一事务内按当前版本条件更新并写入日志。越权返回 403，状态或并发冲突返回 409，失败不留部分写入。不重置状态、打回标记和历次证据，超期按当前期限重新计算。详见[交接说明](../work-handover.md)。

## 0.1.15 合规整改统一验收（M3-S02）

2026-12-25 确认。按待办类型决定验收流程。所有 `COMPLIANCE_FIX` 均适用，覆盖巡查、人工确认的设备与现场异常或客诉记事、自留、无店长兜底、转派和交接。未转整改的记事不进入验收。新店筹备、行动计划和 SOP 沿用各自流程。

| 操作 | 当前有权操作人及输入 | 状态变化 | 流转日志 |
| --- | --- | --- | --- |
| `submit-verify` | 执行人提交说明 `content_text` 及至少一张整改后照片 `image_urls` | TODO → IN_PROGRESS_OR_VERIFY（待验收） | SUBMIT_VERIFY |
| `approve` | 复核人核对最新提交，只传验收意见 `content_text` | IN_PROGRESS_OR_VERIFY → DONE | APPROVE |
| `reject` | 复核人核对最新提交，只传打回原因 `content_text` | IN_PROGRESS_OR_VERIFY → TODO | REJECT |

- 执行人与复核人为同一人时，可提交成功后在原页单独验收。禁止自动通过或调用 `complete` 完成整改。转派和交接保留状态与历史证据，由当前责任人接续。原图与历次提交照片按同一待办分别展示，有原图时与最新结果对比。
- 每次流转在同一事务内按既有门店锁规则复验租户、门店权限和当前职责，按原状态条件更新并写日志、操作者快照。越权返回 403，状态冲突返回 409，失败不写入流转或提醒。提交后通知当前复核人（VERIFY_PENDING），打回仅站内通知当前执行人（VERIFY_REJECTED）。操作人与接收人相同则两类提醒均不发给本人，列表照常展示。微信仍按[审核台账](../wechat-review.md)限制。
- MVP 通过、打回均以处理时的最新提交为准，不增加轮次字段 `submission_id`。小程序重新进入详情时刷新，操作中禁用重复点击，回执不明时先回读详情和日志，不自动重发。状态校验无法识别打回重提后才抵达的旧验收请求。
- 所有返回 `Action` 的接口必返只读布尔值 `is_rejected`。仅当类型为 COMPLIANCE_FIX、状态为 TODO，且同租户同待办最近一条 SUBMIT_VERIFY、APPROVE 或 REJECT 日志为 REJECT 时为真。延期、转派和交接不清除标记。初建、重提、完成、关闭及其他类型均为假。列表与详情使用同一判定，打回与超期可并存。执行端按食安红线、已打回、已超期、截止时间升序排列。
- 升级时先让严格读取端兼容新字段，旧服务未返回时不得仅凭 TODO 推断打回。服务端和小程序按上述流程联调，覆盖同人、交接、重复点击、回执丢失和打回后重提。数据库保留四态，不新增列或迁移。本版仅冻结契约，尚未部署。

## 0.1.14 历史快照、解析批次和补发结果（M2-S06～S10）

2026-12-24 确认。历史记录只显示当时的标签名称，不加停用标记。该决定覆盖 plan.md 第 5 节第 10 项的展示规则。标签管理、填报候选、统计和历史 ID 筛选不变。

- 两轨卡片和待办响应新增只读 tag_items，与 tag_item_ids 同序。新建关联时在 biz_tag_relations.tag_name_snapshot 留存标签名称，保留的关联不因编辑其他字段刷新名称。转待办沿用来源快照。旧记录没有快照时按同租户原 ID 读取标签现名，包含停用项。巡查卡返回与 target_membership_ids 同序的 target_people，姓名取评价关联的 name_snapshot。编辑待确认卡时仍须校验当前人员与标签，不接受客户端传入快照。
- 记事与巡查响应新增只读 ai_batch_started_at。等待上限从服务端首次受理或手动重试受理起计 60 秒。重新打开、补发、自动重试均不重置该起点。
- POST /api/v1/memos 指定的接收人已不可选且本单未受理时，返回 HTTP 400 和 30003。小程序保留原稿、图片及提交标识，跳过该条继续本企业后续记录，由本人改选或确认舍弃。原单已受理时仍优先执行同键重放校验。
- POST /api/v1/inspections 重放须先校验当前管辖权、原提交人及原始内容。若当前负责人已变更，仅返回 HTTP 409 和 30004「巡查已移交」，不返回业务数据。客户端结束该条同步并提示，不再跟踪原单。该结果不会发起移交。普通 400、403、409 或超时均不得按上述两个专用结果处理。
- 先使严格读取端兼容新字段和两种业务码，再执行迁移 202612240003_tag_name_snapshot 并部署后端。迁移只增加可空列和触发器，不回填旧名，不重跑种子。回退应用时保留新增列与已采集的快照。IAM、原有权限和消息渠道不变。

## 0.1.13 小程序巡查卡编辑兼容入口（M2-S10）

2026-12-24 确认。保留 PATCH /api/v1/inspections/{id}/cards/{cardId}，小程序使用同路径 POST。两种方法均只更新或剔除指定的待确认卡，复用权限、参数校验、事务、状态冲突和响应。重复编辑不新增卡，已剔除或确认后不可再改。仅不带 cardId 的 POST /api/v1/inspections/{id}/cards 用于新增。无全局方法覆盖、数据库和 IAM 变更。

## 0.1.12 录入候选与巡查确认（M2-S08～S10）

2026-12-24 确认。本节覆盖旧计划中筹备店不论有无店长都优先督导的规则。未变更数据库、IAM、PC 管理权限或 A 轨待办选图。

- 填报字典按本次业务入口核验权限。交班人选另验 memo.create、memo.handover.assign 和对应门店。接收人须在同一授权内具备交班读取及回执能力。
- GET /api/v1/inspections/{id}/people 按当前负责关系、评价及派单权限分别返回任职人选。写入时重新核验。
- AI 只做初始拆卡。待确认时可修改 CardInput 全部字段、剔除、补卡。证据限该巡查原图。人工补卡与 FAILED 转 PENDING_CONFIRM 同事务完成，PROCESSING 不可编辑。已剔除或已确认卡不可编辑。编辑不覆盖首次快照，手动新增快照为 {}。未提供复盘日可保存，确认派单时强制补选。
- 人选按 S4 预选、改选和确认。明确指定的人选失效后必须重选，待确认前不派单。

## 0.1.11 记事转待办按权限选图（M2-S07、S10）

2026-12-24 确认，覆盖旧计划和 0.1.10 的 A 轨单卡、多卡预选规则。确认表单只预选有权作者从本条记事详情取得的原图，默认全选，可逐张取消或全部取消。图片将对待办有权人员可见，提交前展示所选图片供核对。非作者不展示、不预选、不得引用原图。缺失原图时不预选。双方均可另传本人 ACTION 图片或不附图。仅提交明确确认的对象键。无需获取卡片总数或增加响应字段，B 轨按卡关联现场图的规则不变。

## 0.1.10 记事转为待办与站内预警（M2-S07）

2026-12-24 确认。本节覆盖旧计划中按记事计频、自动带入全部原图及无店长回落提交人的描述。验收覆盖 M2-AC02 和 S10 确认表单。本文描述目标契约，业务实现另行验收。

### 报损计数与风险展示

- 在智能填报 PC 端「标签字典与规则」配置每家企业的 loss_days、loss_count。新增 Tag.counts_as_loss，仅 A 轨 LOSS 普通二级标签可开启，其他分类及系统「其他」传 true 返回 400。新建和自由词转正默认关闭，PATCH 省略保留。新租户预置「操作破损」「过期/变质报损」开启，盘点差异、库存告急、下架品余量等纯库存不计。统计按标签 ID 关联，改名不影响计数，停用不删除历史关联。
- 以北京时间今天及前 N−1 天为窗口，按原记事创建时间、租户、门店筛选。AI 和手动卡均按当前标签开关统计不同卡片 ID。同卡多标签或多件商品只计一次，同一记事多张报损卡分别计数。达到阈值即触发，默认 7 天 ≥ 5 张。GET /api/v1/me 的 stores 仅对 具备报损预警与对应来源读权的范围内门店返回 loss_frequency_alert，低于阈值为 false。不得把门店角标写进单张卡或公开给无管辖权人员。
- 报损高频写 LOSS_FREQ_ALERT。以触发卡为 MEMO_CARD 关联对象，同租户、门店、接收任职、北京时间自然日只提醒一次。不同卡的 biz_id 不同，须按门店串行复查当日已有提醒，不能仅按通知表原唯一键去重。
- A 轨 COMPLAINT 且风险 FOOD_SAFETY_REDLINE 的可见卡 is_pinned 为 true，标红置顶，写 FOOD_SAFETY_COMPLAINT 给具备场景和来源读权的接收人，按同卡同人同日去重。只基于可见卡决定置顶，避免泄露其他卡。两类提醒均自动写 IN_APP，不发微信订阅，不创建待办。缺任职人时不向无权人员发送。

### 人工确认、执行与复核

记事转单只处理有权查看且可转换的 EQUIPMENT、PREP、COMPLAINT 卡。按 S4 查询卡片所在店的执行和复核候选，分别核验适用的门店默认人选。任一方无合格人选时保留原卡，禁止提交。确认前不建单。

- 表单预填当前卡摘要供编辑标题和说明，核对执行人、复核人、截止时间、可选图片。只有点击「确认创建」才 POST /api/v1/memo-cards/{id}/actions，取消无写入。只接受 MemoActionInput，禁止传入门店、来源、分类或风险覆盖服务端值。创建人为本次确认者。复制该卡当前分类、标签、自由词、风险，不重复计频，不复制完整原文。筹备使用 NEW_STORE_PREP，设备和客诉使用 COMPLIANCE_FIX。直接待办来源 MEMO，source_id 为卡 ID，其中合规整改按 0.1.15 统一验收。
- 仅仍有权限的作者可从本记事选原图。默认选择按上方 0.1.11 执行。非作者禁止查看或引用原图，可另传本人 ACTION 图片。空数组表示不附图。提交复验租户、对象键来源与归属，待办读图先核验当前任务访问权，只按已确认的证据键签发 MEMO 或 ACTION 短效链接，不扩大原单权限。
- 事务内获取既有门店锁，复验当前资格、卡片和人选。候选已失效返回 409，刷新后重新确认。创建待办、复制标签和证据、条件回填空 action_item_id 同进同退。唯一索引按租户和来源卡限制直接待办，独立 SOP 提报使用 promoted_sop_id。重发、并发和不同操作人均不能重复创建。已有任务仅在仍有读取权限且确认内容一致时返回原任务，内容冲突返回 409，越权返回 403。已完成或关闭永不重新生成，原卡按权限展示「查看待办」。

### 升级与验收

1. 先使严格读取端兼容新增字段。旧响应缺少权限字段时隐藏创建入口。对旧库先检查 MEMO 空来源、重复直接任务与卡片反向关联，不一致时暂停迁移，禁止自动删单。新增 counts_as_loss 默认 false，存量租户核对实际标签 ID 后配置，勿按名称批量改写或重跑种子。
2. 部署数据库增量迁移、索引及新版服务端后，再启用 PC 标签开关和小程序确认表单。原转为待办接口由 ActionInput 改用 MemoActionInput，不兼容旧全量请求，须协调升级。IAM、已阅和 B 轨确认协议不变。
3. 验收覆盖 4→5 张阈值边界、同卡多标签、同记事多卡、纯库存、跨日撤标、并发日去重与跨租户隔离。覆盖四种人选组合、授权重叠首位稳定、确认前撤权、取消不写入、非作者伪造原图、多人并发、完成后重放及事务失败回滚。

## 0.1.9 日常交接已阅（M2-S06）

- 2026-12-24 确认。每张 MemoCard 增加必填只读布尔值 `canAck`。仅日常交接卡尚未确认、请求人是指定接收人且仍有本店交接查看权限时为 true。公共交接不记录已阅。其他成员的查看权限不变，不披露接收人账号。
- POST /api/v1/memo-cards/{id}/ack 重新校验当前资格。已指定的本人重复确认返回同一卡片 ID，保留首次确认人和时间。调店、离职后保留原记录，失去本店资格者不能确认。交接提醒不生成待办，不随管理员工作交接转派。
- 先让严格读取端兼容新增字段，缺失时隐藏已阅操作，再升级服务端和启用按钮。IAM、数据库、种子和现有请求体不变。

## 0.1.8 AI 路由与批次时限（M2-S05）

- 2026-12-24 确认 OQ-05 和 OQ-09 的 AI 部分。两轨首次受理或手动重试开启新批，前端从本次受理起最多连续等待 60 秒，届时仍处理中则结束悬浮等待，提示稍后查看。不得据此判失败、重新提交或自动开启新批。接口状态枚举不变。
- 数据库 ai_batch_started_at 从本批创建起计，含排队共 180 秒。ai_execution_started_at 从首次领取起计，含接管和自动重试共 120 秒。取较早截止点，到点禁止新调用及迟到结果入库。updated_at 只衡量最近进展。故障或扫描间隔可延迟 FAILED 落库，不能延长有效期。
- ai_retry_count 仍为手动重试批号。仅 FAILED 手动重试递增一次，同事务重置批次起点、执行起点、ai_attempt_count 和错误。每批调用前持久化轮次，含首次最多两轮，每轮主备各一次，接管或补投不重置预算。每次请求含读响应最多 10 秒，受剩余时间约束。配置错误可切备，不计健康失败。无可用通道或仅配置错误不空转。
- 相同服务商、模型、凭证的通道在业务 Redis 共享熔断。429、5xx、超时、网络异常、截断、空响应、结构校验失败立即切备并计错。正常业务兜底不计错。最近 60 秒至少 10 次且错误率 ≥ 50%，或连续 5 次失败，熔断 300 秒。恢复时仅放行一个并发探测，连续 3 次成功关闭，探测健康失败重新熔断。每次调用记录服务商、模型、耗时、用量和解析结果，不记录凭证及业务文本。
- BullMQ 锁 30 秒并自动续租和接管。Watchdog 每分钟按租户检查 A 轨 PENDING、B 轨 PROCESSING 中 updated_at 超过 60 秒的记录，另查到期记录。未到期且仍有有效任务时保留，确认任务丢失且有预算则同批去重补投。队列不可达不判丢失。到期或耗尽且无有效执行者则条件置 FAILED，保留原文和图片。写回须核对租户、轨道、原单、批号、轮次和状态，成功与建卡同事务。

## 0.1.7、0.1.6 授权已由 S2、S3 替代

门店按当前有效授权展开。本人档案不返回独立岗位管辖集合。交接只开放必要的标识、职责、数量和候选，不能凭交接权限浏览门店业务详情。以下退出流程继续保留。

- GET /api/v1/bff/session 成功响应头 `X-CSRF-Token` 与当前本站会话绑定。管理端仅内存保存，Cookie 写请求须带同名头并通过 Origin 校验，包括退出与切换租户。已登录的写请求缺失或不匹配返回 403，令牌不匹配时 `details.reason=CSRF_MISMATCH`，页面重载且不重放。登录、换租户后重新获取。Bearer 不受影响。
- 同源 `POST /api/v1/bff/logout` 由 BFF 使用服务端保存的当前会话 AT，以 Bearer 鉴权、空请求体调用 IAM `POST /api/auth/logout`。只有 204 确认撤销。AT 已过期或收到 401 TOKEN_EXPIRED 时，仅允许用原会话 RT 合并刷新一次。其他错误不重试，不使用新登录的凭据补偿，不调用全局退出。
- BFF 随后清理本站 Redis 会话和 Cookie。IAM 不可用或清理失败时仍清 Cookie 并记录警告。本站 200 响应的 `data.revoked` 仅在当前 sid 撤销与本地会话删除均确认时为 true。未确认时 `data.portal_logout_url` 为 null，仅提示本站退出，不能宣称远端撤销。浏览器未收到确认时允许重试或刷新。
- 正常退出的 `data.portal_logout_url` 从 `${IAM_ISSUER}/logout` 派生，不带查询参数或片段。仅发起页顶层导航，其他页返回本站登录页。Portal 自行获取其 CSRF Token，用户点击确认后清除当前 SSO，停留退出完成页。本站 CSRF 与 Portal 相互独立。不传 `prompt=login`，不依赖退出回跳。Portal 确认前统一登录仍可能有效。

## 0.1.5 历史管辖接口已退役

按 S3 维护任职授权及使用范围。

## 0.1.4 管理端身份与组织变更

### 管理端身份同步

同浏览器同用户配置的管理端同源标签页共享 Cookie。以服务端会话为准，页面启动后固定自己的账号与租户。身份事件只携带事件名和随机版本，不携带身份数据、令牌或表单。

| 事件 | 触发与处理 |
| --- | --- |
| `login`、`account` | SSO 成功回跳 `/#sso-success`，消费并移除片段一次。通过重新登录换号也走 login。其余旧页整页进入首页重取权限。 |
| `tenant`、`role` | 租户或当前实际授权角色切换成功后，发起页和其他页整页进入首页。角色切换使用 PUT /me/role，按 S2 核对原版本。 |
| `logout`、`expired` | 收到退出成功响应或已登录页面收到会话失效的 401，旧页失效，正常退出的发起页按 0.1.6 进入 Portal，其余页进入登录页。匿名首次加载不广播。 |
| 退出请求失败，无事件 | 断网、超时或未收到成功响应时保留页面，提示重试或刷新，不阻止重新读取会话。响应丢失时服务端可能已经处理，刷新以实际会话为准。 |
| 无事件 | 会话恢复、静默续期、仅改变展示筛选、编辑他人绑定、切换失败且身份未变、普通 403 或业务冲突。 |

使用 BroadcastChannel 通知并写入 localStorage 版本。其他页监听 storage，页面恢复、回到前台及请求前比对版本。失效后阻止继续请求，丢弃旧表单，禁止自动重发。收到通知不再次广播。

业务请求按 S1 携带 `X-Session-Ref` 和 `X-Context-Version`。组织、人员、角色、工作交接、标签和规则的 Cookie 请求还须携带页面加载时的 `X-Expected-Tenant-Id`、`X-Expected-User-Id`。缺失或不匹配返回 409，`details.reason` 分别为 `TENANT_MISMATCH`、`SESSION_CHANGED`。仅刷新冲突页，不覆盖会话。请求头不能指定身份或授予权限。BFF 会话管理和 Bearer 鉴权不要求这两个头。

### 组织变更

- 普通 PATCH 允许提交完整资料，服务端按最后成功提交覆盖所传普通字段。区域可写 name、sort_order，门店可写 name、store_code、lifecycle_stage。均忽略 status，门店另忽略 id、region_id，路径 ID 决定目标。没有普通字段时返回 400。新增时仍需明确初始状态和归属。
- 启停单独调用 `PATCH /api/v1/regions/{id}/status` 或 `PATCH /api/v1/stores/{id}/status`，只传 status。调区调用 `PATCH /api/v1/stores/{id}/region`，只传 region_id。均拒绝额外字段。前后端同步升级，旧客户端在普通编辑中提交的启停或调区不会生效。

- 使用 grants 维护任职与角色的授权范围。同店可有多名具备相同角色的人员。撤销授权不移交旧职责。
- 区域新建或改名在同一租户、同一 parent_id（含顶级 null）内检查重名，包含已停用区域。原名已占用时从（2）开始，按现存最大序号递增，持久化实际名称。已有记录不自动改名或重排。并发写入发生序列化冲突时返回 409，重新核对后提交。

## 0.1.3 区域层级固定

- 业务 API 升级至 0.1.3。IAM 和数据库沿用 0.1.2，无需迁移或重算已有区域路径。
- 不支持移动单个区域或整棵子树。仅 `POST /api/v1/regions` 指定 `parent_id`，顶级传 `null`。创建后 `parent_id` 和服务端生成的 `path` 固定。
- `PATCH /api/v1/regions/{id}` 在 0.1.3 接受 `name`、`sort_order`、`status` 中至少一项，0.1.4 起启停独立。同级排序不改变层级。更新失败时不改写任何区域。
- 先升级客户端并重新生成请求类型，确认编辑时不发送 `parent_id` 或 `path`，再部署严格校验的服务端。旧客户端即使回传原上级也会收到 400，须刷新页面或升级后重试。

## 0.1.2 升级顺序

本版同步 IAM 和业务契约。IAM 沿用刷新入参的 43 位 URL 安全字符约束，签发、轮换和切换共用 RefreshToken。联签前验证底座签发格式，不截断或补齐旧令牌。无法刷新的旧会话需重新登录。

1. 先升级读取端，支持新通知场景、可空枚举、Action.canDefer 及交接预览。旧版待办缺少权限标志时隐藏延期操作。旧版无 version 的批量提交禁止执行，切换时重新预览。检查各租户标签配置与已启用数量，超过 20 时先人工调整。
2. 此目录为新库基线。已有库应单独迁移，先提交 Scene 枚举扩展，再加字段及约束。已有待办没有可核实自由词时使用空数组。历史巡查先从可信提交记录回填原提交人和原始方式，不能从现负责人或 AI 结果推断。缺证据则暂停迁移，核实后再启用非空约束、不可变触发器及新版写入。
3. 服务端与调用方协调切换后再启用新通知、巡查重试、交接提交及新阈值。回归脚本见 [test_contracts.py](test_contracts.py)。

## 登录、切换及鉴权

1. 使用 IAM 选定的租户。业务 /me 允许空角色及空门店，仍需逐操作核验业务权限。Web 采用授权码、一次性 state、nonce、PKCE S256 和服务端 ID Token 核验。两端查询本人候选后以 Bearer 换取目标租户独立会话。
2. 通过远程 JWKS 校验 RS256、kid、iss、jti、iat、exp、可选 nbf、唯一产品数组 aud、sub、tenant_id、sid、登记 client_id 和 WEB / WECHAT_MINI。按下表执行独立只读 MGET。

| 顺序 | Redis 键，花括号表示替换参数 | 校验 |
| --- | --- | --- |
| 1 | iam:account:ver:{sub} | version = account_token_version |
| 2 | iam:tenant:{tenant_id} | version = tenant_version |
| 3 | iam:membership:{sub}:{tenant_id} | version = membership_version |
| 4 | iam:entitlement:{tenant_id}:{productCode} | version = entitlement_version，startsAt 已到，expiresAt 显式 null 或未来秒值 |
| 5 | iam:session:state:{sid} | idleExpiresAt 与 absoluteExpiresAt 均晚于当前 epoch 秒 |

版本均为正安全整数。先拒绝可见 BLOCKED（503），再拒绝 REVOKED（401）。缺失、损坏或 Redis 故障经内网 mTLS 合并在途回源，不透传用户 AT，各自重验全部状态。仅明确的 404 AUTH_CONTEXT_NOT_FOUND 按撤销返回 401。订阅不可用返回 403。双故障或回源不完整返回 503，业务错误码 50003，details.reason 为 AUTH_STATE_UNAVAILABLE。回源连接与读取预算、Outbox 撤销传播窗口待底座确认，不承诺未实测的时延。

## 业务与持久化规则

- 字典修订 plan-v2 与评测同步。新租户的 A 轨「下架品余量」由 PRODUCT 移至 LOSS，接口版本不变。已有租户需单独核查自定义标签和历史引用，不能通过重跑种子迁移。
- v0.1 的 AI 成功结果由用户手动编辑、补充或剔除，不提供重新生成。失败重试保留。巡查确认已有对应契约，备忘卡目前仅有手动补卡，编辑和剔除接口仍待补齐。补充提示词重新拆卡列为 v0.2 候选，详见[拆卡粒度与用户确认](../poc/retail-voice-eval/README.md#拆卡粒度与用户确认)。

- 仅从已校验身份建立 RequestContext，缺租户禁止操作。所有操作含租户范围，缓存前缀 t:{tenantId}:。账号引用存 global_account_id，姓名快照由服务端写入。跨表外键带 tenant_id。多态 scope_id、biz_id、source_id 由服务在同租户事务中按类型核验，MANUAL 来源可为空，MEMO 和 INSPECTION 指对应卡片。标签须与大类、轨道相符，锁定大类后校验启用上限。停用标签仍可查历史。
- JSON 时间带时区，业务日按 Asia/Shanghai。分页游标不透明。图片入参只接受本租户指定业务前缀下的 object_key，单张不超过 5 MiB，私有读链接有效 15 至 30 分钟。原始音频不落库。ASR WebSocket、微信异步回调及 Worker 内部队列不属于客户端 HTTP API。
- 两条工作流分别按租户和 client_msg_id 去重，相同内容重放返回原记录（已移交巡查按 0.1.14 处理），内容冲突返回 409。记事按卡片裁剪，交接按交班读权，其他备忘限本人，剩余按本人及门店管理卡读权投影。非作者不返完整原文和原图。
- 巡查仅空方式允许回填，无法判断取 REMOTE。确认事务先按租户、ID、当前负责人、PENDING_CONFIRM 更新并检查影响行数，失败回滚。剔除卡不派单，归档卡只确认，生单复制标签和证据，行动计划缺复盘日拒绝确认。日期默认当地 23:59:59，下班前取 21:00。
- 整改 TODO 提交照片和说明进入 IN_PROGRESS_OR_VERIFY，复核通过 DONE、打回 TODO。自留及记事转整改同样适用，详见 0.1.15。单条转派状态以[最新契约](#单条转派执行人)为准。延期仅当前有门店访问权的复核人，排除 SOP，保留原截止时间并累计次数。复盘下一轮独立新建，筹备提交后待复核或由复核人直接销项，详见 0.1.17。超期只对未闭环且已过当前期限实时计算。通知策略见审核台账。
- A 轨按计划逐项清单与评测字典取 23 个普通项和 7 个兜底项，与现行计划一致。B 轨 30 个普通项和 6 个兜底项。新租户合计 13 类、66 项。初始化按轨道和编码、分类和名称去重，不覆盖已有配置。租户改名后勿用 Seed 做同步，避免重新插入旧名。

### 巡查提交与重试

- 首次提交按认证身份写入 submitted_by_membership_id，submitted_inspect_mode 与 inspect_mode 同时写入请求值（包括 null）。仅后者可由 AI 回填。原始图片按顺序存 object_key，省略按空数组处理。重放先校验当前权限及原提交人，再逐项比较门店、原文、图片和原始方式。禁止因同键读取他人数据。并发插入遇唯一冲突后重新读取并执行相同检查。交接只改变当前负责人及对应姓名快照。
- POST /api/v1/inspections/{id}/retry 仅允许当前负责且具备该店重试权限的成员对 FAILED 原单操作。事务中按租户、门店、负责人和状态条件更新为 PROCESSING，清空错误，递增 ai_retry_count 并刷新 updated_at。未命中则拒绝，状态冲突返回 409。提交后按租户、巡查 ID 和本次计数去重投递，投递失败由 Watchdog 回收。Worker 和 Watchdog 均须核对本次计数和 PROCESSING 状态，迟到结果丢弃。成功建卡和状态推进在同一事务完成，失败不留部分卡片。重试不改原始输入。

### 巡查交接后的确认

- 确认、编辑及派单复验当前负责人、门店范围和操作权限。按接任路径访问时，必须有对应任职、本店、本单的交接记录。原提交人仅用于溯源和重放校验。
- 确认按卡复验实际人选和职责。指定人失效时整批回滚，保留 PENDING_CONFIRM，改选后重新确认。条件更新后以 NOWAIT 获取门店锁，锁冲突回滚并返回 409，提交后才通知。

### 交接与任务权限

- GET /api/v1/transfers 仅允许已选中具备 handover.preview 及相应范围的 Web 角色的操作人。服务端短期保存不可猜测的预览版本，绑定租户、管理员、原人员、有效门店、职责、完整 ID 集合及每项归属和状态版本。POST 必须带回相同 version、kind 和完整 ids，接收人按[交接规则](../work-handover.md)复验，排除原人员。页面接口使用同一校验流程。预览过期、已使用或集合变化返回 409，禁止按提交时的新归属重新解释预览。
- 在同一事务内锁定门店并重查全部未结事项，复验权限、资格和版本。所有影响集合的写入使用同一门店锁，逐项条件更新并核对行数，任何冲突整批回滚。交接与审计同事务，数据库触发器在每次更新时递增事项 revision，服务端参与版本比较，禁止将 BigInt 直接放入 JSON 响应。小程序单条转派按[最新契约](#单条转派执行人)执行，原因必填，禁止更改复核人。
- Action.canDefer 按请求人计算，仅当前有权访问门店的复核人可延期未闭环的非 SOP 任务。提交时复验。复盘新建下一轮按请求保存 free_keywords，卡片派单复制当前自由词数组。按任务回读，禁止用分类聚合替代。
- 日常交接卡指定接收人时，在同租户同店复验在职资格，写入 HANDOVER_ASSIGNED 站内提醒，关联 MEMO_CARD。微信白名单不变。标签上限含系统「其他」，每类最多 20 个。调整阈值与启用标签按租户规则、分类顺序加锁，若下调后已有类别超限则拒绝。

### 备忘卡与巡查卡的 AI 首次生成快照

自业务契约 0.1.1 起复用 `memo_cards.extracted_entities` 和 `inspection_cards.extracted_entities`。两者仍为非空 JSONB，默认值为 `{}`。快照字段本身无需迁移。

- AI 首次成功生成并通过校验时，服务端在创建卡片的同一事务内，将该卡完整的结构化结果写入 `extracted_entities`。保留当时的分类、标签、摘要、风险、关键词及适用的待办建议、责任人、期限、评价对象等。每张卡只保存自身结果，不含其他卡片、整段原文、提示词或推理过程。
- **首次写入后不覆盖。** 服务端只在首次建卡时赋值。用户编辑、确认、剔除、转待办、任务重试和重复投递均不得更新、清空或重建已有卡片的快照。用户修改只写当前业务字段及关联表，展示和派单使用当前值。
- 手动新增的卡片使用 `{}`。历史空值 `{}` 表示没有可用快照，不用当前业务值回填。客户端只读，不允许在新增或编辑请求中传入该字段。读取沿用所属卡片的租户、角色与可见范围限制。
- 验收时核对同次生成的两张卡各自保存独立结果。修改其中一张的分类、标签及摘要，再确认或重放任务，两份快照应保持原值。手动新增并编辑的卡片应始终为 `{}`。

## 验证与变更

在仓库根目录使用 server 已安装的 Prisma 6。DATABASE_URL 只指向可丢弃的空白测试库。test.sql 内部会执行隔离夹具，需按[空库说明](../../server/prisma/README.md)预置不可登录的 store_seed_owner 和受限运行账号 rbac_runtime。K 组与空库验证分开执行，记录已有指纹和跨仓差异。

```sh
set -e
shasum -a 256 -c docs/contracts/SHA256SUMS
uv run --with openapi-spec-validator python -m openapi_spec_validator docs/contracts/base-platform.yaml docs/contracts/openapi.yaml
uv run --with openapi-spec-validator python -m unittest discover -s docs/contracts
server/node_modules/.bin/prisma validate --schema docs/contracts/schema.prisma
ddl=$(mktemp)
server/node_modules/.bin/prisma migrate diff --from-empty --to-schema-datamodel docs/contracts/schema.prisma --script > "$ddl"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$ddl" -f docs/contracts/constraints.sql -f docs/contracts/test.sql
```

M3-S02 已接入[固定版本初始化](../../server/prisma/README.md)，seed.sql 仅接受租户标识。变更时同步版本、兼容性说明、测试和 SHA256SUMS。删除字段、收窄枚举、调整认证流程或唯一键需先协调消费者及迁移顺序。

## 公共底座 V2 · M4-01 隔离环境

[冻结版本](../../../iam-center/docs/platform-v2/03-contract.md)为 `3.0.0-draft.4`。[消费子集与锁](../../server/test/platform-v2/consumer/)由 M0 生成，内网 12 项、本人 5 项和发布 1 项独立核对。发布证书不进入巡店运行时。[严格类型](../../server/src/infra/base-platform/platform-v2.ts)按操作 ID 复用同一组正反例。两仓并排，在巡店根目录执行 `python3 -B -m unittest discover -s docs/contracts` 同时校验两个版本。不要为消除差异重写版本锁。

从 server 目录执行 `npm run prisma:generate`、`npm test -- --runInBand test/platform-v2/contract.spec.ts test/iam-internal.spec.ts` 和 `bash test/platform-v2/run-db.sh`。最后一项启动一次性 PostgreSQL 16，先应用空库基线，再执行 [V2 安装脚本](../../server/prisma/platform-v2/install.sql)。旧库、旧 Prisma 客户端的 Store 和 RoleSession 模型不能指向 V2 库。安装脚本只用于新建的 `store_v2_*` 库，建库角色与业务角色 `rbac_runtime`、同步角色 `store_directory_sync` 分离。业务账号对目录仅有 SELECT。不会向旧环境安装或写入数据。

隔离同步进程单独配置 `DIRECTORY_DATABASE_URL`、`IAM_DIRECTORY_URL`（HTTPS 内网源）、`IAM_DIRECTORY_CERT`、`IAM_DIRECTORY_KEY` 和可选 `IAM_DIRECTORY_CA`（证书文件路径）。构建后用 `node dist/sync-directory.js "$TENANT_ID"` 同步一个租户。首次省略起点，后续以本地已提交版本为起点，翻页锁定目录版本。失败不提交部分页面，下次重新从已提交版本开始。祖先调区或停用会重算有效状态，单店更名或补录日期仅更新增量行。仅由专用同步进程持有目录凭据。

## 公共底座 V2 · M4-02 本人入口

在上述隔离空库安装脚本之后执行 [context.sql](../../server/prisma/platform-v2/context.sql)。保留会话最近一次切换键和摘要，同事务写入有时限的切换回执与审计。运行 `npm test -- --runInBand platform-v2` 和 `bash test/platform-v2/run-db.sh` 校验契约、身份状态、同版本范围 SQL、本人路由和切换并发。

构建后用 `node dist/main-v2.js` 在回环地址启动。部署目录需包含 [V2 发布清单](../../server/prisma/platform-v2-catalog.json)。仅用独立联调登记，显式注入环境变量，入口不读取 .env。使用 `API_PREFIX=api/v2`、`BASE_PLATFORM_MODE=http`、独立业务 `DATABASE_URL` 和 `store_v2:` 开头的 `REDIS_KEY_PREFIX`。配置 IAM 的发行者、JWKS、产品编码及对应 UUID（`IAM_PRODUCT_ID`）、只读鉴权缓存、内网成员服务的 HTTPS 地址和证书、两端独立客户端、BFF 同源地址与密钥。登记回调路径为 `/api/v2/bff/callback`，不可配置外部 `BFF_ME_URL`。业务缓存和 IAM 只读缓存分开，后者不可用时单次权威回源。

Web 从 `GET /api/v2/bff/session` 恢复本人资料与 CSRF 头，使用独立 HttpOnly Cookie。小程序持原有认证流程取得的访问令牌读取 `GET /api/v2/me`。两端后续本人子路由均携带 `X-Session-Ref` 与 `X-Context-Version`，切换还须携带 `Idempotency-Key`。本入口不挂载旧路由或后台任务。

## 巡店 V2 业务增量 1.0.0 · 门店报损角标

2027-01-02 冻结 [独立 OpenAPI](store-v2/loss-alerts.yaml)、[正反例](store-v2/loss-alerts.json)和[指纹](store-v2/SHA256SUMS)。小程序在本人视角就绪后，按首页或选店页当次用途调用 `POST /api/v2/stores/loss-alerts/batch`，最多一页 100 店。返回达到阈值的有权门店 ID，空结果撤下本页角标。请求上下文或页面改变后丢弃迟到结果。该查询只读，站内通知继续按原规则单独去重。公共底座版本、旧巡店业务契约及其指纹不变。在巡店根目录执行 `shasum -a 256 -c docs/contracts/store-v2/SHA256SUMS` 和 `python3 -B -m unittest discover -s docs/contracts`。

### V2 未结工作与交接人员

2027-01-02 冻结巡店 [工作交接 1.0.0](store-v2/work-members.yaml)、[同名任职样例](store-v2/work-members.json)和[指纹](store-v2/work-members.sha256)。V2 首页和交接页统一使用 `GET /api/v2/work/members`，取代旧版 S5 的人员列表及无绑定提醒。按可见的完整未结职责列出原任职和门店，首页分别汇总执行、复核、待确认巡查。预览与提交保留原业务路径和数据结构，按 OPEN 交接。旧环境与 IAM 公共契约均不变。根目录执行 `shasum -a 256 -c docs/contracts/store-v2/work-members.sha256` 和 `python3 -B -m unittest discover -s docs/contracts`。
