import { DispatchPublisher } from '../src/modules/notifications/notification-queue';
import { Queue, Worker } from 'bullmq';
import { WechatSendScheduler } from '../src/modules/notifications/wechat-scheduler';
import { reserve } from '../src/modules/notifications/wechat-slot';
import * as consent from '../src/modules/notifications/consent';
import { notificationWorker } from '../src/modules/notifications/notification-worker';
import { NotificationPublisher } from '../src/modules/notifications/notification-publish';
import { VerifiedPeople } from '../src/modules/permissions/verified-people';
import { WechatIam } from '../src/modules/notifications/wechat-iam';
import { WechatSender } from '../src/modules/notifications/wechat-send';
import { ConfigService } from '@nestjs/config';
import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Redis from 'ioredis';
import { requestContext } from '../src/common/context/request-context';
import { storeAppId, storeTemplateConfig } from '../src/config/wechat-templates';
import { templates } from '../src/modules/notifications/scenes';
import { dayOf, type Outcome } from '../src/modules/notifications/delivery';
import { WechatDelivery } from '../src/modules/notifications/wechat-delivery';
import { WechatIamError } from '../src/modules/notifications/wechat-iam';
import { WechatRuntime } from '../src/modules/notifications/wechat-runtime';
import { dispatchEvent } from '../src/modules/notifications/dispatch';
import { verificationEvent } from '../src/modules/notifications/verification-event';
import { page } from '../src/modules/notifications/daily';
import { managementApp } from './management-fixture';
import { tasks } from './action-fixture';
import { subscriptions } from './subscription-fixture';
import { db, raw } from './rbac-fixture';

let http: Awaited<ReturnType<typeof managementApp>>, redis: Redis;
beforeAll(async () => {
  http = await managementApp();
  redis = new Redis({
    host: process.env.REDIS_HOST,
    port: Number(process.env.REDIS_PORT),
    db: Number(process.env.REDIS_DB),
    keyPrefix: process.env.REDIS_KEY_PREFIX,
    password: process.env.REDIS_PASSWORD || undefined,
  });
});
afterAll(async () => {
  redis?.disconnect();
  await http?.app.close();
});
const morning = new Date('2026-12-28T01:00:00Z');
const receipt = (code: number): Outcome => ({ kind: 'RECEIPT', code });

async function setup(
  scene: 'FOOD_SAFETY_DISPATCH' | 'OVERDUE_ALERT' | 'VERIFY_PENDING' = 'FOOD_SAFETY_DISPATCH',
  appId: string = randomUUID(),
) {
  const f = await tasks(http, ['action.rectify.execute', 'action.rectify.review']);
  const { membershipId, tenantId, clientId } = f.actor;
  const fixture = {
    ...subscriptions(http, f.actor).items.find((t) => t.scene === scene)!,
    app_id: appId,
  };
  const config = new ConfigService({
    WECHAT_SEND_ENABLED: true,
    WECHAT_SEND_ENABLED_AT: '2020-01-01T00:00:00Z',
    IAM_MINI_CLIENT_ID: clientId,
    WECHAT_APP_ID: appId,
    WECHAT_ENV: fixture.environment,
    WECHAT_SUBSCRIPTION_TEMPLATES:
      appId === storeAppId
        ? storeTemplateConfig(clientId, fixture.environment)
        : JSON.stringify([fixture]),
  });
  const item = templates(config, clientId).find((t) => t.scene === scene)!;
  const bindingId = randomUUID();
  const where = { tenantId, scene, membershipId, clientId, appId, templateId: item.template_id };
  await raw.wechatSubscriptionPreference.create({
    data: { ...where, bindingId, sequence: 1n, status: 'ALLOWED' },
  });
  const choice = () => raw.wechatSubscriptionPreference.findFirstOrThrow({ where });
  const action = await f.add({
    createdAt: morning,
    riskLevel: 'FOOD_SAFETY_REDLINE',
    deadlineAt: new Date(+morning - 2000),
    ...(scene === 'VERIFY_PENDING'
      ? {
          status: 'IN_PROGRESS_OR_VERIFY',
          assigneeAccountId: f.other.accountId,
          assigneeMembershipId: f.other.membershipId,
        }
      : { reviewerAccountId: f.other.accountId, reviewerMembershipId: f.other.membershipId }),
  });
  const inside = <T>(work: () => Promise<T>) => requestContext.runForTenant(tenantId, work);
  const submit = () =>
    inside(() => {
      requestContext.setVerifiedSubject({ ...f.actor, ...f.other });
      return db.$transaction((tx) =>
        verificationEvent(tx, action, 'SUBMIT_VERIFY', morning, config),
      );
    });
  if (scene === 'VERIFY_PENDING') {
    await raw.actionItemLog.create({
      data: {
        tenantId,
        actionItemId: action.id,
        logType: 'SUBMIT_VERIFY',
        createdAt: morning,
        operatorMembershipId: f.other.membershipId,
        operatorAccountId: f.other.accountId,
        operatorNameSnapshot: '甲',
        contentText: '验收',
      },
    });
    await submit();
  } else if (scene === 'OVERDUE_ALERT')
    await inside(() => db.$transaction(() => page(db, morning, undefined, config)));
  else await inside(() => db.$transaction((tx) => dispatchEvent(tx, action, config)));
  const { id } = await raw.notificationLog.findFirstOrThrow({
    where: { tenantId, bizId: action.id, channel: 'WECHAT_SUBSCRIBE' },
  });
  const read = () => raw.notificationLog.findFirstOrThrow({ where: { id } });
  const accessToken = jest.fn(async (rejected?: string) => ({
    app_id: appId,
    expires_in: 300,
    access_token: 'test-secret',
    token_version: rejected ? 'new' : 'old',
  }));
  const recipient = {
    membership_id: membershipId,
    binding_id: bindingId,
    openid: 'test-recipient',
    status: 'AVAILABLE' as const,
  };
  const recipients = () => new Map([[membershipId, recipient]]);
  const resolveRecipients = jest.fn(async () => recipients());
  const runtime = new WechatRuntime(
    { clientId, appId },
    { accessToken, resolveRecipients, verifyConsent: jest.fn() },
  );
  const send = jest.fn<ReturnType<WechatSender['send']>, Parameters<WechatSender['send']>>(
    async () => receipt(0),
  );
  let stamp = morning;
  const delivery = new WechatDelivery(db, config, redis, runtime, { send }, () => stamp);
  const run = (now = morning) =>
    inside(() => {
      stamp = now;
      return delivery.deliver(id);
    });
  const change = (data: Parameters<typeof raw.actionItem.updateMany>[0]['data']) =>
    raw.actionItem.updateMany({ where: { id: action.id }, data });
  return {
    ...f,
    config,
    appId,
    id,
    item,
    choice,
    where,
    read,
    run,
    send,
    change,
    setClock: (time: Date) => {
      stamp = time;
    },
    submit,
    accessToken,
    resolveRecipients,
    recipient,
    recipients,
    inside,
  };
}

