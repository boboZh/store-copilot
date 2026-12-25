# 门店智能填报与督导协同系统（Store Copilot）开发计划

> **依据文档**：《门店智能填报与督导协同系统 产品需求文档 PRD v0.3（v0.1 落地细节与边界规则定版）》、《统一身份认证与租户授权中心 POC 验证报告（2026-12-15）》、《门店店长与店员岗位职责说明》
> **修订日期**：2026-12-25（合规整改统一验收、行动计划独立新建与新店筹备复核销项、仅当前复核人可延期，见[业务契约 0.1.18](docs/contracts/README.md)）
> **规划范围**：以 **v0.1（MVP — 公有云 SaaS）** 完整落地开发为主，同时覆盖 **v0.2（AI 提效期）** 与 **v0.3（生态连接期）** 的架构预留与演进路线。**v0.1 前期不做私有化部署兼容方案**，待后续有私有化商业合同时再专项立项。

---

## 一、项目定位、产品线划分与明确边界

### 1.1 核心定位
面向连锁零售场景的 **AI 语音交互入口 + 轻量协同跟进闭环**，通过「全员智能语音记事本（工作流 A）」与「督导多维巡查与运营跟进（工作流 B）」双轨工作流，经由「极简 4 状态待办」打通 **录 → 拆 → 跟 → 聚** 闭环，全面承接督导作为“门店区域运营负责人”的 7 大核心职责。

### 1.2 三条产品线清晰拆解

| 产品线 | 终端形态 | 对应仓库目录 / 归属 | v0.1 核心职责 | 边界约定 |
| --- | --- | --- | --- | --- |
| **公共账号 / 租户管理底座（IAM）** | PC 端 + 认证服务 | 独立仓库并行开发（Spring Authorization Server） | 租户管理、子系统目录、全局用户管理、Web SSO（BFF + PKCE）、多租户切换、五类授权状态 Redis Key 与内部回源接口 | 负责多租户身份与订阅合法性，**不侵入具体业务组织与业务表 SQL 隔离** |
| **智能填报后台管理** | PC 端 + 业务后端 | `admin-web/` + `server/` | 组织层级（多级区域树/门店/生命周期/督导管辖范围）、人员角色多对多绑定（1 店最多 1 店长）、离职/调店/督导换区待办批量转交、两级 AI 标签字典管理与高频阈值配置 | **不做代理建号**（统一搜索底座已有成员绑定）；v0.2 扩展区域报表导出与 SOP 建议池评审 |
| **智能填报接入端** | 微信小程序 + 后端 AI Worker | `miniapp/` + `server/`（含内置 `AiModule` 与 BullMQ Worker） | 微信一键授权手机号登录与多租户选择/切换、双轨实时流式语音录入、AI 异步拆卡与站内确认下发、极简待办双端闭环与防打扰提醒 | **全链路不存原始录音文件**（端侧主动 `unlink`）；v0.1 不接短信验证与服务号（预留扩展口） |

### 1.3 严格边界清单（禁止越界实现）
开发过程中严格遵守以下“不做清单”，避免架构膨胀与需求蔓延：
- **不做 BI / 财务 / 收银明细**：营业额、来客数、客单价、毛利率、报损/薪资/能源/维修成本归属既有【收银子系统】；本系统不做报表、目标计算器、财务流水、水电抄表；v0.3 仅拉取只读异常提示条且不存明细。
- **不做商品与库存单据执行**：不直接操作商品上下架与库存调拨流转（v0.3 仅通过幂等适配器调用外部 API）。
- **不做 SOP 文档编审知识库**：仅收集「SOP 优化建议池」并回填采纳状态。
- **不做培训 LMS 系统**：仅在巡查评价中打「培训缺口」「储备人才」标签。
- **不做 HR 绩效核算**：不配置 KPI 权重公式、不在线打分、不核算绩效奖金（v0.2 仅输出客观履职事实底稿）。
- **不做食安硬件平台与重型项目管理**：食安闭环复用极简待办；新店筹备与行动计划不做甘特图或父子级联子计划。
- **v0.1 不做私有化部署兼容**：前期专注公有云 SaaS 交付，仅保持基础配置外置（环境变量/接口抽象），不为私有化编写额外适配代码。

---

## 二、仓库现状与系统技术架构

### 2.1 当前代码仓库现状（已核实基线）
`store-copilot` 根目录包含 5 个顶层目录，其中三大业务端均已初始化基础骨架：
- **`admin-web/`（PC 管理后台 — 已有骨架）**：
  - 实际技术栈：Vue 3 (`^3.5.47`) + TypeScript (`~6.0.3`) + Vite 8 (`^8.4.2`) + Element Plus (`^2.14.9`) + Pinia (`^4.1.0`) + Vue Router 5 (`^5.7.0`) + Axios (`^1.22.0`) + ESLint 10（Node.js `>=22.18.0`）。
  - 已具备：`src/pages/**/*.route.ts` 自动路由收集与基于 `meta.permission` 的路由守卫、统一布局与基础组件（`GcPage`、`GcDialog`、`GcAuth`、`useTable`）、Bearer Token 请求拦截器与 Pinia 用户权限状态骨架。
  - 待完善：接入公共底座 BFF/SSO 登录认证、业务页面及接口代理；同时注意评估三端 TypeScript/Vite 大版本跨度（5.5 / 5.8 / 6.0）的构建协作一致性。
- **`server/`（业务后端 + AI 编排 — 已有骨架）**：
  - 实际技术栈：**NestJS 11 + Fastify 5 + Prisma 6 + PostgreSQL + ioredis + Zod + Pino + Swagger + Terminus**（Node.js `>=22.18.0`）。
  - 已具备：基础工程配置、`prisma/schema.prisma` 核心固定枚举与 `SystemAuditLog` 表、统一响应包装、全局异常过滤器、请求上下文（`RequestContext`）与健康检查模块。
- **`miniapp/`（微信小程序接入端 — 已有骨架）**：
  - 实际技术栈：**uni-app 3 (`@dcloudio/uni-app` + `@dcloudio/uni-mp-weixin`) + Vue 3.4 + Pinia 2 + Vite 5 + TypeScript 5.5**（编译目标 `mp-weixin`）。
  - 已具备：`login`、`home`、`todo`、`mine` 四页目录骨架及基础 `request` / `storage` / Pinia store 封装。
- **`ai-service/`（预留空目录）**：
  - **v0.1 决策：不拆独立 Python 服务**。AI 编排逻辑以 `AiModule` 合并在 `server/`（NestJS）中，运行时通过 BullMQ 拆分为独立 Worker 进程，共享 Prisma 模型与 Zod 校验；`ai-service/` 保留为空目录，供远期若有重型 Python 算法需求时平滑外拆。
- **`docs/`（文档与契约目录）**：
  - 用于沉淀公共底座对接契约、OpenAPI 规范、数据库 DDL/Seed SQL、Prompt 规范与语音评测集。

### 2.2 已定型技术架构与组件选型

| 层级 | 定型选型 | 说明 |
| --- | --- | --- |
| **PC 后台 (`admin-web`)** | Vue 3 + TypeScript + Element Plus + Pinia + Vite（已有） | 严格执行 `typecheck` / `lint` / `test` / `build` 门禁 |
| **微信小程序 (`miniapp`)** | uni-app 3 + Vue 3 + Pinia + TypeScript（`mp-weixin`） | 使用 `uni.getRecorderManager().onFrameRecorded` 采集实时音频分片，经 WebSocket 发至后端转写；不依赖微信同声传译插件 |
| **业务后端与 AI 编排 (`server`)** | NestJS 11 + Fastify 5 + Prisma 6 + BullMQ + Zod | 单代码库、双进程部署（**API 进程** + **AI/通知 Worker 进程**），避免双栈维护与 Schema 漂移 |
| **实时流式 ASR** | **阿里云（NLS / Paraformer 实时识别）或百度实时流式 ASR**（M0 调研二选一，重点评估自定义热词） | 由 `server` 提供 WebSocket 代理转发至云 ASR（前端不存云厂商 AK/SK）；**不做 55s 强行切段**，小程序 `onStop` 主动 `unlink` 删除沙箱临时录音 |
| **公有云大模型** | OpenAI-compatible 公有云大模型（主模型 + 备模型双路配置） | 通过 `LlmRouterService` 实现超时控制、热切降级与熔断；Structured Outputs + Zod 严格白名单校验 |
| **数据与基础设施** | PostgreSQL + Redis + 私有桶 OSS/COS | PG 存业务数据；Redis 承载 BullMQ 队列、租户隔离业务缓存（`t:{tenantId}:...`）及连接 IAM 只读 ACL；OSS 私有桶仅存图片 `object_key`，动态签发短效读取 URL |

### 2.3 系统总体架构图

