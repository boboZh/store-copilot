import { randomUUID } from 'node:crypto';
import * as tenantQueries from '../src/infra/prisma/tenant-query';
import { managementApp } from './management-fixture';
import { tasks } from './action-fixture';
import { raw } from './rbac-fixture';
let http: Awaited<ReturnType<typeof managementApp>>;
beforeAll(async () => {
  http = await managementApp();
});
afterAll(async () => {
  await http?.app.close();
});
it('only current participation grants list access, creator detail and logs share the same scope', async () => {
  const f = await tasks(http, ['action.received.transfer', 'action.defer']);
  const mine = await f.add();
  const creator = await f.add({
    ...f.neither,
    creatorMembershipId: f.actor.membershipId,
    creatorAccountId: f.actor.accountId,
  });
  const old = await raw.businessProfile.create({
    data: {
      tenantId: f.tenantId,
      membershipId: randomUUID(),
      accountId: f.actor.accountId,
      nameSnapshot: '测试甲',
      accessStatus: 'ACTIVE',
    },
  });
  const historical = await f.add({
    ...f.neither,
    creatorMembershipId: old.membershipId,
    creatorAccountId: old.accountId,
  });
  const far = await f.add({ storeId: f.outside });
  const closed = await f.add({ status: 'DONE', completedAt: new Date() });
  await f.log(creator.id, 'PROGRESS');
  for (const row of [historical, far]) {
    expect((await f.call('/' + row.id)).statusCode).toBe(403);
    expect((await f.call('/' + row.id + '/logs')).statusCode).toBe(403);
  }
  for (const row of [creator, closed]) {
    expect((await f.call('/' + row.id)).json().data.allowed_operations).toEqual([]);
    expect((await f.call('/' + row.id + '/logs')).statusCode).toBe(200);
  }
  const list = await f.call('');
  expect(list.json().data.items).toEqual([
    expect.objectContaining({ id: mine.id, allowed_operations: ['action.defer'], canDefer: true }),
  ]);
  expect((await f.call('?view=ATTENTION')).statusCode).toBe(403);
  expect((await f.call('?store_id=' + f.outside)).statusCode).toBe(403);
  const receipt = { kind: 'REVIEWER', to: { membershipId: f.actor.membershipId }, storeId: f.shop };
  await f.log(mine.id, 'TRANSFER', { ...receipt, storeId: f.outside });
  const ops = async () => (await f.call('/' + mine.id)).json().data.allowed_operations;
  expect(await ops()).not.toContain('action.received.transfer');
  await f.log(mine.id, 'TRANSFER', receipt);
  expect(await ops()).toContain('action.received.transfer');
});
it('redline, rejection, deadline and stable pagination, attention counts exclude nonparticipants and SOP', async () => {
  const f = await tasks(http, ['action.attention.read']);
  const late = await f.add({ deadlineAt: new Date(Date.now() - 10000) });
  const red = await f.add({ riskLevel: 'FOOD_SAFETY_REDLINE' });
  const rejected = await f.add();
  await f.log(rejected.id, 'REJECT');
  await f.log(rejected.id, 'DEFER');
  const prep = await f.add({
    actionType: 'NEW_STORE_PREP',
    status: 'IN_PROGRESS_OR_VERIFY',
    deadlineAt: new Date(Date.now() + 172800000),
  });
  await f.log(prep.id, 'SUBMIT_VERIFY');
  await f.add({ ...f.neither, deadlineAt: new Date() });
  const legacy = await f.add({
    sourceType: 'INSPECTION',
    actionType: 'SOP_SUGGESTION',
    deadlineAt: new Date(),
  });
  const first = (await f.call('?limit=2')).json().data;
  expect(first.items.map((r: { id: string }) => r.id)).toEqual([red.id, rejected.id]);
  const next = (await f.call('?limit=2&cursor=' + first.next_cursor)).json().data;
  expect(next.items[0]).toMatchObject({ id: late.id, is_overdue: true });
  expect(next.items[1].id).toBe(legacy.id);
  expect(
    (await f.call('?view=ATTENTION')).json().data.items.map((r: { id: string }) => r.id),
  ).toEqual([late.id, prep.id]);
  expect(
    (await f.call('?view=FOLLOWING')).json().data.items.map((r: { id: string }) => r.id),
  ).toEqual([red.id, rejected.id]);
  expect((await f.call('?action_type=SOP_SUGGESTION')).statusCode).toBe(403);
  await raw.bizTagRelation.create({
    data: {
      tenantId: f.tenantId,
      bizId: rejected.id,
      bizType: 'ACTION_ITEM',
      tagItemId: f.category.items[0].id,
    },
  });
  expect((await f.call('?tag_item_id=' + f.category.items[0].id)).json().data.items).toHaveLength(
    1,
  );
});
it.each([true, false])(
  'promoted SOP requires all stores before pagination and pool permission %s',
  async (pool) => {
    const f = await tasks(http, pool ? ['sop.read'] : []);
    const add = (ids: string[]) =>
      f.add({
        actionType: 'SOP_SUGGESTION',
        sopSnapshot: {
          from: '2026-01-01',
          to: '2026-03-01',
          tags: [],
          hit_count: ids.length,
          store_count: ids.length,
          sources: ids.map((store_id) => ({ store_id })),
        },
      });
    const valid = await f.promoted([f.shop, f.second]);
    const missing = await f.promoted([f.shop, f.outside]);
    const broken = await add(['invalid']);
    await f.hold(
      await f.custom('额外权限', ['sop.read', 'action.read']),
      [(await raw.store.findFirstOrThrow({ where: { id: f.outside } })).regionId],
      f.actor.membershipId,
    );
    await f.refresh(f.actor);
    const list = (await f.call('?limit=1')).json().data;
    expect(list.items).toHaveLength(pool ? 1 : 0);
    expect(list.next_cursor).toBeNull();
    for (const row of [valid, missing, broken]) {
      for (const suffix of ['', '/logs'])
        expect((await f.call('/' + row.id + suffix)).statusCode).toBe(
          row === valid && pool ? 200 : 403,
        );
    }
  },
);
it('reads reviewer receipts once per page and matches task, store, kind and member', async () => {
  const f = await tasks(http, ['action.received.transfer']);
  const [valid, wrongStore, wrongKind, wrongMember] = await Promise.all([
    f.add(),
    f.add({ storeId: f.second }),
    f.add(),
    f.add(),
    f.add(),
  ]);
  const receipt = { kind: 'REVIEWER', to: { membershipId: f.actor.membershipId }, storeId: f.shop };
  await f.log(valid.id, 'TRANSFER', receipt);
  await f.log(wrongStore.id, 'TRANSFER', receipt);
  await f.log(wrongKind.id, 'TRANSFER', { ...receipt, kind: 'ASSIGNEE' });
  await f.log(wrongMember.id, 'TRANSFER', {
    ...receipt,
    to: { membershipId: f.other.membershipId },
  });
  const queries = jest.spyOn(tenantQueries, 'tenantQuery');
  try {
    const rows = (await f.call('')).json().data.items;
    expect(rows).toHaveLength(5);
    for (const row of rows)
      expect(row.allowed_operations).toEqual(
        row.id === valid.id ? ['action.received.transfer'] : [],
      );
    const calls = queries.mock.calls.filter(([model]) => model === 'ActionItemLog');
    expect(calls.map(([, operation]) => operation)).toEqual(['findMany']);
  } finally {
    queries.mockRestore();
  }
});
it.each([false, true])('completed plan needs review duty %s for next round', async (review) => {
  const f = await tasks(http, ['action.plan.create', ...(review ? ['action.plan.review'] : [])]);
  const row = await f.add({ actionType: 'ACTION_PLAN', status: 'DONE', completedAt: new Date() });
  const detail = (await f.call('/' + row.id)).json().data;
  expect(detail.allowed_operations).toEqual(review ? ['action.plan.create'] : []);
});
it('excludes malformed, missing, mismatched and omitted SOP events before pagination', async () => {
  const f = await tasks(http, ['sop.read']);
  const at = new Date().toISOString();
  const broken = (source: object) =>
    f.add({
      actionType: 'SOP_SUGGESTION',
      sopSnapshot: {
        from: at,
        to: at,
        tags: [],
        hit_count: 1,
        store_count: 1,
        sources: [{ store_id: f.shop, ...source }],
      },
    });
  const incomplete = await broken({});
  const absent = await broken({ biz_type: 'ACTION_ITEM', biz_id: randomUUID(), occurred_at: at });
  const moved = await f.promoted([f.shop]);
  const retimed = await f.promoted([f.shop]);
  const extra = await f.promoted([f.shop]);
  await raw.actionItem.updateMany({
    where: { promotedSopId: moved.id },
    data: { storeId: f.second },
  });
  await raw.actionItem.updateMany({
    where: { promotedSopId: retimed.id },
    data: { createdAt: new Date(0) },
  });
  await f.add({ ...f.neither, storeId: f.outside, promotedSopId: extra.id });
  const valid = await f.promoted([f.shop, f.second]);
  const result = (await f.call('?limit=1')).json().data;
  expect(result.items).toEqual([expect.objectContaining({ id: valid.id })]);
  expect(result.next_cursor).toBeNull();
  for (const row of [incomplete, absent, moved, retimed, extra]) {
    expect((await f.call('/' + row.id)).statusCode).toBe(403);
    expect((await f.call('/' + row.id + '/logs')).statusCode).toBe(403);
  }
});
it('counts a converted complaint once and verifies both promotion links', async () => {
  const f = await tasks(http, ['sop.read', 'memo.create']);
  const { tenantId, actor } = f;
  const memo = await raw.voiceMemo.create({
    data: {
      tenantId,
      storeId: f.shop,
      storeLifecycleSnapshot: 'REGULAR',
      clientMsgId: randomUUID(),
      contentText: '客诉',
      creatorMembershipId: actor.membershipId,
      creatorAccountId: actor.accountId,
      creatorNameSnapshot: '测试甲',
      aiActorMembershipId: actor.membershipId,
      aiActorAccountId: actor.accountId,
      aiActorNameSnapshot: '测试甲',
      aiGrantId: actor.grantId!,
      aiRoleId: actor.roleId,
      aiOperation: 'memo.create',
      aiStatus: 'FAILED',
    },
  });
  const category = await raw.tagCategory.findFirstOrThrow({
    where: { tenantId, workstream: 'A', code: 'COMPLAINT' },
  });
  const card = await raw.memoCard.create({
    data: {
      tenantId,
      memoId: memo.id,
      categoryId: category.id,
      riskLevel: 'NORMAL_ISSUE',
      routingTarget: 'STORE_ACTION',
      summary: '客诉',
    },
  });
  const at = card.createdAt.toISOString();
  const row = await f.add({
    actionType: 'SOP_SUGGESTION',
    categoryId: category.id,
    sopSnapshot: {
      sources: [{ biz_type: 'MEMO_CARD', biz_id: card.id, store_id: f.shop, occurred_at: at }],
      store_count: 1,
      hit_count: 1,
      from: at,
      to: at,
      tags: [],
    },
  });
  await raw.memoCard.updateMany({ where: { id: card.id }, data: { promotedSopId: row.id } });
  const detail = () => f.call('/' + row.id);
  expect((await detail()).statusCode).toBe(200);
  const fix = await f.add({ sourceType: 'MEMO', sourceId: card.id });
  await raw.memoCard.updateMany({ where: { id: card.id }, data: { actionItemId: fix.id } });
  expect((await detail()).statusCode).toBe(200);
  await raw.actionItem.updateMany({ where: { id: fix.id }, data: { promotedSopId: null } });
  expect((await detail()).statusCode).toBe(403);
});

