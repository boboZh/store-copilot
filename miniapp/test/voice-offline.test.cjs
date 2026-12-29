const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

function load(name, uni, wx, modules = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../src/', name + '.ts'), 'utf8');
  return execute(source, uni, wx, modules);
}

function execute(source, uni, wx, modules) {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const exports = {};
  new Function('exports', 'require', 'uni', 'wx', outputText)(
    exports,
    (key) => {
      assert.ok(modules[key], 'missing module ' + key);
      return modules[key];
    },
    uni,
    wx,
  );
  return exports;
}

function device() {
  const files = new Map();
  const removed = [];
  const sizes = [];
  const manager = {
    statSync(path) {
      if (!files.has(path)) throw new Error('missing file');
      return { size: files.get(path) };
    },
    getFileInfo({ filePath, success, fail }) {
      if (!files.has(filePath)) return fail();
      success({ size: files.get(filePath) });
    },
    readFile: ({ filePath, success }) => success({ data: new ArrayBuffer(files.get(filePath)) }),
    removeSavedFile({ filePath, success, fail }) {
      removed.push(filePath);
      if (!files.delete(filePath)) return fail({ errMsg: 'no such file' });
      success();
    },
  };
  const wx = { getFileSystemManager: () => manager };
  const uni = {
    getImageInfo: ({ success }) => success({ type: 'JPG', width: 2000, height: 4000 }),
    compressImage({ success, compressedHeight }) {
      const tempFilePath = 'temp-' + compressedHeight;
      files.set(tempFilePath, sizes.shift());
      success({ tempFilePath });
    },
    saveFile({ tempFilePath, success }) {
      const savedFilePath = 'saved-' + tempFilePath;
      files.set(savedFilePath, files.get(tempFilePath));
      files.delete(tempFilePath);
      success({ savedFilePath });
    },
  };
  const images = load('features/voice/images', uni, wx);
  return { uni, wx, files, removed, manager, sizes, images };
}

test('相册和拍照共享九宫格余量，取消不改变草稿', async () => {
  const { uni, images } = device();
  uni.chooseImage = ({ count, sourceType, success }) => {
    assert.equal(count, 1);
    assert.deepEqual(sourceType, ['album', 'camera']);
    success({ tempFilePaths: ['a', 'b'] });
  };
  assert.deepEqual(await images.chooseImages(8), ['a']);
  assert.deepEqual(await images.chooseImages(9), []);
  uni.chooseImage = ({ fail }) => fail({ errMsg: 'chooseImage:fail cancel' });
  assert.deepEqual(await images.chooseImages(0), []);
});

test('按实际大小逐级压缩，恰好 800 KB 只保存压缩后的文件，读取校验大小与类型', async () => {
  const { sizes, images, files } = device();
  sizes.push(819201, 819200);
  const saved = await images.persistImage('original');
  assert.equal(saved, 'saved-temp-1440');
  assert.equal(await images.imageSize(saved), 819200);
  assert.equal((await images.readImage(saved, 819200)).contentType, 'image/jpeg');
  await assert.rejects(images.readImage(saved, 200), /大小/);
  await images.unlinkImage(saved);
  await images.unlinkImage(saved);
  assert.equal(files.has(saved), false);
});

test('清理已保存图片时，文件不存在或缓存目录已空视为成功，权限错误保留待清理状态', async () => {
  const { images, manager } = device();
  let completed = 0;
  function clean(errCode) {
    manager.removeSavedFile = ({ fail }) => fail({ errCode, errMsg: 'removeSavedFile:fail' });
    return images.unlinkImage('saved', () => completed++);
  }
  await clean(1300002);
  await clean(1301100);
  await assert.rejects(clean(1300013), /清理失败/);
  assert.equal(completed, 2);
});

test('只读取视图内的图片字节，非二进制、空文件和超限各自提示', async () => {
  const { images, manager } = device();
  const read = (data, size) => {
    manager.readFile = ({ success }) => success({ data });
    return images.readImage('saved', size);
  };
  const view = new Uint8Array([0, 255, 216, 1]).subarray(1, 3);
  const { bytes } = await read(view, 2);
  assert.ok(bytes instanceof ArrayBuffer);
  assert.deepEqual([...new Uint8Array(bytes)], [255, 216]);
  for (const data of ['ab', { byteLength: 2 }, null]) await assert.rejects(read(data, 2), /读取/);
  await assert.rejects(read(new ArrayBuffer(0), 0), /为空/);
  await assert.rejects(read(new ArrayBuffer(819201), 819201), /800 KB/);
});

test('持续超限、空文件、保存失败均不返回临时路径', async () => {
  const { sizes, images, uni } = device();
  sizes.push(...Array(4).fill(900000), 0, 10);
  uni.saveFile = ({ fail }) => fail();
  await assert.rejects(images.persistImage('big'), /800 KB/);
  await assert.rejects(images.persistImage('empty'), /已损坏/);
  await assert.rejects(images.persistImage('full'), /存储空间/);
});

const id = (i) => '00000000-0000-4000-8000-' + String(i).padStart(12, '0');
const KEY = 'sc_voice_queue_v2';
const { reactive } = require('vue');
const pinia = require('pinia');

