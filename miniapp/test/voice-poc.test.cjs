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

function businessVoice(storage = new Map(), changes = {}, simulator = false) {
  const { reactive } = require('vue');
  const user = reactive({
    isLoggedIn: true,
    profile: { membershipId: 'member', sessionRef: 'session', contextVersion: '2' },
    ops: ['memo.create', 'inspection.create'],
    canDraft(code) {
      return this.can(code);
    },
    can(code) {
      return this.ops.includes(code);
    },
    grant: 'grant',
    account: 'user',
    get partition() {
      return [
        this.tenantId,
        this.account,
        this.profile.membershipId,
        this.currentRole,
        this.grant,
        this.currentStoreId,
      ].join(':');
    },
    draftScope: 'scope',
    tenantId: 'tenant',
    currentStoreId: 'store',

    currentRole: 'custom',
    accessToken: async () => 'access-only',
    ...changes,
  });
  const connections = [];
  const callbacks = {};
  const uni = {
    getStorageSync: (key) => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: (key) => storage.delete(key),
    onAppHide: (fn) => (callbacks.hide = fn),
    offAppHide: (fn) => {
      if (callbacks.hide === fn) delete callbacks.hide;
    },
    connectSocket: (options) => {
      const task = {
        options,
        sent: [],
        onOpen: (fn) => (task.opened = fn),
        onError: (fn) => (task.error = fn),
        onClose: (fn) => (task.closed = fn),
        onMessage: (fn) => (task.message = fn),
        receive: (event) => task.message({ data: JSON.stringify(event) }),
        close: () => {
          task.stopped = true;
        },
        send: ({ data, success }) => {
          task.sent.push(data);
          success();
        },
      };
      connections.push(task);
      return task;
    },
  };
  const recorder = {
    installRecordingCleanup: () => {},
    setRecordingInterruptListener: (fn) => {
      callbacks.interrupt = fn;
      return () => {
        if (callbacks.interrupt === fn) delete callbacks.interrupt;
      };
    },
    PcmRecorder: class {
      isSimulator = simulator;
      async start(frame) {
        callbacks.starts = (callbacks.starts ?? 0) + 1;
        callbacks.frame = frame;
      }
      stop() {
        callbacks.stopped = true;
      }
    },
  };
  const core = load('src/features/voice/use-voice-input.ts', { './pcm-recorder': recorder }, uni);
  const { useStoreVoice } = load(
    'src/features/voice/use-store-voice.ts',
    {
      '@/config': {
        appConfig: { voiceUrl: 'wss://biz/api/v1/voice/stream', voicePocToken: 'not-used' },
      },
      '@/stores': { useUserStore: () => user },
      './pcm-recorder': recorder,
      './use-voice-input': core,
    },
    uni,
  );
  function open(stream = 'A') {
    const voice = reactive(useStoreVoice(stream));
    voice.show();
    return voice;
  }
  async function begin(voice) {
    const opening = voice.start();
    await tick();
    const task = connections.at(-1);
    task.receive({ type: 'ready' });
    await opening;
    assert.equal(voice.phase, 'recording');
    return task;
  }
  return { user, open, begin, connections, callbacks, uni };
}

test('正式连接复用会话令牌，工作流 B 按当前创建权限，握手不传租户或 POC 凭证', async () => {
  const s = businessVoice();
  const voice = s.open('B');
  const task = await s.begin(voice);
  assert.equal(task.options.url, 'wss://biz/api/v1/voice/stream');
  assert.deepEqual(
    { ...task.options.header },
    {
      Authorization: 'Bearer access-only',
      'X-Store-Id': 'store',
      'X-Workstream': 'B',
      'X-Operation': 'inspection.create',
      'X-Session-Ref': 'session',
      'X-Context-Version': '2',
    },
  );
  s.callbacks.frame(new ArrayBuffer(8));
  await voice.stop();
  assert.equal(task.sent[0].byteLength, 8);
  assert.equal(task.sent[1], '{"type":"finish"}');
  task.receive({ type: 'finished' });
  voice.dispose();
  assert.equal(s.callbacks.hide, undefined);
  assert.equal(s.callbacks.interrupt, undefined);
  for (const change of [{ ops: ['memo.create'] }, { ops: [] }, { isLoggedIn: false }]) {
    assert.throws(() => businessVoice(undefined, change).open('B'), /权限/);
  }
});

