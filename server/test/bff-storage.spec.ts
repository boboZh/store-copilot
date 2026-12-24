import { ServiceUnavailableException } from '@nestjs/common';
import type Redis from 'ioredis';
import { BffStorage } from '../src/infra/redis/bff-storage';

describe('BffStorage', () => {
  const source = 'bff:session:' + 'a'.repeat(43);
  const target = 'bff:session:' + 'b'.repeat(43);

  it('keeps Redis command arguments and causes out of errors sent to the logger', async () => {
    const failure = Object.assign(new Error('NOPERM private-value'), {
      command: { args: [source, 'private-value'] },
    });
    const reject = jest.fn().mockRejectedValue(failure);
    const storage = new BffStorage({
      set: reject,
      get: reject,
      getdel: reject,
      del: reject,
      eval: reject,
    } as unknown as Redis);

    for (const invoke of [
      () => storage.set(source, 'private-value', 60),
      () => storage.get(source),
      () => storage.consume(source),
      () => storage.del(source),
      () => storage.replace(source, 'private-value', 'next'),
      () => storage.move(source, target, 'private-value', 'next', 60),
    ]) {
      const result = invoke();
      await expect(result).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(result).rejects.toMatchObject({ message: '会话存储暂不可用' });
      await expect(result).rejects.not.toHaveProperty('command');
      await expect(result).rejects.not.toHaveProperty('cause', failure);
    }
  });

  it('preserves Redis compare-and-set results', async () => {
    const client = { eval: jest.fn().mockResolvedValueOnce(0).mockResolvedValueOnce(1) };
    const storage = new BffStorage(client as unknown as Redis);
    await expect(storage.replace(source, 'old', 'new')).resolves.toBe(0);
    await expect(storage.move(source, target, 'old', 'new', 60)).resolves.toBe(1);
  });
});
