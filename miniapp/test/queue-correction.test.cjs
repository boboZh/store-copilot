const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const vue = require('vue');
const pinia = require('pinia');

const KEY = 'sc_voice_queue_v2';
const id = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');

function setup() {
  const saved = new Map();
  const calls = [];
  const toasts = [];
  const removed = [];
  const uploads = [];
  const app = vue.reactive({ isConnected: true });
  const user = vue.reactive({
    draftScope: 'first',
    currentStoreId: id(3),
    stores: [
      { storeId: id(3), storeName: '原店' },
      { storeId: id(4), storeName: '新店' },
    ],
    isLoggedIn: true,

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
    reloadProfile: async () => {},
    checkScope(scope) {
      if (this.draftScope !== scope) throw new Error('会话已变更');
    },
  });
  const uni = {
    setStorageSync: (key, value) => saved.set(key, structuredClone(value)),
    getStorageSync: (key) => structuredClone(saved.get(key)),
    removeStorageSync: (key) => saved.delete(key),
    getStorageInfoSync: () => ({ keys: [...saved.keys()] }),
    getImageInfo: ({ success }) => success({ type: 'JPG' }),
    showToast: ({ title }) => toasts.push(title),
  };
  const manager = {
    getFileInfo: ({ success }) => success({ size: 23 }),
    readFile: ({ success }) => success({ data: new ArrayBuffer(23) }),
    removeSavedFile({ filePath, success }) {
      removed.push(filePath);
      success();
    },
  };
  const files = {
    async uploadPrivateImage(type) {
      const key = [user.tenantId, type, '20261224', id(uploads.length + 100)].join('/');
      uploads.push(key);
      return key;
    },
  };
  const api = {
    respond: (data) => ({ id: id(8), store_id: data.store_id }),
    async post(url, data) {
      calls.push({ url, data });
      return api.respond(data);
    },
  };
  const report = {};
  const modules = {
    vue: { ...vue, onUnmounted: () => {} },
    pinia,
    '@/stores': { useUserStore: () => user, useAppStore: () => app },
    '@/api/auth': { validId: (value) => typeof value === 'string' && value.length === 36 },
    '@/api/files': files,
    '@/api/report': { report },
    '@/utils/request': { http: api },
  };
  function load(file, props) {
    let src = fs.readFileSync(path.join(__dirname, '../src', file), 'utf8');
    if (props) {
      src = src.split('<script setup lang="ts">')[1].split('</script>')[0];
      src += '\nexport { load, choose, confirm, error };';
    }
    const { outputText } = ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    });
    const out = {};
    new Function('exports', 'require', 'uni', 'wx', 'defineProps', outputText)(
      out,
      (key) => modules[key],
      uni,
      { getFileSystemManager: () => manager },
      () => props,
    );
    return out;
  }
  const { RequestError } = (modules['@/types/api'] = load('types/api.ts'));
  modules['./images'] = load('features/voice/images.ts');
  const { useVoiceQueue } = (modules['@/features/voice/queue'] = load('features/voice/queue.ts'));
  function restart() {
    pinia.setActivePinia(pinia.createPinia());
    return useVoiceQueue();
  }
  function component() {
    return load('components/queue-correction/queue-correction.vue', {
      item: useVoiceQueue().corrections[0],
    });
  }
  function fail(statusCode, code) {
    throw new RequestError({ statusCode, code, message: '请求失败' });
  }
  function enqueue(stream = 'A', choice = id(5), images = ['photo']) {
    return useVoiceQueue().enqueue(stream, ' 原始内容 ', images, () => true, choice);
  }
  return {
    api,
    app,
    calls,
    component,
    enqueue,
    fail,
    files,
    manager,
    queue: restart(),
    removed,
    report,
    restart,
    saved,
    toasts,
    uni,
    uploads,
    user,
  };
}

