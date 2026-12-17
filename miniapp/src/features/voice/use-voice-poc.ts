import { computed, ref } from 'vue';
import { appConfig } from '@/config';
import { useUserStore } from '@/stores';
import { installRecordingCleanup, PcmRecorder } from './pcm-recorder';

type Phase = 'idle' | 'connecting' | 'recording' | 'finishing';
type ServerEvent =
  | { type: 'ready' | 'finished' }
  | { type: 'error'; message: string }
  | { type: 'transcript'; segmentId: string; text: string; final: boolean };

export function useVoicePoc() {
  const user = useUserStore();
  // IAM 登录未返回用户资料时，按本地会话隔离草稿。
  const owner = user.profile?.userId || user.draftScope || 'poc';
  const draftKey = `sc_voice_poc:${owner}:${user.tenantId}:${user.currentStoreId}`;
  const text = ref('');
  const message = ref('');
  const phase = ref<Phase>('idle');
  const frames = ref(0);
  const bytes = ref(0);
  const busy = computed(() => phase.value !== 'idle' || starting.value);
  const recorder = new PcmRecorder();
  let socket: UniApp.SocketTask | undefined;
  const starting = ref(false);
  let generation = 0;
  let baseText = '';
  const segments = new Map<string, string>();
  let tail: Promise<void> = Promise.resolve();
  let queuedBytes = 0;
  let finishTimer: ReturnType<typeof setTimeout> | undefined;

  installRecordingCleanup((error) => {
    message.value = error;
  });

  function saveDraft(): void {
    try {
      uni.setStorageSync(draftKey, { text: text.value, savedAt: Date.now() });
    } catch {
      message.value = '草稿保存失败，请先复制文字';
    }
  }

  function restoreDraft(): void {
    if (busy.value) return;
    const draft = uni.getStorageSync(draftKey) as { text?: string } | undefined;
    if (typeof draft?.text === 'string') text.value = draft.text;
  }

  function abort(reason: string): void {
    generation++;
    clearTimeout(finishTimer);
    // Stop(null) 同时关闭插件的原生录音资源，包括连接中断的情况。
    recorder.stop();
    socket?.close({});
    socket = undefined;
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

  async function start(): Promise<void> {
    if (busy.value) return;
    if (!appConfig.voicePocUrl || !appConfig.voicePocToken) {
      message.value = '请先配置 POC WebSocket 地址和开发令牌';
      return;
    }
    starting.value = true;
    phase.value = 'connecting';
    message.value = '';
    frames.value = 0;
    bytes.value = 0;
    queuedBytes = 0;
    tail = Promise.resolve();
    baseText = text.value;
    segments.clear();
    const session = ++generation;
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('连接或 ASR 启动超时')), 15000);
        const ready = () => {
          clearTimeout(timeout);
          resolve();
        };
        const failed = (reason: string) => {
          clearTimeout(timeout);
          reject(new Error(reason));
          if (session === generation) abort(reason);
        };
        const task = uni.connectSocket({
          url: appConfig.voicePocUrl,
          header: { Authorization: `Bearer ${appConfig.voicePocToken}` },
          complete: () => undefined,
        });
        socket = task;
        task.onError(() => failed('语音连接异常，已保留文字草稿'));
        task.onClose(() => {
          clearTimeout(timeout);
          reject(new Error('连接已关闭'));
          if (session === generation && phase.value !== 'idle') {
            abort('连接提前关闭，已保留文字草稿');
          }
        });
        task.onMessage(({ data }) => {
          if (session !== generation) return;
          try {
            const event = JSON.parse(String(data)) as ServerEvent;
            if (event.type === 'ready') ready();
            if (event.type === 'error') failed(event.message);
            if (event.type === 'transcript') {
              // 中间结果和最终结果使用相同句子 ID，覆盖修正而非重复追加。
              segments.set(event.segmentId, event.text);
              text.value = baseText + [...segments.values()].join('');
              saveDraft();
            }
            if (event.type === 'finished') {
              clearTimeout(finishTimer);
              phase.value = 'idle';
              message.value = '识别完成，可编辑文字或继续追加录音';
              saveDraft();
              task.close({});
              socket = undefined;
            }
          } catch {
            failed('语音服务响应异常');
          }
        });
      });
      if (session !== generation) return;
      await recorder.start(
        (frame) => {
          if (session !== generation) return;
          if (queuedBytes + frame.byteLength > 160000) {
            abort('待发送音频超过 5 秒，已停止录音并保留文字');
            return;
          }
          queuedBytes += frame.byteLength;
          frames.value++;
          bytes.value += frame.byteLength;
          // 串行等待 send 回调，finish 一定排在所有已采集帧之后。
          tail = tail
            .then(() => send(frame, session))
            .then(() => {
              if (session === generation) queuedBytes -= frame.byteLength;
            })
            .catch(() => {
              if (session === generation) abort('音频发送失败，已保留文字草稿');
            });
        },
        () => session === generation,
        (reason) => abort(reason),
      );
      if (session !== generation) {
        recorder.stop();
        return;
      }
      phase.value = 'recording';
    } catch (error) {
      if (session === generation) abort(error instanceof Error ? error.message : '录音启动失败');
    } finally {
      starting.value = false;
    }
  }

  async function stop(): Promise<void> {
    if (phase.value !== 'recording') return;
    phase.value = 'finishing';
    const session = generation;
    recorder.stop();
    await tail;
    if (session !== generation) return;
    try {
      await send('{"type":"finish"}', session);
      finishTimer = setTimeout(() => {
        if (session === generation) abort('等待最终识别超时，已保留文字草稿');
      }, 15000);
    } catch {
      if (session === generation) abort('结束识别失败，已保留文字草稿');
    }
  }

  function interrupt(): void {
    if (phase.value !== 'idle') abort('录音已中断，已保留文字；恢复后可继续追加录音');
    else saveDraft();
  }

  return {
    text,
    message,
    phase,
    busy,
    frames,
    bytes,
    start,
    stop,
    interrupt,
    saveDraft,
    restoreDraft,
  };
}
