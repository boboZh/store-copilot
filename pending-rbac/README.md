# M3-S01 中间构建清单

[切换前清单](server-manifest.json)覆盖 server/src、server/test 和八段旧迁移。每项包含相对仓库根目录的原路径、原 SHA256 和直接本地依赖。测试文件另存 Jest 展开后的完整用例名，断言及夹具保留在原文件。清单共 162 项，含原测试 34 套 361 项。切换前 357 项通过，4 项 ai-health 因尚未注入专用 Redis 套接字跳过。

- 有 `restore` 的条目按 `pending-rbac/<path>` 原样保存，初始 113 份，含 78 份实现、27 套测试（316 项）和 8 份旧迁移。无该字段的是留在原路径的依赖快照，SHA256 反映切换前内容。隔离文件不能从生产代码或在编测试导入。
- 按 [08 开发计划](../docs/iam-store-rbac/08-development-plan.md) 的任务号核对原始哈希，将源码与对应测试一起迁回原路径。共用文件按首个需要它的任务拆分，保留其余用例与恢复记录。恢复后从待改清单核销，记录旧测试 ID 与新用例的对应关系。迁回 app-skeleton 时合并在编 health-skeleton 的探针和路由关闭断言。
- 旧迁移的 M9-S01 只表示最终核对和清理时间。它们只作建模依据，绝不能移回生效迁移目录或执行。包含切换前尚未提交的 IAM 档案迁移。M9-S01 清空待改目录，M9-S02 按测试 ID 核对原套件。

M3-S03 已核对原哈希，迁回并重写 `server/src/modules/permissions/store-access.service.ts`。该文件无独立旧测试套件，新覆盖见 `server/test/rbac-db-scope.spec.ts`。剩余 112 份，原 27 套待迁测试仍保留。

M4-S01 核对哈希并迁回 3 份实现、4 套测试。原 iam-internal 的 active-batch 改为按任职精确核验，原邀请建档事务用例保留在 iam-internal.spec-M4-S02。iam-state 的建档合并、远程档案两例保留在 iam-state.spec-M4-S03。其他测试按原文件与用例名对应。拆分项另存片段及哈希，原套件清单保留原 ID。

M4-S02 迁回 profile.service、me.controller。iam-internal 的同名建档事务用例迁入 rbac-db-profile，邀请 mTLS 路径和坏包断言保留在 iam-internal。会话接口注册待 S03。

M4-S03 迁回 BFF、企业切换、Web 身份、app-skeleton 与 bff 三套测试。health-skeleton 的探针和未接路由断言合入 app-skeleton，已注册的本人和 BFF 改验实际身份。iam-state 片段两例迁入 rbac-db-session，按新会话隔离核对合并与远程档案。BFF 轮换、旧 Cookie 竞争和失败回调按本次任职与 SWITCH_UNCONFIRMED 更新。仍待恢复 95 份，含 19 套 202 项原测试。

M4-S04 按 [Web 清单](admin-web-manifest.json)原样隔离 17 份文件，含 scope.test.mjs 两例。旧表单路由不注册，入口权限在 utils/entries.ts，恢复时替换对应未开放提示。organization.ts 按首个使用方 M5-S04 拆分，组织、普通交接部分分别按 M5-S05、M7-S01 恢复，禁用旧绑定和管辖接口。首页独立使用当前任职与读权。

M4-S05 按[小程序清单](miniapp-manifest.json)保存 41 份原文件，待迁 70 项测试。标有 `split` 的文件已有在编部分，只按用例名和职责合并，不能整份覆盖。共用页面、路由与测试从首个恢复任务开始拆分，记事和巡查分别在 M6-S03、M6-S04 恢复，任务在 M6-S05 恢复。业务语音、离线队列、通知分别在 M8-S03、M8-S04、M8-S05 核对。原 auth.test.cjs 中 App 自动同步队列的断言留给 M8-S04，在编 App 测试检查前台与重连时复验本人。恢复队列时将同分区受理回执接入进度，保留现有视角失效检查。