it.each(['FOOD_SAFETY_DISPATCH', 'VERIFY_PENDING', 'OVERDUE_ALERT'] as const)(
  'delivers the registered %s fields using the current store and task',
  async (scene) => {
    const f = await setup(scene, storeAppId);
    await raw.store.updateMany({
      where: { tenantId: f.tenantId, id: f.shop },
      data: { name: '杭州西湖店' },
    });
    await f.change({ title: '用户原文 13800000000', description: 'https://example.com/' });
    await delay(220); // These cases share the same AppID rate limit.
    await f.run();
    const row = await f.read();
    expect(row).toMatchObject({ sendStatus: 'SENT', templateId: f.item.template_id });
    const message = f.send.mock.calls[0][0];
    expect(message.page).toBe('pages/todo/detail?id=' + row.bizId + '&tenant=' + f.tenantId);
    const store = { value: '杭州西湖店' };
    const task = { value: f.category.name + '·合规整改' };
    if (scene === 'FOOD_SAFETY_DISPATCH') {
      expect(message.data).toEqual({
        thing2: store,
        thing1: { value: '食安红线整改派单' },
        thing4: { value: '发现食品安全红线问题' },
        thing5: { value: '请立即查看并处理' },
      });
    } else if (scene === 'VERIFY_PENDING') {
      expect(message.data).toEqual({
        thing1: store,
        thing2: task,
        time3: { value: '2026-12-28 09:00' },
      });
    } else {
      expect(message.data).toEqual({
        thing1: store,
        thing2: task,
        time3: { value: '2026-12-28 08:59' },
        thing4: { value: '任务已逾期，请及时跟进处理' },
      });
    }
  },
);

it.each([
  'grant',
  'handover',
  'closed',
  'disabled',
  'binding',
  'denied',
  'lease',
  'switch',
] as const)('rechecks %s after taking the shared slot', async (kind) => {
  const f = await setup();
  f.resolveRecipients.mockImplementationOnce(async () => {
    if (db.inTransaction) throw new Error('IAM in transaction');
    if (kind === 'grant')
      await raw.rolePermission.deleteMany({
        where: {
          tenantId: f.tenantId,
          roleId: f.selected,
          permissionCode: 'action.rectify.execute',
        },
      });
    if (kind === 'handover') await f.change(f.neither);
    if (kind === 'closed') await f.change({ status: 'DONE' });
    if (kind === 'disabled')
      await raw.businessProfile.updateMany({
        where: { tenantId: f.tenantId, membershipId: f.actor.membershipId },
        data: { accessStatus: 'DISABLED', removedAt: new Date() },
      });
    if (kind === 'binding') f.recipient.binding_id = randomUUID();
    if (kind === 'denied')
      await raw.wechatSubscriptionPreference.updateMany({
        where: f.where,
        data: { status: 'DENIED', sequence: 2n, bindingId: null },
      });
    if (kind === 'lease') await redis.set('wechat:rate:' + f.appId, 'other', 'PX', 1000);
    if (kind === 'switch') f.config.set('WECHAT_SEND_ENABLED', false);
    return f.recipients();
  });
  await f.run();
  expect(f.resolveRecipients).toHaveBeenCalledTimes(1);
  expect(f.send).not.toHaveBeenCalled();
  expect(await f.read()).toMatchObject({
    sendStatus: kind === 'lease' ? 'PENDING' : 'SKIPPED',
    attemptId: null,
    transientRetries: 0,
  });
});

