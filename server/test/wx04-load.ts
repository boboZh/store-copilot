// Opt-in SW4 drill. Use a disposable database and a fresh Redis namespace.
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import {
  createServer,
  request as localRequest,
  type RequestOptions,
  type IncomingMessage,
  type Server,
} from 'node:http';
import { request } from 'node:https';
import { once } from 'node:events';
import { AddressInfo } from 'node:net';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import Redis from 'ioredis';
import { requestContext } from '../src/common/context/request-context';
import { RedisService } from '../src/infra/redis/redis.service';
import { redisTimeoutMs } from '../src/infra/redis/initial-connection';
import { IamCache } from '../src/infra/base-platform/iam-cache';
import { PrismaService } from '../src/infra/prisma/prisma.service';
import { IamService } from '../src/modules/auth/iam.service';
import { AiAccess } from '../src/modules/ai/ai-access';
import { AiBatchService } from '../src/modules/ai/ai-batch';
import { AiProcessor } from '../src/modules/ai/ai-processor';
import { AiContextService } from '../src/modules/ai/ai-context';
import { createAiConsumer } from '../src/modules/ai/ai-queue';
import { LlmRouterService } from '../src/modules/ai/llm-router.service';
import { AiResultWriter } from '../src/modules/ai/ai-writer';
import { MemoWriter } from '../src/modules/memos/memo-writer';
import { InspectionWriter } from '../src/modules/inspections/inspection-writer';
import { MemberDirectory } from '../src/modules/members/member-directory';
import { VerifiedPeople } from '../src/modules/permissions/verified-people';
import { TagsService } from '../src/modules/tags/tags.service';
import { dispatchEvent } from '../src/modules/notifications/dispatch';
import { notificationWorker } from '../src/modules/notifications/notification-worker';
import { WechatIam, WechatIamError } from '../src/modules/notifications/wechat-iam';
import { WechatDelivery } from '../src/modules/notifications/wechat-delivery';
import { managementApp } from './management-fixture';
import { tasks } from './action-fixture';
import { subscriptions } from './subscription-fixture';
import { raw } from './rbac-fixture';

jest.mock('node:https', () => ({ ...jest.requireActual('node:https'), request: jest.fn() }));
const loadSize = 20;
const clock = () => new Date('2026-12-28T01:10:00Z');
const now = () => performance.now();
const round = (n: number) => Math.round(n * 100) / 100;
function stats(values: number[]) {
  if (!values.length) return null;
  const ordered = [...values].sort((a, b) => a - b);
  return [95, 99].map((p) => round(ordered[Math.ceil((ordered.length * p) / 100) - 1]));
}
async function until(ok: () => Promise<boolean>, ms = 16000) {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() >= end) throw new Error('SW4 等待超时');
    await sleep(50);
  }
}

async function closeServer(server: Server) {
  if (!server.listening) return;
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
}

// A failed probe must not leave its sibling using a closing application.
async function waitForAll(tasks: (Promise<void> | undefined)[]) {
  const results = await Promise.allSettled(tasks);
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
}

function isolatedRedis() {
  const url = process.env.IAM_REDIS_URL;
  if (!url || !URL.canParse(url)) throw new Error('需要隔离 Redis');
  const target = new URL(url);
  if (
    !['redis:', 'rediss:'].includes(target.protocol) ||
    target.hostname !== '127.0.0.1' ||
    target.port !== process.env.REDIS_PORT ||
    !/^\/\d+$/.test(target.pathname) ||
    Number(target.pathname.slice(1)) === Number(process.env.REDIS_DB)
  )
    throw new Error('需要隔离 Redis');
  return target;
}