function setup(withTransport = false) {
  const d = device();
  const cache = new Map();
  const { uni, wx, files, images } = d;
  const calls = [];
  const uploads = [];
  const user = reactive({
    profile: {
      userId: id(1),
      membershipId: id(21),
      grantId: id(22),
      contextVersion: '1',
      sessionRef: 'ref',
    },
    currentRole: id(23),
    viewEpoch: 0,
    credentialGeneration: 1,
    token: 'test-at',
    get partition() {
      return [
        this.tenantId,
        this.profile.userId,
        this.profile.membershipId,
        this.currentRole,
        this.profile.grantId,
        this.currentStoreId,
      ].join(':');
    },
    inspection: true,
    can(code) {
      return code !== 'inspection.create' || this.inspection;
    },
    canDraft(code) {
      return this.can(code);
    },
    checkView(epoch) {
      if (this.viewEpoch !== epoch) throw new Error('视角已变更');
    },
    tenantId: id(2),
    currentStoreId: id(3),
    draftScope: 'first',
    isLoggedIn: true,

    stores: [{ storeId: id(3) }, { storeId: id(4) }],
    reloadProfile: async () => {},
    checkScope(scope) {
      if (!scope || scope !== this.draftScope) throw new Error('登录已变更');
    },
  });
  const app = reactive({ isConnected: false });
  Object.assign(uni, {
    getStorageInfoSync: () => ({ keys: [...cache.keys()] }),
    getStorageSync: (key) => structuredClone(cache.get(key)),
    setStorageSync: (key, value) => cache.set(key, structuredClone(value)),
    removeStorageSync: (key) => cache.delete(key),
  });
  const { RequestError } = load('types/api', uni, wx);
  const reply = (url, data) => ({ id: id(6), store_id: data.store_id });
  const http = {
    post: async (url, data) => {
      calls.push([url, data]);
      return reply(url, data);
    },
  };
  const api = {
    uploadPrivateImage: async (type, mime, bytes) => {
      uploads.push([type, mime, bytes.byteLength]);
      return [user.tenantId, type, '20261224', id(uploads.length)].join('/');
    },
  };
  const stores = { useUserStore: () => user, useAppStore: () => app };
  const modules = {
    vue: require('vue'),
    pinia,
    '@/stores': stores,
    '@/types/api': { RequestError },
    '@/utils/request': { http },
    '@/api/files': api,
    './images': images,
    '@/api/auth': { validId: (v) => typeof v === 'string' && v.length === 36 },
  };
  if (withTransport) {
    user.accessToken = async () => 'test-at';
    modules['@/api/profile'] = {
      contextHeaders: (p) => ({
        'X-Session-Ref': p.sessionRef,
        'X-Context-Version': p.contextVersion,
      }),
    };
    modules['@/config'] = { appConfig: { apiBaseUrl: 'https://test/api/v1' } };
    modules['@/types/api'] = load('types/api', uni, wx);
    modules['./transport'] = load('utils/transport', uni, wx, modules);
    modules['@/utils/transport'] = modules['./transport'];
    modules['@/utils/request'] = load('utils/request', uni, wx, modules);
    modules['@/api/files'] = load('api/files', uni, wx, modules);
    modules['@/api/auth'] = load('api/auth', uni, wx, modules);
  }
  const { useVoiceQueue } = load('features/voice/queue', uni, wx, modules);
  const restart = () => useVoiceQueue(pinia.createPinia());
  const queue = restart();
  let n = 0;
  function add(stream = 'A', sizes = [], text = '原文') {
    const paths = sizes.map((size) => {
      const path = 'wxfile://store/' + ++n;
      files.set(path, size);
      return path;
    });
    return queue.enqueue(stream, text, paths, () => true);
  }
  return {
    ...d,
    user,
    app,
    queue,
    restart,
    cache,
    calls,
    uploads,
    http,
    api,
    add,
    RequestError,
    modules,
  };
}

test('两条待同步记录遇到真实大小不符时保留，重试兼容跨上下文的图片并按序提交', async () => {
  const s = setup();
  const first = await s.add('A', [3]);
  const second = await s.add('A');
  const saved = structuredClone(s.cache.get(KEY));
  const queue = s.restart();
  s.app.isConnected = true;
  s.manager.readFile = ({ success }) => success({ data: new ArrayBuffer(2) });
  await queue.sync();
  assert.match(queue.warning, /大小已变化/);
  assert.equal(queue.pending, 2);
  assert.deepEqual(s.cache.get(KEY), saved);
  assert.equal(s.calls.length + s.uploads.length + s.removed.length, 0);

  const data = vm.runInNewContext('new Uint8Array([255, 216, 0]).buffer');
  assert.equal(data instanceof ArrayBuffer, false);
  s.manager.readFile = ({ success }) => success({ data });
  const upload = s.api.uploadPrivateImage;
  s.api.uploadPrivateImage = (type, mime, bytes) => {
    assert.ok(bytes instanceof ArrayBuffer);
    assert.deepEqual([...new Uint8Array(bytes)], [255, 216, 0]);
    return upload(type, mime, bytes);
  };
  await queue.sync();
  assert.equal(queue.warning, '');
  assert.equal(queue.pending, 0);
  assert.deepEqual(
    s.calls.map(([, body]) => body.client_msg_id),
    [first, second],
  );
  assert.equal(s.uploads.length, 1);
  assert.equal(s.files.size, 0);
});

test('断网入队，重启后按原门店、轨道和图片顺序提交，成功才清图', async () => {
  const s = setup();
  const a = await s.add('A', [12, 34], ' 备货 ');
  const b = await s.add('B', [56], '巡查');
  assert.notEqual(a, b);
  await s.queue.sync();
  assert.equal(s.calls.length + s.uploads.length + s.removed.length, 0);
  assert.equal(s.cache.size, 1);
  assert.ok(!JSON.stringify(s.cache.get(KEY)).includes('first'));
  const next = s.restart();
  assert.equal(next.pending, 2);
  s.user.currentStoreId = id(4);
  s.app.isConnected = true;
  await next.sync();
  assert.equal(s.calls.length, 0);
  s.user.currentStoreId = id(3);
  await Promise.all([next.sync(), next.sync()]);
  assert.deepEqual(s.uploads, [
    ['MEMO', 'image/jpeg', 12],
    ['MEMO', 'image/jpeg', 34],
    ['INSPECTION', 'image/jpeg', 56],
  ]);
  const key = (biz, n) => [id(2), biz, '20261224', id(n)].join('/');
  assert.deepEqual(s.calls, [
    [
      '/memos',
      {
        client_msg_id: a,
        store_id: id(3),
        image_urls: [key('MEMO', 1), key('MEMO', 2)],
        content_text: ' 备货 ',
      },
    ],
    [
      '/inspections',
      {
        client_msg_id: b,
        store_id: id(3),
        image_urls: [key('INSPECTION', 3)],
        raw_text: '巡查',
        inspect_mode: null,
      },
    ],
  ]);
  assert.equal(next.pending, 0);
  assert.equal(s.files.size, 0);
  assert.deepEqual(s.cache.get(KEY), []);
});

test('提交超时保留本机文件并暂停后续记录，重启原样重放，避免重新上传', async () => {
  const s = setup();
  await s.add('B', [123, 456]);
  await s.add('A');
  const post = s.http.post;
  s.http.post = async (...args) => {
    await post(...args);
    throw new s.RequestError({ statusCode: 0, code: 50000, message: 'timeout' });
  };
  s.app.isConnected = true;
  await Promise.all([s.queue.sync(), s.queue.sync()]);
  assert.match(s.queue.warning, /超时/);
  assert.equal(s.calls.length, 1);
  assert.equal(s.removed.length, 0);
  assert.equal(s.queue.pending, 2);
  s.http.post = post;
  await s.restart().sync();
  assert.equal(s.uploads.length, 2);
  assert.deepEqual(s.calls[0], s.calls[1]);
  assert.equal(s.calls[2][0], '/memos');
  assert.equal(s.files.size, 0);
});

test('部分上传失败只补传缺失图片，图片键落盘失败不发业务请求', async () => {
  const s = setup();
  await s.add('A', [12, 34]);
  const upload = s.api.uploadPrivateImage;
  s.api.uploadPrivateImage = (...args) => {
    if (s.uploads.length) throw new Error('中断');
    return upload(...args);
  };
  s.app.isConnected = true;
  await s.queue.sync();
  assert.equal(s.calls.length, 0);
  assert.ok(s.cache.get(KEY)[0].images[0].key);
  s.api.uploadPrivateImage = upload;
  const write = s.uni.setStorageSync;
  s.uni.setStorageSync = () => {
    throw new Error('quota');
  };
  await s.restart().sync();
  assert.equal(s.calls.length, 0);
  s.uni.setStorageSync = write;
  await s.restart().sync();
  assert.deepEqual(
    s.uploads.map((x) => x[2]),
    [12, 34, 34],
  );
  assert.equal(s.calls.length, 1);
});

