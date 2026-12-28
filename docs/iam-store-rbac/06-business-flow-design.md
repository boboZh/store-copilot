# 业务流程、责任人和异步处理设计

M0 目标稿，未实施。对应 SC-03/04、SC-08–SC-14、SC-17–SC-22、SC-25–SC-28。采用 [R1–R10 及 AC01–AC38](../store-rbac-requirements.md)、[最新裁决](../open-questions.md) 和未被替代的 [0.1.21 及以下业务约束](../contracts/README.md)。[权限矩阵](03-permission-matrix.md)负责种子，本页说明组合条件。[目标数据模型](02-database-design.md)、[统一鉴权服务](04-authorization-design.md)、[会话](05-session-design.md)、[API](07-api-design.md) 共同约束以下流程。文中接口省略 `/api/v1`。

## F1　责任、候选和两项门店配置

| 问题 | 判断主体与来源 | 何时复验 |
|---|---|---|
| 谁能发起 | 当前会话的唯一角色，核操作、端、完整资源范围及业务条件 | 进入、预览、实际写入分别检查 |
| 谁能接单 | 被选成员的任一**单个**有效角色，按职责独立计算。无需在线或选中 | 搜索候选、选人保存、提交流程、转派或交接时 |
| 谁常被预选 | 店内两项可空配置，各为一个本次任职的关系 ID 和姓名快照 | 查看、保存、适用表单加载、提交复验 |
| 谁实际处理 | 任务现有执行或复核关系、巡查当前负责人。还需当前角色有权，适用时出示接任记录 | 每次读写和异步投递 |
| 谁曾经负责 | 提交人、创建人、操作日志与姓名快照 | 仅用于业务明确允许的参与者读取、溯源、交接定位及审计 |

**按职责取权限。** 下表是执行与复核候选的基本组合。每格全部要求在同一个角色、同一目标范围内成立，执行和复核分别求值。对任务还要有 action.read。新建时校验预定职责，现有任务实际操作时检查持久化职责。用人资格不要求事先已经有这张任务。

| 类型 | 执行资格 | 复核资格 | 是否读取两项默认值 |
|---|---|---|---|
| COMPLIANCE_FIX | action.rectify.execute | action.rectify.review | 记事或巡查新建均读 |
| NEW_STORE_PREP | action.prep.execute | action.prep.review | 仅记事转单读 |
| ACTION_PLAN | action.plan.execute 和 action.plan.progress | action.plan.review | 不读 |
| SOP_SUGGESTION 巡查单店 | sop.task.receive | 按原非整改流程由当前巡查负责人承担，后续通过复核交接资格接任。池内回填另验 sop.read、sop.review | 不读 |
| SOP_SUGGESTION 提报 | sop.task.receive 和 sop.read | sop.read、sop.review | 不读，双方均为本次提报人，后续接任见 F6–F7 |

- 具备 action.read 的自定义角色只含复核职责能力时可处理相应复核，不能执行。筹备直接完成、关闭、延期、转派、追加进展等均分别授权，不由复核权推导。巡查负责人本人担任指定复核人、下一轮计划创建者本人复核、提报者本人兼任两责时，操作者按当前角色校验该流程要求的能力，不能借本人其他角色的范围完成操作。
- 按 [身份契约 C04](../../../integration/docs/iam-store-rbac/02-identity-contract.md) 核验操作者和当次要判定的目标关系。先以角色、范围、活动门店与区域、授权及本地档案过滤，再按关系去重，每批至多 200 个，禁止按账号或位置匹配。候选列表以规范化小写关系 UUID 升序稳定排列，内部按同序分批读完并返回完整数组。未确认批次不能冒充空列表或跳过后选“首项”。无效关系从有效候选剔除，明确 REMOVED 触发 F6。历史原责任人无需被验证为在职。

```text
eligible(person, duty, type, stores):
    require confirmed IAM result for this relation
    if account or membership inactive, or local status != ACTIVE: return false
    return exists grant for this relation:
        grant and role active
        and all required operations for (duty,type) present on this role
        and each operation covers every required store under this grant
        and any extra receiving condition for this flow holds

configurable(person, duty, store):
    return eligible(person, duty, COMPLIANCE_FIX, [store])
        or eligible(person, duty, NEW_STORE_PREP, [store])
```

**默认配置。** Web 门店编辑页分别选择默认执行人、复核人，不新增第三项。读取时即使原权限已失效也返回有权管理员可见的原快照。首次设置由版本 0 条件插入，后续锁门店并用 revision 比较更新，字段清空显式传 null。两字段的非空值分别复核，整行原子保存。两项可同人。保存记录操作者、前后关系及名称、时间、请求和新版本。候选接口不能用于查询任意门店人员。用途为记事或巡查时反查来源和门店，确认该人可操作来源，不能凭参数切换到管理用途。

| 每个字段的结果 | 判定 | 可选人的表单行为 |
|---|---|---|
| OK | 经核验适用于当前类型 | 未指定时预选默认人 |
| UNSET | 配置为空 | 提示“当前门店未配置默认复核人”等，预选合格首项 |
| INVALID | 明确移除、产品离职完成或本店对应职责已无任一适用类型资格 | 提示“原默认执行人已无本店执行资格”等，预选首项，不回写 |
| UNAVAILABLE | 明确临时禁用、账号停用或正在办理离职，当前不能新派入 | 明示当前失效原因，授权和原任务不按移除清理，可改选有效首项 |
| TYPE_MISMATCH | 仍满足其他适用类型，本次类型不满足 | 例如“默认执行人无本次筹备任务执行资格”，预选首项，保留配置 |
| UNKNOWN | IAM 缺项、超时、身份不匹配或未知 | 配置查看标记查询失败，保留原值。依赖该结果的操作返回 503，禁止当作缺配或失效 |

