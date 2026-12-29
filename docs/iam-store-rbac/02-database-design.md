# 02　PostgreSQL 16 与 Prisma 6 目标模型

本页是空库设计稿，M3-S01 在授权开发时建立单一新基线。现有 [服务模型](../../server/prisma/schema.prisma)、[契约副本](../contracts/schema.prisma) 与 [额外约束](../contracts/constraints.sql) 是未变化字段的基准。下文列全部新表和变更列，未列出的字段、默认值、索引及约束沿用基准。无旧库转换、回填、双写或旧 API 兼容。

## 关系

```mermaid
erDiagram
  TenantAuthz ||--o{ BusinessProfile : "本租户人员"
  BusinessProfile ||--o{ InvitationReceipt : "本次受邀"
  BusinessProfile ||--o{ RoleSession : "每会话至多一角"
  BusinessProfile ||--o{ MemberGrant : "授权"
  RoleDefinition ||--o{ MemberGrant : "非管理员"
  RoleDefinition ||--o{ RolePermission : "操作"
  PermissionDefinition ||--o{ RolePermission : "目录"
  RoleDefinition ||--o{ DelegatedRole : "来源"
  RoleDefinition ||--o{ DelegatedRole : "目标"
  RoleDefinition ||--o{ DelegatedPermission : "可授予"
  PermissionDefinition ||--o{ DelegatedPermission : "上限"
  MemberGrant ||--o{ GrantScope : "操作或分配"
  Region ||--o{ Store : "组织树"
  Region o|--o{ GrantScope : "区域"
  Store o|--o{ GrantScope : "指定店"
  Store ||--o| StoreDefault : "两项单选"
  BusinessProfile o|--o{ StoreDefault : "执行或复核"
  BusinessProfile ||--o{ ActionItem : "创建执行复核"
  BusinessProfile ||--o{ InspectionSession : "原提交与现负责"
  BusinessProfile ||--o| Departure : "本产品离职"
  BusinessProfile ||--o{ NotificationLog : "按关系收件"
  BusinessProfile o|--o{ SystemAuditLog : "操作与交接"
```

## 列、键与完整性

记号 `T` 表示非空 `tenant_id varchar(64)`，全部使用小写规范 UUID 字符串，保留业务 SQL 的文本比较，统一此前 BusinessProfile、InvitationReceipt 的 UUID 租户列。`U` 表示 uuid，`D` 表示 timestamptz(3)，`V` 表示 bigint 非负版本，默认 1，API 序列化为十进制字符串。IAM 版本列额外约束为 1 至 9007199254740991，按身份契约以 JSON 数字传输。`?` 才允许空。`id` 默认为随机 UUID，`created_at D` 默认当前时间。枚举用 text CHECK 或 Prisma enum。表名按 `@@map`，字段按 `@map`。以下以 `T` 开头的主、唯一及外键均包含租户列。除 tenant_authz 外，新表均以 T 关联该租户控制行。跨表外键默认 RESTRICT，严禁跨租户关联和隐式级联历史删除。