for (const action of ['interrupt', 'hide']) {
  test('中断保存最新修订和已选图，恢复后手动追加 · ' + action, async () => {
    const storage = new Map();
    const s = businessVoice(storage);
    const voice = s.open();
    voice.imagePaths = ['wxfile://usr/a.png'];
    const task = await s.begin(voice);
    const preview = { type: 'transcript', segmentId: '0', text: '进火', final: false };
    task.receive(preview);
    task.receive({ ...preview, text: '进货' });
    s.callbacks.frame(new ArrayBuffer(6));
    s.callbacks[action]();
    assert.equal(task.stopped, true);
    assert.equal(s.callbacks.stopped, true);
    task.receive({ ...preview, text: '迟到' });
    const saved = storage.get('sc_voice:tenant:user:member:custom:grant:store:A:memo.create');
    assert.deepEqual(Object.keys(saved).sort(), [
      'imagePaths',
      'operation',
      'savedAt',
      'text',
      'version',
    ]);
    assert.equal(saved.operation, 'memo.create');
    assert.equal(saved.version, '2');
    assert.equal(saved.text, '进货');
    assert.deepEqual([...saved.imagePaths], ['wxfile://usr/a.png']);
    voice.hide();
    voice.show();
    assert.equal(voice.pendingDraft, '进货');
    await voice.start();
    assert.equal(s.connections.length, 1);
    voice.restoreDraft();
    assert.equal(voice.text, '进货');
    assert.equal(voice.imagePaths[0], 'wxfile://usr/a.png');
    voice.text = '已进货';
    const next = await s.begin(voice);
    next.receive({ ...preview, text: '牛奶', final: true });
    assert.equal(voice.text, '已进货牛奶');
    voice.dispose();
    assert.equal(
      storage.get('sc_voice:tenant:user:member:custom:grant:store:A:memo.create').text,
      '已进货牛奶',
    );
  });
}

test('草稿按账号、租户、门店、轨道分区，跨重新登录恢复纯图片，丢弃只删本草稿', async () => {
  const storage = new Map();
  const first = businessVoice(storage).open();
  first.imagePaths = ['wxfile://usr/one.jpg'];
  first.saveDraft();
  first.imagePaths[0] = 'wxfile://usr/two.jpg';
  first.dispose();
  for (const change of [
    { tenantId: 'next' },
    { currentStoreId: 'next' },
    { currentRole: 'another' },
    { account: 'another' },
    { grant: 'another' },
    { profile: { membershipId: 'other' } },
  ]) {
    const other = businessVoice(storage, change).open();
    assert.equal(other.hasPendingDraft, false);
    other.dispose();
  }
  const other = businessVoice(storage).open('B');
  assert.equal(other.hasPendingDraft, false);
  other.text = '另一条';
  other.dispose();
  const same = businessVoice(storage, { draftScope: 'new' }).open();
  assert.equal(same.hasPendingDraft, true);
  assert.equal(same.pendingImages[0], 'wxfile://usr/two.jpg');
  same.discardDraft();
  assert.equal(storage.size, 1);
  assert.equal(
    storage.get('sc_voice:tenant:user:member:custom:grant:store:B:inspection.create').text,
    '另一条',
  );
  same.dispose();
});

test('等待刷新凭证时切后台或切换身份，迟到结果不会开麦或建连', async () => {
  for (const event of ['hide', 'switch']) {
    let resolve;
    const s = businessVoice(undefined, {
      accessToken: () => new Promise((done) => (resolve = done)),
    });
    const voice = s.open();
    const starting = voice.start();
    assert.equal(voice.phase, 'connecting');
    if (event === 'hide') s.callbacks.hide();
    else s.user.draftScope = 'another';
    resolve('old');
    await starting;
    assert.equal(voice.phase, 'idle');
    assert.equal(s.connections.length, 0);
    voice.dispose();
  }
});

test('录音期间身份或管辖失效，关闭并保留旧分区，迟到回调不能读取或删除草稿', async () => {
  for (const revoke of [
    (user) => (user.tenantId = 'next'),
    (user) => (user.ops = []),
    (user) => (user.currentRole = 'another'),
    (user) => (user.isLoggedIn = false),
  ]) {
    const storage = new Map();
    const s = businessVoice(storage);
    const voice = s.open('B');
    const task = await s.begin(voice);
    task.receive({ type: 'transcript', segmentId: '0', text: '旧门店', final: false });
    revoke(s.user);
    assert.equal(voice.invalidated, true);
    assert.equal(task.stopped, true);
    assert.equal(voice.text, '');
    assert.equal(voice.pendingDraft, '');
    task.receive({ type: 'transcript', segmentId: '0', text: '迟到', final: true });
    voice.saveDraft();
    voice.checkDraft();
    voice.restoreDraft();
    voice.discardDraft();
    voice.dispose();
    assert.equal(voice.text, '');
    assert.equal(
      storage.get('sc_voice:tenant:user:member:custom:grant:store:B:inspection.create').text,
      '旧门店',
    );
    assert.equal(storage.size, 1);
  }
});

