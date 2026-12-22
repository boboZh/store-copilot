# Store Copilot · M0 契约基线 0.1.3

2026-12-22 项目内冻结。以本目录作为联调输入，未部署业务接口或修改运行库。IAM 以当前小程序、仓库登录契约和 IAM POC 为准，尚未获得底座 V1 联签。微信进度见[审核台账](../wechat-review.md)。

| 文件 | 使用方式 |
| --- | --- |
| [base-platform.yaml](base-platform.yaml) | IAM 服务根地址，6 个操作，独立响应格式 |
| [openapi.yaml](openapi.yaml) | 业务服务根地址，58 个操作，路径含 /api/v1。未在计划中命名的路径、字段及 HTTP 200 成功码为项目约定 |
| [schema.prisma](schema.prisma) | PostgreSQL 数据模型，16 张核心表、租户规则及现有审计表。M1 合入 server 前对已部署库先做增量 diff |
| [constraints.sql](constraints.sql) | 随初始迁移执行一次，包含部分唯一索引、检查约束和不可变字段触发器 |
| [seed.sql](seed.sql) | 按租户初始化字典和阈值，不创建虚构员工、组织或凭证 |
| [test.sql](test.sql) | 仅用于空白临时库，含两租户样本和反例测试 |

## 0.1.3 区域层级固定

- 业务 API 升级至 0.1.3。IAM 和数据库沿用 0.1.2，无需迁移或重算已有区域路径。
- 不支持移动单个区域或整棵子树。仅 `POST /api/v1/regions` 指定 `parent_id`，顶级传 `null`。创建后 `parent_id` 和服务端生成的 `path` 固定。
- `PATCH /api/v1/regions/{id}` 仅接受 `name`、`sort_order`、`status` 中至少一项。同级排序不改变层级。更新失败时不改写任何区域。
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

- GET /api/v1/transfers 仅允许企业管理员。服务端短期保存不可猜测的预览版本，绑定租户、管理员、原人员、有效门店、职责、完整 ID 集合及每项归属和状态版本。POST 必须带回相同 version、kind 和完整 ids，接收人按[交接规则](../work-handover.md)复验，排除原人员。页面接口使用同一校验流程。预览过期、已使用或集合变化返回 409，禁止按提交时的新归属重新解释预览。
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
