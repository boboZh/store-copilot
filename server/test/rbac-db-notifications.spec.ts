import { dispatchEvent } from '../src/modules/notifications/dispatch';
import { eligible } from '../src/modules/notifications/access';
import { verificationEvent } from '../src/modules/notifications/verification-event';
import { requestContext } from '../src/common/context/request-context';
import { MemberDirectory, Membership } from '../src/modules/members/member-directory';
import { VerifiedPeople } from '../src/modules/permissions/verified-people';
import { page, windowOpen } from '../src/modules/notifications/daily';
import { processInbox } from '../src/modules/notifications/notification-worker';
import { managementApp } from './management-fixture';
import { tasks } from './action-fixture';
import { raw, db } from './rbac-fixture';

const morning = new Date('2026-12-28T01:00:00Z');
let http: Awaited<ReturnType<typeof managementApp>>;
const members = new Map<string, Membership>();
const verify = jest.fn(async (_: string, ids: string[]) => ids.map((id) => members.get(id)!));
beforeAll(async () => {
  http = await managementApp();
  jest.spyOn(http.app.get(MemberDirectory), 'verify').mockImplementation(verify);
});
afterAll(async () => {
  await http?.app.close();
});
async function setup(extra: string[] = [], sopOps: string[] = ['sop.read', 'sop.task.receive']) {
  const f = await tasks(http, [
    'notification.read',
    'notification.mark',
    'action.rectify.execute',
    'action.rectify.review',
    ...sopOps,
    ...extra,
  ]);
  const a = f.actor;
  const member: Membership = {
    ...a,
    displayName: '测试',
    membershipStatus: 'ACTIVE',
    accountStatus: 'ACTIVE',
  };
  members.set(a.membershipId, member);
  const tenantId = f.tenantId;
  const get = (suffix = '') => http.call(a, 'GET', '/notifications' + suffix);
  const mark = (id: string) => http.call(a, 'POST', '/notifications/' + id + '/read', {});
  const sweep = () =>
    requestContext.runForTenant(tenantId, () => db.$transaction(() => page(db, morning)));
  const deliver = () =>
    requestContext.runForTenant(tenantId, () =>
      processInbox(db, http.app.get(VerifiedPeople), () => morning),
    );
  const sent = (bizId: string) =>
    raw.notificationLog.create({
      data: {
        tenantId,
        membershipId: a.membershipId,
        accountId: a.accountId,
        nameSnapshot: '甲',
        scene: 'DUE_SOON',
        channel: 'IN_APP',
        bizType: 'ACTION_ITEM',
        bizId,
        bizDate: morning,
        title: '提醒',
        sendStatus: 'SENT',
        sentAt: morning,
      },
    });
  return { ...f, get, mark, sweep, deliver, sent, member };
}
it('deduplicates both duties, excludes pending, retries uncertainty, counts before filter and marks once', async () => {
  const f = await setup();
  expect([0, 1, 30].map((n) => windowOpen(new Date(+morning + (n - 1) * 60000)))).toEqual([
    false,
    true,
    true,
  ]);
  expect(windowOpen(new Date(+morning + 1800000))).toBe(false);
  for (const offset of [-1, 3600000, 86400000])
    await f.add({ deadlineAt: new Date(+morning + offset) });
  await f.sweep();
  await f.sweep();
  const where = { tenantId: f.tenantId, channel: 'IN_APP' as const };
  const subscriptions = await raw.notificationLog.findMany({
    where: { tenantId: f.tenantId, channel: 'WECHAT_SUBSCRIBE' },
  });
  expect(subscriptions.map((row) => row.scene)).toEqual(['OVERDUE_ALERT']);
  expect((await raw.notificationLog.findMany({ where })).map((r) => r.scene).sort()).toEqual([
    'DUE_SOON',
    'OVERDUE_ALERT',
    'REVIEW_DAY',
  ]);
  verify.mockRejectedValueOnce(new Error('unknown'));
  await expect(f.deliver()).rejects.toThrow();
  expect((await f.get()).json().data.unread_count).toBe(0);
  await f.deliver();
  const first = (await f.get('?limit=1')).json().data;
  expect(first.unread_count).toBe(3);
  expect(first.items).toHaveLength(1);
  const id = first.items[0].id;
  for (const result of await Promise.all([f.mark(id), f.mark(id)]))
    expect(result.json().data).toEqual({ id });
  const read = (await f.get('?is_read=true')).json().data;
  expect(read.items).toHaveLength(1);
  expect(read.unread_count).toBe(2);
  expect((await f.get('?limit=1&cursor=' + first.next_cursor)).json().data.unread_count).toBe(2);
  expect(await raw.notificationLog.count({ where: { ...where, isRead: true } })).toBe(1);
});
it('filters revoked source coverage, disallows combining grants and hides former duties even for creator', async () => {
  const f = await setup();
  const promoted = await f.promoted([f.shop, f.second]);
  await raw.actionItem.update({
    where: { id: promoted.id },
    data: { deadlineAt: new Date(+morning - 1) },
  });
  const one = await f.sent(promoted.id);
  const allowed = () =>
    requestContext.runForTenant(f.tenantId, () =>
      db.$transaction(
        async (tx) =>
          (
            await eligible(
              tx,
              [{ ...one, scene: 'OVERDUE_ALERT' }],
              morning,
              undefined,
              'WECHAT_SUBSCRIBE',
            )
          ).size,
      ),
    );
  expect(await allowed()).toBe(1);
  const item = await f.add({
    creatorMembershipId: f.actor.membershipId,
    creatorAccountId: f.actor.accountId,
  });
  const two = await f.sent(item.id);
  expect((await f.get()).json().data.unread_count).toBe(2);
  await raw.grantScope.deleteMany({
    where: { tenantId: f.tenantId, grantId: f.actor.grantId!, regionId: f.east },
  });
  await f.hold(
    await f.custom('仅另一店', [
      'action.read',
      'notification.read',
      'sop.read',
      'sop.task.receive',
    ]),
    [f.east],
    f.actor.membershipId,
  );
  expect(await allowed()).toBe(0);
  await raw.actionItem.updateMany({ where: { id: item.id }, data: f.neither });
  expect((await f.get()).json().data).toMatchObject({ items: [], unread_count: 0 });
  for (const id of [one.id, two.id]) expect((await f.mark(id)).statusCode).toBe(404);
});
it('skips disabled recipients without forwarding to a second membership or exposing other channels', async () => {
  const f = await setup();
  const row = await f.add({ deadlineAt: new Date(+morning - 10) });
  await f.sweep();
  f.member.membershipStatus = 'DISABLED';
  await f.deliver();
  expect(
    await raw.notificationLog.findFirst({ where: { bizId: row.id, channel: 'IN_APP' } }),
  ).toMatchObject({
    sendStatus: 'SKIPPED',
    membershipId: f.actor.membershipId,
  });
  expect((await f.get()).json().data.items).toEqual([]);
});

