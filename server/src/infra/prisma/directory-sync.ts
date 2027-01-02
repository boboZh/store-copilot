import { ConfigService } from '@nestjs/config';
import { Prisma, PrismaClient } from '@prisma/client';
import { internalRequest, internalFailure } from '../base-platform/base-platform.client';
import { internalV2, V2Request, V2Response } from '../base-platform/platform-v2';
import { iamId } from '../base-platform/wire';

type Request = V2Request<'syncDirectory'>;
type Page = V2Response<'syncDirectory'>;
type Row = Page['items'][number];
type Versions = { authz: bigint; directory: bigint };
type Fetch = (tenant: string, body: Request) => Promise<unknown>;

export function directorySource(config: ConfigService): Fetch {
  return async (tenant, body) => {
    const path = '/internal/iam/v2/tenants/' + iamId.parse(tenant) + '/directory';
    const response = await internalRequest(
      config,
      path,
      internalV2.syncDirectory.request.parse(body),
    );
    if (response.status !== 200) throw internalFailure(response);
    return response.data;
  };
}

// 一个租户的全部页面必须来自同一快照。网络调用全部在事务外完成。
export async function syncDirectory(db: PrismaClient, tenant: string, fetch: Fetch) {
  iamId.parse(tenant);
  const [before] = await db.$queryRaw<Versions[]>`
    SELECT org_authz_version AS authz, org_directory_version AS directory
    FROM org_replica_versions WHERE tenant_id=${tenant}`;
  const since = before ? Number(before.directory) : 0;
  const rows: Row[] = [];
  const seen = new Set<string>();
  const cursors = new Set<string>();
  const request: Request = since ? { since_directory_version: since, limit: 500 } : { limit: 500 };
  let authz: number | undefined;
  let directory: number | undefined;
  for (;;) {
    const page = internalV2.syncDirectory.response.parse(await fetch(tenant, { ...request }));
    authz ??= page.org_authz_version;
    directory ??= page.org_directory_version;
    if (
      authz !== page.org_authz_version ||
      directory !== page.org_directory_version ||
      directory < since ||
      authz < Number(before?.authz ?? 0) ||
      (directory === since && authz !== Number(before.authz))
    )
      throw new Error('目录快照版本冲突');
    for (const row of page.items) {
      if (
        seen.has(row.id) ||
        (row.directory_version !== undefined &&
          (row.directory_version <= since || row.directory_version > directory))
      )
        throw new Error('目录行冲突');
      seen.add(row.id);
      rows.push(row);
    }
    if (!page.next_cursor) break;
    if (!page.items.length || cursors.has(page.next_cursor)) throw new Error('目录游标没有推进');
    cursors.add(page.next_cursor);
    request.cursor = page.next_cursor;
    request.org_directory_version = directory;
  }
  if ((directory === since) !== (rows.length === 0)) throw new Error('目录增量与版本不一致');
  if (rows.length)
    await commit(db, tenant, before, { authz: BigInt(authz), directory: BigInt(directory) }, rows);
  return { org_authz_version: authz, org_directory_version: directory, rows: rows.length };
}

