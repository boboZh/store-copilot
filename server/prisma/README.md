# 业务库初始化

按 [业务契约 0.1.8](../../docs/contracts/README.md) 实施。在 server 目录执行。确认 DATABASE_URL 指向目标 PostgreSQL 库的 public 模式。

## 空库

```sh
npm run prisma:deploy
npm run prisma:generate
```

第一步迁移创建原有审计表和五个枚举，第二步增量创建业务表、租户规则和自定义约束。第三步迁移增加 AI 批次计时和轮次约束。历史首次提交沿用创建时间，既有重试使用最近更新时间近似批次起点，旧库无执行记录，执行预算从升级后首次领取计。升级前应暂停消费并核对未结批次。回填会按原有触发器规则递增巡查 revision，升级前的交接预览需要重新生成。部分唯一索引和触发器已包含在迁移内，勿重复执行 constraints.sql。仅执行 db push 会遗漏这些约束。

## 已有数据库

先备份并核对迁移历史。若库内只有原有审计结构且没有 Prisma 迁移历史，先在空白临时库执行 202612210001_baseline/migration.sql，与现有库比较表、索引和枚举。确认完全一致后，在目标库登记基线，再部署增量。

```sh
npx prisma migrate resolve --applied 202612210001_baseline
npm run prisma:deploy
```

已有业务表、迁移历史不一致或结构有差异时，按契约升级说明单独评估增量迁移，勿直接标记基线。

## 新租户

设置 TENANT_ID 为底座租户 ID，PG_URL 为同一数据库的 libpq 连接串，去掉 Prisma 专用的 `?schema=public` 参数。使用 psql 执行一次。

```sh
psql -X "${PG_URL:?}" -v ON_ERROR_STOP=1 -v tenant_id="${TENANT_ID:?}" -f prisma/seed.sql
```

每个租户在一个事务内创建默认规则、13 个大类和 66 个标签（含 13 个系统「其他」）。相同初始化可以重试，保留已有阈值和同名标签。租户修改标签名称后再次运行可能重新插入旧名称，勿用作字典升级。

## 迁移检查

在 PostgreSQL 16 上，Prisma 6.19.3 的 migrate diff 会提示重建 regions_tenant_id_path_idx。已核对 pg_indexes，实际索引和建议重建的索引均为 `(tenant_id, path text_pattern_ops)`。后续生成迁移时复核该项，避免无效重建。