it.each([40001, 42001])('refreshes once after %s and rechecks before retry', async (code) => {
  const f = await setup();
  f.send
    .mockResolvedValueOnce(receipt(code))
    .mockResolvedValueOnce(receipt(code === 40001 ? 0 : code));
  await f.run();
  const first = await f.read();
  expect(first).toMatchObject({ sendStatus: 'PENDING', tokenRetries: 1, transientRetries: 0 });
  await delay(225);
  await f.run();
  await f.run();
  const final = await f.read();
  expect(final.sendStatus).toBe(code === 40001 ? 'SENT' : 'FAILED');
  expect(final.attemptId).not.toBe(first.attemptId);
  expect(f.accessToken.mock.calls).toEqual([[undefined], ['old']]);
  expect(f.resolveRecipients).toHaveBeenCalledTimes(2);
  expect(f.send).toHaveBeenCalledTimes(2);
});
it('revalidates the rejected version when another replica resumes after a throttled refresh', async () => {
  const f = await setup();
  const old = randomUUID();
  const fresh = randomUUID();
  const result = (version: string) => ({
    app_id: f.appId,
    expires_in: 300,
    access_token: version === old ? 'old-secret' : 'fresh-secret',
    token_version: version,
  });
  f.accessToken
    .mockResolvedValueOnce(result(old))
    .mockRejectedValueOnce(new WechatIamError('RATE_LIMITED', 15));
  f.send.mockResolvedValueOnce(receipt(40001));
  await f.run();
  const failed = await f.read();
  expect(failed).toMatchObject({ sendStatus: 'PENDING', tokenRetries: 1, transientRetries: 1 });
  expect(+failed.nextAttemptAt! - +morning).toBeGreaterThanOrEqual(15000);
  expect(failed.errorMsg).not.toContain('old-secret');
  await delay(220);

  const accessToken = jest.fn(async (rejected?: string) => result(rejected === old ? fresh : old));
  const runtime = new WechatRuntime(
    { clientId: f.actor.clientId, appId: f.appId },
    { accessToken, resolveRecipients: f.resolveRecipients, verifyConsent: jest.fn() },
  );
  const send = jest.fn(async () => receipt(0));
  const delivery = new WechatDelivery(
    db,
    f.config,
    redis,
    runtime,
    { send },
    () => failed.nextAttemptAt!,
  );
  try {
    await runtime.credential();
    await f.inside(() => delivery.deliver(f.id));
    expect(accessToken).toHaveBeenLastCalledWith(old);
    expect(send).toHaveBeenCalledWith(
      expect.anything(),
      f.recipient.openid,
      'fresh-secret',
      expect.objectContaining({
        beforeWrite: expect.any(Function),
        onWrite: expect.any(Function),
      }),
    );
    expect(await f.read()).toMatchObject({
      sendStatus: 'SENT',
      errorMsg: null,
      tokenRetries: 1,
    });
  } finally {
    runtime.close();
  }
});

it.each([false, true])('fences 43101 by actual consent version, newer choice=%s', async (newer) => {
  const f = await setup();
  await raw.wechatSubscriptionPreference.updateMany({ where: f.where, data: { sequence: 2n } });
  f.send.mockImplementationOnce(async () => {
    if (newer)
      await raw.wechatSubscriptionPreference.updateMany({ where: f.where, data: { sequence: 3n } });
    return receipt(43101);
  });
  await f.run();
  await f.run();
  expect(await f.choice()).toMatchObject({
    status: newer ? 'ALLOWED' : 'DENIED',
    sequence: newer ? 3n : 2n,
  });
  expect(await f.read()).toMatchObject({
    sendStatus: 'SKIPPED',
    errorMsg: '43101',
    attemptSequence: 2n,
    preferenceSequence: 1n,
  });
  expect(f.send).toHaveBeenCalledTimes(1);
});
it.each(['CONFIGURATION', 'PRODUCT_NOT_SUBSCRIBED', 'RATE_LIMITED', 'UNAVAILABLE'] as const)(
  'persists safe C07 failure %s',
  async (reason) => {
    const f = await setup('OVERDUE_ALERT');
    f.resolveRecipients.mockRejectedValueOnce(new WechatIamError(reason, 60));
    const late = new Date(+morning + 1799000);
    await f.run(late);
    const row = await f.read();
    if (reason === 'CONFIGURATION') expect(row.sendStatus).toBe('FAILED');
    else if (reason === 'PRODUCT_NOT_SUBSCRIBED') expect(row.sendStatus).toBe('SKIPPED');
    else
      expect(row).toMatchObject({
        sendStatus: 'PENDING',
        nextAttemptAt: new Date(+morning + 86400000),
        transientRetries: 1,
      });
    expect(f.send).not.toHaveBeenCalled();
  },
);
it('exhausts only confirmed non-call retries with increasing jitter and no window spin', async () => {
  const f = await setup('VERIFY_PENDING');
  f.send.mockResolvedValue({ kind: 'NOT_CALLED' });
  await f.run(new Date(+morning - 60000));
  expect((await f.read()).nextAttemptAt).toEqual(morning);
  let now = morning;
  for (const seconds of [5, 30, 120]) {
    await f.run(now);
    const row = await f.read();
    expect(row.attemptId).toBeNull();
    expect(+row.nextAttemptAt! - +now).toBeGreaterThanOrEqual(seconds * 1000);
    expect(+row.nextAttemptAt! - +now).toBeLessThanOrEqual(seconds * 1200);
    await f.run(now);
    now = row.nextAttemptAt!;
    await delay(220);
  }
  await f.run(now);
  expect(await f.read()).toMatchObject({
    sendStatus: 'FAILED',
    transientRetries: 3,
    tokenRetries: 0,
  });
  expect(f.send).toHaveBeenCalledTimes(4);
});
it('honors a same-day resubmission only if eligibility expired before any call', async () => {
  const f = await setup('VERIFY_PENDING');
  await f.change({ status: 'TODO' });
  await f.run();
  expect((await f.read()).errorMsg).toBe('INELIGIBLE');
  await f.change({ status: 'IN_PROGRESS_OR_VERIFY' });
  await f.submit();
  f.send.mockResolvedValueOnce(receipt(40001));
  await f.run();
  await f.change({ status: 'TODO' });
  await f.run();
  await f.submit();
  expect(await f.read()).toMatchObject({
    sendStatus: 'SKIPPED',
    tokenRetries: 1,
    errorMsg: 'INELIGIBLE',
  });
  expect(f.send).toHaveBeenCalledTimes(1);
});
it.each(['unknown', 'write', 'late'] as const)(
  'keeps durable claim after %s and refuses automatic replay',
  async (kind) => {
    const f = await setup();
    let claimed = false;
    f.send.mockImplementationOnce(async () => {
      const row = await f.read();
      claimed = !db.inTransaction && !!row.attemptId && row.errorMsg === 'DELIVERY_UNKNOWN';
      if (kind === 'write')
        jest.spyOn(db.notificationLog, 'updateMany').mockRejectedValueOnce(new Error('lost write'));
      if (kind === 'late')
        await raw.notificationLog.updateMany({
          where: { id: f.id },
          data: { attemptId: randomUUID() },
        });
      return kind === 'unknown' ? { kind: 'UNKNOWN' } : receipt(0);
    });
    try {
      if (kind === 'write') await expect(f.run()).rejects.toThrow('lost write');
      else await f.run();
    } finally {
      jest.restoreAllMocks();
    }
    await f.run();
    expect(claimed).toBe(true);
    expect(await f.read()).toMatchObject({ sendStatus: 'FAILED', errorMsg: 'DELIVERY_UNKNOWN' });
    expect(f.send).toHaveBeenCalledTimes(1);
  },
);

