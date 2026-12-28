const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setup, tick } = require('./report-helper.cjs');

const start = Date.parse('2026-12-24T10:00:00Z');
const iso = (ms) => new Date(start + ms).toISOString();
const processing = {
  id: 'record',
  raw_text: '巡查',
  cards: [],
  ai_status: 'PROCESSING',
  created_at: iso(-120000),
  ai_batch_started_at: iso(-30000),
};

function clock() {
  const context = setup();
  const { modules, load, user, report } = context;
  const timers = new Map();
  let now = start;
  user.partition = user.draftScope;
  user.can = () => true;
  user.viewEpoch = 1;
  report.summary = async () => ({ count: 0 });
  report.inspection = async () => processing;
  modules.pinia = { defineStore: (_, create) => () => modules.vue.reactive(create()) };
  const queue = modules.vue.reactive({ receipt: undefined });
  modules['@/features/voice/queue'] = { useVoiceQueue: () => queue };
  const globals = {
    wx: { onAppHide() {}, onAppShow() {} },
    Date: class extends Date {
      static now() {
        return now;
      }
    },
    setTimeout(fn, duration) {
      timers.set(fn, now + duration);
      return fn;
    },
    clearTimeout(fn) {
      timers.delete(fn);
    },
  };
  const progress = load('pages/report/progress.ts', '', globals).useProgress();
  modules['../report/progress'] = { useProgress: () => progress };
  async function advance(ms) {
    const until = now + ms;
    while (timers.size) {
      const [fn, at] = [...timers].sort((a, b) => a[1] - b[1])[0];
      if (at > until) break;
      now = at;
      timers.delete(fn);
      await fn();
    }
    now = until;
  }
  modules.vue.watch(
    () => queue.receipt,
    (r) => progress.acceptReceipt(r),
    { flush: 'sync' },
  );
  return { ...context, progress, advance, queue };
}

test('重启读取旧巡查使用本批时钟，重复查看不延长计时，截止后撤下提示', async () => {
  const { progress, advance } = clock();
  const events = [];
  const observe = () => progress.observe(processing, (value) => events.push(value));
  observe();
  await advance(15000);
  observe();
  await advance(14999);
  assert.equal(progress.notices[0].state, 'PROCESSING');
  assert.deepEqual(events, []);
  await advance(1);
  assert.deepEqual(events, [null]);
  assert.equal(progress.notices[0].state, 'LATER');
  await advance(6000);
  assert.equal(progress.notices.length, 0);
});

test('轮询发现跨端重试时替换已有计时器，新批从服务器受理时刻计算', async () => {
  const { report, progress, advance } = clock();
  const newer = { ...processing, ai_batch_started_at: iso(1000) };
  progress.observe(processing, () => {});
  report.inspection = async () => newer;
  await advance(30000);
  assert.equal(progress.notices[0].state, 'PROCESSING');
  await advance(30999);
  assert.equal(progress.notices[0].state, 'PROCESSING');
  await advance(1);
  assert.equal(progress.notices[0].state, 'LATER');
});

test('已有记事跟踪遇到跨端重试详情时替换时钟，兼容缺少批次字段的旧响应', async () => {
  const { report, progress, advance } = clock();
  const legacy = { id: 'memo', ai_status: 'PENDING', created_at: iso(-59000) };
  let expired = 0;
  const onResult = (row) => {
    if (row === null) expired++;
  };
  progress.observe(legacy, onResult);
  await advance(1000);
  assert.equal(expired, 1);
  progress.begin('memo', 'A', start - 57000);
  report.memo = async () => legacy;
  progress.observe({ ...legacy, ai_batch_started_at: iso(-10000) }, onResult);
  await advance(48999);
  assert.equal(expired, 1);
  await advance(1);
  assert.equal(expired, 2);
});

test('回执先开始跟踪时校正到本批受理时间，已满一分钟的批次立即结束等待', () => {
  const { progress } = clock();
  progress.begin('record', 'B', start);
  let expired = 0;
  progress.observe({ ...processing, ai_batch_started_at: iso(-60000) }, (row) => {
    if (row === null) expired++;
  });
  assert.equal(expired, 1);
  assert.equal(progress.notices[0].state, 'LATER');
});