M5-S02 迁回 members.controller、members.service、organization/inputs 和 admin-access，原清单保留 10 个测试 ID。admin-access 的 4 项独立管理能力改验 Web 操作与端隔离，原范围快照 6 项由 admin-access 的直接/区域过滤、游标隔离及 rbac-db-scope 的单授权、停用与撤权断言覆盖。旧名单、跨角色并集和 Redis 正结果不再作为期望。授权读写、并发预分配及登录见 rbac-db-grants。组织输入由 M5-S03 接入。剩余 91 份，含 18 套 192 项原测试。

M5-S03 迁回 organization.controller、organization.service 和 organization-boundaries。19 个原用例中，身份、区域不可移树、表单与独立操作保留在原套件，同级命名移至 rbac-db-organization 实库回归。旧绑定身份、重复、并发改动由 admin-access 与 rbac-db-grants 的严格输入、CAS、重复分配覆盖，撤后再授采用新 ID，同店多名店长合法，不恢复旧禁用行或唯一店长假设。剩余 88 份，含 17 套 173 项原测试。

M5-S04 迁回人员路由、页面和 organization.ts，使用 S3 的成员、角色和授权。已拆出组织写操作与普通交接片段，后续分别在 M5-S05、M7-S01 合并，交接路由随 M7 恢复。旧绑定与固定角色不再注册。Web 待迁 16 份（含拆分片段）。

M5-S05 迁回 org 的 6 份界面、样式及逻辑文件、scope.test.mjs 和 organization.ts 的组织操作片段。原本人先增后删、他人先删后增两例改验单次整条授权替换的本人边界和逐行权限，实库并发见 rbac-db-grants。ScopeDialog 使用可见门店授权，移除固定督导与单店长限制。Web 待迁 8 份。

M5-S06 迁回 tags 的 4 个实现和 tenant-rules/rules，Web 迁回标签页面、对话框、路由与 API 共 6 份。旧 TagAdmin 改用租户级动作与受保护事务，未注册旧名单策略。新增 rbac-db-tags 与 Web tag-dict.test，探针套件核对 3 条已开放读取路径。服务端待迁 83 份（17 套 173 项原测试），Web 2 份，均为普通交接相关。

M6-S02 已核对 actions/responsibility 的原始哈希。实际责任快照及同角资格在原路径落地，原文件的转派、延期与日志逻辑保留原件标为 split，M6-S07 合并，禁止整份覆盖。无独立待迁测试，本卡新增 rbac-db-confirmations。

M6-S03 按清单核对后恢复 memos 及 memo-review、memo-concurrent-replay 共 11 项。历史转派顺序改为核对首次确认摘要，原人和权限、并发及证据断言同时落在 rbac-db-memos。填报字典、指定交班候选先移入 memos.controller，S04 不重复注册。小程序恢复记事列表、详情、转单和 report-detail、report-recovery 中记事部分，兼任角色断言改为当前角色权限。原混合测试、路由和首页继续标 split，巡查 S04、关联任务入口 S05、重试 M8-S02 合并；原 action.vue 暂留 S05。未迁的 AI、语音及离线、附件、风险通知和 SOP 由 M8 按各自任务接入。

M6-S04 恢复巡查服务、进度、列表、详情与编辑。原 inspection-claim、inspection-review 的 CAS、锁冲突、分类、日志和证据在原套件及 rbac-db-inspections 验证，固定岗位推断按 R6 替换为实际任职和双人选。report-detail 的巡查、report-recovery 的补卡/编辑/剔除和 report-progress 的撤权用例已合并。重试用例保留到 M8-S02，首页及路由继续拆分。M8-S05 将通知投递接入已保存的派单事件，避免重复写入。

M6-S05 恢复 action-page、action-reader、GET 路由和输入、小程序任务列表、首页入口与只读详情。原 actions.service 的列表和日志合入 ActionReader，原 memos.controller 的任务详情仅在 ActionsController 注册。report-history 保留标签快照、复制和停用校验，历史姓名、重试批次与授权页在 rbac-db-inspections、rbac-db-memos 核验。report-lists 原分店、空命中、跨页置顶和巡查接任查询由两套实库测试与 rbac-db-actions 验证。report-outcomes 改用任职和原始提交。report-partial 保留日期和标签，转单事务移入 memo-concurrent-replay 和 rbac-db-memos。原混合路由、输入和详情按 S06、S07 继续合并，SOP 来源校验与日志读取复用 action-access 和 todo/read.ts。SOP 池、提报字段和订阅场景由 M8 接入。