```mermaid
flowchart TB
    subgraph Clients["接入终端"]
        MiniApp["微信小程序 miniapp (uni-app 3)<br/>3 Tab(首页/待办/我的) + WS流式ASR + 草稿/弱网队列"]
        AdminWeb["PC 后台 admin-web (Vue 3)<br/>区域树 / 门店 / 1店1店长绑定 / 转交 / 标签字典"]
        BaseUI["公共底座 PC 端<br/>租户 / 子系统目录 / 全局用户"]
    end

    subgraph BasePlatform["公共账号 / 租户底座 IAM (Spring Auth Server)"]
        AuthSvc["SSO(BFF+PKCE) / 小程序换令牌 / TenantSwitchService<br/>RS256 JWKS + 内部权威回源接口"]
        IAMRedis[("IAM Redis<br/>五类授权状态 Key + 只读 ACL")]
    end

    subgraph CoreBackend["智能填报后端 server (NestJS + Fastify + Prisma)"]
        subgraph ApiProc["API 进程"]
            AuthGuard["IAM 验签 & 5-Key MGET & Fail-Closed 503<br/>+ Prisma 自动 tenantId 强隔离"]
            AsrGw["WebSocket 实时 ASR 转发网关"]
            BizMods["组织/区域树 / 标签字典 / 工作流A / 工作流B<br/>统一待办 / SOP高频聚合 / 私有桶签名"]
        end
        subgraph WorkerProc["独立 Worker 进程 (BullMQ)"]
            AiWorker["AI 异步拆卡 & 打标 Worker<br/>动态Prompt + 极简花名册 + Watchdog"]
            LlmRouter["LlmRouterService<br/>主备模型热切降级 + Prompt注入隔离"]
            CronNotify["09:00-09:30 分布式锁扫描 & 限速通知 Worker"]
        end
    end

    subgraph Infra["基础设施与外部服务"]
        DB[("PostgreSQL<br/>多租户业务库")]
        BizRedis[("业务 Redis<br/>BullMQ + t:{tenantId}:* 缓存 + 锁")]
        OSS[("私有桶 OSS/COS<br/>仅存图片 object_key")]
        ASR["云厂商实时流式 ASR<br/>(阿里云 / 百度 + 热词)"]
        LLM["公有云大模型 API<br/>(主 / 备 OpenAI-compatible)"]
        WX["微信开放平台<br/>getPhoneNumber / 订阅消息 / 内容安全"]
    end

    MiniApp <-->|WSS 实时音频分片 & 转写回传| AsrGw
    AsrGw <-->|流式 ASR + 热词| ASR
    MiniApp -->|HTTPS API| AuthGuard
    AdminWeb -->|BFF / HTTPS API| AuthGuard
    BaseUI --> AuthSvc

    AuthGuard -.->|JWKS / 回源 / 换令牌| AuthSvc
    AuthGuard -->|只读 ACL MGET 5-Key| IAMRedis
    AuthGuard --> BizMods

    BizMods -->|入队异步任务| BizRedis
    BizRedis --> AiWorker & CronNotify
    AiWorker --> LlmRouter
    LlmRouter <-->|HTTPS 主/备| LLM
    AiWorker --> DB
    BizMods --> DB & BizRedis
    BizMods -->|预签名上传 / 15-30m读取签名| OSS
    MiniApp -->|直传图片| OSS
    BizMods & CronNotify -->|内容安全 / 3类节点推送| WX
```

### 2.4 核心双轨业务时序图

```mermaid
sequenceDiagram
    autonumber
    actor Staff as 一线员工 / 督导
    participant MP as 微信小程序 (uni-app 3)
    participant Srv as server API 进程
    participant ASR as 云实时流式 ASR
    participant Worker as server AI Worker (BullMQ)
    actor Manager as 门店店长

    Note over Staff,MP: 工作流 A：全员语音记事（秒级上屏 + 异步打标 + 按需确认创建待办）
    Staff->>MP: 录音说话（边说边出字 + 可微调）+ 可选拍图
    MP<->Srv: WSS 实时传输 PCM 分片 / 实时回传文字
    Srv<->ASR: 代理转发流式音频（热词增强）
    MP->>MP: onStop 立即 unlink 删除沙箱临时录音文件
    Staff->>MP: 点击发送（上传图片至私有桶拿 object_key）
    MP->>Srv: POST /memos (文本 + object_key[] + storeId + clientMsgId)
    Srv-->>MP: 秒级返回「已记录」(ai_status=PENDING)
    Srv->>Worker: BullMQ 投递异步打标任务
    Worker->>Worker: 读 t:{tenantId}:tags:A + 门店生命周期 -> 调主/备 LLM -> 中文名映射 UUID
    Worker->>Srv: 落库 memo_cards + biz_tag_relations + 检查周报损高频预警
    Note over MP: 默认不自动生待办；异常/筹备/客诉卡片须经人工确认才创建待办

    Note over Staff,Manager: 工作流 B：督导巡查（异步多卡拆解 + 站内先确认再下发）
    Staff->>MP: 选门店(带生命周期) + 可选现场/远程(未选传null) + 长语音口述 + 拍现场图
    MP->>Srv: POST /inspections (文本 + object_key[] + inspect_mode?)
    Srv-->>MP: 返回 inspectionId (ai_status=PROCESSING)
    Srv->>Worker: BullMQ 投递多卡拆解任务（P95 目标 3~8 秒）
    Worker->>Worker: 读 t:{tenantId}:tags:B + 门店极简花名册 -> 多卡拆解(非null不覆盖inspect_mode)
    Worker->>Srv: 落库 inspection_cards (PENDING_CONFIRM) + 多目标人 + 标签关联
    Note over MP: 3档站内提示：停留页骨架屏轮询 / 切页顶部悬浮条 / 退出入红点入口
    Staff->>MP: 确认页微调标签/风险/责任人/日期/关联现场图/生待办开关 -> 点击「一键确认下发」
    MP->>Srv: POST /inspections/{id}/confirm (数据库原子 CAS 防重)
    Srv->>Srv: 仅对 generate_action=true 卡片批量创建 action_items(复制整改前现场图)
    Srv-->>Manager: 立刻展示在「我的待办」；仅食安红线触发即时微信订阅推送
```

---

## 三、核心领域模型与数据库设计草案

> **多租户强制隔离规范（三层防线）**：
> 1. **认证层（IAM 底座）**：NestJS AuthGuard 验签 RS256 JWT + 只读 Redis ACL 单次 `MGET` 校验五类状态 Key 与四层版本号 + 缺失回源 `POST /internal/iam/auth-state` + 双故障 Fail-Closed 返回 `503 AUTH_STATE_UNAVAILABLE`。
> 2. **业务数据层（Prisma 硬拦截）**：所有业务表必含 `tenant_id` 并建以 `tenant_id` 为前缀的复合索引；通过 **Prisma Client Extension** 从 `RequestContext` 自动注入/校验 `tenantId`，缺少租户上下文直接阻断查询，不依赖研发手动拼写。
> 3. **业务缓存层（Redis 命名空间）**：所有业务 Redis Key 统一封装 `t:{tenantId}:...` 前缀（如 `t:{tenantId}:tags:B`、`t:{tenantId}:sup_scope:{userId}`、`t:{tenantId}:inspect_status:{sessionId}`、`t:{tenantId}:loss_alert:{storeId}:{date}`），杜绝跨租户缓存覆盖。

### 3.1 公共底座契约模型（对齐 IAM POC 验证报告）
在公共底座并行演进至正式 V1 期间，冻结双方契约（存于 `docs/contracts/base-platform.yaml`），并在 `server/` 提供 `MockBasePlatformClient` 支持并行联调：
- **Web 端认证**：统一采用 IAM POC 已验证的 **SAS + BFF 机密客户端 + Authorization Code + PKCE (S256)**，客户端实现 Single Flight 刷新防并发重放吊销。
- **小程序端认证（手机号唯一入口 + 多租户选择）**：
  - 微信 `getPhoneNumber` 拿到手机号（**认证审核期间，开发/测试环境保留测试手机号模拟开关，过审后仅替换第一步换号接口**）→ 按手机号查底座 `global_account_id` 与所属租户列表。
  - **异常拦截**：手机号在底座不存在、或存在但未在智能填报绑定任何门店 → 提示「联系管理员添加账号」；账号已离职/停用 → 按统一错误码拒绝访问并提示。
  - **多租户自动路由**：仅属 1 个租户时后端默认选中并向 IAM 换发该租户独立 AT/RT；归属多个租户时登录后弹出租户选择页再进入系统；进入后在「我的」Tab 提供**切换租户**（调用 IAM `TenantSwitchService` 换发目标租户独立 AT/RT 并清空本地旧租户缓存）与**切换当前门店/角色视角**入口。
  - **外键约定**：业务表所有用户外键一律存底座不可变的 **`global_account_id`**，绝不以手机号字符串作为业务外键。
- **实时失活联动**：依托 IAM 五类 Redis Key 严格版本号校验，底座停用员工或移除成员后下一次请求即时返回 `401`，不等待 AccessToken 自然过期。

### 3.2 智能填报核心表设计

