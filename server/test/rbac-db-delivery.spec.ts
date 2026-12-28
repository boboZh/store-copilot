import Redis from 'ioredis';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { requestContext } from '../src/common/context/request-context';
import * as platform from '../src/infra/base-platform/base-platform.client';
import { MemberDirectory, Membership } from '../src/modules/members/member-directory';
import { VerifiedPeople } from '../src/modules/permissions/verified-people';
import { page } from '../src/modules/notifications/daily';
import { deliver, review, Outcome, Message } from '../src/modules/notifications/delivery';
import { SimulatedSender } from '../src/modules/notifications/simulation';
import { memoScenes, inspectionScenes } from '../src/modules/notifications/scenes';
import { managementApp } from './management-fixture';
import { tasks } from './action-fixture';
import {
  enqueue,
  notificationWorker,
  processInbox,
} from '../src/modules/notifications/notification-worker';
import { verificationEvent } from '../src/modules/notifications/verification-event';
import { config, raw, db } from './rbac-fixture';

const morning = new Date('2026-12-28T01:00:00Z');
const opts = {
  host: process.env.REDIS_HOST,
  port: Number(process.env.REDIS_PORT),
  db: Number(process.env.REDIS_DB),
  password: process.env.REDIS_PASSWORD || undefined,
  keyPrefix: process.env.REDIS_KEY_PREFIX,
};
let http: Awaited<ReturnType<typeof managementApp>>;
const members = new Map<string, Membership>();
const verify = jest.fn(async (_: string, ids: string[]) => ids.map((id) => members.get(id)!));
let redis: Redis, replica: Redis;
beforeAll(async () => {
  http = await managementApp();
  jest.spyOn(http.app.get(MemberDirectory), 'verify').mockImplementation(verify);
  redis = new Redis(opts);
  replica = new Redis(opts);
});
afterAll(async () => {
  redis?.disconnect();
  replica?.disconnect();
  await http?.app.close();
});

async function setup(
  scene: 'FOOD_SAFETY_DISPATCH' | 'VERIFY_PENDING' | 'OVERDUE_ALERT' = 'FOOD_SAFETY_DISPATCH',
  appId = randomUUID(),
) {
  const ops = [
    'notification.read',
    'action.rectify.execute',
    'action.rectify.review',
    'wechat.dispatch.receive',
    'wechat.verify.receive',
    'wechat.overdue.receive',
    'memo.create',
  ];
  const f = await tasks(http, ops);
  const actor = f.actor;
  const { tenantId, membershipId, accountId } = actor;
  const m: Membership = {
    ...actor,
    displayName: '接收人',
    membershipStatus: 'ACTIVE',
    accountStatus: 'ACTIVE',
  };
  members.set(membershipId, m);
  const row = await f.add({
    deadlineAt: new Date(+morning - 2000),
    riskLevel: 'FOOD_SAFETY_REDLINE',
    ...(scene === 'VERIFY_PENDING'
      ? {
          status: 'IN_PROGRESS_OR_VERIFY',
          assigneeMembershipId: f.other.membershipId,
          assigneeAccountId: f.other.accountId,
        }
      : { reviewerMembershipId: f.other.membershipId, reviewerAccountId: f.other.accountId }),
  });
  if (scene === 'VERIFY_PENDING')
    await raw.actionItemLog.create({
      data: {
        tenantId,
        actionItemId: row.id,
        operatorMembershipId: f.other.membershipId,
        operatorAccountId: f.other.accountId,
        operatorNameSnapshot: '提交人',
        logType: 'SUBMIT_VERIFY',
        contentText: '提交',
      },
    });
  const create = (day: string) =>
    raw.notificationLog.create({
      data: {
        tenantId,
        membershipId,
        accountId,
        nameSnapshot: '接收人',
        channel: 'WECHAT_SUBSCRIBE',
        scene,
        bizType: 'ACTION_ITEM',
        bizId: row.id,
        bizDate: new Date(day),
        title: '提醒',
      },
    });
  const event = await create('2026-12-28');
  const message = { tenantId, membershipId, scene, actionId: row.id };
  const send = jest.fn(async (_: Message): Promise<Outcome> => ({ kind: 'RECEIPT', code: 0 }));
  const sender = new SimulatedSender(appId, send);
  sender.choose(message, true);
  const people = http.app.get(VerifiedPeople);
  const run = (now = morning, client = redis, id = event.id) =>
    requestContext.runForTenant(tenantId, () =>
      deliver(db, people, client, id, 5, sender, () => now),
    );
  const scan = () =>
    requestContext.runForTenant(tenantId, () =>
      review(db, people, event.id, sender, () => morning),
    );
  const read = (id = event.id) => raw.notificationLog.findFirstOrThrow({ where: { id } });
  return { ...f, row, send, sender, message, read, run, scan, create, m, ops };
}

