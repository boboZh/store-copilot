import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { ModelHealth, Outcome } from '@/infra/redis/model-health';

// Run only against an isolated test instance. Never touch a configured business DB.
const run = process.env.AI_TEST_REDIS_SOCKET ? describe : describe.skip;
run('shared model health (real Redis)', () => {
  const channel = 'a'.repeat(64);
  const key = 'ai:health:' + channel;
  const prefix = 'test:' + randomUUID() + ':';
  let client: Redis;
  let other: Redis;
  let health: ModelHealth;
  beforeAll(() => {
    client = new Redis({ path: process.env.AI_TEST_REDIS_SOCKET, keyPrefix: prefix });
    other = client.duplicate();
    health = new ModelHealth(client);
  });
  afterEach(async () => {
    await client.del(key, key + ':probe', key + ':calls', key + ':errors', 'ai:preferred');
  });
  afterAll(() => {
    client.disconnect();
    other.disconnect();
  });
  async function call(outcome: Outcome) {
    const permit = await health.acquire(channel);
    expect(permit).toBeTruthy();
    return health.record(channel, permit!, outcome);
  }
  it('ignores arbitrary route values and uses only configured slots', async () => {
    await client.set('ai:preferred', 'https://other.example');
    expect(await health.preferred()).toBeNull();
    await client.set('ai:preferred', 'backup');
    expect(await health.preferred()).toBe('backup');
  });
  it('requires ten samples and opens at exactly 50%, excluding neutral and old responses', async () => {
    await client.zadd(key + ':calls', Date.now() - 61000, 'old');
    await call('neutral');
    for (let n = 0; n < 5; n++) {
      expect(await call('success')).toBe('normal');
      expect(await call('failure')).toBe(n === 4 ? 'opened' : 'normal');
    }
    expect(await health.acquire(channel)).toBeNull();
  });
  it('isolates channels, grants one probe, reopens on failure and closes only after three passes', async () => {
    const peer = new ModelHealth(other);
    const late = await peer.acquire(channel);
    for (let n = 0; n < 5; n++) await call('failure');
    expect(await peer.acquire(channel)).toBeNull();
    expect(await peer.acquire('b'.repeat(64))).toBeTruthy();
    expect(await peer.record(channel, late!, 'success')).toBe('ignored');
    const cooldown = Number(await client.hget(key, 'until')) - Date.now();
    expect(cooldown).toBeGreaterThan(295000);
    expect(cooldown).toBeLessThanOrEqual(301000);
    await client.hset(key, 'until', 0);
    const probes = await Promise.all([health.acquire(channel), peer.acquire(channel)]);
    expect(probes.filter(Boolean)).toHaveLength(1);
    const permit = probes.find(Boolean)!;
    expect(permit.probe).toBe(true);
    expect(await health.record(channel, permit, 'failure')).toBe('opened');
    expect(await health.acquire(channel)).toBeNull();
    await client.hset(key, 'until', 0);
    expect(await call('success')).toBe('probing');
    expect(await call('success')).toBe('probing');
    expect(await call('success')).toBe('closed');
    expect(await peer.acquire(channel)).toMatchObject({ probe: false });
  });
  it('fences a late probe after losing the lease', async () => {
    await client.hset(key, 'until', 0);
    const old = await health.acquire(channel);
    await client.del(key + ':probe');
    const active = await health.acquire(channel);
    expect(await health.record(channel, old!, 'failure')).toBe('stale');
    expect(await health.record(channel, active!, 'success')).toBe('probing');
  });
});