| Prisma / SQL | 列（含键列） | 主键、约束、索引与理由 |
|---|---|---|
| TenantAuthz / tenant_authz | T, version V, seed_version int 默认 0, created_at D | PK T。初始化、权限变更、影响范围的组织变化及离职共用一行序列化。version 变更使旧范围失效 |
| BusinessProfile / business_profiles | T, membership_id U, account_id U, name_snapshot text, access_status ACTIVE/LEAVING/DISABLED, removed_at D?, last_membership_version V, last_admin_version V, created_at D | PK(T,membership_id)，唯一(T,membership_id,account_id)，索引(T,account_id,created_at)、(T,name_snapshot)。removed_at 非空必为 DISABLED，记首次确认时间。无账号唯一约束，不靠缓存版本或 ACTIVE 列独立放行 |
| InvitationReceipt / invitation_receipts | T, membership_id U, account_id U, invitation_id U, granted_at D, revoked_at D? | PK(T,membership_id,invitation_id)，三列 FK 回档案，唯一(T,invitation_id)，对齐 IAM V10 的 join_invitation_id UNIQUE 和本产品单库。重复请求 DO NOTHING，禁止把已撤时间置空 |
| PermissionDefinition / permission_definitions | T, code text, name text, module text, clients text[], scope_kind text, configurable boolean | PK(T,code)，索引(T,module,code)。clients 非空且限 WEB、WECHAT_MINI、SERVER。scope_kind 取 SELF/TENANT/REGION/STORE/RESOURCE/DELEGATED，对应 [04](04-authorization-design.md)。每租户从相同固定清单生成，无租户自造权限 |
| RoleDefinition / role_definitions | T, id U, kind ADMIN/PRESET/CUSTOM, builtin_code text?, name text, status ACTIVE/DISABLED, revision V, deleted_at D?, created_at D | PK(T,id)，唯一(T,builtin_code)，索引(T,status,kind)，仅 CUSTOM 编码为空且可停用、删除。ADMIN 编码 PRODUCT_ADMIN，PRESET 限五个种子码。名称仅展示。软删除必须 DISABLED |
| RolePermission / role_permissions | T, role_id U, permission_code text | PK(T,role_id,permission_code)，FK 到角色、目录；索引(T,permission_code,role_id)供反查候选 |
| MemberGrant / member_grants | T, id U, membership_id U, role_id U, status ACTIVE/REVOKED, revision V, created_at D, revoked_at D? | PK(T,id)，FK 到档案、角色，唯一(T,membership_id,role_id) WHERE status='ACTIVE'，索引(T,role_id,status,membership_id)。撤销与时间同真。重新分配新 id，旧离线批次不可借用 |
| GrantScope / grant_scopes | T, grant_id U, purpose USE/ASSIGN, kind TENANT/REGION/STORE, region_id U?, store_id U? | 增 id U，PK(T,id)。分别 FK 授权、区域、门店。TENANT 两目标全空，另两类各只准对应一个非空。UNIQUE NULLS NOT DISTINCT(T,grant_id,purpose,kind,region_id,store_id)。索引(T,region_id,grant_id)、(T,store_id,grant_id)。ASSIGN 只能由产品管理员在成员授权中设置 |
| DelegatedRole / delegated_roles | T, source_role_id U, target_role_id U, kind ASSIGN/MANAGE | PK(T,source_role_id,kind,target_role_id)，双 FK 角色，索引(T,target_role_id,kind)。禁止自指，来源仅自定义，目标排除 ADMIN，MANAGE 仅自定义 |
| DelegatedPermission / delegated_permissions | T, source_role_id U, permission_code text | PK(T,source_role_id,permission_code)，FK 到自定义角色与可配置目录；索引(T,permission_code)。不把可授予集合加入本人操作集合 |
| RoleSession / role_sessions | T, client_id text, session_ref char(64), membership_id U, role_id U?, grant_id U?, context_version V, authz_version V, admin_version V, expires_at D, closed_at D? | PK(T,client_id,session_ref)，FK 到档案、角色、授权，索引(T,membership_id,closed_at)、(T,expires_at)。未选两 ID 为空，ADMIN 仅 role_id，其余需同人同角色授权。过期清理可在访问时惰性执行，不轮询成员 |
| StoreDefault / store_defaults | T, store_id U, assignee_membership_id U?, reviewer_membership_id U?, assignee_name_snapshot text?, reviewer_name_snapshot text?, revision V | PK(T,store_id)，FK 门店、两项档案。各姓名与 ID 同空或同有，允许两项相同。分别索引(T,职责关系,store_id)。无行表示均未设，版本 0，首次写 CAS 插入 |
| Departure / departures | T, id U, membership_id U, mode NORMAL/EMERGENCY, status OPEN/DONE, revision V, started_by U, started_at D, completed_by U?, completed_at D?, result jsonb? | PK(T,id)，唯一(T,membership_id)，目标和操作人 FK 档案，索引(T,status,started_at)。DONE 同时具备完成时间、操作人和结果。异常场景明确补办时建记录，单纯实时清理只留审计 |

