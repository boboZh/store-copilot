import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { requestContext } from '../src/common/context/request-context';
import { checkConsent, sweepReceipts } from '../src/modules/notifications/consent';
import { WechatIam, WechatIamError } from '../src/modules/notifications/wechat-iam';
import { notificationWorker } from '../src/modules/notifications/notification-worker';
import { VerifiedPeople } from '../src/modules/permissions/verified-people';
import { MemberDirectory } from '../src/modules/members/member-directory';
import { dispatchEvent } from '../src/modules/notifications/dispatch';
import { page, scanDaily } from '../src/modules/notifications/daily';
import Redis from 'ioredis';
import { managementApp } from './management-fixture';
import { subscriptions } from './subscription-fixture';
import { tasks } from './action-fixture';
import { db, raw } from './rbac-fixture';

let http: Awaited<ReturnType<typeof managementApp>>;
beforeAll(async () => {
  http = await managementApp();
});
afterAll(async () => {
  await http?.app.close();
});
afterEach(() => jest.restoreAllMocks());
async function setup() {
  const f = await tasks(http, ['action.rectify.execute', 'notification.read']);
  const wx = subscriptions(http, f.actor);
  const { membershipId, sessionRef, tenantId } = f.actor;
  const inside = <T>(work: () => Promise<T>) => requestContext.runForTenant(tenantId, work);
  const record = async (choice: string) => {
    const p = await wx.prepare();
    const result = await wx.post('result', wx.receipt(p, [choice, 'ban', 'unknown']));
    expect(result.statusCode).toBe(200);
    return raw.wechatSubscriptionReceipt.findFirstOrThrow({
      where: { tenantId, requestId: p.request_id, templateId: 'test-0' },
    });
  };
  const current = () =>
    raw.wechatSubscriptionPreference.findFirstOrThrow({
      where: { tenantId, membershipId, templateId: 'test-0' },
    });
  const emit = async () => {
    const action = await f.add({
      riskLevel: 'FOOD_SAFETY_REDLINE',
      reviewerMembershipId: f.other.membershipId,
      reviewerAccountId: f.other.accountId,
    });
    await inside(() => db.$transaction((tx) => dispatchEvent(tx, action, wx.config)));
    return () =>
      raw.notificationLog.findFirstOrThrow({
        where: { bizId: action.id, channel: 'WECHAT_SUBSCRIBE' },
      });
  };
  const binding = {
    membership_id: membershipId,
    status: 'AVAILABLE' as const,
    binding_id: randomUUID(),
  };
  return { ...f, ...wx, inside, record, current, sessionRef, binding, emit };
}

it('checks the original session outside the transaction, links only that pending event and isolates a rebind', async () => {
  const f = await setup();
  const before = await f.emit();
  const r = await f.record('accept');
  const pending = await f.emit();
  expect(await pending()).toMatchObject({
    deliverySource: 'REAL',
    preferenceSequence: r.sequence,
    bindingId: null,
  });
  const verifyConsent = jest.fn(async () => {
    expect(db.inTransaction).toBe(false);
    return f.binding;
  });
  await f.inside(() => checkConsent(db, f.config, r.id, { verifyConsent }, () => new Date()));
  expect(verifyConsent).toHaveBeenCalledWith(f.actor.membershipId, f.sessionRef);
  expect(await f.current()).toMatchObject({ status: 'ALLOWED', bindingId: f.binding.binding_id });
  expect(await before()).toMatchObject({
    sendStatus: 'SKIPPED',
    bindingId: null,
    preferenceSequence: null,
  });
  expect(await pending()).toMatchObject({ bindingId: f.binding.binding_id });
  expect(await (await f.emit())()).toMatchObject({ bindingId: f.binding.binding_id });
  const next = await f.record('accept');
  await f.inside(() =>
    checkConsent(
      db,
      f.config,
      next.id,
      {
        verifyConsent: async () => ({ membership_id: f.actor.membershipId, status: 'UNAVAILABLE' }),
      },
      () => new Date(),
    ),
  );
  expect(await f.current()).toMatchObject({ status: 'UNKNOWN', bindingId: null });
  expect(await pending()).toMatchObject({ bindingId: f.binding.binding_id });
});
it('keeps the original binding when consent settles after the daily snapshot starts', async () => {
  const f = await setup();
  const offer = await f.prepare();
  const result = await f.post('result', f.receipt(offer, ['unknown', 'reject', 'accept']));
  expect(result.statusCode).toBe(200);
  const receipt = await raw.wechatSubscriptionReceipt.findFirstOrThrow({
    where: { tenantId: f.tenantId, requestId: offer.request_id, scene: 'OVERDUE_ALERT' },
  });
  const morning = new Date('2026-12-28T01:12:00Z');
  const action = await f.add({ deadlineAt: new Date(+morning - 1000) });
  const redis = new Redis({
    host: process.env.REDIS_HOST,
    port: Number(process.env.REDIS_PORT),
    db: Number(process.env.REDIS_DB),
    password: process.env.REDIS_PASSWORD || undefined,
    keyPrefix: process.env.REDIS_KEY_PREFIX + f.tenantId + ':',
  });
  jest.spyOn(db, 'aiWatchdogTenants').mockResolvedValue([{ tenantId: f.tenantId }]);
  // Start the second connection outside the scan's transaction context.
  let release!: () => void;
  const snapshot = new Promise<void>((resolve) => {
    release = resolve;
  });
  const settled = snapshot.then(() =>
    f.inside(() =>
      checkConsent(
        db,
        f.config,
        receipt.id,
        { verifyConsent: async () => f.binding },
        () => new Date(),
      ),
    ),
  );
  const lock = db.lockTenantAuthz.bind(db);
  jest.spyOn(db, 'lockTenantAuthz').mockImplementationOnce(async (mode) => {
    const control = await lock(mode);
    release();
    await settled;
    return control;
  });
  try {
    expect(await scanDaily(db, redis, () => morning, f.config)).toBe(true);
    await f.record('reject');
    const events = await raw.notificationLog.findMany({
      where: { tenantId: f.tenantId, bizId: action.id, channel: 'WECHAT_SUBSCRIBE' },
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      deliverySource: 'REAL',
      preferenceSequence: receipt.sequence,
      bindingId: f.binding.binding_id,
    });
  } finally {
    redis.disconnect();
  }
});