it('shares one AppID across processes, fences duplicates across midnight and survives a killed writer', async () => {
  const appId = randomUUID();
  const a = await setup('FOOD_SAFETY_DISPATCH', appId),
    b = await setup('FOOD_SAFETY_DISPATCH', appId);
  const midnight = new Date('2026-12-28T16:00:00Z');
  const stamps: number[] = [];
  let crash = false;
  const server = createServer((req, res) => {
    stamps.push(performance.now());
    req.resume();
    if (crash) return;
    res.end('{"errcode":0,"errmsg":"ok"}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const children = [0, 1].map(() =>
    fork(join(__dirname, 'wechat-replica.cjs'), [], {
      execArgv: ['-r', 'ts-node/register/transpile-only'],
      silent: true,
    }),
  );
  const send = async (child: ChildProcess, f: typeof a, id = f.id) => {
    child.send({ tenantId: f.tenantId, id, now: midnight, port, item: f.item });
    return (await once(child, 'message'))[0] as 'done' | 'requeue';
  };
  try {
    await Promise.all(children.map((c) => once(c, 'message')));
    const results = await Promise.all([send(children[0], a), send(children[1], b)]);
    expect(results.sort()).toEqual(['done', 'requeue']);
    await delay(220);
    const next = (await a.read()).sendStatus === 'SENT' ? b : a;
    await Promise.all(children.map((c) => send(c, next)));
    expect(stamps).toHaveLength(2);
    expect(stamps[1] - stamps[0]).toBeGreaterThanOrEqual(195);
    for (const f of [a, b])
      expect(await f.read()).toMatchObject({ bizDate: dayOf(midnight), sendStatus: 'SENT' });
    const duplicate = await setup();
    await raw.notificationLog.create({
      data: { ...(await duplicate.read()), id: randomUUID(), bizDate: dayOf(midnight) },
    });
    await duplicate.run(midnight);
    expect((await duplicate.read()).errorMsg).toBe('DUPLICATE');
    const lost = await setup();
    crash = true;
    const arrived = once(server, 'request');
    children[0].send({
      tenantId: lost.tenantId,
      id: lost.id,
      now: midnight,
      port,
      item: lost.item,
    });
    await arrived;
    children[0].kill('SIGKILL');
    await once(children[0], 'exit');
    await send(children[1], lost);
    expect(await lost.read()).toMatchObject({ sendStatus: 'FAILED', errorMsg: 'DELIVERY_UNKNOWN' });
    expect(stamps).toHaveLength(3);
  } finally {
    for (const c of children) if (c.connected) c.disconnect();
    server.closeAllConnections();
    server.close();
  }
}, 25000);

it('observes a refusal committed while the final claim waited for the profile lock', async () => {
  const f = await setup();
  const lock = db.lockProfiles.bind(db);
  const spy = jest
    .spyOn(db, 'lockProfiles')
    .mockImplementationOnce(lock)
    .mockImplementationOnce(async (ids) => {
      await raw.wechatSubscriptionPreference.updateMany({
        where: f.where,
        data: { status: 'DENIED', sequence: 2n, bindingId: null },
      });
      await lock(ids);
    });
  try {
    await f.run();
    expect(f.send).not.toHaveBeenCalled();
    expect((await f.read()).sendStatus).toBe('SKIPPED');
  } finally {
    spy.mockRestore();
  }
});

it.each([40003, 40037, 47003, 41030, 43107, 43108])(
  'keeps explicit code %i terminal and never redirects',
  async (code) => {
    const f = await setup();
    f.send.mockResolvedValueOnce(receipt(code));
    await f.run();
    await f.run();
    expect(await f.read()).toMatchObject({
      sendStatus: 'FAILED',
      errorMsg: String(code),
      transientRetries: 0,
    });
    expect(f.send).toHaveBeenCalledTimes(1);
  },
);

it('limits refill, prioritizes dispatches, publishes only IDs and skips old or disabled sources', async () => {
  const f = await setup();
  const row = await f.read();
  const dates = Array.from({ length: 60 }, (_, i) => new Date(+morning - (i + 1) * 86400000));
  const copies = dates.map((bizDate) => ({
    ...row,
    bizDate,
    id: randomUUID(),
  }));
  const expected = [row.id, ...copies.map(({ id }) => id)].sort();
  await raw.notificationLog.createMany({
    data: copies,
  });
  const other = await raw.notificationLog.create({
    data: { ...row, id: randomUUID(), scene: 'OVERDUE_ALERT' },
  });
  for (const [index, source] of [null, 'DISABLED', 'SIMULATION', 'REAL'].entries()) {
    await raw.notificationLog.create({
      data: {
        ...row,
        id: randomUUID(),
        bizDate: new Date(+dates.at(-1)! - (index + 1) * 86400000),
        deliverySource: source,
        createdAt: new Date(0),
      },
    });
  }
  const tenants = jest.spyOn(db, 'aiWatchdogTenants').mockResolvedValue([{ tenantId: f.tenantId }]);
  try {
    const publish = new NotificationPublisher(db, f.config, () => morning);
    const bulk = jest.fn().mockResolvedValue([]);
    await publish.poll(bulk, () => true);
    expect(bulk).toHaveBeenCalledTimes(1);
    const urgent = bulk.mock.calls[0][0];
    expect(urgent).toHaveLength(50);
    bulk.mockClear();
    await publish.poll(bulk, () => true);
    expect(bulk).toHaveBeenCalledTimes(2);
    const remaining = bulk.mock.calls[0][0];
    expect(remaining).toHaveLength(11);
    const all = [...urgent, ...remaining];
    expect(all.map((job) => job.data.id)).toEqual(expected);
    for (const job of all) {
      expect(job.opts.priority).toBe(1);
      expect(job.data).toEqual({ tenantId: f.tenantId, id: expect.any(String) });
    }
    expect(bulk.mock.calls[1][0]).toEqual([
      expect.objectContaining({
        name: 'send',
        data: { tenantId: f.tenantId, id: other.id },
        opts: expect.objectContaining({ priority: 3 }),
      }),
    ]);
    f.config.set('WECHAT_SEND_ENABLED', false);
    await publish.poll(bulk, () => true);
    expect(bulk).toHaveBeenCalledTimes(2);
  } finally {
    tenants.mockRestore();
  }
});

it('rotates dispatch pages across tenants and finishes a fixed backlog despite new arrivals', async () => {
  const a = await setup();
  const b = await setup();
  const first = await a.read();
  const second = await b.read();
  const copies = (row: typeof first, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      ...row,
      id: randomUUID(),
      createdAt: new Date(+row.createdAt + i + 1),
      bizDate: new Date(+morning - (i + 1) * 86400000),
    }));
  const backlog = copies(first, 100);
  const other = copies(second, 50);
  const scheduled = {
    ...first,
    id: randomUUID(),
    scene: 'OVERDUE_ALERT',
  } as const;
  await raw.notificationLog.createMany({
    data: [...backlog, ...other, scheduled],
  });
  const tenants = jest
    .spyOn(db, 'aiWatchdogTenants')
    .mockResolvedValue([{ tenantId: a.tenantId }, { tenantId: b.tenantId }]);
  try {
    const publish = new NotificationPublisher(db, a.config, () => morning);
    const batches: string[][] = [];
    const poll = () =>
      publish.poll(
        async (jobs) => {
          batches.push(jobs.map(({ data }) => data.id));
          return [];
        },
        () => true,
      );
    const idsA = [first, ...backlog].map(({ id }) => id);
    const idsB = [second, ...other].map(({ id }) => id);
    await poll();
    expect(batches).toEqual([idsA.slice(0, 50), idsB.slice(0, 50)]);
    await raw.notificationLog.create({
      data: {
        ...first,
        id: randomUUID(),
        createdAt: new Date(+first.createdAt + 101),
        bizDate: new Date(+morning - 101 * 86400000),
      },
    });
    await poll();
    expect(batches.slice(2)).toEqual([idsA.slice(50, 100), idsB.slice(50)]);
    await poll();
    expect(batches.slice(4)).toEqual([idsA.slice(100), [scheduled.id]]);
  } finally {
    tenants.mockRestore();
  }
});