it('never rebinds a pending event to a rejoined membership of the same account', async () => {
  const f = await setup();
  const row = await f.add({ deadlineAt: morning });
  await f.sweep();
  const { membershipId, accountId } = f.actor;
  const tenantId = f.tenantId;
  await raw.businessProfile.updateMany({
    where: { tenantId, membershipId },
    data: { accessStatus: 'DISABLED', removedAt: new Date() },
  });
  const next = await raw.businessProfile.create({
    data: {
      tenantId,
      accountId,
      membershipId: crypto.randomUUID(),
      nameSnapshot: '重入',
      accessStatus: 'ACTIVE',
    },
  });
  await f.hold(f.selected, [f.west], next.membershipId);
  await f.deliver();
  const logs = await raw.notificationLog.findMany({ where: { bizId: row.id } });
  expect(logs).toHaveLength(1);
  expect(logs[0]).toMatchObject({ membershipId, sendStatus: 'SKIPPED' });
});

it('checks multiple store duties with one store and one grant read per page', async () => {
  const f = await setup();
  const events: Awaited<ReturnType<typeof f.sent>>[] = [];
  for (const storeId of [f.shop, f.second, f.outside]) {
    const action = await f.add({ storeId });
    events.push(await f.sent(action.id));
  }
  await requestContext.runForTenant(f.tenantId, () =>
    db.$transaction(async (tx) => {
      const stores = jest.fn((args) => tx.store.findMany(args));
      const grants = jest.fn((args) => tx.memberGrant.findMany(args));
      const counted = {
        actionItem: tx.actionItem,
        store: { findMany: stores },
        memberGrant: { findMany: grants },
      } as unknown as typeof tx;
      const visible = await eligible(counted, events, morning, f.actor.grantId!);
      expect(events.map((e) => visible.has(e))).toEqual([true, true, false]);
      expect(stores).toHaveBeenCalledTimes(1);
      expect(grants).toHaveBeenCalledTimes(1);
    }),
  );
});

