import { randomUUID } from 'node:crypto';
import { requestContext } from '../src/common/context/request-context';
import { SopExports, SopFiles, ExportResource } from '../src/modules/sop/export';
import { MemberDirectory, Membership } from '../src/modules/members/member-directory';
import { managementApp } from './management-fixture';
import { tasks } from './action-fixture';
import { raw } from './rbac-fixture';

let http: Awaited<ReturnType<typeof managementApp>>;
const members = new Map<string, Membership>();
beforeAll(async () => {
  http = await managementApp();
  jest
    .spyOn(http.app.get(MemberDirectory), 'verify')
    .mockImplementation(async (_, ids) => ids.map((id) => members.get(id)!));
});
afterAll(async () => {
  await http?.app.close();
});
const rights = [
  'sop.task.receive',
  'sop.read',
  'sop.review',
  'sop.promote',
  'sop.frequency.read',
  'sop.export',
  'memo.own.read',
  'memo.create',
  'action.transfer',
];
const content = { title: '效期检查', description: '交班前检查' };
async function setup(ops = rights) {
  const f = await tasks(http, ops);
  const { tenantId, actor } = f;
  members.set(actor.membershipId, {
    ...actor,
    displayName: '甲',
    accountStatus: 'ACTIVE',
    membershipStatus: 'ACTIVE',
    productAdmin: false,
  });
  const call = (url: string, body?: object) => http.call(actor, body ? 'POST' : 'GET', url, body);
  const preview = (payload: object) =>
    call('/confirmations', {
      operation: 'sop.promote',
      source_id: 'biz_id' in payload ? payload.biz_id : null,
      payload,
    });
  const submit = (payload: object, confirmation_id: string) =>
    call('/sop/promote', { ...payload, confirmation_id });
  const alerts = async () => (await call('/sop/high-frequency-alerts')).json().data.items;
  const tag = f.category.items[0];
  async function event(storeId: string) {
    const item = await f.add({ storeId });
    await raw.bizTagRelation.create({
      data: { tenantId, bizId: item.id, bizType: 'ACTION_ITEM', tagItemId: tag.id },
    });
    return item;
  }
  async function shrink() {
    await raw.grantScope.deleteMany({
      where: { tenantId, grantId: actor.grantId!, regionId: f.east },
    });
  }
  return { ...f, call, preview, submit, alerts, event, tag, shrink };
}
it('recomputes the complete authorized set, pauses until review and restarts after the boundary', async () => {
  const f = await setup();
  await f.event(f.shop);
  await f.event(f.second);
  await f.event(f.outside);
  expect(await f.alerts()).toEqual([]);
  await f.event(f.shop);
  const [group] = await f.alerts();
  expect(group).toMatchObject({ hit_count: 3, store_count: 2 });
  const payload = { ...content, tag_item_id: f.tag.id, version: group.version };
  const before = await f.preview(payload);
  expect(before.statusCode).toBe(200);
  expect(before.json().data.summary.items[0].source_ids).toHaveLength(3);
  expect((await f.call('/sop/promote', payload)).statusCode).toBe(400);
  expect(
    await raw.actionItem.count({ where: { tenantId: f.tenantId, actionType: 'SOP_SUGGESTION' } }),
  ).toBe(0);
  await f.event(f.second);
  expect((await f.submit(payload, before.json().data.confirmation_id)).statusCode).toBe(409);
  payload.version = (await f.alerts())[0].version;
  const id = (await f.preview(payload)).json().data.confirmation_id;
  const result = await f.submit(payload, id);
  expect(result.statusCode).toBe(200);
  const row = result.json().data;
  expect(row).toMatchObject({
    status: 'TODO',
    source_type: 'MANUAL',
    source_id: null,
    deadline_at: null,
    assignee_membership_id: f.actor.membershipId,
    reviewer_membership_id: f.actor.membershipId,
  });
  expect((await f.submit(payload, id)).json().data.id).toBe(row.id);
  expect((await f.submit({ ...payload, title: '另一条' }, id)).statusCode).toBe(409);
  expect(await raw.actionItem.count({ where: { promotedSopId: row.id } })).toBe(4);
  expect(
    await raw.systemAuditLog.count({ where: { resourceId: id, action: 'TASK_CONFIRMED' } }),
  ).toBe(1);
  for (const store of [f.shop, f.second, f.shop]) await f.event(store);
  expect(await f.alerts()).toEqual([]);
  const review = '/sop/' + row.id + '/review';
  const body = { status: 'DONE', content_text: '执行' };
  expect((await f.call(review, body)).json().data).toMatchObject({
    status: 'DONE',
    review_text: '执行',
    hit_count: 4,
    store_count: 2,
    can_review: false,
  });
  expect((await f.call(review, body)).statusCode).toBe(409);
  expect(await f.alerts()).toEqual([]);
  for (const store of [f.shop, f.second, f.shop]) await f.event(store);
  expect(await f.alerts()).toEqual([expect.objectContaining({ hit_count: 3 })]);
});
it('excludes hidden stores before pagination, detail, logs, transfer, review and whole-batch export', async () => {
  const f = await setup();
  const old = await f.add({ actionType: 'SOP_SUGGESTION', sourceType: 'INSPECTION' });
  const row = await f.promoted([f.shop, f.second]);
  const ids = [row.id, old.id];
  const read = () => f.call('/sop/export', { action_ids: ids, format: 'TEXT' });
  expect((await read()).json().data.text).toContain('2. 测试');
  expect((await f.call('/actions/' + row.id)).statusCode).toBe(200);
  await f.shrink();
  const page = (await f.call('/sop/suggestions?limit=1')).json().data;
  expect(page).toEqual({
    items: [expect.objectContaining({ id: old.id, store_count: null })],
    next_cursor: null,
  });
  expect((await read()).statusCode).toBe(403);
  for (const suffix of ['', '/logs', '/transfer-options'])
    expect((await f.call('/actions/' + row.id + suffix)).statusCode).toBe(403);
  const review = { status: 'CLOSED', content_text: '暂不采纳' };
  expect((await f.call('/sop/' + row.id + '/review', review)).statusCode).toBe(403);
  expect((await f.call('/sop/' + old.id + '/review', review)).json().data.status).toBe('CLOSED');
  expect(await raw.actionItemLog.count({ where: { actionItemId: row.id } })).toBe(0);
});
it('publishes only after a second check and rechecks the original ordered revisions on download', async () => {
  const f = await setup();
  const row = await f.promoted([f.shop, f.second]);
  const files = http.app.get(SopExports);
  const publish = jest.fn(async (_key: string, _resource: ExportResource) => ({
    download_url: 'https://example.test/api/v1/files/mock',
    expires_at: new Date(Date.now() + 5000).toISOString(),
  }));
  files.register({ publish });
  const upload = jest
    .spyOn(http.app.get(SopFiles), 'upload')
    .mockImplementation(async (data, format) => {
      expect(data.subarray(0, 2).toString()).toBe(format === 'PDF' ? '%P' : 'PK');
      if (format === 'PDF') await f.shrink();
      return 'private-key';
    });
  try {
    const exportFile = (format: string) => f.call('/sop/export', { format, action_ids: [row.id] });
    expect((await exportFile('XLSX')).statusCode).toBe(200);
    const resource = publish.mock.calls[0][1];
    const download = () =>
      requestContext.run({ requestId: randomUUID() }, () => {
        requestContext.setVerifiedSubject(f.actor);
        return files.authorize(resource);
      });
    await download();
    await raw.actionItem.updateMany({ where: { id: row.id }, data: { title: '已变更' } });
    await expect(download()).rejects.toMatchObject({ status: 409 });
    expect((await exportFile('PDF')).statusCode).toBe(403);
    expect(publish).toHaveBeenCalledTimes(1);
    await expect(download()).rejects.toMatchObject({ status: 403 });
  } finally {
    upload.mockRestore();
  }
}, 20000);
it.each([false, true])(
  'normalizes complaint and fix in either order, conversion first %s',
  async (first) => {
    const f = await setup();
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
    async function convert() {
      const fix = await f.add({ sourceType: 'MEMO', sourceId: card.id, categoryId: category.id });
      await raw.memoCard.updateMany({ where: { id: card.id }, data: { actionItemId: fix.id } });
      return fix.id;
    }
    const fixId = first ? await convert() : null;
    const payload = {
      ...content,
      biz_type: first ? 'ACTION_ITEM' : 'MEMO_CARD',
      biz_id: fixId ?? card.id,
    };
    const pre = await f.preview(payload);
    expect(pre.json().data.summary.items[0].source_ids).toEqual([card.id]);
    const id = pre.json().data.confirmation_id;
    const responses = await Promise.all([f.submit(payload, id), f.submit(payload, id)]);
    expect(responses.map((r) => r.statusCode)).toEqual([200, 200]);
    const sop = responses[0].json().data.id;
    const fix = fixId ?? (await convert());
    expect((await f.call('/actions/' + fix)).json().data).toMatchObject({
      canPromoteToSop: false,
      promotedSopId: sop,
    });
    expect((await f.call('/memos/' + memo.id)).json().data.cards[0]).toMatchObject({
      action_item_id: fix,
      promotedSopId: sop,
    });
    expect((await f.preview(payload)).statusCode).toBe(409);
    expect(await raw.actionItem.count({ where: { tenantId, actionType: 'SOP_SUGGESTION' } })).toBe(
      1,
    );
  },
);
it('cannot borrow review duties, other people’s participation, or another tenant’s source', async () => {
  const f = await setup(['sop.promote', 'sop.read', 'sop.task.receive']);
  const payload = { ...content, biz_type: 'ACTION_ITEM' };
  expect((await f.preview({ ...payload, biz_id: (await f.add()).id })).statusCode).toBe(409);
  expect((await f.preview({ ...payload, biz_id: (await f.add(f.neither)).id })).statusCode).toBe(
    403,
  );
  expect(
    (await f.preview({ ...payload, biz_id: (await (await setup()).add()).id })).statusCode,
  ).toBe(404);
  expect((await f.call('/sop/high-frequency-alerts')).statusCode).toBe(403);
});