停订直接阻止产品访问。门店停用不生成业务候选或允许派单。退出、切角色不改变人选资格。语音或文本明确指定且由 AI 正确提取的执行人与页面手选同效，AI 不得猜测未指定的人选。以最新保存值为准，刷新或重进仍保留。已指定失效须重选，不得自动替换。仅未指定才使用适用的默认值。历史人选不能自动沿用。缺配或失效仅在允许改选的初次预选阶段取首项。查无候选要保留草稿并明确缺哪项，禁用提交。已选人员在刷新、预览或提交时失效，一律标出并要求改选、重新确认，不能代换。默认值变化不改变现有任务，也不静默覆盖已经确认的有效选择。

## F2　每个待办入口的二次确认

业务路由由 [07](07-api-design.md) 定义。只保留以下四组创建路径。普通记事、解析、补卡、交班已阅、统计、风险提示均不建任务。不得通过 Worker、直调、批量或重放绕过预览。

| operation | source_id 与 payload | 最终动作和并发依据 |
|---|---|---|
| memo.convert | 来源卡 UUID，含执行、复核关系及内容、期限和证据 | “确认创建”后 POST /memo-cards/{id}/actions。比较卡片、关联和原始确认，直接任务唯一 |
| inspection.confirm | 巡查 UUID。decisions 数组逐个给出 card_id、assignee_membership_id、reviewer_membership_id | “确认并提交”后 POST /inspections/{id}/confirm。以巡查 revision、全部待确认卡及勾选集合作比较 |
| action.plan.create | null，下一轮完整表单和固定 client_msg_id | 核对后 POST /actions，按本租户、创建人关系、提交 ID 防重 |
| sop.promote | 单条用 biz_id，高频用 null，payload 含 tag_item_id 和 version。请求保留两种互斥输入 | 核对来源统计、内容和本人职责后 POST /sop/promote。核集合版本和未提报条件 |

```mermaid
sequenceDiagram
  participant U as 发起人
  participant C as 业务客户端
  participant S as Store
  participant I as IAM
  participant D as 本地数据库
  U->>C: 发起创建并编辑
  C->>S: POST /confirmations
  S->>I: 实时核验本次任职与人选
  S->>D: 校验权限、来源、范围和当前版本
  S-->>C: 只返回确认摘要、确认标识和失效时间
  alt 取消、刷新或编辑
    C-->>U: 不创建或重做预览
  else 明确提交
    U->>C: 核对并确认
    C->>S: 目标 POST 携原参数和确认标识
    S->>I: 重新核验关系
    S->>D: 事务内复验角色、状态、人选和版本
    alt 任一失败
      S-->>C: 拒绝创建，保留输入并重新确认
    else 未重复且有效
      S->>D: 原子写任务、关联、确认回执、日志和适用通知
      S-->>C: 已提交的结果
    end
  end
```

- 预览生成 5 分钟 Redis 随机标识，绑定租户、账号、关系、角色、授权、会话、上下文版本、操作、来源、版本、完整规范化请求摘要与展示内容。规范化排除 confirmation_id，键排序、时间统一到 UTC，保留数组顺序。摘要包含双人选、实际类型、卡片及证据，不信任客户端名称或角色。展示最终将落库的每张任务，编辑或新增选择后必须重新预览。纯归档没有派单卡时 decisions=[]，无需 confirmation_id，仍沿用巡查确认，不产生任务。
- 提交先验当前会话、原写操作及必要的来源可见权，再查本地成功回执；目标详情的读取权只决定响应投影。相同标识、同一主体及内容只返仍有权的原结果，冲突或内容不同不重做。首次提交必须有有效预览。本地事务以确认 ID 唯一审计行防并发，任务、通知、来源写入和回执同进同退，提交成功再清预览。并发落败在事务外核对赢家，不能凭 Redis 删除成功认定 SQL 已提交。迟到旧角色请求先拒绝，即使有回执也不能恢复旧视图。
- 旧幂等边界继续有效。记事同卡即使换确认标识也只能关联一个直接待办，按首次摘要比对，不能拿交接后的当前执行、复核人重算原始选择。计划比对 create_payload_hash 时排除 client_msg_id 和 confirmation_id。巡查已确认、SOP 已关联而无匹配回执均冲突。已成功操作的只读重放无需再次要求原责任人仍可被新派入。网络回执不明先回读，禁止生成新键盲重发。
- SQL 写入按 04 的租户授权锁、会话、涉及关系顺序再进业务锁，多个门店按 UUID 升序。跨服务实时核验与对象存储检查放在加锁前，锁内比对身份、授权版本、范围、目标和状态。长等待、序列化冲突后重新核验。巡查确认取业务锁的例外见 F4。明确无权拒绝，过期、状态、资格或版本冲突 409，依赖失败 503。业务状态冲突不得自动改选重发。

写入后读回由 07 S1 统一处理，特别是 memos.service、inspections.service 和 memo-actions 中的 reader.detail。写操作不自动带来详情权；仅可写时确认及符合条件的重放只返回最小成功回执。

