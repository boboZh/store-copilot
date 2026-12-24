# Store Copilot · M0 契约基线 0.1.8

2026-12-24 项目内冻结。以本目录作为联调输入，未部署业务接口或修改运行库。IAM 以当前小程序、仓库登录契约和 IAM POC 为准，尚未获得底座 V1 联签。微信进度见[审核台账](../wechat-review.md)。

| 文件 | 使用方式 |
| --- | --- |
| [base-platform.yaml](base-platform.yaml) | IAM 服务根地址，6 个操作，独立响应格式 |
| [openapi.yaml](openapi.yaml) | 业务服务根地址，60 个操作，路径含 /api/v1。未在计划中命名的路径、字段及 HTTP 200 成功码为项目约定 |
| [schema.prisma](schema.prisma) | PostgreSQL 数据模型，16 张核心表、租户规则及现有审计表。M1 合入 server 前对已部署库先做增量 diff |
| [constraints.sql](constraints.sql) | 随初始迁移执行一次，包含部分唯一索引、检查约束和不可变字段触发器 |
| [seed.sql](seed.sql) | 按租户初始化字典和阈值，不创建虚构员工、组织或凭证 |
| [test.sql](test.sql) | 仅用于空白临时库，含两租户样本和反例测试 |

## 0.1.8 AI 路由与批次时限（M2-S05）

- 2026-12-24 确认 OQ-05 和 OQ-09 的 AI 部分。两轨首次受理或手动重试开启新批，前端从本次受理起最多连续等待 60 秒，届时仍处理中则结束悬浮等待，提示稍后查看。不得据此判失败、重新提交或自动开启新批。接口状态枚举不变。
- 数据库 ai_batch_started_at 从本批创建起计，含排队共 180 秒。ai_execution_started_at 从首次领取起计，含接管和自动重试共 120 秒。取较早截止点，到点禁止新调用及迟到结果入库。updated_at 只衡量最近进展。故障或扫描间隔可延迟 FAILED 落库，不能延长有效期。
- ai_retry_count 仍为手动重试批号。仅 FAILED 手动重试递增一次，同事务重置批次起点、执行起点、ai_attempt_count 和错误。每批调用前持久化轮次，含首次最多两轮，每轮主备各一次，接管或补投不重置预算。每次请求含读响应最多 10 秒，受剩余时间约束。配置错误可切备，不计健康失败。无可用通道或仅配置错误不空转。
- 相同服务商、模型、凭证的通道在业务 Redis 共享熔断。429、5xx、超时、网络异常、截断、空响应、结构校验失败立即切备并计错。正常业务兜底不计错。最近 60 秒至少 10 次且错误率 ≥ 50%，或连续 5 次失败，熔断 300 秒。恢复时仅放行一个并发探测，连续 3 次成功关闭，探测健康失败重新熔断。每次调用记录服务商、模型、耗时、用量和解析结果，不记录凭证及业务文本。
- BullMQ 锁 30 秒并自动续租和接管。Watchdog 每分钟按租户检查 A 轨 PENDING、B 轨 PROCESSING 中 updated_at 超过 60 秒的记录，另查到期记录。未到期且仍有有效任务时保留，确认任务丢失且有预算则同批去重补投。队列不可达不判丢失。到期或耗尽且无有效执行者则条件置 FAILED，保留原文和图片。写回须核对租户、轨道、原单、批号、轮次和状态，成功与建卡同事务。

## 0.1.7 本人督导管辖范围

- `GET /api/v1/me` 成功响应的 data 增加必填 `supervised_store_ids: UUID[]`。由服务端在同一权限快照内计算，返回区域展开及直辖去重后的有效门店 ID，无管辖时返回空数组。该集合始终为 stores 的子集。
- roles 保留真实在职绑定。非督导角色按 store_id 确定任职门店，督导绑定的 store_id 不授予管辖权。stores 仍为任职和管辖门店的并集，同店可兼任。督导视角下两轨选店均限管辖集合，业务写入仍须服务端独立复验。
- 先升级严格校验响应的旧读取端以容许新增字段，再部署服务端，最后上线依赖新字段的小程序。字段缺失时不能从角色绑定推断管辖范围。IAM、BFF 会话响应、数据库及种子不变。

## 0.1.6 管理授权与退出

