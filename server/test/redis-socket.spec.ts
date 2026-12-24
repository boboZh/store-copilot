import { EventEmitter } from 'node:events';
import Redis from 'ioredis';
import { clearSocketTimeoutOnClose } from '../src/infra/redis/socket-timeout';

function silentSocket() {
  return Object.assign(new EventEmitter(), {
    writable: true,
    write: jest.fn(),
    destroy: jest.fn(),
  });
}

it('does not let an in-flight timeout destroy a replacement Redis connection', () => {
  jest.useFakeTimers();
  try {
    const client = new Redis({ lazyConnect: true, socketTimeout: 100 });
    clearSocketTimeoutOnClose(client);
    const first = silentSocket();
    const second = silentSocket();
    // Use the installed client's actual command timer with two synthetic streams.
    Object.assign(client, { stream: first, status: 'ready', condition: { select: 0 } });
    void client.get('first');
    expect(first.write).toHaveBeenCalledTimes(1);
    client.emit('close');
    jest.advanceTimersByTime(50);
    Object.assign(client, { stream: second });
    void client.get('second');
    jest.advanceTimersByTime(50);
    expect(second.destroy).not.toHaveBeenCalled();
    jest.advanceTimersByTime(50);
    expect(second.destroy).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});