test('本机总量恰好 30 MB 可入队，再加一字节拒绝，跨租户共用 20 条物理容量', async () => {
  const s = setup();
  for (let i = 0; i < 4; i++) await s.add('B', Array(9).fill(819200));
  await s.add('A', [819200, 819200, 327680]);
  s.user.tenantId = id(9);
  assert.equal(s.queue.pending, 0);
  await assert.rejects(s.add('A', [1]), /30 MB/);
  for (let i = 0; i < 15; i++) await s.add('A');
  await assert.rejects(s.add('A'), /20 条/);
  assert.equal(s.queue.pending, 15);
  assert.equal(s.cache.get(KEY).length, 20);
});

test('账号、企业隔离，原店管辖撤销后不上传，恢复权限后允许原提交人重发', async () => {
  const s = setup();
  await s.add('B', [120]);
  s.app.isConnected = true;
  s.user.profile.userId = id(9);
  await s.queue.sync();
  assert.equal(s.queue.pending, 0);
  s.user.profile.userId = id(1);
  s.user.tenantId = id(9);
  await s.queue.sync();
  assert.equal(s.queue.pending, 0);
  s.user.tenantId = id(2);
  s.user.inspection = false;
  await s.queue.sync();
  assert.match(s.queue.warning, /权限/);
  assert.equal(s.uploads.length, 0);
  s.user.inspection = true;
  s.user.draftScope = 'new';
  await s.queue.sync();
  assert.equal(s.queue.pending, 0);
  assert.equal(s.calls.length, 1);
});

test('上传时切换身份不会使用新会话提交旧内容', async () => {
  const s = setup();
  await s.add('A', [1]);
  const upload = s.api.uploadPrivateImage;
  s.api.uploadPrivateImage = async (...args) => {
    const key = await upload(...args);
    s.user.draftScope = 'new';
    s.user.tenantId = id(9);
    return key;
  };
  s.app.isConnected = true;
  await s.queue.sync();
  assert.equal(s.calls.length, 0);
  assert.equal(s.files.size, 1);
  assert.equal(s.queue.warning, '');
  assert.equal(s.queue.pending, 0);
});

test('冲突或响应门店不匹配均保留原记录和图片', async () => {
  const s = setup();
  await s.add('A', [1]);
  s.app.isConnected = true;
  s.http.post = async () => {
    throw new s.RequestError({ statusCode: 409, code: 10005 });
  };
  await s.queue.sync();
  assert.match(s.queue.warning, /冲突/);
  s.http.post = async () => ({ id: id(6), store_id: id(4) });
  await s.queue.sync();
  assert.match(s.queue.warning, /原门店/);
  assert.equal(s.queue.pending, 1);
  assert.equal(s.files.size, 1);
});

test('服务器成功后本地清理异常，重启只清理不再次提交', async () => {
  const s = setup();
  await s.add('B', [10, 20]);
  const removeSavedFile = s.manager.removeSavedFile;
  s.manager.removeSavedFile = (opts) =>
    s.removed.length ? opts.fail({ errMsg: 'busy' }) : removeSavedFile(opts);
  s.app.isConnected = true;
  await s.queue.sync();
  assert.equal(s.queue.pending, 0);
  assert.ok(s.queue.cleaning);
  assert.match(s.queue.warning, /清理/);
  s.manager.removeSavedFile = removeSavedFile;
  const next = s.restart();
  await next.sync();
  assert.equal(s.calls.length, 1);
  assert.equal(next.cleaning, false);
  assert.equal(s.files.size, 0);
});

test('容量或权限错误不入队，损坏的存储不会被空数组覆盖', async () => {
  const s = setup();
  await assert.rejects(s.add('A', [819201]), /图片大小/);
  await assert.rejects(s.add('A', [], '  '), /文字/);
  await assert.rejects(s.add('B', Array(10).fill(2)), /图片数量/);
  s.user.inspection = false;
  await assert.rejects(s.add('B'), /视角/);
  await assert.rejects(
    s.queue.enqueue('A', '文字', [], () => false),
    /视角/,
  );
  assert.equal(s.cache.size, 0);
  s.cache.set(KEY, [{ broken: true }]);
  const next = s.restart();
  await assert.rejects(
    next.enqueue('A', '文字', [], () => true),
    /无法读取/,
  );
  assert.deepEqual(s.cache.get(KEY), [{ broken: true }]);
});

test('入队写失败仍有草稿，入队后清草稿中断，重启可完成交接', async () => {
  const s = setup();
  const write = s.uni.setStorageSync;
  s.uni.setStorageSync = (key, value) => {
    if (key === KEY) throw new Error('quota');
    write(key, value);
  };
  await assert.rejects(s.add('A', [1]), /保存失败/);
  const draft = ['sc_voice', s.user.partition, 'A', 'memo.create'].join(':');
  assert.equal(s.cache.get(draft).text, '原文');
  assert.equal(s.restart().pending, 0);
  assert.ok(s.cache.has(draft));
  s.uni.setStorageSync = write;
  const remove = s.uni.removeStorageSync;
  s.uni.removeStorageSync = () => {
    throw new Error('busy');
  };
  await s.queue.enqueue('A', '原文', s.cache.get(draft).imagePaths, () => true);
  s.uni.removeStorageSync = remove;
  assert.equal(s.restart().pending, 1);
  assert.equal(s.cache.has(draft), false);
});

function pages(s, supervisor = true) {
  const { user, app, modules, wx, uni, images, queue } = s;
  Object.assign(user, {
    hydrate: () => {},
    inspection: supervisor,
    currentStore: { storeId: id(3) },
  });
  app.initNetworkMonitor = () => {};
  const hooks = {};
  wx.onAppHide = (fn) => (hooks.background = fn);
  wx.offAppHide = () => delete hooks.background;
  modules.vue = { ...modules.vue, onUnmounted: () => {} };
  modules['@dcloudio/uni-app'] = {
    onShow: (fn) => (hooks.show = fn),
    onHide: (fn) => (hooks.hide = fn),
    onUnload: (fn) => (hooks.close = fn),
    onLoad: (fn) => (hooks.open = fn),
    onLaunch: (fn) => (hooks.launch = fn),
  };
  modules['@/config'] = { appConfig: { voiceUrl: 'wss://test/voice' } };
  modules['./pcm-recorder'] = {
    PcmRecorder: class {},
    installRecordingCleanup: () => {},
    setRecordingInterruptListener: () => () => {},
  };
  modules['./use-voice-input'] = load('features/voice/use-voice-input', uni, wx, modules);
  modules['@/features/voice/use-store-voice'] = load(
    'features/voice/use-store-voice',
    uni,
    wx,
    modules,
  );
  modules['@/features/voice/queue'] = { useVoiceQueue: () => queue };
  modules['@/pages/report/progress'] = { useProgress: () => ({ acceptReceipt() {} }) };
  modules['@/features/voice/images'] = images;
  function page(name, exports = '') {
    const source = fs
      .readFileSync(path.join(__dirname, '../src/', name + '.vue'), 'utf8')
      .split('<script setup lang="ts">')[1]
      .split('</script>')[0];
    return execute(source + '\nexport {' + exports + '};', uni, wx, modules);
  }
  page('App');
  hooks.launch();
  const editor = page(
    'pages/voice/index',
    'voice, changeTrack, stream, failure, addImages, removeImage, confirmDiscard, submit, lastReceipt, subscription',
  );
  return { ...editor, hooks };
}