test('指定人不可选时只暂停此单，重启后按原店选人，重发超时后仍按新选择原样重放', async () => {
  const s = setup();
  s.app.isConnected = false;
  const first = await s.enqueue('A', id(5), ['one', 'two']);
  const next = await s.enqueue('A', '', []);
  await s.queue.sync();
  assert.equal(s.calls.length, 0);
  assert.equal(s.queue.waitingCount, 0);
  s.user.currentStoreId = id(4);
  s.app.isConnected = true;
  await s.queue.sync();
  assert.equal(s.calls.length, 0);
  s.user.currentStoreId = id(3);
  const ok = s.api.respond;
  s.api.respond = (body) => (body.client_msg_id === first ? s.fail(400, 30003) : ok(body));
  s.app.isConnected = true;
  await s.queue.sync();
  assert.deepEqual(
    s.calls.map((call) => call.data.client_msg_id),
    [first, next],
  );
  assert.equal(s.queue.receipt.clientId, next);
  assert.equal(s.queue.pending, 1);
  const queue = s.restart();
  await queue.sync();
  assert.equal(s.calls.length, 2);
  assert.equal(queue.waitingCount, 1);
  assert.equal(queue.corrections[0].text, ' 原始内容 ');
  assert.equal(queue.corrections[0].imageCount, 2);
  assert.equal(s.saved.get(KEY)[0].reportChoice, id(5));
  assert.deepEqual(s.removed, []);
  assert.throws(() => queue.resend(first, queue.corrections[0].scope, ''), /选择接收人/);
  let askedStore;
  s.report.receivers = async (store) => {
    askedStore = store;
    return [{ membership_id: id(6), name: '小王' }];
  };
  const page = s.component();
  await page.load();
  assert.equal(askedStore, id(3));
  let modal;
  s.uni.showModal = (options) => {
    modal = options;
  };
  page.choose({ detail: { value: '0' } });
  assert.equal(modal, undefined);
  page.choose({ detail: { value: '1' } });
  assert.match(modal.content, /原店.*小王/);
  await modal.success({ confirm: false });
  assert.equal(queue.waitingCount, 1);
  assert.equal(s.calls.length, 2);
  s.api.respond = () => s.fail(0, 50000);
  await modal.success({ confirm: true });
  assert.deepEqual(s.calls[2].data, { ...s.calls[0].data, handover_target_membership_id: id(6) });
  assert.equal(queue.waitingCount, 0);
  assert.equal(queue.pending, 1);
  assert.throws(() => queue.discard(first, 'first'), /变更/);
  s.api.respond = ok;
  await s.restart().sync();
  assert.deepEqual(s.calls[3], s.calls[2]);
  assert.deepEqual(s.uploads, s.calls[0].data.image_urls);
  assert.deepEqual(s.removed, ['one', 'two']);
});

test('换号、撤权、旧会话弹框和落盘失败均不能舍弃原稿，只有本人确认才清图', async () => {
  const s = setup();
  const first = await s.enqueue();
  s.api.respond = () => s.fail(400, 30003);
  await s.queue.sync();
  let modal;
  s.uni.showModal = (options) => {
    modal = options;
  };
  s.component().confirm();
  await modal.success({ confirm: false });
  assert.equal(s.queue.pending, 1);
  s.user.draftScope = 'second';
  await modal.success({ confirm: true });
  assert.equal(s.queue.pending, 1);
  s.user.profile.userId = id(9);
  assert.equal(s.queue.corrections.length, 0);
  assert.throws(() => s.queue.discard(first, 'second'), /变更/);
  s.user.profile.userId = id(1);
  const scope = s.queue.corrections[0].scope;
  const stores = s.user.stores;
  s.user.stores = [];
  assert.equal(s.queue.corrections.length, 0);
  assert.throws(() => s.queue.resend(first, scope, id(6)), /权限/);
  s.user.stores = stores;
  const write = s.uni.setStorageSync;
  s.uni.setStorageSync = (key, data) => {
    if (key === KEY) throw new Error('quota');
    write(key, data);
  };
  assert.throws(() => s.queue.resend(first, scope, id(6)), /保存失败/);
  assert.throws(() => s.queue.discard(first, scope), /保存失败/);
  assert.deepEqual(s.removed, []);
  s.uni.setStorageSync = write;
  const queue = s.restart();
  assert.equal(queue.waitingCount, 1);
  s.component().confirm();
  await modal.success({ confirm: true });
  assert.deepEqual(s.removed, ['photo']);
  assert.equal(queue.pending, 0);
  assert.equal(s.calls.length, 1);
  assert.deepEqual(s.saved.get(KEY), []);
});

