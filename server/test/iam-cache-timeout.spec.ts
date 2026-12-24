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