| 模块 | 表名 | 关键字段设计 | 核心约束与业务规则 |
| --- | --- | --- | --- |
| **组织与门店** | `regions` | `id`, `tenant_id`, `parent_id`, `path`（物化路径如 `/r1/r12/`）, `name`, `sort_order`, `status` | `parent_id` 和 `path` 创建后不可变。`path` 建前缀索引，支持多级区域树无递归展开与新店自动继承管辖权 |
| **组织与门店** | `stores` | `id`, `tenant_id`, `region_id`, `store_code`, `name`, `lifecycle_stage` (`PREPARING` / `RAMP_UP` / `REGULAR`), `status` | 门店生命周期由本系统独立维护，选店时自动注入 AI 上下文 |
| **人员与权限** | `user_store_roles` | `id`, `tenant_id`, `user_id`（底座 `global_account_id`）, `user_name_snapshot`, `store_id`, `role_code` (`PART_TIME` / `STAFF` / `MANAGER` / `SUPERVISOR` / `DIRECTOR`), `status` | 支持员工-门店多对多（兼容兼职支援、跨店管理）；**严格 1 店最多 1 名在职店长**（部分唯一索引：`UNIQUE (tenant_id, store_id) WHERE role_code = 'MANAGER' AND status = 'ACTIVE'`），筹备期允许 0 店长 |
| **人员与权限** | `supervisor_scopes` | `id`, `tenant_id`, `user_id`, `scope_type` (`REGION` / `STORE`), `scope_id` | 结合 `regions.path` 展开全部管辖门店并缓存至 `t:{tenantId}:sup_scope:{userId}`；同时支撑督导在工作流 A/B 选店隔离 |
| **两级标签字典** | `tag_categories` | `id`, `tenant_id`, `workstream` (`A` / `B`), `code`, `name`, `is_system_fixed` (`true`) | A 轨 7 项固定大类（含 `其他备忘`）；B 轨 5 项核心主题 + 第 6 项兜底大类 `其他巡查事项` |
| **两级标签字典** | `tag_items` | `id`, `tenant_id`, `category_id`, `name`, `prompt_hint`, `status` (`ENABLED` / `DISABLED`), `sort_order`, `is_default_other`, `counts_as_loss` | **ID 不可变**；同租户同大类下 `name` 唯一（供大模型输出标准中文名反查 UUID）；**每个一级大类下均预置 1 条不可删禁的系统 `其他` 标签**；每类启用态标签设上限（如 ≤ 20） |
| **统一标签关联** | `biz_tag_relations` | `tenant_id`, `biz_type` (`MEMO_CARD` / `INSPECTION_CARD` / `ACTION_ITEM`), `biz_id`, `tag_item_id` | **1 张统一关联表替代 JSONB**，建 `(tenant_id, biz_type, biz_id)` 与 `(tenant_id, biz_type, tag_item_id)` 复合索引，支撑已停用标签筛选、SOP 高频聚合及 v0.2 统计 |
| **自由词沉淀** | `tag_free_keywords` | `id`, `tenant_id`, `category_id`, `keyword`, `hit_count`, `promoted_tag_id`, `status` | 按所属大类统计高频 `free_keywords`，支持后台一键“转正”为该大类下的标准 `tag_items` |
| **工作流 A** | `voice_memos` | `id`, `tenant_id`, `client_msg_id`（租户内唯一幂等键）, `store_id`, `store_lifecycle_snapshot`, `creator_user_id`, `creator_name_snapshot`, `handover_target_user_id`（日常交接可选 `@接收人`）, `content_text`, `image_urls` (JSONB，存 OSS `object_key[]`), `ai_status` (`PENDING` / `SUCCESS` / `FAILED` / `MANUAL`), `ai_retry_count`, `ai_error_msg`, `created_at` | **无音频字段**；`client_msg_id` 保障弱网重发幂等；AI 失败完整保留原文 |
| **工作流 A** | `memo_cards` | `id`, `tenant_id`, `memo_id`, `category_id`, `free_keywords` (JSONB), `risk_level` (`FOOD_SAFETY_REDLINE` / `NORMAL_ISSUE` / `NEUTRAL` / `POSITIVE`), `extracted_entities` (JSONB), `routing_target` (`HANDOVER` / `STORE_ACTION` / `PRODUCT_POOL` / `PREP_ACTION` / `ARCHIVE`), `action_item_id`, `is_manual_classified`, `handover_acked_at`, `handover_acked_by` | 二级标签存 `biz_tag_relations`；仅指定接收人可标记已阅；记录转为待办的关联 |
| **工作流 B** | `inspection_sessions` | `id`, `tenant_id`, `client_msg_id`, `store_id`, `store_lifecycle_snapshot`, `supervisor_user_id`, `supervisor_name_snapshot`, `inspect_mode` (`ONSITE` / `REMOTE` / **`NULL`**), `raw_text`, `image_urls` (JSONB，存 `object_key[]`), `ai_status` (`PROCESSING` / `PENDING_CONFIRM` / `CONFIRMED` / `FAILED`), `confirmed_at`, `created_at` | **未选巡查方式传 `NULL`**，AI Worker 仅在 `NULL` 时回填（解析不出默认 `REMOTE`），用户手动选择则非 `NULL` 绝不覆盖；拆完先落 `PENDING_CONFIRM` |
| **工作流 B** | `inspection_cards` | `id`, `tenant_id`, `session_id`, `category_id`, `free_keywords` (JSONB), `risk_level`, `summary`, `generate_action` (Boolean), `suggested_action_type`, `assignee_user_id`, `assignee_name_snapshot`, `deadline_at`, `evidence_image_urls` (JSONB，整改前现场图 `object_key[]`), `extracted_entities` (JSONB), `card_status` (`PENDING_CONFIRM` / `CONFIRMED` / `DISCARDED`), `action_item_id` | `generate_action` 区分纯归档评价（如正向表扬/储备人才）与生单待办；确认页可改标签、风险等级、责任人、日期、关联现场图、摘要、剔除或手动新增卡片 |
| **多目标人关联** | `inspection_card_targets` | `id`, `tenant_id`, `card_id`, `user_id`, `user_name_snapshot` | 支持单张「人员与梯队」卡片同时关联多名被评估人（如同时表扬店长与提名副店长/店员为储备人才） |
| **统一极简待办** | `action_items` | `id`, `tenant_id`, `store_id`, `source_type` (`MEMO` / `INSPECTION` / `MANUAL`), `source_id`, `category_id`, `action_type` (`COMPLIANCE_FIX` / `ACTION_PLAN` / `SOP_SUGGESTION` / `NEW_STORE_PREP`), `status` (`TODO` / `IN_PROGRESS_OR_VERIFY` / `DONE` / `CLOSED`), `risk_level`, `title`, `description`, `evidence_image_urls` (JSONB，整改前现场图 `object_key[]`), `creator_user_id`, `creator_name_snapshot`, `assignee_user_id`, `assignee_name_snapshot`, `reviewer_user_id`, `reviewer_name_snapshot`, `original_deadline_at`（首次截止日，永不覆盖）, `deadline_at`（当前生效截止/复盘日）, `defer_count`（延期次数）, `client_msg_id`、`create_payload_hash`（仅独立创建行动计划时记录提交标识与初始请求摘要，按租户、创建人、提交标识唯一）, `completed_at`, `close_reason` | **极简 4 状态**。响应中的 `is_rejected` 由状态和流转日志计算，不落库。`已超期` 按 `NOW() > deadline_at AND status IN (TODO, IN_PROGRESS_OR_VERIFY)` 实时计算；平级独立待办，不做父子级联子计划；保留全员姓名快照防离职/调店断裂 |
| **待办流转日志** | `action_item_logs` | `id`, `tenant_id`, `action_item_id`, `log_type` (`PROGRESS` / `SUBMIT_VERIFY` / `APPROVE` / `REJECT` / `DEFER` / `TRANSFER` / `CLOSE`), `operator_user_id`, `operator_name_snapshot`, `content_text`, `image_urls` (JSONB，整改后照片 `object_key[]`), `meta` (JSONB), `created_at` | 记录整改后照片及筹备说明提交、复核通过或打回、直接销项、进展与复盘记录、统一延期审计、改派与离职批量转交 |
| **站内提醒与推送** | `notification_logs` | `id`, `tenant_id`, `user_id`, `channel` (`IN_APP` / `WECHAT_SUBSCRIBE`), `scene` (`FOOD_SAFETY_DISPATCH` / `VERIFY_PENDING` / `OVERDUE_ALERT` / `DUE_SOON` / `REVIEW_DAY` / `VERIFY_REJECTED` / `FOOD_SAFETY_COMPLAINT` / `LOSS_FREQ_ALERT`), `biz_type`, `biz_id`, `biz_date`, `title`, `is_read`, `send_status`, `error_msg`, `sent_at` | 按 `(tenant_id, user_id, channel, scene, biz_id, biz_date)` 唯一索引去重；同时支撑首页右上角小铃铛站内消息列表 |

