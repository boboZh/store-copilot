# 07　Store 业务 API 目标差量

M0 设计、工单 26 与单条转派增量。目标接口见[业务契约](../contracts/openapi.yaml)，实施进度见[开发进度](../../roadmap.md)。跨系统只引用 [C01–C07](../../../integration/docs/iam-store-rbac/02-identity-contract.md)。这里定义产品内字段及接口，具体业务前置见 [03](03-permission-matrix.md)、[06](06-business-flow-design.md)。未提及的响应封装、读写字段和状态沿用原契约。统一根路径 `/api/v1`。

## S1　通则

- 新对象封闭，无 `?` 的键必填，`null` 不等于省略。U 为小写 UUID 字符串，N 为非负十进制整数字符串（版本不可转 JS number），B 为布尔，S 为非空文本，时间默认 RFC3339。数组元素类型写为 `U[]` 等，ID 和编码集合去重且拒绝重复输入。返回 HTTP 200 的业务数据仍放 `{code:0,message,requestId,timestamp,data}`。列表按原 limit 1–100 默认 20、cursor?，返回 `items,next_cursor:S|null`，角色目录和有效候选小集合直接返回数组。所有身份和受保护资源 no-store。
- 操作者与租户一律取已校验身份。Web Cookie 沿用 Origin、写入 `X-CSRF-Token` 及原管理操作 `X-Expected-Tenant-Id` 和 `X-Expected-User-Id`（仍比账号），Web Bearer 只接受登记 WEB，微信业务只接受 WECHAT_MINI。身份引导、读取本人、IAM 登录/刷新/退出/切企不依赖业务选角。其余授权请求含切角、预览、文件与 WS 必带 `X-Session-Ref`（64 位小写十六进制）、`X-Context-Version`（N），服务端比对后回显有效请求的两头。跨会话、过期上下文 409。基础填报字典按矩阵仅需产品资格和本人上下文，不强制选角或有店。
- `user_id` 旧本人字段改 `account_id` 并加 `membership_id`。所有业务人员输入、输出将 `*_user_id` 换成 `*_membership_id`，裸 `user_id` 换 `membership_id`，复数同理。职责姓名只接受服务端快照。工作交接页面专用 DTO 保留 camelCase。拒绝旧角色和用户字段，不提供双格式。所有变更串联 schema、DTO、OpenAPI、双端类型、错误处理和契约测试。普通枚举 Role、RoleBinding、SupervisorScope 和 `/user-store-roles`、`/supervisor-scopes` 及其子路由退出。
- 新建角色、复制、成员授权使用 `Idempotency-Key: U`，按 T/M、操作、key 记同事务成功审计，唯一索引见 [02](02-database-design.md)。摘要含规范请求、来源及角色。相同主体、同摘要复验当前权限后回原 ID，异摘要 409。新增角色、授权和默认人端点的更新与删除以及离职完成必须带 `If-Match: "N"` 对比返回的 revision，冲突重读，未带 400。其余流程各用原 revision、client_msg_id、预览版本或下述确认回执。任何幂等返回都要重新验证当前会话、权限和可见性，不能重播旧数据。

**写入和读取分开。** 现有成功后直接调用 detail 的记事、巡查、转单、待办等操作，按写动作授权并提交后，另以同一上下文核对读取资格。原响应为详情或业务卡片的写接口，成功 data 允许原详情或严格最小回执 `{receipt_only:true,ids:U[],committed:true}`，二者用 receipt_only 区分。无读取权、已切换或提交后无法复核读取时只给回执，ids 限本次直接写入的资源，无正文、图片、候选和额外关联。客户端按已提交处理，不自动请求详情或重发。仅写角色能重放自己的成功请求时，仍须通过当前身份、原操作授权与幂等摘要，读取不足同样只回最小回执；已撤写权则拒绝重放且不能重复落库。写前已有业务要求的读取或职责前置不因此放宽。

## S2　本人和选择

`GET /me`、`GET /bff/session` 返回相同数据，后者仍返回 CSRF 响应头。`PUT /me/role` 接受 Cookie 或本站 Bearer，体仅 `{role_id:U}`，Cookie 同管理页面头。锁行 CAS 后返回相同数据。返回的 `roles` 是可选角色元信息，不附其他角色权限；`permissions` 为当前角色本端的操作能力，`region_ids` 为可用区域根，`tenant_scope` 为本角色的租户范围，`stores` 沿用原 Store 行及适用预警。`current_role_id` 与 `grant_id` 可空，管理员没有本地 grant_id。`access` 取 NONE、BASIC、AUTHORIZED，分别表示无产品资格、仅邀请基础入口、有独立角色或管理员，后者也可能尚未选角。已完成离职返回拒绝。统一订阅模板由 S6 的本人预取返回，与本人门店和业务单据无关。

