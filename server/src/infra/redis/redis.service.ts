import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private readonly client: Redis;
  private readonly connectOnBoot: boolean;

  constructor(configService: ConfigService) {
    this.connectOnBoot = configService.get<boolean>('redis.connectOnBoot', true);

    this.client = new Redis({
      host: configService.get<string>('redis.host', '127.0.0.1'),
      port: configService.get<number>('redis.port', 6379),
      password: configService.get<string>('redis.password'),
      db: configService.get<number>('redis.db', 0),
      keyPrefix: configService.get<string>('redis.keyPrefix', 'store_copilot:'),
      lazyConnect: true,
      maxRetriesPerRequest: 3,
      retryStrategy: (times: number) => Math.min(times * 200, 3000),
    });

    this.client.on('ready', () => {
      this.logger.log('Redis connection ready');
    });

    this.client.on('error', (err: Error) => {
      this.logger.error(`Redis client error: ${err.message}`, err.stack);
    });
  }

  async onModuleInit(): Promise<void> {
    if (!this.connectOnBoot) {
      this.logger.log('Skipping eager Redis connection (REDIS_CONNECT_ON_BOOT=false)');
      return;
    }

    await this.client.connect();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.client.status !== 'end' && this.client.status !== 'wait') {
      await this.client.quit();
      this.logger.log('Redis connection closed');
    } else {
      this.client.disconnect();
    }
  }

  getClient(): Redis {
    return this.client;
  }

  async ping(): Promise<string> {
    if (this.client.status === 'wait') {
      await this.client.connect();
    }
    return this.client.ping();
  }

  async get(key: string): Promise<string | null> {
    return this.client.get(key);
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<'OK'> {
    if (ttlSeconds && ttlSeconds > 0) {
      return this.client.set(key, value, 'EX', ttlSeconds);
    }
    return this.client.set(key, value);
  }

  async getJson<T>(key: string): Promise<T | null> {
    const raw = await this.client.get(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  }

  async setJson(key: string, value: unknown, ttlSeconds?: number): Promise<'OK'> {
    return this.set(key, JSON.stringify(value), ttlSeconds);
  }

  async del(...keys: string[]): Promise<number> {
    if (keys.length === 0) return 0;
    return this.client.del(...keys);
  }

  async acquireLock(lockKey: string, lockValue: string, ttlSeconds: number): Promise<boolean> {
    const res = await this.client.set(lockKey, lockValue, 'EX', ttlSeconds, 'NX');
    return res === 'OK';
  }

  async releaseLock(lockKey: string, lockValue: string): Promise<boolean> {
    const lua = `
      if redis.call("get", KEYS[1]) == ARGV[1] then
        return redis.call("del", KEYS[1])
      else
        return 0
      end
    `;
    const res = await this.client.eval(lua, 1, lockKey, lockValue);
    return Number(res) === 1;
  }
}
