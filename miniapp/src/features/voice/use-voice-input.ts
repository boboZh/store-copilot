import { computed, ref } from 'vue';
import { installRecordingCleanup, PcmRecorder } from './pcm-recorder';

type Phase = 'idle' | 'connecting' | 'recording' | 'finishing';
type ServerEvent =
  | { type: 'ready' | 'finished' }
  | { type: 'fallback'; gap: boolean }
  | { type: 'error'; message: string }
  | { type: 'transcript'; segmentId: string; text: string; final: boolean };

interface VoiceInputOptions {
  url: string;
  authorization: () => string;
  draftKey: string;
}

export function useVoiceInput(options: VoiceInputOptions) {
  const text = ref('');
  const message = ref('');
  const modelWarning = ref('');
  const cleanupWarning = ref('');
  const warning = computed(() =>
    [modelWarning.value, cleanupWarning.value].filter(Boolean).join('\n'),
  );
  const phase = ref<Phase>('idle');
  const frames = ref(0);
  const bytes = ref(0);
  const busy = computed(() => phase.value !== 'idle');
  const recorder = new PcmRecorder();
  const pendingDraft = ref('');
  const switchingBackup = ref(false);
  const usingBackup = ref(false);

  function confirmBackup(): void {
    if (!switchingBackup.value) return;
    switchingBackup.value = false;
    usingBackup.value = true;
  }

  let lastSaved = '';
  let socket: UniApp.SocketTask | undefined;
  let generation = 0;
  let baseText = '';
  let replaceInterim = false;
  const segments = new Map<string, { text: string; final: boolean }>();
  let tail: Promise<void> = Promise.resolve();
  const queuedBytes = ref(0);
  const queuedMs = computed(() => Math.ceil(queuedBytes.value / 32));
  const peakQueuedMs = ref(0);
  const firstTextMs = ref<number>();
  const previewIntervalMs = ref<number>();
  const finishMs = ref<number>();
  let firstSignalAt: number | undefined;
  let stopAt: number | undefined;
  let lastPreview: { id: string; at: number } | undefined;
  let cancelConnect: (() => void) | undefined;
  let finishTimer: ReturnType<typeof setTimeout> | undefined;

  installRecordingCleanup((error) => {
    cleanupWarning.value = error;
  });

  function checkDraft(): void {
    if (busy.value || text.value) return;
    try {
      const draft = uni.getStorageSync(options.draftKey) as { text?: unknown } | undefined;
      pendingDraft.value = typeof draft?.text === 'string' ? draft.text : '';
    } catch {
      message.value = '无法读取本地草稿';
    }
  }

  function saveDraft(): void {
    // 页面刚打开又离开时，不能用空编辑框覆盖尚未恢复的草稿。
    if (pendingDraft.value || text.value === lastSaved) return;
    try {
      if (text.value)
        uni.setStorageSync(options.draftKey, { text: text.value, savedAt: Date.now() });
      else uni.removeStorageSync(options.draftKey);
      lastSaved = text.value;
    } catch {
      message.value = '草稿保存失败，请先复制文字';
    }
  }

  function restoreDraft(): void {
    if (busy.value || !pendingDraft.value) return;
    lastSaved = text.value = pendingDraft.value;
    pendingDraft.value = '';
  }

  function discardDraft(): void {
    if (busy.value) return;
    try {
      uni.removeStorageSync(options.draftKey);
      pendingDraft.value = '';
      lastSaved = '';
    } catch {
      message.value = '草稿删除失败';
    }
  }

  function end(reason: string): void {
    generation++;
    clearTimeout(finishTimer);
    cancelConnect?.();
    cancelConnect = undefined;
    if (phase.value !== 'finishing') recorder.stop();
    socket?.close({});
    socket = undefined;
    queuedBytes.value = 0;
    switchingBackup.value = false;
    phase.value = 'idle';
    message.value = reason;
    saveDraft();
  }

  function send(data: string | ArrayBuffer, session: number): Promise<void> {
    return new Promise((resolve, reject) => {
      if (session !== generation || !socket) return reject(new Error('会话已关闭'));
      const timeout = setTimeout(() => reject(new Error('发送超时')), 10000);
      socket.send({
        data,
        success: () => {
          clearTimeout(timeout);
          resolve();
        },
        fail: () => {
          clearTimeout(timeout);
          reject(new Error('发送失败'));
        },
      });
    });
  }

  function onTranscript(event: Extract<ServerEvent, { type: 'transcript' }>): void {
    if (replaceInterim) {
      if (!event.text) return;
      // 只有收到补识别文字才撤下主模型中间稿，切换失败仍可恢复原文。
      for (const [id, segment] of segments) {
        if (!segment.final) segments.delete(id);
      }
      replaceInterim = false;
    }
    const now = Date.now();
    if (event.text && firstSignalAt !== undefined && firstTextMs.value === undefined) {
      firstTextMs.value = now - firstSignalAt;
    }
    if (event.final) {
      if (lastPreview?.id === event.segmentId) lastPreview = undefined;
    } else if (event.text && segments.get(event.segmentId)?.text !== event.text) {
      if (lastPreview?.id === event.segmentId) {
        previewIntervalMs.value = now - lastPreview.at;
      }
      lastPreview = { id: event.segmentId, at: now };
    }
    segments.set(event.segmentId, event);
    text.value = baseText + [...segments.values()].map((segment) => segment.text).join('');
    if (event.final) saveDraft();
  }

  function connect(session: number, authorization: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const task = uni.connectSocket({
        url: options.url,
        header: { Authorization: authorization },
        complete: () => undefined,
      });
      socket = task;
      const timeout = setTimeout(() => reject(new Error('连接或识别启动超时')), 18000);
      cancelConnect = () => {
        clearTimeout(timeout);
        reject(new Error('连接已取消'));
      };
      task.onError(() => {
        if (session === generation) end('语音连接异常，请检查网络');
      });
      task.onClose(() => {
        if (session === generation) end('连接提前关闭，请核对已转写文字');
      });
      task.onMessage(({ data }) => {
        if (session !== generation) return;
        try {
          const event = JSON.parse(String(data)) as ServerEvent;
          switch (event.type) {
            case 'ready':
              confirmBackup();
              clearTimeout(timeout);
              cancelConnect = undefined;
              resolve();
              break;
            case 'fallback':
              switchingBackup.value = true;
              replaceInterim = !event.gap;
              if (event.gap) modelWarning.value = '部分语音超出补发范围，请核对切换前的文字并补录';
              break;
            case 'error':
              end(event.message);
              break;
            case 'transcript':
              confirmBackup();
              onTranscript(event);
              break;
            case 'finished':
              if (stopAt !== undefined) finishMs.value = Date.now() - stopAt;
              end('识别完成，可编辑或继续录音');
              break;
          }
        } catch {
          end('语音服务响应异常');
        }
      });
    });
  }

  function enqueue(frame: ArrayBuffer, session: number): void {
    if (session !== generation || phase.value === 'finishing') return;
    if (queuedBytes.value + frame.byteLength > 160000) {
      end('待发送音频超过 5 秒，已停止录音并保留文字');
      return;
    }
    // 与服务端使用同一振幅阈值，跳过录音开始时的静音。
    if (firstSignalAt === undefined) {
      const samples = new DataView(frame);
      for (let i = 0; i + 1 < frame.byteLength; i += 2) {
        if (Math.abs(samples.getInt16(i, true)) >= 512) {
          firstSignalAt = Date.now();
          break;
        }
      }
    }
    queuedBytes.value += frame.byteLength;
    peakQueuedMs.value = Math.max(peakQueuedMs.value, queuedMs.value);
    frames.value++;
    bytes.value += frame.byteLength;
    // 串行等待 send 回调，finish 一定排在所有已采集帧之后。
    tail = tail
      .then(() => send(frame, session))
      .then(() => {
        if (session === generation) queuedBytes.value -= frame.byteLength;
      })
      .catch(() => {
        if (session === generation) end('音频发送失败，已保留文字草稿');
      });
  }

  async function start(): Promise<void> {
    if (busy.value || pendingDraft.value) return;
    const authorization = options.authorization();
    if (!options.url || !authorization) {
      message.value = '语音服务地址或授权信息未配置';
      return;
    }
    phase.value = 'connecting';
    message.value = '';
    // 上一段录音的文件清理失败不会因新会话启动而解除。
    modelWarning.value = '';
    frames.value = 0;
    bytes.value = 0;
    usingBackup.value = false;
    replaceInterim = false;
    queuedBytes.value = 0;
    peakQueuedMs.value = 0;
    firstSignalAt = undefined;
    stopAt = undefined;
    lastPreview = undefined;
    firstTextMs.value = undefined;
    previewIntervalMs.value = undefined;
    finishMs.value = undefined;
    tail = Promise.resolve();
    baseText = text.value;
    segments.clear();
    const session = ++generation;
    try {
      await connect(session, authorization);
      if (session !== generation) return;
      await recorder.start(
        (frame) => enqueue(frame, session),
        () => session === generation,
        (reason) => {
          if (session === generation) end(reason);
        },
      );
      if (session === generation) phase.value = 'recording';
    } catch (error) {
      if (session === generation) end(error instanceof Error ? error.message : '录音启动失败');
    }
  }

  async function stop(): Promise<void> {
    if (phase.value !== 'recording') return;
    stopAt = Date.now();
    phase.value = 'finishing';
    const session = generation;
    recorder.stop();
    // 覆盖主模型收尾、备模型启动与收尾，先设定时器，避免 finished 早于 send 回调。
    finishTimer = setTimeout(() => {
      if (session === generation) end('等待最终识别超时，已保留文字草稿');
    }, 35000);
    await tail;
    if (session !== generation) return;
    try {
      await send('{"type":"finish"}', session);
    } catch {
      if (session === generation) end('结束识别失败，已保留文字草稿');
    }
  }

  function interrupt(): void {
    if (busy.value) end('录音已中断，可核对文字后继续录音');
    else saveDraft();
  }

  return {
    text,
    message,
    warning,
    phase,
    busy,
    frames,
    bytes,
    queuedMs,
    peakQueuedMs,
    firstTextMs,
    previewIntervalMs,
    finishMs,
    switchingBackup,
    usingBackup,
    start,
    stop,
    interrupt,
    saveDraft,
    checkDraft,
    pendingDraft,
    restoreDraft,
    discardDraft,
  };
}