it('holds scheduled reminders outside Beijing 09:00–09:30, checks latest verification, suppresses self', async () => {
  for (const scene of ['VERIFY_PENDING', 'OVERDUE_ALERT'] as const) {
    const f = await setup(scene);
    await f.run(new Date(+morning - 1));
    await f.run(new Date(+morning + 1800000));
    expect(f.send).not.toHaveBeenCalled();
    expect((await f.read()).sendStatus).toBe('PENDING');
    await f.run();
    expect(f.send).toHaveBeenCalledWith(f.message);
    expect(await f.read()).toMatchObject({ sendStatus: 'SENT', sentAt: morning });
  }
  const f = await setup('VERIFY_PENDING');
  await f.log(f.row.id, 'SUBMIT_VERIFY', {}, new Date(Date.now() + 10000));
  await f.run();
  expect((await f.read()).errorMsg).toBe('INELIGIBLE');
  expect(f.send).not.toHaveBeenCalled();
}, 15000);

it('only requeues an ineligible, uncalled verification on same-day resubmission', async () => {
  for (const result of ['INELIGIBLE', 'DELIVERY_UNKNOWN', '43101', 'SENT']) {
    const f = await setup('VERIFY_PENDING');
    if (result === 'INELIGIBLE') f.m.membershipStatus = 'DISABLED';
    if (result === 'DELIVERY_UNKNOWN') f.send.mockResolvedValueOnce({ kind: 'UNKNOWN' });
    if (result === '43101') f.send.mockResolvedValueOnce({ kind: 'RECEIPT', code: 43101 });
    await f.run();
    const before = await f.read();
    expect(before.errorMsg ?? before.sendStatus).toBe(result);
    f.m.membershipStatus = 'ACTIVE';
    await requestContext.runForTenant(f.tenantId, () => {
      requestContext.setVerifiedSubject({
        ...f.actor,
        accountId: f.other.accountId,
        membershipId: f.other.membershipId,
      });
      return db.$transaction((tx) => verificationEvent(tx, f.row, 'SUBMIT_VERIFY', morning));
    });
    const after = await f.read();
    if (result === 'INELIGIBLE')
      expect(after).toMatchObject({ sendStatus: 'PENDING', errorMsg: null });
    else expect(after).toEqual(before);
    expect(
      await raw.notificationLog.count({
        where: { bizId: f.row.id, channel: 'WECHAT_SUBSCRIBE' },
      }),
    ).toBe(1);
  }
}, 15000);

it('rechecks after scan: consent, membership, authority and actual duties; never borrows a role', async () => {
  for (const change of ['consent', 'member', 'grant', 'task']) {
    const f = await setup();
    expect(await f.scan()).toBeDefined();
    if (change === 'consent') f.sender.choose(f.message, false);
    if (change === 'member') f.m.membershipStatus = 'DISABLED';
    if (change === 'grant') {
      await raw.rolePermission.deleteMany({
        where: {
          tenantId: f.tenantId,
          roleId: f.selected,
          permissionCode: 'wechat.dispatch.receive',
        },
      });
      await f.hold(
        await f.custom('独立接收', ['wechat.dispatch.receive']),
        [f.west],
        f.actor.membershipId,
      );
    }
    if (change === 'task')
      await raw.actionItem.updateMany({ where: { id: f.row.id }, data: f.neither });
    await f.run();
    expect(f.send).not.toHaveBeenCalled();
    expect((await f.read()).sendStatus).toBe('SKIPPED');
  }
}, 20000);

it('only releases confirmed non-calls; unknown, refusal and explicit failure stay terminal', async () => {
  for (const result of [
    { kind: 'NOT_CALLED' },
    { kind: 'UNKNOWN' },
    { kind: 'RECEIPT', code: 43101 },
    { kind: 'RECEIPT', code: 40037 },
  ] as const) {
    const f = await setup();
    f.send.mockImplementationOnce(async () => {
      expect((await f.read()).errorMsg).toBe('DELIVERY_UNKNOWN');
      return result;
    });
    await f.run();
    const read = await f.read();
    if (result.kind === 'NOT_CALLED') expect(read.sendStatus).toBe('PENDING');
    else if (result.kind === 'UNKNOWN') expect(read.errorMsg).toBe('DELIVERY_UNKNOWN');
    else
      expect(read).toMatchObject({
        sendStatus: result.code === 43101 ? 'SKIPPED' : 'FAILED',
        errorMsg: String(result.code),
      });
    await delay(220);
    await f.run();
    expect(f.send).toHaveBeenCalledTimes(result.kind === 'NOT_CALLED' ? 2 : 1);
  }
}, 20000);