```json
{
  "account_id":"11111111-1111-4111-8111-111111111111",
  "tenant_id":"22222222-2222-4222-8222-222222222222",
  "membership_id":"44444444-4444-4444-8444-444444444444",
  "display_name":"林禾",
  "client_id":"cli_00000000000040008000000000000001",
  "session_ref":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "context_version":"8",
  "access":"AUTHORIZED",
  "roles":[{"id":"55555555-5555-4555-8555-555555555555","name":"规则维护","kind":"CUSTOM"}],
  "current_role_id":"55555555-5555-4555-8555-555555555555",
  "grant_id":"66666666-6666-4666-8666-666666666666",
  "tenant_scope":true,
  "region_ids":[],
  "stores":[],
  "permissions":["rule.read","rule.update"]
}
```

`/bff/tenants` 保留 IAM 本人候选投影，`/bff/switch-tenant` 仍传 `tenant_id`，成功后读新档案，退出按当前协议。选择身份、无角色及迟到回调详见 [05](05-session-design.md)。

**小程序切企的本地关闭确认。** `POST /me/close-context` 仅 WECHAT_MINI，原 Bearer 与原两项上下文头、空体，不收目标身份和 RT，不需要当前角色授权。只操作已验证登录本人的原 T/client_id/session_ref/M 绑定，按 05 取锁。引用或主体不符拒绝，未关闭且版本不同返回 409，重新核实原会话后再决定；匹配则写 closed_at、清选择并递增版本，返回 200 data `{closed:true}`。同一原会话已关闭时仅该操作允许幂等返回相同确认，不自动重开。客户端收到关闭确认或原 IAM 终态撤销后，才切换本地令牌并读取新 /me。IAM 明确拒绝切企时不调用本操作，原状态不变。若旧凭证已过期且不能核实，停止切换并走重登，禁止把旧队列带入新租户。

## S3　后台授权与组织

`Scope` 为 `{kind:'TENANT'}`、`{kind:'REGION',region_id:U}` 或 `{kind:'STORE',store_id:U}`。`Role` 为 `{id:U,name:S,kind:ADMIN/PRESET/CUSTOM,status:ACTIVE/DISABLED,revision:N}`。`Delegation` 为 `{assignable_role_ids:U[],manageable_role_ids:U[],grantable_permissions:S[]}`。`Grant` 为 `{id:U,membership_id:U,name:S,role_id:U,use_scopes:Scope[],assign_scopes:Scope[],revision:N}`。role_id 使用租户内 ID。受限查看只投影可见信息，跨范围的完整授权不得截断后提交。写入对应委派集合或分配边界仅当前管理员可做。

**2026-12-27 确认的只读补充。** 以下仅 GET 返回，字段必给，无可选项返回空数组。权限目录中的可授予集合用于角色权限增删。授权页顶层是当前选择可新授的角色 ID 与可分配组织边界，行内 assign_scopes 仍是目标授权自己的分配范围。角色行仅可列 role.copy、role.update、role.disable、role.permissions.update、role.delete、delegation.update，授权行仅可列 grant.update、grant.revoke。逐行给出当前可进入的动作，具体输入另验。例如同样只显示 A 店时，完整可改行可给 `["grant.update","grant.revoke"]`，跨界裁剪行必须给 `[]`。不返回隐藏范围、数量、受限原因或他人的委派明细。沿用原读取权限、S1 上下文和写响应，写 DTO 禁止回传这些提示字段。

