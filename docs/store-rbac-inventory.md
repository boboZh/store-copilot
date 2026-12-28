# Store Copilot 角色判断、成员关系盘点与统一 RBAC 验收

2026-12-27 · 源码静态盘点，对应[双项目工作项](product-admin-changes.md)。下文区分现状与改造目标，未实施。范围为当前 Web、小程序、服务端、数据库定义及 IAM 成员关系依赖。测试、契约和文案单独处理，不计作线上授权判断。

## 判断规则

1. 先校验会话、企业、订阅及有效成员。检查当前角色的操作权限和该操作要求的数据范围，再按第 2 条检查业务条件。三项同时满足才允许操作，不合并角色。甲店的巡查权限不能与乙店的查看范围拼成乙店的巡查权限。
2. 再校验资源归属、流程状态和当前责任人。角色相同不代表可以复核彼此的任务。服务端执行最终校验，页面用相同权限数据决定操作入口。
3. 门店默认人具备本店至少一种适用任务类型的对应职责资格即可保存。创建时按实际类型预选，所有待办均须用户二次确认并通过提交复验后才创建。具备执行权限不自动成为默认负责人。配置不能替代授权，改配置也不应暗中改写已派任务。
4. 区分记录中的人员字段、快照和授权。创建人、执行人、复核人、历史姓名和交接凭证仍有意义。显示角色名称、刷新上下文、组装 AI 描述不等同于鉴权。
5. 身份、授权和实际责任均核对本次 `membership_id`。同一账号重新入企后，旧关系只用于历史追溯和明确交接。第一版不依赖跨产品离企事件。

## 成员关系改造盘点

对应[双项目工作项 IAM-07 至 IAM-18、SC-15 至 SC-22、SC-25 至 SC-28](product-admin-changes.md)及[离职、重新入职流程与验收](store-rbac-requirements.md)。以下是独立于固定角色码扫描的检查项。路径分别相对 IAM Center 和 Store Copilot 项目根目录。

### IAM Center