it('runs the real BullMQ processor without exposing credentials or replaying pre-activation rows', async () => {
  const f = await setup();
  const row = await f.read();
  const old = await raw.notificationLog.create({
    data: { ...row, id: randomUUID(), createdAt: new Date(0), bizDate: new Date('2019-12-28') },
  });
  const prefix = process.env.REDIS_KEY_PREFIX + f.tenantId + ':';
  f.config.set('redis', {
    host: process.env.REDIS_HOST,
    port: Number(process.env.REDIS_PORT),
    db: Number(process.env.REDIS_DB),
    password: process.env.REDIS_PASSWORD || undefined,
    keyPrefix: prefix,
  });
  jest.spyOn(db, 'aiWatchdogTenants').mockResolvedValue([{ tenantId: f.tenantId }]);
  jest.spyOn(WechatIam.prototype, 'accessToken').mockImplementation(f.accessToken);
  jest.spyOn(WechatIam.prototype, 'resolveRecipients').mockImplementation(f.resolveRecipients);
  let content = '';
  const send = jest.spyOn(WechatSender.prototype, 'send').mockImplementation(async () => {
    const job = 'bull:notifications:send-' + f.tenantId + '-' + row.id;
    content = JSON.stringify(await redis.hgetall(f.tenantId + ':' + job));
    return receipt(0);
  });
  const worker = notificationWorker(
    f.config,
    db,
    http.app.get(VerifiedPeople),
    undefined,
    () => new Date(+morning + 3600000),
  );
  try {
    const deadline = Date.now() + 6500;
    while (Date.now() < deadline && (await f.read()).sendStatus !== 'SENT') await delay(50);
    expect(await f.read()).toMatchObject({ sendStatus: 'SENT', attemptSequence: 1n });
    expect(send).toHaveBeenCalledTimes(1);
    expect(content).toContain(row.id);
    expect(
      content + JSON.stringify(await f.read(), (_, v) => (typeof v === 'bigint' ? String(v) : v)),
    ).not.toMatch(/test-recipient|test-secret|access_token|openid|touser/);
    expect((await raw.notificationLog.findFirstOrThrow({ where: { id: old.id } })).sendStatus).toBe(
      'PENDING',
    );
  } finally {
    await worker.close();
    jest.restoreAllMocks();
  }
}, 12000);