### 3.3 固定枚举与预置初始化字典（Seed Data）
系统租户初始化时须自动写入 PRD 第 5 章完整字典，并为**每个一级大类均预置 1 条系统保护的 `其他` 标签（`is_default_other = true`）**：
1. **工作流 A 一级大类（7 项固定）与二级标准标签（23 项预置 + 各大类兜底 `其他`）**：
   - `日常交接`：班次交接、物资/备料提醒、临时通知
   - `报损与库存`：操作破损、过期/变质报损、盘点差异、库存告急/缺货、下架品余量
   - `设备与现场异常`：收银/IT 故障、制餐/冷链设备故障、水电/能耗异常、门店设施维修
   - `产品与动销反馈`：新品顾客反馈、产品口味/品质、滞销/难卖
   - `客诉反馈`：食安/异物客诉、服务态度客诉、出餐/配送客诉、价格/活动客诉
   - `新店筹备`：物料/设备到货、跨部门对接、人员到岗/培训、开业活动筹备
   - `其他备忘`：其他（+ `free_keywords`）
2. **工作流 B 一级主题（5 项核心 + 1 项兜底）与二级标准标签（30 项预置 + 各主题兜底 `其他`）**：
   - `经营与成本`：营收/客流异常、客单价/连带、会员转化、报损偏高、能耗/维修异常、排班/人效
   - `产品与库存`：新品上架/推销、区域动销难易度、产品口味/品质、滞销/拟下架、下架清库、订货/缺货
   - `标准与食安`：效期/食安红线、先进先出(FIFO)、产品存储合规、周日清/卫生、设备维保、陈列规范、出餐/收银效率、SOP 执行偏差
   - `人员与梯队`：工作状态/正向表扬、排班调度能力、团队带教、培训缺口、储备人才、人员稳定/流失风险
   - `新店开业支持`：开业运营辅导、跨部门对接、招培进度、开业活动执行
   - `其他巡查事项`（大类未命中兜底）：其他（+ `free_keywords`）
3. **辅助固定枚举（严格约束）**：
   - 角色枚举（5 类）：`PART_TIME`（兼职）/ `STAFF`（店员）/ `MANAGER`（店长，1 店最多 1 人）/ `SUPERVISOR`（督导）/ `DIRECTOR`（执行总监）
   - 风险/情绪倾向（4 级）：`食安红线（高危）` / `一般异常` / `中性常规记录` / `正向表扬`
   - 巡查方式（2 项，创建时可为 `NULL`）：`现场巡店` / `远程复盘`
   - 门店生命周期状态（3 项）：`筹备期` / `开业爬坡期` / `常规运营期`
   - 跟进待办类型（4 类）：`合规整改` / `经营行动计划` / `SOP 优化建议` / `新店筹备跟进`
   - 跟进待办状态（4 态）：`待处理` / `处理中（合规整改显示待验收，筹备提交后显示待复核）` / `已完成` / `已关闭（无效或不采纳）`

---

## 四、分模块开发规划（v0.1 MVP 详细拆解）

### 4.1 公共账号 / 租户管理底座对接
- **PC 端 SSO**：对接 IAM 底座的 SAS + BFF + PKCE (S256)，浏览器仅持 HttpOnly/Secure/SameSite Cookie，BFF 托管客户端密钥与 RT（Single Flight 刷新）。
- **小程序端认证**：等小程序认证过审开通 `getPhoneNumber` 后补全微信换号链路；开发/测试阶段通过非生产环境测试手机号开关跑通「查底座 → 校验在职与绑定门店 → 单租户直进 / 多租户选租户换发 AT/RT → 我的页调 `TenantSwitchService` 切租户」完整闭环。
- **业务端 AuthGuard 复刻**：`server/` 使用 `jose` 验签 IAM 远程 JWKS + 使用只读 Redis ACL 账号单次 `MGET` 五类授权状态 Key + 缺失/故障调用 `POST /internal/iam/auth-state` 回源 + 双故障严格返回 `503 AUTH_STATE_UNAVAILABLE`。
- **并行开发策略**：`server/` 抽象 `BasePlatformClient`（提供 `MockBasePlatformClient` 与 `HttpBasePlatformClient`），并与底座团队对齐 V1 回源延时预算及 Outbox 撤销传播容忍窗口。

### 4.2 业务后端（`server/`）

#### 1. 多租户隔离与权限数据范围模块
- **Prisma 强制租户隔离**：封装 Prisma Client Extension，自动注入/强校验 `tenantId`。
- **区域树与督导管辖展开**：按 `regions.path` 前缀查询展开督导管辖门店集合并缓存至 `t:{tenantId}:sup_scope:{userId}`（组织/管辖变更时主动删除缓存）。督导在工作流 A 与工作流 B 选店均读取 `supervisor_scopes`。
- **调店历史数据严格隔离**：所有门店业务查询严格校验当前在职门店归属——员工调店后不可再看原门店历史敏感数据，新任店长完整接手原门店历史记录；历史操作留痕统一展示 `*_name_snapshot`。

#### 2. 组织、人员绑定与全场景批量转交模块
- **区域树不支持移动节点或子树**。创建时选择上级区域，顶级区域的 `parent_id` 为 `null`，服务端生成 `path`。创建后不得更换上级、升为顶级或将顶级区域挂到其他区域下。普通编辑仅允许修改名称和同级排序，启停单独操作，不改写自身或后代路径。仅可删除无子区域、无关联的空区域。同租户同一上级下新建或改名重名时，服务端按写入顺序给后来的名称追加序号，如华北区、华北区（2）、华北区（3）。
- 门店档案 CRUD（含生命周期状态切换与审计）。区域和门店普通资料按最后成功提交的字段覆盖，无需前端计算差异。普通编辑忽略启停状态和门店所属区域，启停与门店调区分别通过独立操作完成。督导换区通过调整管辖范围和工作交接处理，区域层级保持不变。
- 成员绑定管理：调底座搜索已有成员 → 绑定门店与 5 类角色；严格校验单店最多 1 名在职 `MANAGER`。绑定创建后成员、门店、角色固定，仅允许启停。调店或换岗需停用旧绑定并新建或重新启用目标绑定。
- **人员变动时的工作交接**：企业管理员在 PC「人员管理」中办理离职、调店或督导换区交接。按原人员、门店和职责分批处理，原人员已停用或解绑时仍可通过未结事项的人员 ID 和姓名快照找到记录，无需本人登录。
  1. **执行任务**：将原执行人（`assignee_user_id`）名下未闭环待办转给本店店长或管辖督导。
  2. **复核任务**：将原复核人（`reviewer_user_id`）名下未闭环待办的复核职责转给管辖督导或本店执行总监，执行人不变。
  3. **待确认巡查**：仅移交 `PENDING_CONFIRM` 巡查，接收人限管辖督导或本店执行总监。
- **交接范围与审计**：每次交接所选门店和职责下的全部未结事项。待办仅限 `TODO`、`IN_PROGRESS_OR_VERIFY`，兼任执行和复核时分别计数、分别办理。交接不改变账号、角色或门店绑定。提交时复核权限、接收资格和预览范围，发生冲突时整批回滚并提示重新确认。待办写入 `TRANSFER` 日志，巡查写入系统审计，保留原人员、接收人、操作人及时间。

#### 3. 标签字典、自由词与租户规则配置模块
- 一级大类只读；二级标签增改、排序、启停（系统 `is_default_other` 标签禁止删除/禁用；每类启用态二级标签设上限如 ≤ 20；同租户同大类下名称唯一）。
- 标签变更即刻失效 `t:{tenantId}:tags:{A|B}` 缓存，做到**后台配置即刻生效、无需发版**。
- 自由词高频列表查询与「一键转正入所属大类二级标签」接口。
- 智能填报 PC 端「标签字典与规则」按企业配置。仅 A 轨报损与库存的普通二级标签可开启「计入报损预警」，操作破损、过期/变质报损默认开启，新增标签默认关闭，按 ID 识别。
- 租户级阈值配置：单店周报损频次预警阈值（默认近 7 天 ≥ 5 张报损卡）、SOP 高频共性问题判定阈值（默认近 30 天 ≥ 2 店累计 ≥ 3 次）。

#### 4. 文件存储（OSS 私有桶）与小程序内容安全模块
- **上传预签名**：前端请求上传预签名 URL 时，后端强校验登录态、限制 `Content-Type: image/*`、单张 ≤ 5MB、强制对象前缀 `{tenantId}/{bizType}/{yyyyMMdd}/`，数据库仅存 `object_key`。
- **私有桶访问签名**：列表/详情接口返回时，后端批量将 `object_key` 签发为 **15~30 分钟有效期的临时签名 URL**（附带图片缩略图处理参数）。
- **微信内容安全**：接入微信 `msgSecCheck`（文本）与 `mediaCheckAsync`（图片异步回调），满足微信小程序上线审核合规要求。

#### 5. WebSocket 实时流式 ASR 转发网关
- `server/` 提供鉴权 WebSocket 网关，接收小程序端 `RecorderManager.onFrameRecorded` 实时推上来的 PCM 音频分片，转发至云厂商实时流式 ASR（阿里云或百度，携带租户热词配置），并将增量/修正文字实时回传前端上屏。
- 网关全程仅在内存流式转发，**绝不落盘存储音频文件**。