| 方法和路径 | 请求与响应 | 服务要求 |
|---|---|---|
| GET /permissions | 无参数 → `grantable_permissions:S[]` 和 `items[{code,name,module,clients:S[],scope_kind,configurable:B}]` | 固定目录、可配置标志及当前可授予子集，只读 |
| GET /roles，GET /roles/{id} | 列表可按 status、kind 筛选，每项为 Role 加 allowed_operations:S[]。详情在列表项上加 permissions:S[]、delegation:Delegation 或 null | 受托者能看到内置业务模板、获准管理或分配的定义，委派配置细节限有权人。成员明细走 grants |
| POST /roles，POST /roles/{id}/copy | `{name:S,permissions:S[]}`，复制时另带来源 If-Match 且全量等于来源权限；返回 Role | 创建 ACTIVE 自定义角色，拒绝管理员、越权集合或复制委派。后续可管与可分配由管理员维护 |
| PATCH /roles/{id}，DELETE /roles/{id} | PATCH 传 name?、status? 至少一项，返回 Role；DELETE 无体返回 `{id:U}` | 逐字段校验动作与 If-Match，按 04 第 3 节拒绝有阻塞引用的删除，不把受托删除本身所需的唯一 MANAGE 边当阻塞 |
| PUT /roles/{id}/permissions，PUT /roles/{id}/delegation | 前者 `{permissions:S[]}`，后者 Delegation，返回新 Role | 整集替换，锁内查差异及完整影响，递增同一角色 revision |
| GET /members | keyword?（姓名、整号、末四位）、cursor?、limit? → 页内 `{membership_id:U,name:S}` | 服务端保存核验的账号映射，客户端不能以账号授权 |
| GET /grants | membership_id?、role_id?、store_id?、region_id? 与分页 → 页附 assignable_role_ids:U[]、assign_scopes:Scope[]，每项为 Grant 加 allowed_operations:S[] | 仅当前有效授权，关联人员与组织查询共用，历史从审计取 |
| POST /grants，PUT /grants/{id} | POST 传 membership_id、role_id、use_scopes、assign_scopes?；PUT 只传 use_scopes 与 assign_scopes?，返回 Grant | USE 非空，ASSIGN 未给时新建为空、更新保持。受托人不得提交 ASSIGN。复验有效个人、授权范围、角色、版本与旧值 |
| DELETE /grants/{id} | 无体，返回 `{id:U}` | 锁内撤回，保留责任和审计，失效上下文。不能撤 IAM 身份 |
| 原 /regions、/stores 与各自子路径 | 沿用 0.1.21 字段与方法，照旧独立 status 和 region 子路径 | 按矩阵各动作与范围过滤。普通 PATCH 仍只处理普通字段，区域不移树，启停和调区使范围失效 |
| 原 /tags、/tag-items、/free-keywords、/rules | 保持字段与方法，管理查看和写入分离 | 标签复合修改逐项核权限；系统项、词频、上限和锁规则沿用 |

示例，向当前关系授予指定区域业务角色。若操作者同时具有委派角色编辑权，其可编辑角色集合仍不会自动加入本人角色。

```json
{"membership_id":"44444444-4444-4444-8444-444444444444","role_id":"55555555-5555-4555-8555-555555555555","use_scopes":[{"kind":"REGION","region_id":"77777777-7777-4777-8777-777777777777"}]}
```

## S4　责任人和任务二次确认

- `GET /stores/{id}/defaults` 返回 `{revision:N,assignee:Person|null,reviewer:Person|null,assignee_reason,reviewer_reason}`。`Person={membership_id:U,name:S}`。原因取 OK、UNSET（未设）、INVALID（已失资格或移除）、UNAVAILABLE（暂时禁用或停止接单）、TYPE_MISMATCH（本次任务不适用）、UNKNOWN（查询未确认）。配置页展示快照和具体原因，不清空配置，UNKNOWN 提示重试。`PUT /stores/{id}/defaults` 带 If-Match，传 `{assignee_membership_id:U|null,reviewer_membership_id:U|null}` 两字段全量，校验所有非空值后返回新配置。
- `GET /stores/{id}/candidates` 传 purpose=DEFAULT/MEMO/INSPECTION。DEFAULT 仅管理选人，分别返回支持至少一种适用类型的执行和复核人。另两种必传 action_type 与 source_id（记事卡或巡查记录），校验实际来源、门店、允许类型、当前可见性和操作权。返回 `{assignees:Person[],reviewers:Person[],default_assignee_membership_id:U|null,default_reviewer_membership_id:U|null,assignee_reason,reviewer_reason}`。默认 ID 只给本次可用且适用者，非默认场景省略四个默认字段。资格有未知时不能当空集或静默换人。原 action-options 复用上述投影。GET /inspections/{id}/people 查派单人时必传 action_type，返回 targets:Person[]、assignees、reviewers 和适用的默认字段。只查评价人省略类型，须有 inspection.evaluate，任务候选均为空且无默认字段；查派单须有 inspection.confirm，缺 inspection.evaluate 时 targets 固定为空，不得借查人或 AI 取得评价名单。两种查询均验本单读取与当前负责人。非整改巡查保留其原流程。下一轮 GET /stores/{id}/action-plan-options 仅返回 `{assignees:Person[]}`，删除旧 default_assignee_user_id，不新增默认关系字段。
- `POST /confirmations` 请求 `{operation,source_id:U|null,payload}`，payload 是目标 POST 完整请求去掉 confirmation_id。服务端先验业务授权、来源和人选，不创建待办。返回 `{confirmation_id:U,expires_at:Unix秒,summary:{items:[{action_type,title,description,assignee:Person,reviewer:Person,deadline_at:RFC3339|null,source_ids:U[]}]}}`，同时展示原请求中的证据、标签等所有将确认的内容。按服务端规范化请求及实际来源、人员和派单内容做摘要，记录源 revision 或来源集合版本、T/M、账号、session_ref、context_version、角色与授权、操作，Redis 保存 300 秒。改选、版本变化或过期均重做预览。取消无写入。
- 确认时目标 POST 增必填 confirmation_id，若巡查仅归档无生单卡，传 decisions:[] 且不带 confirmation_id。重新读取授权与资源，复验人员和完整摘要。实际创建与 TASK_CONFIRMED 回执唯一插入同事务，成功后删除预览。重复请求在校验当前访问权后先查成功回执，匹配才返回仍可见的原结果。过期或丢失预览且无回执返回 409，Redis 不可用返回 503。原有唯一性、任务 CAS 和高频来源去重仍生效。

