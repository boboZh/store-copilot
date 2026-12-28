import { DispatchPublisher } from '../src/modules/notifications/notification-queue';
import { subscriptions } from './subscription-fixture';
import { randomUUID } from 'node:crypto';
import { managementApp } from './management-fixture';
import { tasks } from './action-fixture';
import { raw } from './rbac-fixture';
import { MemberDirectory, Membership } from '../src/modules/members/member-directory';
let http: Awaited<ReturnType<typeof managementApp>>;
const people = new Map<string, Membership>();
beforeAll(async () => {
  http = await managementApp();
  jest
    .spyOn(http.app.get(MemberDirectory), 'verify')
    .mockImplementation(async (_, ids) => ids.map((id) => people.get(id)!));
});
afterAll(async () => {
  await http?.app.close();
});
const planRights = [
  'action.plan.create',
  'action.plan.review',
  'action.plan.progress',
  'action.plan.execute',
  'action.defer',
];
async function setup(ops = planRights) {
  const f = await tasks(http, ops);
  for (const p of [f.actor, f.other])
    people.set(p.membershipId, {
      ...p,
      displayName: '同名',
      accountStatus: 'ACTIVE',
      membershipStatus: 'ACTIVE',
      membershipVersion: 1n,
      adminVersion: 1n,
      productAdmin: false,
    });
  return f;
}
const later = (n: number) => new Date(Date.now() + n * 86400000);
const review = { content_text: '复盘完成', image_urls: [] };
function planPayload(f: Awaited<ReturnType<typeof setup>>) {
  return {
    client_msg_id: randomUUID(),
    store_id: f.shop,
    title: '下轮计划',
    description: '执行',
    category_id: f.category.id,
    tag_item_ids: [f.category.items[0].id],
    free_keywords: [],
    risk_level: 'NEUTRAL',
    action_type: 'ACTION_PLAN',
    deadline_at: later(7).toISOString(),
    assignee_membership_id: f.actor.membershipId,
    reviewer_membership_id: f.actor.membershipId,
    evidence_image_urls: [],
  };
}

it('classifies explicit stores before checking plan reviewer participation', async () => {
  const f = await setup();
  const other = await setup();
  for (const [store_id, status, code] of [
    [f.shop, 403, 10003],
    [f.outside, 403, 20001],
    [other.shop, 404, 10004],
    [randomUUID(), 404, 10004],
  ] as const) {
    const payload = { ...planPayload(f), store_id };
    const options = await http.call(f.actor, 'GET', '/stores/' + store_id + '/action-plan-options');
    const preview = await http.call(f.actor, 'POST', '/confirmations', {
      operation: 'action.plan.create',
      source_id: null,
      payload,
    });
    const create = await f.call('', { ...payload, confirmation_id: randomUUID() });
    for (const res of [options, preview, create]) {
      expect(res.statusCode).toBe(status);
      expect(res.json().code).toBe(code);
    }
  }
});

