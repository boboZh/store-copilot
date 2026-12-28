import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { managementApp, managementTenant } from './management-fixture';
import { raw } from './rbac-fixture';
export async function tasks(http: Awaited<ReturnType<typeof managementApp>>, ops: string[] = []) {
  const f = await managementTenant(['action.read', ...ops]);
  const actor = { ...f.delegate, clientType: 'WECHAT_MINI' as const };
  const { tenantId } = f;
  const other = await f.person();
  async function store(regionId: string) {
    return (
      await raw.store.create({
        data: {
          tenantId,
          regionId,
          name: '店',
          storeCode: randomUUID().slice(0, 8),
          lifecycleStage: 'REGULAR',
        },
      })
    ).id;
  }
  const shop = await store(f.west),
    second = await store(f.east),
    outside = await store(await f.region('未授权'));
  const category = await raw.tagCategory.findFirstOrThrow({
    where: { tenantId, workstream: 'B' },
    include: { items: true },
  });
  function add(extra: Partial<Prisma.ActionItemUncheckedCreateInput> = {}) {
    return raw.actionItem.create({
      data: {
        tenantId,
        storeId: shop,
        categoryId: category.id,
        actionType: 'COMPLIANCE_FIX',
        sourceType: 'MANUAL',
        riskLevel: 'NORMAL_ISSUE',
        title: '测试',
        description: '说明',
        creatorAccountId: other.accountId,
        creatorMembershipId: other.membershipId,
        creatorNameSnapshot: '测试甲',
        assigneeAccountId: actor.accountId,
        assigneeMembershipId: actor.membershipId,
        assigneeNameSnapshot: '测试甲',
        reviewerAccountId: actor.accountId,
        reviewerMembershipId: actor.membershipId,
        reviewerNameSnapshot: '测试甲',
        ...extra,
      },
    });
  }
  const call = (url: string, body?: object) =>
    http.call(actor, body ? 'POST' : 'GET', '/actions' + url, body);
  const log = (
    actionItemId: string,
    logType: Prisma.ActionItemLogUncheckedCreateInput['logType'],
    meta: Prisma.InputJsonObject = {},
    createdAt = new Date(),
  ) =>
    raw.actionItemLog.create({
      data: {
        tenantId,
        actionItemId,
        logType,
        operatorMembershipId: actor.membershipId,
        operatorAccountId: actor.accountId,
        operatorNameSnapshot: '测试甲',
        contentText: '说明',
        meta,
        createdAt,
      },
    });
  const neither = {
    assigneeAccountId: other.accountId,
    assigneeMembershipId: other.membershipId,
    reviewerAccountId: other.accountId,
    reviewerMembershipId: other.membershipId,
  };
  async function promoted(stores: string[]) {
    const sources: {
      biz_type: 'ACTION_ITEM';
      biz_id: string;
      store_id: string;
      occurred_at: string;
    }[] = [];
    for (const storeId of stores) {
      const fix = await add({
        ...neither,
        storeId,
        createdAt: new Date(Date.UTC(2026, 1, 10) - sources.length * 1000),
      });
      sources.push({
        biz_type: 'ACTION_ITEM',
        biz_id: fix.id,
        store_id: storeId,
        occurred_at: fix.createdAt.toISOString(),
      });
    }
    const row = await add({
      storeId: stores[0],
      actionType: 'SOP_SUGGESTION',
      sopSnapshot: {
        sources,
        store_count: new Set(stores).size,
        hit_count: sources.length,
        from: sources[sources.length - 1].occurred_at,
        to: sources[0].occurred_at,
        tags: [{ id: category.items[0].id, name: category.items[0].name }],
      },
    });
    await raw.actionItem.updateMany({
      where: { tenantId, id: { in: sources.map((source) => source.biz_id) } },
      data: { promotedSopId: row.id },
    });
    return row;
  }
  return { ...f, actor, other, shop, second, outside, add, call, log, neither, category, promoted };
}