test('握手失败时保留原文，提示可手动输入，迟到的关闭和 ready 不启动录音', async () => {
  const s = businessVoice();
  const voice = s.open();
  voice.text = '原有内容';
  const starting = voice.start();
  await tick();
  const task = s.connections[0];
  task.error();
  task.closed();
  task.receive({ type: 'ready' });
  await starting;
  assert.equal(voice.phase, 'idle');
  assert.match(voice.message, /无法连接语音服务.*手动输入/);
  assert.equal(voice.text, '原有内容');
  assert.equal(s.callbacks.frame, undefined);
  assert.equal(task.stopped, true);
  const retry = await s.begin(voice);
  retry.closed();
  assert.match(voice.message, /连接中断.*补录/);
  assert.equal(voice.text, '原有内容');
  voice.dispose();
});

test('存储失败保留原文和图片，网络错误关闭连接且不重传 PCM', async () => {
  const s = businessVoice();
  const voice = s.open();
  s.uni.setStorageSync = () => {
    throw Error('quota');
  };
  const task = await s.begin(voice);
  task.receive({ type: 'transcript', segmentId: '0', text: '核对', final: false });
  voice.imagePaths = ['wxfile://usr/a.png'];
  task.error();
  s.callbacks.hide();
  voice.show();
  assert.match(voice.message, /保存失败/);
  assert.equal(voice.text, '核对');
  assert.equal(voice.imagePaths.length, 1);
  assert.equal(task.stopped, true);
  assert.equal(s.connections.length, 1);
  voice.dispose();
});

test('连接过程中切后台，设备迟到的 open 仍会关闭，不能再开始录音', async () => {
  const s = businessVoice();
  const voice = s.open();
  const starting = voice.start();
  await tick();
  const task = s.connections[0];
  s.callbacks.hide();
  await starting;
  assert.equal(task.stopped, true);
  task.stopped = false;
  task.opened();
  task.receive({ type: 'ready' });
  await tick();
  assert.equal(task.stopped, true);
  assert.equal(s.callbacks.frame, undefined);
  assert.equal(voice.busy, false);
  voice.dispose();
});

test('模拟器启动后无音频，在同一连接重启一次并在停止前实时发送', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = businessVoice(undefined, {}, true);
  const voice = s.open();
  const task = await s.begin(voice);
  t.mock.timers.tick(2500);
  await tick();
  assert.equal(s.callbacks.starts, 2);
  assert.equal(s.connections.length, 1);
  assert.match(voice.message, /重说/);
  s.callbacks.frame(new Int16Array([1200]).buffer);
  await tick();
  assert.equal(task.sent[0].byteLength, 2);
  assert.match(voice.message, /正在发送音频/);
  t.mock.timers.tick(6000);
  assert.equal(voice.phase, 'recording');
  assert.equal(s.callbacks.starts, 2);
  await voice.stop();
  assert.equal(task.sent[1], '{"type":"finish"}');
  task.receive({ type: 'finished' });
  voice.dispose();
});

test('模拟器再次无帧时明确失败，用户停止和离页都取消重试', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = businessVoice(undefined, {}, true);
  const voice = s.open();
  await s.begin(voice);
  t.mock.timers.tick(2500);
  await tick();
  t.mock.timers.tick(5000);
  assert.equal(voice.phase, 'idle');
  assert.match(voice.message, /未采集到音频/);
  const task = await s.begin(voice);
  await voice.stop();
  task.receive({ type: 'finished' });
  t.mock.timers.tick(8000);
  assert.equal(s.callbacks.starts, 3);
  await s.begin(voice);
  voice.hide();
  t.mock.timers.tick(8000);
  assert.equal(s.callbacks.starts, 4);
  voice.dispose();
});

test('没有音频、静音和有声无文字分别提示，追加失败保留原文', async () => {
  const s = businessVoice();
  const voice = s.open();
  voice.text = '旧文字';
  for (const [frame, hint] of [
    [null, /未采集到音频/],
    [0, /声音太小/],
    [2000, /未识别到文字/],
  ]) {
    const task = await s.begin(voice);
    if (frame !== null) s.callbacks.frame(new Int16Array([frame]).buffer);
    await voice.stop();
    task.receive({ type: 'finished' });
    assert.match(voice.message, hint);
    assert.equal(voice.text, '旧文字');
  }
  voice.dispose();
});
