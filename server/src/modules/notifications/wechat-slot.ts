import { randomUUID } from 'node:crypto';
import type Redis from 'ioredis';
import { redisTimeoutMs } from '../../infra/redis/initial-connection';

export interface SendTurn {
  jobKey: string;
  token: string;
  attempt: number;
  reserve(owner: string, ttl: number): Promise<boolean>;
  valid(owner: string): Promise<boolean>;
}

export const rateKey = (appId: string) => 'wechat:rate:' + appId;

// BullMQ may reuse a lock token across WaitingError. Its activation counter
// (ats) advances on every claim, including immediate token-refresh retries.
const releaseSlot = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
  if KEYS[2] and redis.call('GET', KEYS[2] .. ':lock') == ARGV[3] and
     redis.call('HGET', KEYS[2], 'ats') == ARGV[4] then
    redis.call('HSET', KEYS[2], 'wxWritten', ARGV[4])
  end
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
`;

// Keep an extra interval on the original lease. Even if the expiry update
// fails after the HTTP call, another worker cannot immediately send again.
const leaseMs = redisTimeoutMs + 5000;
export async function reserve(redis: Redis, appId: string, qps: number, turn?: SendTurn) {
  if (!appId.trim() || !Number.isInteger(qps) || qps < 1 || qps > 20)
    throw new Error('无效限速配置');
  const key = rateKey(appId);
  const owner = randomUUID();
  const started = performance.now();
  const interval = Math.ceil(1000 / qps);
  const ttl = leaseMs + interval;
  const acquired = turn
    ? await turn.reserve(owner, ttl)
    : await redis.set(key, owner, 'PX', ttl, 'NX');
  if (!acquired) return;
  return {
    async valid() {
      const owned = turn ? await turn.valid(owner) : (await redis.get(key)) === owner;
      return owned && performance.now() - started < leaseMs;
    },
    release(called: boolean) {
      const keys = called && turn ? [key, turn.jobKey] : [key];
      return redis
        .eval(
          releaseSlot,
          keys.length,
          ...keys,
          owner,
          called ? interval : 0,
          turn?.token ?? '',
          turn?.attempt ?? '',
        )
        .catch(() => undefined);
    },
  };
}
