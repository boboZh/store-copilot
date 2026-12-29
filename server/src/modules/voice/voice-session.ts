import websocket from '@fastify/websocket';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { BusinessException } from '../../common/exceptions/business.exception';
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

const FIRST_BATCH_MS = 400;
const BATCH_INTERVAL_MS = 1000;

function authorizationFailure(error: unknown) {
  if (error instanceof BusinessException && error.getStatus() === 503) {
    const retry = (error.details as { retry_after?: unknown } | undefined)?.retry_after;
    const when =
      typeof retry === 'number' && Number.isSafeInteger(retry) && retry > 0
        ? `${retry} 秒后`
        : '稍后';
    return `语音权限服务暂不可用，请保留文字，${when}重试`;
  }
  return '语音权限核验失败，请保留文字并重新进入';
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
  let nextBatchAt = 0;

  // 首批尽早出字。持续录音每秒最多发起一次批次核验，给同服务的其他请求留出额度。
  function scheduleBatch() {
    if (closed || ending || draining || timer || !pending.length) return;
    const delay = Math.max(FIRST_BATCH_MS, Math.ceil(nextBatchAt - performance.now()));
    timer = setTimeout(() => {
      timer = undefined;
      void drain();
    }, delay);
  }

  async function drain() {
    if (closed || draining) return;
    draining = true;
    try {
      while (!closed && (pending.length || ending)) {
        const batch = pending;
        pending = [];
        if (batch.length) {
          nextBatchAt = performance.now() + BATCH_INTERVAL_MS;
          await limits.authorize?.();
          if (closed || expired()) return;
          for (const frame of batch) {
            if (closed) return;
            stream.push(frame);
            bytes -= frame.length;
          }
          // 核验中收到的帧另起一批。仅在收尾时立即核验剩余帧和 finish。
          if (!ending) break;
        } else if (ending) {
          await limits.authorize?.();
          if (!closed && !expired()) stream.finish();
          return;
        }
      }
    } catch (error) {
      fail(authorizationFailure(error));
    } finally {
      draining = false;
      scheduleBatch();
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
      scheduleBatch();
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