test('工作台只有一个正式录入入口，仅有记事权时默认记事，不能强行进入巡查', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/pages/home/index.vue'), 'utf8');
  assert.doesNotMatch(source, /voice-poc|fetchHealthLive|apiBaseUrl|服务端连通性检查/);
  assert.equal(source.match(/url: '\/pages\/voice\/index'/g).length, 1);
  const p = pages(setup(), false);
  await p.hooks.open({});
  p.hooks.show();
  assert.equal(p.failure.value, '');
  assert.ok(p.voice.value);
  p.changeTrack('B');
  assert.equal(p.stream.value, 'A');
  const another = pages(setup(), false);
  await another.hooks.open({ stream: 'B' });
  assert.match(another.failure.value, /无巡查权限/);
  assert.equal(another.voice.value, undefined);
});

test('具备巡查权时默认巡查，系统选图切后台保护文字，切轨独立恢复，离线双击只入队一次，重连自动提交', async () => {
  const s = setup();
  const p = pages(s);
  await p.hooks.open({});
  p.hooks.show();
  assert.equal(p.stream.value, 'B');
  p.voice.value.text = '巡查文字';
  s.sizes.push(100);
  s.uni.chooseImage = ({ success }) => {
    p.hooks.background();
    p.hooks.hide();
    p.hooks.show();
    success({ tempFilePaths: ['original'] });
  };
  await p.addImages();
  assert.deepEqual([...p.voice.value.imagePaths], ['saved-temp-2048']);
  assert.equal(p.voice.value.text, '巡查文字');
  p.changeTrack('A');
  assert.equal(p.voice.value.text, '');
  assert.equal(p.voice.value.imagePaths.length, 0);
  p.voice.value.text = '记事文字';
  p.changeTrack('B');
  assert.equal(p.voice.value.pendingDraft, '巡查文字');
  p.voice.value.restoreDraft();
  await Promise.all([p.submit(), p.submit()]);
  assert.equal(s.queue.pending, 1);
  assert.equal(s.queue.isPending(p.lastReceipt.value), true);
  assert.equal(p.voice.value.text, '');
  assert.equal(p.voice.value.imagePaths.length, 0);
  assert.equal(s.calls.length, 0);
  s.app.isConnected = true;
  await new Promise(setImmediate);
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0][0], '/inspections');
  assert.equal(s.queue.isPending(p.lastReceipt.value), false);
  assert.equal(s.cache.get(KEY).length, 0);
  p.changeTrack('A');
  assert.equal(p.voice.value.pendingDraft, '记事文字');
  p.changeTrack('B');
  assert.equal(p.voice.value.hasPendingDraft, false);
  p.hooks.close();
});

test('启动时等待身份核对再自动同步，未核对前不提交', async () => {
  const s = setup();
  await s.add('A', [44]);
  s.queue = s.restart();
  s.user.isLoggedIn = false;
  s.app.isConnected = true;
  pages(s);
  await new Promise(setImmediate);
  assert.equal(s.calls.length, 0);
  s.user.isLoggedIn = true;
  await new Promise(setImmediate);
  assert.equal(s.calls.length, 1);
  assert.equal(s.queue.pending, 0);
});

test('移除及丢弃草稿只清理当前持久图，存储失败不删原图', async () => {
  const s = setup();
  const p = pages(s);
  await p.hooks.open({});
  p.hooks.show();
  s.uni.chooseImage = ({ success }) => success({ tempFilePaths: ['original'] });
  s.sizes.push(122, 123);
  p.voice.value.text = '记录';
  await p.addImages();
  const write = s.uni.setStorageSync;
  s.uni.setStorageSync = () => {
    throw new Error('quota');
  };
  p.removeImage(0);
  assert.equal(s.removed.length, 0);
  assert.equal(p.voice.value.imagePaths.length, 1);
  s.uni.setStorageSync = write;
  p.removeImage(0);
  assert.equal(s.removed.length, 1);
  await p.addImages();
  p.hooks.hide();
  p.hooks.show();
  s.uni.showModal = ({ success }) => success({ confirm: true });
  p.confirmDiscard();
  assert.equal(s.removed.length, 2);
  assert.equal(s.cache.size, 0);
  p.hooks.close();
});

test('选图返回时视角已失效，临时结果不写入其他门店', async () => {
  const s = setup();
  const p = pages(s);
  await p.hooks.open({});
  p.hooks.show();
  s.uni.chooseImage = ({ success }) => success({ tempFilePaths: ['original'] });
  s.sizes.push(20);
  const save = s.uni.saveFile;
  s.uni.saveFile = (opts) => {
    s.user.currentStoreId = id(4);
    save(opts);
  };
  await p.addImages();
  assert.equal(s.removed.length, 1);
  assert.equal(s.files.size, 0);
  assert.equal(s.cache.size, 0);
});

test('提交前读取图片时被来电中断，不入队，仍可完整恢复草稿', async () => {
  const s = setup();
  const p = pages(s);
  await p.hooks.open({});
  p.hooks.show();
  s.files.set('pic', 40);
  p.voice.value.text = '记录';
  p.voice.value.imagePaths = ['pic'];
  const info = s.manager.getFileInfo;
  s.manager.getFileInfo = (opts) => {
    p.hooks.background();
    info(opts);
  };
  await p.submit();
  assert.equal(s.queue.pending, 0);
  assert.equal(p.voice.value.pendingDraft, '记录');
  assert.equal(p.voice.value.pendingImages[0], 'pic');
});

test('上传完成时网络刚断开，恢复后复用已经确认的图片键', async () => {
  const s = setup();
  await s.add('B', [50]);
  const upload = s.api.uploadPrivateImage;
  s.api.uploadPrivateImage = async (...args) => {
    const key = await upload(...args);
    s.app.isConnected = false;
    return key;
  };
  s.app.isConnected = true;
  await s.queue.sync();
  assert.equal(s.calls.length, 0);
  s.app.isConnected = true;
  await s.restart().sync();
  assert.equal(s.uploads.length, 1);
  assert.equal(s.calls.length, 1);
});