it('services expiring consent ahead of a dispatch backlog and scans all tenants before scheduled sends', async () => {
  const f = await setup();
  const tenants = Array.from({ length: 101 }, () => ({ tenantId: randomUUID() }));
  const first = tenants[0].tenantId;
  const last = tenants[100].tenantId;
  const dispatch = randomUUID();
  const scheduled = randomUUID();
  const consent = randomUUID();
  const source = {
    aiWatchdogTenants: async (after?: string) => {
      const start = after ? tenants.findIndex((t) => t.tenantId === after) + 1 : 0;
      return tenants.slice(start, start + 100);
    },
    wechatSubscriptionReceipt: {
      findMany: async () => (requestContext.requireTenant() === first ? [{ id: consent }] : []),
    },
    notificationLog: {
      findMany: async ({ where }: { where: { scene: unknown } }) => {
        const tenant = requestContext.requireTenant();
        if (where.scene === 'FOOD_SAFETY_DISPATCH')
          return tenant === last ? [{ id: dispatch }] : [];
        return tenant === first ? [{ id: scheduled }] : [];
      },
    },
  } as unknown as typeof db;
  const publisher = new NotificationPublisher(source, f.config, () => morning);
  const jobs: { data: { id: string }; opts?: { priority?: number } }[] = [];
  const poll = () =>
    publisher.poll(
      async (batch) => {
        jobs.push(...batch);
        return [];
      },
      () => true,
    );
  await poll();
  await poll();
  const sends = jobs.filter((job) => job.data.id !== consent);
  expect(sends.map((job) => job.data.id)).toEqual([dispatch, scheduled]);
  expect(jobs.find((job) => job.data.id === consent)?.opts?.priority).toBe(0);
  expect(sends.map((job) => job.opts?.priority)).toEqual([1, 3]);
});

it.each(['window', 'midnight', 'lease', 'success'] as const)(
  'checks %s at POST write after the handshake',
  async (kind) => {
    const f = await setup(kind === 'midnight' ? 'FOOD_SAFETY_DISPATCH' : 'OVERDUE_ALERT');
    const start =
      kind === 'midnight'
        ? new Date('2026-12-28T15:59:59.950Z')
        : new Date('2026-12-28T01:29:59.950Z');
    const written = new Date(+start + (kind === 'success' || kind === 'lease' ? 20 : 100));
    const write = jest.fn();
    f.send.mockImplementationOnce(async (_message, _recipient, _token, guard) => {
      f.setClock(written);
      if (kind === 'lease') await redis.set('wechat:rate:' + f.appId, 'another', 'PX', 1000);
      if (!(await guard!.beforeWrite()))
        return { kind: 'NOT_CALLED' as const, deferred: true as const };
      write();
      guard!.onWrite();
      return receipt(0);
    });
    await f.run(start);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(kind === 'success' ? 1 : 0);
    const row = await f.read();
    if (kind === 'success') expect(row).toMatchObject({ sendStatus: 'SENT', sentAt: written });
    else {
      expect(row).toMatchObject({
        sendStatus: 'PENDING',
        attemptId: null,
        attemptSequence: null,
        transientRetries: 0,
        tokenRetries: 0,
      });
      if (kind === 'window') expect(row.nextAttemptAt).toEqual(new Date(+morning + 86400000));
      if (kind === 'lease') expect(await redis.get('wechat:rate:' + f.appId)).toBe('another');
    }
  },
);

it.each(['denied', 'closed', 'handover', 'renewed'] as const)(
  'does not write after %s during TLS setup',
  async (kind) => {
    const f = await setup();
    const write = jest.fn();
    f.send.mockImplementationOnce(async (_message, _recipient, _token, guard) => {
      expect(db.inTransaction).toBe(false);
      if (kind === 'denied' || kind === 'renewed')
        await raw.wechatSubscriptionPreference.updateMany({
          where: f.where,
          data: { status: kind === 'denied' ? 'DENIED' : 'ALLOWED', sequence: 2n },
        });
      if (kind === 'closed') await f.change({ status: 'DONE' });
      if (kind === 'handover') await f.change(f.neither);
      if (!(await guard!.beforeWrite()))
        return { kind: 'NOT_CALLED' as const, deferred: true as const };
      write();
      guard!.onWrite();
      return receipt(0);
    });
    await f.run();
    expect(write).not.toHaveBeenCalled();
    expect(await f.read()).toMatchObject({
      sendStatus: 'PENDING',
      attemptId: null,
      attemptSequence: null,
      transientRetries: 0,
    });
    await f.run(new Date(+morning + 1000));
    expect(f.send).toHaveBeenCalledTimes(kind === 'renewed' ? 2 : 1);
    expect(await f.read()).toMatchObject(
      kind === 'renewed' ? { sendStatus: 'SENT', attemptSequence: 2n } : { sendStatus: 'SKIPPED' },
    );
  },
);