it('reports store scope denial for an explicit out-of-scope task filter', async () => {
  const f = await tasks(http, []);
  const response = await f.call('?store_id=' + f.outside);
  expect(response.statusCode).toBe(403);
  expect(response.json().code).toBe(20001);
  expect((await f.call('?store_id=' + f.shop)).statusCode).toBe(200);
  expect((await f.call('?action_type=SOP_SUGGESTION')).json().code).toBe(10003);
});

it('distinguishes store denial for a participant from lack of participation or SOP permission', async () => {
  const f = await tasks(http, []);
  const far = await f.add({ storeId: f.outside });
  const other = await f.add({ ...f.neither });
  const promotion = await f.promoted([f.shop, f.outside]);
  for (const suffix of ['', '/logs']) {
    for (const task of [far, other, promotion]) {
      const response = await f.call('/' + task.id + suffix);
      expect(response.statusCode).toBe(403);
      expect(response.json().code).toBe(task === far ? 20001 : 10003);
    }
  }
});

it('classifies explicit task filters for a foreign store as missing', async () => {
  const f = await tasks(http, []);
  const other = await tasks(http, []);
  const response = await f.call('?store_id=' + other.shop);
  expect(response.statusCode).toBe(404);
  expect(response.json().code).toBe(10004);
});

it('checks the session before parsing the selected operation', async () => {
  const f = await tasks(http, []);
  const headers = { 'x-context-version': String(f.actor.contextVersion + 1n) };
  const read = await http.call(f.actor, 'GET', '/actions?view=INVALID', undefined, headers);
  const write = await http.call(f.actor, 'POST', '/confirmations', {}, headers);
  for (const res of [read, write]) {
    expect(res.statusCode).toBe(409);
    expect(res.json().details.reason).toBe('ROLE_CONTEXT_CHANGED');
  }
  expect((await f.call('?view=INVALID')).statusCode).toBe(400);
  expect((await http.call(f.actor, 'POST', '/confirmations', {})).statusCode).toBe(400);
});