for (const stream of ['A', 'B']) {
  test(stream + ' 轨使用实际请求封装完成签名、私有桶 PUT、业务提交和超时重放', async () => {
    const s = setup(true);
    const business = stream === 'A' ? 'MEMO' : 'INSPECTION';
    const route = stream === 'A' ? '/memos' : '/inspections';
    const key = [id(2), business, '20261224', id(88)].join('/');
    const upload = 'https://demo.oss-cn-hangzhou.aliyuncs.com/' + key + '?test=1';
    const requests = [];
    const bucket = [];
    s.uni.request = (opts) => {
      requests.push(opts);
      const ok = (data) =>
        opts.success({
          statusCode: 200,
          header: { 'X-Session-Ref': 'ref', 'X-Context-Version': '1' },
          data: { code: 0, data },
        });
      if (opts.url.endsWith('/files/presign')) {
        ok({
          object_key: key,
          upload_url: upload,
          expires_at: new Date(Date.now() + 300000).toISOString(),
        });
      } else if (requests.length === 2) {
        opts.fail({ errMsg: 'request:fail timeout' });
      } else {
        ok({ id: id(5), store_id: id(3) });
      }
    };
    s.wx.request = (opts) => {
      bucket.push(opts);
      opts.success({ statusCode: 200 });
    };
    const msg = await s.add(stream, [61]);
    s.app.isConnected = true;
    await s.queue.sync();
    assert.match(s.queue.warning, /超时/);
    assert.equal(s.files.size, 1);
    const saved = JSON.stringify(s.cache.get(KEY));
    assert.ok(saved.includes(key));
    assert.ok(!saved.includes('https://') && !saved.includes('test-at'));
    await s.restart().sync();
    assert.equal(s.files.size, 0);
    assert.equal(bucket.length, 1);
    assert.equal(bucket[0].url, upload);
    assert.equal(bucket[0].method, 'PUT');
    assert.equal(bucket[0].data.byteLength, 61);
    assert.deepEqual(bucket[0].header, {
      'Content-Type': 'image/jpeg',
      'x-oss-forbid-overwrite': 'true',
    });
    assert.deepEqual(
      requests.map((r) => r.url),
      ['/files/presign', route, route].map((p) => 'https://test/api/v1' + p),
    );
    assert.ok(
      requests.every((r) => r.method === 'POST' && r.header.Authorization === 'Bearer test-at'),
    );
    assert.deepEqual(requests[0].data, {
      biz_type: business,
      store_id: id(3),
      resource_id: null,
      operation: stream === 'A' ? 'memo.create' : 'inspection.create',
      content_type: 'image/jpeg',
      size_bytes: 61,
    });
    assert.deepEqual(requests[1].data, {
      client_msg_id: msg,
      store_id: id(3),
      image_urls: [key],
      ...(stream === 'A' ? { content_text: '原文' } : { raw_text: '原文', inspect_mode: null }),
    });
    assert.deepEqual(requests[1].data, requests[2].data);
  });
}

test('已确认图片删除持续失败不会阻塞后续记录，也不重发已确认记录', async () => {
  const s = setup();
  const first = await s.add('B', [100]);
  const second = await s.add('A');
  s.manager.removeSavedFile = ({ fail }) => fail({ errMsg: 'busy' });
  s.app.isConnected = true;
  await s.queue.sync();
  await s.restart().sync();
  assert.deepEqual(
    s.calls.map(([, body]) => body.client_msg_id),
    [first, second],
  );
  assert.equal(s.queue.pending, 0);
  assert.equal(s.queue.cleaning, true);
  assert.match(s.queue.warning, /清理/);
});

test('接近单键上限时为所有未上传图片预留对象键空间，超限仍保留草稿', async () => {
  const s = setup();
  const write = s.uni.setStorageSync;
  s.uni.setStorageSync = (key, value) => {
    if (key === KEY && Buffer.byteLength(JSON.stringify(value)) > 1024 * 1024)
      throw new Error('quota');
    write(key, value);
  };
  const text = '文'.repeat(Math.floor((1024 * 1024 - 1050) / 3));
  await assert.rejects(s.add('B', Array(9).fill(10), text), /存储|空间|容量/);
  assert.equal(s.queue.pending, 0);
  assert.equal(s.files.size, 9);
  assert.equal(s.uploads.length, 0);
  assert.equal(
    s.cache.get(['sc_voice', s.user.partition, 'B', 'inspection.create'].join(':')).text,
    text,
  );
});

test('移除和丢弃草稿后删除失败，较早的异步回调不覆盖新记录，离线重启补删', async () => {
  const s = setup();
  const draft = ['sc_voice', s.user.partition, 'B', 'inspection.create'].join(':');
  const imagePaths = ['slow', 'removed', 'discarded'];
  for (const path of imagePaths) s.files.set(path, 30);
  s.cache.set(draft, { text: '记录', imagePaths });
  const p = pages(s);
  await p.hooks.open({});
  p.hooks.show();
  p.voice.value.restoreDraft();
  const removeSavedFile = s.manager.removeSavedFile;
  let complete;
  s.manager.removeSavedFile = (opts) => {
    if (opts.filePath === 'slow') complete = () => removeSavedFile(opts);
    else opts.fail({ errMsg: 'busy' });
  };
  p.removeImage(0);
  p.removeImage(0);
  p.hooks.hide();
  p.hooks.show();
  s.uni.showModal = ({ success }) => success({ confirm: true });
  p.confirmDiscard();
  assert.equal(s.cache.has(draft), false);
  complete();
  await new Promise(setImmediate);
  assert.deepEqual(s.removed, ['slow']);
  p.hooks.close();

  s.manager.removeSavedFile = removeSavedFile;
  s.images = load('features/voice/images', s.uni, s.wx);
  pages(s);
  assert.deepEqual(s.removed, imagePaths);
  assert.equal(s.files.size, 0);
  assert.equal(s.cache.size, 0);
});

test('登记清理失败时不丢弃草稿，登记后删除草稿中断，重启也不删原图', async () => {
  const s = setup();
  const draft = ['sc_voice', s.user.partition, 'B', 'inspection.create'].join(':');
  s.cache.set(draft, { text: '记录', imagePaths: ['pic'] });
  s.files.set('pic', 50);
  const p = pages(s);
  await p.hooks.open({});
  p.hooks.show();
  s.uni.showModal = ({ success }) => success({ confirm: true });
  const write = s.uni.setStorageSync;
  s.uni.setStorageSync = () => {
    throw new Error('quota');
  };
  p.confirmDiscard();
  assert.ok(p.voice.value.hasPendingDraft);
  assert.ok(s.cache.has(draft));
  s.uni.setStorageSync = write;
  const remove = s.uni.removeStorageSync;
  s.uni.removeStorageSync = () => {
    throw new Error('busy');
  };
  p.confirmDiscard();
  s.uni.removeStorageSync = remove;
  assert.equal(s.cache.size, 2);
  pages(s);
  assert.ok(s.cache.has(draft));
  assert.deepEqual(s.removed, []);
});