#### 6. 工作流 A：全员语音记事、可见性边界与分流模块
- `POST /api/v1/memos`：按 `(tenant_id, client_msg_id)` 幂等防重；仅落库文本与 `object_key[]`，秒级返回并入 BullMQ 队列。
- **门店内可见性边界**：
  - `日常交接`：同门店在职全员（兼职/店员/店长）可见，支持可选 `@指定接收人` 重点站内提醒与仅限仍在本店任职的指定接收人标记已阅，公共交接不记已阅；
  - `报损与库存`、`设备与现场异常`、`产品与动销反馈`、`客诉反馈`、`新店筹备`：仅创建人本人 + 本店店长 + 管辖督导可见；
  - `其他备忘`：仅创建人本人可见。
- **先确认再创建待办**。门店取消独立新建待办入口，个人提醒记为备忘，班次事项使用交接板。录入、拆卡、交接、统计及风险提醒不额外确认，也不自动生单。需要落实责任和期限时，作者、有权查看该卡的本店店长或管辖督导可对设备与现场异常、新店筹备、客诉反馈卡点击「转为待办」。
  - GET /api/v1/memo-cards/{id}/action-options 查询候选人和默认值。核对标题、说明、责任人、截止时间和可选图片后，点击「确认创建」才 POST /api/v1/memo-cards/{id}/actions。取消不创建。默认次日北京时间 23:59 截止。
  - 店长执行、管辖督导复核。缺一方时另一方自留，两者均无则保留原卡、拒绝创建。允许区域和直辖授权重叠。有效督导按账号 ID 去重、升序排列，取查询列表第一人，不要求用户选择督导，不新增单店唯一督导约束。
  - 仅作者可勾选原图，原记事单卡默认全选，多卡默认不选。非作者只能另传图片或不附图。待办仅展示确认附带的证据，不开放原记事。作者仍可取消全部图片。
  - 同一租户同一卡片一生只生成一条直接待办。并发或重发均不得重复创建。已关联时按权限查看原待办，完成或关闭后也不能再生成。设备与现场异常、客诉转为 `COMPLIANCE_FIX` 后按第 8 项提交并验收。筹备转为 `NEW_STORE_PREP`，按第 8 项复核销项。既有待办变更执行人称「转派」，需明确确认。
- **风险提示**。高危食安客诉卡标红置顶，自动写店长和管辖督导的 FOOD_SAFETY_COMPLAINT 站内通知。单店按北京时间含今天的最近 N 个自然日统计命中报损标签的不同卡片，同卡多标签或多件商品只计一次，同一记事多卡分别计数。纯库存不计入。达到阈值（默认 7 天 ≥ 5 张）即展示督导门店角标并写 LOSS_FREQ_ALERT，每店每位接收人每日一次，低于阈值撤角标。两类提醒均不发微信订阅消息。
- **失败兜底**。保留原文和图片，支持重试 AI 解析或手动选择一、二级标签归类。详见[业务契约 0.1.10](docs/contracts/README.md)。

#### 7. 工作流 B：督导巡查与站内确认下发模块
- `POST /api/v1/inspections`：自动附带门店当前 `lifecycle_stage`；**巡查方式前端未选时传 `null`**，已选则传 `ONSITE` 或 `REMOTE`。
- `GET /api/v1/inspections/:id` & `GET /api/v1/inspections/pending-confirm-summary`：状态优先读 Redis 短缓存（`t:{tenantId}:inspect_status:{id}`），支撑停留页短轮询（1.5s~3s 退避）、全局顶部悬浮条与首页红点入口。
- `PATCH /api/v1/inspections/:id/cards/:cardId` & `POST /api/v1/inspections/:id/cards`：确认页支持修改一/二级标签、风险等级、`generate_action` 开关、待办类型、责任人、多目标人、日期、勾选关联现场图、摘要文本、剔除误拆卡片及手动新增兜底卡片。
- `POST /api/v1/inspections/:id/confirm`（数据库事务 + 原子 CAS 防重）：
  - 事务首句执行 `UPDATE inspection_sessions SET ai_status='CONFIRMED', confirmed_at=NOW() WHERE id=$1 AND tenant_id=$2 AND ai_status='PENDING_CONFIRM'`，仅受影响行数为 `1` 时继续执行，彻底杜绝双击/弱网重发导致重复派单。
  - 仅对 `generate_action = true` 的有效卡片批量生成 `action_items`（同步复制 `evidence_image_urls` 与 `biz_tag_relations`）；纯归档卡片（如正向表扬/储备人才/培训缺口）仅置 `CONFIRMED` 沉淀至履职底稿。
  - **无店长兜底**：默认派给该店唯一在职 `MANAGER`；筹备期或暂无店长时自动回落为发起督导本人。
  - **时间补齐规则**：自然语言仅含日期补齐当日 `23:59:59`；“今天下班前”补齐当日 `21:00:00`；**经营行动计划若未口述复盘日，确认页高亮置空要求督导选择（提供 +3/+7/+14 天快捷按钮），不默认今天 23:59**。
  - 仅当包含 `食安红线（高危）` 且指派给他人（店长/员工）时，即时触发微信订阅消息推送。

#### 8. 统一极简待办、通用延期、SOP 聚合与防打扰提醒模块
- **双端分层视图**：
  - 执行端（店长/被指派人）「我的待办」：创建即出现，实时计算剩余天数与 `is_overdue`，按 `食安红线 > 已打回 > 已超期 > 截止时间升序` 排序。
  - 管理端（督导）：「需我处理」（待确认巡查 + 待验收整改 + 待复核筹备 + 今日复盘/截止 + 已超期红字项）与「跟进中」（未到期且未提交结果，静默存放）。
- **4 类待办闭环流转（严格 4 态）**：
  - **合规整改统一验收**。所有 `COMPLIANCE_FIX` 均适用，包括记事转整改、巡查派单、自留、无店长兜底及交接或转派后的任务。当前执行人提交至少一张整改后照片和说明，`TODO → IN_PROGRESS_OR_VERIFY`。当前复核人核对最新结果、填写意见，通过进入 `DONE`，打回回到 `TODO`。即使两人是同一账号，也须先提交，再单独验收。禁止直接完成或自动通过。换人不重置状态，不丢失历史证据。
  - **验收与重试**。提交、通过和打回分别写 `SUBMIT_VERIFY`、`APPROVE`、`REJECT` 日志及操作者快照。每次写入在同一事务内按门店锁约定复验权限和状态，条件更新与日志同进同退。通过和打回仅传 `content_text`，审核当时最新提交，不增加 `submission_id`。此规则不能完全排除旧请求在打回重提后生效的风险。
  - **打回标记**。服务端依据状态及流转日志计算只读 `Action.is_rejected`。仅合规整改处于 `TODO` 且最近一次整改操作为打回时为真。延期、转派、交接保留标记，重新提交或闭环后为假。列表和详情使用同一判定，可与超期同时标红。
  - **整改提醒**。提交后向当前复核人发待验收提醒，打回后向当前执行人发 `VERIFY_REJECTED` 站内提醒。操作人与收件人相同时不向本人发待验收或打回消息，列表仍按状态展示。微信白名单不变。
  - **待办单条转派**：仅有该门店管辖权的当前复核人可在小程序待办详情中更换未闭环任务的执行人。选择一名有效接收人（排除原执行人，允许复核人自留），填写转派原因并确认。只变更该条任务的执行人，保留复核人并记录 `TRANSFER` 日志。
  - **统一延期机制（覆盖整改、行动计划、新店筹备）**：仅当前有权的复核人可操作延期；不新增状态，更新 `deadline_at`、`defer_count + 1` 并写入 `DEFER` 日志；`original_deadline_at` 永不修改，作为 v0.2 严格按时闭环率口径；**食安红线延期强制填写原因**。
  - **复盘和筹备复核权限**。按当前任务的复核人授权，不限制岗位。服务端复验租户、门店访问权、当前职责和状态。交接后由接任复核人继续办理。单条转派和普通延期沿用各自权限。
  - **经营行动计划复盘**。执行期执行人和复核人可随时通过语音或文字追加进展。从复盘日起，当前复核人填写结论，选择「完成」「延期」或「完成并新建下一轮」。完成进入 `DONE`，以北京时间为准，复盘日前可普通延期，从复盘日起延期必须分别填 review_conclusion（复盘结论）和 reason（延期原因）并顺延复盘日，首次期限不变。
  - **下一轮独立新建**。先确认旧单已完成，再打开同门店的新建表单。取消或创建失败均保留旧单 `DONE`。预填可编辑的标题、具体内容、分类、标签、关键词和风险，提交时重新校验。按门店查询当前人选，默认在职店长，可改选。无店长时优先由具备接单资格的管辖复核督导本人自留，否则手选有效执行人。复盘人担任新单复核人，重新选择复盘日，不复制旧图、日志或延期次数。
  - **仅防同一次提交重复写入**。调用 `POST /api/v1/actions`，独立创建 `MANUAL` 行动计划，`source_id` 为空。不传、不存原计划 ID，不建父子关系，不限制相同内容或新建次数。双击和网络重试复用同一 `client_msg_id`，同租户同创建人同键同参返回首次创建的新单，同键异参返回 409。独立提交使用新键。门店不增加独立新建入口，记事转待办仍按每卡一单执行。
  - **SOP 优化建议池与高频一键提报**：
    - 后端提供 `GET /api/v1/sop/high-frequency-alerts`（按租户配置阈值：默认近 30 天管辖区内同一二级标签在 ≥ 2 店累计出现 ≥ 3 次整改/客诉且未提报未关闭 SOP），并在整改/客诉详情接口返回 `canPromoteToSop`、`hitHighFrequency`、`promotedSopId` 控制按钮展示与防重。
    - 后端提供 SOP 建议池**结构化文本摘要导出**与 **Excel/PDF 文件生成接口**，支撑小程序端一键复制或 `downloadFile` + `openDocument` 转发评审；线下评审后回填 `DONE`（已采纳）或 `CLOSED`（暂不采纳）。
  - **新店筹备跟进**。当前执行人从 `TODO` 提交非空完成说明，照片可选，进入 `IN_PROGRESS_OR_VERIFY`（待复核）。当前复核人填写意见后通过至 `DONE`，或填写原因打回 `TODO` 由执行人重提。复核人也可直接对上述两种未闭环状态填写说明完成（`DONE`）或填写原因关闭（`CLOSED`）。各步记录操作者快照和日志。详情按日志显示打回原因，筹备的 `is_rejected` 始终为假。
