import Recorder from 'recorder-core';
import RecordApp from 'recorder-core/src/app-support/app';
import '@/uni_modules/Recorder-UniCore/app-uni-support.js';
import 'recorder-core/src/app-support/app-miniProgram-wx-support.js';

// 只约束本项目使用到的插件 API，避免 any 扩散到会话和页面。
interface SampleChunk {
  data: Int16Array;
  sampleRate: number;
}
const sampler = Recorder as {
  SampleData: (
    buffers: (Int16Array | null)[],
    sourceRate: number,
    targetRate: number,
    previous?: SampleChunk,
  ) => SampleChunk;
};
const app = RecordApp as {
  RequestPermission: (ok: () => void, fail: (message: string) => void) => void;
  Start: (settings: object, ok: () => void, fail: (message: string) => void) => void;
  Stop: (ok: null, fail: (message: string) => void) => void;
};

// 必须在 RequestPermission 前安装；权限探测也会创建原生临时录音。
let cleanupInstalled = false;
let cleanupErrorListener: (message: string) => void;
let interruptListener: (() => void) | undefined;
export function setRecordingInterruptListener(listener?: () => void) {
  interruptListener = listener;
  return () => {
    if (interruptListener === listener) interruptListener = undefined;
  };
}
export function installRecordingCleanup(onError: (message: string) => void): void {
  cleanupErrorListener = onError;
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  const manager = wx.getRecorderManager();
  manager.onInterruptionBegin(() => interruptListener?.());
  manager.onError(() => interruptListener?.());
  manager.onStop(({ tempFilePath }) => {
    if (!tempFilePath) return;
    const report = () => cleanupErrorListener('临时录音删除失败，请检查真机沙箱');
    try {
      wx.getFileSystemManager().unlink({ filePath: tempFilePath, fail: report });
    } catch {
      report();
    }
  });
}

export class PcmRecorder {
  get isSimulator() {
    return wx.getDeviceInfo?.().platform === 'devtools';
  }

  private chunk?: SampleChunk;
  private clearIndex = 0;
  private generation = 0;
  private cancelStart?: () => void;

  private waitForStart(
    register: (ok: () => void, fail: (message: string) => void) => void,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        if (this.cancelStart === cancel) this.cancelStart = undefined;
        if (error) reject(error);
        else resolve();
      };
      const cancel = () => finish(new Error('录音启动已取消'));
      this.cancelStart = cancel;
      try {
        register(
          () => finish(),
          (message) => finish(new Error(message)),
        );
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async start(
    onFrame: (frame: ArrayBuffer) => void,
    isActive: () => boolean,
    onFailure: (reason: string) => void,
  ): Promise<void> {
    const session = ++this.generation;
    this.chunk = undefined;
    this.clearIndex = 0;
    await this.waitForStart((ok, fail) => app.RequestPermission(ok, fail));
    if (session !== this.generation) return;
    if (!isActive()) {
      this.stop();
      return;
    }
    await this.waitForStart((resolve, reject) => {
      app.Start(
        {
          // 不生成完整音频文件，不启用 MP3 编码器。
          type: 'unknown',
          sampleRate: 16000,
          onProcess: (
            buffers: (Int16Array | null)[],
            _power: number,
            _duration: number,
            sampleRate: number,
            newBufferIndex: number,
          ) => {
            if (session !== this.generation || !isActive()) return;
            this.chunk = sampler.SampleData(buffers, sampleRate, 16000, this.chunk);
            if (this.chunk.sampleRate !== 16000) {
              onFailure('采样率不是 16kHz');
              return;
            }
            const pcm = this.chunk.data;
            // 显式写成 LE，且只发送当前视图的数据，避免 buffer 视图偏移问题。
            const frame = new ArrayBuffer(pcm.length * 2);
            const view = new DataView(frame);
            for (let i = 0; i < pcm.length; i++) view.setInt16(i * 2, pcm[i], true);
            if (frame.byteLength) onFrame(frame);
            // SampleData 先消费，再释放旧缓冲，保留本次块供插件内部处理。
            for (let i = this.clearIndex; i < newBufferIndex; i++) buffers[i] = null;
            this.clearIndex = newBufferIndex;
          },
        },
        resolve,
        reject,
      );
    });
  }

  stop(): void {
    this.generation++;
    // 插件 Stop 会丢弃旧授权/启动回调，必须由适配层主动结束等待。
    this.cancelStart?.();
    // null 表示仅释放资源；unknown + 清理缓冲时不能请求最终编码文件。
    app.Stop(null, () => undefined);
    this.chunk = undefined;
  }
}