M6-S06 恢复 verification、控制器及服务的整改和筹备分支、小程序 VerificationEditor 和核对流程，读日志沿用 S05 的 todo/read.ts。混合操作留原件至 S07。verification-event 的站内及微信事件在本卡同事务写入，未知接收资格保持 PENDING，M8-S05 合并投递时勿重复建事件。独立表单标识工具按清单恢复，本卡流转不新增 submission_id。回归见 rbac-db-verification 与 tasks.test。

M6-S07 恢复独立计划、进展、转派、延期及小程序下一轮表单和变更组件。责任快照留在 responsibility，转派与延期在 responsibility-changes，避免与确认服务循环依赖。原 action-plan-options 不再返回默认值。ProgressEditor 合入文本进展和复盘，语音段原件留 M8-S03。S02 故障注入使用单独的确认服务实例，生产接入与完整 HTTP 流程由 rbac-db-plans 覆盖。M6 清单无待迁项。

M7-S01 核销服务端 7 份、Web 2 份。transfer-admin 由全局 OperationGuard 与 ProtectedTransactions 接管，候选和完整批次见 transfer-batch。原 transfers 六例保留分批、逐单日志、版本冲突和部分命中回滚，姓名按目标库无长度上限的 operator_name_snapshot 保留全文。实际锁等待与 Redis 消费见 rbac-db-transfers。Web 交接合并进 organization.ts 并复用首页 WorkRow。剩余服务端 45 份、Web 0 份、小程序 24 份。

M8-S01 已核对原哈希并核销服务端 9 份、小程序 4 份，无独立待迁旧测试。原 sop/assignees 的固定督导交集由现有 permissions/eligibility、actions/action-sources 和交接资格替代。todo/index 合入现有列表，提报与建议池沿用当前视角，导出通过窄接口模拟传输。实库覆盖见 rbac-db-sop，页面覆盖见 sop.test.cjs。服务端剩余 36 份，小程序 20 份。

M8-S02 核销服务端 17 份、小程序 2 份。AI 处理、Watchdog 与原七套测试恢复，ai-access 复核原授权，ai-writer 分开处理快照与有效目标。原 B05 标注只描述漏做步骤，按 R6 不推断执行人。两轨重试时钟和丢回执用例并入 report-progress、report-recovery。Worker 单独启动，通知接入留 S06。服务端剩余 19 份，小程序 18 份。

M8-S03 核销服务端 4 份、小程序 5 份。文件代理复用 Evidence、SopExports、ActionReader 与 InspectionAccess，日志单独核对。生产 WS 入口在 main.ts，POC 不参与业务认证。ProgressEditor 恢复录音控件，首页和路由接入实时录音页，离线提交页与队列保留到 S04 合并。voice-poc 补回 8 例，录入判定改用当前角色操作。服务端剩余 15 份，小程序 13 份。

M8-S04 核销小程序 9 份，剩余 4 份。队列、录入页、纠错组件与 40 项旧专项改按关系和授权分区；App、我的、auth 测试合入当前会话实现，进度沿用 S02 acceptReceipt，由 App 监听回执。已移交只结束本条，指定人改选传关系 ID。旧版无授权队列不绑定到新身份，共用整机容量并保留图片引用。订阅点留到 S06。

M8-S05 核销服务端 6 份、小程序 2 份。站内列表、标读、预警与定时扫描统一按关系及场景资格过滤，沿用 M6 已接入的派单和整改触发点，原路径转导到 notifications。待复验只处理具体 PENDING 记录。铃铛接入现有 API，消息页使用当前角色与视图保护。原发送适配及模拟用例留 S06。剩余服务端 9 份、小程序 2 份。

M8-S06 核销服务端 1 份、小程序 2 份。delivery 和 simulation 对接受控模拟器，notification-worker 保留站内独立路径，实际客户端及 C07 留微信专项。原申请点按 scenes 和 SubscribeHint 校验，回归见 rbac-db-delivery 和 subscription.test.cjs。M8 无剩余待迁项。服务端剩余 8 份旧迁移归 M9-S01，Web、小程序均为 0。