- **定时提醒与微信订阅消息**：
  - 每日 `09:00 ~ 09:30` 任务入口抢占 Redis 分布式锁（`lock:daily_remind:{yyyyMMdd}` NX EX 1800），按租户分页扫描次日临期、当日复盘/截止、已超期未完成待办，写入站内消息（驱动首页小铃铛）并投递 BullMQ 限速推送微信订阅消息。
  - 微信订阅消息仅限 3 类白名单（店长：食安红线即时派单、超期预警；督导：整改待验收、超期预警），结合 `notification_logs` 唯一索引日内严格去重；不重度维护服务端配额计数，遇微信 `43101`（无额度/拒收）静默记日志，站内铃铛与红点作为 100% 兜底。

### 4.3 内置 AI 编排模块（`server/src/modules/ai/` + BullMQ Worker）

#### 1. 动态 Prompt 与极简上下文注入
- 运行时从 `t:{tenantId}:tags:{A|B}` 拉取最新 `ENABLED` 标签字典（硬限每类 ≤ 20 个），禁止在代码中硬编码二级标签。
- 注入东八区当前时间、门店名称与 `lifecycle_stage`。
- **工作流 B 额外注入当前门店极简花名册映射**，格式紧凑如：`门店人员：[U1:李明(店长), U2:王强(店员), U3:赵敏(兼职)]`（工作流 A 不注入花名册），兼顾指代消歧准确率与低 Token 成本。

#### 2. 中文名反查与 Prompt 注入隔离
- **防 UUID 幻觉**：让大模型直接输出**标准中文标签名**与短编号（`U1/U2`），由后端代码层精准映射回真实 `tag_item.id` 与 `user_id`（人员映射失败则安全置空交确认页手选，绝不阻断拆卡）。
- **Prompt 注入三道防线**：① 指令与字典放 `system` message，语音原文放 `user` message 并用 `<transcript>...</transcript>` 包裹且声明内部仅作数据；② 启用模型原生 Structured Outputs / JSON Schema；③ 后端 Zod 严格枚举白名单校验 + 确定性时间补齐规则层二次校验。

#### 3. 稳定性保障：Watchdog 与模型热切降级
- **超时 Watchdog（看门狗）**：① BullMQ 配置 `lockDuration`（30s）与 `stalledInterval` 自动接管崩溃任务；② 每分钟扫库检测 `ai_status IN ('PENDING','PROCESSING') AND updated_at < NOW() - INTERVAL '60s'` 的僵尸记录，超重试次数自动置 `FAILED`，确保前端悬浮条 60 秒内必然收敛。
- **Model Router 热切降级**：封装统一的 OpenAI-compatible `LlmRouterService`，配置主/备双公有云模型（支持环境变量/Redis 热切），单次调用严格超时 10s；主模型遇 429/5xx/超时/格式非法时立即切备模型；近 1 分钟错误率超阈值自动熔断切流 5 分钟。
- 记录每次调用的 `provider/model`、`latency_ms`、`tokens`、`parse_success`，监控成本与 P95 延迟（目标 ≤ 8 秒）。

### 4.4 PC 后台管理（`admin-web/`）

