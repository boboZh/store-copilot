import { Evidence } from '../src/modules/memos/report-work';
import { randomUUID } from 'node:crypto';
import { managementApp, managementTenant } from './management-fixture';
import { raw, db } from './rbac-fixture';
import { requestContext } from '../src/common/context/request-context';
import { PrismaService } from '../src/infra/prisma/prisma.service';
import { MemberDirectory, Membership } from '../src/modules/members/member-directory';
import { MemoActions } from '../src/modules/memos/memo-actions';
import { MemosService } from '../src/modules/memos/memos.service';

let http: Awaited<ReturnType<typeof managementApp>>;
const members = new Map<string, Membership>();
const verify = jest.fn(async (_tenant: string, ids: string[]) =>
  ids.map((id) => members.get(id)!).reverse(),
);
beforeAll(async () => {
  http = await managementApp();
  http.app.get(Evidence).register({
    verify: jest.fn(),
    reference: async (_type, key) => ({
      object_key: key,
      signed_url: '/files/test',
      expires_at: new Date().toISOString(),
    }),
  });
  jest.spyOn(http.app.get(MemberDirectory), 'verify').mockImplementation(verify);
});
afterAll(async () => {
  await http?.app.close();
});
beforeEach(() => {
  verify.mockClear();
});

async function setup(ops: string[] = []) {
  const f = await managementTenant(['memo.create', 'memo.card.create', 'memo.convert', ...ops]);
  const actor = { ...f.delegate, clientType: 'WECHAT_MINI' as const };
  const { tenantId, west } = f;
  const { id: store_id } = await raw.store.create({
    data: { tenantId, regionId: west, name: '记事门店', storeCode: 'M', lifecycleStage: 'REGULAR' },
  });
  const call = (path: string, body?: object) => http.call(actor, body ? 'POST' : 'GET', path, body);
  const target = actor.membershipId;
  members.set(target, {
    ...actor,
    displayName: '接班甲',
    membershipStatus: 'ACTIVE',
    accountStatus: 'ACTIVE',
  });
  const create = async (
    handover_target_membership_id: string | null = null,
    image_urls: string[] = [],
  ) => {
    const body = {
      store_id,
      client_msg_id: randomUUID(),
      content_text: '隐私',
      image_urls,
      handover_target_membership_id,
    };
    const result = await call('/memos', body);
    expect(result.statusCode).toBe(200);
    const id = result.json().data.id ?? result.json().data.ids[0];
    await raw.voiceMemo.updateMany({ where: { id }, data: { aiStatus: 'FAILED' } });
    return { id, body };
  };
  async function add(id: string, code: string) {
    const category = await raw.tagCategory.findFirstOrThrow({
      where: { tenantId, workstream: 'A', code },
      include: { items: true },
    });
    const tag = (code === 'LOSS' ? category.items.find((t) => t.countsAsLoss)! : category.items[0])
      .id;
    const result = await call('/memos/' + id + '/cards', {
      category_id: category.id,
      tag_item_ids: [tag],
      free_keywords: [],
      risk_level: code === 'COMPLAINT' ? 'FOOD_SAFETY_REDLINE' : 'NEUTRAL',
      summary: code,
    });
    expect(result.statusCode).toBe(200);
    return { card: result.json().data, tag };
  }
  return { ...f, call, actor, create, add, store_id, target };
}
it('matches visible parent, pin, tag SQL, cursor and siblings across role changes', async () => {
  const f = await setup(['memo.own.read', 'memo.managed.read', 'memo.handover.read']);
  const { call, tenantId, selected } = f;
  const { id } = await f.create();
  const { tag } = await f.add(id, 'COMPLAINT');
  await f.add(id, 'COMPLAINT');
  await f.add(id, 'HANDOVER');
  await f.add(id, 'OTHER');
  const next = await f.create();
  await f.add(next.id, 'EQUIPMENT');
  const path = '/memos?limit=1';
  const page = (await call(path)).json().data;
  expect(page.items[0]).toMatchObject({ id, content_text: '隐私', cards: expect.any(Array) });
  expect(page.items[0].cards).toHaveLength(4);
  expect((await call(path + '&cursor=' + page.next_cursor)).json().data.items[0].id).toBe(next.id);
  const filter = '/memos?tag_item_id=' + tag;
  const tagged = (await call(filter)).json().data;
  expect(tagged.items).toHaveLength(1);
  expect(tagged.items[0].cards).toHaveLength(2);
  expect(tagged.items[0].cards[0].is_pinned).toBe(true);
  await raw.rolePermission.deleteMany({
    where: {
      tenantId,
      roleId: selected,
      permissionCode: { in: ['memo.own.read', 'memo.managed.read'] },
    },
  });
  expect((await call(filter)).json().data.items).toEqual([]);
  const view = (await call('/memos/' + id)).json().data;
  expect(view.cards.map((c: { summary: string }) => c.summary)).toEqual(['HANDOVER']);
  expect(view.content_text).toBeUndefined();
  expect(view.images).toBeUndefined();
});
it('only the specified active membership can acknowledge, repeated ack is idempotent, public has no receipt', async () => {
  const f = await setup([
    'memo.handover.assign',
    'memo.handover.read',
    'memo.handover.ack',
    'notification.read',
  ]);
  const { target, call, store_id } = f;
  expect((await call('/stores/' + store_id + '/handover-options')).json().data).toEqual([
    { membership_id: target, name: '接班甲' },
  ]);
  const { id, body } = await f.create(target);
  const { card } = await f.add(id, 'HANDOVER');
  expect(card.canAck).toBe(true);
  const ack = '/memo-cards/' + card.id + '/ack';
  expect((await call(ack, {})).statusCode).toBe(200);
  expect((await call(ack, {})).statusCode).toBe(200);
  expect(await raw.memoCard.findFirst({ where: { id: card.id } })).toMatchObject({
    handoverAckedByMembershipId: target,
  });
  const publicCard = await f.add((await f.create()).id, 'HANDOVER');
  expect(publicCard.card.canAck).toBe(false);
  expect((await call('/memo-cards/' + publicCard.card.id + '/ack', {})).statusCode).toBe(403);
  expect(await raw.notificationLog.count({ where: { tenantId: f.tenantId } })).toBe(1);
  members.get(target)!.accountStatus = 'DISABLED';
  expect((await call('/memos', { ...body, client_msg_id: randomUUID() })).json().code).toBe(30003);
  expect(
    (
      await call('/memos', {
        ...body,
        client_msg_id: randomUUID(),
        handover_target_membership_id: randomUUID(),
      })
    ).json().code,
  ).toBe(30003);
  expect((await call('/memos', body)).statusCode).toBe(200);
  expect(await raw.voiceMemo.count({ where: { tenantId: f.tenantId } })).toBe(2);
});
it('returns only the direct receipt on write-only, no exposure on replay, no implicit assignment', async () => {
  const { call, create, add } = await setup();
  const { id, body } = await create();
  expect((await call('/memos', body)).json().data).toEqual({
    receipt_only: true,
    ids: [id],
    committed: true,
  });
  expect((await add(id, 'EQUIPMENT')).card.receipt_only).toBe(true);
  expect((await call('/memos/' + id)).statusCode).toBe(403);
  expect(
    (await call('/memos', { ...body, handover_target_user_id: randomUUID() })).statusCode,
  ).toBe(400);
});
it('uses repeatable read for manual classification and action option source checks', async () => {
  const { actor } = await setup(['memo.own.read']);
  await requestContext.run({ requestId: randomUUID() }, async () => {
    requestContext.setVerifiedSubject(actor);
    // Missing sources stop at the pre-read, without guard, write or projection transactions.
    const transaction = jest.spyOn(http.app.get(PrismaService), '$transaction');
    const snapshot = expect.objectContaining({ isolationLevel: 'RepeatableRead' });
    try {
      await expect(
        http.app.get(MemosService).classify(randomUUID(), {
          category_id: randomUUID(),
          tag_item_ids: [randomUUID()],
          free_keywords: [],
          summary: '设备',
          risk_level: 'NEUTRAL',
        }),
      ).rejects.toMatchObject({ code: 'P2025' });
      expect(transaction).toHaveBeenCalledWith(expect.any(Function), snapshot);

      transaction.mockClear();
      await expect(http.app.get(MemoActions).options(randomUUID())).rejects.toMatchObject({
        code: 'P2025',
      });
      expect(transaction).toHaveBeenCalledWith(expect.any(Function), snapshot);
    } finally {
      transaction.mockRestore();
    }
  });
});
it('manual pair, original photo, concurrent confirmations and immutable first receipt after transfer', async () => {
  const f = await setup([
    'memo.own.read',
    'action.read',
    'action.rectify.execute',
    'action.rectify.review',
  ]);
  const key = f.tenantId + '/MEMO/20261228/' + randomUUID();
  const { id } = await f.create(null, [key]);
  const { card, tag } = await f.add(id, 'EQUIPMENT');
  const path = '/memo-cards/' + card.id;
  const options = (await f.call(path + '/action-options')).json().data;
  expect(options).toMatchObject({
    default_assignee_membership_id: null,
    default_reviewer_membership_id: null,
    assignees: [{ membership_id: f.target }],
    reviewers: [{ membership_id: f.target }],
  });
  const payload = {
    assignee_membership_id: f.target,
    reviewer_membership_id: f.target,
    deadline_at: options.default_deadline_at,
    evidence_image_urls: [key],
  };
  const preview = async (changes: object = {}) =>
    f.call('/confirmations', {
      operation: 'memo.convert',
      source_id: card.id,
      payload: { ...payload, ...changes },
    });
  expect((await preview({ evidence_image_urls: [key + '1'] })).statusCode).toBe(403);
  const keys = await Promise.all([preview(), preview(), preview(), preview({ title: '不同' })]);
  expect(keys.map((k) => k.statusCode)).toEqual([200, 200, 200, 200]);
  expect(await raw.actionItem.count({ where: { sourceId: card.id } })).toBe(0);
  const commit = (i: number, extra = {}) =>
    f.call(path + '/actions', {
      ...payload,
      ...extra,
      confirmation_id: keys[i].json().data.confirmation_id,
    });
  const results = await Promise.all([commit(0), commit(1)]);
  expect(results.map((r) => r.statusCode)).toEqual([200, 200]);
  const task = await raw.actionItem.findFirstOrThrow({ where: { sourceId: card.id } });
  expect((await f.call('/memos/' + id)).json().data.cards[0].action_item_id).toBe(task.id);
  expect(task.evidenceImageUrls).toEqual([key]);
  expect(await raw.bizTagRelation.count({ where: { bizId: task.id, tagItemId: tag } })).toBe(1);
  expect(await raw.actionItem.count({ where: { sourceId: card.id } })).toBe(1);
  const other = await f.person();
  await raw.actionItem.updateMany({
    where: { id: task.id },
    data: {
      assigneeMembershipId: other.membershipId,
      assigneeAccountId: other.accountId,
      assigneeNameSnapshot: '接手人',
      status: 'DONE',
    },
  });
  members.get(f.target)!.accountStatus = 'DISABLED';
  expect((await commit(2)).json().data.id).toEqual(task.id);
  expect((await commit(3, { title: '不同' })).statusCode).toBe(409);
  expect((await preview()).statusCode).toBe(409);
  expect((await f.call(path + '/action-options')).statusCode).toBe(409);
  await raw.store.updateMany({
    where: { id: f.store_id },
    data: { regionId: await f.region('其他区域') },
  });
  const outside = await f.call(path + '/action-options');
  expect(outside.statusCode).toBe(403);
  expect(outside.json().code).toBe(20001);
});