it('cannot overwrite a newer refusal while the IAM response is in flight', async () => {
  const f = await setup();
  const row = await f.record('accept');
  let resolve!: () => void;
  const started = new Promise<void>((done) => {
    resolve = done;
  });
  let resume!: () => void;
  const wait = new Promise<void>((done) => {
    resume = done;
  });
  const checking = f.inside(() =>
    checkConsent(
      db,
      f.config,
      row.id,
      {
        verifyConsent: async () => {
          resolve();
          await wait;
          return f.binding;
        },
      },
      () => new Date(),
    ),
  );
  await started;
  try {
    await f.record('reject');
  } finally {
    resume();
  }
  await checking;
  expect(await f.current()).toMatchObject({ status: 'DENIED', bindingId: null });
  expect(await raw.wechatSubscriptionReceipt.findFirst({ where: { id: row.id } })).toMatchObject({
    status: 'SUPERSEDED',
    sessionRef: null,
  });
});
it('backs off temporarily, expires unconfirmed rows even when disabled and clears session references', async () => {
  const f = await setup();
  const row = await f.record('accept');
  const now = new Date();
  const verifyConsent = jest.fn(async () => {
    throw new WechatIamError('RATE_LIMITED', 12);
  });
  for (let i = 0; i < 2; i++)
    await f.inside(() => checkConsent(db, f.config, row.id, { verifyConsent }, () => now));
  expect(verifyConsent).toHaveBeenCalledTimes(1);
  expect(await f.current()).toMatchObject({ status: 'PENDING' });
  f.configure([], false);
  await f.inside(() => sweepReceipts(db, f.config, new Date(+row.expiresAt + 1)));
  expect(await f.current()).toMatchObject({ status: 'UNKNOWN', bindingId: null });
  expect(await raw.wechatSubscriptionReceipt.count({ where: { tenantId: f.tenantId } })).toBe(0);
});
it.each([true, false])(
  'runs the real notification queue and inbox with WECHAT_SEND_ENABLED=%s',
  async (enabled) => {
    const f = await setup();
    await f.record('accept');
    f.configure(f.items, enabled);
    const now = new Date('2026-12-28T01:12:00Z');
    await f.add({ deadlineAt: new Date(+now - 5) });
    await f.inside(() => db.$transaction(() => page(db, now, undefined, f.config)));
    const verify = jest.spyOn(WechatIam.prototype, 'verifyConsent').mockResolvedValue(f.binding);
    const token = jest.spyOn(WechatIam.prototype, 'accessToken');
    jest.spyOn(db, 'aiWatchdogTenants').mockResolvedValue([{ tenantId: f.tenantId }]);
    jest
      .spyOn(http.app.get(MemberDirectory), 'verify')
      .mockResolvedValue([
        { ...f.actor, displayName: '测试', membershipStatus: 'ACTIVE', accountStatus: 'ACTIVE' },
      ]);
    const worker = notificationWorker(f.config, db, http.app.get(VerifiedPeople));
    try {
      const delivered = () =>
        raw.notificationLog.count({
          where: { tenantId: f.tenantId, channel: 'IN_APP', sendStatus: 'SENT' },
        });
      const end = Date.now() + 7000;
      while (
        Date.now() < end &&
        (!(await delivered()) || (enabled && (await f.current()).status !== 'ALLOWED'))
      )
        await delay(50);
      expect(await delivered()).toBe(1);
      expect((await f.current()).status).toBe(enabled ? 'ALLOWED' : 'PENDING');
      expect(verify).toHaveBeenCalledTimes(Number(enabled));
      expect(token).not.toHaveBeenCalled();
    } finally {
      await worker.close();
    }
  },
  12000,
);