it.each(['SUBMIT_VERIFY', 'REJECT'] as const)(
  'reuses only an undelivered in-app row on a repeated %s',
  async (operation) => {
    const f = await setup();
    const submitting = operation === 'SUBMIT_VERIFY';
    const row = await f.add(
      submitting
        ? { assigneeAccountId: f.other.accountId, assigneeMembershipId: f.other.membershipId }
        : { reviewerAccountId: f.other.accountId, reviewerMembershipId: f.other.membershipId },
    );
    const write = () =>
      requestContext.runForTenant(f.tenantId, () => {
        requestContext.setVerifiedSubject({ ...f.actor, ...f.other });
        return db.$transaction((tx) => verificationEvent(tx, row, operation, morning));
      });
    const decide = async (initial: boolean) => {
      const operator = initial ? f.actor : f.other;
      const logType = initial ? (submitting ? 'REJECT' : 'SUBMIT_VERIFY') : operation;
      await raw.actionItem.updateMany({
        where: { id: row.id },
        data: { status: logType === 'REJECT' ? 'TODO' : 'IN_PROGRESS_OR_VERIFY' },
      });
      await raw.actionItemLog.create({
        data: {
          tenantId: f.tenantId,
          actionItemId: row.id,
          logType,
          operatorMembershipId: operator.membershipId,
          operatorAccountId: operator.accountId,
          operatorNameSnapshot: '测试',
          contentText: '核对',
          createdAt: new Date(+morning + (initial ? 0 : 1000)),
        },
      });
    };
    const where = { bizId: row.id, channel: 'IN_APP' as const };
    await write();
    await decide(true);
    await f.deliver();
    const skipped = await raw.notificationLog.findFirstOrThrow({ where });
    expect(skipped).toMatchObject({ sendStatus: 'SKIPPED', errorMsg: 'INELIGIBLE' });
    await decide(false);
    await write();
    await f.deliver();
    expect(await raw.notificationLog.findMany({ where })).toEqual([
      expect.objectContaining({ id: skipped.id, sendStatus: 'SENT', errorMsg: null }),
    ]);
    expect((await f.mark(skipped.id)).statusCode).toBe(200);
    await write();
    expect(await raw.notificationLog.findMany({ where })).toEqual([
      expect.objectContaining({ id: skipped.id, sendStatus: 'SENT', isRead: true }),
    ]);
  },
);

it('omits a dispatch prompt for a memo conversion or a successor without the dispatch event', async () => {
  const f = await setup(['memo.create']);
  const base = {
    riskLevel: 'FOOD_SAFETY_REDLINE' as const,
    reviewerMembershipId: f.other.membershipId,
    reviewerAccountId: f.other.accountId,
  };
  const memo = await f.add({ ...base, sourceType: 'MEMO', sourceId: crypto.randomUUID() });
  const transferred = await f.add({
    ...base,
    sourceType: 'INSPECTION',
    sourceId: crypto.randomUUID(),
  });
  await raw.notificationLog.create({
    data: {
      tenantId: f.tenantId,
      ...f.other,
      nameSnapshot: '原执行人',
      scene: 'FOOD_SAFETY_DISPATCH',
      channel: 'WECHAT_SUBSCRIBE',
      bizType: 'ACTION_ITEM',
      bizId: transferred.id,
      bizDate: morning,
      title: '提醒',
    },
  });
  for (const action of [memo, transferred]) {
    expect((await f.call('/' + action.id)).json().data).not.toHaveProperty('subscription_scenes');
  }
});