test('草稿图片清理在存储读取失败时暂停，恢复后跳过其他账号草稿和离线队列引用', async () => {
  const s = setup();
  await s.add('A', [10]);
  const queued = s.cache.get(KEY)[0].images[0].path;
  const draft = ['sc_voice', s.user.partition, 'B', 'inspection.create'].join(':');
  const other = ['sc_voice', id(7), id(8), id(9), 'A'].join(':');
  s.cache.set(draft, { text: '', imagePaths: [queued, 'other', 'free'] });
  s.cache.set(other, { text: '', imagePaths: ['other'] });
  s.files.set('other', 50);
  s.files.set('free', 50);
  const p = pages(s);
  await p.hooks.open({});
  p.hooks.show();
  s.uni.showModal = ({ success }) => success({ confirm: true });
  const read = s.uni.getStorageSync;
  let unavailable = KEY;
  s.uni.getStorageSync = (key) => {
    if (key === unavailable) throw new Error('busy');
    return read(key);
  };
  p.confirmDiscard();
  assert.equal(s.cache.has(draft), false);
  assert.deepEqual(s.removed, []);
  unavailable = other;
  pages(s);
  assert.deepEqual(s.removed, []);
  s.uni.getStorageSync = read;
  pages(s);
  assert.deepEqual(s.removed, ['free']);
  assert.ok(s.files.has(queued));
  assert.ok(s.files.has('other'));
});

test('调店后跳过旧店失权记录，只按序提交有权记录，恢复后补发原图和原提交标识', async () => {
  const s = setup();
  const first = await s.add('B', [100], '甲店巡查');
  s.user.inspection = false;
  s.user.stores = [{ storeId: id(4) }];
  s.user.currentStoreId = id(4);
  s.user.inspection = false;
  s.app.isConnected = true;
  const second = await s.add('A', [], '乙店一');
  const third = await s.add('A', [], '乙店二');
  await s.queue.sync();
  assert.deepEqual(
    s.calls.map(([, body]) => body.client_msg_id),
    [second, third],
  );
  assert.ok(s.calls.every(([, body]) => body.store_id === id(4)));
  assert.equal(s.uploads.length, 0);
  assert.equal(s.files.size, 1);
  assert.equal(s.queue.pending, 0);
  assert.equal(s.queue.otherView, true);
  const next = s.restart();
  await next.sync();
  assert.equal(s.calls.length, 2);
  assert.equal(next.pending, 0);
  s.user.currentStoreId = id(3);
  s.user.stores.push({ storeId: id(3) });
  s.user.inspection = true;
  await next.sync();
  assert.equal(s.calls.length, 3);
  assert.equal(s.calls[2][0], '/inspections');
  assert.equal(s.calls[2][1].client_msg_id, first);
  assert.equal(s.calls[2][1].store_id, id(3));
  assert.equal(s.calls[2][1].raw_text, '甲店巡查');
  assert.equal(s.uploads.length, 1);
  assert.equal(s.files.size, 0);
  assert.equal(next.pending, 0);
});

test('同店仅撤销巡查权时仍可发记事，普通拒绝或冲突继续暂停', async () => {
  for (const statusCode of [403, 409]) {
    const s = setup();
    await s.add('B', [30]);
    const memo = await s.add('A');
    await s.add('A');
    s.user.inspection = false;
    s.app.isConnected = true;
    const seen = [];
    s.http.post = async (_, body) => {
      seen.push(body.client_msg_id);
      throw new s.RequestError({ statusCode, code: statusCode === 403 ? 10003 : 10005 });
    };
    await s.queue.sync();
    assert.deepEqual(seen, [memo]);
    assert.equal(s.uploads.length, 0);
    assert.equal(s.queue.pending, 3);
  }
});

test('提交时服务端明确拒绝门店权限，只暂停该条且保留已上传图片键', async () => {
  const s = setup();
  const old = await s.add('B', [40]);
  const next = await s.add('A');
  const post = s.http.post;
  s.http.post = async (url, body) => {
    if (body.client_msg_id === old) throw new s.RequestError({ statusCode: 403, code: 20001 });
    return post(url, body);
  };
  s.app.isConnected = true;
  await s.queue.sync();
  assert.deepEqual(
    s.calls.map(([, body]) => body.client_msg_id),
    [next],
  );
  assert.equal(s.queue.pending, 1);
  assert.ok(s.cache.get(KEY)[0].images[0].key);
  s.http.post = post;
  await s.queue.sync();
  assert.equal(s.calls[1][1].client_msg_id, old);
  assert.equal(s.uploads.length, 1);
});

test('读取异常或格式损坏时禁止覆盖未确认草稿，重读成功后可恢复原图和文字', async () => {
  for (const mode of ['error', 'malformed']) {
    const s = setup();
    const draft = ['sc_voice', s.user.partition, 'B', 'inspection.create'].join(':');
    const saved = { text: '未提交原稿', imagePaths: ['saved-photo'] };
    s.cache.set(draft, saved);
    const p = pages(s);
    await p.hooks.open({});
    const read = s.uni.getStorageSync;
    s.uni.getStorageSync = (key) => {
      if (key !== draft) return read(key);
      if (mode === 'error') throw new Error('read failed');
      return { text: 42 };
    };
    p.hooks.show();
    const voice = p.voice.value;
    voice.text = '误输入';
    assert.equal(voice.saveDraft(), false);
    assert.equal(voice.discardDraft(), false);
    await p.submit();
    assert.equal(s.queue.pending, 0);
    assert.deepEqual(s.cache.get(draft), saved);
    p.hooks.hide();
    s.uni.getStorageSync = read;
    p.hooks.show();
    assert.equal(voice.hasPendingDraft, true);
    voice.restoreDraft();
    assert.equal(voice.text, saved.text);
    assert.deepEqual(voice.imagePaths, saved.imagePaths);
    p.hooks.close();
  }
});

test('同步期间新记录交接草稿失败，保留队列和原图直到重启完成交接', async () => {
  const s = setup();
  const first = await s.add();
  const post = s.http.post;
  let finish;
  s.http.post = (...args) =>
    new Promise((resolve) => {
      finish = () => resolve(post(...args));
    });
  s.app.isConnected = true;
  const sending = s.queue.sync();
  await new Promise(setImmediate);
  const remove = s.uni.removeStorageSync;
  s.uni.removeStorageSync = () => {
    throw new Error('busy');
  };
  const second = await s.add('B', [123]);
  const draft = ['sc_voice', s.user.partition, 'B', 'inspection.create'].join(':');
  assert.equal(s.cache.get(draft).queuedAs, second);
  s.uni.removeStorageSync = remove;
  s.http.post = post;
  finish();
  await sending;
  assert.deepEqual(
    s.calls.map(([, body]) => body.client_msg_id),
    [first],
  );
  assert.equal(s.files.size, 1);
  assert.equal(s.cache.get(KEY)[0].id, second);
  const next = s.restart();
  assert.equal(s.cache.has(draft), false);
  await next.sync();
  assert.deepEqual(
    s.calls.map(([, body]) => body.client_msg_id),
    [first, second],
  );
  assert.equal(s.files.size, 0);
  assert.equal(next.pending, 0);
});