test('巡查超时后按原输入重放，明确已移交只提示、清图，后续单正常受理', async () => {
  const s = setup();
  const first = await s.enqueue('B', 'ONSITE');
  const next = await s.enqueue('A', '', []);
  const ok = s.api.respond;
  s.api.respond = () => s.fail(0, 50000);
  await s.queue.sync();
  assert.equal(s.calls.length, 1);
  const queue = s.restart();
  const receipts = [];
  const stop = vue.watch(
    () => queue.receipt,
    (row) => receipts.push(row),
    { flush: 'sync' },
  );
  s.api.respond = (body) => (body.client_msg_id === first ? s.fail(409, 30004) : ok(body));
  const removeSavedFile = s.manager.removeSavedFile;
  s.manager.removeSavedFile = ({ fail }) => fail({ errMsg: 'busy' });
  await queue.sync();
  stop();
  assert.deepEqual(s.calls[1], s.calls[0]);
  assert.equal(s.calls[1].url, '/inspections');
  assert.deepEqual(s.toasts, ['巡查已移交']);
  assert.deepEqual(
    receipts.map((r) => r.clientId),
    [next],
  );
  assert.equal(queue.pending, 0);
  assert.equal(queue.cleaning, true);
  s.manager.removeSavedFile = removeSavedFile;
  await s.restart().sync();
  assert.equal(s.calls.length, 3);
  assert.deepEqual(s.removed, ['photo']);
  assert.deepEqual(s.saved.get(KEY), []);
});

test('错误接口、上传阶段、无指定人、普通拒绝、错配状态码均保留原输入和队列顺序', async () => {
  for (const [stream, choice, status, code, upload] of [
    ['A', id(5), 400, 30003, true],
    ['B', 'REMOTE', 409, 30004, true],
    ['A', '', 400, 30003],
    ['A', id(5), 400, 10000],
    ['A', id(5), 409, 30004],
    ['A', id(5), 403, 30003],
    ['B', 'ONSITE', 400, 30003],
    ['B', 'ONSITE', 403, 30004],
    ['B', 'ONSITE', 409, 10005],
  ]) {
    const s = setup();
    const first = await s.enqueue(stream, choice);
    await s.enqueue('A', '', []);
    if (upload) s.files.uploadPrivateImage = () => s.fail(status, code);
    else s.api.respond = () => s.fail(status, code);
    await s.queue.sync();
    assert.equal(s.queue.pending, 2);
    assert.equal(s.queue.waitingCount, 0);
    assert.equal(s.saved.get(KEY)[0].id, first);
    assert.equal(s.saved.get(KEY)[0].reportChoice, choice || undefined);
    assert.equal(s.calls.length, upload ? 0 : 1);
    assert.equal(s.queue.receipt, undefined);
    assert.deepEqual(s.removed, []);
    assert.deepEqual(s.toasts, []);
  }
});

test('处理结果写盘失败保留原请求，换号后迟到的响应不能改写旧队列或弹出提示', async () => {
  for (const stream of ['A', 'B']) {
    const s = setup();
    await s.enqueue(stream, stream === 'A' ? id(5) : 'REMOTE');
    const write = s.uni.setStorageSync;
    function reject() {
      return stream === 'A' ? s.fail(400, 30003) : s.fail(409, 30004);
    }
    s.api.respond = () => {
      s.uni.setStorageSync = () => {
        throw new Error('full');
      };
      reject();
    };
    await s.queue.sync();
    assert.match(s.queue.warning, /保存失败/);
    assert.equal(s.queue.pending, 1);
    assert.equal(s.queue.waitingCount, 0);
    s.uni.setStorageSync = write;
    const saved = structuredClone(s.saved.get(KEY));
    s.api.respond = () => {
      s.user.draftScope = 'new';
      s.user.tenantId = id(10);
      reject();
    };
    await s.restart().sync();
    assert.deepEqual(s.calls[1], s.calls[0]);
    assert.deepEqual(s.saved.get(KEY), saved);
    assert.deepEqual(s.toasts, []);
    assert.deepEqual(s.removed, []);
  }
});

test('同步回执按本轮 AI 受理时间计时，旧接口或异常时间回退到创建时间或本机时间', async () => {
  const created = '2026-12-23T02:00:00.000Z';
  const batch = '2026-12-24T08:51:12.500+08:00';
  for (const [time, fallback] of [
    [batch, created],
    [null, created],
    ['bad', created],
    [null, null],
  ]) {
    const s = setup();
    await s.enqueue('B', 'REMOTE', []);
    const ok = s.api.respond;
    s.api.respond = (body) => ({ ...ok(body), ai_batch_started_at: time, created_at: fallback });
    const before = Date.now();
    await s.queue.sync();
    const received = s.queue.receipt.acceptedAt;
    if (fallback) assert.equal(received, Date.parse(time === batch ? batch : created));
    else assert.ok(received >= before && received <= Date.now());
  }
});

test('后台补发保留真实巡查状态，避免重启已结束的解析进度', async () => {
  const s = setup();
  await s.enqueue('B', 'REMOTE', []);
  const ok = s.api.respond;
  s.api.respond = (body) => ({ ...ok(body), ai_status: 'FAILED' });
  await s.queue.sync();
  assert.equal(s.queue.receipt.aiStatus, 'FAILED');
});