初始化写权限只开放固定种子路径。M3-S01 先建保护触发器，M3-S02 在同一空库基线补齐由目录生成的固定版本初始化函数 `seed_builtin_v1(T)`。函数显式使用 SECURITY DEFINER，仅接受租户标识，归属独立、不可登录、仅可维护种子的数据库所有者角色，固定可信 search_path、限定表名、收回 PUBLIC 执行权，只授运行账号 EXECUTE。保护触发器按 SECURITY INVOKER 执行并检查 current_user，仅在该所有者身份和已锁定 seed_version=0 时允许写入本版固定内置定义及其权限边。运行账号不能直接改内置数据或回退种子版本。函数内核对完整角色权限向量并推进版本，字典规则在同一事务内首次执行，任一失败全部回滚。未完成初始化的租户不开放授权。这里是数据库访问边界，不给产品新增角色。

三列 FK 指 `(tenant_id,membership_id,account_id)`。其他人员 FK 用 `(T,membership_id)`。角色表与权限目录只允许初始化程序创建或修订系统定义，业务写路径检查 kind，内置项、内置角色边、内置角色为来源的委派写入在数据库层用触发器拒绝普通应用写。产品管理员动态映射，永不插入 member_grants。跨表规则用事务检查并在关键身份边加约束触发器（Grant 目标种类、Session 的成员与角色匹配、委派边目标），不以 PostgreSQL CHECK 查询其他表。部分索引、NULLS NOT DISTINCT 和触发器单独进入目标 constraints.sql 和新基线，测试不能仅靠 Prisma validate。

## 存量模块的目标列

用 `P(x)` 表示 `x_membership_id U + x_account_id U + x_name_snapshot text`，前两列与 T 组成上述三列 FK。名字由服务端写入，改派只更新当前职责组。可选组全空或全有。无前缀时直接用 membership_id/account_id/name_snapshot。业务 DTO 不暴露额外账号字段。删除 Role、旧 Scope、UserStoreRole、SupervisorScope、Store.roles、单店长索引，`regions`、`stores` 保留原层级、启停、代码唯一及路径索引。删除区域前检索下级、门店和有效范围引用，撤销授权时审计快照后删除其范围行。

| 表 | 字段与依赖变更 | 索引与行为 |
|---|---|---|
| voice_memos、memo_cards | creator_user_id、handover_target_user_id 分别替换为 P(creator)、可空 P(handover_target)，handover_acked_by 换可空 P(handover_acked_by) | (T,creator_membership_id,created_at)、(T,handover_target_membership_id)，保留每租户 client_msg_id 唯一，重放复核关系及原始内容 |
| inspection_sessions | supervisor_user_id → P(supervisor)，submitted_by_user_id → P(submitted_by) | (T,supervisor_membership_id,ai_status,store_id)，提交人独立不可改。stable_inspection_input 对应替换，保留 client_msg_id 唯一 |
| inspection_cards、inspection_card_targets | 可空 P(assignee)，任职、账号、姓名全空或全有，不存人选来源。派单时与正式任务原子写入相同执行人快照，后续转派不改卡片。目标人由 user_id 改无前缀 P | 唯一(T,card_id,membership_id)，索引(T,membership_id)。首次 AI 快照不可改，确认复核人进入实际任务和审计 |
| voice_memos、inspection_sessions 的 AI 批次 | 各增 ai_role_id U、ai_grant_id U、ai_operation text，FK 角色、授权、目录。以原作者或原提交人为业务发起者，重试另存 P(ai_actor) | 受理或人工重试同时保存本批执行主体，Worker 与 Watchdog 都从库读，按 ai_retry_count 核对迟到结果，保留执行预算触发器 |
| action_items | P(creator)、P(assignee)、P(reviewer) 替换账号关联。保留状态、证据、revision、sop_snapshot、source_type/id 和不可改首次期限 | 两职责分别 (T,职责关系,status,deadline_at)、(T,store_id,职责关系,status)，独立建计划唯一(T,creator_membership_id,client_msg_id)，同步 stable_action_create_receipt。保留 one_direct_memo_action 与 inherit_sop |
| action_item_logs、system_audit_logs | 日志 P(operator)，审计可空 P(operator)（仅系统任务允许空），审计增 role_id U?、context_version bigint?、target_membership_id U?。metadata/meta 对交接写 kind、storeId、from/to 各含 membershipId、accountId、name 和 previousRevision | 审计增 (T,target_membership_id,created_at)、(T,resource_type,resource_id,action)，不得用账号或名字做交接证明。保留请求 ID、前后值、授权与离职结果，不存令牌或原始语音 |
| notification_logs | user_id 改无前缀 P。收件与实际接任人都按关系，保留频道、场景、日期、状态、错误及微信白名单 | 唯一(T,membership_id,channel,scene,biz_id,biz_date)，索引(T,membership_id,channel,is_read,created_at)、(T,channel,send_status,created_at)。订阅意愿与模拟接收状态同样按关系分区 |

