// SW3 local subprocess. Force all outbound HTTP to the parent test server.
const http = require('node:http');
const https = require('node:https');
const { ConfigService } = require('@nestjs/config');
const Redis = require('ioredis');
const { requestContext } = require('../src/common/context/request-context');
const { PrismaService } = require('../src/infra/prisma/prisma.service');
const { WechatRuntime } = require('../src/modules/notifications/wechat-runtime');
const { WechatSender } = require('../src/modules/notifications/wechat-send');
const { WechatDelivery } = require('../src/modules/notifications/wechat-delivery');

const url = process.env.DATABASE_URL;
if (
  !url ||
  ![process.env.RBAC_TEST_DATABASE_URL, process.env.RBAC_SUITE_DATABASE_URL].includes(url)
)
  throw new Error('需要专用测试库');
const config = new ConfigService({ database: { url } });
const db = new PrismaService(config);
const redis = new Redis({
  host: process.env.REDIS_HOST,
  port: Number(process.env.REDIS_PORT),
  db: Number(process.env.REDIS_DB),
  keyPrefix: process.env.REDIS_KEY_PREFIX,
  password: process.env.REDIS_PASSWORD || undefined,
});
process.on('message', async ({ port, item, tenantId, id, now }) => {
  https.request = (opts, cb) =>
    http.request(
      {
        ...opts,
        protocol: 'http:',
        hostname: '127.0.0.1',
        port,
      },
      cb,
    );
  const appId = item.app_id,
    clientId = item.client_id;
  const settings = new ConfigService({
    WECHAT_SEND_ENABLED: true,
    WECHAT_SEND_ENABLED_AT: '2020-01-01T00:00:00Z',
    IAM_MINI_CLIENT_ID: clientId,
    WECHAT_APP_ID: appId,
    WECHAT_ENV: item.environment,
    WECHAT_SUBSCRIPTION_TEMPLATES: JSON.stringify([item]),
  });
  await requestContext.runForTenant(tenantId, async () => {
    const row = await db.notificationLog.findFirstOrThrow({ where: { id } });
    const iam = {
      async accessToken() {
        return {
          app_id: appId,
          token_version: 'test',
          access_token: 'test-token',
          expires_in: 300,
        };
      },
      async resolveRecipients([member]) {
        return new Map([
          [
            member,
            {
              membership_id: member,
              status: 'AVAILABLE',
              binding_id: row.bindingId,
              openid: 'test-recipient',
            },
          ],
        ]);
      },
    };
    const runtime = new WechatRuntime({ appId, clientId }, iam);
    const delivery = new WechatDelivery(
      db,
      settings,
      redis,
      runtime,
      new WechatSender(3000),
      () => new Date(now),
    );
    const result = await delivery.deliver(id);
    runtime.close();
    process.send(result || 'done');
  });
});
process.on('disconnect', async () => {
  redis.disconnect();
  await db.onModuleDestroy();
});
process.send('ready');
