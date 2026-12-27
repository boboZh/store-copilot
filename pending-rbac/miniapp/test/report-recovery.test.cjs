const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setup, tick, input } = require('./report-helper.cjs');

test('巡查补卡超时后回读新卡，阻止连点和串行重发，核对后仍能主动新增同内容卡片', async () => {
  const { open, report, failure } = setup();
  const cards = [{ id: 'existing', ...input }];
  report.inspection = async () => ({
    id: 'record',
    ai_status: 'PENDING_CONFIRM',
    cards: [...cards],
  });
  report.add = async (id, data) => {
    cards.push({ ...data, id: 'card' + cards.length });
    if (cards.length === 2) throw failure(0);
  };
  const page = await open('inspections');
  await Promise.all([page.save(input), page.save(input)]);
  assert.equal(page.review.value, 'check');
  assert.equal(page.row.value.cards.length, 2);
  await page.save(input);
  assert.equal(cards.length, 2);
  page.closeReview();
  assert.equal(page.editing.value, '');
  page.edit('new');
  await page.save(input);
  assert.equal(page.row.value.cards.length, 3);
});

test('记事归类回执丢失后按 MANUAL 关闭表单，旧点击不会重复计损', async () => {
  const { open, report, failure } = setup();
  let writes = 0;
  report.memo = async () => ({
    id: 'record',
    ai_status: writes ? 'MANUAL' : 'FAILED',
    cards: writes ? [{ id: 'loss' }] : [],
    content_text: '西瓜报损',
  });
  report.classify = async () => {
    writes++;
    throw failure(502);
  };
  const page = await open('memos');
  await page.classify(input);
  assert.equal(page.row.value.ai_status, 'MANUAL');
  assert.equal(page.manual.value, false);
  assert.ok(page.finishReview());
  await page.classify(input);
  assert.equal(writes, 1);
});

for (const kind of ['inspections', 'memos']) {
  test(kind + ' 回读失败保留编辑状态，成功核对未保存后才可继续提交', async () => {
    const { open, report, failure } = setup();
    let reads = 0;
    let writes = 0;
    report.inspection = report.memo = async () => {
      if (++reads === 2) throw failure(0);
      return { id: 'record', ai_status: 'FAILED', content_text: '西瓜报损', cards: [] };
    };
    report.add = report.classify = async () => {
      if (++writes === 1) throw failure(408);
      throw failure(400);
    };
    const page = await open(kind);
    const write = page.classify || page.save;
    const before = page.row.value;
    await write(input);
    assert.equal(page.row.value, before);
    assert.ok(page.manual?.value || page.editing?.value === 'new');
    assert.equal(page.review.value, 'refresh');
    assert.equal(page.finishReview(), false);
    await write(input);
    assert.equal(writes, 1);
    await page.reload();
    await write(input);
    assert.equal(writes, 1);
    assert.ok(page.finishReview());
    await write(input);
    assert.equal(writes, 2);
    assert.equal(page.review.value, '');
    assert.equal(page.error.value, '请求失败');
    assert.equal(reads, 3);
  });
}

test('核对期间离页丢弃过期读取，返回后权限撤销清空数据', async () => {
  const { open, report, failure, hooks } = setup();
  const record = { id: 'record', ai_status: 'FAILED', cards: [], content_text: '记事' };
  const pending = Promise.withResolvers();
  let reads = 0;
  report.memo = async () => {
    reads++;
    if (reads === 1) return record;
    if (reads === 2) return pending.promise;
    throw failure(403);
  };
  report.classify = async () => {
    throw failure(0);
  };
  const page = await open('memos');
  const writing = page.classify(input);
  await tick();
  hooks.hide();
  hooks.show();
  await tick();
  pending.resolve(record);
  await writing;
  assert.equal(reads, 3);
  assert.equal(page.row.value, undefined);
  assert.equal(page.review.value, '');
  assert.equal(page.busy.value, false);
});

test('首页联网返回刷新督导门店角标，保留巡查摘要，忽略过期身份错误', async () => {
  const { load, user, app, progress, hooks, toasts } = setup();
  let summaries = 0;
  let requests = 0;
  progress.refresh = async () => summaries++;
  user.reloadProfile = async () => {
    user.currentStore.lossFrequencyAlert = ++requests === 1;
  };
  load('pages/home/index.vue');
  await hooks.show();
  assert.equal(user.currentStore.lossFrequencyAlert, true);
  await hooks.show();
  assert.equal(user.currentStore.lossFrequencyAlert, false);
  app.isConnected = false;
  await hooks.show();
  app.isConnected = true;
  user.currentStore.roles = ['STAFF'];
  await hooks.show();
  assert.equal(requests, 2);
  assert.equal(summaries, 4);
  user.currentStore.roles = ['SUPERVISOR'];
  user.reloadProfile = async () => {
    throw new Error('断网');
  };
  await hooks.show();
  assert.equal(toasts.length, 1);
  const pending = Promise.withResolvers();
  user.reloadProfile = () => pending.promise;
  const stale = hooks.show();
  user.draftScope = 'another tenant';
  pending.reject(new Error('切换企业'));
  await stale;
  assert.equal(toasts.length, 1);
});

