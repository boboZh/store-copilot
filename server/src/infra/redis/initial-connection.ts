import type Redis from 'ioredis';

const connecting = new WeakMap<Redis, Promise<void>>();
export const redisTimeoutMs = 3000;

// Share only the initial lazy handshake. During reconnect, let ioredis reject
// commands immediately instead of queuing writes that might outlive the request.
export function connectIfIdle(client: Redis): Promise<void> | undefined {
  const pending = connecting.get(client);
  if (pending || client.status !== 'wait') return pending;

  let timer: NodeJS.Timeout;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Redis connection timed out')), redisTimeoutMs);
  });
  const attempt = Promise.race([client.connect(), deadline]).finally(() => {
    clearTimeout(timer);
    connecting.delete(client);
  });
  connecting.set(client, attempt);
  return attempt;
}
