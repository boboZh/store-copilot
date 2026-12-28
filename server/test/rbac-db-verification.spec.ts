import { settleDuringWrite, subscriptions } from './subscription-fixture';
import { randomUUID } from 'node:crypto';
import { ForbiddenException } from '@nestjs/common';
import { tasks } from './action-fixture';
import { managementApp } from './management-fixture';
import { raw } from './rbac-fixture';
import { Evidence } from '../src/modules/memos/report-work';
let http: Awaited<ReturnType<typeof managementApp>>;
const images = new Map<string, string>();
const key = (tenantId: string) => tenantId + '/ACTION/20261228/' + randomUUID();
const rights = [
  'action.rectify.execute',
  'action.rectify.review',
  'action.prep.execute',
  'action.prep.review',
  'action.prep.complete',
  'action.prep.close',
];
beforeAll(async () => {
  http = await managementApp();
  http.app.get(Evidence).register({
    verify: async (_, keys, _store, _op, id) => {
      if (keys.some((k) => images.get(k) !== id)) throw new ForbiddenException();
    },
    reference: async (_, object_key) => ({
      object_key,
      signed_url: '/files/test',
      expires_at: new Date().toISOString(),
    }),
  });
});
afterAll(async () => {
  await http?.app.close();
});
const note = { content_text: '完成核对' };
it('requires own evidence, duplicate click commits once, same person must submit then review without reminders', async () => {
  const f = await tasks(http, rights);
  const wx = subscriptions(http, f.actor);
  const prepared = await wx.prepare();
  const original = key(f.tenantId);
  const row = await f.add({ evidenceImageUrls: [original] });
  const url = '/' + row.id;
  const submit = (image_urls: string[]) => f.call(url + '/submit-verify', { ...note, image_urls });
  const after = key(f.tenantId);
  expect((await submit([])).statusCode).toBe(400);
  expect((await submit([after])).statusCode).toBe(403);
  expect((await f.call(url + '/complete', { ...note, image_urls: [] })).statusCode).toBe(409);
  images.set(after, row.id);
  const results = await Promise.all([submit([after]), submit([after])]);
  expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  expect(
    (await wx.post('result', wx.receipt(prepared, ['reject', 'accept', 'ban']))).statusCode,
  ).toBe(200);
  expect((await f.call(url)).json().data).toMatchObject({
    status: 'IN_PROGRESS_OR_VERIFY',
    allowed_operations: ['action.rectify.review'],
    images: [{ object_key: original }],
  });
  expect((await f.call(url + '/logs')).json().data.items).toMatchObject([
    { log_type: 'SUBMIT_VERIFY', images: [{ object_key: after }] },
  ]);
  expect((await f.call(url + '/reject', note)).json().data.is_rejected).toBe(true);
  expect((await submit([after])).statusCode).toBe(200);
  expect((await f.call(url + '/approve', note)).json().data.status).toBe('DONE');
  expect((await f.call(url + '/approve', note)).statusCode).toBe(409);
  expect(await raw.actionItemLog.count({ where: { actionItemId: row.id } })).toBe(4);
  expect(await raw.notificationLog.count({ where: { bizId: row.id } })).toBe(0);
});
it('prep without photos, direct resolution from either open state and latest decision required', async () => {
  const f = await tasks(http, rights);
  const create = async () => '/' + (await f.add({ actionType: 'NEW_STORE_PREP' })).id;
  const id = await create();
  expect((await f.call(id + '/submit-prep', note)).json().data.status).toBe(
    'IN_PROGRESS_OR_VERIFY',
  );
  expect((await f.call(id + '/reject', note)).json().data.is_rejected).toBe(false);
  await f.call(id + '/submit-prep', note);
  expect((await f.call(id + '/approve', note)).json().data.status).toBe('DONE');
  for (const pending of [true, false]) {
    const path = await create();
    if (pending) await f.call(path + '/submit-prep', note);
    expect((await f.call(path + '/complete', { ...note, image_urls: [] })).json().data.status).toBe(
      'DONE',
    );
    expect((await f.call(path + '/logs')).json().data.items[0].meta.operation).toBe(
      'DIRECT_COMPLETE',
    );
    const closed = await create();
    if (pending) await f.call(closed + '/submit-prep', note);
    expect((await f.call(closed + '/close', { content_text: ' ' })).statusCode).toBe(400);
    expect((await f.call(closed + '/close', note)).json().data).toMatchObject({
      status: 'CLOSED',
      close_reason: note.content_text,
    });
  }
  const stale = await f.add({ status: 'IN_PROGRESS_OR_VERIFY' });
  expect((await f.call('/' + stale.id + '/approve', note)).statusCode).toBe(409);
});
it('review power cannot replace actual duty or the exact task permission', async () => {
  const f = await tasks(http, ['action.prep.review']);
  const row = await f.add({ status: 'IN_PROGRESS_OR_VERIFY' });
  await f.log(row.id, 'SUBMIT_VERIFY');
  expect((await f.call('/' + row.id + '/approve', note)).statusCode).toBe(403);
  const prep = await f.add({
    actionType: 'NEW_STORE_PREP',
    status: 'IN_PROGRESS_OR_VERIFY',
    ...f.neither,
  });
  await f.log(prep.id, 'SUBMIT_VERIFY');
  expect((await f.call('/' + prep.id + '/reject', note)).statusCode).toBe(403);
});
it('handover: previous assignee loses submission, successor resubmits, old proof remains and reminder waits for verification', async () => {
  const f = await tasks(http, rights);
  const old = f.other;
  await f.hold(
    await f.custom('复核', ['action.read', 'action.rectify.review', 'notification.read']),
    [f.west],
    old.membershipId,
  );
  const row = await f.add(f.neither);
  await f.log(row.id, 'SUBMIT_VERIFY');
  await f.log(row.id, 'REJECT');
  const photo = key(f.tenantId);
  images.set(photo, row.id);
  const submit = () => f.call('/' + row.id + '/submit-verify', { ...note, image_urls: [photo] });
  expect((await submit()).statusCode).toBe(403);
  const assign = async (person: { membershipId: string; accountId: string }) =>
    raw.actionItem.updateMany({
      where: { id: row.id },
      data: { assigneeMembershipId: person.membershipId, assigneeAccountId: person.accountId },
    });
  await assign(f.actor);
  await f.log(row.id, 'TRANSFER');
  expect((await submit()).statusCode).toBe(200);
  expect(await raw.notificationLog.findFirst({ where: { bizId: row.id } })).toMatchObject({
    membershipId: old.membershipId,
    sendStatus: 'PENDING',
  });
  expect(
    await raw.actionItemLog.count({ where: { actionItemId: row.id, logType: 'SUBMIT_VERIFY' } }),
  ).toBe(2);
  await assign(old);
  expect((await f.call('/' + row.id)).statusCode).toBe(403);
});
it('write-only direct completion returns only its committed ID without task data', async () => {
  const f = await tasks(http, ['action.prep.complete']);
  const row = await f.add({ actionType: 'NEW_STORE_PREP' });
  await raw.rolePermission.deleteMany({
    where: { tenantId: f.tenantId, roleId: f.selected, permissionCode: 'action.read' },
  });
  await f.refresh(f.actor);
  const result = await f.call('/' + row.id + '/complete', { ...note, image_urls: [] });
  expect(result.json().data).toEqual({ committed: true, receipt_only: true, ids: [row.id] });
  expect((await f.call('/' + row.id)).statusCode).toBe(403);
});