## F3　记事、交班、标签及统计

1. 按 [memo-reader](../../server/src/modules/memos/memo-reader.ts) 和 [reportPageIds](../../server/src/infra/prisma/prisma.service.ts) 统一 **卡片级** 过滤。每张卡先限定企业、门店和 A 轨，再取以下适用分支。HANDOVER 仅 memo.handover.read。其他非交班卡可按本人关系加 memo.own.read 查看。除 HANDOVER、OTHER 外还可按 memo.managed.read 查看。仅有权作者可看完整原文、原图、空提取和解析失败进度，不通过作者分支暴露交班卡。过滤标签或分类时作者也须有命中可见卡。
2. 标签过滤的 SQL 在 JOIN 和游标之前用角色计算的交班、管理、本人可见店集合及 creator_membership_id 替换原比较。只用可见且命中筛选的食安高危客诉置顶。父记录去重后分页，子卡、按 ID 关联的历史标签、可转标记、关联待办和 SOP 字段按原权限再裁剪。历史标签保留名称快照，无人可改，停用不改变旧名和 ID 统计。管理字典锁定租户规则、分类后验证包含系统“其他”的启用上限和改名、计损限制。下调上限不能使现有分类超限。保留标签变更的 Redis 失效保护。
3. 指定交班对象按可见且能回执的关系筛选。新提交复验，对象明确不可用且未受理时保持 HTTP 400、30003。公共交班无接收人，不写已阅。指定对象确有交班卡且仍合格才通知，指定关系本人在有效店条件更新已阅，重复确认幂等。不向其他人暴露接收身份。AI 期间人选离开，保留记录，不代派，不自动生成待办。手工归类只允许作者且不在解析中，手工添加交班另验交班权。
4. 设备、客诉转整改，筹备转 NEW_STORE_PREP。旧 [memo-people](../../server/src/modules/memos/memo-people.ts) 的首位督导、单店长和有一方即强制自留逻辑全部移除。GET /memo-cards/{id}/action-options 返回 F1 两组候选和字段原因，保留次日北京时间 23:59 默认期限。作者有原图权限时默认选中本条原图，可取消。非作者只能另传本人 ACTION 图或不附图。提交必须校验证据来源，唯一索引 one_direct_memo_action、复制标签和证据、回填空 action_item_id 同一事务。完成或关闭也不能重建。
5. 保留 `lossAlerts` 对有 loss.alert.read 且可看管理卡的门店计算的角标。北京时间含今天默认 7 天，至少 5 张不同 LOSS 卡，需命中 counts_as_loss。纯库存排除，一卡多标签只计一次，同记事多卡分别计。SQL 先限制本租户及授权门店，不能先聚合全租户再隐藏明细。与首页 /me、风险提醒和实际标签字典保持同样规则。

## F4　巡查、评价和下发

[inspection-access](../../server/src/modules/inspections/inspection-access.ts) 的直属与接手分支改为矩阵两种读取路径，都要 `supervisor_membership_id = 当前关系`。接任路径还要有同租户、同店、同资源的 TRANSFER，kind=PENDING_INSPECTION 且 to.membershipId 对应本人。仅为原提交人、仅收到过旧店交接、职责已再次转出均不足。原提交人经新一次交接接回同一巡查则可凭匹配记录处理。

- 普通列表、按标签列表、详情、待确认汇总与最新 ID、轮询、人员候选、修改、确认和读图共用上述谓词。[SQL](../../server/src/infra/prisma/prisma.service.ts) 的 `p.supervisor_user_id`、审计 `to.userId` 和 `claimInspection` 统一改关系及 UUID 类型，审计 JSON 与列比较统一规范文本。count 和 latest 不能混用多个快照。`inspect_status` 仅作 revision 和状态提示，`inspect_latest` 增关系、角色和授权代次，命中仍查数据库。
- POST /inspections 核本人、门店、原始方式、正文、图片。保留不可变 submitted_by、submitted_inspect_mode 和店生命周期。方式为空时才可由 AI 补充，不确定取 REMOTE。仅 FAILED 允许有权负责人重试。手工新增支持 FAILED 和 PENDING_CONFIRM，首次成功转为 PENDING_CONFIRM，不能用重试覆盖。编辑和剔除用同路径 POST、PATCH 共用事务，锁内重验卡所属、负责人、状态和版本。已确认或剔除卡不再编辑。人工编辑不覆盖首次 extracted_entities。
- GET /inspections/{id}/people 仅当前有权负责人按实际用途获取。仅查评价对象可省略 action_type，返回 targets，任务候选为空。需要派单时必须指定实际 action_type，另返回对应 assignees、reviewers，复用 07 S4 原因和默认值投影。不将评价列表用于派单。多名评价对象按 membership_id 去重，须本人角色有 inspection.evaluate 且每个目标在该店具备 inspection.target.eligible，保存及确认再验。没有评价的卡不要求评价操作。删除全部评价也检查变更权。历史展示用姓名快照。
- B 轨整改按 F1 逐卡、逐字段预选。语音或文本明确指定且由 AI 正确提取的执行人与页面手选同效，AI 不得猜测未指定的人选。以最新保存值为准，刷新或重进仍保留。已指定失效须重选，不得自动替换。仅未指定才使用适用的默认值。页面明确改选才记 MANUAL，保留未改字段来源。卡片编辑接口只在明确选人或清空时发送 assignee_membership_id 或 null，省略则保留原字段和来源。来源由服务端写，请求与响应均不含 assignee_origin。AI 回显、其他字段修改或页面刷新不算人工选择。复核选择在确认草稿与 decisions 中维护，最终写任务与确认回执。巡查负责人继续负责原记录。**巡查生成非整改类**不套用两项默认人，沿用明确选人和当前负责人复核，未指定的执行人由有资格者明确确认，允许具备接单资格的当前负责人自留。废止用唯一店长或角色名称猜人。卡片由整改改为计划，不继承原截止当复盘日。
- 行动计划缺复盘日时高亮留空，确认时拒绝。普通日期仅说日期时补 23:59:59，下班前取 21:00，北京时间。现场图零张隐藏，单卡默认选本次全部原图，多卡逐卡选，不可关联其他巡查或任意上传键。剔除卡不派单，归档卡只确认。
- [确认事务](../../server/src/modules/inspections/inspection-confirmation.ts) 保留先条件更新本巡查再 NOWAIT 取门店锁的例外。条件含租户、ID、当前关系、待确认状态、预览 revision。未命中或 55P03、40001、P2034 映射 409。重读全部未剔除卡及关联，decisions 与需要生单卡 ID 集合必须完全一致、无重复、无额外卡。重验评价及职责，非整改复核关系必须等于当前负责人。任一项失败整单回滚，保留待确认。成功原子写任务和姓名、证据、标签、关联、卡片状态及适用事件，提交后才投递。

