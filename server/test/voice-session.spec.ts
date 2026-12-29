import { EventEmitter } from 'node:events';
import { ForbiddenException } from '@nestjs/common';
import WebSocket from 'ws';
import { unavailable } from '../src/infra/base-platform/base-platform.client';
import { DashScopeStream } from '../src/modules/voice/dashscope-stream';
import { serveVoice } from '../src/modules/voice/voice-session';

const options = {
  apiKey: 'test',
  upstreamUrl: 'ws://unused',
  major: { model: 'main', vocabularyId: 'main' },
  backup: { model: 'backup', vocabularyId: 'backup' },
};

function connect(authorize: () => Promise<void>) {
  const client = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN,
    send: jest.fn(),
    close: jest.fn(),
  });
  jest.spyOn(DashScopeStream.prototype, 'start').mockImplementation(() => {});
  const push = jest.spyOn(DashScopeStream.prototype, 'push').mockImplementation(() => {});
  const finish = jest.spyOn(DashScopeStream.prototype, 'finish').mockImplementation(() => {});
  serveVoice(client as unknown as WebSocket, options, { authorize });
  return {
    client,
    push,
    finish,
    audio: (frame: Buffer) => client.emit('message', frame, true),
    stop: () => client.emit('message', '{"type":"finish"}', false),
  };
}

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('bounds checks over a minute of continuous PCM even when new frames arrive during IAM calls', async () => {
  const checks: number[] = [];
  const session = connect(async () => {
    checks.push(Date.now());
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  const start = Date.now();
  for (let i = 0; i < 600; i++) {
    const frame = Buffer.alloc(3200);
    frame.writeUInt16LE(i);
    session.audio(frame);
    await jest.advanceTimersByTimeAsync(100);
  }
  expect(checks[0] - start).toBe(400);
  expect(checks).toHaveLength(60);
  for (let i = 1; i < checks.length; i++) {
    expect(checks[i] - checks[i - 1]).toBeGreaterThanOrEqual(1000);
  }
  session.stop();
  await jest.advanceTimersByTimeAsync(450);
  expect(session.push.mock.calls.map(([frame]) => frame.readUInt16LE())).toEqual(
    Array.from({ length: 600 }, (_, i) => i),
  );
  expect(session.finish).toHaveBeenCalledTimes(1);
  expect(session.client.close).not.toHaveBeenCalled();
});

it('rejects queued frames if permission changes between batches', async () => {
  const authorize = jest
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValue(new ForbiddenException());
  const session = connect(authorize);
  session.audio(Buffer.from([1, 0]));
  await jest.advanceTimersByTimeAsync(500);
  session.audio(Buffer.from([2, 0]));
  await jest.advanceTimersByTimeAsync(1000);
  expect(authorize).toHaveBeenCalledTimes(2);
  expect(session.push.mock.calls).toEqual([[Buffer.from([1, 0])]]);
  expect(session.client.close).toHaveBeenCalledTimes(1);
  expect(JSON.parse(session.client.send.mock.calls[0][0]).message).toContain('重新进入');
});

it('flushes a pending last batch on stop but still checks it and finish separately', async () => {
  const authorize = jest.fn(async () => new Promise<void>((resolve) => setTimeout(resolve, 150)));
  const session = connect(authorize);
  session.audio(Buffer.from([1, 0]));
  await jest.advanceTimersByTimeAsync(450);
  session.audio(Buffer.from([2, 0]));
  session.stop();
  expect(session.push).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(100);
  expect(session.push).toHaveBeenCalledTimes(1);
  expect(authorize).toHaveBeenCalledTimes(2);
  await jest.advanceTimersByTimeAsync(150);
  expect(session.push).toHaveBeenCalledTimes(2);
  expect(authorize).toHaveBeenCalledTimes(3);
  expect(session.finish).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(150);
  expect(session.finish).toHaveBeenCalledTimes(1);
});

it('stops on IAM throttling and reports only the retry delay to the client', async () => {
  const session = connect(async () => {
    throw unavailable({ reason: 'AUTH_STATE_UNAVAILABLE', retry_after: 20, request_id: 'private' });
  });
  session.audio(Buffer.from([1, 0]));
  await jest.advanceTimersByTimeAsync(500);
  expect(session.push).not.toHaveBeenCalled();
  expect(session.client.close).toHaveBeenCalledTimes(1);
  expect(JSON.parse(session.client.send.mock.calls[0][0])).toEqual({
    type: 'error',
    message: '语音权限服务暂不可用，请保留文字，20 秒后重试',
  });
});
