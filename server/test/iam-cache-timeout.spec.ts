import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { IamCache } from '../src/infra/base-platform/iam-cache';

jest.mock('ioredis', () => jest.fn(() => ({ on: jest.fn() })));

it('applies the IAM timeout to silent Redis sockets as well as connections and commands', () => {
  const url = 'redis://iam.example.test:6379';
  const timeoutMs = 1250;
  new IamCache(new ConfigService({ IAM_REDIS_URL: url, IAM_TIMEOUT_MS: timeoutMs }));

  expect(Redis).toHaveBeenCalledWith(
    url,
    expect.objectContaining({
      connectTimeout: timeoutMs,
      commandTimeout: timeoutMs,
      socketTimeout: timeoutMs,
      maxRetriesPerRequest: 0,
      autoResendUnfulfilledCommands: false,
    }),
  );
});

it('reads only the membership-specific key, rejects malformed or duplicate fields', async () => {
  const cache = new IamCache(
    new ConfigService({ IAM_REDIS_URL: 'redis://localhost', IAM_TIMEOUT_MS: 200 }),
  );
  const mget = jest
    .fn()
    .mockResolvedValue(['{}', '{}', '{"status":"ACTIVE","\\u0073tatus":"BLOCKED"}', '{', '{}']);
  Object.assign(cache, { client: { mget } });
  expect(
    await cache.read({
      accountId: 'a',
      tenantId: 't',
      membershipId: 'm',
      productCode: 'P',
      sid: 's',
    }),
  ).toEqual([{}, {}, null, null, {}]);
  expect(mget).toHaveBeenCalledWith(
    'iam:account:ver:a',
    'iam:tenant:t',
    'iam:membership:a:t:m',
    'iam:entitlement:t:P',
    'iam:session:state:s',
  );
});
