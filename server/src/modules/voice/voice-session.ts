import websocket from '@fastify/websocket';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { DashScopeStream, type AsrOptions } from './dashscope-stream';

// 调试与正式路由共用 Fastify 的 upgrade 监听器，鉴权和热词配置各自独立。
export async function ensureWebsocket(server: FastifyInstance) {
  if (!server.hasDecorator('websocketServer')) {
    await server.register(websocket, { options: { maxPayload: 64 * 1024 } });
  }
}

interface SessionLimits {
  expiresAt?: number;
  authorize?: () => Promise<void>;
  recordingMs?: number;
  onClose?: () => void;
}

export function serveVoice(client: WebSocket, options: AsrOptions, limits: SessionLimits) {
  let closed = false;
  let recordingTimer: NodeJS.Timeout | undefined;
  let expiryTimer: NodeJS.Timeout | undefined;
  const stream = new DashScopeStream(options, (event) => {
    if (closed || expired()) return;
    if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(event));
    if (event.type === 'error' || event.type === 'finished') dispose();
  });

  // Keep at most eight seconds of 16 kHz mono PCM in process while checking a batch.
  let pending: Buffer[] = [];
  let bytes = 0;
  let ending = false;
  let draining = false;
  let timer: NodeJS.Timeout | undefined;
  async function drain() {
    if (closed || draining) return;
    draining = true;
    try {
      while (!closed && (pending.length || ending)) {
        const batch = pending;
        pending = [];
        if (batch.length) {
          await limits.authorize?.();
          if (closed || expired()) return;
          for (const frame of batch) {
            if (closed) return;
            stream.push(frame);
            bytes -= frame.length;
          }
        } else if (ending) {
          await limits.authorize?.();
          if (!closed && !expired()) stream.finish();
          return;
        }
      }
    } catch {
      fail('语音权限核验失败，请保留文字并重新进入');
    } finally {
      draining = false;
    }
  }

  function dispose() {
    if (closed) return;
    closed = true;
    clearTimeout(recordingTimer);
    clearTimeout(expiryTimer);
    clearTimeout(timer);
    pending = [];
    limits.onClose?.();
    stream.close();
    client.close();
  }

  function fail(message: string) {
    if (!closed && client.readyState === WebSocket.OPEN)
      client.send(JSON.stringify({ type: 'error', message }));
    dispose();
  }

  function expired() {
    if (limits.expiresAt === undefined || Date.now() < limits.expiresAt) return false;
    fail('登录凭证已到期，请核对文字后继续录音');
    return true;
  }

  function scheduleExpiry() {
    if (closed || limits.expiresAt === undefined || expired()) return;
    expiryTimer = setTimeout(scheduleExpiry, Math.min(limits.expiresAt - Date.now(), 2147483647));
  }

  client.on('close', dispose);
  client.on('error', dispose);
  client.on('message', (data, binary) => {
    if (closed || expired()) return;
    if (ending) return fail('录音已经结束');
    if (binary) {
      const frame = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Uint8Array);
      if (!limits.authorize) return stream.push(frame);
      bytes += frame.length;
      if (!frame.length || frame.length % 2 || bytes > 256000)
        return fail('无效音频或等待核验超时');
      pending.push(frame);
      if (!timer && !draining)
        timer = setTimeout(() => {
          timer = undefined;
          void drain();
        }, 400);
      return;
    }
    try {
      const command = JSON.parse(data.toString());
      if (command?.type === 'finish' && Object.keys(command).length === 1) {
        clearTimeout(recordingTimer);
        if (!limits.authorize) return stream.finish();
        ending = true;
        clearTimeout(timer);
        return void drain();
      }
    } catch {
      // 客户端只允许 PCM 和 finish，不将解析错误或原文带入日志。
    }
    fail('无效的结束指令');
  });
  if (limits.recordingMs) {
    recordingTimer = setTimeout(() => fail('已达单次录音时限，请继续追加录音'), limits.recordingMs);
  }
  scheduleExpiry();
  if (!closed) stream.start();
}