业务表变更均同步更新 SQL 条件、Prisma getter、测试工厂、序列化与审计 JSON 读取器。增加 `system_audit_logs` 的确认成功回执，action=TASK_CONFIRMED、resource_type=CONFIRMATION、resource_id 为 confirmation_id，部分唯一 (T,resource_id) WHERE action='TASK_CONFIRMED'。metadata 含 request_hash、summary_hash、action_ids、operation、source_id、role_id 与原拟执行和复核关系，任何幂等重读仍受当前授权校验。无需增加业务任务状态。新增授权管理成功写入使用 system_audit_logs.idempotency_key uuid? 和 metadata 中的请求摘要，创建部分唯一索引 (T,operator_membership_id,action,idempotency_key) WHERE idempotency_key IS NOT NULL，保留 resource_id 供重读。

## 从零安装与再执行

1. M3-S01 在全新隔离库用单份目标基线建表与扩展约束，旧八段迁移只作建模依据，禁止先建旧结构再转授权。Prisma 副本与服务模型相同。验证 FK/触发器及所有索引，保留标签固定项、阈值、快照、AI 时限、revision 及交接审计。部署只允许确认的空库，发现原业务记录停止并核查前提。
2. M3-S02 实现 `ensureTenant(T)`。完成身份及订阅核验后，首次建档或显式初始化共用同一事务。先 INSERT tenant_authz ON CONFLICT DO NOTHING，再 FOR UPDATE。seed_version 为 0 才调用上述函数并整套写入，失败一起回滚。完成后置 1，重跑只校验系统定义、校验目录版本，缺项报错由受控版本更新处理。禁止每次登录按名称重跑 [旧 seed](../contracts/seed.sql)，否则租户改名后会重生旧标签。
3. 从[矩阵](03-permission-matrix.md)逐项建立固定目录和六个只读角色。五个业务码 PART_TIME、STAFF、MANAGER、SUPERVISOR、DIRECTOR，加 PRODUCT_ADMIN。只灌明确授予的可配置操作及管理员专属后台操作，派生条件和流程校验不单独发权。初始化委派集合、人员授权、门店及责任人均为空。租户字典 A 轨 7 类 30 项、B 轨 6 类 36 项，其他标签受保护。规则 loss_days/count=7/5，sop_days/stores/count=30/2/3，tag_limit=20。
4. 首位 IAM 已指定人员通过实时映射登录，选择产品管理员，空门店可查角色并创建根区域、首家门店。普通受邀人只得基础入口。授权使用目录返回的关系先建档，复验后添加业务角色，门店责任人可稍后配置。测试夹具仅在隔离库建甲乙企业、同账号不同关系、空店/同店多店长及自定义副本。禁止从环境名单生成任何授权。

## WX-03 · 微信意愿与投递增量

