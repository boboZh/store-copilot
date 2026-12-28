# 01　现状、模块边界及实施顺序

## 决策取舍

以 [12 月 27 日最新决策](../open-questions.md)和[当日 18:31 进度](../../roadmap.md)为准。SC-23、SC-24 已取消，无离企事件、成员定时核对或主动催交接。AI Watchdog 和通知扫描保留原业务目的。原接入手册的企业账号复用、人工禁止重邀、三组名单、原计划的单店长和督导管辖、旧契约的默认店长及首名督导均由 R1–R10 覆盖。其他历史结论继续有效，尤其 0.1.18 的延期、0.1.19 的跨店来源、0.1.20 的免扰和 0.1.21 的登录异常处理。保持备忘补卡等现有边界，不扩展 BI、消息代发、审批或 AI 成功后重拆。

```mermaid
flowchart LR
  W[Web 同源 Cookie] --> B[BFF 与 WebIdentity]
  M[小程序 Bearer] --> G[IamGuard]
  B --> I[身份与关系核验]
  G --> I
  I --> A[IAM 验签与五态]
  I --> V[IAM 关系核验与管理员身份]
  I --> C[当前会话和角色]
  C --> P[统一授权服务]
  J[AI 与通知 Worker] --> V
  J --> P
  P --> F[业务状态和责任校验]
  F --> D[(租户 Prisma 与限定 SQL)]
  D --> L[审计及提交后通知]
```

IAM 负责认证、成员、订阅和产品管理员身份。Store 以本次任职为主体，自主管理授权与业务条件。JWT 不装载本地角色。账号用于关联、姓名用于展示、关系用于确认人员、授权用于产生能力、流程记录用于证明责任。管理端和小程序按端展示同一目录，操作在所属端及其服务端入口执行。禁止将其他端会话或另一角色的范围合并进来。控制器只声明动作，服务层持有资源级判定，SQL 共享同一过滤定义，Worker 沿用同一资格判断。

## 对工作区代码的增补核对

以下路径相对仓库，服务模块相对 `server/src/modules`。与[原盘点](../store-rbac-inventory.md)合读，以下均为当前行为和拟替换边界。