| 现有位置和行为 | 改造检查点 |
|---|---|
| server/src/main/resources/db/migration/V1__init_core_tables.sql 中 iam_account_tenant 已有 UUID 主键，账号与企业组合唯一 | 以主键标识一次入企。允许多条 REMOVED，仅允许一条 ACTIVE 或 DISABLED。并发入企和禁用后重复邀请都要验证。 |
| 同文件中 iam_recent_tenant、iam_refresh_session 以账号和企业组合引用成员表 | 改唯一约束时同步处理两处外键。最近使用企业仍需验证当前资格，旧刷新会话不得通过同账号匹配新关系。 |
| auth/InvitationAcceptance.java 的 restore 恢复原行并更新 join_invitation_id 与版本 | 新邀请创建新关系。检查邀请接受、重复回跳及邀请依据查询都限定本次关系。 |
| tenant/MemberService.java、token/SessionAuthority.java、infrastructure/AuthStateCache.java | 检查成员修改、身份快照、缓存失效和回源时的关系 ID。覆盖新旧版本号相同、旧凭证刷新、旧缓存迟到和跨企业切换。正式移除同步撤销该关系的产品管理员身份。 |
| tenant/InternalMemberController.java 和 [active-batch 消费契约](contracts/base-platform.yaml#L808) 以账号查询有效成员，未命中不区分原因 | 目录返回关系 ID，增加按关系精确核验能力。显式区分成员禁用、移除、账号不可用及未知。未命中不能触发永久离职清理。 |

Java 路径相对 `server/src/main/java/com/iam/`。实现时同步 IAM 对外契约与消费端校验，接口形式待双方约定。

### Store Copilot

| 现有位置和行为 | 改造检查点 |
|---|---|
| [IAM 校验](../server/src/modules/auth/iam.service.ts)、[BFF 会话](../server/src/modules/auth/bff-session.ts)、[请求上下文](../server/src/common/context/request-context.ts) | 身份声明、状态快照、刷新、切企、本人档案和后台任务携带并核对关系。旧身份失效时清除当前角色及页面数据。 |
| [建档](../server/src/modules/auth/profile.service.ts#L28)及 [BusinessProfile、InvitationReceipt](../server/prisma/schema.prisma#L569) 按租户、账号建档和去重 | 本地停用及邀请回执限定本次关系。重复登录不能重新激活已办离职的档案，重新入职独立建档。 |
| [角色绑定](../server/prisma/schema.prisma#L213)、成员管理、门店范围与默认责任人 | 授权、候选去重、实际写入均以关系为准。查询有效人员时同时检查 IAM、本地停用状态、角色和门店，保留历史姓名及账号用于审计。 |
| [巡查](../server/prisma/schema.prisma#L378)、[任务](../server/prisma/schema.prisma#L460)、[交接查询](../server/src/modules/transfers/transfers.service.ts#L49) 以用户 ID 关联责任人 | 覆盖列表、统计 SQL、详情、附件、提交、复核、预览版本和交接双方。允许旧关系向同账号新关系明确交接，禁止新关系自动认领。保留[交接事务与门店锁规则](work-handover.md)。 |
| Web 人员管理及 Handover、服务端 transfers 与 notifications | 区分普通交接和办理离职。按旧关系查未结事项，核验有效接收人。查看门店配置时实时核验并标明失效默认人，管理员按原关系补办交接。保留业务通知发送前核验。 |
| [语音离线队列](../miniapp/src/features/voice/queue.ts#L121) 以账号、企业、门店和轨道区分 | 队列键、草稿归属、重连和补传均核对原关系。覆盖小程序缓存、AI 异步落库和历史通知，禁止改用新关系继续提交。 |

### 联调检查

- **正常离职（AC09–AC10）** 按[现有人工核对清单](iam-integration.md#L45)复核业务覆盖范围。验证产品交接完成到 IAM 移除之间仍不能重新登录取得业务权限。普通交接不触发离职。
- **异常离职（AC11–AC13、AC20、AC22–AC23）** 验证未设置成员关系定时核对任务，不主动推送离职或补交接提醒。查看配置、派单、交接和业务通知发送前实时核验，覆盖查询失败及续费后的首次相关操作。并发落库的遗留任务仍可查找并补交接。
- **重新入职及隔离（AC14–AC19、AC21）** 使用同一账号在甲企业先后加入两次、在乙企业持续任职。旧关系的迟到响应和清理只影响旧记录。分别验证临时禁用恢复、重新授予同一角色、旧离线队列和跨产品管理员撤销。

## 服务端逐模块盘点

路径相对 `server/src/modules/`，文件名省略 .ts。下表含直接判断和调用公共策略的间接依赖。

| 位置 | 当前判断或依赖 | 调整方向 |
|---|---|---|
| auth/profile.service、me.controller；organization/organization-policy、organization-admin；transfers/transfer-policy、transfer-admin；tags/tag-policy、tag-admin；tenant-rules/rules | Web 三组名单生成组织、人员、交接、标签和规则权限。标签还看有效门店，损耗提醒仅下发管辖店 | SC-01/05/08 统一权限计算并区分业务前置条件，逐项核对无门店时的可用能力 |
| organization/inputs、members/members.controller、members.service、organization/organization.service | 固定 Role 入参、单店有效店长唯一、督导才可获管辖；区域删除检查管辖引用 | SC-04/09 接受动态角色，管辖改为授权范围。移除单店唯一店长约束，默认执行人和复核人各至多一名 |
| permissions/store-access.service | 非督导绑定直接纳入门店，督导按区域和门店展开；B 轨要求督导范围。兼职、店员、店长可见交班，店长与管辖督导可见管理类记事，本人另有可见规则 | SC-02/04/11 按操作生成范围，保留本人、类别、有效门店和区域路径条件，缓存按授权失效 |
| memos/memos.service、memo-writer、memo-reader、memo-actions、memo-people | 交班候选与回执按三种门店角色；转待办按店长和督导选人；操作人姓名取绑定。列表、详情及可转标记共用可见范围 | SC-09/11 分离交班、可见性、转待办权限和责任人；提交复验 |
| inspections/inspections.service、inspection-access、inspection-reader、inspection-editor、inspection-writer、inspection-confirmation | 管辖督导发起、重试；执行总监涉及接手凭证。店员、兼职、店长作为评价对象，执行候选再加督导。列表、汇总、编辑、确认、落库均受影响 | SC-09/11 拆开创建、查看、接手、编辑、确认、重试。保留负责人和交接条件，独立校验可被评价资格，不从执行权限推导 |
| files/files.service、voice/voice-gateway；../infra/prisma/prisma.service | 巡查附件复用督导范围和总监绑定，语音握手按 A/B 轨查门店。报表 SQL 重复记事分类、巡查范围与转交判断 | SC-11/12 查询、详情、媒体和语音用相同资源范围，避免列表过滤与直链不一致 |
| actions/action-page、action-reader、actions.service、action-plan、verification、responsibility | 我的与关注视图区分门店范围。创建、执行与复核从绑定取操作人。转派限当前复核人，再区分管辖督导和有接手记录的总监。延期、状态转换另有限制 | SC-11 按 [R6](store-rbac-requirements.md#单条转派执行人) 替代左列旧限制。当前执行人或复核人按读取与转派权限办理 TODO，保留任务归属、范围、状态和版本校验，取消单条转派的接手凭证条件 |
| transfers/transfer-people.service、transfers.service | 交接执行人候选为店长或管辖督导，复核和待确认巡查候选为总监或管辖督导。SOP 另验全部来源店；离职记录读取快照 | SC-11 按交接类型校验接收人对应能力，预览与提交均核验，保留未结工作查找 |
| sop/scope、assignees、detail、frequency、promotion、suggestions、export、sop.controller | 管辖督导访问建议池、提报、频次、评审、导出和接收建议。多来源要求全部覆盖 | SC-12 分项授权，保留全部来源店覆盖约束 |
| ai/ai-context、prompt | 人员候选固定三种角色和中文名，巡查提交者标为督导，自留短编号依赖称谓 | SC-12 按候选资格及真实身份组装，提示词与回写复核同步调整 |
| notifications/daily、delivery、dispatch、memo-alerts、verification-event、notifications.controller | 店长、管辖督导、非督导成员分支影响食安、复核、超期、记事提醒、站内可见性及投递 | SC-13 区分当前收件职责、操作范围、订阅意愿；调度和实际发送时复验 |

## 默认人选与已明确指定的人员

| 当前路径 | 现有行为 | 改动边界 |
|---|---|---|
| 记事转待办 | memo-people 优先取店长为执行候选，复核取首个督导，缺失时回落店长 | 默认值改读门店配置，候选资格与默认人选分别校验 |
| 巡查确认 | inspection-access 默认店长，否则取当前督导本人；inspection-confirmation 优先用已选执行人，复核人为巡查当前负责人 | 仅整改与记事转待办共用两项默认值，人工选择优先，AI 仅作建议。人工选择及特殊流程优先级见[需求稿 R6](store-rbac-requirements.md) |
| 手工行动计划、任务转派、工作交接 | 使用候选列表和明确选中的人员，部分列表复用巡查默认值 | 替换候选与推荐规则，保留明确选择、任务归属和交接记录 |
| 通知 | dispatch 根据执行人是否为店长决定微信投递，其他路径按任务关系与督导范围过滤 | 复核实际责任人与通知资格，避免把门店默认人当成所有现存任务的收件人 |

## Web 与小程序逐模块盘点

| 位置 | 当前判断或依赖 | 调整方向 |
|---|---|---|
| Web api/organization、pages/member/index、Handover、pages/org/ScopeDialog | 固定五种角色、默认 STAFF、按枚举显示和绑定；管辖候选只取有效督导 | SC-04/07/09 动态角色目录、范围和门店责任人选择 |
| Web router、utils/route、components/custom-auth、pages/home、各模块路由及 tag-dict | 已按粗粒度 permissions 控制导航，规则编辑另查 rules:manage | SC-03/08 细化到页面、按钮及接口 |
| 小程序 types/domain、api/profile、stores/user、pages/mine | 仅接受五个角色，未知编码会导致档案校验失败。管辖店补督导角色，当前角色影响视角和偏好 | SC-01/10 支持动态角色与名称，拆开界面视角和授权依据 |
| pages/home/index、HomeTasks、pages/report/progress、components/inspection-progress | 交班按三种角色；督导有关注视图、不同条数及分页；督导或总监才拉巡查进度 | SC-10 按可见范围、列表及巡查查看能力加载 |
| pages/voice/index、features/voice/use-store-voice、queue | 录音 B 轨、深链切换、新建队列及离线恢复依赖当前督导和管辖店 | SC-10/12 按目标门店、轨道和操作校验，防止切换身份后误提交 |
| pages/memos/index、detail、pages/inspections/detail | 三种门店角色显示交班，督导决定 SOP 入口和巡查重试 | SC-10/11 使用操作权限与服务端返回的资源条件 |
| pages/todo/index、detail、SopPool | 督导控制建议池、提报入口及刷新，另有记录可提报条件 | SC-10/12 逐项控制查看、提报、评审和导出 |
| api/subscription、pages/report/SubscribeHint、pages/todo/VerificationEditor、巡查与语音提交 | 店长和督导分别选择食安或复核模板，共用超期模板 | SC-13 按获准通知场景选模板，保留用户主动点击与原有消息种类 |
| pages/home/NoticeBell、pages/notifications/index、pages/mine/index | 当前角色作为刷新依赖、视角切换和标签显示 | 按权限上下文刷新，避免将展示用途误当成授权 |

## 数据库、契约和验收

- [Prisma 模型](../server/prisma/schema.prisma)的 Role、UserStoreRole、SupervisorScope 及[原始 SQL](../server/prisma/migrations/202612210002_business/migration.sql#L565)的单店有效店长索引需同步调整，移除唯一店长限制。空库只验证目标结构和初始化，无历史转换工作。
- [业务契约](contracts/openapi.yaml)涉及 Role、RoleBinding、本人档案、Web 会话、成员绑定、管辖、门店责任人和各业务候选。同步两端类型、测试夹具与契约指纹。IAM 仅提供产品管理员身份。
- 空库从零建成后，验证五种预置角色及自定义角色、无门店产品管理员建首店、同权限不同名角色行为一致、同名无权限无法操作、甲店授权不扩展到乙店。
- 验证管理权限不自动获得小程序业务能力。分别覆盖菜单隐藏与接口拒绝、撤权后旧页面及离线补传、角色委派边界、无效责任人、任务交接、附件、跨店 SOP、AI 候选和消息发送前复验。

### 本轮补充验收

按[需求 AC24–AC44](store-rbac-requirements.md)核对委派影响范围、双端独立会话、同会话旧标签页拒绝提交、离线草稿切回与撤权、预置角色复制、多店长、派单异常、同人分步验收、评价资格、微信订阅及续费。AC35 验证停订时隐藏产品、续费后原入口可调整管理员且无需重新指定。对照 AC23 验证停订期间正式离企的成员不会恢复管理身份。AC36 验证候选列表、配置保存和派单均拒绝跨角色拼接。单个有效角色同时满足职责权限和目标门店范围时，候选人无需在线，实际处理须选中合格角色。AC37 验证部分资格可保存、本次不适用时改选且保留原配置。AC38 逐个检查待办创建入口，确认前不得创建任务。涉及角色切换的请求还需检查服务端请求上下文和 Web 会话，不能仅核对下面的固定角色引用。 AC39–AC44 补验单条转派权限升级、并发、写后回执与通知。

## 直接引用行号索引

按本次工作区源码扫描固定角色码、角色字段、视角变量、督导范围字段和管理员环境变量。共 52 个文件、158 行命中，含类型、显示、上下文刷新和候选筛选，不能按命中行数统计鉴权点。公共策略的间接调用另见上表。链接定位每个文件的首个命中。

### admin-web/src/

- [api/organization.ts](../admin-web/src/api/organization.ts#L5) 第 5、29、49、61 行
- [pages/member/Handover.vue](../admin-web/src/pages/member/Handover.vue#L31) 第 31、32 行
- [pages/member/index.vue](../admin-web/src/pages/member/index.vue#L42) 第 42、121、159、167、183、221、243 行
- [pages/org/ScopeDialog.vue](../admin-web/src/pages/org/ScopeDialog.vue#L84) 第 84 行

### miniapp/src/

- [api/profile.ts](../miniapp/src/api/profile.ts#L2) 第 2、20、43、51、56、61、66、91、109、110 行
- [api/subscription.ts](../miniapp/src/api/subscription.ts#L4) 第 4、6 行
- [features/voice/queue.ts](../miniapp/src/features/voice/queue.ts#L202) 第 202、227 行
- [features/voice/use-store-voice.ts](../miniapp/src/features/voice/use-store-voice.ts#L13) 第 13、16、18、19、36 行
- [pages/home/HomeTasks.vue](../miniapp/src/pages/home/HomeTasks.vue#L4) 第 4、14、67、73、79 行
- [pages/home/NoticeBell.vue](../miniapp/src/pages/home/NoticeBell.vue#L19) 第 19 行
- [pages/home/index.vue](../miniapp/src/pages/home/index.vue#L8) 第 8、14、37、46、50、78、85、100 行
- [pages/inspections/detail.vue](../miniapp/src/pages/inspections/detail.vue#L35) 第 35、344 行
- [pages/memos/detail.vue](../miniapp/src/pages/memos/detail.vue#L103) 第 103、177 行
- [pages/memos/index.vue](../miniapp/src/pages/memos/index.vue#L63) 第 63 行
- [pages/mine/index.vue](../miniapp/src/pages/mine/index.vue#L11) 第 11、39、46、86、108、115、151、236 行
- [pages/notifications/index.vue](../miniapp/src/pages/notifications/index.vue#L62) 第 62 行
- [pages/report/SubscribeHint.vue](../miniapp/src/pages/report/SubscribeHint.vue#L2) 第 2、11 行
- [pages/report/progress.ts](../miniapp/src/pages/report/progress.ts#L30) 第 30 行
- [pages/todo/SopPool.vue](../miniapp/src/pages/todo/SopPool.vue#L177) 第 177、196 行
- [pages/todo/VerificationEditor.vue](../miniapp/src/pages/todo/VerificationEditor.vue#L122) 第 122 行
- [pages/todo/detail.vue](../miniapp/src/pages/todo/detail.vue#L61) 第 61 行
- [pages/todo/index.vue](../miniapp/src/pages/todo/index.vue#L62) 第 62、71、75 行
- [pages/voice/index.vue](../miniapp/src/pages/voice/index.vue#L15) 第 15、224、242、253、257、258、364 行
- [stores/user.ts](../miniapp/src/stores/user.ts#L50) 第 50、66、67、68、94、414、427、429、430 行
- [types/domain.ts](../miniapp/src/types/domain.ts#L3) 第 3、30、34、35、36、37、38、39 行

### server/src/

- [config/env.schema.ts](../server/src/config/env.schema.ts#L47) 第 47、48、49 行
- [modules/actions/action-plan.ts](../server/src/modules/actions/action-plan.ts#L25) 第 25、26 行
- [modules/actions/actions.service.ts](../server/src/modules/actions/actions.service.ts#L197) 第 197、198 行
- [modules/actions/responsibility.ts](../server/src/modules/actions/responsibility.ts#L33) 第 33、34、42 行
- [modules/actions/verification.ts](../server/src/modules/actions/verification.ts#L86) 第 86、87 行
- [modules/ai/ai-context.ts](../server/src/modules/ai/ai-context.ts#L107) 第 107、109、110、112、120 行
- [modules/auth/profile.service.ts](../server/src/modules/auth/profile.service.ts#L80) 第 80 行
- [modules/files/files.service.ts](../server/src/modules/files/files.service.ts#L79) 第 79 行
- [modules/inspections/inspection-access.ts](../server/src/modules/inspections/inspection-access.ts#L12) 第 12、32 行
- [modules/inspections/inspections.service.ts](../server/src/modules/inspections/inspections.service.ts#L70) 第 70 行
- [modules/members/members.controller.ts](../server/src/modules/members/members.controller.ts#L35) 第 35 行
- [modules/members/members.service.ts](../server/src/modules/members/members.service.ts#L18) 第 18、51、77、88、108、113、138 行
- [modules/memos/memo-actions.ts](../server/src/modules/memos/memo-actions.ts#L146) 第 146、147 行
- [modules/memos/memo-people.ts](../server/src/modules/memos/memo-people.ts#L19) 第 19、20、23、30 行
- [modules/memos/memo-writer.ts](../server/src/modules/memos/memo-writer.ts#L39) 第 39 行
- [modules/memos/memos.service.ts](../server/src/modules/memos/memos.service.ts#L52) 第 52、53 行
- [modules/notifications/daily.ts](../server/src/modules/notifications/daily.ts#L65) 第 65、67、71、72、78 行
- [modules/notifications/delivery.ts](../server/src/modules/notifications/delivery.ts#L57) 第 57 行
- [modules/notifications/verification-event.ts](../server/src/modules/notifications/verification-event.ts#L24) 第 24 行
- [modules/organization/inputs.ts](../server/src/modules/organization/inputs.ts#L31) 第 31 行
- [modules/organization/organization-policy.ts](../server/src/modules/organization/organization-policy.ts#L10) 第 10 行
- [modules/permissions/store-access.service.ts](../server/src/modules/permissions/store-access.service.ts#L81) 第 81、94、113、136、137 行
- [modules/sop/assignees.ts](../server/src/modules/sop/assignees.ts#L28) 第 28 行
- [modules/sop/scope.ts](../server/src/modules/sop/scope.ts#L8) 第 8 行
- [modules/tags/tag-policy.ts](../server/src/modules/tags/tag-policy.ts#L10) 第 10 行
- [modules/transfers/transfer-people.service.ts](../server/src/modules/transfers/transfer-people.service.ts#L60) 第 60、68、69、102、127、134 行
- [modules/transfers/transfer-policy.ts](../server/src/modules/transfers/transfer-policy.ts#L10) 第 10 行