it('commits a verification once if the reviewer consent settles during the write', async () => {
  const f = await tasks(http, [...rights, 'notification.read']);
  await f.hold(f.selected, [f.west], f.other.membershipId);
  const row = await f.add({
    reviewerMembershipId: f.other.membershipId,
    reviewerAccountId: f.other.accountId,
  });
  const photo = key(f.tenantId);
  images.set(photo, row.id);
  const origin = await settleDuringWrite(
    http,
    f.actor,
    f.other.membershipId,
    'VERIFY_PENDING',
    () => f.call('/' + row.id + '/submit-verify', { ...note, image_urls: [photo] }),
  );
  expect(await raw.actionItemLog.count({ where: { actionItemId: row.id } })).toBe(1);
  const events = await raw.notificationLog.findMany({
    where: { tenantId: f.tenantId, bizId: row.id },
  });
  expect(events).toHaveLength(2);
  expect(events.find((e) => e.channel === 'WECHAT_SUBSCRIBE')).toMatchObject(origin);
});

it('reuses the original event when consent settles during a same-day resubmission', async () => {
  const f = await tasks(http, [...rights, 'notification.read']);
  await f.hold(f.selected, [f.west], f.other.membershipId);
  const row = await f.add({
    reviewerMembershipId: f.other.membershipId,
    reviewerAccountId: f.other.accountId,
  });
  const photo = key(f.tenantId);
  images.set(photo, row.id);
  const submit = () => f.call('/' + row.id + '/submit-verify', { ...note, image_urls: [photo] });
  const where = { tenantId: f.tenantId, bizId: row.id, scene: 'VERIFY_PENDING' as const };
  let eventId: string | undefined;
  const origin = await settleDuringWrite(
    http,
    f.actor,
    f.other.membershipId,
    'VERIFY_PENDING',
    submit,
    async (reviewer) => {
      expect((await submit()).statusCode).toBe(200);
      const event = await raw.notificationLog.findFirstOrThrow({
        where: { ...where, channel: 'WECHAT_SUBSCRIBE' },
      });
      eventId = event.id;
      expect(event).toMatchObject({
        deliverySource: 'REAL',
        bindingId: null,
        sendStatus: 'PENDING',
      });
      const rejected = await http.call(reviewer, 'POST', '/actions/' + row.id + '/reject', note);
      expect(rejected.statusCode).toBe(200);
    },
  );
  expect(await raw.actionItemLog.count({ where: { actionItemId: row.id } })).toBe(3);
  const events = await raw.notificationLog.findMany({ where });
  expect(events).toHaveLength(2);
  expect(events.find((e) => e.channel === 'WECHAT_SUBSCRIBE')).toMatchObject({
    ...origin,
    id: eventId,
    sendStatus: 'PENDING',
  });
});
