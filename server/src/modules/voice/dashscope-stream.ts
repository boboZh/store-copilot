import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { z } from 'zod';

interface AsrModel {
  model: string;
  vocabularyId?: string;
}

export interface AsrOptions {
  apiKey: string;
  upstreamUrl: string;
  major: AsrModel;
  backup: AsrModel;
  timeouts?: { start: number; result: number; finish: number };
}

export type VoiceEvent =
  | { type: 'ready' | 'finished' }
  | { type: 'fallback'; gap: boolean }
  | { type: 'error'; message: string }
  | { type: 'transcript'; segmentId: string; text: string; final: boolean };

const envelope = z.object({
  header: z.object({
    event: z.string(),
    task_id: z.string().optional(),
    error_code: z.unknown().optional(),
  }),
  payload: z.object({ output: z.object({ sentence: z.unknown() }).optional() }).nullish(),
});
const recognition = z.union([
  z.object({ heartbeat: z.literal(true) }),
  z.object({
    heartbeat: z.literal(false).optional(),
    sentence_id: z.number().int().optional(),
    begin_time: z.number().nonnegative(),
    end_time: z.number().nonnegative().nullish(),
    text: z.string(),
    sentence_end: z.boolean(),
  }),
]);

// 只返回固定分类，避免将上游原始异常、请求参数或凭据带到小程序。
function taskFailure(code: unknown): string {
  switch (code) {
    case 'InvalidApiKey':
    case 'AccessDenied':
      return '鉴权失败';
    case 'InvalidParameter':
      return '参数错误';
    case 'ModelNotFound':
      return '模型不存在';
    case 'Throttling':
      return '请求受限';
    default:
      return '返回任务失败';
  }
}

const BYTES_PER_MS = 32; // 16 kHz, mono, signed 16-bit PCM
const MAX_REPLAY = 30000 * BYTES_PER_MS;
const MAX_QUEUE = 8000 * BYTES_PER_MS;
const DEFAULT_TIMEOUTS = { start: 6000, result: 18000, finish: 8000 };

// 每条客户端连接独占一个会话。切换只重放已定稿边界之后的 PCM，不保存整段录音。
export class DashScopeStream {
  private socket?: WebSocket;
  private taskId = '';
  private closed = false;
  private backup = false;
  private primaryFailure = '';
  private started = false;
  private ready = false;
  private finishing = false;
  private timer?: NodeJS.Timeout;
  private keepalive?: NodeJS.Timeout;
  private frames: Buffer[] = [];
  private received = 0;
  private offset = 0;
  private confirmed = 0;
  // 每个上游任务从零计数，包含重放，独立于主模型的缓存位置。
  private sentBytes = 0;
  private lastSignalEnd = 0;
  private readonly pendingSentences = new Set<number>();
  private missingBoundary = false;
  private readonly timeouts;

  constructor(
    private readonly options: AsrOptions,
    private readonly emit: (event: VoiceEvent) => void,
  ) {
    this.timeouts = options.timeouts ?? DEFAULT_TIMEOUTS;
  }

  start(): void {
    // fallback 事件同步回调可能因登录到期而关闭会话，不得重新连接备用模型。
    if (this.closed) return;
    const target = this.backup ? this.options.backup : this.options.major;
    this.taskId = randomUUID().replaceAll('-', '');
    const socket = new WebSocket(this.options.upstreamUrl, {
      headers: { Authorization: 'Bearer ' + this.options.apiKey },
      maxPayload: 1024 * 1024,
      handshakeTimeout: this.timeouts.start,
      perMessageDeflate: false,
    });
    this.socket = socket;
    this.deadline(this.timeouts.start);
    socket.on('open', () => {
      if (this.socket !== socket) return;
      this.command('run-task', {
        task_group: 'audio',
        task: 'asr',
        function: 'recognition',
        model: target.model,
        parameters: {
          format: 'pcm',
          sample_rate: 16000,
          heartbeat: true,
          // Message 默认只返回定稿。按模型选择参数，避免影响 Fun-ASR 备用任务。
          ...(target.model === 'qwen-audio-3.1-asr-flash-message'
            ? { intermediate_result_enabled: true }
            : {}),
          ...(target.vocabularyId ? { vocabulary_id: target.vocabularyId } : {}),
        },
        input: {},
      });
    });
    socket.on('message', (raw) => {
      if (this.socket !== socket) return;
      try {
        const { header, payload } = envelope.parse(JSON.parse(raw.toString()));
        if (header.task_id && header.task_id !== this.taskId) return;
        switch (header.event) {
          case 'task-started':
            if (this.started) return this.unavailable(socket);
            this.onStarted(socket);
            break;
          case 'result-generated':
            if (!this.started) return this.unavailable(socket);
            this.onResult(payload?.output?.sentence);
            break;
          case 'task-finished':
            if (!this.started || !this.finishing) return this.unavailable(socket);
            this.close();
            this.emit({ type: 'finished' });
            break;
          case 'task-failed':
            this.unavailable(socket, taskFailure(header.error_code));
            break;
        }
      } catch {
        this.unavailable(socket);
      }
    });
    socket.on('error', (error) => {
      const status = /^Unexpected server response: (\d{3})$/.exec(error.message)?.[1];
      this.unavailable(socket, status ? '握手失败 HTTP ' + status : '连接失败');
    });
    socket.on('close', () => this.unavailable(socket, '连接关闭'));
  }

