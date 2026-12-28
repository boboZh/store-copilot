import { setTimeout as sleep } from 'node:timers/promises';
import type Redis from 'ioredis';
import type { Job } from 'bullmq';
import { rateKey, type SendTurn } from './wechat-slot';

// BullMQ 5 takes the tail of wait before the lowest score in prioritized.
// One send may take the next turn between consent checks. Keep its original
// priority in the hash so a retry goes straight back to the right lane.
export const offerTurn = `
  if redis.call('HEXISTS', KEYS[1], 'paused') == 1 then return 0 end
  local waiting = redis.call('LINDEX', KEYS[4], -1)
  if not waiting or string.sub(waiting, 1, 5) == 'send-' then return 0 end
  local id = redis.call('ZRANGE', KEYS[2], 0, 0)[1]
  if not id or string.sub(id, 1, 5) ~= 'send-' then return 0 end
  local priority = redis.call('HGET', KEYS[6] .. id, 'priority')
  if priority ~= '1' and redis.call('ZCARD', KEYS[3]) > 0 then return 0 end
  if redis.call('ZREM', KEYS[2], id) == 0 then return 0 end
  redis.call('RPUSH', KEYS[4], id)
  redis.call('ZADD', KEYS[5], 0, '0')
  return 1
`;

// A worker can already hold a dispatch while awaiting IAM or its TLS socket.
// Check queued AND active work across replicas. Inspect active jobs and the recovered tail
// of wait, stopping before the regular consent backlog.
// Result: 0 = proceed, -1 = return to the priority queue, >0 = wait (ms).
const selectTurn = `
  local prefix, id, token, priority, owner = KEYS[5], ARGV[1], ARGV[2], ARGV[3], ARGV[4]
  if redis.call('GET', prefix .. id .. ':lock') ~= token or
     redis.call('HGET', prefix .. id, 'ats') ~= ARGV[6] then return -1 end
  local waiting = redis.call('LINDEX', KEYS[3], -1)
  local function urgent(other)
    return other and redis.call('HGET', prefix .. other, 'priority') == '1'
  end
  local blocked = false
  if priority ~= '1' then
    if urgent(redis.call('ZRANGE', KEYS[2], 0, 0)[1]) then return -1 end
    -- New checks enter at the left. Only promoted sends and stalled jobs
    -- (including stalled checks) can be pushed onto the right by BullMQ.
    local offset, other = 1, waiting
    while other do
      local fields = redis.call('HMGET', prefix .. other, 'priority', 'stc')
      if fields[1] == '1' then return -1 end
      if not fields[2] and string.sub(other, 1, 5) ~= 'send-' then break end
      offset = offset + 1
      other = redis.call('LINDEX', KEYS[3], -offset)
    end
    for _, active in ipairs(redis.call('LRANGE', KEYS[4], 0, -1)) do
      if active ~= id and urgent(active) then
        local lock = redis.call('GET', prefix .. active .. ':lock')
        local generation = redis.call('HMGET', prefix .. active, 'wxWritten', 'ats')
        if lock and generation[1] ~= generation[2] then
          blocked = true
          break
        end
      end
    end
  end
  if owner ~= '' then
    if blocked then return -1 end
    if ARGV[5] ~= '' then
      -- Admission and reservation must see the same pool after IAM preparation.
      if redis.call('SET', KEYS[1], owner, 'PX', ARGV[5], 'NX') then return 0 end
    elseif redis.call('GET', KEYS[1]) == owner then
      return 0
    end
    return -1
  end
  local ttl = redis.call('PTTL', KEYS[1])
  if ttl == -1 then return redis.error_reply('missing send lease expiry') end
  if not blocked and ttl == -2 then return 0 end
  if waiting and string.sub(waiting, 1, 5) ~= 'send-' then return -1 end
  return math.max(1, ttl == -2 and 25 or ttl)
`;

export class WechatSendScheduler {
  constructor(
    private readonly redis: Redis,
    private readonly appId: string,
    private readonly queuePrefix: string,
    private readonly stopping: () => boolean,
  ) {}

  async next(job: Job, token: string): Promise<SendTurn | undefined> {
    const prefix = this.queuePrefix;
    const id = job.id!;
    const decide = (owner: string, ttl?: number) =>
      this.redis.eval(
        selectTurn,
        5,
        rateKey(this.appId),
        prefix + 'prioritized',
        prefix + 'wait',
        prefix + 'active',
        prefix,
        id,
        token,
        job.opts.priority ?? job.priority,
        owner,
        ttl ?? '',
        job.attemptsStarted,
      ) as Promise<number>;
    while (!this.stopping()) {
      const wait = await decide('');
      if (wait < 0) return;
      if (!wait) {
        return {
          jobKey: prefix + id,
          token,
          attempt: job.attemptsStarted,
          reserve: async (owner, ttl) => !this.stopping() && (await decide(owner, ttl)) === 0,
          valid: async (owner) => !this.stopping() && (await decide(owner)) === 0,
        };
      }
      // Recheck early for an intervening write, released lease or new dispatch.
      await sleep(Math.min(wait, 100));
    }
  }
}