## F5　待办、验收、计划与转派

按 [action-page](../../server/src/modules/actions/action-page.ts)、[verification](../../server/src/modules/actions/verification.ts)、[responsibility](../../server/src/modules/actions/responsibility.ts) 及旧 M3-S02–S04 裁决。GET /actions/{id} 当前注册在 memos.controller，不能只改 actions.controller。小程序 Todo 详情、NextPlan、ProgressEditor、VerificationEditor、ResponsibilityEditor 同步改按关系与服务端能力字段显示。

**可见性。** MINE 限本次执行或复核人的未结任务。详情与日志还允许本次创建人，历史姓名不授予参与权。ATTENTION、FOLLOWING 要求额外能力，仍有本人条件且不含 SOP。前者含本人待复核整改或筹备，以及明日零点前到期事项。后者限 TODO 且无期限或明日及之后到期。额外的巡查红点取巡查汇总。各列表先按租户、授权门店、参与关系、多来源和业务筛选，再按食安红线、已打回、截止升序（无期限最后）、ID 分页。超期仅在未闭环且当前期限严格早于当前时间时计算。标签、日志、证据和通知同样不得绕过 F7。

| 流程 | 必要条件与输入 | 状态和审计 |
|---|---|---|
| 整改提交 | 当前执行关系，TODO，非空说明及 1–9 张本人的有效整改后图片 | IN_PROGRESS_OR_VERIFY，SUBMIT_VERIFY |
| 筹备提交 | 当前执行关系，TODO，非空说明，图片可选 | 同待复核状态及提交日志，保留历次证据 |
| 通过、打回 | 当前复核关系，整改或筹备待复核，最新决策类日志为提交，意见或原因必填 | APPROVE → DONE，REJECT → TODO。打回可重提 |
| 筹备直接销项 | 当前复核关系，任一未结状态，完成填说明，关闭填原因 | DONE 记 PROGRESS 及 DIRECT_COMPLETE，或 CLOSED 记 CLOSE |
| 行动计划进展 | 未闭环，实际执行人或复核人，有进展权和相应职责资格，文字或语音转文字不能为空 | 追加 PROGRESS，不变责任和状态 |
| 计划复盘 | 北京时间到复盘日或之后，当前复核人，结论必填 | DONE 记 PROGRESS 和 REVIEW_COMPLETE，或按下一行延期 |
| 延期 | 非 SOP 的三种未闭环任务，当前复核人，新期限更晚。红线必填原因。复盘日及以后还要分别填写结论和原因，之前不得传结论 | 改 deadline_at，保留 original_deadline_at，次数加一，记 DEFER 及前后日期 |
| 单条转派 | 未闭环、当前复核关系且有转派权。窄权还需同单同店 REVIEWER 交接到本关系的 TRANSFER。必填接收人、原因和任务版本，用户核对后确认 | 仅改执行关系及快照，记 TRANSFER、ASSIGNEE、前后人员和原版本 |

- 仅合规整改同人兼任须分两次有权提交与验收，不能走直接完成。分别审计，免发本人待验收和打回。保留 MVP 最新结果验收，不新设 submission_id。提交时重读当前职责及状态，用 revision、原状态、人员和类型条件更新。应用端回执不明先回读，禁止自动重发。原决策中同一上下文旧请求跨轮的限制仍存在，角色旧版本请求另由 05 强制拒绝。仅整改 TODO 且最新提交、通过、打回三类日志中最后为 REJECT 时 is_rejected=true，延期和转派不清除。筹备按日志展示。
- 下一轮先完成旧计划，再打开独立新建表单。允许取消，旧单不回滚。可预填同店标题、内容、分类、标签、关键词和风险，不复制旧图、责任人、延期、日志、复盘日。GET /stores/{id}/action-plan-options 查询 F1 的执行候选，不排除上轮执行人，不读门店两项默认值。新方案 R6 要显式选择，不按历史唯一店长推导。查询及提交均检查该关系是本店计划复核人（含刚完成计划）且新单本人创建、本人复核（reviewer_membership_id 必须是本人），可选合格的自己执行。MANUAL、空 source_id，首次期限等于新复盘日。不新增原计划 ID、同内容限制或独立门店开单入口。
- 转派选项和写入使用同一授权函数，排除当前执行关系，允许有资格的复核人自留。与整批交接区分，不要求 PC 接任资格。GET /actions/{id}/transfer-options 返回 version 字段（revision 的十进制字符串），POST /actions/{id}/transfer 按原样比较，禁止转 JS Number。换人后保留状态、原始期限、打回标志、前后证据。详情的可转派、canDefer 等按当前职责派生，不能根据创建人或门店默认人放行。