同一浏览器、同一用户配置下，同站点管理端的所有标签页共享一个登录身份，管理端统一同源部署。登录成功、换账号、切换租户或切换实际业务角色成功时，旧页面立即失效，全部整页重新加载并重新获取权限。退出成功或确认会话过期时，全部回到登录页。休眠页恢复时先检查身份，旧表单不保留、不自动重发。仅改变列表筛选、统计视图、静默续期或切换失败且身份未变时，不触发全局重载。事件与校验见[管理端身份同步契约](docs/contracts/README.md#管理端身份同步)。

基于现有 `admin-web` 脚手架增量开发（`src/pages/*/*.route.ts` 自动注册路由、复用 `GcPage` / `GcDialog` / `GcAuth` / `useTable`）：

| 模块 | 规划路由与目录 | 核心页面与交互 |
| --- | --- | --- |
| **认证与框架适配** | `src/pages/login/`、`src/utils/request.ts`、`src/store/user.module.ts`、`vite.config.ts` | 对接公共底座 BFF/SSO 登录与 401 重定向、租户展示与切换、拉取权限码、配置 `/api` 开发代理 |
| **工作台首页** | `src/pages/home/` | 系统配置概览（门店数、在职绑定人数、启用标签数、待转交离职人员提醒、快速入口；v0.2 扩展执行总监只读汇总看板） |
| **组织与门店管理** | `src/pages/org/` | 左侧多级区域树（新增可选上级，编辑时上级只读，不提供拖拽换级或子树移动）+ 右侧门店档案（维护 `筹备期/开业爬坡期/常规运营期`）；督导管辖范围配置（按区域或按门店勾选） |
| **人员管理与工作交接** | `src/pages/member/` | **从公共底座搜索已有成员**绑定门店与 5 类角色（单店最多 1 店长校验，无代建号表单）；按姓名或门店查找人员，逐店展示执行任务、复核任务和待确认巡查数量。在人员行点击「工作交接」，选择职责，核对门店和数量，选择接收人并确认。无有效绑定但仍有未结事项的人员也可办理交接。 |
| **AI 标签字典与规则配置** | `src/pages/tag-dict/` | 按「工作流 A / 工作流 B」Tab 管理 → 一级固定大类只读 → 二级标准标签增改/排序/启停（校验同大类重名、每类启用上限、系统 `其他` 不可删禁）；高频自由词列表与一键转正；配置二级标签是否计入报损、周报损预警阈值与 SOP 高频聚合阈值 |

### 4.5 微信小程序接入端（`miniapp/` — uni-app 3）

#### 1. 核心基础设施层
- **登录与多租户/多门店切换**：微信一键授权手机号登录（认证前保留测试环境模拟入口）；单租户直进，多租户弹出租户选择页；「我的」Tab 提供切换租户与切换当前门店/角色视角。
- **实时流式 ASR 组件（无 55s 切段）**：
  - 使用 `uni.getRecorderManager().onFrameRecorded` 采集 16kHz PCM 分片，经 `uni.connectSocket` 发至 `server` WS 网关实时回传转写文本并支持快捷微调；
  - **`onStop` 强制执行 `wx.getFileSystemManager().unlink`** 删除小程序沙箱临时录音文件，确保端侧音频零残留；
  - **来电/切后台草稿恢复**：监听 `recorderManager.onInterruptionBegin` 与 `App.onHide`，立即将已转写文本与已选图写入本地 Storage 草稿箱并安全关闭 WS；回到前台检测草稿并提示一键恢复继续追加录音。
- **弱网离线队列（含图片持久化）**：
  - 断网/提交超时自动生成 `client_msg_id` 入离线队列；选图/拍照先压缩至 ≤ 800KB 并调用 **`uni.saveFile`** 持久化到用户目录（防重启后临时路径失效），离线队列限最多 20 条 / 总图 ≤ 30MB；
  - 网络恢复或重启小程序按序幂等重发：先上传持久图拿 `object_key`，再提交业务接口，成功后立即 `unlink` 释放本地空间。
- **微信订阅消息顺手授权**：在提交记事、提交整改、确认巡查等高频按钮点击事件中顺手唤起 `requestSubscribeMessage` 攒推送额度，站内小铃铛与红点作为 100% 兜底。

#### 2. 三底部 Tab 信息架构与页面交互
保持极简 **3 个底部 Tab（`首页 home` / `待办 todo` / `我的 mine`）**，不单独新增通知 Tab：
- **Tab 1 — 首页（`home`）**：
  - 右上角：**小铃铛图标（带未读红点数）**，点击进入轻量站内消息列表（覆盖临期、复盘日、整改被打回、高危食安客诉、周报损高频预警），点击直达详情并标已读。
  - 首屏主入口：**统一一个语音录入主按钮**，点入填报页后按角色自适应——兼职/店员/店长直入工作流 A 极简录音页；督导顶部展示轻量切换条 **`[ 督导巡查(默认) | 随手记事 ]`**。
  - 下方聚合区：督导展示「需我处理」（顶部待确认巡查红点 + 待验收整改 + 待复核筹备 + 今日复盘/截止 + 超期预警）及二级 Tab「跟进中」；店长/员工展示「我的待办」置顶项 + 「门店班次交接板」。
- **Tab 2 — 待办（`todo`）**：
  - 个人待办列表仅展示本人执行或负责复核的未闭环任务。仅在任务详情提供单条转派，小程序不提供按人员筛选待办、批量转派或独立工作交接入口。
  - 顶部子分类 Tab：**「全部 / 整改 / 行动计划 / 筹备 / SOP 建议池」**（普通员工/店长隐藏 SOP 建议池）。
  - **SOP 建议池子 Tab（督导专属）**：顶部展示后端返回的高频共性问题一键提报提示条（无数据时隐藏）；下方为已收集 SOP 建议列表（支持回填已采纳/暂不采纳）；右上角提供 **「一键复制摘要」** 与 **「导出 Excel/PDF（`downloadFile` + `openDocument` 转发）」**。
- **Tab 3 — 我的（`mine`）**：
  - 个人信息卡片 + **切换租户 / 切换当前门店与角色入口** + 我的历史语音记录（工作流 A 记事本）+ 离线待同步队列状态。
- **关键流程页交互**：
  - **工作流 A 录入与详情**：底部九宫格拍图（最多 6~9 张）→ 秒级上屏；日常交接支持可选 `@指定接收人`；详情页支持 AI 失败重试/手动归类、异常/筹备/客诉卡片「转为待办」确认表单（按第 4.2 节第 6 项选图）。
  - **工作流 B 确认页**：3 档站内提示（停留页骨架屏轮询 / 切页顶部常驻细悬浮条 / 退出入首页待确认红点）；逐卡可改一/二级标签、风险等级、生待办开关、责任人、多目标人、日期、摘要、剔除或底部手动新增卡片；现场图按 0 图（隐藏）/单卡（默认全选）/多卡（卡片底部缩略图条点选关联）自适应。
  - **待办详情与闭环页**：有原图时对比整改前与最新整改后照片，保留历次说明和证据。同人提交成功后在原页展示验收操作。重新进入时刷新，操作中禁用重复点击，回执不明先回读详情及日志核对，不自动重发。未闭环待办按权限提供「转派任务」和统一延期操作；行动计划复盘支持「完成 / 延期 / 完成并新建下一轮」，完成后按第 8 项预填独立表单。筹备列表和详情同步显示待复核，详情按当前职责展示提交、通过、打回、直接完成和关闭；整改与客诉详情底部按后端字段控制显示「提报 SOP 建议 / 高频问题一键提报 SOP / 已提报 SOP」。

---

## 五、关键边界规则开发核对表（评审定版红线）

| 序号 | 边界规则 | 实现核验标准 |
| --- | --- | --- |
| 1 | **全链路不存原始录音** | WS 网关仅内存转发云 ASR，OSS/DB 无音频；小程序 `onStop` 主动 `unlink` 删除沙箱临时录音文件 |
| 2 | **前端弱网与中断兜底** | 断网入本地队列 + `saveFile` 持久化压缩图 + `client_msg_id` 幂等重发；来电/切后台保留草稿并支持恢复续录；取消 55s 切段 |
| 3 | **AI 解析失败与僵尸兜底** | 主备模型热切降级 + 60s Watchdog 回收僵尸任务；AI 异常不丢原文，支持「一键重试」与「手动归类」 |
| 4 | **督导拆卡先确认再下发** | 工作流 B 必先落 `PENDING_CONFIRM`；确认页可改标签/风险/生待办开关/选图；确认接口用数据库原子 CAS 防双击派重单 |
| 5 | **1 店 1 店长与无店长兜底** | 数据库部分唯一索引保证单店最多 1 名在职 `MANAGER`；无店长时 A 轨取首位有效管辖督导，B 轨按巡查当前负责人资格兜底。自留整改仍需分别提交和验收 |
| 6 | **极简 4 状态 + 实时超期 + 统一延期** | DB 无 `OVERDUE` 状态值；延期仅当前有门店访问权的复核人可操作、不增状态、保留 `original_deadline_at` 保障按时闭环率口径；行动计划下一轮独立新建，仅按提交标识防重。筹备待复核复用处理中状态，复盘和筹备复核均按当前职责授权 |
| 7 | **自然语言时间与巡查方式规则** | 仅说日期补齐当日 `23:59`、“今天下班前”补齐 `21:00`；行动计划未提复盘日留空高亮待选；`inspect_mode` 未选传 `NULL` 才由 AI 回填，手动选绝不覆盖 |
| 8 | **提醒克制与站内兜底** | 微信订阅消息仅推 3 类白名单，每日 `09:00~09:30` 分布式锁扫描 + 日内去重，遇 `43101` 静默记录；首页小铃铛站内消息 100% 兜底 |
| 9 | **人-店多对多、调店隔离与全角色交接** | 调店后原店历史敏感数据不可看，快照保留历史操作留痕；PC 人员管理按门店和职责批量交接，原人员解绑后仍可办理。小程序仅允许有管辖权的当前复核人单条转派执行任务 |
| 10 | **标签禁用、改名与两层兜底** | 禁用标签不进 Prompt 但历史完整展示（标「已停用」）且可通过 `biz_tag_relations` 筛选；改名按 ID 连续聚合；大类未命中归「其他备忘 / 其他巡查事项」，二级未命中归所属大类系统 `其他` + `free_keywords` |
| 11 | **多租户硬隔离与私有图合规** | IAM 5-Key `MGET` + Fail-Closed 503 + Prisma Client Extension 自动租户拦截 + Redis `t:{tenantId}:` 前缀；OSS 私有桶短效签名访问 + 微信内容安全审核 |

---

## 六、三阶段迭代路线图与排期建议

### 6.1 第一阶段：v0.1（MVP — 公有云 SaaS，录得轻、跟得住）

建议划分为 **5 个开发里程碑（约 7~9 周，同步并行微信小程序资质与模板审核）**：

#### Milestone 0：前置技术 POC、契约冻结与审核启动（第 1 周）
- **uni-app 3 语音流最小 POC（2~3 天）**：真机实测 iOS/Android `onFrameRecorded` → NestJS WS 转发阿里云/百度实时流式 ASR + 热词调研 + `onInterruptionBegin`/`onHide` 来电打断草稿恢复 + `onStop` 主动 `unlink`。
- **AI Prompt 离线评测 PoC 前置**：收集首批 30~50 条零售语音语料，提前验证公有云主/备模型多卡拆解准确率与 P95 ≤ 8s 延迟。
- **契约冻结与审核并行**：冻结 `docs/contracts/`（IAM 小程序换令牌契约、OpenAPI、完整 Prisma Schema 与 Seed SQL）；并行推进微信小程序认证、`getPhoneNumber` 开通、隐私指引及 3 类订阅消息模板审核。

#### Milestone 1：IAM 鉴权集成 + 多租户底座 + PC 管理后台闭环（第 2~3 周）
- `server/`：复刻 IAM RS256 JWKS 验签 + 只读 Redis ACL 5-Key `MGET` + 回源 Fail-Closed 503 + Prisma 自动租户扩展 + OSS 私有桶预签名与微信内容安全模块。
- `server/` + `admin-web/`：
  - BFF/SSO 登录鉴权与菜单权限控制
  - 多级区域树（创建后层级固定，不做子树移动）、门店档案（生命周期）、督导管辖范围管理
  - 底座搜索绑定 5 类角色（单店 1 店长唯一约束）、员工离职/调店批量转交、督导换区/离职批量改复核人与移交待确认巡查
  - 两级 AI 标签字典管理（含每类启用上限、系统 `其他` 保护、自由词转正）与周报损/SOP 高频阈值配置

#### Milestone 2：流式语音双轨录入 + 内置 AI Worker 异步拆解（第 4~5 周）
- `miniapp/`：手机号登录（测试开关/过审后接 `getPhoneNumber`）、多租户选择与「我的」切换入口、统一语音录入页（督导顶栏切 A/B）、WS 实时流式 ASR、草稿恢复与弱网离线图片持久化队列。
- `server/`（`AiModule` + BullMQ Worker）：动态 Prompt 渲染、极简花名册映射、中文名反查 UUID、Prompt 注入隔离、`LlmRouterService` 主备热切降级、60s Watchdog 僵尸回收。
- 端到端跑通工作流 A（秒级上屏、可见性隔离、周报损高频预警、确认后转为门店待办及并发防重、失败重试/手归）与工作流 B（3 档站内提示、多卡确认全字段编辑与选图、CAS 原子下发）。

#### Milestone 3：统一极简待办闭环、SOP 聚合导出与防打扰提醒（第 6~7 周）
- `server/` + `miniapp/`：
  - 4 类待办完整流转、所有合规整改统一提交和验收、前后图对比及打回重改、小程序待办单条转派、统一延期、行动计划复盘独立新建下一轮及新店筹备复核销项
  - SOP 建议池高频共性问题聚合提示条、整改/客诉详情页顺手提报、小程序一键复制摘要与 Excel/PDF 导出转发
  - 首页小铃铛站内消息列表 + `09:00~09:30` 分布式锁定时扫描 + BullMQ 限速推送 3 类微信订阅消息

#### Milestone 4：真实底座联调、全链路验收与灰度试点（第 8~9 周）
- 替换 Mock 完成与公共底座 IAM 真实联调（含回源 P95/P99、Fail-Closed 503、`TenantSwitchService`、停用即时拦截）。
- 扩充至 50~100 条真实语料完成 AI 评测集回归验收（一级大类 ≥ 95%、多卡拆解 P95 ≤ 8s）。
- 真机专项验收（弱网断网带图重发、来电打断续录、长语音不断流、沙箱无录音文件残留、跨租户/调店/督导越权拦截、PC 人员交接后小程序待办归属更新、小程序单条转派权限校验）。
- 1~2 个区域门店试点灰度发布，收集真实语料迭代热词与标签词典。

---

### 6.2 第二阶段：v0.2（AI 提效期 — 聚出价值、辅助决策）

在 v0.1 跑通数据沉淀后启动，重点交付 4 大 AI 聚合反哺与管理输出能力（如有需要亦可在本阶段评估接入微信服务号模板消息强化食安红线触达）：
1. **《区域产品动销与清库简报》**：按周或督导手动触发，基于 `biz_tag_relations` 捞取辖区「产品与动销反馈 / 产品与库存」记录做跨店语义聚类；**每条结论强制挂载门店与原始文本溯源 ID（防 AI 幻觉）**。
2. **《月度门店 / 店长履职事实底稿》**：按月按门店/店长自动聚合两部分——① 客观执行统计（巡查次数、整改总数与基于 `original_deadline_at` 的严格按时闭环率、食安红线次数、行动计划完成数）；② AI 正负向事实提炼（结合 `inspection_card_targets` 多目标人数据输出亮点与待改进清单，每条带原话溯源），支持一键导出作为线下绩效考核附件。
3. **进店前《门店智能巡检简报》与《区域运营周/月报摘要》**：一键汇总单店近期高频报损、未闭环异常、食安历史与临近复盘计划；一键生成面向执行总监的区域周/月报摘要。
4. **执行总监只读视角与后台增强**：开放执行总监 PC + 小程序只读汇总视角、高危/超期自动升级抄送、`admin-web` 区域报表导出与 SOP 建议池汇总评审视图。

---

### 6.3 第三阶段：v0.3（生态连接期 — 跨系统调度与商业化扩展）

> **前置依赖（OQ-01）**：需在 v0.1 上线跑通后，由产品经理与外部系统研发确认首批对接清单、优先级、接口文档与鉴权方式。

1. **外部业务系统幂等适配器与前端补全卡**：工作流 A 命中「库存报损」「设备报修」等外部写操作意图时，小程序弹出人机二次确认卡片补全缺省字段后调用外部系统 API（服务端幂等键与补偿机制）。
2. **对接既有【收银子系统】只读异常提示条**：在《门店智能巡检简报》顶部挂载核心经营异常提示条，**不落库存储销售与成本明细**。
3. **培训系统联动与商业化扩展**：探索按「培训缺口」标签一键派课联动培训系统；依托公共底座「子系统目录」完善多系统打包售卖模块订阅与切换；如有私有化商业合同触发再专项立项私有化适配。

---

## 七、测试与质量保障策略

| 测试维度 | 覆盖重点与验收标准 |
| --- | --- |
| **多租户与 IAM 安全测试** | 跨租户越权查询/缓存拦截（Prisma Extension + `t:{tenantId}:`）；IAM 5-Key 失效即时踢下线、回源 P95/P99 与双故障 Fail-Closed `503`；督导越权非管辖门店拦截；调店后原店历史不可看；普通员工/兼职不可调工作流 B |
| **核心业务与并发回归** | 报损多卡计数与库存排除、跨日预警去重、确认选图与权限隔离、同卡并发只创建一次、4 态待办全流转、CAS 防双击派重单、1 店 1 店长并发唯一约束、统一延期权限与 `original_deadline_at` 统计口径、记事和巡查整改统一验收（含同人及交接后复核）、解绑后交接、跨店隔离、已闭环记录不变、并发交接仅一次成功、交接与转派日志完整性、标签禁用/改名与两层兜底 |
| **整改验收回归（M3-AC01）** | 同人分两步留痕，缺图、缺说明、越权和直接完成均被拒绝。打回与超期可并存，延期及换人不清除打回标记，重提清除。核对前后图分离、重复点击、回执丢失后回读、状态冲突不重复写入及本人免提醒。 |
| **复盘与筹备回归（M3-AC02、M3-AC06）** | 验证三类任务交接后原创建人不能延期、复盘延期缺结论或原因均拒绝、复盘三项操作、无店长时的人选、旧单完成后取消、同键重试和异键同内容创建。验证筹备无图提交、打回重提、复核通过和直接完成或关闭。交接后非督导接任人可复核，原复核人失权，越权和并发失败不改状态或日志。 |
| **AI 准确率、容错与注入评测** | 50~100 条连锁零售语料评测集：一级大类准确率 ≥ 95%、多卡拆解 P95 ≤ 8s、中文名反查 UUID 容错、Prompt 注入样本拦截率 100%、主备模型热切降级与 60s Watchdog 僵尸回收验证 |
| **小程序端真机专项测试** | uni-app 3 真机 iOS/Android 实时流式 ASR（无 55s 断流）；来电/切后台草稿恢复续录；飞行模式带图离线队列 `saveFile` 持久化与幂等重发；抓包与沙箱检查确认零音频上传/残留；私有桶签名过期验证与内容安全拦截 |
| **定时任务与消息防打扰测试** | 多副本 `09:00~09:30` 分布式锁防重、非工作时间零推送、3 类白名单外零微信推送、`43101` 静默降级与首页小铃铛 100% 可达 |
| **工程质量门禁** | `admin-web`、`server`、`miniapp` 各自通过 `typecheck`、`lint`、`test`、`build` |

---

## 八、待跟进事项与风险管控

### 8.1 M0 阶段待最终确认项
1. **实时流式 ASR 供应商二选一（M0 调研）**：对比阿里云（NLS / Paraformer）与百度实时流式 ASR 的门店嘈杂环境识别率、动态热词 API 能力、并发延迟与计费成本，完成 uni-app 3 真机最小 POC 后定型。
2. **IAM 底座小程序端对接契约**：与底座团队对齐“手机号查多租户列表 → 选租户换发独立 AT/RT”接口规范、V1 回源延时预算及会话撤销 Outbox 传播容忍窗口。
3. **微信小程序认证与模板审核进度**：并行跟进小程序认证、`getPhoneNumber` 权限开通与 3 类一次性订阅消息模板审核。
4. **PRD 遗留待定项（OQ-01，非 v0.1 阻塞）**：v0.3 首批对接外部系统清单与鉴权规范，在 v0.1 跑通后确认。

### 8.2 主要工程风险与缓解措施

| 风险项 | 潜在影响 | 缓解措施 |
| --- | --- | --- |
| **门店嘈杂环境 ASR 识别误差** | 专有品名（如“芋泥底料”）、员工姓名识别错误导致拆卡不准 | 接入云 ASR 自定义热词表（同步租户商品/门店/员工热词）+ 提交前快捷微调 + 督导确认页全字段修正 |
| **uni-app 3 微信音频流与来电中断兼容** | iOS/Android 分片大小或系统中断行为差异导致录字丢失 | M0 先做 2~3 天真机最小 POC 跑通 `onFrameRecorded` + WS + `onInterruptionBegin` 草稿恢复，再进入业务开发 |
| **大模型响应波动或限流** | 督导等待超时或巡查卡死在 `PROCESSING` | `LlmRouterService` 主备模型 10s 超时热切降级 + 60s Watchdog 自动回收 + 3 档站内无打断提示 + 失败一键重试/手动归类 |
| **微信一次性订阅额度耗尽** | 店长长期未点按钮导致食安红线推送报错 `43101` | 高频操作顺手唤起订阅攒额度 + 站内小铃铛与红点 100% 兜底；若试点期漏达显著，v0.2 低成本平滑升级微信服务号模板消息 |
| **IAM 底座回源延迟或双故障** | 业务接口大面积超时或 `503` | 与底座约定合理连接/读超时及缓存预热策略，M4 联调期专项压测缓存命中、回源 P95/P99 与双故障 Fail-Closed 表现 |
| **三端依赖大版本差异** | `admin-web`（TS 6 / Vite 8）与 `server`/`miniapp` 版本跨度大 | 保持各端独立构建与契约以 OpenAPI JSON/YAML 交换，暂不强行引入跨端共享源码包；必要时评估 `admin-web` 依赖稳定性 |