test('后台补发已结束的批次直接展示实际状态，不受 60 秒等待期限影响', async () => {
  const { modules, load, user, report } = setup();
  user.partition = user.draftScope;
  user.can = () => true;
  user.viewEpoch = 1;
  modules.pinia = { defineStore: (_, create) => () => modules.vue.reactive(create()) };
  const queue = modules.vue.reactive({ receipt: undefined });
  modules['@/features/voice/queue'] = { useVoiceQueue: () => queue };
  report.summary = async () => ({ count: 0 });
  let timers = 0;
  const progress = load('pages/report/progress.ts', '', {
    wx: { onAppHide() {}, onAppShow() {} },
    setTimeout() {
      timers++;
      return timers;
    },
    clearTimeout() {},
  }).useProgress();
  modules.vue.watch(
    () => queue.receipt,
    (r) => progress.acceptReceipt(r),
    { flush: 'sync' },
  );
  for (const aiStatus of ['PENDING_CONFIRM', 'FAILED', 'CONFIRMED']) {
    queue.receipt = {
      scope: user.draftScope,
      stream: 'B',
      id: 'record',
      acceptedAt: Date.now() - 120000,
      aiStatus,
    };
    await tick();
    assert.deepEqual(
      progress.notices.map((n) => n.state),
      aiStatus === 'CONFIRMED' ? [] : [aiStatus],
    );
    assert.equal(timers, 0);
  }
});

for (const stream of ['A', 'B']) {
  test(stream + ' 详情已打开时后台补发不取消详情轮询，页面收到完整结果', async () => {
    const { progress, queue, user, report, advance } = clock();
    const events = [];
    const pending =
      stream === 'B'
        ? processing
        : { id: 'record', ai_status: 'PENDING', ai_batch_started_at: iso(-30000) };
    const done = {
      ...pending,
      ai_status: stream === 'B' ? 'PENDING_CONFIRM' : 'SUCCESS',
      cards: [{ id: 'first' }],
    };
    report.memo = report.inspection = async () => done;
    progress.observe(pending, (row) => events.push(row));
    queue.receipt = {
      scope: user.draftScope,
      id: 'record',
      stream,
      aiStatus: done.ai_status,
      acceptedAt: start - 30000,
    };
    await advance(35000);
    assert.deepEqual(events, [done]);
  });
}

test('旧批次终态补发不打断新批，回读失败仍按新批截止', async () => {
  const { progress, queue, user, report, advance, failure } = clock();
  const events = [];
  report.inspection = async () => {
    throw failure(0);
  };
  progress.observe(processing, (row) => events.push(row));
  queue.receipt = {
    scope: user.draftScope,
    id: 'record',
    stream: 'B',
    aiStatus: 'FAILED',
    acceptedAt: start - 120000,
  };
  await advance(29999);
  assert.equal(progress.notices[0].state, 'PROCESSING');
  await advance(1);
  assert.deepEqual(events, [null]);
});

test('接任巡查读权单独可用，切换视角清除摘要和计时器，丢弃迟到摘要', async () => {
  const { user, report, progress, advance } = clock();
  const response = Promise.withResolvers();
  let reads = 0,
    details = 0;
  report.summary = () => {
    reads++;
    return response.promise;
  };
  report.inspection = async () => {
    details++;
    return processing;
  };
  user.can = (code) => code === 'inspection.received.read';
  const refreshing = progress.refresh();
  progress.begin('record', 'B', start);
  assert.equal(progress.canInspect, true);
  user.viewEpoch++;
  user.can = () => false;
  response.resolve({ count: 9 });
  await refreshing;
  await progress.refresh();
  await advance(5000);
  assert.equal(reads, 1);
  assert.equal(details, 0);
  assert.equal(progress.count, undefined);
  assert.equal(progress.notices.length, 0);
});

test('巡查详情首次读取 403 即撤销已有悬浮提示和轮询', async () => {
  const { report, progress, advance, failure, load, hooks } = clock();
  let reads = 0;
  report.inspection = async () => {
    reads++;
    throw failure(403);
  };
  progress.begin('record', 'B', start);
  const page = load('pages/inspections/detail.vue', 'row, error');
  hooks.load({ id: 'record' });
  hooks.show();
  await tick();
  assert.equal(page.row.value, undefined);
  assert.ok(page.error.value);
  assert.equal(progress.notices.length, 0);
  await advance(70000);
  assert.equal(reads, 1);
});

for (const kind of ['memos', 'inspections']) {
  test(kind + ' 手动重试根据接口返回的新批时间开始计时', async () => {
    const { open, report, progress } = setup();
    const starts = [];
    progress.begin = (...args) => starts.push(args);
    report.memo = report.inspection = async () => ({
      id: 'record',
      ai_status: 'FAILED',
      cards: [],
      content_text: '记事',
    });
    report.retryInspection = async () => processing;
    report.retryMemo = async () => ({
      id: 'record',
      ai_status: 'PENDING',
      cards: [],
      ai_batch_started_at: iso(-30000),
    });
    const page = await open(kind);
    if (kind === 'memos') page.manual.value = false;
    else page.cancel();
    await page.retry();
    assert.deepEqual(starts, [['record', kind === 'memos' ? 'A' : 'B', start - 30000]]);
  });
}