it('keeps a returned dispatch ahead of scheduled sends across the second consent check', async () => {
  const tenantId = randomUUID();
  const prefix = process.env.REDIS_KEY_PREFIX + tenantId + ':';
  const connection = {
    host: process.env.REDIS_HOST,
    port: Number(process.env.REDIS_PORT),
    db: Number(process.env.REDIS_DB),
    password: process.env.REDIS_PASSWORD || undefined,
  };
  const config = new ConfigService({
    redis: { ...connection, keyPrefix: prefix },
    NOTIFICATION_WORKER_CONCURRENCY: 1,
    WECHAT_SEND_ENABLED: true,
  });
  const queue = new Queue('notifications', { prefix: prefix + 'bull', connection });
  const first = randomUUID(),
    second = randomUUID(),
    dispatch = randomUUID(),
    scheduled = randomUUID();
  const seen: string[] = [];
  const attempts: string[] = [];
  jest.spyOn(db, 'aiWatchdogTenants').mockResolvedValue([]);
  jest.spyOn(consent, 'checkConsent').mockImplementation(async (_db, _config, id) => {
    seen.push(id);
    if (id === second) await delay(300);
  });
  jest.spyOn(WechatDelivery.prototype, 'deliver').mockImplementation(async (id) => {
    attempts.push(id);
    if (attempts.length === 1) return 'requeue' as const;
    seen.push(id);
    return undefined;
  });
  let worker: ReturnType<typeof notificationWorker> | undefined;
  try {
    for (const id of [first, second, dispatch, scheduled]) {
      const check = id === first || id === second;
      await queue.add(
        check ? 'consent' : 'send',
        { tenantId, id },
        {
          jobId: (check ? '' : 'send-') + tenantId + '-' + id,
          priority: check ? 0 : id === dispatch ? 1 : 3,
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
    }
    worker = notificationWorker(
      config,
      db,
      http.app.get(VerifiedPeople),
      undefined,
      () => new Date(+morning + 3600000),
    );
    const end = Date.now() + 3500;
    while (Date.now() < end && seen.length < 4) await delay(25);
    expect(attempts).toEqual([dispatch, dispatch, scheduled]);
    expect(seen).toEqual([first, second, dispatch, scheduled]);
  } finally {
    await worker?.close();
    await queue.close();
    jest.restoreAllMocks();
  }
}, 8000);

// Exercise the real shared queue, eligibility transactions and AppID lease.
// Only IAM and the final HTTP exchange are synthetic.
it.each(['cooldown', 'waiting', 'handshake', 'written', 'urgentWritten', 'ineligible'] as const)(
  'selects the next eligible send across tenants and workers during %s',
  async (phase) => {
    const normal = await setup('OVERDUE_ALERT');
    const urgent = await setup('FOOD_SAFETY_DISPATCH', normal.appId);
    const key = normal.tenantId + ':';
    const prefix = process.env.REDIS_KEY_PREFIX + key;
    const connection = {
      host: process.env.REDIS_HOST,
      port: Number(process.env.REDIS_PORT),
      db: Number(process.env.REDIS_DB),
      password: process.env.REDIS_PASSWORD || undefined,
    };
    const config = normal.config;
    config.set('redis', { ...connection, keyPrefix: prefix });
    config.set('NOTIFICATION_WORKER_CONCURRENCY', 1);
    config.set('WECHAT_SEND_QPS', phase === 'cooldown' ? 1 : 5);
    config.set('WECHAT_SUBSCRIPTION_TEMPLATES', JSON.stringify([normal.item, urgent.item]));
    const queue = new Queue('notifications', { prefix: prefix + 'bull', connection });
    const enqueue = (f: typeof normal) =>
      queue.add(
        'send',
        { tenantId: f.tenantId, id: f.id },
        {
          jobId: 'send-' + f.tenantId + '-' + f.id,
          priority: f === urgent ? 1 : 3,
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
    const writes: { template: string; at: number }[] = [];
    const workers: ReturnType<typeof notificationWorker>[] = [];
    const start = () =>
      workers.push(
        notificationWorker(config, db, http.app.get(VerifiedPeople), undefined, () => morning),
      );
    const until = async (condition: () => Promise<boolean>) => {
      const end = Date.now() + 5000;
      while (!(await condition())) {
        if (Date.now() > end) throw new Error('等待调度超时');
        await delay(10);
      }
    };
    let release!: () => void;
    const pause = new Promise<void>((resolve) => {
      release = resolve;
    });
    let paused = false;
    let preempted = 0;
    jest.spyOn(db, 'aiWatchdogTenants').mockResolvedValue([]);
    jest.spyOn(WechatIam.prototype, 'accessToken').mockImplementation(normal.accessToken);
    jest
      .spyOn(WechatIam.prototype, 'resolveRecipients')
      .mockImplementation(async ([id]) =>
        id === normal.actor.membershipId ? normal.recipients() : urgent.recipients(),
      );
    jest
      .spyOn(WechatSender.prototype, 'send')
      .mockImplementation(async (message, _user, _token, guard) => {
        const ordinary = message.template_id === normal.item.template_id;
        if (ordinary && phase === 'handshake' && !paused) {
          paused = true;
          await pause;
        }
        if (!(await guard!.beforeWrite())) {
          preempted++;
          return { kind: 'NOT_CALLED', deferred: true };
        }
        writes.push({ template: message.template_id, at: performance.now() });
        guard!.onWrite();
        if ((ordinary && phase === 'written') || (!ordinary && phase === 'urgentWritten')) {
          paused = true;
          await pause;
        }
        return receipt(0);
      });
    try {
      const first = phase === 'urgentWritten' ? urgent : normal;
      const second = first === urgent ? normal : urgent;
      const initial = await enqueue(first);
      if (phase === 'cooldown') {
        const checks: string[] = [];
        for (let i = 0; i < 2; i++) {
          const id = randomUUID();
          await queue.add(
            'consent',
            { tenantId: normal.tenantId, id },
            {
              jobId: normal.tenantId + '-' + id,
              removeOnComplete: true,
              removeOnFail: true,
            },
          );
        }
        jest.spyOn(consent, 'checkConsent').mockImplementation(async (_db, _config, id) => {
          checks.push(id);
          if (checks.length === 1) {
            await redis.set(key + 'wechat:rate:' + normal.appId, 'previous', 'PX', 1000);
            await delay(200);
          } else await delay(900);
        });
        await enqueue(urgent);
        start();
        await until(async () => writes.length === 2);
        expect(checks).toHaveLength(2);
        expect(writes[1].at - writes[0].at).toBeGreaterThanOrEqual(995);
      } else if (phase === 'waiting') {
        // A single worker has already taken a reminder when a dispatch arrives.
        const rate = key + 'wechat:rate:' + normal.appId;
        await redis.set(rate, 'previous', 'PX', 8000);
        start();
        await until(async () => (await initial.getState()) === 'active');
        // The API's post-commit path must reach the worker before the
        // next five-second refill. No manual dispatch or sweep here.
        const publisher = new DispatchPublisher(config);
        try {
          await requestContext.runForTenant(urgent.tenantId, () => publisher.publish([urgent.id]));
        } finally {
          await publisher.onModuleDestroy();
        }
        await redis.pexpire(rate, 1);
      } else if (phase === 'ineligible') {
        await urgent.change({ status: 'DONE' });
        await enqueue(urgent);
        start();
        await until(async () => (await normal.read()).sendStatus === 'SENT');
        expect(await urgent.read()).toMatchObject({ sendStatus: 'SKIPPED', transientRetries: 0 });
        expect(writes.map((w) => w.template)).toEqual([normal.item.template_id]);
        return;
      } else {
        start();
        await until(async () => paused);
        start();
        const waiting = await enqueue(second);
        if (phase === 'handshake') {
          await until(async () => (await waiting.getState()) === 'active');
          expect(writes).toHaveLength(0);
        } else {
          // A sent request can remain in flight without losing its claim or
          // keeping the next worker from using the following interval.
          await until(async () => (await second.read()).sendStatus === 'SENT');
          expect((await first.read()).errorMsg).toBe('DELIVERY_UNKNOWN');
        }
        release();
        await until(async () => writes.length === 2);
        expect(writes[1].at - writes[0].at).toBeGreaterThanOrEqual(195);
      }
      await until(
        async () =>
          (await normal.read()).sendStatus === 'SENT' &&
          (await urgent.read()).sendStatus === 'SENT',
      );
      const order = [urgent.item.template_id, normal.item.template_id];
      expect(writes.map((w) => w.template)).toEqual(phase === 'written' ? order.reverse() : order);
      expect(preempted).toBe(phase === 'handshake' ? 1 : 0);
      expect(await normal.read()).toMatchObject({ transientRetries: 0, tokenRetries: 0 });
      expect(await queue.getDelayedCount()).toBe(0);
    } finally {
      release();
      await Promise.all(workers.map((worker) => worker.close()));
      await queue.close();
      jest.restoreAllMocks();
    }
  },
  15000,
);

it.each(['same-lock retry', 'batch stall recovery'])(
  'rechecks dispatch priority before reserving a slot after %s',
  async (scenario) => {
    const appId = randomUUID();
    const prefix = appId + ':bull';
    const options = {
      prefix: process.env.REDIS_KEY_PREFIX + prefix,
      connection: {
        host: process.env.REDIS_HOST,
        port: Number(process.env.REDIS_PORT),
        db: Number(process.env.REDIS_DB),
        password: process.env.REDIS_PASSWORD || undefined,
      },
    };
    const queue = new Queue('notifications', options);
    const worker = () => new Worker('notifications', null, { ...options, autorun: false });
    const a = worker(),
      b = worker();
    const base = prefix + ':notifications:';
    const scheduler = new WechatSendScheduler(redis, appId, base, () => false);
    const add = (priority: number) =>
      queue.add('send', {}, { priority, jobId: 'send-' + randomUUID() });
    try {
      await add(3);
      const ordinary = (await a.getNextJob('ordinary', { block: false }))!;
      const ready = (await scheduler.next(ordinary, 'ordinary'))!;
      const dispatch = await add(1);
      if (scenario === 'same-lock retry') {
        const job = (await b.getNextJob('reused', { block: false }))!;
        const turn = (await scheduler.next(job, 'reused'))!;
        const slot = (await reserve(redis, appId, 20, turn))!;
        await slot.release(true);
        // A token rejection returns the job to wait. BullMQ's WaitingError
        // path can immediately fetch it again with the very same lock token.
        await job.moveToWait('reused');
        const retry = (await b.getNextJob('reused', { block: false }))!;
        expect(retry.id).toBe(dispatch.id);
        expect(retry.attemptsStarted).toBe(job.attemptsStarted + 1);
        await delay(65);
      } else {
        const other = await add(3);
        // BullMQ recovers a set of stalled jobs with RPUSH, in no priority
        // order. Reproduce the order that hides a dispatch behind a reminder.
        const ids = [dispatch.id!, other.id!];
        const recovery = redis.multi().zrem(base + 'prioritized', ...ids);
        for (const id of ids) recovery.hset(base + id, 'stc', 1);
        await recovery.rpush(base + 'wait', ...ids).exec();
        expect(await redis.lindex(base + 'wait', -1)).toBe(other.id);
      }
      expect(await redis.pttl('wechat:rate:' + appId)).toBe(-2);
      expect(await reserve(redis, appId, 20, ready)).toBeUndefined();
    } finally {
      try {
        await Promise.all([a.close(), b.close()]);
        // Only this test's UUID-prefixed queue contains the manual claims.
        await queue.obliterate({ force: true });
      } finally {
        await queue.close();
      }
    }
  },
);