## F6　普通交接、正常离职和异常补交接

[交接约定](../work-handover.md) 继续适用于两组 Web 路由。原实现 [transfer-people.service](../../server/src/modules/transfers/transfer-people.service.ts) 只查有效店，按人、店归并有效绑定和姓名快照。目标改为关系加门店，另设**不受活动店过滤影响**的全量离职检查。仅持交接权者可见职责、必要标识、数量、姓名与候选，不因此获得业务正文或图片。

1. 按店和职责预览。ASSIGNEE、REVIEWER 各取该职责名下全部 TODO 与 IN_PROGRESS_OR_VERIFY，PENDING_INSPECTION 只取本人负责的 PENDING_CONFIRM。兼任分别计数。接任人必须不同于本批原关系，具备对应 handover 接收资格和 F1 的实际类型资格。巡查接手后须能读取和确认，含已存在评价的还要能处理评价。检查**交接后**将由本次事务产生的接任凭证，不能要求接任人在交接前已有该张凭证。
2. 跨来源任务见 F7。操作者需覆盖全批业务涉及的所有门店。按本次职责求交集时保留关系与角色配对，整批每一项都合格后才按关系去重。不能拆单、跨角色拼范围或省略难转项。普通交接不改变绑定、默认人或本地产品访问。
3. GET /transfers 与 /work/handover 均用 5 分钟、32 字节随机 base64url 预览版本，绑定租户、操作者关系及会话、当前角色和版本、来源关系、主店、职责、完整 ID 集合及每项状态和 revision。通用 POST 核对去重且无缺失的 ids，页面 POST 核对原预览条件。空批禁止提交。此版本不与 F2 或单条转派通用。
4. 提交重验操作者和接任人后，在可串行化事务中锁相关门店，重新查完整集合、资格和版本。按 [transfers.service](../../server/src/modules/transfers/transfers.service.ts) 每 200 项分 SQL 写，整笔提交。核影响数，每单写日志，巡查写系统审计。保留 kind、storeId、from/to 的关系与账号、姓名、previousRevision、previousStatus、操作者和时间。Redis 原子消费失败则回滚，已消费但 SQL 失败须重做预览。重复、过期、版本不符均 409，缓存不可用 503。

```mermaid
stateDiagram-v2
  [*] --> ACTIVE: 本次有效资格
  ACTIVE --> LEAVING: 获权人员开始正常办理
  LEAVING --> DISABLED: 余量为零后撤权
  ACTIVE --> DISABLED: 实时明确已移除
  LEAVING --> DISABLED: IAM 先行移除
  DISABLED --> DISABLED: 原关系补交接或记录正式移除
```

此图仅表示本地档案。订阅中断和 IAM 临时禁用保留档案、任务及授权，阻止访问与派入，恢复按原关系重新登录。正式重入另建新关系，不迁移旧状态。

| 时点 | 服务器动作与可验证结果 |
|---|---|
| 正常预览、开始 | Web 人员管理按关系查所有门店、两项默认人、未结工作、待确认巡查和拟撤授权。开始按 04 独占租户授权行及原关系，建立 NORMAL 办理单，置 LEAVING 并递增版本。重复开始返回同单。受理后的新派单、自留、转派接收、交接接收、指定交班或设为新默认人均不能派入。已存在的工作和已选默认人逐店交接、替换或清空 |
| 完成前 | 使用 ReadCommitted 在取得独占锁后重查，不用页面过滤或旧预览计数。包括停用店、跨店 SOP、旧姓名、同人双责、处理中可能进入待确认的巡查。列出门店和职责余量，非零阻止完成。停用门店仍显示阻塞原因，需按已有启停流程恢复有效店及区域后再按普通规则处理工作，无资格人员不接单。AI 处理中等本批成功转待确认后交接，或按原失败/超时规则结束，不把 FAILED 当已派任务 |
| 正常完成 | 余量清零后同事务停用档案、撤销本地 grant、删除相应范围与个人分配边界、失效会话及邀请回执、写完成结果和审计。保留共享角色定义与其他人授权。IAM 产品管理员接替和撤销由 IAM 租户管理员提前安排，其他产品分别处理，最后 IAM 移除。Store 不调用移除接口，不等待回执，不增加审批 |
| 明确异常移除 | C04 明确 REMOVED 才在独立幂等事务按原关系终止本地访问、权限和会话，记 removed_at、版本和审计。保留未结责任、原默认人失效快照。既有办理单继续用于补办，未开始者在管理员明确办理时建 EMERGENCY 单。停订时不调用业务，恢复后首次涉及该关系时核验。无成员轮询、离企事件或额外提醒 |
| 查找与补办 | 门店查看显示失效字段。支持按旧关系和姓名快照搜索，保留同名不同关系、无绑定及有历史工作者。原人无需登录。独立查任务与巡查，不能只 JOIN 在职目录或只查上次办理清单。正常开始与派单靠同一租户锁排序，派单先提交则列入余量，开始先提交则拒绝派入。IAM 核验和本地提交之间发生正式移除时，已落库事项仍按旧关系可查可交，不自动闭环。异常补办也须复核全部余量 |
| 重新入职 | 以本次邀请幂等建新档，新成员须重新授权。旧关系提交、委派、候选、默认人、任务、通知、草稿均不自动认领。允许从旧关系明确交给同账号新关系，先核新人的资格，日志保留双关系。迟到的旧核验只写旧档，旧姓名不作为唯一检索键 |