- 仅已验证的指定 WEB 客户端可使用管理授权。组织和人员管理、工作交接分别按租户和账号授予，各自无需五类门店角色。/me 只返回实际业务角色与门店，不为管理员补造门店。交接仅开放人员、门店、职责、数量、事项标识、候选人与必要的预览和提交操作，不授权浏览门店业务详情。小程序及普通门店访问仍校验有效角色和范围。标签与规则权限条件不变。
- GET /api/v1/bff/session 成功响应头 `X-CSRF-Token` 与当前本站会话绑定。管理端仅内存保存，Cookie 写请求须带同名头并通过 Origin 校验，包括退出与切换租户。已登录的写请求缺失或不匹配返回 403，令牌不匹配时 `details.reason=CSRF_MISMATCH`，页面重载且不重放。登录、换租户后重新获取。Bearer 不受影响。
- 同源 `POST /api/v1/bff/logout` 由 BFF 使用服务端保存的当前会话 AT，以 Bearer 鉴权、空请求体调用 IAM `POST /api/auth/logout`。只有 204 确认撤销。AT 已过期或收到 401 TOKEN_EXPIRED 时，仅允许用原会话 RT 合并刷新一次。其他错误不重试，不使用新登录的凭据补偿，不调用全局退出。
- BFF 随后清理本站 Redis 会话和 Cookie。IAM 不可用或清理失败时仍清 Cookie 并记录警告。本站 200 响应的 `data.revoked` 仅在当前 sid 撤销与本地会话删除均确认时为 true。未确认时 `data.portal_logout_url` 为 null，仅提示本站退出，不能宣称远端撤销。浏览器未收到确认时允许重试或刷新。
- 正常退出的 `data.portal_logout_url` 从 `${IAM_ISSUER}/logout` 派生，不带查询参数或片段。仅发起页顶层导航，其他页返回本站登录页。Portal 自行获取其 CSRF Token，用户点击确认后清除当前 SSO，停留退出完成页。本站 CSRF 与 Portal 相互独立。不传 `prompt=login`，不依赖退出回跳。Portal 确认前统一登录仍可能有效。

## 0.1.5 督导管辖

- 督导管辖记录的成员、对象类型、对象 ID 固定。保留 `GET /api/v1/supervisor-scopes`、同路径 POST 和 `DELETE /api/v1/supervisor-scopes/{id}`，移除 PATCH。调用方先切换到增删流程再升级服务端。调整本人管辖时先新增，新增失败停止，全部新增成功后再解除原范围。多个请求独立提交，部分失败重新加载核对。目标区域为空或无有效门店时，新增成功不代表取得门店业务访问资格。

## 0.1.4 管理端身份与组织变更

### 管理端身份同步

同浏览器同用户配置的管理端同源标签页共享 Cookie。以服务端会话为准，页面启动后固定自己的账号与租户。身份事件只携带事件名和随机版本，不携带身份数据、令牌或表单。

| 事件 | 触发与处理 |
| --- | --- |
| `login`、`account` | SSO 成功回跳 `/#sso-success`，消费并移除片段一次。通过重新登录换号也走 login。其余旧页整页进入首页重取权限。 |
| `tenant`、`role` | 租户或当前实际授权角色切换成功后，发起页和其他页整页进入首页。PC 暂无独立切换角色接口。 |
| `logout`、`expired` | 收到退出成功响应或已登录页面收到会话失效的 401，旧页失效，正常退出的发起页按 0.1.6 进入 Portal，其余页进入登录页。匿名首次加载不广播。 |
| 退出请求失败，无事件 | 断网、超时或未收到成功响应时保留页面，提示重试或刷新，不阻止重新读取会话。响应丢失时服务端可能已经处理，刷新以实际会话为准。 |
| 无事件 | 会话恢复、静默续期、仅改变展示筛选、编辑他人绑定、切换失败且身份未变、普通 403 或业务冲突。 |

使用 BroadcastChannel 通知并写入 localStorage 版本。其他页监听 storage，页面恢复、回到前台及请求前比对版本。失效后阻止继续请求，丢弃旧表单，禁止自动重发。收到通知不再次广播。

组织、人员、工作交接、标签和规则的 Cookie 请求必须同时携带页面加载时的 `X-Expected-Tenant-Id`、`X-Expected-User-Id`。缺失或不匹配返回 409，`details.reason` 分别为 `TENANT_MISMATCH`、`SESSION_CHANGED`。仅刷新冲突页，不覆盖会话。请求头不能指定身份或授予权限。BFF 会话管理和 Bearer 鉴权不要求这两个头。