async function authentication(target: URL) {
  const pair = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'local', alg: 'RS256' };
  const client = 'cli_00000000000040008000000000000001';
  const t = randomUUID(),
    a = randomUUID(),
    m = randomUUID(),
    sid = randomUUID();
  const ts = Math.floor(Date.now() / 1000),
    active = { version: 1, status: 'ACTIVE' };
  const token = await new SignJWT({
    iss: 'https://iam.test',
    sub: a,
    sid,
    tenant_id: t,
    membership_id: m,
    iat: ts,
    exp: ts + 600,
    jti: randomUUID(),
    aud: ['FORM'],
    client_id: client,
    client_type: 'WEB',
    account_token_version: 1,
    tenant_version: 1,
    membership_version: 1,
    entitlement_version: 1,
  })
    .setProtectedHeader({ kid: 'local', alg: 'RS256' })
    .sign(pair.privateKey);
  const rows = {
    ['iam:account:ver:' + a]: active,
    ['iam:tenant:' + t]: active,
    ['iam:membership:' + a + ':' + t + ':' + m]: { ...active, membershipId: m },
    ['iam:entitlement:' + t + ':FORM']: { ...active, startsAt: ts, expiresAt: null },
    ['iam:session:state:' + sid]: {
      membershipId: m,
      status: 'ACTIVE',
      idleExpiresAt: ts + 300,
      absoluteExpiresAt: ts + 600,
    },
  };
  const seed = new Redis({
    host: target.hostname,
    port: Number(target.port),
    db: Number(target.pathname.slice(1)),
    password: process.env.REDIS_PASSWORD || undefined,
    connectTimeout: redisTimeoutMs,
    commandTimeout: redisTimeoutMs,
    maxRetriesPerRequest: 0,
  });
  try {
    for (const [key, value] of Object.entries(rows))
      await seed.set(key, JSON.stringify(value), 'EX', 600);
  } finally {
    seed.disconnect();
  }

  const keys = createServer((_, res) => res.end(JSON.stringify({ keys: [jwk] })));
  let cache: IamCache | undefined;
  async function close() {
    try {
      cache?.onModuleDestroy();
    } finally {
      await closeServer(keys);
    }
  }
  try {
    keys.listen(0, '127.0.0.1');
    await once(keys, 'listening');
    const config = new ConfigService({
      IAM_REDIS_URL: target.href,
      IAM_TIMEOUT_MS: 3000,
      IAM_ISSUER: 'https://iam.test',
      IAM_PRODUCT_CODE: 'FORM',
      BFF_CLIENT_ID: client,
      IAM_JWKS_URL: 'http://127.0.0.1:' + (keys.address() as AddressInfo).port + '/keys',
    });
    cache = new IamCache(config);
    const iam = new IamService(config, cache, {
      recover: async () => {
        throw new Error('unexpected cache miss');
      },
    });
    const read = () => iam.authenticate(token);
    await read();
    return { read, close };
  } catch (error) {
    await close();
    throw error;
  }
}