it('shares a slot across two tenants and replicas, handles midnight and one winner for the actual day', async () => {
  const appId = randomUUID();
  const a = await setup('FOOD_SAFETY_DISPATCH', appId),
    b = await setup('FOOD_SAFETY_DISPATCH', appId);
  const midnight = new Date('2026-12-28T16:00:00Z');
  const delays = await Promise.all([a.run(midnight), b.run(midnight, replica)]);
  expect(delays).toContain(200);
  expect(a.send.mock.calls.length + b.send.mock.calls.length).toBe(1);
  const winner = a.send.mock.calls.length ? a : b;
  expect(await winner.read()).toMatchObject({ bizDate: new Date('2026-12-29'), sentAt: midnight });
  const c = await setup();
  const today = await c.create('2026-12-29');
  await c.run(midnight);
  expect((await c.read()).errorMsg).toBe('DUPLICATE');
  await Promise.all([c.run(midnight, redis, today.id), c.run(midnight, replica, today.id)]);
  expect(c.send).toHaveBeenCalledTimes(1);
}, 15000);

it('rechecks the same grant on the profile, preview, detail and daily scan', async () => {
  const f = await setup();
  const a = f.actor;
  const has = (op: string) => [...f.ops, 'action.read', 'inspection.confirm'].includes(op);
  const scenes = await requestContext.runForTenant(f.tenantId, () =>
    db.$transaction((tx) => memoScenes(tx, a.membershipId, [f.shop, f.second], has)),
  );
  expect([...scenes.get(f.shop)!]).toEqual(['FOOD_SAFETY_DISPATCH', 'OVERDUE_ALERT']);
  expect(scenes.has(f.second)).toBe(false);
  expect((await f.call('/' + f.row.id)).json().data.subscription_scenes).toEqual([
    'FOOD_SAFETY_DISPATCH',
    'OVERDUE_ALERT',
  ]);
  const task = {
    action_type: 'COMPLIANCE_FIX' as const,
    deadline_at: morning,
    assignee_membership_id: f.other.membershipId,
    reviewer_membership_id: a.membershipId,
    source_ids: [],
    title: '整改',
    description: '整改',
  };
  expect(inspectionScenes([task], a.membershipId, has)).toEqual([
    'VERIFY_PENDING',
    'OVERDUE_ALERT',
  ]);
  expect(
    inspectionScenes([task], a.membershipId, (op) => has(op) && op !== 'action.rectify.review'),
  ).toEqual([]);
  await requestContext.runForTenant(f.tenantId, () => db.$transaction(() => page(db, morning)));
  expect(
    await raw.notificationLog.count({
      where: { tenantId: f.tenantId, scene: 'OVERDUE_ALERT', channel: 'WECHAT_SUBSCRIBE' },
    }),
  ).toBe(1);
});

it('connects the real isolated BullMQ queue to the injected simulator, including a fresh scan and claim', async () => {
  const f = await setup();
  const tenants = jest.spyOn(db, 'aiWatchdogTenants').mockResolvedValue([{ tenantId: f.tenantId }]);
  const stamp = new Date(+morning + 7200000);
  verify.mockClear();
  const worker = notificationWorker(
    config,
    db,
    http.app.get(VerifiedPeople),
    f.sender,
    () => stamp,
  );
  try {
    const deadline = Date.now() + 9000;
    while (Date.now() < deadline && (await f.read()).sendStatus !== 'SENT') await delay(50);
    expect((await f.read()).sendStatus).toBe('SENT');
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls.length).toBeGreaterThanOrEqual(2);
  } finally {
    await worker.close();
    tenants.mockRestore();
  }
}, 16000);

it('leaves IAM uncertainty pending; limits a late refusal to the old simulated consent', async () => {
  const f = await setup();
  verify.mockRejectedValueOnce(new Error('temporarily unavailable'));
  await expect(f.scan()).rejects.toThrow();
  expect((await f.read()).sendStatus).toBe('PENDING');
  f.send.mockImplementationOnce(async () => {
    f.sender.choose(f.message, true);
    return { kind: 'RECEIPT', code: 43101 };
  });
  await f.run();
  expect(f.sender.subscribed(f.message)).toBe(true);
  expect(f.sender.subscribed({ ...f.message, membershipId: randomUUID() })).toBe(false);
  expect(f.sender.subscribed({ ...f.message, tenantId: randomUUID() })).toBe(false);
  expect((await f.read()).sendStatus).toBe('SKIPPED');
});

