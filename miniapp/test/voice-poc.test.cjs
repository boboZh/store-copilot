const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

// 使用真实 Vue 响应式和项目源码，只替换微信/插件等设备边界。
function load(relative, dependencies, uni) {
  const source = fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, {
    exports,
    uni,
    wx: uni,
    console,
    Date,
    setTimeout,
    clearTimeout,
    ArrayBuffer,
    DataView,
    Int16Array,
    require: (name) => (Object.hasOwn(dependencies, name) ? dependencies[name] : require(name)),
  });
  return exports;
}

function session(recorderModule, storage = new Map()) {
  const listeners = {};
  const sends = [];
  let permissionDone;
  let onCleanupError;
  let onFrame;
  let stops = 0;
  const uni = {
    setStorageSync: (key, value) => storage.set(key, value),
    getStorageSync: (key) => storage.get(key),
    removeStorageSync: (key) => storage.delete(key),
    connectSocket: () => ({
      onError: (fn) => {
        listeners.error = fn;
      },
      onClose: (fn) => {
        listeners.close = fn;
      },
      onMessage: (fn) => {
        listeners.message = fn;
      },
      close: () => {},
      send: (options) => sends.push(options),
    }),
  };
  class Recorder {
    start(callback) {
      onFrame = callback;
      return new Promise((r) => {
        permissionDone = r;
      });
    }
    stop() {
      stops++;
    }
  }
  const voiceInput = load(
    'src/features/voice/use-voice-input.ts',
    {
      './pcm-recorder': recorderModule ?? {
        PcmRecorder: Recorder,
        installRecordingCleanup: (callback) => {
          onCleanupError = callback;
        },
      },
    },
    uni,
  );
  const { useVoicePoc } = load(
    'src/features/voice/use-voice-poc.ts',
    {
      '@/config': { appConfig: { voicePocUrl: 'ws://test', voicePocToken: 'test' } },
      '@/stores': {
        useUserStore: () => ({
          profile: null,
          draftScope: 'user1',
          tenantId: 't',
          currentStoreId: 's',
        }),
      },
      './use-voice-input': voiceInput,
    },
    uni,
  );
  const state = useVoicePoc();
  state.checkDraft();
  return {
    state,
    sends,
    listeners,
    frame: (data) => onFrame(data),
    permission: () => permissionDone(),
    cleanupError: (message) => onCleanupError(message),
    event: (data) => listeners.message({ data: JSON.stringify(data) }),
    stops: () => stops,
  };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('live revisions and latency metrics exclude leading silence and reset on restart', async (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const s = session();
  const opening = s.state.start();
  s.event({ type: 'ready' });
  await tick();
  s.permission();
  await opening;
  s.frame(new ArrayBuffer(3200));
  now += 100;
  const pcm = new ArrayBuffer(3200);
  new DataView(pcm).setInt16(0, -512, true);
  s.frame(pcm);
  assert.equal(s.state.queuedMs.value, 200);
  await tick();
  s.sends[0].success();
  await tick();
  assert.equal(s.state.queuedMs.value, 100);
  s.sends[1].success();
  await tick();
  assert.equal(s.state.queuedMs.value, 0);
  assert.equal(s.state.peakQueuedMs.value, 200);
  const preview = { type: 'transcript', segmentId: '1', final: false };
  now += 350;
  s.event({ ...preview, text: '牛' });
  assert.equal(s.state.text.value, '牛');
  assert.equal(s.state.firstTextMs.value, 350);
  now += 50;
  s.event({ ...preview, text: '牛' });
  now += 150;
  s.event({ ...preview, text: '牛奶' });
  assert.equal(s.state.text.value, '牛奶');
  assert.equal(s.state.previewIntervalMs.value, 200);
  const stopping = s.state.stop();
  await tick();
  s.sends[2].success();
  await stopping;
  now += 400;
  s.event({ ...preview, text: '牛奶。', final: true });
  s.event({ type: 'finished' });
  assert.equal(s.state.finishMs.value, 400);
  const next = s.state.start();
  assert.equal(s.state.firstTextMs.value, undefined);
  assert.equal(s.state.previewIntervalMs.value, undefined);
  assert.equal(s.state.finishMs.value, undefined);
  assert.equal(s.state.peakQueuedMs.value, 0);
  s.state.interrupt();
  await next;
});

test('finish follows every send callback; revisions replace earlier text', async () => {
  const s = session();
  const opening = s.state.start();
  s.event({ type: 'ready' });
  await tick();
  s.permission();
  await opening;
  s.frame(new ArrayBuffer(4));
  s.frame(new ArrayBuffer(2));
  const stopping = s.state.stop();
  await tick();
  assert.equal(s.sends.length, 1);
  s.sends[0].success();
  await tick();
  assert.equal(s.sends.length, 2);
  s.sends[1].success();
  await tick();
  assert.equal(s.sends[2].data, '{"type":"finish"}');
  s.sends[2].success();
  await stopping;
  s.event({ type: 'transcript', segmentId: '0', text: '牛', final: false });
  s.event({ type: 'transcript', segmentId: '0', text: '牛奶', final: true });
  assert.equal(s.state.text.value, '牛奶');
  s.event({ type: 'finished' });
  assert.equal(s.state.busy.value, false);
});

test('interruption while starting rejects stale recording and allows another session', async () => {
  const s = session();
  const opening = s.state.start();
  s.event({ type: 'ready' });
  await tick();
  s.state.interrupt();
  s.permission();
  await opening;
  assert.equal(s.state.phase.value, 'idle');
  assert.equal(s.state.busy.value, false);
  assert.equal(s.stops(), 1);
});

for (const stage of ['permission', 'start']) {
  test(`interruption during ${stage} unlocks without plugin callbacks and permits retry`, async () => {
    const permissions = [];
    const starts = [];
    let stops = 0;
    const { PcmRecorder } = load(
      'src/features/voice/pcm-recorder.ts',
      {
        'recorder-core': { SampleData: assert.fail },
        'recorder-core/src/app-support/app': {
          RequestPermission: (ok, fail) => permissions.push({ ok, fail }),
          Start: (settings, ok, fail) => starts.push({ settings, ok, fail }),
          // 模拟真实插件：Stop 后不再调用旧操作的成功或失败回调。
          Stop: () => stops++,
        },
        '@/uni_modules/Recorder-UniCore/app-uni-support.js': {},
        'recorder-core/src/app-support/app-miniProgram-wx-support.js': {},
      },
      {},
    );
    const s = session({ PcmRecorder, installRecordingCleanup: () => {} });
    let completed = false;
    const opening = s.state.start().then(() => {
      completed = true;
    });
    s.event({ type: 'ready' });
    await tick();
    if (stage === 'start') {
      permissions[0].ok();
      await tick();
    }
    s.state.interrupt();
    await tick();
    assert.equal(completed, true, 'interruption must settle start without plugin callbacks');
    await opening;
    assert.equal(s.state.phase.value, 'idle');
    assert.equal(s.state.busy.value, false);
    assert.ok(stops > 0);

    const retry = s.state.start();
    s.event({ type: 'ready' });
    await tick();
    const stale = stage === 'permission' ? permissions[0] : starts[0];
    stale.ok();
    stale.fail('late failure');
    await tick();
    assert.equal(s.state.phase.value, 'connecting');
    assert.equal(s.state.busy.value, true);
    permissions[1].ok();
    await tick();
    starts.at(-1).ok();
    await retry;
    assert.equal(s.state.phase.value, 'recording');
    if (stage === 'start') {
      // 旧采集回调不能重采样或发送数据到新会话。
      starts[0].settings.onProcess([], 0, 0, 48000, 0);
      assert.equal(s.state.frames.value, 0);
    }
    s.state.interrupt();
    assert.equal(s.state.busy.value, false);
  });
}

test('PCM adapter preserves resampling state, LE bytes and clears consumed buffers', async () => {
  let settings;
  let previous;
  const chunk = { sampleRate: 16000, data: new Int16Array([0x1234, -2]) };
  const uni = {};
  const { PcmRecorder } = load(
    'src/features/voice/pcm-recorder.ts',
    {
      'recorder-core': {
        SampleData: (_b, _s, rate, last) => {
          assert.equal(rate, 16000);
          previous = last;
          return chunk;
        },
      },
      'recorder-core/src/app-support/app': {
        RequestPermission: (ok) => ok(),
        Start: (config, ok) => {
          settings = config;
          ok();
        },
        Stop: () => {},
      },
      '@/uni_modules/Recorder-UniCore/app-uni-support.js': {},
      'recorder-core/src/app-support/app-miniProgram-wx-support.js': {},
    },
    uni,
  );
  const frames = [];
  const recorder = new PcmRecorder();
  await recorder.start(
    (frame) => frames.push(frame),
    () => true,
    assert.fail,
  );
  const buffers = [new Int16Array(10), new Int16Array(10)];
  settings.onProcess(buffers, 0, 0, 48000, 1);
  assert.equal(previous, undefined);
  assert.equal(buffers[0], null);
  settings.onProcess(buffers, 0, 0, 48000, 1);
  assert.equal(previous, chunk);
  assert.deepEqual([...new Uint8Array(frames[0])], [0x34, 0x12, 0xfe, 0xff]);
});

async function record(s) {
  const opening = s.state.start();
  s.event({ type: 'ready' });
  await tick();
  s.permission();
  await opening;
}

test('failed startup clears the pending backup without claiming a switch', async () => {
  const s = session();
  const opening = s.state.start();
  s.event({ type: 'fallback', gap: false });
  assert.equal(s.state.switchingBackup.value, true);
  assert.equal(s.state.usingBackup.value, false);
  s.event({ type: 'error', message: '语音识别未启动，主备模型均响应超时。请重试' });
  await opening;
  assert.equal(s.state.phase.value, 'idle');
  assert.equal(s.state.switchingBackup.value, false);
  assert.equal(s.state.usingBackup.value, false);
  assert.match(s.state.message.value, /均响应超时/);
  assert.equal(s.state.frames.value, 0);

  const retry = s.state.start();
  s.event({ type: 'fallback', gap: false });
  s.event({ type: 'ready' });
  await tick();
  s.permission();
  await retry;
  assert.equal(s.state.switchingBackup.value, false);
  assert.equal(s.state.usingBackup.value, true);
  s.state.interrupt();
});

test('switch preserves confirmed text, replaces only interim text and saves on interruption', async () => {
  const storage = new Map();
  const s = session(undefined, storage);
  await record(s);
  s.event({ type: 'transcript', segmentId: '1', text: '今日', final: true });
  s.event({ type: 'transcript', segmentId: '2', text: '进火', final: false });
  s.event({ type: 'fallback', gap: false });
  assert.equal(s.state.text.value, '今日进火');
  s.event({ type: 'transcript', segmentId: 'backup-1', text: '进货', final: false });
  s.state.interrupt();
  assert.equal(s.state.text.value, '今日进货');
  assert.equal(s.state.usingBackup.value, true);
  const draft = storage.get('sc_voice_poc:user1:t:s');
  assert.deepEqual(Object.keys(draft).sort(), ['savedAt', 'text']);
  assert.equal(draft.text, '今日进货');

  const reopened = session(undefined, storage);
  reopened.state.interrupt();
  assert.equal(reopened.state.pendingDraft.value, '今日进货');
  assert.equal(storage.get('sc_voice_poc:user1:t:s').text, '今日进货');
  reopened.state.restoreDraft();
  assert.equal(reopened.state.text.value, '今日进货');
  reopened.state.text.value = '明日进货';
  await record(reopened);
  reopened.event({ type: 'transcript', segmentId: '1', text: '牛奶', final: true });
  assert.equal(reopened.state.text.value, '明日进货牛奶');
  reopened.state.interrupt();
});

test('fallback gap keeps visible partial text and displays a warning', async () => {
  const s = session();
  await record(s);
  s.event({ type: 'transcript', segmentId: '1', text: '苹果', final: false });
  s.event({ type: 'fallback', gap: true });
  s.event({ type: 'transcript', segmentId: 'backup-1', text: '牛奶', final: true });
  assert.equal(s.state.text.value, '苹果牛奶');
  assert.ok(s.state.warning.value);
  s.state.interrupt();
});

test('normal append after a fallback gap clears the warning and preserves text', async () => {
  const s = session();
  await record(s);
  s.event({ type: 'fallback', gap: true });
  s.event({ type: 'transcript', segmentId: '1', text: '苹果', final: true });
  const stopping = s.state.stop();
  await tick();
  s.sends[0].success();
  await stopping;
  s.event({ type: 'finished' });
  assert.match(s.state.warning.value, /超出补发范围/);

  await record(s);
  assert.equal(s.state.warning.value, '');
  assert.equal(s.state.usingBackup.value, false);
  s.event({ type: 'transcript', segmentId: '1', text: '牛奶', final: true });
  assert.equal(s.state.text.value, '苹果牛奶');
  s.state.interrupt();
});

test('cleanup warning survives a new recording and coexists with a fallback gap', async () => {
  const s = session();
  await record(s);
  s.state.interrupt();
  s.cleanupError('临时录音删除失败');
  await record(s);
  assert.equal(s.state.warning.value, '临时录音删除失败');
  s.event({ type: 'fallback', gap: true });
  assert.match(s.state.warning.value, /超出补发范围/);
  assert.match(s.state.warning.value, /临时录音删除失败/);
  s.state.interrupt();
  await record(s);
  assert.equal(s.state.warning.value, '临时录音删除失败');
  s.state.interrupt();
});

test('late cleanup failure during a new recording preserves its gap warning', async () => {
  const s = session();
  await record(s);
  s.state.interrupt();
  await record(s);
  s.event({ type: 'fallback', gap: true });
  s.cleanupError('临时录音删除失败');
  assert.match(s.state.warning.value, /超出补发范围/);
  assert.match(s.state.warning.value, /临时录音删除失败/);
  s.state.interrupt();
});

test('cancel while connecting settles immediately and old socket callbacks are ignored', async () => {
  const s = session();
  const opening = s.state.start();
  const old = { ...s.listeners };
  s.state.interrupt();
  await opening;
  await record(s);
  old.message({ data: JSON.stringify({ type: 'finished' }) });
  old.close();
  old.error();
  assert.equal(s.state.phase.value, 'recording');
  s.state.interrupt();
});

test('recorder deletes permission and recording files even after interruption', () => {
  const handlers = {};
  const deleted = [];
  const manager = {
    onInterruptionBegin: (cb) => (handlers.interrupt = cb),
    onError: (cb) => (handlers.error = cb),
    onStop: (cb) => (handlers.stop = cb),
  };
  const recorder = load(
    'src/features/voice/pcm-recorder.ts',
    {
      'recorder-core': {},
      'recorder-core/src/app-support/app': {},
      '@/uni_modules/Recorder-UniCore/app-uni-support.js': {},
      'recorder-core/src/app-support/app-miniProgram-wx-support.js': {},
    },
    {
      getRecorderManager: () => manager,
      getFileSystemManager: () => ({ unlink: ({ filePath }) => deleted.push(filePath) }),
    },
  );
  let interrupted = 0;
  recorder.installRecordingCleanup(assert.fail);
  recorder.setRecordingInterruptListener(() => interrupted++);
  handlers.stop({ tempFilePath: 'probe' });
  handlers.interrupt();
  handlers.stop({ tempFilePath: 'recording' });
  assert.deepEqual(deleted, ['probe', 'recording']);
  assert.equal(interrupted, 1);
});

test('real recorder-core resamples 59 seconds of simulated WeChat frames without drift', async () => {
  let settings;
  const { PcmRecorder } = load(
    'src/features/voice/pcm-recorder.ts',
    {
      'recorder-core': require('recorder-core'),
      'recorder-core/src/app-support/app': {
        RequestPermission: (ok) => ok(),
        Start: (config, ok) => {
          settings = config;
          ok();
        },
        Stop: () => {},
      },
      '@/uni_modules/Recorder-UniCore/app-uni-support.js': {},
      'recorder-core/src/app-support/app-miniProgram-wx-support.js': {},
    },
    {},
  );
  const recorder = new PcmRecorder();
  let samples = 0;
  await recorder.start(
    (frame) => {
      samples += frame.byteLength / 2;
    },
    () => true,
    assert.fail,
  );
  const buffers = [];
  for (let i = 0; i < 1400; i++) {
    buffers.push(new Int16Array(2048).fill(1000));
    settings.onProcess(buffers, 0, 0, 48000, i);
  }
  recorder.stop();
  assert.ok(Math.abs(samples - (1400 * 2048) / 3) <= 1);
  assert.equal(buffers.filter(Boolean).length, 1);
});
