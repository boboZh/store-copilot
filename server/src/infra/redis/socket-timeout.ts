import type Redis from 'ioredis';

// ioredis 5.11.1 clears this timer on data, but not on close. Its callback
// destroys client.stream, which may already be the next connection. Keep
// this workaround isolated and recheck it when upgrading ioredis.
export function clearSocketTimeoutOnClose(client: Redis) {
  client.on('close', () => {
    const timer = client['socketTimeoutTimer'];
    if (timer !== undefined) {
      clearTimeout(timer);
      client['socketTimeoutTimer'] = undefined;
    }
  });
}