test('巡查草稿损坏时仍可切到记事，正常草稿保存失败仍阻止切换', async () => {
  const s = setup();
  const key = ['sc_voice', s.user.partition].join(':');
  const damaged = { text: 42, imagePaths: ['inspection-photo'] };
  s.cache.set(key + ':B:inspection.create', damaged);
  s.cache.set(key + ':A:memo.create', { text: '记事原稿', imagePaths: ['memo-photo'] });
  const p = pages(s);
  await p.hooks.open({});
  p.hooks.show();
  assert.match(p.voice.value.draftError, /无法识别/);
  p.changeTrack('A');
  assert.equal(p.stream.value, 'A');
  p.voice.value.restoreDraft();
  assert.equal(p.voice.value.text, '记事原稿');
  assert.deepEqual(p.voice.value.imagePaths, ['memo-photo']);
  p.voice.value.text = '记事更新';
  const write = s.uni.setStorageSync;
  s.uni.setStorageSync = () => {
    throw new Error('full');
  };
  p.changeTrack('B');
  assert.equal(p.stream.value, 'A');
  assert.equal(p.voice.value.text, '记事更新');
  s.uni.setStorageSync = write;
  p.changeTrack('B');
  assert.equal(p.stream.value, 'B');
  assert.match(p.voice.value.draftError, /无法识别/);
  p.hooks.close();
  assert.deepEqual(s.cache.get(key + ':B:inspection.create'), damaged);
  assert.equal(s.cache.get(key + ':A:memo.create').text, '记事更新');
});

test('切角再切回、凭据轮换或切企期间的迟到受理均不出队，原授权恢复后才同键重查', async () => {
  for (const change of [
    (u) => {
      u.currentRole = id(30);
      u.currentRole = id(23);
      u.viewEpoch += 2;
    },
    (u) => {
      u.credentialGeneration++;
    },
    (u) => {
      u.tenantId = id(30);
      u.draftScope = 'other';
    },
  ]) {
    const s = setup();
    const key = await s.add('A', [101]);
    const row = s.cache.get(KEY)[0];
    assert.equal(row.key, [s.user.partition, 'A', 'memo.create', key].join(':'));
    assert.equal(row.version, '1');
    let finish;
    s.app.isConnected = true;
    const post = s.http.post;
    s.http.post = (_, body) =>
      new Promise((resolve) => {
        finish = () => resolve({ id: id(8), store_id: body.store_id });
      });
    const running = s.queue.sync();
    await new Promise(setImmediate);
    change(s.user);
    finish();
    await running;
    assert.equal(s.queue.receipt, undefined);
    assert.equal(s.cache.get(KEY)[0].submitted, false);
    assert.equal(s.files.size, 1);
    s.http.post = post;
    s.user.tenantId = id(2);
    s.user.draftScope = 'new-login';
    s.user.profile.contextVersion = '7';
    await s.queue.sync();
    assert.equal(s.calls[0][1].client_msg_id, key);
    assert.equal(s.uploads.length, 1);
    assert.equal(s.files.size, 0);
  }
});

test('原角色新授权或同账户重入均看不到旧关系的记录，只提交新分区', async () => {
  for (const field of ['membershipId', 'grantId']) {
    const s = setup();
    const old = await s.add('A', [22]);
    s.user.profile[field] = id(99);
    s.user.viewEpoch++;
    const next = await s.add('B');
    s.app.isConnected = true;
    await s.queue.sync();
    assert.equal(s.calls.length, 1);
    assert.equal(s.calls[0][1].client_msg_id, next);
    assert.equal(s.cache.get(KEY)[0].id, old);
    assert.equal(s.queue.pending, 0);
    assert.equal(s.files.size, 1);
    assert.equal(s.uploads.length, 0);
  }
});

test('离线仅保存文字和图片，切角后空队列也提示切回，重授不能恢复原稿', async () => {
  const s = setup();
  const { user, queue } = s;
  user.profile.roles = [
    { id: id(23), name: '甲角色' },
    { id: id(24), name: '乙角色' },
  ];
  const p = pages(s);
  await p.hooks.open({});
  p.hooks.show();
  p.voice.value.text = '仅甲可见';
  p.voice.value.imagePaths.push('甲图');
  assert.equal(p.voice.value.saveDraft(), true);
  p.hooks.close();
  assert.equal(s.cache.has(KEY), false);
  assert.deepEqual(queue.otherDraftRoles(), []);

  s.app.isConnected = true;
  user.currentRole = id(24);
  user.profile.grantId = id(25);
  user.viewEpoch++;
  const reads = [];
  const read = s.uni.getStorageSync;
  s.uni.getStorageSync = (key) => {
    reads.push(key);
    return read(key);
  };
  await queue.sync();
  assert.equal(queue.pending, 0);
  assert.equal(queue.otherView, false);
  assert.deepEqual(queue.otherDraftRoles(), ['甲角色']);
  assert.deepEqual(reads, []);
  assert.equal(s.calls.length + s.uploads.length, 0);

  const { useStoreVoice } = s.modules['@/features/voice/use-store-voice'];
  user.currentRole = id(23);
  user.profile.grantId = id(26);
  user.viewEpoch++;
  assert.deepEqual(queue.otherDraftRoles(), []);
  const reissued = useStoreVoice('B');
  reissued.show();
  assert.equal(reissued.hasPendingDraft.value, false);
  reissued.dispose();
  user.profile.grantId = id(22);
  user.viewEpoch++;
  const original = useStoreVoice('B');
  original.show();
  original.restoreDraft();
  assert.equal(original.text.value, '仅甲可见');
  assert.deepEqual([...original.imagePaths.value], ['甲图']);
  original.dispose();
});

