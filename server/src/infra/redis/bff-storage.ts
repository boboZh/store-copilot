import { ServiceUnavailableException } from '@nestjs/common';
import type Redis from 'ioredis';
import { connectIfIdle } from './initial-connection';

// Pre-login state and opaque BFF handles have no business tenant yet.
export class BffStorage {
  readonly #client: Redis;
  constructor(client: Redis) {
    this.#client = client;
  }

  private key(key: string) {
    if (!/^bff:(login|session):[\w-]{43}$/.test(key)) throw new Error('Invalid BFF key');
    return key;
  }

  private async execute<T>(command: () => Promise<T>): Promise<T> {
    try {
      await connectIfIdle(this.#client);
      return await command();
    } catch {
      // ioredis attaches command arguments, including tokens, to errors. Never forward the cause.
      throw new ServiceUnavailableException('会话存储暂不可用');
    }
  }

  set(key: string, value: string, ttl: number) {
    const source = this.key(key);
    return this.execute(() => this.#client.set(source, value, 'EX', ttl));
  }
  get(key: string) {
    const source = this.key(key);
    return this.execute(() => this.#client.get(source));
  }
  consume(key: string) {
    const source = this.key(key);
    return this.execute(() => this.#client.getdel(source));
  }
  del(key: string, expected?: string) {
    const source = this.key(key);
    if (expected !== undefined) {
      return this.execute(() =>
        this.#client.eval(
          `if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
         return redis.call('DEL', KEYS[1])`,
          1,
          source,
          expected,
        ),
      );
    }
    return this.execute(() => this.#client.del(source));
  }

  replace(key: string, previous: string, next: string) {
    const source = this.key(key);
    return this.execute(() =>
      this.#client.eval(
        `
          if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
          redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL')
          return 1
        `,
        1,
        source,
        previous,
        next,
      ),
    );
  }

  move(key: string, target: string, previous: string, next: string, ttl: number) {
    const source = this.key(key);
    const destination = this.key(target);
    return this.execute(() =>
      this.#client.eval(
        `
          if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
          redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3])
          redis.call('DEL', KEYS[1])
          return 1
        `,
        2,
        source,
        destination,
        previous,
        next,
        ttl,
      ),
    );
  }
}
