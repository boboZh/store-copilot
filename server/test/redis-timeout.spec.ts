import { ConfigService } from '@nestjs/config';
import Redis, { RedisOptions } from 'ioredis';
import { BffStorage } from '../src/infra/redis/bff-storage';
import { RedisService } from '../src/infra/redis/redis.service';

jest.mock('ioredis', () => jest.fn(() => ({ on: jest.fn() })));

it('bounds business Redis waits and avoids replaying in-flight writes after reconnect', () => {
  new RedisService(new ConfigService());
  const client = Redis as unknown as jest.Mock<Redis, [RedisOptions]>;
  const options = client.mock.calls[0][0];
  expect(options).toMatchObject({
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 0,
  });
  for (const key of ['connectTimeout', 'commandTimeout', 'socketTimeout'] as const) {
    const timeout = options[key];
    expect(timeout).toBeGreaterThan(0);
    expect(timeout).toBeLessThan(5000);
  }
});

it('shares the initial lazy connection before sending concurrent BFF commands', async () => {
  let ready!: () => void;
  const client = {
    status: 'wait',
    connect: jest.fn(() => {
      client.status = 'connecting';
      return new Promise<void>((resolve) => {
        ready = resolve;
      });
    }),
    get: jest.fn().mockResolvedValue('ok'),
  };
  const storage = new BffStorage(client as unknown as Redis);
  const key = 'bff:session:' + 'a'.repeat(43);
  const pending = Promise.all([storage.get(key), storage.get(key)]);
  expect(client.connect).toHaveBeenCalledTimes(1);
  expect(client.get).not.toHaveBeenCalled();
  client.status = 'ready';
  ready();
  await expect(pending).resolves.toEqual(['ok', 'ok']);
});