### 组织变更

- 普通 PATCH 允许提交完整资料，服务端按最后成功提交覆盖所传普通字段。区域可写 name、sort_order，门店可写 name、store_code、lifecycle_stage。均忽略 status，门店另忽略 id、region_id，路径 ID 决定目标。没有普通字段时返回 400。新增时仍需明确初始状态和归属。
- 启停单独调用 `PATCH /api/v1/regions/{id}/status` 或 `PATCH /api/v1/stores/{id}/status`，只传 status。调区调用 `PATCH /api/v1/stores/{id}/region`，只传 region_id。均拒绝额外字段。前后端同步升级，旧客户端在普通编辑中提交的启停或调区不会生效。

- 管理员搜索在职成员，选择门店和角色，POST 新增绑定。服务端按租户复核成员、姓名、门店和店长唯一性。相同成员、门店、角色的绑定已停用时，按其原 ID 重新启用。PATCH 只接受 status，改成员、门店或角色返回 400。工作交接需单独办理。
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

1. 小程序请求 IAM 时只使用一个 /api 前缀。新 wx.login code 调 login，未绑定时先说明用途，用户同意后取 phone_code 和另一个全新登录 code 调 bind。拒绝即停止。两个请求均不带旧 AT。禁止客户端传手机号、微信标识、账号或密钥，响应 no-store。不得记录令牌和一次性凭证。
2. IAM 校验绑定、在职成员及产品订阅。单租户直进，多租户返回非空候选，绑定已持久化。选择后用新 code 和 tenant_id 再调 login。仅 SUCCESS 保存 AT/RT。未登记或无权提示联系管理员。业务端再查 /me 和每次请求的有效门店或管辖范围，无绑定拒绝业务访问。IAM 成员资格不授予门店权限。
3. 小程序主动切换用新 code 和目标 tenant_id 重新登录，成功后原子替换身份并清空旧租户缓存、隔离草稿、重载角色。失败保留原上下文。刷新串行执行，返回无 status 的令牌对。Web 使用授权码、PKCE S256 和 BFF，机密客户端 Basic 切换仅在后端进行。底座 V1 若启用自动选租户、tenant_fallback 或不同 client_type，先升级契约再切换。
4. 通过远程 JWKS 校验 RS256 签名，并核对 iss、exp、aud 包含配置产品、sub（global_account_id）、tenant_id、sid、client_id、client_type（WEB/WX_MINI）。按下表只读 MGET 一次。非 ACTIVE、版本不等、到期即拒绝，明确拒绝优先于其他键缺失。

| 顺序 | Redis 键，花括号表示替换参数 | 校验 |
| --- | --- | --- |
| 1 | iam:account:ver:{sub} | version = account_token_version |
| 2 | iam:tenant:{tenant_id} | version = tenant_version |
| 3 | iam:membership:{sub}:{tenant_id} | version = membership_version |
| 4 | iam:entitlement:{tenant_id}:{productCode} | version = entitlement_version，expiresAt 显式 null 或未来秒值 |
| 5 | iam:session:state:{sid} | idleExpiresAt 与 absoluteExpiresAt 均晚于当前 epoch 秒 |

版本均为正整数。缺失、损坏或 Redis 故障经内部令牌请求 auth-state，不透传用户 AT，重新校验全部状态。404 或撤销返回 401。双故障或回源不完整返回 503，业务错误码 50003，details.reason 为 AUTH_STATE_UNAVAILABLE。回源连接与读取预算、Outbox 撤销传播窗口待底座确认，不承诺未实测的时延。

## 业务与持久化规则

