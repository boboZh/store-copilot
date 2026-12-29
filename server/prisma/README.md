# IAM–Store RBAC 空库基线

仅供隔离开发。PostgreSQL 16、Prisma 6，首个迁移为 [202612270001_rbac_baseline](migrations/202612270001_rbac_baseline/migration.sql)。基线禁止用于有表、旧迁移历史或业务数据的库。旧八段迁移已核对原始指纹并退役，不做转换、回填或双写。

## WX-03 增量

新隔离库用 deploy 顺序执行全部迁移。已部署上述 RBAC 基线的隔离库先核对迁移历史、备份并保持真发关闭，依次部署 [微信增量](migrations/202612280001_wechat_subscriptions/migration.sql)、[目录版本 2](migrations/202612280002_catalog_v2/migration.sql)和[本人回执](migrations/202612280003_personal_receipts/migration.sql)。禁止向旧用户模型部署。运行角色另需两张新表的 SELECT、INSERT、UPDATE 和回执表 DELETE，迁移已授予申请序列 USAGE。核对历史通知的原字段、数量、未读位及重复键，历史来源为空，不可转为真实事件。按租户清理过期回执，核对结束即清空会话引用，幂等复验使用主体摘要。回退先停止新申请和真发，再回切应用，保留新增表列与尝试记录。

[目录升级测试](test-catalog-upgrade.sql)仅在带版本 1 夹具的临时库运行，会实际执行目录迁移。升级锁定目录、授权控制行及委派表，核对完整内置向量后清理旧权限并递增授权版本。旧上下文须刷新。异常回滚后检查原向量和保护触发器。回切应用须兼容版本 2，禁止回退种子或恢复旧权限。

本人回执迁移会锁定并检查 `wechat_subscription_receipts`。未发布的旧申请表必须为空。发现旧回执时迁移会中止，须保留现场并核查数据来源，不能删行或绕过检查。服务和客户端按[配套版本](../../docs/iam-integration.md#wx-03-运行与发布)发布，回切同样需要兼容本人回执结构。

## 单条转派增量

在上述四个历史迁移之后，通过 `npm run prisma:deploy` 部署[目录版本 3](migrations/202612280004_catalog_v3/migration.sql)。仅对已核对迁移历史的隔离库使用，升级前备份并暂停旧版服务和 Worker。事务独占授权控制行所在表、目录、角色、权限关联和委派权限表，验证版本 2 数据后清除旧码及其引用，给预置执行总监加入转派权。自定义角色和委派保留已有新权，不自动换授。旧会话须刷新。异常中止后核查原向量、授权版本及保护触发器，不能回退已提交的种子或启动只支持版本 2 的服务。

空库和升级后均以 `verify_builtin_v3` 验证 83 项目录、6 个内置角色和 163 条关联。另在一次性版本 2 库中，依次应用前四个迁移和版本 2 的 `docs/contracts/test.sql`、同目录配套种子（可从 `e24834c85be6` 取这两个文件，test.sql 自动载入种子）。用部署账号执行 `psql -X "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/test-transfer-upgrade.sql`。该[测试](test-transfer-upgrade.sql)直接执行升级，比较四种自定义权限组合、委派、旧会话及审计和任务历史，不能再在该库上执行 deploy。

## 空库验证

从仓库根目录按 [09 测试计划](../../docs/iam-store-rbac/09-test-plan.md) 执行 D、S、K。显式注入专用 URL，核对实例、库名、账号与 Redis，禁用日常库。D、S 分别使用不同的空库，另开第三个空库对照 diff。空库首次部署前查询 public 表数，必须为 0。

隔离实例提前准备部署账号、受限登录账号和独立的 `store_seed_owner NOLOGIN`。后者只供固定种子路径使用，运行账号不能继承或切换到该角色。部署账号需能创建表及函数，并能在测试夹具中临时授权和切换到该角色。本基线使用固定运行角色 `rbac_runtime`，部署账号须有转移函数所有权的权限。

- D 和 S 用部署账号执行 `(cd server && npm run prisma:deploy && npm run prisma:generate)`，迁移已含 [constraints.sql](../../docs/contracts/constraints.sql)，禁止再次叠加。D 用部署账号在一次性空库运行 [test.sql](../../docs/contracts/test.sql)。它通过 seed.sql 初始化两租户，随后构造隔离业务夹具。
- 在 D、S 运行 Jest 前分别给测试应用账号 public 的 USAGE、业务表的 SELECT、INSERT、UPDATE 和必要的 DELETE。不给迁移表权限、DDL、TRUNCATE、租户控制行及身份历史的 DELETE。账号不能是表所有者、超级用户，不能拥有建库、建角色或绕过行安全的权限。部署账号与测试应用账号分离。rbac-db 会核对连接、当前库、角色和测试 URL。S 另设 `AI_TEST_REDIS_SOCKET` 指向专用 Redis 套接字以覆盖原有模型健康测试。
- 第三个空库按[契约验证说明](../../docs/contracts/README.md)从副本生成 diff，依次执行 DDL、constraints.sql、test.sql。比对 pg_tables、pg_indexes、pg_constraint、pg_trigger 时排除 Prisma 自己的迁移表和 PostgreSQL 内部触发器。区域路径索引应保留 text_pattern_ops。

WX-03 全量回归在两个隔离库分别使用以下 DELETE 授权。区域删除测试需要 `regions`，过期回执清理需要 `wechat_subscription_receipts`。

```sql
GRANT DELETE ON regions, grant_scopes, role_permissions, delegated_roles,
  delegated_permissions, member_grants, biz_tag_relations, inspection_card_targets,
  store_defaults, notification_logs, wechat_subscription_receipts TO rbac_runtime;
```

保护触发器以调用者身份检查内置定义、权限边和种子版本。只允许专用所有者在控制行版本为 0 时加锁写入。控制行版本、任职和会话锁由 [PrismaService](../src/infra/prisma/prisma.service.ts) 的固定 SQL 方法取得，均须在交互事务中调用。组织和业务锁遵循[统一锁序](../../docs/iam-store-rbac/04-authorization-design.md)。

## 固定目录与初始化

从 server 目录执行 `node prisma/generate-catalog.mjs --check` 校验冻结矩阵、[操作类型](../src/modules/permissions/catalog.ts)、SQL 和迁移的一致性。生成器无参数运行时只更新对应的生成片段、目录和分段的附加约束。修改内置定义需要新的受控版本。

显式初始化在已核验的隔离租户上用 `psql -X "$DATABASE_URL" -v ON_ERROR_STOP=1 -v tenant_id="$TENANT_ID" -f prisma/seed.sql`。应用在验证身份和订阅后调用 `PrismaService.ensureTenant(tenantId)`。若在建档事务内调用则复用该事务，否则自建事务。两个入口都先幂等创建租户控制行，再取排他锁。首次写入 83 项目录、6 个角色、163 条权限边、13 类 66 项字典和企业规则。重复运行只校验版本、目录、角色和权限边，保留租户自定义数据。角色定义不产生任何成员绑定或管理员身份。
