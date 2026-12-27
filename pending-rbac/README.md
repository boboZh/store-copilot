# M3-S01 中间构建清单

[切换前清单](server-manifest.json)覆盖 server/src、server/test 和八段旧迁移。每项包含相对仓库根目录的原路径、原 SHA256 和直接本地依赖。测试文件另存 Jest 展开后的完整用例名，断言及夹具保留在原文件。清单共 162 项，含原测试 34 套 361 项。切换前 357 项通过，4 项 ai-health 因尚未注入专用 Redis 套接字跳过。

- 有 `restore` 的条目按 `pending-rbac/<path>` 原样保存，初始 113 份，含 78 份实现、27 套测试（316 项）和 8 份旧迁移。无该字段的是留在原路径的依赖快照，SHA256 反映切换前内容。隔离文件不能从生产代码或在编测试导入。
- 按 [08 开发计划](../docs/iam-store-rbac/08-development-plan.md) 的任务号核对原始哈希，将源码与对应测试一起迁回原路径。共用文件按首个需要它的任务拆分，保留其余用例与恢复记录。恢复后从待改清单核销，记录旧测试 ID 与新用例的对应关系。迁回 app-skeleton 时合并在编 health-skeleton 的探针和路由关闭断言。
- 旧迁移的 M9-S01 只表示最终核对和清理时间。它们只作建模依据，绝不能移回生效迁移目录或执行。包含切换前尚未提交的 IAM 档案迁移。M9-S01 清空待改目录，M9-S02 按测试 ID 核对原套件。

M3-S03 已核对原哈希，迁回并重写 `server/src/modules/permissions/store-access.service.ts`。该文件无独立旧测试套件，新覆盖见 `server/test/rbac-db-scope.spec.ts`。剩余 112 份，原 27 套待迁测试仍保留。