it('completes independently; same submission across previews creates one plan, another key creates another, no defaults', async () => {
  const f = await setup();
  const options = () => http.call(f.actor, 'GET', '/stores/' + f.shop + '/action-plan-options');
  expect((await options()).statusCode).toBe(403);
  const old = await f.add({ actionType: 'ACTION_PLAN', deadlineAt: later(-1) });
  const path = '/' + old.id;
  expect((await f.call(path + '/progress', { content_text: '进展' })).statusCode).toBe(200);
  expect((await f.call(path + '/complete', review)).json().data.status).toBe('DONE');
  expect((await f.call(path + '/logs')).json().data.items[0].meta.operation).toBe(
    'REVIEW_COMPLETE',
  );
  expect((await options()).json().data).toEqual({
    assignees: [{ membership_id: f.actor.membershipId, name: '同名' }],
  });
  const payload = planPayload(f);
  const preview = (extra = {}) =>
    http.call(f.actor, 'POST', '/confirmations', {
      operation: 'action.plan.create',
      source_id: null,
      payload: { ...payload, ...extra },
    });
  expect((await preview({ reviewer_membership_id: f.other.membershipId })).statusCode).toBe(403);
  expect((await f.call('', payload)).statusCode).toBe(400);
  const key = async (extra = {}) => {
    const res = await preview(extra);
    expect(res.statusCode).toBe(200);
    return res.json().data.confirmation_id as string;
  };
  const commit = (confirmation_id: string, extra = {}) =>
    f.call('', { ...payload, confirmation_id, ...extra });
  const ids = await Promise.all([key(), key(), key()]);
  expect(await raw.actionItem.count({ where: { tenantId: f.tenantId } })).toBe(1);
  const [a, b] = await Promise.all([commit(ids[0]), commit(ids[1])]);
  expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
  const result = a.json().data;
  expect(result).toMatchObject({
    id: b.json().data.id,
    source_type: 'MANUAL',
    source_id: null,
    original_deadline_at: payload.deadline_at,
    reviewer_membership_id: f.actor.membershipId,
  });
  expect((await commit(ids[2])).json().data.id).toBe(result.id);
  expect((await commit(await key({ title: '冲突' }), { title: '冲突' })).statusCode).toBe(409);
  const next = { client_msg_id: randomUUID() };
  expect((await commit(await key(next), next)).statusCode).toBe(200);
  expect(await raw.actionItem.count({ where: { tenantId: f.tenantId } })).toBe(3);
  expect(
    await raw.systemAuditLog.count({ where: { tenantId: f.tenantId, action: 'TASK_CONFIRMED' } }),
  ).toBe(2);
  const tag = await raw.tagItem.create({
    data: { tenantId: f.tenantId, categoryId: f.category.id, name: '巡查旧名' },
  });
  const tagged = { client_msg_id: randomUUID(), tag_item_ids: [tag.id] };
  const beforeRename = await key(tagged);
  await raw.tagItem.update({ where: { id: tag.id }, data: { name: '巡查新名' } });
  expect((await commit(beforeRename, tagged)).statusCode).toBe(409);
  expect(await raw.actionItem.count({ where: { tenantId: f.tenantId } })).toBe(3);
  const refreshed = await key(tagged);
  const created = (await commit(refreshed, tagged)).json().data;
  expect(created.tag_items).toEqual([{ id: tag.id, name: '巡查新名' }]);
  await raw.tagItem.update({ where: { id: tag.id }, data: { name: '再次改名' } });
  expect((await commit(refreshed, tagged)).json().data.id).toBe(created.id);
});
it('review date boundary, redline, original deadline, no SOP or former reviewer deferrals', async () => {
  const f = await setup();
  const first = later(-1);
  const row = await f.add({
    actionType: 'ACTION_PLAN',
    deadlineAt: first,
    originalDeadlineAt: first,
  });
  const url = '/' + row.id;
  const body = { deadline_at: later(3).toISOString(), reason: '原因' };
  expect((await f.call(url + '/defer', body)).statusCode).toBe(400);
  const both = { ...body, review_conclusion: '结论' };
  expect((await f.call(url + '/defer', both)).json().data).toMatchObject({
    defer_count: 1,
    original_deadline_at: first.toISOString(),
  });
  expect((await f.call(url + '/complete', review)).statusCode).toBe(409);
  expect((await f.call(url + '/defer', both)).statusCode).toBe(400);
  expect((await f.call(url + '/defer', body)).statusCode).toBe(409);
  expect(
    (await f.call(url + '/defer', { deadline_at: later(5).toISOString() })).json().data,
  ).toMatchObject({ defer_count: 2, original_deadline_at: first.toISOString() });
  const red = await f.add({ riskLevel: 'FOOD_SAFETY_REDLINE' });
  expect(
    (await f.call('/' + red.id + '/defer', { deadline_at: body.deadline_at })).statusCode,
  ).toBe(400);
  const sop = await f.add({ actionType: 'SOP_SUGGESTION', sourceType: 'INSPECTION' });
  expect((await f.call('/' + sop.id + '/defer', body)).statusCode).toBe(409);
  await raw.actionItem.updateMany({
    where: { id: row.id },
    data: { reviewerMembershipId: f.other.membershipId, reviewerAccountId: f.other.accountId },
  });
  expect((await f.call(url + '/defer', { deadline_at: later(6).toISOString() })).statusCode).toBe(
    403,
  );
});
it('narrow transfer requires matching receipt, exact decimal version and current eligible assignee, preserves rejection', async () => {
  const f = await setup(['action.received.transfer', 'action.rectify.execute']);
  const row = await f.add({
    assigneeMembershipId: f.other.membershipId,
    assigneeAccountId: f.other.accountId,
    revision: 9007199254740993n,
  });
  await f.log(row.id, 'REJECT');
  const url = '/' + row.id;
  const options = () => f.call(url + '/transfer-options');
  const receipt = { kind: 'REVIEWER', to: { membershipId: f.actor.membershipId } };
  await f.log(row.id, 'TRANSFER', { ...receipt, storeId: f.outside });
  expect((await options()).statusCode).toBe(403);
  await f.log(row.id, 'TRANSFER', { ...receipt, storeId: f.shop });
  const result = (await options()).json().data;
  expect(result).toMatchObject({
    version: '9007199254740993',
    assignees: [{ membership_id: f.actor.membershipId }],
  });
  const transfer = (extra = {}) =>
    f.call(url + '/transfer', {
      assignee_membership_id: f.actor.membershipId,
      version: result.version,
      content_text: '接手',
      ...extra,
    });
  expect((await transfer({ version: 1 })).statusCode).toBe(400);
  const staleVersion = await transfer({ version: '9007199254740992' });
  expect(staleVersion.statusCode).toBe(409);
  expect(staleVersion.json()).toMatchObject({
    code: 10005,
    details: { reason: 'REVISION_CONFLICT' },
  });
  expect((await transfer({ assignee_membership_id: f.other.membershipId })).statusCode).toBe(409);
  expect((await transfer()).json().data).toMatchObject({
    assignee_membership_id: f.actor.membershipId,
    status: 'TODO',
    is_rejected: true,
  });
  expect((await transfer()).statusCode).toBe(409);
  expect((await f.call(url + '/logs')).json().data.items[0].meta.to).not.toHaveProperty(
    'accountId',
  );
  expect(
    (
      await raw.actionItemLog.findFirstOrThrow({
        where: { actionItemId: row.id, contentText: '接手' },
      })
    ).meta,
  ).toMatchObject({ to: { accountId: f.actor.accountId }, from: { accountId: f.other.accountId } });
  expect((await f.call(url + '/logs')).json().data.items[0].meta).toMatchObject({
    kind: 'ASSIGNEE',
    previousRevision: result.version,
    to: { membershipId: f.actor.membershipId },
  });
});
it('transfer never merges store coverage across roles for a promoted SOP', async () => {
  const f = await setup(['action.transfer', 'sop.read']);
  const codes = ['action.read', 'sop.read', 'sop.task.receive'];
  for (const region of [f.west, f.east])
    await f.hold(await f.custom(region, codes), [region], f.other.membershipId);
  const row = await f.promoted([f.shop, f.second]);
  const url = '/' + row.id;
  const options = () => f.call(url + '/transfer-options');
  expect((await options()).json().data.assignees).toEqual([]);
  const transfer = () =>
    f.call(url + '/transfer', {
      content_text: '跟进',
      version: '0',
      assignee_membership_id: f.other.membershipId,
    });
  expect((await transfer()).statusCode).toBe(409);
  await f.hold(await f.custom('全店', codes), [f.west, f.east], f.other.membershipId);
  expect((await options()).json().data.assignees).toHaveLength(1);
  const source = await raw.actionItem.findFirstOrThrow({ where: { promotedSopId: row.id } });
  await raw.actionItem.updateMany({ where: { id: source.id }, data: { promotedSopId: null } });
  expect((await options()).statusCode).toBe(403);
  expect((await transfer()).statusCode).toBe(403);
  await raw.actionItem.updateMany({ where: { id: source.id }, data: { promotedSopId: row.id } });
  people.get(f.other.membershipId)!.membershipStatus = 'DISABLED';
  expect((await transfer()).statusCode).toBe(409);
  people.get(f.other.membershipId)!.membershipStatus = 'ACTIVE';
  expect((await transfer()).statusCode).toBe(200);
});