- 字典修订 plan-v2 与评测同步。新租户的 A 轨「下架品余量」由 PRODUCT 移至 LOSS，接口版本不变。已有租户需单独核查自定义标签和历史引用，不能通过重跑种子迁移。
- v0.1 的 AI 成功结果由用户手动编辑、补充或剔除，不提供重新生成。失败重试保留。巡查确认已有对应契约，备忘卡目前仅有手动补卡，编辑和剔除接口仍待补齐。补充提示词重新拆卡列为 v0.2 候选，详见[拆卡粒度与用户确认](../poc/retail-voice-eval/README.md#拆卡粒度与用户确认)。

- 仅从已校验身份建立 RequestContext，缺租户禁止操作。所有操作含租户范围，缓存前缀 t:{tenantId}:。账号引用存 global_account_id，姓名快照由服务端写入。跨表外键带 tenant_id。多态 scope_id、biz_id、source_id 由服务在同租户事务中按类型核验，MANUAL 来源可为空，MEMO 和 INSPECTION 指对应卡片。标签须与大类、轨道相符，锁定大类后校验启用上限。停用标签仍可查历史。
- JSON 时间带时区，业务日按 Asia/Shanghai。分页游标不透明。图片入参只接受本租户指定业务前缀下的 object_key，单张不超过 5 MiB，私有读链接有效 15 至 30 分钟。原始音频不落库。ASR WebSocket、微信异步回调及 Worker 内部队列不属于客户端 HTTP API。
- 两条工作流分别按租户和 client_msg_id 去重，相同内容重放返回原记录，内容冲突返回 409。记事按卡片裁剪，交接限当前店员，其他备忘限本人，剩余限本人、在职店长及管辖督导。非作者不返完整原文和原图。
- 巡查仅空方式允许回填，无法判断取 REMOTE。确认事务先按租户、ID、当前负责人、PENDING_CONFIRM 更新并检查影响行数，失败回滚。剔除卡不派单，归档卡只确认，生单复制标签和证据，行动计划缺复盘日拒绝确认。日期默认当地 23:59:59，下班前取 21:00。
- 整改 TODO 提交照片和说明进入 IN_PROGRESS_OR_VERIFY，复核通过 DONE、打回 TODO。自留和门店自建可直接完成。未闭环才可改派。延期仅创建人或复核人，排除 SOP，保留原截止时间并累计次数。复盘下一轮独立新建。超期只对未闭环且已过当前期限实时计算。通知策略见审核台账。
- A 轨按计划逐项清单与评测字典取 23 个普通项和 7 个兜底项，计划标题写 24 项，未补造标签。B 轨 30 个普通项和 6 个兜底项。新租户合计 13 类、66 项。初始化按轨道和编码、分类和名称去重，不覆盖已有配置。租户改名后勿用 Seed 做同步，避免重新插入旧名。

### 巡查提交与重试

- 首次提交按认证身份写入 submitted_by_user_id，submitted_inspect_mode 与 inspect_mode 同时写入请求值（包括 null）。仅后者可由 AI 回填。原始图片按顺序存 object_key，省略按空数组处理。重放先校验当前权限及原提交人，再逐项比较门店、原文、图片和原始方式。禁止因同键读取他人数据。并发插入遇唯一冲突后重新读取并执行相同检查。交接只改变当前负责人及对应姓名快照。
- POST /api/v1/inspections/{id}/retry 仅允许当前负责且仍管辖该店的督导对 FAILED 原单操作。事务中按租户、门店、负责人和状态条件更新为 PROCESSING，清空错误，递增 ai_retry_count 并刷新 updated_at。未命中则拒绝，状态冲突返回 409。提交后按租户、巡查 ID 和本次计数去重投递，投递失败由 Watchdog 回收。Worker 和 Watchdog 均须核对本次计数和 PROCESSING 状态，迟到结果丢弃。成功建卡和状态推进在同一事务完成，失败不留部分卡片。重试不改原始输入。

### 巡查交接后的确认

- 确认、编辑及派单都要复验当前负责人和门店权限。交接后由仍有管辖权的接任督导或仍在本店任职的接任执行总监办理。原提交人字段只用于溯源和重放校验，不能授予操作或接单资格。
- 对每张有效生单卡，明确指定的执行人须仍有本店接单资格。未指定时优先取本店在职店长。无店长时，未交接的巡查由仍有管辖权的发起督导自留；已交接的巡查由仍有管辖权的当前负责督导自留。仅有执行总监身份不能自动接单。新待办由当前合格负责人复核。
- 指定人失效或找不到合格兜底人时，整批回滚并返回 409，保留 PENDING_CONFIRM。通过卡片 PATCH 选择有效人员后重新确认。事务首句条件更新后以 NOWAIT 获取下文规定的门店锁，锁冲突即回滚返回 409，避免与先锁门店的交接事务互相等待。锁内重查人员资格及卡片，提交后才通知。
- 验收用例：无店长，甲发起后解绑，乙接任。无指定人时，若乙是管辖督导则执行人和复核人均为乙；若乙仅为执行总监则确认失败且不产生待办或通知。卡片仍指定甲时同样拒绝。甲的迟到确认请求不得改变乙名下的巡查。

### 交接与任务权限

- GET /api/v1/transfers 仅允许已授予交接权限的企业管理员。服务端短期保存不可猜测的预览版本，绑定租户、管理员、原人员、有效门店、职责、完整 ID 集合及每项归属和状态版本。POST 必须带回相同 version、kind 和完整 ids，接收人按[交接规则](../work-handover.md)复验，排除原人员。页面接口使用同一校验流程。预览过期、已使用或集合变化返回 409，禁止按提交时的新归属重新解释预览。
- 在同一事务内锁定门店并重查全部未结事项，复验权限、资格和版本。所有影响集合的写入使用同一门店锁，逐项条件更新并核对行数，任何冲突整批回滚。交接与审计同事务，数据库触发器在每次更新时递增事项 revision，服务端参与版本比较，禁止将 BigInt 直接放入 JSON 响应。小程序单条转派限仍有管辖权的当前复核人，原因必填，禁止更改复核人。
- Action.canDefer 按请求人计算，仅当前有权访问门店的创建人或复核人可延期未闭环的非 SOP 任务。提交时复验。手动创建按请求保存 free_keywords，卡片派单复制当前自由词数组。按任务回读，禁止用分类聚合替代。
- 日常交接卡指定接收人时，在同租户同店复验在职资格，写入 HANDOVER_ASSIGNED 站内提醒，关联 MEMO_CARD。微信白名单不变。标签上限含系统「其他」，每类最多 20 个。调整阈值与启用标签按租户规则、分类顺序加锁，若下调后已有类别超限则拒绝。

### 备忘卡与巡查卡的 AI 首次生成快照

自业务契约 0.1.1 起复用 `memo_cards.extracted_entities` 和 `inspection_cards.extracted_entities`。两者仍为非空 JSONB，默认值为 `{}`。快照字段本身无需迁移。

- AI 首次成功生成并通过校验时，服务端在创建卡片的同一事务内，将该卡完整的结构化结果写入 `extracted_entities`。保留当时的分类、标签、摘要、风险、关键词及适用的待办建议、责任人、期限、评价对象等。每张卡只保存自身结果，不含其他卡片、整段原文、提示词或推理过程。
- **首次写入后不覆盖。** 服务端只在首次建卡时赋值。用户编辑、确认、剔除、转待办、任务重试和重复投递均不得更新、清空或重建已有卡片的快照。用户修改只写当前业务字段及关联表，展示和派单使用当前值。
- 手动新增的卡片使用 `{}`。历史空值 `{}` 表示没有可用快照，不用当前业务值回填。客户端只读，不允许在新增或编辑请求中传入该字段。读取沿用所属卡片的租户、角色与可见范围限制。
- 验收时核对同次生成的两张卡各自保存独立结果。修改其中一张的分类、标签及摘要，再确认或重放任务，两份快照应保持原值。手动新增并编辑的卡片应始终为 `{}`。

## 验证与变更

在仓库根目录使用 server 已安装的 Prisma 6。DATABASE_URL 只指向可丢弃的空白测试库。test.sql 内部会执行 Seed，不在业务库运行。

```sh
set -e
shasum -a 256 -c docs/contracts/SHA256SUMS
uv run --with openapi-spec-validator python -m openapi_spec_validator docs/contracts/base-platform.yaml docs/contracts/openapi.yaml
uv run --with openapi-spec-validator python docs/contracts/test_contracts.py
server/node_modules/.bin/prisma validate --schema docs/contracts/schema.prisma
ddl=$(mktemp)
server/node_modules/.bin/prisma migrate diff --from-empty --to-schema-datamodel docs/contracts/schema.prisma --script > "$ddl"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$ddl" -f docs/contracts/constraints.sql -f docs/contracts/test.sql
```

完成迁移后单租户初始化使用 `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v tenant_id="$TENANT_ID" -f docs/contracts/seed.sql`。变更时同步版本、兼容性说明、测试和 SHA256SUMS。删除字段、收窄枚举、调整认证流程或唯一键需先协调消费者及迁移顺序。
