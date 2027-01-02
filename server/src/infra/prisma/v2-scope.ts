import { Prisma } from '@prisma/client';
import { V2Response, V2Request } from '../base-platform/platform-v2';
import { fail } from '../base-platform/runtime-v2';

type Scope = Extract<V2Response<'resolveScope'>, { allowed: true }>;
// 返回可嵌入业务查询的门店子查询。没有匹配版本行时结果为空，由调用处另验版本并报错。
// SELF 始终单独返回，不能把门店范围当作业务对象可见性。
export function storeSet(
  tenant: string,
  scope: Scope,
  purpose: V2Request<'resolveScope'>['purpose'],
  filtered?: string[],
) {
  const roots = scope.mode === 'SUBTREE_ROOTS' ? scope.root_node_ids : [];
  const explicit =
    scope.mode === 'STORE_IDS'
      ? scope.store_ids
      : scope.mode === 'FILTER_REQUIRED'
        ? filtered
        : undefined;
  if (scope.mode === 'FILTER_REQUIRED' && !explicit) fail('AUTH_STATE_UNAVAILABLE');
  const byId = explicit
    ? Prisma.sql`AND n.id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(explicit)}::jsonb))`
    : Prisma.empty;
  const tree = roots.length
    ? Prisma.sql`WITH RECURSIVE tree(id) AS (
   SELECT id FROM org_nodes WHERE tenant_id=${tenant} AND id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(roots)}::jsonb))
   UNION SELECT n.id FROM org_nodes n JOIN tree t ON t.id=n.parent_id WHERE n.tenant_id=${tenant}
 )`
    : Prisma.empty;
  const statuses =
    purpose === 'NEW'
      ? Prisma.sql`AND n.effective_status='ACTIVE'`
      : purpose === 'OPEN'
        ? Prisma.sql`AND n.effective_status<>'ARCHIVED'`
        : Prisma.empty;
  const stores = Prisma.sql`${tree}
    SELECT s.store_id FROM stores s JOIN org_nodes n ON s.tenant_id=n.tenant_id AND s.store_id=n.id
    JOIN org_replica_versions v ON v.tenant_id=n.tenant_id
    WHERE s.tenant_id=${tenant} AND v.org_authz_version=${scope.org_authz_version}
      ${byId} ${statuses} ${roots.length ? Prisma.sql`AND n.id IN (SELECT id FROM tree)` : Prisma.empty}`;
  return { stores, restriction: scope.restriction, version: scope.org_authz_version };
}
