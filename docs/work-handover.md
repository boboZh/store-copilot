# 人员工作交接与待办转派

> 当前仓库尚未实现人员交接和单条转派。Web 未注册人员管理路由，小程序待办页仅为占位页，服务端未提供下列接口。本文记录目标流程与联调设计。

## 操作范围

PC 管理员进入「人员管理」，按姓名或门店查找原人员。每行代表一个人和一家有效门店。无有效绑定时，未结任务或待确认巡查上的姓名快照仍可用于查找。「无有效绑定」只说明本店绑定状态，不推断账号已离职。

选择「工作交接」，核对职责、数量、门店与接收人后确认。一批只涉及一种职责，兼任执行人和复核人的任务会分别计数。人员跨店或兼任多种职责时分开办理，核对各项余量。交接不改变账号、角色或门店绑定。

| 职责 | 可交接事项 | 接收人 |
| --- | --- | --- |
| 执行任务 | TODO、IN_PROGRESS_OR_VERIFY | 本店店长、管辖督导 |
| 复核任务 | TODO、IN_PROGRESS_OR_VERIFY | 管辖督导、本店执行总监 |
| 待确认巡查 | PENDING_CONFIRM | 管辖督导、本店执行总监 |

微信小程序「待办」仅列出本人执行或负责复核的未闭环任务。展开详情，有管辖权的当前复核人可选一名有效接收人并填写转派原因，允许转给自己。原执行人不在候选范围内。小程序没有批量入口、成员筛选或人员交接页面。

## 拟议联调接口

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

## 实现后的联调条件

当前 `server/prisma/schema.prisma` 仅定义审计表，仓库未提供业务迁移 SQL 或 `server/test/work.spec.ts`。以下配置和命令供实现后核对，当前执行 `prisma:deploy` 无法创建交接业务表。

- 服务端运行 `npm run prisma:generate`。全新空库可用 `npm run prisma:deploy` 应用原审计表基线和业务迁移。业务迁移包含冻结数据模型及其配套约束，不再重复执行 constraints.sql。已有库先检查实际结构和迁移历史，已存在的基线需核对后按 Prisma 基线流程登记。本次没有迁移现有业务库。
- Web 经 BFF 使用服务端托管的访问令牌，浏览器只持会话 Cookie。小程序沿用微信登录。SSO、成员与组织同步为联调前置依赖。
- 交接与转派复用[统一鉴权](contracts/README.md#登录切换及鉴权)。服务端以远程 JWKS 验签，使用只读 Redis 连接单次 MGET 五类状态。明确拒绝优先，仅缺失、损坏或 Redis 故障才通过内部凭证回源。双故障或回源不完整返回 503，禁止继续读写业务数据。
- 正式管理员权限码尚未接入。WORK_ADMIN_BINDINGS 按 tenantUUID:userUUID 配置企业级交接管理员，多个授权使用英文逗号分隔。默认拒绝，管理员还须有有效门店角色绑定。小程序令牌不能调用 PC 接口。接收资格依赖业务库的有效门店、角色和管辖范围，人员离职时需同步停用绑定。督导必须具有有效角色及覆盖对应门店或上级区域的管辖记录。
- PostgreSQL 集成测试需将 WORK_TEST_DATABASE_URL 指向已迁移的临时库，再在 server 运行 `npm test -- --runInBand test/work.spec.ts`。测试会写入随机租户样本，不连接生产库。