it('notifies a direct inspection SOP reviewer without pool rights and keeps promoted reviews separate', async () => {
  const f = await setup(['memo.create'], []);
  const assignee = {
    assigneeMembershipId: f.other.membershipId,
    assigneeAccountId: f.other.accountId,
  };
  const direct = [];
  for (const offset of [-1, 3600000, 86400000]) {
    direct.push(
      await f.add({
        ...assignee,
        actionType: 'SOP_SUGGESTION',
        sourceType: 'INSPECTION',
        sourceId: crypto.randomUUID(),
        deadlineAt: new Date(+morning + offset),
      }),
    );
  }
  // Even a single-store promotion still requires pool review rights.
  const promoted = await f.promoted([f.shop]);
  await raw.actionItem.update({ where: { id: promoted.id }, data: assignee });
  const hidden = await f.sent(promoted.id);
  await f.sweep();
  await f.deliver();
  const where = { tenantId: f.tenantId, membershipId: f.actor.membershipId };
  const notifications = await raw.notificationLog.findMany({
    where: {
      ...where,
      channel: 'IN_APP',
      bizId: { in: direct.map((a) => a.id) },
      sendStatus: 'SENT',
    },
  });
  expect(notifications.map((n) => n.scene).sort()).toEqual([
    'DUE_SOON',
    'OVERDUE_ALERT',
    'REVIEW_DAY',
  ]);
  expect((await f.get()).json().data.unread_count).toBe(3);
  expect((await f.mark(hidden.id)).statusCode).toBe(404);
  const queue = await raw.notificationLog.findMany({
    where: { ...where, channel: 'WECHAT_SUBSCRIBE' },
  });
  expect(queue.map((n) => [n.bizId, n.scene])).toEqual([[direct[0].id, 'OVERDUE_ALERT']]);
  await raw.actionItem.update({ where: { id: direct[0].id }, data: f.neither });
  expect((await f.get()).json().data.unread_count).toBe(2);
});

it('AC44 transfer creates no dispatch, leaves original events intact and uses current duties on the next scan', async () => {
  const f = await setup(['action.transfer']);
  const { tenantId, other, actor } = f;
  members.set(other.membershipId, { ...f.member, ...other });
  await f.hold(f.selected, [f.west], other.membershipId);
  const reviewer = { reviewerMembershipId: other.membershipId, reviewerAccountId: other.accountId };
  const redline = await f.add({
    ...reviewer,
    riskLevel: 'FOOD_SAFETY_REDLINE',
    deadlineAt: new Date(+morning - 1),
  });
  const noDate = await f.add(reviewer);
  const tomorrow = await f.add({ ...reviewer, deadlineAt: new Date(+morning + 86400000) });
  await requestContext.runForTenant(tenantId, () =>
    db.$transaction((tx) => dispatchEvent(tx, redline)),
  );
  const events = () =>
    raw.notificationLog.findMany({ where: { tenantId }, orderBy: { id: 'asc' } });
  const before = await events();
  expect(before).toHaveLength(2);
  for (const row of [redline, noDate, tomorrow]) {
    const result = await f.call('/' + row.id + '/transfer', {
      assignee_membership_id: other.membershipId,
      version: '0',
      content_text: '人员调整',
    });
    expect(result.statusCode).toBe(200);
  }
  expect(await events()).toEqual(before);
  expect((await f.get()).json().data.unread_count).toBe(0);
  await f.sweep();
  const all = await events();
  expect(all.filter((e) => e.scene === 'FOOD_SAFETY_DISPATCH')).toEqual(before);
  expect(before.every((e) => e.membershipId === actor.membershipId)).toBe(true);
  const reminders = all.filter((e) => e.scene !== 'FOOD_SAFETY_DISPATCH');
  expect(reminders.map((e) => e.scene).sort()).toEqual([
    'DUE_SOON',
    'OVERDUE_ALERT',
    'OVERDUE_ALERT',
  ]);
  for (const e of reminders) {
    expect(e.membershipId).toBe(other.membershipId);
    expect(e.bizId).toBe(e.scene === 'DUE_SOON' ? tomorrow.id : redline.id);
  }
});