本节在 M3 空库目标模型之上追加。按 [WX-03 裁决](wx-03-adjustment.md) 受控升级权限目录。原种子版本 1 只作升级来源。新目录 84 项、预置关联 163 条，取消三项微信接收权限，同步清理自定义角色和委派引用。核验旧向量后事务内升级，推进授权版本，旧上下文失效。保留其余授权、角色、历史审计、字典和业务数据。新租户直接初始化新版本，运行账号不能改写内置权限或降级版本。只对已建立新 RBAC 基线的隔离库使用新增迁移，不覆盖历史脚本，不迁入旧 user_id 授权。同步 Prisma 两份模型、服务端租户隔离、额外约束、迁移检查、SQL 夹具、部署说明和指纹。

### 单条转派目录升级

2026-12-28 已实现[目录版本 3](../../server/prisma/migrations/202612280004_catalog_v3/migration.sql)。以版本 2 的 84 项为升级来源，按[目标矩阵](03-permission-matrix.md#单条转派目标矩阵)新增受控迁移，保留已执行的旧迁移。目标为 83 项权限、163 条内置关联，空库、新租户与存量升级后的预置向量一致。

1. 校验原目录、角色向量与授权版本。事务内移除 `delegated_permissions`、`role_permissions` 中的 `action.received.transfer` 引用，再删除该权限定义。仅向预置 DIRECTOR 补入 `action.transfer`，保留 SUPERVISOR 的原授权。
2. 自定义角色及委派原有 `action.transfer` 保留，按新边界执行。仅有旧码的角色或委派不自动获得新权，需要时由管理员重新授予。不得附带授予其他权限。历史授权审计及 `TRANSFER` 日志（含 REVIEWER）原样保留。
3. 升级目录种子版本，递增租户授权版本，使旧会话上下文和缓存重新核验。同步更新生成器、种子、预置校验、运行时版本检查和权限快照。校验失败整笔回滚，禁止应用账号直写预置项。任务表继续使用现有 revision 触发器。

| 对象 | 数据与约束 |
|---|---|
| wechat_subscription_receipts | 保存一次申请的幂等 ID、T、M、client_id、app_id、当前 session_ref、上下文版本、服务端签发的申请序号、场景与模板快照、有效期、结果摘要和处理状态。按本人申请，不以 store_id、entry、resource_id、resource_hash、业务版本或预览作为必要条件，不填虚构值。业务提交与回执相互独立。每次申请每模板一行，唯一 (T,M,request_id,template_id)。受理后按租户分页领取待核对行，队列仅传租户与记录 ID。核对完毕或过期后清理会话引用 |
| wechat_subscription_preferences | 当前意愿唯一 (T,M,client_id,app_id,scene,template_id)，用 binding_id 和申请序号限定本次同意。状态 PENDING、ALLOWED、DENIED、UNKNOWN，只有 ALLOWED 且绑定非空并一致才可投递。更新要求序号较新，异步核对只完成同序号待核对行。拒绝先阻断，43101 仅影响本次绑定与意愿版本，重绑必须新授权 |
| notification_logs | 保留原唯一键及 Delivery 枚举。增量记录实际发送来源、目标小程序及模板配置版本、意愿版本、绑定快照、尝试 ID、暂态重试数、凭证补发次数与 next_attempt_at。按租户、渠道、状态、下次尝试和 ID 分页。未知结果沿用 FAILED + DELIVERY_UNKNOWN，条件回写必须匹配尝试 ID。历史行无真实来源，禁止补发 |

两张新表按 T、M 复合归属，按三类场景白名单约束。真实事件创建时固定目标配置并关联当时的意愿序号。若同意仍待核对，先等该序号核对，不改用其他绑定。已核对的旧事件仅允许同一绑定、同一模板且最新意愿仍有效时投递。尝试开始时记录实际使用的意愿版本，后续重试不得换绑定或模板。已明确不合格的历史事件不因后续授权复活。所有表禁止存储微信 access_token、openid、AppSecret、原始 sid 或微信请求正文。仅运营所需脱敏字段可进入指标。迁移测试核对站内历史、未读位、旧模拟行及重复键，回退先停真发再回切应用，保留兼容列。