it('non-author never receives text, keys, OTHER, or evidence reuse; empty candidates remain empty', async () => {
  const f = await setup(['memo.managed.read', 'memo.own.read']);
  const key = f.tenantId + '/MEMO/20261228/' + randomUUID();
  const { id } = await f.create(null, [key]);
  const { card } = await f.add(id, 'PREP');
  await f.add(id, 'OTHER');
  const base = '/memo-cards/' + card.id;
  const options = (await f.call(base + '/action-options')).json().data;
  expect(options).toMatchObject({
    assignees: [],
    reviewers: [],
    assignee_reason: 'UNSET',
    reviewer_reason: 'UNSET',
  });
  const other = await f.person();
  const grantId = await f.hold(f.selected, [f.west], other.membershipId);
  const actor = {
    ...f.actor,
    ...other,
    grantId,
    sessionRef: randomUUID().replaceAll('-', '').repeat(2),
  };
  await raw.roleSession.create({
    data: {
      tenantId: f.tenantId,
      clientId: actor.clientId,
      sessionRef: actor.sessionRef,
      grantId,
      roleId: actor.roleId,
      membershipId: actor.membershipId,
      contextVersion: 1n,
      expiresAt: new Date(Date.now() + 60000),
    },
  });
  const detail = (await http.call(actor, 'GET', '/memos/' + id)).json().data;
  expect(detail.images).toBeUndefined();
  expect(detail.content_text).toBeUndefined();
  expect(detail.cards).toHaveLength(1);
  const preview = await http.call(actor, 'POST', '/confirmations', {
    operation: 'memo.convert',
    source_id: card.id,
    payload: {
      deadline_at: options.default_deadline_at,
      assignee_membership_id: f.target,
      reviewer_membership_id: f.target,
      evidence_image_urls: [key],
    },
  });
  expect(preview.statusCode).toBe(403);
});
it('counts distinct loss cards per authorized store even for several loss tags on one memo', async () => {
  const f = await setup(['memo.managed.read', 'loss.alert.read']);
  const { id } = await f.create();
  const loss = await raw.tagCategory.findFirstOrThrow({
    where: { tenantId: f.tenantId, workstream: 'A', code: 'LOSS' },
    include: { items: true },
  });
  const tags = loss.items.filter((t) => t.countsAsLoss);
  expect(tags.length).toBeGreaterThan(0);
  const add = async (ids: string[]) =>
    expect(
      (
        await f.call('/memos/' + id + '/cards', {
          category_id: loss.id,
          tag_item_ids: ids,
          free_keywords: [],
          summary: '损坏',
          risk_level: 'NEUTRAL',
        })
      ).statusCode,
    ).toBe(200);
  const count = (stores: string[]) =>
    requestContext.runForTenant(f.tenantId, () => db.lossAlerts(stores, new Date()));
  for (let i = 0; i < 4; i++) await add(tags.map((t) => t.id));
  expect((await count([f.store_id])).size).toBe(0);
  await add([tags[0].id]);
  expect(await count([f.store_id])).toEqual(new Set([f.store_id]));
  expect((await count([randomUUID()])).size).toBe(0);
});

