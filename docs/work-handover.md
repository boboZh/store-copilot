# 人员工作交接与待办转派

> M1-S05 已实现服务端 PC 工作交接与人员查询。Web 人员管理页面、小程序待办与单条转派尚未实现。

## 操作范围

PC 管理员进入「人员管理」，按姓名或门店查找原人员。每行代表一个人和一家有效门店。无有效绑定时，未结任务或待确认巡查上的姓名快照仍可用于查找。「无有效绑定」只说明本店绑定状态，不推断账号已离职。

选择「工作交接」，核对职责、数量、门店与接收人后确认。一批只涉及一种职责，兼任执行人和复核人的任务会分别计数。人员跨店或兼任多种职责时分开办理，核对各项余量。交接不改变账号、角色或门店绑定。

| 职责 | 可交接事项 | 接收人 |
| --- | --- | --- |
| 执行任务 | TODO、IN_PROGRESS_OR_VERIFY | 本店店长、管辖督导 |
| 复核任务 | TODO、IN_PROGRESS_OR_VERIFY | 管辖督导、本店执行总监 |
| 待确认巡查 | PENDING_CONFIRM | 管辖督导、本店执行总监 |

微信小程序「待办」仅列出本人执行或负责复核的未闭环任务。展开详情，有管辖权的当前复核人可选一名有效接收人并填写转派原因，允许转给自己。原执行人不在候选范围内。小程序没有批量入口、成员筛选或人员交接页面。

## PC 交接接口

服务端按冻结契约提供以下接口。两者的响应均为 no-store。WEB Bearer 要求匹配 BFF_CLIENT_ID，BFF 会话写请求须携带正确的 Origin。WORK_ADMIN_BINDINGS 与组织管理授权独立，符合条件的 Web 管理员会获得 `work:handover`。

1. `GET /api/v1/transfers` 传 source_user_id、store_id 和 kind。返回完整 ids 和 version。空集合不可提交。
2. `POST /api/v1/transfers` 传 version、kind、完整 ids 和 target_user_id。返回 transferred。ids 不允许重复，顺序不限。交接一条复核任务的前提是预览范围内只有这一条。
3. 预览版本保存在租户和操作人隔离的 Redis 键中，有效期 5 分钟。提交重新核实门店、权限、接收资格、完整集合、每项状态和 revision。过期、重复、范围变化或接收人不合格返回 409，请重新预览。预览存储不可用时返回 503。若版本已消费而数据库提交失败，也需重新预览。
4. 交接写入使用可串行化事务和 `lockWorkStore`，在门店行上对 ACTIVE 状态做同值更新取得写锁。所有修改未结集合的新入口需在同一事务中遵循[门店锁约定](contracts/README.md#交接与任务权限)。巡查确认在条件更新后按契约使用 NOWAIT，不能直接沿用等待式加锁。交接只更新当前负责人和姓名快照，保留原提交人及原始输入。

## 页面联调接口

以下为页面专用接口，前缀为 `/api/v1/work`，使用服务端统一响应封装。页面接口与通用 API 分开定义。批量交接复用 [通用预览与提交规则](contracts/README.md#交接与任务权限)，页面的 version 绑定服务端保存的完整事项集合。

| 方法和路径 | 请求和响应 |
| --- | --- |
| GET /members | Web 管理员读取人员、门店、有效绑定角色和三类数量 |
| GET /handover | 查询参数 storeId、source、kind，返回 count、options、version |
| POST /handover | 同一范围加 target、version，返回 transferred |
| GET /mine | 小程序读取个人任务及 canTransfer |
| GET /mine/{id}/transfer | 获取当前执行人姓名、接收人选项及版本 |
| POST /mine/{id}/transfer | 提交 target、version、reason（1 至 300 字），返回 transferred |

kind 可取 ASSIGNEE、REVIEWER 或 PENDING_INSPECTION。人员与门店使用 UUID。提交时服务端重新检查权限、接收人和事项集合。版本过期或并发写入冲突返回 409，需重新核对。待办流转日志和巡查系统审计分别记录原人员、接收人、操作人及时间，与业务更新在同一事务中提交。

前三个 PC 接口已实现。人员列表支持可选的 storeId、keyword（姓名或店名）、pendingOnly（true 或 false），返回 items。每行包括 userId、name、storeId、storeName、roles、assigneeCount、reviewerCount、pendingInspectionCount。options 每项包括 userId 和 name。后三个小程序接口仍为设计说明。

## 联调条件

交接使用既有业务迁移和 revision 触发器，无需附加迁移。首次联调须准备已授予工作交接权限的 WEB 管理员。

- 服务端运行 `npm run prisma:generate`。全新空库可用 `npm run prisma:deploy` 应用原审计表基线和业务迁移。业务迁移包含冻结数据模型及其配套约束，不再重复执行 constraints.sql。已有库先检查实际结构和迁移历史，已存在的基线需核对后按 Prisma 基线流程登记。本次没有迁移现有业务库。
- Web 经 BFF 使用服务端托管的访问令牌，浏览器只持会话 Cookie。请求同时核对[页面账号与租户](contracts/README.md#管理端身份同步)，身份发生变化后必须重新预览。小程序沿用微信登录。SSO、成员与组织同步为联调前置依赖。
- 交接与转派复用[统一鉴权](contracts/README.md#登录切换及鉴权)。服务端以远程 JWKS 验签，使用只读 Redis 连接单次 MGET 五类状态。明确拒绝优先，仅缺失、损坏或 Redis 故障才通过内部凭证回源。双故障或回源不完整返回 503，禁止继续读写业务数据。
- 正式管理员权限码尚未接入。WORK_ADMIN_BINDINGS 按 tenantUUID:userUUID 配置企业级交接管理员，多个授权使用英文逗号分隔。默认拒绝。交接授权独立于组织管理和门店业务角色。交接人无需门店绑定，审计姓名优先使用有效绑定快照，无绑定时从当前企业 IAM 在职成员目录核实，无法核实时不提交。仅可办理交接，不因此取得任务正文、巡查内容或其他门店数据的浏览权限。小程序令牌不能调用 PC 接口。接收资格依赖业务库的有效门店、角色和管辖范围，人员离职时需同步停用绑定。督导必须具有有效角色及覆盖对应门店或上级区域的管辖记录。
- 本次使用临时 PostgreSQL 16 和 Redis 直接构造未结、已完成、已关闭任务和多种状态巡查，验证并发、回滚和审计。临时集成脚本未纳入仓库，现有 Jest 套件不包含这些交接场景。
