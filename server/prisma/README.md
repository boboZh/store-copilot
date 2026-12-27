# IAM–Store RBAC 空库基线

仅供隔离开发。PostgreSQL 16、Prisma 6，唯一迁移为 [202612270001_rbac_baseline](migrations/202612270001_rbac_baseline/migration.sql)。禁止用于有表、旧迁移历史或业务数据的库。旧八段迁移已移入[待改目录](../../pending-rbac/README.md)，不做转换、回填或双写。

## 空库验证

从仓库根目录按 [09 测试计划](../../docs/iam-store-rbac/09-test-plan.md) 执行 D、S、K。显式注入专用 URL，核对实例、库名、账号与 Redis，禁用日常库。D、S 分别使用不同的空库，另开第三个空库对照 diff。每次部署前查询 public 表数，必须为 0。

隔离实例提前准备部署账号、受限登录账号和独立的 `store_seed_owner NOLOGIN`。后者只供固定种子路径使用，运行账号不能继承或切换到该角色。部署账号需能创建表及函数，并能在测试夹具中临时授权和切换到该角色。本基线使用固定运行角色 `rbac_runtime`，部署账号须有转移函数所有权的权限。

- D 和 S 用部署账号执行 `(cd server && npm run prisma:deploy && npm run prisma:generate)`，迁移已含 [constraints.sql](../../docs/contracts/constraints.sql)，禁止再次叠加。D 用部署账号在一次性空库运行 [test.sql](../../docs/contracts/test.sql)。它通过 seed.sql 初始化两租户，随后构造隔离业务夹具。
- 在 D、S 运行 Jest 前分别给测试应用账号 public 的 USAGE、业务表的 SELECT、INSERT、UPDATE 和必要的 DELETE。不给迁移表权限、DDL、TRUNCATE、租户控制行及身份历史的 DELETE。账号不能是表所有者、超级用户，不能拥有建库、建角色或绕过行安全的权限。部署账号与测试应用账号分离。rbac-db 会核对连接、当前库、角色和测试 URL。S 另设 `AI_TEST_REDIS_SOCKET` 指向专用 Redis 套接字以覆盖原有模型健康测试。
- 第三个空库按[契约验证说明](../../docs/contracts/README.md)从副本生成 diff，依次执行 DDL、constraints.sql、test.sql。比对 pg_tables、pg_indexes、pg_constraint、pg_trigger 时排除 Prisma 自己的迁移表和 PostgreSQL 内部触发器。区域路径索引应保留 text_pattern_ops。

保护触发器以调用者身份检查内置定义、权限边和种子版本。只允许专用所有者在控制行版本为 0 时加锁写入。控制行版本、任职和会话锁由 [PrismaService](../src/infra/prisma/prisma.service.ts) 的固定 SQL 方法取得，均须在交互事务中调用。组织和业务锁遵循[统一锁序](../../docs/iam-store-rbac/04-authorization-design.md)。

## 固定目录与初始化

从 server 目录执行 `node prisma/generate-catalog.mjs --check` 校验冻结矩阵、[操作类型](../src/modules/permissions/catalog.ts)、SQL 和迁移的一致性。生成器无参数运行时只更新对应的生成片段、目录和基线的附加约束。修改内置定义需要新的受控版本。

显式初始化在已核验的隔离租户上用 `psql -X "$DATABASE_URL" -v ON_ERROR_STOP=1 -v tenant_id="$TENANT_ID" -f prisma/seed.sql`。应用在验证身份和订阅后调用 `PrismaService.ensureTenant(tenantId)`。若在建档事务内调用则复用该事务，否则自建事务。两个入口都先幂等创建租户控制行，再取排他锁。首次写入 87 项目录、6 个角色、167 条权限边、13 类 66 项字典和企业规则。重复运行只校验版本、目录、角色和权限边，保留租户自定义数据。角色定义不产生任何成员绑定或管理员身份。