  push(frame: Buffer): void {
    if (!this.ready || this.finishing || !frame.length || frame.length % 2) {
      return this.fail('无效的 PCM 帧或会话状态');
    }
    if (!this.backup || !this.started) {
      this.frames.push(frame);
      this.received += frame.length;
      if (this.backup && this.received - this.offset > MAX_REPLAY + MAX_QUEUE) {
        return this.fail('切换期间音频积压过多，请重试');
      }
      if (!this.backup) this.discardBefore(this.received - MAX_REPLAY);
    }
    if (!this.started) return; // 备模型建连期间继续接收新帧。
    this.sendAudio(frame);
  }

  finish(): void {
    if (!this.ready || this.finishing) return this.fail('无效的结束指令');
    this.finishing = true;
    if (this.started) this.sendFinish();
  }

  close(): void {
    this.closed = true;
    const old = this.socket;
    this.socket = undefined;
    clearInterval(this.keepalive);
    clearTimeout(this.timer);
    this.timer = undefined;
    this.frames = [];
    old?.terminate();
  }

  private onStarted(socket: WebSocket): void {
    let alive = true;
    socket.on('pong', () => {
      alive = true;
    });
    this.keepalive = setInterval(() => {
      if (!alive || socket.readyState !== WebSocket.OPEN) return this.unavailable(socket);
      alive = false;
      socket.ping();
    }, 8000);
    this.started = true;
    this.sentBytes = 0;
    this.lastSignalEnd = 0;
    this.pendingSentences.clear();
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.ready) {
      this.ready = true;
      this.emit({ type: 'ready' });
      return;
    }
    // 已在录音或收尾时才切换。按原顺序补发，不能再次通知客户端启动麦克风。
    const pending = this.frames;
    this.frames = [];
    for (const frame of pending) {
      if (!this.socket) return;
      this.sendAudio(frame);
    }
    if (this.finishing && this.socket) this.sendFinish();
  }

  private sendAudio(frame: Buffer): void {
    // 只用于响应计时。按采样点定位，避免把帧尾静音算作下一句。
    for (let i = frame.length - 2; i >= 0; i -= 2) {
      if (Math.abs(frame.readInt16LE(i)) < 512) continue;
      this.lastSignalEnd = this.sentBytes + i + 2;
      if (!this.timer && !this.finishing) this.deadline(this.timeouts.result);
      break;
    }
    this.sentBytes += frame.length;
    this.send(frame);
  }

  private onResult(value: unknown): void {
    const sentence = recognition.parse(value);
    if (sentence.heartbeat) return;
    if (!sentence.text && !sentence.sentence_end) return;
    if (!this.backup && sentence.sentence_end) {
      this.missingBoundary = sentence.end_time == null;
      if (sentence.end_time != null) {
        this.confirmed = Math.min(this.received, sentence.end_time * BYTES_PER_MS);
        this.discardBefore(this.confirmed);
      }
    }
    const id = sentence.sentence_id ?? sentence.begin_time;
    if (!this.finishing) {
      // 前句延迟定稿只能结束本句的等待，缺少句尾时间时仍可依据其他中间稿计时。
      if (sentence.sentence_end) this.pendingSentences.delete(id);
      else this.pendingSentences.add(id);
      if (
        this.pendingSentences.size > 0 ||
        (sentence.end_time != null && this.lastSignalEnd > sentence.end_time * BYTES_PER_MS)
      ) {
        this.deadline(this.timeouts.result);
      } else {
        clearTimeout(this.timer);
        this.timer = undefined;
      }
    }
    this.emit({
      type: 'transcript',
      segmentId: this.backup ? 'backup-' + id : String(id),
      text: sentence.text,
      final: sentence.sentence_end,
    });
  }

  private discardBefore(position: number): void {
    while (this.frames.length && this.offset < position) {
      const frame = this.frames[0];
      const count = Math.min(frame.length, position - this.offset);
      if (count === frame.length) this.frames.shift();
      else this.frames[0] = frame.subarray(count);
      this.offset += count;
    }
  }

  private sendFinish(): void {
    this.deadline(this.timeouts.finish);
    this.command('finish-task', { input: {} });
  }

  private command(action: string, payload: object): void {
    this.send(
      JSON.stringify({ header: { action, task_id: this.taskId, streaming: 'duplex' }, payload }),
    );
  }

  private send(data: string | Buffer): void {
    const socket = this.socket;
    if (!socket) return;
    // 补发时 finish 和新到的帧仍可能排在重放缓冲之后。
    const limit = this.backup ? MAX_REPLAY + MAX_QUEUE : MAX_QUEUE;
    if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > limit) {
      return this.unavailable(socket);
    }
    socket.send(data, (error) => {
      if (error) this.unavailable(socket);
    });
  }

  private deadline(ms: number): void {
    const socket = this.socket;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (socket) this.unavailable(socket, '响应超时');
    }, ms);
  }

  private unavailable(socket: WebSocket, reason = '响应异常'): void {
    if (socket !== this.socket) return;
    if (this.backup) {
      if (this.ready) return this.fail('语音识别中断，请核对已转写文字后重试');
      const detail =
        this.primaryFailure === reason
          ? '主备模型均' + reason
          : '主模型' + this.primaryFailure + '，备用模型' + reason;
      return this.fail('语音识别未启动，' + detail + '。请重试');
    }
    this.primaryFailure = reason;
    this.socket = undefined;
    clearInterval(this.keepalive);
    socket.terminate();
    this.started = false;
    this.backup = true;
    // 窗口已截断时保留前端已有中间稿，从切换点重新接收，明确提示可能缺字。
    const gap = this.missingBoundary || this.offset > this.confirmed;
    if (gap) this.discardBefore(this.received);
    this.emit({ type: 'fallback', gap });
    this.start();
  }

  private fail(message: string): void {
    this.close();
    this.emit({ type: 'error', message });
  }
}
