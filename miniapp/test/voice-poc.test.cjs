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
    setTimeout,
    clearTimeout,
    ArrayBuffer,
    DataView,
    Int16Array,
    require: (name) => (Object.hasOwn(dependencies, name) ? dependencies[name] : require(name)),
  });
  return exports;
}

function session(recorderModule) {
  const listeners = {};
  const sends = [];
  let permissionDone;
  let onFrame;
  let stops = 0;
  const uni = {
    setStorageSync: () => {},
    getStorageSync: () => null,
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
  const { useVoicePoc } = load(
    'src/features/voice/use-voice-poc.ts',
    {
      '@/config': { appConfig: { voicePocUrl: 'ws://test', voicePocToken: 'test' } },
      '@/stores': { useUserStore: () => ({ profile: null, tenantId: '', currentStoreId: '' }) },
      './pcm-recorder': recorderModule ?? {
        PcmRecorder: Recorder,
        installRecordingCleanup: () => {},
      },
    },
    uni,
  );
  const state = useVoicePoc();
  return {
    state,
    sends,
    frame: (data) => onFrame(data),
    permission: () => permissionDone(),
    event: (data) => listeners.message({ data: JSON.stringify(data) }),
    stops: () => stops,
  };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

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
  assert.ok(s.stops() >= 2);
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