## F7　SOP 提报、评审、来源范围与导出

- [单条提报](../../server/src/modules/sop/promotion.ts) 只受理可见客诉卡或有权参与的整改。客诉已转整改时规范到同一原始事件、时间、标签和关联，保留 inherit_sop 触发器，先提报再转单与先转单再提报效果一致。既有直接任务关联与 promoted_sop_id 分开。禁止其他通过记事卡转为 SOP 的隐式路径。
- [高频统计](../../server/src/modules/sop/frequency.ts) 按有统计权的范围独立聚合，不开放来源原文。北京时间含今天的 sop_days（默认 30）内，按二级标签 ID 计不同店及不同事件，默认至少 2 店且至少 3 次。排除已提报、重复客诉整改，未闭环同标签建议暂停，采纳或关闭后仅计最近评审之后的事件。先按完整已授权范围算暂停边界，再应用筛选。详情选高频组不要求包含当前卡。提报时用未缩小的当前授权范围和阈值重算集合版本，失配 409，不能拿筛选结果代替全组。
- 高频分支需统计权及提报权，保留互斥的单条 biz_type/biz_id 与高频 tag_item_id/version。F2 后按门店排序加锁，重新解析、比来源集合及摘要，校验每项仍未提报，写一条 MANUAL、空 source_id、TODO、无截止时间的任务。提报者兼执行和复核，不能选默认人。按最新事件店归属，时间相同按 ID 升序。原子保存不可改快照（事件类型、ID、店、时间，标签 ID 与名称，窗口、门店数、次数）和全部 promoted_sop_id。任何写入行数不足整批回滚。
- 按 [scope.ts](../../server/src/modules/sop/scope.ts) 和 Q 旧 M3-S05，服务端解析并校验同租户快照来源，将主店和所有来源店去重。列表、详情、日志、图片、通知、汇总、提报关联、转派和交接都要按对应操作覆盖全部来源。提报生成的 SOP 经通用任务入口还要有 sop.read 和原任务参与资格，接任须同一角色满足 F1 资格与所有来源。**不能拼两角色的两家店**。快照无效、来源不存在或跨租户一律拒绝。只有来源为 INSPECTION 且没有聚合快照的直接建议按原单店任务规则，不把无效快照解释为单店。它可出现在原执行人的普通 MINE 列表，按 SOP 类型专门筛选或进池仍需池读权，不能借此获取跨店权限。
- [建议池](../../server/src/modules/sop/suggestions.ts) 返回建议、统计和评审意见，隐藏原证据和私有地址。评审限当前复核关系、有池读权和评审权、覆盖全部来源且未闭环。按 revision 条件更新，意见必填，DONE 记 APPROVE 或 CLOSED 记 CLOSE，不走普通完成或延期。巡查衍生单店建议中，若当前复核人只能负责交接、不具备池内回填权，保留原职责，需由合格人接任后评审。仅有执行总监预置身份不能回填。
- [导出](../../server/src/modules/sop/export.ts) 限互异非空 ID 集合。每项重查有权行并比数量、顺序，任一失效拒绝整批。TEXT 返回当前摘要。XLSX、PDF 私有存储，渲染及上传后再验本次选角、来源、版本与可读资格再交付，下载走授权代理。已由用户保存到设备的副本无法通过撤权追回。

## F8　AI、语音、附件和离线边界

### 异步拆卡

