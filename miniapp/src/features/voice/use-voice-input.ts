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
  authorization: () => string | Promise<string>;
  headers?: Record<string, string>;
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
  const imagePaths = ref<string[]>([]);
  // 每份草稿只属于一个工作流，保存交接对象或巡查方式。
  const reportChoice = ref('');
  let savedChoice = '';
  const pendingDraft = ref('');
  const pendingImages = ref<string[]>([]);
  const draftError = ref('');
  const hasPendingDraft = computed(() => Boolean(pendingDraft.value || pendingImages.value.length));
  const switchingBackup = ref(false);
  const usingBackup = ref(false);

  function confirmBackup(): void {
    if (!switchingBackup.value) return;
    switchingBackup.value = false;
    usingBackup.value = true;
  }

  let released = false;
  let lastSaved = '';
  let lastImages: string[] = [];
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
  let firstFrameTimer: ReturnType<typeof setTimeout> | undefined;
  let finishTimer: ReturnType<typeof setTimeout> | undefined;

  installRecordingCleanup((error) => {
    cleanupWarning.value = error;
  });

  function checkDraft(): void {
    if (released || busy.value || hasPendingDraft.value) return;
    if (!draftError.value && (text.value || imagePaths.value.length)) return;
    try {
      const draft = uni.getStorageSync(options.draftKey);
      if (draft === '' || draft === undefined || draft === null) {
        draftError.value = '';
        return;
      }
      const paths = draft.imagePaths === undefined ? [] : draft.imagePaths;
      if (
        typeof draft.text !== 'string' ||
        !Array.isArray(paths) ||
        !paths.every((path) => typeof path === 'string' && path.length > 0)
      ) {
        draftError.value = '无法识别本地草稿，已暂停编辑以保护原稿';
        return;
      }
      savedChoice = reportChoice.value =
        typeof draft.reportChoice === 'string' ? draft.reportChoice : '';
      pendingDraft.value = draft.text;
      pendingImages.value = [...paths];
      draftError.value = '';
    } catch {
      draftError.value = '无法读取本地草稿，请检查本机存储后重试';
    }
  }

  function saveDraft(): boolean {
    // 未确认恢复前，离页和生命周期的重复回调都不能覆盖旧草稿。
    if (released || draftError.value) return false;
    if (hasPendingDraft.value) return true;
    const paths = imagePaths.value;
    if (
      text.value === lastSaved &&
      reportChoice.value === savedChoice &&
      paths.length === lastImages.length &&
      paths.every((path, i) => path === lastImages[i])
    )
      return true;
    try {
      if (text.value || paths.length) {
        uni.setStorageSync(options.draftKey, {
          text: text.value,
          savedAt: Date.now(),
          ...(options.headers?.['X-Context-Version']
            ? {
                version: options.headers['X-Context-Version'],
                operation: options.headers['X-Operation'],
              }
            : {}),
          ...(reportChoice.value ? { reportChoice: reportChoice.value } : {}),
          ...(paths.length ? { imagePaths: [...paths] } : {}),
        });
      } else {
        uni.removeStorageSync(options.draftKey);
      }
      savedChoice = reportChoice.value;
      lastSaved = text.value;
      lastImages = [...paths];
      return true;
    } catch {
      message.value = '草稿保存失败，请先复制文字并保留原图';
      return false;
    }
  }

  function restoreDraft(): void {
    if (released || busy.value || !hasPendingDraft.value) return;
    lastSaved = text.value = pendingDraft.value;
    lastImages = [...pendingImages.value];
    imagePaths.value = [...lastImages];
    pendingDraft.value = '';
    pendingImages.value = [];
  }

  function resetAfterQueue(): void {
    savedChoice = reportChoice.value = '';
    text.value = pendingDraft.value = lastSaved = baseText = '';
    imagePaths.value = [];
    pendingImages.value = [];
    lastImages = [];
    segments.clear();
    message.value = modelWarning.value = '';
  }

  function discardDraft(): boolean {
    if (released || busy.value || draftError.value) return false;
    try {
      uni.removeStorageSync(options.draftKey);
      resetAfterQueue();
      return true;
    } catch {
      message.value = '草稿删除失败';
      return false;
    }
  }

  function end(reason: string): boolean {
    generation++;
    clearTimeout(firstFrameTimer);
    clearTimeout(finishTimer);
    cancelConnect?.();
    cancelConnect = undefined;
    const task = socket;
    socket = undefined;
    try {
      if (phase.value !== 'finishing') recorder.stop();
    } catch {
      cleanupWarning.value = '录音停止异常，请检查麦克风状态';
    }
    try {
      task?.close({});
    } catch {
      reason = '语音连接关闭异常，请检查网络';
    }
    queuedBytes.value = 0;
    switchingBackup.value = false;
    phase.value = 'idle';
    message.value = reason;
    return saveDraft();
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
    if (event.text && recorder.isSimulator) message.value = '';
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
        header: { ...options.headers, Authorization: authorization },
        complete: () => undefined,
      });
      socket = task;
      const timeout = setTimeout(() => reject(new Error('连接或识别启动超时')), 18000);
      cancelConnect = () => {
        clearTimeout(timeout);
        reject(new Error('连接已取消'));
      };
      // 某些设备在连接建立前调用 close 不生效，迟到的 open 必须再次关闭。
      task.onOpen?.(() => {
        if (session !== generation) task.close({});
      });
      // 微信可能只通知连接失败，不提供握手的 HTTP 状态码。
      function disconnected(): void {
        if (session !== generation) return;
        end(
          phase.value === 'connecting'
            ? '暂时无法连接语音服务，请稍后重试或手动输入文字'
            : '语音连接中断，请核对已转写文字并补录',
        );
      }
      task.onError(disconnected);
      task.onClose(disconnected);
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
              if (text.value.slice(baseText.length).trim()) end('识别完成，可编辑或继续录音');
              else if (!frames.value) end('未采集到音频，请检查麦克风权限后重录');
              else if (firstSignalAt === undefined) end('声音太小，请靠近麦克风重录');
              else end('未识别到文字，请重录或手动输入');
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
    const first = !frames.value;
    if (first) {
      clearTimeout(firstFrameTimer);
      if (recorder.isSimulator) message.value = '已采集到音频，等待发送';
    }
    queuedBytes.value += frame.byteLength;
    peakQueuedMs.value = Math.max(peakQueuedMs.value, queuedMs.value);
    frames.value++;
    bytes.value += frame.byteLength;
    // 串行等待 send 回调，finish 一定排在所有已采集帧之后。
    tail = tail
      .then(() => send(frame, session))
      .then(() => {
        if (session !== generation) return;
        queuedBytes.value -= frame.byteLength;
        if (first && recorder.isSimulator && phase.value === 'recording' && !segments.size) {
          message.value = '正在发送音频，请说话';
        }
      })
      .catch(() => {
        if (session === generation) end('音频发送失败，已保留文字草稿');
      });
  }

  // 模拟器有时只触发 onStart，整段没有 PCM。只在用户仍在录音且从未
  // 收到音频时重启一次采集，沿用当前连接，不重放、不读取临时文件。
  async function beginCapture(session: number, retry = false): Promise<void> {
    const active = () => session === generation && phase.value !== 'finishing';
    if (retry) {
      message.value = '模拟器未收到音频，正在重启麦克风，连接后请重说';
      recorder.stop();
      if (!active()) return;
      firstFrameTimer = setTimeout(() => {
        if (active() && !frames.value) end('模拟器未采集到音频，请检查麦克风或使用真机预览');
      }, 5000);
    }
    await recorder.start(
      (frame) => enqueue(frame, session),
      active,
      (reason) => {
        if (active()) end(reason);
      },
    );
    if (!active()) return;
    phase.value = 'recording';
    if (!recorder.isSimulator || frames.value || retry) return;
    message.value = '正在等待模拟器麦克风输入';
    clearTimeout(firstFrameTimer);
    firstFrameTimer = setTimeout(() => {
      if (!active() || frames.value) return;
      void beginCapture(session, true).catch(() => {
        if (active()) end('模拟器麦克风重启失败，请重录或使用真机预览');
      });
    }, 2500);
  }

  async function start(): Promise<void> {
    if (released || busy.value || draftError.value || hasPendingDraft.value) return;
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
      const auth = options.authorization();
      const authorization = typeof auth === 'string' ? auth : await auth;
      if (session !== generation) return;
      if (!options.url || !authorization) throw new Error('语音服务地址或授权信息未配置');
      await connect(session, authorization);
      if (session !== generation) return;
      await beginCapture(session);
    } catch (error) {
      if (session === generation) end(error instanceof Error ? error.message : '录音启动失败');
    }
  }

  async function stop(): Promise<void> {
    if (phase.value !== 'recording') return;
    clearTimeout(firstFrameTimer);
    if (recorder.isSimulator) message.value = '';
    stopAt = Date.now();
    phase.value = 'finishing';
    const session = generation;
    try {
      recorder.stop();
    } catch {
      cleanupWarning.value = '录音停止异常，请检查麦克风状态';
      end('停止录音失败，请核对文字');
      return;
    }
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

  function interrupt(): boolean {
    if (busy.value) return end('录音已中断，可核对文字后继续录音');
    return saveDraft();
  }

  // 来电或退后台后即使页面没有销毁，也应由用户明确恢复，不能自动打开麦克风。
  function pauseDraft(): void {
    if (!interrupt() || hasPendingDraft.value || (!text.value && !imagePaths.value.length)) return;
    pendingDraft.value = text.value;
    pendingImages.value = [...imagePaths.value];
    text.value = '';
    imagePaths.value = [];
  }

  // 视角失效后，迟到的 blur、弹窗确认或页面回调不能再读写旧身份草稿。
  function release(): void {
    if (released) return;
    interrupt();
    released = true;
    text.value = '';
    pendingDraft.value = '';
    imagePaths.value = [];
    pendingImages.value = [];
    baseText = lastSaved = '';
    lastImages = [];
    segments.clear();
  }

  return {
    release,
    text,
    imagePaths,
    reportChoice,
    pendingImages,
    draftError,
    hasPendingDraft,
    pauseDraft,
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
    resetAfterQueue,
  };
}