| operation | source_id 与目标 | 原请求调整 |
|---|---|---|
| memo.convert | 记事卡，POST /memo-cards/{id}/actions | 必填 assignee_membership_id、reviewer_membership_id，保留证据选择、日期、内容 |
| inspection.confirm | 巡查 ID，POST /inspections/{id}/confirm | decisions 数组逐张覆盖全部生单卡，每项 card_id、assignee_membership_id、reviewer_membership_id 均 U。非整改复核人核对原流程，整批失败回滚。确认前，卡片已保存人选优先。没有已保存人选且只读首次快照 extracted_entities.assigneeUnavailable 为 true 时，提示原人选不可用并要求重选。AI 未提取到执行人时不设此标记，沿用未指定的预选规则。语音或文本明确指定且由 AI 正确提取的执行人与页面手选同效，AI 不得猜测未指定的人选。以最新保存值为准，刷新或重进仍保留。已指定失效须重选，不得自动替换。仅未指定才使用适用的默认值。编辑卡片时省略保留，null 清空。确认以 decisions 为准，无需先保存卡片。生单卡与任务在同一事务写入相同执行人任职、账号和姓名快照。卡片返回派单时的任职 ID 和姓名，后续转派不更新卡片，首次 AI 快照不变。不记录人选来源 |
| action.plan.create | null，POST /actions | 保留 client_msg_id、门店、计划、复盘日、显式 assignee_membership_id 与 reviewer_membership_id，后者必须匹配当前复盘人且按服务端身份写入，不传原单 ID |
| sop.promote | 单条来源 ID，高频为 null，POST /sop/promote | 保留来源、标签、版本与原参数，服务端锁定本次全量来源快照，提报者兼两责 |

其余任务输入沿用原状态机。单条任务、巡查、记事卡返回 `allowed_operations:S[]` 表示当前可用操作，canDefer、canAck、canConvertToAction 等现有派生字段与其同源。仍须在业务事务重查实际责任、证据、版本与状态。

### 单条转派接口

