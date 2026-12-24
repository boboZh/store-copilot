import { randomUUID } from 'node:crypto';
import type Redis from 'ioredis';
import { connectIfIdle } from './initial-connection';

export type Outcome = 'success' | 'failure' | 'neutral';
type Permit = { id: string; probe: boolean };

// Use the Redis clock across workers. A probe lease outlives the 10s HTTP limit,
// but a dead worker cannot block the other workers indefinitely.
const acquire = `
  local untilMs = redis.call('HGET', KEYS[1], 'until')
  if not untilMs then return 1 end
  local clock = redis.call('TIME')
  local now = clock[1]*1000 + math.floor(clock[2]/1000)
  if now < tonumber(untilMs) then return 0 end
  if redis.call('SET', KEYS[2], ARGV[1], 'PX', 15000, 'NX') then return 2 end
  return 0
`;

const record = `
  local state, lease, calls, errors = unpack(KEYS)
  local id, probe, outcome = unpack(ARGV)
  local clock = redis.call('TIME')
  local now = clock[1]*1000 + math.floor(clock[2]/1000)
  local function open()
    redis.call('DEL', state, lease, calls, errors)
    redis.call('HSET', state, 'until', now+300000)
    return 'opened'
  end

  if probe == '1' then
    if redis.call('GET', lease) ~= id then return 'stale' end
    redis.call('DEL', lease)
    if outcome == 'failure' then return open() end
    if outcome == 'success' and redis.call('HINCRBY', state, 'passed', 1) >= 3 then
      redis.call('DEL', state)
      return 'closed'
    end
    return 'probing'
  end

  -- Responses already in flight at opening must not shorten the cooldown.
  if redis.call('HEXISTS', state, 'until') == 1 or outcome == 'neutral' then return 'ignored' end
  redis.call('ZREMRANGEBYSCORE', calls, '-inf', now-60000)
  redis.call('ZREMRANGEBYSCORE', errors, '-inf', now-60000)
  redis.call('ZADD', calls, now, id)
  if outcome == 'failure' then
    redis.call('ZADD', errors, now, id)
    if redis.call('HINCRBY', state, 'streak', 1) >= 5 then return open() end
  else
    redis.call('HDEL', state, 'streak')
  end
  redis.call('EXPIRE', calls, 60)
  redis.call('EXPIRE', errors, 60)
  local n = redis.call('ZCARD', calls)
  if n >= 10 and redis.call('ZCARD', errors)*2 >= n then return open() end
  return 'normal'
`;

// Only opaque channel identifiers and aggregate health are shared across tenants.
export class ModelHealth {
  readonly #client: Redis;
  constructor(client: Redis) {
    this.#client = client;
  }

  async preferred() {
    await connectIfIdle(this.#client);
    const value = await this.#client.get('ai:preferred');
    return value === 'primary' || value === 'backup' ? value : null;
  }

  private key(channel: string) {
    if (!/^[a-f0-9]{64}$/.test(channel)) throw new Error('无效模型通道');
    return 'ai:health:' + channel;
  }

  async acquire(channel: string): Promise<Permit | null> {
    const key = this.key(channel);
    const id = randomUUID();
    await connectIfIdle(this.#client);
    const mode = await this.#client.eval(acquire, 2, key, key + ':probe', id);
    return mode ? { id, probe: mode === 2 } : null;
  }

  async record(channel: string, permit: Permit, outcome: Outcome) {
    const key = this.key(channel);
    await connectIfIdle(this.#client);
    return this.#client.eval(
      record,
      4,
      key,
      key + ':probe',
      key + ':calls',
      key + ':errors',
      permit.id,
      permit.probe ? '1' : '0',
      outcome,
    );
  }
}