1. 保留 [ai-queue](../../server/src/modules/ai/ai-queue.ts) 的 tenantId、stream、sourceId、retryCount 任务引用及去重。身份和原始授权由服务端在业务受理事务写入数据库，禁止把 AT、姓名、原始音频或完整候选名单放进队列。手工重试重新记录该批主体、授权和操作，不能复用旧操作者上下文。处理已受理工作不要求用户在线或保持选角，绝不改借新角色。
2. [ai-batch](../../server/src/modules/ai/ai-batch.ts)、Watchdog 重新投递、调用模型前与落库前检查轮次、状态、租户、发起关系、账号、订阅、原授权 ID、操作与范围。租户内队列引用不能代替当前有效授权。保留两轮、受理 180 秒及首轮执行 120 秒较早截止、旧批次条件更新失败丢弃和触发器。关闭授权时不得生成卡片或新任务，当前批次按失败路径保留原输入。IAM 暂时不可用在预算内退避，超时标失败，不撤权。旧批次不得写新批失败。端上等待仍从本轮受理计 60 秒，与服务端时限分开。
3. [ai-context](../../server/src/modules/ai/ai-context.ts)、prompt 和 [output](../../server/src/modules/ai/output.ts) 一起改。A 轨按启用字典。B 轨在组装提示前先校验操作，具备 inspection.confirm 才给派单候选，有 inspection.evaluate 才给评价候选；无权集合留空。对可选执行者和可评价者分别取集合，按关系去重，给本批短编号及适用职责。S1 仅表示本次提交者，不代表督导、执行资格或可评价。自定义角色名称只供展示，未知引用不入人员外键。解析建议类型后按实际类型和职责重新过滤。AI 生成不直接派单。
4. 回写前核验涉及关系，执行人只提取语音或文本中用户明确指定的关系，禁止猜测。已失效的指定人不得成为实际指派或目标，须提示重选，不得自动替换，首次提取结果按原规则留在只读 extracted_entities。查询无法确认时不能将未知当作失效移除目标。锁内复验本地版本和候选，按 [inspection-writer](../../server/src/modules/inspections/inspection-writer.ts) 与 memo-writer 的事务同步写卡、标签、评价快照、词频和适用事件，任一失败不留半成品。AI 的 assignee_origin=AI 不能当 MANUAL。保留人工补卡空快照和历史标签快照。发起批次的角色缺少 inspection.evaluate 时，不能靠模型写入有效评价对象。
5. 业务扫描仍从显式租户上下文执行，不伪造普通成员身份。Worker 写入遵循 04 租户授权锁，结束离职后不得新增待确认巡查。已开始离职的成员不能新建巡查，已受理的在途批次按 F6 核清。排队中的候选若变动，先在锁外刷新相关 IAM 结果，事务内部不得持门店锁等待网络。

### WebSocket、文件与离线

| 环节 | 现有间接依赖 | 设计与验证 |
|---|---|---|
| 流式录音 | [voice-gateway](../../server/src/modules/voice/voice-gateway.ts) 由 main.ts 直接挂 Fastify，未经过 Nest 控制器守卫。ProgressEditor 当前复用 A 轨 | 用 07 S6 身份头和操作、资源匹配会话。开始、重连、发送业务帧批次及结束时检查授权和当前版本。计划语音验证真实任务与职责，不能凭记事权进入。失权、断网或过期中止，保留文本，原始录音不入库。开发 POC 不参与生产授权 |
| 上传与绑定 | [files.service](../../server/src/modules/files/files.service.ts) 原来只检查有店与 operatorId | 预签限定真实操作、原关系和角色授权、目标店、用途与已有资源。新录入绑定创建操作和店。业务落库再验所有键的租户、目录、回执和上传者，校验 OSS 类型与大小。保持对象不可覆盖、单张服务端 5 MiB 限制。仅获预签不能提交其他业务 |
| 读图与下载 | memo-reader、inspection-reader、action-reader、actions.service.logs 还直接调用 OssService.read | 全面改为 [07 S6](07-api-design.md) 短期引用。每次读取按原资源复验。MEMO 原图只给作者，巡查图片限当前有权负责人含接任凭证。任务和日志只允许当前可见任务实际关联的证据键，可含该任务已确认的 MEMO 或 INSPECTION 副本引用，禁止反查原单全图。SOP 文件不能走图片接口 |
| 草稿和队列 | [queue.ts](../../miniapp/src/features/voice/queue.ts) 的 mine、permitted、receipt 与队列纠错，use-store-voice 的 sc_voice，ProgressEditor 的 sc_progress/sc_review | 键和条目持久化企业、账号、关系、角色、grant_id、店、轨道、操作、请求 ID。计划草稿再绑定任务和适用期限。切角色保留原分区，提示切回，不展示异任职草稿。新会话只能在原关系、原授权仍有效时按 05 恢复。断网不猜资格，联网后先复验，撤销再授的新 grant_id 不能用于老队列 |
| 本机落盘与重放 | App.vue 自动恢复、features/voice/images.ts 清图、api/files.ts 上传、pages/report/use-record.ts 和 use-list.ts 的回调 | 入队、每次传图、提交和回写前都核对分区及当前版本，旧成功不能出队新记录。保留原键和原请求，沿用每机队列 20 条、图片总量 30 MiB、单图压缩 800 KB、每次最多 9 图。新分区不能绕过总量。成功先持久化已受理再清无引用文件，失败保留草稿。保留原顺序和逐条纠错 |
| 特殊结果 | [队列纠错测试](../../miniapp/test/queue-correction.test.cjs)、[服务端回执测试](../../server/test/report-outcomes.spec.ts) | 仅新单指定交班失效 400/30003 暂停这一条，允许改选或本人明确舍弃，继续其他单。仅原提交关系、同内容且仍有提交权，已移交巡查重放 409/30004 时结束该条，不返详情。超时先回读，其他冲突和权限失败保留原数据，拒绝旧响应恢复视图 |

## F9　通知、统计和微信订阅

[历史决定](../open-questions.md) 的 OQ-08 方案 C、OQ-09、OQ-11 与 SC-13 同时有效。不是新增离企通知。实际接收人按关系匹配，后台无需已登录，但每种职责和接收资格须由同一有效角色覆盖全部门店。新建业务事件、站内读取和发送各自独立检查。默认人、历史任务负责人或客户端所报订阅成功均不能直接决定投递。