已确认的目标契约，路径省略 `/api/v1`。预览、提交和列表及详情中的 `allowed_operations` 统一执行 [F5](06-business-flow-design.md#单条转派)。仅在四类任务为 TODO、当前任职为执行人或复核人、当前同一角色有 `action.read` 与 `action.transfer` 且覆盖完整范围时返回转派操作码 `action.transfer`。提报 SOP 无论门店数均另验 `sop.read` 及全部来源。创建人读权不授予改派权。

| 接口 | 请求与结果 |
|---|---|
| GET /actions/{id}/transfer-options | 返回 `{current_assignee, assignees, version}`，人员为 `{membership_id, name}`。按 F1 执行资格筛选，排除当前执行人，允许合格复核人接单。无人可选时返回空数组 |
| POST /actions/{id}/transfer | 明确确认后只传 `assignee_membership_id`、非空白原因 `content_text`、预览中任务 revision 的十进制字符串 `version`。禁止转为 JS Number，不使用新建确认码或整批交接令牌。事务内复验并写 ASSIGNEE 类型的 TRANSFER 日志 |

成功返回最新可读 `Action`，失去详情读权或写后读取失败时返回 S1 最小回执 `{receipt_only:true, committed:true, ids:[id]}`。两种均代表已提交。仍为创建人可能读回完整详情，最小回执本身不能证明失权。按[页面规则](../work-handover.md#小程序单条转派与延期)刷新，不自动重发。

缺权限、越界、仅历史参与或来源校验失败拒绝访问（403）。状态、任务版本或人选冲突返回 409，刷新并重新预览确认。会话或授权版本变化按 S1 先恢复上下文。无法核验授权状态返回 503。结果不明时禁止将回读 403 或列表缺项作为成功或失败的凭据。

## S5　工作交接与办理离职

| 端点 | 请求与结果 |
|---|---|
| GET、POST /transfers | GET 传 source_membership_id、store_id、kind，返回 ids、version；POST 传 kind、完整 ids、version、target_membership_id，返回 transferred 整数。保留 43 字符一次性版本与整批语义 |
| GET /work/members，GET、POST /work/handover | 页面成员和候选 userId 换 membershipId，角色改 id/name。原 source、target 改 sourceMembershipId、targetMembershipId。原参数和结果其余不变，两接口组使用相同业务校验 |
| GET /departures | keyword? 检索姓名快照、membership_id? 精确定位。列表按页返回 `{membership_id,name,access_status,removed_at}`。精确查询返回 `{membership_id,name,departure_id:U 或 null,status:NONE/OPEN/DONE,revision:N,grants:Grant[],stores:[{store_id,assignee_count,reviewer_count,pending_inspection_count,default_assignee:B,default_reviewer:B,blockers:S[]}]}`，计数为非负整数。包含无绑定、停用店及历史关系，不给任务正文 |
| POST /departures | `{membership_id:U}`。服务器核验后决定 NORMAL 或 EMERGENCY，锁关系停止新派入。返回 `{id:U,mode,status,revision:N}`，同关系重复开始返回现有办理结果，不把 DONE 重开 |
| POST /departures/{id}/complete | If-Match 与空体。重新核对余量、默认职责与本地授权，结果为同一办理对象。仍有余量 409，details.stores 返回同预览结构。已完成重读结果，不重复撤权。旧来源无需在职，接任人仍须核验 |

## S6　附件、语音与通知

`POST /files/presign` 保留 biz_type、content_type、size_bytes 与原响应，加 store_id U、operation 为矩阵写操作、resource_id U|null（已有资源必传，新录入可空）。服务端按业务类型与写操作白名单绑定签发审计，校验原单、目标店、当前角色与关系。实际绑定再核同一授权及 OSS 属性。`GET /files/{ref}` 中 ref 是随机不可猜测引用，由图片、日志、缩略图或 SOP 文件响应生成，业务 Redis 按租户在原读取 TTL 内保存真实对象键、资源类型和 ID、全部导出项、发起主体和上下文。请求带 S1 认证和版本头；先复验真实资源，再流式返回内容。不得重定向到可绕过撤权的公开链接；过期重读原资源。小程序用带头下载、本地临时显示，切换清理。`POST /sop/export` 保留 TEXT/XLSX/PDF 和 action_ids，TEXT 当场返回，文件 download_url 指向上述代理。

`WS /voice/stream` 在 Bearer、X-Store-Id、X-Workstream 基础上增加 S1 两头、X-Operation，行动计划口述另带 X-Resource-Id。A/B 轨录入分别核 memo.create、inspection.create；计划进展和复盘按真实资源核 action.plan.progress 或 action.plan.review。升级、重连、后续提交均复验，不落原始音频。通知仍用原列表和标读，未读数、memo_id 按同一过滤器。微信订阅按登记小程序和环境提供模板，投递前独立复验实际职责、原单权限、意愿和绑定，后台按 [C07](../../../integration/docs/iam-store-rbac/02-identity-contract.md) 调用 IAM，API 进程不访问这两项能力。

**微信适配边界。** Scene 限 FOOD_SAFETY_DISPATCH、VERIFY_PENDING、OVERDUE_ALERT。在线 A 轨记事「提交」、巡查「确认并提交」、合规整改「提交验收」沿用原业务校验，每次有效提交均尝试申请一次，不设每日次数限制。「我的」增加「订阅微信提醒」，手动申请可重复使用，不受引导次数限制。本人档案、巡查预览与任务详情移除 subscription_scenes，申请只使用预取快照。仅在有效预取且本人主动点击时同步调起，微信记住选择后仍须逐次调用并按模板上报。当次返回 accept 表示该模板成功订阅一次。不得以设置状态、是否弹窗、success 或 complete 推断同意。不同独立申请使用不同 request_id，同一申请重复上报不产生新授权。M8-S06 仅注入受控模拟适配器，按任职检查意愿。WX-03、WX-04 按下述增量接入。发送适配器分开返回未调用、明确回执和结果未知，禁止自动重发结果未知的调用。

### S6 微信意愿回执（WX-03 目标，未发布）

沿用 S1 业务封装和 S7 错误，仅限已鉴权的 WECHAT_MINI 本人及原会话、上下文两头。租户、任职、客户端及会话引用从服务端可信主体取得。API 不接收用户指定的 openid、binding_id、收件人或 AppID。接口不写入消息正文。

| POST 路径（相对 /api/v1） | 请求 | 成功 data |
|---|---|---|
| `/me/wechat-subscriptions/prepare` | 严格空对象 `{}`。不接收门店、单据、预览、模板选择或任务版本 | `{request_id:U,expires_at:S,items:[{scene,template_id:S}]}`。短期一次性申请，统一提供三类模板，按登记小程序和环境过滤未核准、缺失及映射歧义项。为空跳过 |
| `/me/wechat-subscriptions/result` | `{request_id:U,items:[{template_id:S,result}]}`，result 限 accept、reject、ban、unknown。每个所申请模板一项，缺失或无法识别的微信结果由端归一为 unknown。拒绝重复模板、额外模板与他人申请 | `{recorded:true}` 仅表示回执已记录。异步核对通过后才能投递 |

- 本人具备正常业务访问资格时在点击前预取，预取本身不消耗引导次数。申请仅保存在客户端内存中，按服务端递增序号排序。每个模板只映射一个已确认场景，配置歧义则禁用该项。场景和模板取自服务端快照。过期、预取失败、切企切角或会话变化均放弃本次申请。业务先提交成功、同单多份预览、改选、预览过期或删除均不影响有效回执。主动点击同步调起，业务提交不等待回执。取消、无结果或失败均不能推断同意。
- 同一主体、同一申请、同一结果幂等，异摘要或过期返回 409/10005 CONFIRMATION_STALE，上下文变化按 S7。写入时以原申请和当前授权双重校验，按模板将新 accept 置 PENDING、reject 或 ban 置 DENIED、unknown 置 UNKNOWN。未收到回执的申请不产生新同意。过时序号不得覆盖更新结果。后台根据当前行调用 C07b 的会话核对模式，再按序号条件更新。只有 ALLOWED 且当前绑定相符时允许投递。无匹配时仅站内。
- 真发开关关闭时不提供真实模板。已发起的拒绝仍可按有效申请回写。客户端不持久化待上传授权，不把授权结果写入业务离线补传队列。服务端保留最小必要关联和幂等记录，详见[数据增量](02-database-design.md)。

## S7　错误

沿用业务数字码和 details.reason。400/10000 或 10001 表示入参错误，401/10002 表示身份失效，403/10003 区分 PERMISSION_DENIED、NOT_PRODUCT_ADMIN、LOCAL_USER_NOT_AUTHORIZED、BUSINESS_CONDITION_DENIED、PRODUCT_NOT_SUBSCRIBED，门店越界保留 403/20001，跨租户资源使用 404/10004。409/10005 区分 ROLE_CONTEXT_CHANGED、SESSION_CHANGED、REVISION_CONFLICT、CANDIDATE_CHANGED、CONFIRMATION_STALE、DEPARTURE_BLOCKED。需手动刷新、重选或重新确认，禁止静默重发。保留 30001–30004 原业务分支。核验缺项或 UNKNOWN 为 503/50003 MEMBERSHIP_UNCONFIRMED，服务异常为 503/50003 AUTH_STATE_UNAVAILABLE。明确非管理员与查询失败必须分开。IAM 其他错误、限流与重试按 C06。

```json
{"code":10005,"message":"当前角色已变化，请刷新后重新确认","requestId":"r-17","data":null,"timestamp":"2026-12-27T10:30:00.000Z","details":{"reason":"ROLE_CONTEXT_CHANGED"}}
```