it('publishes a redline action plan only after commit and never on replay', async () => {
  const f = await setup();
  await f.add({ actionType: 'ACTION_PLAN' });
  await f.hold(f.selected, [f.west], f.other.membershipId);
  const { items } = subscriptions(http, f.actor);
  const item = items.find((i) => i.scene === 'FOOD_SAFETY_DISPATCH')!;
  await raw.wechatSubscriptionPreference.create({
    data: {
      tenantId: f.tenantId,
      membershipId: f.other.membershipId,
      clientId: item.client_id,
      appId: item.app_id,
      scene: 'FOOD_SAFETY_DISPATCH',
      templateId: item.template_id,
      sequence: 1n,
      bindingId: randomUUID(),
      status: 'ALLOWED',
    },
  });
  const payload = {
    ...planPayload(f),
    risk_level: 'FOOD_SAFETY_REDLINE',
    assignee_membership_id: f.other.membershipId,
  };
  const published: string[] = [];
  const publisher = jest
    .spyOn(http.app.get(DispatchPublisher), 'publish')
    .mockImplementation(async (ids) => {
      // Read via an independent connection, outside the writer's transaction.
      const rows = await raw.notificationLog.findMany({
        where: {
          tenantId: f.tenantId,
          id: { in: ids },
          deliverySource: 'REAL',
          sendStatus: 'PENDING',
        },
      });
      published.push(...rows.map((row) => row.bizId));
    });
  try {
    const preview = await http.call(f.actor, 'POST', '/confirmations', {
      operation: 'action.plan.create',
      source_id: null,
      payload,
    });
    expect(preview.statusCode).toBe(200);
    expect(publisher).not.toHaveBeenCalled();
    const commit = () =>
      f.call('', { ...payload, confirmation_id: preview.json().data.confirmation_id });
    const created = await commit();
    expect(created.statusCode).toBe(200);
    expect((await commit()).statusCode).toBe(200);
    expect(publisher).toHaveBeenCalledTimes(1);
    expect(published).toEqual([created.json().data.id]);
  } finally {
    publisher.mockRestore();
  }
});