| 现有场景 | 站内接收人与条件 | 微信条件 |
|---|---|---|
| HANDOVER_ASSIGNED | 指定接收关系，真实交班卡，本店仍有查看和回执资格 | 不发 |
| FOOD_SAFETY_COMPLAINT | 红线客诉，具备管理卡可见性，每卡每人每日一次 | 不发 |
| LOSS_FREQ_ALERT | 满足 F3 报损预警，门店加锁后按店、关系、北京时间自然日去重 | 不发 |
| FOOD_SAFETY_DISPATCH | 保留现有巡查派单与下一轮计划 dispatchEvent 触发点，红线指派给他人，执行人与复核人不同。不得把记事风险或普通转派扩成新通道 | wechat.dispatch.receive，仍为 TODO、当前执行者且非创建者和复核人，允许全天即时 |
| VERIFY_PENDING | 整改提交后发当前合格复核人，免发本人 | wechat.verify.receive，仍待验收且最新提交为他人，窗口内投递 |
| VERIFY_REJECTED | 整改打回发当前合格执行人，免发本人 | 不发 |
| DUE_SOON、REVIEW_DAY、OVERDUE_ALERT | 明日到期、今日复盘或截止、已过当前期限。均只查未结，按现有实际执行、复核关系及职责资格，同人合并 | 仅 OVERDUE_ALERT 且 wechat.overdue.receive，仍超期，窗口内投递 |

- 站内按原触发条件与业务同事务记录合格收件人，发送失败不回滚任务。收件人核验未知禁止放行或改投他人，未确认的通知不得标 SENT。对只影响提醒的查询异常，可用已有 notification_logs 的 PENDING 表示待复验，未投递前不计入收件箱。[现有 worker](../../server/src/modules/notifications/notification-worker.ts) 目前只取微信队列。另按租户、ID 分页领取 IN_APP/PENDING 的特定事件，复验成功以条件更新置 SENT，已明确失效跳过，未知留待重试。只处理待投事件，不扫描全员，不调用微信发送器。与业务操作本身相关的未知仍按 F1/F2 阻断。定时扫描及重试在适用窗口内复核身份、订阅、原单、职责和场景，明确失效跳过。绝不换绑同账号新关系。
- [通知控制器](../../server/src/modules/notifications/notifications.controller.ts) 只取当前租户、本次关系、IN_APP、SENT。重验通知读取权、当前角色的场景资格、实际职责和原资源可见性，历史事件不因后续已处理状态重复触发。原责任已转出者不能靠创建人身份继续读发给旧职责的消息。先过滤再排序、计数和分页，unread_count 不随筛选和分页改变。仅可见记事卡返 memo_id。标读再验同一条件并幂等。小程序 NoticeBell、通知页、标签切换及旧响应一起校验上下文。
- [订阅申请](../../miniapp/src/api/subscription.ts) 只在原在线记事提交、巡查确认、整改提交的主动点击中按适用资格和可用模板调用。读取已验证的当前权限、职责与业务场景确定可申请模板，不靠角色名推导。无模板、未同意或调用失败均不影响业务。真实发送须有对应用户意愿证据及合法收件映射，按企业、关系和消息类型隔离。暂按 OQ-11 只验站内和受控模拟，不扩展 IAM 登录返回值。
- [daily](../../server/src/modules/notifications/daily.ts) 保留每日北京时间 09:00 含至 09:30 不含的日锁、按租户 50 条任务一页和批量复核。站内即时事件不受微信窗口限制。微信待验收、超期在窗口外顺延至下个窗口，实际发送及重试再判时段，只有红线派单即时。保留三类数据库白名单，同一 AppID 跨租户跨副本共享限速，默认每秒 5 条、允许 1–20，红线优先。微信去重键用实际投递北京时间日期，含租户、关系、渠道、场景、业务 ID。
- [delivery](../../server/src/modules/notifications/delivery.ts) 在限速等待后再核验，适用通知行条件领取并先写 DELIVERY_UNKNOWN 防重复。已知未调用可按窗口释放，结果不明不自动重发。成功记 SENT，43101 静默跳过，其他错误保留结果，站内独立。只有确认未调供应商的失效待验收事件才允许在同日重提后依旧规则重新排队。成员关系实时核验仅作为具体业务的一部分，SC-23、SC-24 保持取消。

## 复核清单

回归样本沿用 [检查计划](09-test-plan.md) 和 [联合验收](../../../integration/docs/iam-store-rbac/05-integration-acceptance.md)。新增测试要保留原断言的业务意图，替换身份和岗位假设。

| 入口 | 优先扩展的现有用例或缺口 |
|---|---|
| F1–F3 | server/test 的 memo-review、memo-concurrent-replay、report-lists、report-history 以及小程序 report-detail、report-recovery，增加双字段失效、稳定首项、同卡并发、历史原人重放和跨关系拒绝 |
| F4–F6 | inspection-review、inspection-claim、transfers，补真实数据库门店锁与 NOWAIT、交接 201 项整批回滚、先派单与先开始离职两种顺序、停用店余量及同账号新关系接任 |
| F7 | 对照旧 M3-AC04 及 Q 旧 M3-S05 追加跨店参与者收权、汇总暂停、详情提报、并发归并、通用入口与下载复验。不能依赖历史临时脚本 |
| F8–F9 | ai-context、ai-output、ai-batch、ai-worker、ai-watchdog、voice-gateway、voice-offline、queue-correction，补同名重入、批次迟到、实际发送前撤权、窗口两端、同日重提和回执不明。历史模拟结果不代表新版或真实微信已通过 |