async function commit(
  db: PrismaClient,
  tenant: string,
  before: Versions | undefined,
  next: Versions,
  rows: Row[],
) {
  await db.$transaction(
    async (tx) => {
      // 并发首拉和增量都以读取时的版本为条件。落后的请求不得覆盖新副本。
      const changed = before
        ? await tx.$executeRaw`
      UPDATE org_replica_versions SET org_authz_version=${next.authz},org_directory_version=${next.directory}
      WHERE tenant_id=${tenant} AND org_directory_version=${before.directory} AND org_authz_version=${before.authz}`
        : await tx.$executeRaw`
      INSERT INTO org_replica_versions VALUES (${tenant},${next.authz},${next.directory}) ON CONFLICT DO NOTHING`;
      if (!changed) throw new Error('目录基线已变更，请重新同步');
      const structural = before?.authz !== next.authz;
      const data = JSON.stringify(rows.map(({ ancestor_path: _path, ...row }) => row));
      const count = await tx.$executeRaw`
      INSERT INTO org_nodes AS old (tenant_id,id,parent_id,kind,name,status,effective_status,directory_version)
      SELECT ${tenant},id,parent_id,kind,name,status,effective_status,coalesce(directory_version,${next.directory})
      FROM jsonb_to_recordset(${data}::jsonb) AS incoming(id uuid,parent_id uuid,kind text,name text,
        status text,effective_status text,directory_version bigint)
      WHERE ${structural} OR EXISTS (SELECT FROM org_nodes n WHERE n.tenant_id=${tenant} AND n.id=incoming.id)
      ON CONFLICT (tenant_id,id) DO UPDATE SET parent_id=excluded.parent_id,name=excluded.name,
        status=excluded.status,effective_status=excluded.effective_status,directory_version=excluded.directory_version
      WHERE old.kind=excluded.kind AND (${structural} OR
        (old.parent_id IS NOT DISTINCT FROM excluded.parent_id AND old.status=excluded.status
         AND old.effective_status=excluded.effective_status))`;
      if (count !== rows.length) throw new Error('目录行与结构版本不一致');
      if (structural) await reconcileTree(tx, tenant, data);
      const stores = rows.filter((row) => row.kind === 'STORE');
      if (stores.length)
        await tx.$executeRaw`
      INSERT INTO stores (tenant_id,store_id,store_code,address,lifecycle_stage,planned_opening_date,actual_opening_date)
      SELECT ${tenant},id,store_code,address,lifecycle_stage,planned_opening_date,actual_opening_date
      FROM jsonb_to_recordset(${JSON.stringify(stores)}::jsonb) AS incoming(id uuid,store_code text,
        address text,lifecycle_stage "StoreLifecycleStage",planned_opening_date date,actual_opening_date date)
      ON CONFLICT (tenant_id,store_id) DO UPDATE SET store_code=excluded.store_code,address=excluded.address,
        lifecycle_stage=excluded.lifecycle_stage,planned_opening_date=excluded.planned_opening_date,
        actual_opening_date=excluded.actual_opening_date`;
    },
    { timeout: 30000 },
  );
}

// IAM 只递增被修改节点的行版本。祖先调区或停用后，未出现在增量中的后代也要重算。
async function reconcileTree(tx: Prisma.TransactionClient, tenant: string, data: string) {
  const [check] = await tx.$queryRaw<{ valid: boolean }[]>`
    WITH RECURSIVE tree(id,kind,effective,depth) AS (
      SELECT id,kind,status,0 FROM org_nodes WHERE tenant_id=${tenant} AND kind='HQ'
      UNION ALL
      SELECT n.id,n.kind,
        CASE WHEN t.effective='ARCHIVED' OR n.status='ARCHIVED' THEN 'ARCHIVED'
             WHEN t.effective='DISABLED' THEN 'DISABLED' ELSE n.status END,t.depth+1
      FROM tree t JOIN org_nodes n ON n.tenant_id=${tenant} AND n.parent_id=t.id
      WHERE t.kind<>'STORE' AND t.depth<32
    ), refreshed AS (
      UPDATE org_nodes n SET effective_status=t.effective FROM tree t
      WHERE n.tenant_id=${tenant} AND n.id=t.id AND n.effective_status<>t.effective
    )
    SELECT (SELECT count(*) FROM tree)=(SELECT count(*) FROM org_nodes WHERE tenant_id=${tenant})
      AND NOT EXISTS (
        SELECT FROM jsonb_to_recordset(${data}::jsonb) AS page(id uuid,effective_status text)
        JOIN tree t USING(id) WHERE page.effective_status<>t.effective
      ) AS valid`;
  if (!check.valid) throw new Error('组织树不完整或有效状态不一致');
}
