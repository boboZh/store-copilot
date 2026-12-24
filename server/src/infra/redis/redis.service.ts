import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { requestContext } from '../../common/context/request-context';
import { ModelHealth } from './model-health';
import { BffStorage } from './bff-storage';
import { connectIfIdle, redisTimeoutMs } from './initial-connection';
import { clearSocketTimeoutOnClose } from './socket-timeout';

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  readonly #client: Redis;
  readonly modelHealth: ModelHealth;
  readonly bff: BffStorage;
  private readonly connectOnBoot: boolean;

  constructor(configService: ConfigService) {
    this.connectOnBoot = configService.get<boolean>('redis.connectOnBoot', true);

    this.#client = new Redis({
      host: configService.get<string>('redis.host', '127.0.0.1'),
      port: configService.get<number>('redis.port', 6379),
      password: configService.get<string>('redis.password'),
      db: configService.get<number>('redis.db', 0),
      keyPrefix: configService.get<string>('redis.keyPrefix', 'store_copilot:'),
      lazyConnect: true,
      // Bound waits even on a connected but silent socket. Never replay an
      // ambiguous session move or preview consumption after reconnecting.
      connectTimeout: redisTimeoutMs,
      commandTimeout: redisTimeoutMs,
      socketTimeout: redisTimeoutMs,
      enableOfflineQueue: false,
      autoResendUnfulfilledCommands: false,
      maxRetriesPerRequest: 0,
      retryStrategy: (times: number) => Math.min(times * 200, 3000),
    });

    clearSocketTimeoutOnClose(this.#client);
    this.modelHealth = new ModelHealth(this.#client);
    this.bff = new BffStorage(this.#client);
    this.#client.on('ready', () => {
      this.logger.log('Redis connection ready');
    });

    this.#client.on('error', (err: Error) => {
      this.logger.error(`Redis client error: ${err.message}`, err.stack);
    });
  }

  async onModuleInit(): Promise<void> {
    if (!this.connectOnBoot) {
      this.logger.log('Skipping eager Redis connection (REDIS_CONNECT_ON_BOOT=false)');
      return;
    }

    await connectIfIdle(this.#client);
  }

  async onModuleDestroy(): Promise<void> {
    try {
      if (this.#client.status === 'ready') await this.#client.quit();
    } finally {
      this.#client.disconnect();
    }
  }

  private async prepareBusinessCommand() {
    requestContext.requireTenant();
    await connectIfIdle(this.#client);
  }

  private key(key: string): string {
    if (!key || key.startsWith('t:')) throw new Error('需要未加租户前缀的业务键');
    return 't:' + requestContext.requireTenant() + ':' + key;
  }

  async readScope(userId: string) {
    await this.prepareBusinessCommand();
    const [generation, cached] = await this.#client.mget(
      this.key('sup_scope_generation'),
      this.key('sup_scope:' + userId),
    );
    return {
      generation: generation ?? '0',
      stores: cached ? (JSON.parse(cached) as unknown) : null,
    };
  }

  // Do not repopulate a scope from a query started before an invalidation.
  async cacheScope(userId: string, storeIds: string[], generation: string) {
    await this.prepareBusinessCommand();
    const key = this.key('sup_scope:' + userId);
    const index = this.key('sup_scope_index');
    await this.#client.eval(
      `
      if (redis.call('GET', KEYS[3]) or '0') ~= ARGV[2] then return 0 end
      redis.call('SET', KEYS[1], ARGV[1], 'EX', 120)
      redis.call('SADD', KEYS[2], KEYS[1])
      redis.call('EXPIRE', KEYS[2], 180)
    `,
      3,
      key,
      index,
      this.key('sup_scope_generation'),
      JSON.stringify(storeIds),
      generation,
    );
  }

  async invalidateScopes() {
    await this.prepareBusinessCommand();
    await this.#client.eval(
      `
      redis.call('INCR', KEYS[2])
      for _, key in ipairs(redis.call('SMEMBERS', KEYS[1])) do
        redis.call('DEL', key)
      end
      redis.call('DEL', KEYS[1])
    `,
      2,
      this.key('sup_scope_index'),
      this.key('sup_scope_generation'),
    );
  }

  async ping(): Promise<string> {
    await connectIfIdle(this.#client);
    return this.#client.ping();
  }

  async get(key: string): Promise<string | null> {
    await this.prepareBusinessCommand();
    return this.#client.get(this.key(key));
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<'OK'> {
    await this.prepareBusinessCommand();
    if (ttlSeconds && ttlSeconds > 0) {
      return this.#client.set(this.key(key), value, 'EX', ttlSeconds);
    }
    return this.#client.set(this.key(key), value);
  }

  async getJson<T>(key: string): Promise<T | null> {
    const raw = await this.get(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  }

  async setJson(key: string, value: unknown, ttlSeconds?: number): Promise<'OK'> {
    return this.set(key, JSON.stringify(value), ttlSeconds);
  }

  async del(...keys: string[]): Promise<number> {
    if (keys.length === 0) return 0;
    await this.prepareBusinessCommand();
    return this.#client.del(...keys.map((key) => this.key(key)));
  }

  async acquireLock(lockKey: string, lockValue: string, ttlSeconds: number): Promise<boolean> {
    await this.prepareBusinessCommand();
    const res = await this.#client.set(this.key(lockKey), lockValue, 'EX', ttlSeconds, 'NX');
    return res === 'OK';
  }

  // A concurrent invalidation replaces the lease, so an older read cannot publish.
  async publishIfOwned(key: string, token: string, value: unknown, seconds: number) {
    await this.prepareBusinessCommand();
    await this.#client.eval(
      `
      if redis.call('GET',KEYS[1]) == ARGV[1] then
        return redis.call('SET',KEYS[1],ARGV[2],'EX',ARGV[3])
      end
      return 0
    `,
      1,
      this.key(key),
      token,
      JSON.stringify(value),
      seconds,
    );
  }

  async releaseLock(lockKey: string, lockValue: string): Promise<boolean> {
    await this.prepareBusinessCommand();
    const lua = `
      if redis.call("get", KEYS[1]) == ARGV[1] then
        return redis.call("del", KEYS[1])
      else
        return 0
      end
    `;
    const res = await this.#client.eval(lua, 1, this.key(lockKey), lockValue);
    return Number(res) === 1;
  }
}