it('isolates only explicit UNKNOWN recipients and publishes known recipients across inbox pages', async () => {
  const f = await setup();
  const event = await f.read();
  const ids = Array.from({ length: 101 }, () => randomUUID()).sort();
  await raw.notificationLog.createMany({
    data: ids.map((id, index) => ({
      ...event,
      id,
      channel: 'IN_APP' as const,
      bizDate: new Date(+morning - index * 86400000),
      ...(index === 0 ? f.other : {}),
    })),
  });
  const directory = new MemberDirectory(new ConfigService({ BASE_PLATFORM_MODE: 'http' }));
  const unknown = { membership_id: f.other.membershipId, membership_status: 'UNKNOWN' };
  const known = {
    membership_id: f.actor.membershipId,
    account_id: f.actor.accountId,
    display_name: '接收人',
    membership_status: 'ACTIVE',
    account_status: 'ACTIVE',
    membership_version: 1,
    product_admin: false,
    admin_version: 1,
  };
  const request = jest.spyOn(platform, 'internalRequest');
  const sweep = () =>
    requestContext.runForTenant(f.tenantId, () =>
      processInbox(db, http.app.get(VerifiedPeople), () => morning),
    );
  const where = { tenantId: f.tenantId, channel: 'IN_APP' as const };
  try {
    const invalid = [[unknown], [unknown, unknown], [unknown, { ...known, admin_version: 0 }]];
    for (const items of invalid) {
      request.mockResolvedValueOnce({ status: 200, data: { items } });
      verify.mockImplementationOnce(directory.verify.bind(directory));
      await expect(sweep()).rejects.toMatchObject({ status: 503 });
      expect(
        await raw.notificationLog.count({ where: { ...where, sendStatus: 'PENDING' } }),
      ).toBe(101);
    }
    request.mockResolvedValueOnce({ status: 200, data: { items: [unknown, known] } });
    verify.mockClear().mockImplementationOnce(directory.verify.bind(directory));
    await sweep();
    expect(verify.mock.calls.map(([, batch]) => batch)).toEqual([
      [f.actor.membershipId, f.other.membershipId].sort(),
      [f.actor.membershipId],
      [f.actor.membershipId],
    ]);
    expect((await f.read(ids[0])).sendStatus).toBe('PENDING');
    expect((await f.read(ids[100])).sendStatus).toBe('SENT');
    expect(await raw.notificationLog.count({ where: { ...where, sendStatus: 'SENT' } })).toBe(100);
  } finally {
    request.mockRestore();
  }
}, 15000);

it('enqueues redlines across tenants before paged scheduled jobs and verifies once per page', async () => {
  const backlog = await setup('OVERDUE_ALERT');
  const urgent = await setup();
  const event = await backlog.read();
  const ids = Array.from({ length: 101 }, () => randomUUID()).sort();
  await raw.notificationLog.createMany({
    data: ids.map((id, index) => ({
      ...event,
      id,
      scene: index === 100 ? ('FOOD_SAFETY_DISPATCH' as const) : event.scene,
      bizDate: index === 100 ? event.bizDate : new Date(+morning - (index + 1) * 86400000),
    })),
  });
  backlog.sender.choose({ ...backlog.message, scene: 'FOOD_SAFETY_DISPATCH' }, true);
  backlog.sender.choose(urgent.message, true);
  const tenants = jest.spyOn(db, 'aiWatchdogTenants').mockResolvedValue([
    { tenantId: backlog.tenantId },
    { tenantId: urgent.tenantId },
  ]);
  const pages: string[][] = [];
  verify.mockClear();
  try {
    await enqueue(
      db,
      http.app.get(VerifiedPeople),
      backlog.sender,
      {
        closing: undefined,
        async addBulk(jobs) {
          pages.push(jobs.map((job) => job.data.id));
          return [];
        },
      },
      () => morning,
    );
    expect(pages.slice(0, 2)).toEqual([[ids[100]], [(await urgent.read()).id]]);
    expect(pages.map((batch) => batch.length)).toEqual([1, 1, 100, 1]);
    expect(verify.mock.calls).toEqual([
      [backlog.tenantId, [backlog.actor.membershipId]],
      [urgent.tenantId, [urgent.actor.membershipId]],
      [backlog.tenantId, [backlog.actor.membershipId]],
      [backlog.tenantId, [backlog.actor.membershipId]],
    ]);
    expect(backlog.send).not.toHaveBeenCalled();
  } finally {
    tenants.mockRestore();
  }
}, 15000);
