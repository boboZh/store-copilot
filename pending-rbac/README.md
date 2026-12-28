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