it('compares isolated and mixed queues and drills recovery on synthetic dependencies', async () => {
  if (
    !process.env.REDIS_KEY_PREFIX?.startsWith('wx04-') ||
    !process.env.DATABASE_URL?.endsWith('/wxload')
  )
    throw new Error('只允许 WX-04 专用库和命名空间');
  const target = isolatedRedis();
  let starts: number[] = [],
    hang = false;
  const server = createServer((req, res) => {
    req.resume();
    if (!hang) res.end('{"errcode":0,"errmsg":"ok"}');
  });
  let closeApp: (() => Promise<void>) | undefined;
  const auth = await authentication(target);
  try {
    const http = await managementApp();
    const app = http.app;
    closeApp = () => app.close();
    const db = app.get(PrismaService),
      people = app.get(VerifiedPeople);
    const config = app.get(ConfigService);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    (request as jest.Mock).mockImplementation(
      (options: RequestOptions, cb: (res: IncomingMessage) => void) => {
        const outgoing = localRequest(
          {
            ...options,
            protocol: 'http:',
            hostname: '127.0.0.1',
            port: (server.address() as AddressInfo).port,
          },
          cb,
        );
        const end = outgoing.end.bind(outgoing);
        outgoing.end = ((...args: Parameters<typeof end>) => {
          starts.push(now());
          return end(...args);
        }) as typeof outgoing.end;
        return outgoing;
      },
    );
    for (const group of ['ai', 'notification', 'mixed', 'fault', 'model', 'off']) {
      const ai = group !== 'notification',
        notify = group !== 'ai';
      const f = await tasks(http, [
        'action.rectify.execute',
        'notification.read',
        'memo.create',
        'memo.own.read',
      ]);
      const { tenantId, actor } = f;
      const inside = <T>(fn: () => Promise<T>) => requestContext.runForTenant(tenantId, fn);
      const member = {
        ...actor,
        displayName: '甲',
        membershipStatus: 'ACTIVE' as const,
        accountStatus: 'ACTIVE' as const,
      };
      jest.spyOn(app.get(MemberDirectory), 'verify').mockImplementation(async () => [member]);
      jest.spyOn(db, 'aiWatchdogTenants').mockResolvedValue([{ tenantId }]);
      const wx = subscriptions(http, actor);
      wx.configure(wx.items, group !== 'off');
      config.set('WECHAT_SEND_TIMEOUT_MS', 300);
      const bindingId = randomUUID();
      for (const item of wx.items)
        await raw.wechatSubscriptionPreference.create({
          data: {
            membershipId: actor.membershipId,
            tenantId,
            clientId: actor.clientId,
            appId: item.app_id,
            templateId: item.template_id,
            scene: item.scene as 'OVERDUE_ALERT',
            status: 'ALLOWED',
            bindingId,
            sequence: 1n,
          },
        });
      const tag = await raw.tagCategory.findFirstOrThrow({
        where: { tenantId, workstream: 'A', code: 'EQUIPMENT' },
        include: { items: { where: { name: '制餐/冷链设备故障' } } },
      });
      const card = {
        category: tag.name,
        tags: [tag.items[0].name],
        summary: '设备',
        free_keywords: [],
        risk_level: 'NEUTRAL',
      };
      const count = group === 'fault' || group === 'model' ? 4 : group === 'off' ? 2 : loadSize;
      const create = async (urgent: boolean) => {
        const action = await f.add({
          createdAt: clock(),
          deadlineAt: urgent ? null : new Date(+clock() - 1000),
          riskLevel: urgent ? 'FOOD_SAFETY_REDLINE' : 'NORMAL_ISSUE',
          reviewerMembershipId: f.other.membershipId,
          reviewerAccountId: f.other.accountId,
        });
        if (urgent) await inside(() => db.$transaction((tx) => dispatchEvent(tx, action, config)));
        return action.id;
      };
      if (notify) for (let i = 0; i < count; i++) await create(i < count / 2);
      if (ai)
        for (let i = 0; i < count; i++) {
          const r = await http.call(actor, 'POST', '/memos', {
            client_msg_id: randomUUID(),
            store_id: f.shop,
            content_text: '冷柜',
          });
          expect(r.statusCode).toBe(200);
        }
      const access = new AiAccess(db, people);
      const writer = new AiResultWriter(app.get(MemoWriter), app.get(InspectionWriter));
      const context = new AiContextService(db, app.get(TagsService), access);
      let slow = group === 'fault';
      const router = {
        generate: async (
          _req: unknown,
          parse: (s: string) => unknown,
          _deadline: number,
          before: () => Promise<void>,
        ) => {
          await before();
          const long = slow;
          slow = false;
          await sleep(long ? 17000 : 35);
          return parse(JSON.stringify({ cards: [card] }));
        },
      };
      let modelTimeouts = 0;
      let provider = router as unknown as LlmRouterService;
      if (group === 'model') {
        // Real router timeout and bounded batch retry, without a remote model.
        jest
          .spyOn(globalThis, 'fetch')
          .mockImplementation(async () =>
            Response.json({
              choices: [
                { finish_reason: 'stop', message: { content: JSON.stringify({ cards: [card] }) } },
              ],
            }),
          )
          .mockImplementationOnce(
            async (_url, options) =>
              new Promise<Response>((_ok, fail) => {
                options!.signal!.addEventListener(
                  'abort',
                  () => {
                    modelTimeouts++;
                    fail(new Error('timeout'));
                  },
                  { once: true },
                );
              }),
          );
        provider = new LlmRouterService(
          new ConfigService({
            TEXT_BASE_URL: 'https://model.invalid',
            TEXT_API_KEY: 'local-fixture',
            TEXT_MODEL_MAJOR: 'local',
            TEXT_MODEL_FALLBACK_1: '',
            TEXT_MODEL_FALLBACK: '',
            TEXT_PREFERRED: 'primary',
          }),
          app.get(RedisService),
        );
      }
      const batch = new AiBatchService(db, new AiProcessor(context), provider, access);
      const token = jest.spyOn(WechatIam.prototype, 'accessToken').mockResolvedValue({
        app_id: 'test-app',
        expires_in: 300,
        access_token: 'test-secret',
        token_version: randomUUID(),
      });
      const resolve = jest.spyOn(WechatIam.prototype, 'resolveRecipients').mockImplementation(
        async ([id]) =>
          new Map([
            [
              id,
              {
                membership_id: id,
                status: 'AVAILABLE' as const,
                openid: 'test-recipient',
                binding_id: bindingId,
              },
            ],
          ]),
      );
      let throttled = 0;
      if (group === 'fault')
        resolve.mockImplementationOnce(async () => {
          throttled++;
          throw new WechatIamError('RATE_LIMITED', 20);
        });
      const queued = new Map<string, number>();
      const authMs: number[] = [],
        aiMs: number[] = [],
        noticeMs: number[] = [],
        enterMs: number[] = [],
        ages: number[] = [];
      let renewals = 0,
        stalls = 0,
        failures = 0;
      const deliver = WechatDelivery.prototype.deliver;
      jest.spyOn(WechatDelivery.prototype, 'deliver').mockImplementation(async function (
        this: WechatDelivery,
        id,
        turn,
      ) {
        const start = now();
        const result = await deliver.call(this, id, turn);
        if (!result) queued.set(id, start - began);
        if (!result) noticeMs.push(now() - start);
        return result;
      });
      let shift = 0;
      const notifyAt = () => {
        const settings = new ConfigService({
          ...Object.fromEntries(
            [
              'WECHAT_SEND_ENABLED',
              'WECHAT_SEND_ENABLED_AT',
              'WECHAT_APP_ID',
              'WECHAT_ENV',
              'WECHAT_SUBSCRIPTION_TEMPLATES',
              'WECHAT_SEND_TIMEOUT_MS',
              'IAM_MINI_CLIENT_ID',
            ].map((k) => [k, config.get(k)]),
          ),
          redis: {
            ...config.get('redis'),
            keyPrefix: process.env.REDIS_KEY_PREFIX + tenantId + ':',
          },
        });
        return notificationWorker(
          settings,
          db,
          people,
          undefined,
          () => new Date(+clock() + shift),
        );
      };
      const messages = (
        sendStatus: 'SENT' | 'FAILED' | 'PENDING',
        channel: 'IN_APP' | 'WECHAT_SUBSCRIBE' = 'WECHAT_SUBSCRIBE',
      ) => raw.notificationLog.count({ where: { tenantId, channel, sendStatus } });
      const loop = monitorEventLoopDelay({ resolution: 10 });
      let worker: ReturnType<typeof createAiConsumer> | undefined;
      let n: ReturnType<typeof notificationWorker> | undefined;
      starts = [];
      hang = false;
      const start = now();
      const began = start;
      try {
        loop.enable();
        if (ai) {
          worker = createAiConsumer(config, async (job) => {
            const started = now();
            ages.push(started - start);
            await batch.run(job, writer);
            aiMs.push(now() - started);
          });
          worker.on('locksRenewed', () => renewals++);
          worker.on('stalled', () => stalls++);
          worker.on('failed', () => failures++);
        }
        if (notify) n = notifyAt();
        await waitForAll([
          (async () => {
            for (let i = 0; i < 100; i++) {
              const t = now();
              await auth.read();
              authMs.push(now() - t);
              await sleep(15);
            }
          })(),
          (async () => {
            for (let i = 0; i < 50; i++) {
              const t = now();
              await inside(() =>
                db.$transaction(async () => {
                  enterMs.push(now() - t);
                }),
              );
              await sleep(30);
            }
          })(),
        ]);
        if (group === 'fault') {
          await until(
            async () =>
              !!(await raw.notificationLog.count({
                where: { tenantId, errorMsg: 'RATE_LIMITED' },
              })),
          );
          await n!.close();
          hang = true;
          expect(starts).toHaveLength(0);
          shift = 60000;
          n = notifyAt();
          await until(async () => (await messages('FAILED')) === count);
          expect(
            await raw.notificationLog.count({ where: { tenantId, errorMsg: 'DELIVERY_UNKNOWN' } }),
          ).toBe(count);
          await n.close();
          n = notifyAt();
          await until(async () => aiMs.length === count, 24000);
          expect(starts).toHaveLength(count);
          expect(renewals).toBeGreaterThan(0);
        } else if (group === 'off') {
          expect(token).not.toHaveBeenCalled();
          expect((await wx.prepare()).items).toHaveLength(0);
          expect(starts).toHaveLength(0);
          await n!.close();
          wx.configure();
          config.set('WECHAT_SEND_ENABLED_AT', new Date().toISOString());
          shift = Math.max(1, Math.ceil((Date.now() - +clock()) / 86400000)) * 86400000 + 3600000;
          await sleep(20);
          await create(true);
          n = notifyAt();
          await until(async () => (await messages('SENT')) >= 1);
          expect(starts).toHaveLength(1);
          expect(
            await raw.notificationLog.count({
              where: { tenantId, deliverySource: 'DISABLED', sendStatus: 'PENDING' },
            }),
          ).toBe(2);
        } else if (notify) {
          await until(async () => (await messages('SENT')) === count);
          expect(starts).toHaveLength(count);
          for (let i = 5; i < starts.length; i++)
            expect(starts[i] - starts[i - 5]).toBeGreaterThanOrEqual(1000);
        }
        if (group === 'model') {
          expect(modelTimeouts).toBe(0);
          await until(async () => modelTimeouts === 1);
        }
        if (ai) {
          await until(async () => aiMs.length === count);
          expect(await raw.voiceMemo.count({ where: { tenantId, aiStatus: 'SUCCESS' } })).toBe(
            count,
          );
          expect(await raw.memoCard.count({ where: { tenantId } })).toBe(count);
        }
        if (notify) await until(async () => (await messages('SENT', 'IN_APP')) >= count);
        const elapsed = now() - start;
        loop.disable();
        const result = {
          group,
          elapsed: round(elapsed),
          auth: stats(authMs),
          ai: stats(aiMs),
          notice: stats(noticeMs),
          transaction: stats(enterMs),
          queue: stats(ages),
          notifyAge: stats([...queued.values()]),
          modelTimeouts,
          loop: [round(loop.percentile(95) / 1e6), round(loop.percentile(99) / 1e6)],
          rssMiB: round(process.memoryUsage().rss / 1048576),
          starts: starts.length,
          minGap:
            starts.length > 1
              ? round(Math.min(...starts.slice(1).map((t, i) => t - starts[i])))
              : null,
          rate: round((starts.length * 1000) / elapsed),
          renewals,
          stalls,
          failures,
          throttled,
          pending: await messages('PENDING'),
          unknown: await messages('FAILED'),
        };
        console.log('WX04 ' + JSON.stringify(result));
        expect(stalls + failures).toBe(0);
        if (group !== 'fault' && group !== 'model' && group !== 'off') {
          expect(result.pending + result.unknown).toBe(0);
          expect(result.auth![1]).toBeLessThan(3000);
          if (ai) expect(result.ai![1]).toBeLessThan(8000);
          if (notify) expect(result.notice![1]).toBeLessThan(5000);
          expect(result.transaction![1]).toBeLessThan(500);
          expect(result.loop[1]).toBeLessThan(100);
        }
      } finally {
        loop.disable();
        await waitForAll([worker?.close(), n?.close()]);
        jest.restoreAllMocks();
      }
    }
  } finally {
    jest.restoreAllMocks();
    (request as jest.Mock).mockReset();
    await waitForAll([auth.close(), closeServer(server), closeApp?.()]);
  }
}, 120000);