for (const operation of ['编辑', '剔除']) {
  test('巡查' + operation + '丢回执后，必须回读并核对才能按实际卡片派单', async () => {
    const { open, report, failure } = setup();
    let reads = 0;
    let writes = 0;
    let confirms = 0;
    const original = { id: 'existing', ...input, card_status: 'PENDING_CONFIRM' };
    let saved = original;
    report.inspection = async () => {
      if (++reads === 2) throw failure(0);
      return { id: 'record', ai_status: 'PENDING_CONFIRM', cards: [saved] };
    };
    report.edit = async (id, cardId, patch) => {
      assert.equal(id, 'record');
      assert.equal(cardId, original.id);
      writes++;
      saved = { ...original, ...patch };
      throw failure(502);
    };
    report.confirm = async () => {
      confirms++;
    };
    const page = await open('inspections');
    page.cancel();
    if (operation === '编辑') {
      page.edit(original.id);
      await page.save({ ...input, summary: '编辑后的摘要' });
    } else await page.discard(original.id);
    assert.equal(page.review.value, 'refresh');
    assert.equal(page.row.value.cards[0], original);
    assert.equal(page.finishReview(), false);
    await page.confirm();
    assert.equal(confirms, 0);
    await page.reload();
    assert.equal(page.review.value, 'check');
    if (operation === '编辑') assert.equal(page.cards.value[0].summary, '编辑后的摘要');
    else assert.equal(page.cards.value.length, 0);
    await page.confirm();
    assert.equal(confirms, 0);
    await page.discard(original.id);
    assert.equal(writes, 1);
    page.closeReview();
    await page.confirm();
    assert.equal(confirms, 1);
  });
}

for (const kind of ['memos', 'inspections']) {
  test(kind + ' 重试解析丢回执后回读已有卡片，阻止按失败状态重复归类', async () => {
    const { open, report, failure } = setup();
    let retried = false;
    const status = kind === 'memos' ? 'SUCCESS' : 'PENDING_CONFIRM';
    report.memo = report.inspection = async () => ({
      id: 'record',
      ai_status: retried ? status : 'FAILED',
      cards: retried ? [{ id: 'loss' }] : [],
      content_text: '西瓜报损',
    });
    report.retryMemo = report.retryInspection = async () => {
      retried = true;
      throw failure(kind === 'memos' ? 0 : 409);
    };
    const page = await open(kind);
    if (kind === 'memos') page.manual.value = false;
    else page.cancel();
    await page.retry();
    assert.equal(page.row.value.ai_status, status);
    assert.equal(page.row.value.cards[0].id, 'loss');
    assert.equal(page.busy.value, false);
    if (kind === 'memos') {
      let writes = 0;
      report.classify = async () => writes++;
      page.manual.value = true;
      await page.classify(input);
      assert.equal(writes, 0);
    }
  });
}

test('重试解析回执和回读均失败时，不能继续用旧状态提交，刷新后可恢复', async () => {
  const { open, report, failure } = setup();
  let reads = 0;
  report.memo = async () => {
    if (++reads === 2) throw failure(0);
    return { id: 'record', ai_status: 'FAILED', cards: [], content_text: '记事' };
  };
  report.retryMemo = async () => {
    throw failure(502);
  };
  const page = await open('memos');
  page.manual.value = false;
  await page.retry();
  assert.ok(!page.row.value || page.stale.value);
  assert.ok(page.error.value);
  await page.reload();
  assert.equal(page.row.value.ai_status, 'FAILED');
  assert.equal(page.ready.value, true);
});

test('重试解析被拒绝时保留明确错误，撤权时立即清空详情', async () => {
  const { open, report, failure } = setup();
  let reads = 0;
  report.memo = async () => {
    reads++;
    return { id: 'record', ai_status: 'FAILED', cards: [], content_text: '记事' };
  };
  const page = await open('memos');
  page.manual.value = false;
  for (const status of [429, 403]) {
    report.retryMemo = async () => {
      throw failure(status);
    };
    await page.retry();
    assert.ok(page.error.value);
    assert.equal(!!page.row.value, status === 429);
    assert.equal(reads, 1);
  }
});