it('classifies explicit memo stores on both list and submission', async () => {
  const f = await setup(['memo.own.read']);
  const other = await setup();
  const outside = await raw.store.create({
    data: {
      tenantId: f.tenantId,
      regionId: await f.region('其他区域'),
      name: '范围外',
      storeCode: 'OTHER',
      lifecycleStage: 'REGULAR',
    },
  });
  const { body } = await f.create();
  for (const [store_id, status, code] of [
    [outside.id, 403, 20001],
    [other.store_id, 404, 10004],
  ] as const) {
    const list = await f.call('/memos?store_id=' + store_id);
    const create = await f.call('/memos', { ...body, store_id, client_msg_id: randomUUID() });
    for (const res of [list, create]) {
      expect(res.statusCode).toBe(status);
      expect(res.json().code).toBe(code);
    }
  }
});

it('only exposes a redline complaint reminder while the selected role can read the management card', async () => {
  const f = await setup(['memo.managed.read', 'notification.read']);
  const { id } = await f.create();
  await f.add(id, 'COMPLAINT');
  const where = { tenantId: f.tenantId, scene: 'FOOD_SAFETY_COMPLAINT' as const };
  expect(await raw.notificationLog.count({ where: { ...where, sendStatus: 'PENDING' } })).toBe(1);
  await raw.notificationLog.updateMany({ where, data: { sendStatus: 'SENT', sentAt: new Date() } });
  expect((await f.call('/notifications')).json().data.items[0].memo_id).toBe(id);
  await raw.rolePermission.deleteMany({
    where: { tenantId: f.tenantId, roleId: f.selected, permissionCode: 'memo.managed.read' },
  });
  expect((await f.call('/notifications')).json().data.unread_count).toBe(0);
});

it('deduplicates threshold alerts per store and membership in one Beijing day', async () => {
  const f = await setup(['memo.managed.read', 'loss.alert.read', 'notification.read']);
  const where = { tenantId: f.tenantId, scene: 'LOSS_FREQ_ALERT' as const };
  await raw.tenantRule.updateMany({ where: { tenantId: f.tenantId }, data: { lossCount: 2 } });
  await f.add((await f.create()).id, 'LOSS');
  expect(await raw.notificationLog.count({ where })).toBe(0);
  await f.add((await f.create()).id, 'LOSS');
  await f.add((await f.create()).id, 'LOSS');
  expect(await raw.notificationLog.count({ where })).toBe(1);
});