test('我的每次展示后按在册角色更新提示，忽略异企业、账号、关系及未绑定授权的键', async () => {
  const s = setup();
  const { user, modules, cache } = s;
  const original = user.partition;
  const role = { id: user.currentRole, name: '甲角色' };
  user.currentRole = id(24);
  user.profile.grantId = id(25);
  const current = { id: user.currentRole, name: '乙角色' };
  user.profile.roles = [role, current];
  let show;
  modules['@dcloudio/uni-app'] = { onShow: (fn) => (show = fn), onHide() {} };
  user.candidates = async () => [];
  modules['@/features/voice/queue'] = { useVoiceQueue: () => s.queue };
  modules['@/types/domain'] = {};
  const source = fs.readFileSync(path.join(__dirname, '../src/pages/mine/index.vue'), 'utf8');
  const script = source.split('<script setup lang="ts">')[1].split('</script>')[0];
  const { draftRoles } = execute(script + '\nexport { draftRoles };', s.uni, s.wx, modules);
  assert.match(source, /v-if="draftRoles"[^>]*>[^<]*切回/);
  for (const field of [id(2), id(1), id(21), id(22)]) {
    const other = original.replace(field, field === id(22) ? '' : id(99));
    cache.set(`sc_voice:${other}:A:memo.create`, { text: '不可见' });
  }
  cache.set(`sc_voice:${original}:B:memo.create`, { text: '轨道不符' });
  await show();
  assert.equal(draftRoles.value, '');
  for (const key of [
    `sc_voice:${original}:A:memo.create`,
    `sc_progress:${original}:${id(4)}:A:action.plan.progress:${id(5)}`,
    `sc_review:${original}:${id(4)}:A:action.plan.review:${id(5)}:2026-12-28T08:30:00.000Z`,
  ]) {
    cache.set(key, { text: '', imagePaths: ['原图'] });
    await show();
    assert.equal(draftRoles.value, '甲角色');
    user.profile.roles = [current];
    assert.equal(draftRoles.value, '');
    user.profile.roles = [role, current];
    assert.equal(draftRoles.value, '甲角色');
    user.switching = true;
    assert.equal(draftRoles.value, '');
    user.switching = false;
    assert.equal(draftRoles.value, '甲角色');
    cache.delete(key);
    await show();
    assert.equal(draftRoles.value, '');
  }
});

test('最小回执只确认单条成功，不追详情，共用图片最后一条成功后才清理', async () => {
  const s = setup();
  const first = await s.add('A', [22]);
  const image = s.cache.get(KEY)[0].images[0].path;
  await s.queue.enqueue('B', '巡查', [image], () => true);
  s.uni.showToast = () => {};
  s.http.post = async (_, b) => ({
    receipt_only: true,
    committed: b.client_msg_id === first,
    ids: [id(8)],
  });
  s.app.isConnected = true;
  await s.queue.sync();
  assert.equal(s.queue.receipt, undefined);
  assert.equal(s.queue.pending, 1);
  assert.equal(s.files.size, 1);
  s.http.post = async () => ({ receipt_only: true, committed: true, ids: [id(9)] });
  await s.queue.sync();
  assert.equal(s.files.size, 0);
  assert.equal(s.queue.pending, 0);
});

test('旧版未绑定授权的记录保留、不补传且占用全机容量', async () => {
  const s = setup();
  s.cache.set('sc_voice_queue_v1', Array(20).fill({ images: [], text: '旧稿' }));
  const q = s.restart();
  s.app.isConnected = true;
  await q.sync();
  assert.equal(s.calls.length, 0);
  await assert.rejects(
    q.enqueue('A', '新记录', [], () => true),
    /20 条/,
  );
  assert.equal(s.cache.get('sc_voice_queue_v1').length, 20);
});

test('在线记事每次有效提交同步申请一次，离线与补传不申请',async()=>{
  const s=setup();
  const p=pages(s,false);
  await p.hooks.open({});
  p.hooks.show();
  let count=0;
  p.subscription.value={request(){count++}};
  s.uni.navigateTo=()=>{};
  await p.submit();assert.equal(count,0);
  p.voice.value.text='离线记录';
  await p.submit();assert.equal(count,0);
  s.app.isConnected=true;
  await s.queue.sync();assert.equal(count,0);
  for(let i=1;i<=2;i++){
    p.voice.value.text='在线记录'+i;
    const result=p.submit();
    assert.equal(count,i);
    await result;
  }
  assert.equal(s.calls.length,3);
});

async function onlineMemo(s) {
  s.app.isConnected = true;
  s.uni.navigateTo = () => {};
  const p = pages(s, false);
  await p.hooks.open({});
  p.hooks.show();
  let requests = 0;
  p.subscription.value = { request: () => requests++ };
  p.voice.value.text = '在线记事';
  return { ...p, requests: () => requests };
}

test('旧队列和其他企业合计占满 20 条时不申请订阅，当前记事保留为草稿', async () => {
  const s = setup();
  await s.add('B');
  s.user.tenantId = id(9);
  s.cache.set('sc_voice_queue_v1', Array(19).fill({ images: [] }));
  s.queue = s.restart();
  const p = await onlineMemo(s);
  assert.equal(s.queue.pending, 0);
  await p.submit();
  assert.equal(p.requests(), 0);
  assert.match(p.voice.value.message, /20 条/);
  assert.equal(s.cache.get('sc_voice:' + s.user.partition + ':A:memo.create').text, '在线记事');
  assert.equal(s.cache.get(KEY).length, 1);
  assert.equal(s.calls.length, 0);
});

test('在线记事按本机图片合计校验，超一字节不订阅，恰好 30 MB 在点击时同步申请', async () => {
  const s = setup();
  for (let i = 0; i < 4; i++) await s.add('B', Array(9).fill(819200));
  s.user.tenantId = id(9);
  s.cache.set('sc_voice_queue_v1', [{ images: [{ size: 819200 }, { size: 819200 }] }]);
  s.queue = s.restart();
  const p = await onlineMemo(s);
  p.voice.value.imagePaths = ['photo'];
  s.files.set('photo', 327681);
  await p.submit();
  assert.equal(p.requests(), 0);
  assert.match(p.voice.value.message, /30 MB/);
  assert.deepEqual([...p.voice.value.imagePaths], ['photo']);
  assert.equal(s.calls.length, 0);
  s.files.set('photo', 327680);
  const submitted = p.submit();
  assert.equal(p.requests(), 1);
  await submitted;
  assert.equal(s.calls.length, 1);
});

test('图片重复、单图超限或缺少指定交接权限时不申请，异步读取后仍复验大小', async () => {
  const s = setup();
  const p = await onlineMemo(s);
  s.files.set('photo', 819201);
  p.voice.value.imagePaths = ['photo', 'photo'];
  await p.submit();
  assert.match(p.voice.value.message, /重复/);
  p.voice.value.imagePaths = ['photo'];
  await p.submit();
  assert.match(p.voice.value.message, /图片大小/);
  s.files.set('photo', 100);
  p.voice.value.reportChoice = id(8);
  s.user.canDraft = (code) => code !== 'memo.handover.assign';
  await p.submit();
  assert.match(p.voice.value.message, /门店权限/);
  assert.equal(p.requests(), 0);
  p.voice.value.reportChoice = '';
  s.manager.getFileInfo = ({ success }) => success({ size: 819201 });
  const submitted = p.submit();
  assert.equal(p.requests(), 1);
  await submitted;
  assert.match(p.voice.value.message, /图片大小/);
  assert.equal(p.voice.value.text, '在线记事');
  assert.equal(s.queue.pending, 0);
  assert.equal(s.calls.length, 0);
});

test('无法同步获取图片信息时跳过订阅，正常使用原异步校验提交', async () => {
  const s = setup();
  const p = await onlineMemo(s);
  p.voice.value.imagePaths = ['photo'];
  s.files.set('photo', 100);
  delete s.manager.statSync;
  await p.submit();
  assert.equal(p.requests(), 0);
  assert.equal(s.calls.length, 1);
});