| 现状证据与缺口 | 目标及实施归属 |
|---|---|
| `server/prisma/schema.prisma` 与契约副本相同。`202612250003_iam_profiles` 的两表使用 UUID 租户和账号复合键，业务表多为 varchar(64)。`202612210002_business` 与 constraints.sql 都有 one_active_manager | M3 统一租户列类型与复合外键，空库采用单一目标基线。保留 revision、不可变原始输入、标签及 SOP 约束。详见 [02](02-database-design.md) |
| `server/src/infra/prisma/tenant-query.ts` 自动注入租户、禁止嵌套写，单独处理多态外键。`prisma.service.ts` 显式暴露模型 getter，scopeModels 控制缓存失效，事务内拒绝嵌套 | M3 新表逐项接入、删旧 getter 和 SupervisorScope 特判。扩展只负责租户，操作与资源过滤由 [04](04-authorization-design.md) 承担。固定 SQL 仍限定在私有入口 |
| `auth/iam.service` 验签和回源查四版本，`infra/base-platform/iam-cache`（相对 server/src）缓存成员键仅账号、租户。`auth/bff-client` 和小程序校验严格响应，旧客户端可能直接拒绝新字段 | M4 同步 [身份契约](../../../integration/docs/iam-store-rbac/02-identity-contract.md) 的 Token、五态与关系核验。`auth/test-phone.controller`、mock fixtures、测试签发和 `server/src/config/check-iam.ts` 同步，生产禁用测试入口 |
| `auth/me.controller` 有按租户、账号、客户端、sid 和版本的建档合并与成功缓存。`auth/profile.service` 对邀请只做 skipDuplicates，查询使用账号路径。`members/member-directory` 用 active-batch 匹配账号，分页游标仅绑搜索摘要和条数 | M4 改按关系建档，核验独立于建档缓存。M5 动态人员和范围，游标绑定当前上下文，未命中不可判离企 |
| `auth/bff-session` 用 Redis CAS 标记轮换 RT、切企 move。`organization/organization-admin` 的 WebIdentity 校验两个预期身份头。`admin-web/src/utils/session-sync.ts` 已区分 role 变更，但 `miniapp/src/stores/user.ts` 仍本地 setView，`api/profile.ts` 校验枚举并根据管辖补角色 | M4 复用 BFF 认证及 CSRF，补 [05](05-session-design.md) 服务端版本。12 月 25 日迟到成功与迟到撤销分别回归。M5/M6/M8 逐页去角色分支 |
| `permissions/store-access.service` 对多绑定并集求门店，`organization/inputs` 固定 Role，`members/members.service` 管唯一店长和督导。profile、organization、tags、transfers 策略读环境，标签要求有店 | M3 按角色求范围，M5 拆开管理动作、区域层级与新店、门店调区、字典和规则。M9 移除名单配置和测试假设。无店产品管理员先建根区域后建店 |
| `prisma.service.ts` 中 reportPageIds 直接过滤作者、当前负责人及审计 JSON 的 to.userId，lossAlerts 从报损卡汇总，claimInspection 用当前用户条件 UPDATE 后 NOWAIT | M6 调整 SQL 到关系和操作范围，连同标签分页、汇总和可操作标志复验。M7 接手凭证改为关系。M8 通知扫描从有权范围取报损。避免只改 Nest Guard |
| `transfers/transfers.service` 预览按账号缓存，五分钟、每批 200 条写入，`transfers/transfers.controller` 另有 work 页面接口。`actions/responsibility` 和 `inspections/inspection-access` 依赖接手证明 | M6–M7 按关系和会话隔离两个入口，普通交接保留原确认步骤。离职按剩余量收口，旧成员无需在线。跨店建议在交接时即验全部来源 |
| `files/files.service` 以 operatorId 查上传审计，images 自算权限。`voice/voice-gateway` 和 `miniapp/src/features/voice/queue.ts` 的轨道与恢复依赖本地视角。`ai` 提示词、候选和写回分离，通知 daily、delivery、dispatch 分步决定接收者 | M8 将上传凭证、读图、断线与补传、AI 批次、去重、消息重试统一到关系和业务对象。[06](06-business-flow-design.md) 定义各入口细节 |
| `docs/contracts/test_iam_v1.py` 比较相邻仓库操作和组件，`test_contracts.py`、`test.sql`、SHA256SUMS 及两份 Prisma 有联动。`server/test/bff-rotation.spec.ts` 覆盖拒绝与凭证，`transfers.spec.ts` 的模拟不足以覆盖门店锁竞争 | 各任务同步变更相应契约，M9 复核全部指纹与联调。增加独立 PG 并发、双标签和迟到响应测试，见 [09](09-test-plan.md) |

## 交付策略

先构建空库及可单测的授权内核，随后接入真实 IAM 和按端的身份服务，再按管理、主业务、交接、外围业务切换路由。每个中间版本只在隔离环境验证已改造入口，未接入的读写、WebSocket、任务调度均默认关闭。M9 联验前不投放生产。每阶段的可构建措施、并行点和门禁见 [08](08-development-plan.md)。

## 微信专项 · 运行边界（2026-12-28）

参见[完整方案](../../../integration/docs/iam-store-rbac/08-wechat-subscription.md)。业务 API 独立部署并仅持 store-api 证书。后台同一容器、同一 Node.js 进程运行 AI 和通知，使用 store-worker 证书。微信凭据只注入通知模块，整个进程均在信任边界内。按 ENABLE_AI_WORKER 与 ENABLE_NOTIFICATION_WORKER 分别初始化和释放消费者，不能把通知的启动挂在 AI 就绪后。仅关闭 WECHAT_SEND_ENABLED 时保留站内。

独立队列、并发、下游超时和熔断，复用 Prisma 连接池和 Redis 服务。日扫、补队、意愿核验另限并发。禁止跨外部请求持有数据库事务。后台权限同时受证书、产品、操作与客户端授权约束。出现资源干扰、独立扩容、可执行工具 Agent 或强凭证隔离需求时用同镜像拆容器和证书。
