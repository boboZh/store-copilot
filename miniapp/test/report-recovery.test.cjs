const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setup, tick, input } = require('./report-helper.cjs');

test('工作台下钻和慢速返回保留布局，复验后才可录入，离开后忽略迟到结果', async () => {
  const { load, user, hooks, uni } = setup();
  const routes = [];
  uni.navigateTo = ({ url }) => routes.push(url);
  user.currentRole = 'manager';
  user.canDraft = () => true;
  user.reloadProfile = async () => {};
  const page = load('pages/home/index.vue', 'hasStore, ready, record, emptyMessage');
  await hooks.show();
  assert.equal(page.ready.value, true);
  hooks.hide();
  assert.equal(page.hasStore.value, true);
  assert.equal(page.ready.value, false);

  const pending = Promise.withResolvers();
  user.reloadProfile = () => pending.promise;
  const returning = hooks.show();
  await tick();
  assert.equal(page.hasStore.value, true);
  page.record();
  assert.deepEqual(routes, []);
  pending.resolve();
  await returning;
  page.record();
  assert.deepEqual(routes, ['/pages/voice/index']);
  hooks.hide();
  assert.equal(page.hasStore.value, true);

  const stale = hooks.show();
  hooks.hide();
  await stale;
  assert.equal(page.ready.value, false);
  user.paused = true;
  assert.equal(page.hasStore.value, false);
  assert.match(page.emptyMessage.value, /重试/);
  user.paused = false;
  user.switching = true;
  assert.equal(page.hasStore.value, false);
  assert.match(page.emptyMessage.value, /切换待确认/);
});

test('工作台隐藏时停读待办和未读数，恢复后重新取数', async () => {
  const { load, modules, user } = setup();
  const props = modules.vue.reactive({ active: false });
  const bindings = { defineProps: () => props };
  let tasks = 0,
    notices = 0;
  modules.vue = { ...modules.vue, onUnmounted() {} };
  modules['../todo/presentation'] = { useClock: () => 0 };
  modules['@/api/actions'] = {
    fetchActions: async () => ({ items: [{ id: String(++tasks) }], next_cursor: null }),
  };
  modules['@/api/notifications'] = {
    fetchNotices: async () => ({ unread_count: ++notices }),
  };
  const list = load('pages/home/HomeTasks.vue', 'rows', bindings);
  const bell = load('pages/home/NoticeBell.vue', 'unread', bindings);
  assert.deepEqual([tasks, notices], [0, 0]);
  props.active = true;
  await tick();
  props.active = false;
  await tick();
  modules['../todo/responsibility'].transferRevision.value++;
  await tick();
  assert.deepEqual([tasks, notices], [1, 1]);
  assert.equal(list.rows.value[0].id, '1');
  assert.equal(bell.unread.value, 1);
  user.viewEpoch = 1;
  assert.deepEqual(list.rows.value, []);
  assert.equal(bell.unread.value, undefined);
  props.active = true;
  await tick();
  assert.deepEqual(list.rows.value, [{ id: '2' }]);
  assert.equal(bell.unread.value, 2);
});

test('共用列表下钻保留画面，忽略迟到分页，权限变化立即清空', async () => {
  const { load, modules, hooks, user } = setup();
  modules['@dcloudio/uni-app'].onReachBottom = () => {};
  const { useList } = load('pages/report/use-list.ts');
  const pending = Promise.withResolvers();
  const list = useList(async (cursor) =>
    cursor ? pending.promise : { items: [{ id: 'one' }], next_cursor: 'next' },
  );
  hooks.show();
  await tick();
  const more = list.load(true);
  hooks.hide();
  pending.resolve({ items: [{ id: 'two' }], next_cursor: null });
  await more;
  assert.deepEqual(list.rows.value, [{ id: 'one' }]);
  user.viewEpoch = 1;
  assert.deepEqual(list.rows.value, []);
});

test('巡查列表下钻保留待确认记录，隐藏后不再分页，返回刷新原筛选', async () => {
  const { load, modules, hooks, report } = setup();
  modules['@dcloudio/uni-app'].onReachBottom = (fn) => (hooks.bottom = fn);
  modules['../report/use-list'] = load('pages/report/use-list.ts');
  const calls = [];
  report.inspections = async (status, cursor) => {
    calls.push([status, cursor]);
    return { items: [{ id: String(calls.length) }], next_cursor: 'next' };
  };
  const page = load('pages/inspections/index.vue', 'rows');
  hooks.load({ pending: '1' });
  hooks.show();
  await tick();
  hooks.hide();
  hooks.bottom();
  await tick();
  assert.deepEqual(page.rows.value, [{ id: '1' }]);
  hooks.show();
  await tick();
  assert.deepEqual(calls, [['PENDING_CONFIRM', undefined], ['PENDING_CONFIRM', undefined]]);
  assert.deepEqual(page.rows.value, [{ id: '2' }]);
});

test('首页联网返回刷新督导门店角标，保留巡查摘要，忽略过期身份错误', async () => {
  const { load, user, app, progress, hooks, toasts } = setup();
  user.can = () => true;
  progress.canInspect = true;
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
  progress.canInspect = false;
  await hooks.show();
  assert.equal(requests, 3);
  assert.equal(summaries, 2);
  progress.canInspect = true;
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

test('首页普通待办和关注列表分别取权，仅关注读权也不能借用普通待办', async () => {
  for (const permissions of [[], ['action.read'], ['action.attention.read']]) {
    const { load, user, modules } = setup();
    const calls = [];
    let hide;
    user.can = (code) => permissions.includes(code);
    modules.vue = {
      ...modules.vue,
      onUnmounted: (fn) => (hide = fn),
    };
    modules['../todo/presentation'] = { useClock: () => 0 };
    modules['@/api/actions'] = {
      fetchActions: async (view) => {
        calls.push(view);
        return { items: [], next_cursor: null };
      },
    };
    const page = load('pages/home/HomeTasks.vue', 'select', { defineProps: () => ({ active: true }) });
    await tick();
    if (permissions.includes('action.attention.read')) page.select(true);
    await tick();
    hide();
    assert.deepEqual(
      calls,
      permissions.length === 0
        ? []
        : permissions[0] === 'action.read'
          ? ['MINE']
          : ['ATTENTION', 'FOLLOWING'],
    );
  }
});

test('消息角标无权限不读，撤权后迟到计数不可见', async () => {
  const { load, user, modules } = setup();
  const response = Promise.withResolvers();
  let calls = 0;
  user.can = () => false;
  modules['@/api/notifications'] = {
    fetchNotices: () => {
      calls++;
      return response.promise;
    },
  };
  const bell = load('pages/home/NoticeBell.vue', 'unread', { defineProps: () => ({ active: true }) });
  assert.equal(calls, 0);
  user.can = (code) => code === 'notification.read';
  await tick();
  assert.equal(calls, 1);
  user.can = () => false;
  await tick();
  response.resolve({ unread_count: 8 });
  await tick();
  assert.equal(bell.unread.value, undefined);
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

for (const kind of ['memos']) {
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

for (const kind of ['inspections']) {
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

function recoverySession() {
  const fixture = setup();
  const { load, user, modules } = fixture;
  Object.assign(user, {
    profile: {
      membershipId: 'reviewer',
      currentRoleId: 'role',
      sessionRef: 'login',
      contextVersion: '1',
      grantId: 'grant',
      access: 'AUTHORIZED',
      permissions: ['action.plan.create'],
      stores: [{ storeId: 'store' }],
    },
    token: 'token',
    viewEpoch: 1,
    paused: false,
    pause() {
      user.paused = true;
      user.viewEpoch++;
    },
    checkScope(scope) {
      assert.equal(scope, user.draftScope);
    },
    checkView(epoch) {
      assert.equal(epoch, user.viewEpoch);
      assert.equal(user.paused, false);
    },
    accessToken: async () => user.token,
    reloadProfile: async () => {
      user.paused = false;
    },
  });
  modules['@/api/profile'] = { contextHeaders: () => ({}) };
  modules['./transport'] = {};
  modules['@/utils/request'] = load('utils/request.ts');
  modules.vue = { ...modules.vue, onBeforeUnmount() {}, onMounted() {}, onUnmounted() {} };
  return fixture;
}

async function memoDetail({ load, report, hooks }) {
  const card = { id: 'card', summary: '记事', canConvertToAction: true };
  report.readMemo = async () => ({ id: 'record', store_id: 'store', cards: [card] });
  report.memo = (id) => report.readMemo(id);
  const page = load(
    'pages/memos/detail.vue',
    'row,busy,stale,converting,suspended,retrySession,reload,uncertain,review,finishReview',
  );
  hooks.load({ id: 'record' });
  hooks.show();
  await tick();
  page.converting.value = card.id;
  return page;
}

test('暂停时保留转单，复验并回读通过后才显示，迟到的旧响应不能撤销恢复结果', async () => {
  const fixture = recoverySession();
  const { report, user, failure } = fixture;
  const page = await memoDetail(fixture);
  const old = Promise.withResolvers();
  report.readMemo = () => old.promise;
  const earlier = page.reload();
  user.pause();
  assert.ok(page.suspended.value);
  assert.equal(page.converting.value, 'card');
  report.readMemo = async () => {
    assert.equal(user.paused, false);
    assert.ok(page.suspended.value);
    throw failure(0);
  };
  await page.retrySession();
  assert.ok(page.suspended.value);
  report.readMemo = async () => ({ ...page.row.value, content_text: '最新' });
  await page.retrySession();
  assert.equal(page.suspended.value, false);
  old.reject(failure(403));
  await earlier;
  assert.equal(page.row.value.content_text, '最新');
  assert.equal(page.converting.value, 'card');
});

test('暂停期间会话、任职、门店、角色、授权、版本变化或回读无权均清空表单', async () => {
  for (const field of [
    'sessionRef',
    'membershipId',
    'currentRoleId',
    'grantId',
    'contextVersion',
    'currentStoreId',
    'denied',
  ]) {
    const fixture = recoverySession();
    const { user, report, failure } = fixture;
    const page = await memoDetail(fixture);
    user.pause();
    user.reloadProfile = async () => {
      if (field === 'currentStoreId') user.currentStoreId = 'other';
      else if (field !== 'denied') user.profile[field] = 'changed';
      user.paused = false;
    };
    let reads = 0;
    report.readMemo = async () => {
      reads++;
      throw failure(403);
    };
    await page.retrySession();
    assert.equal(page.converting.value, '', field);
    assert.equal(page.row.value, undefined, field);
    assert.equal(reads, field === 'denied' ? 1 : 0, field);
  }
});

test('转单超时保留人工改选、文字、期限及补图，未核对不允许预览，已有待办后清空', async () => {
  const fixture = recoverySession();
  const { load, report, modules, failure } = fixture;
  const page = await memoDetail(fixture);
  modules['@/features/voice/images'] = {};
  modules['@/api/files'] = {};
  const people = ['a', 'b'].map((membership_id) => ({ membership_id }));
  report.options = async () => ({
    assignees: people,
    reviewers: people,
    default_deadline_at: '默认',
  });
  const previews = [];
  report.preview = async (_, id, payload) => {
    previews.push(payload);
    return { confirmation_id: 'first', expires_at: Date.now() };
  };
  report.convert = async () => {
    throw failure(0);
  };
  const form = load(
    'pages/memos/ConvertForm.vue',
    'load,confirm,title,description,owner,reviewer,deadline,extra',
    {
      defineProps: () => ({
        card: page.row.value.cards[0],
        get disabled() {
          return page.busy.value || page.stale.value || !!page.review.value;
        },
      }),
      defineEmits: () => (name) => {
        assert.equal(name, 'uncertain');
        page.uncertain();
      },
    },
  );
  await form.load();
  form.title.value = '自拟标题';
  form.description.value = '人工说明';
  form.owner.value = form.reviewer.value = 'b';
  form.deadline.value = '新日期';
  form.extra.value = [{ path: '补图', key: 'photo' }];
  await form.confirm();
  await tick();
  assert.equal(page.review.value, 'check');
  assert.equal(page.converting.value, 'card');
  await form.confirm();
  assert.equal(previews.length, 1);
  assert.ok(page.finishReview());
  await tick();
  await form.confirm();
  assert.equal(previews.length, 2);
  assert.deepEqual(previews[1], previews[0]);
  report.readMemo = async () => ({
    ...page.row.value,
    cards: [{ ...page.row.value.cards[0], action_item_id: 'new' }],
  });
  await page.uncertain();
  assert.equal(page.converting.value, '');
});

async function nextPlan(fixture, selected = []) {
  const { load, modules, report, hooks } = fixture;
  const item = {
    id: 'record',
    allowed_operations: ['action.plan.create'],
    action_type: 'ACTION_PLAN',
    status: 'DONE',
    logs: [{ meta: { operation: 'REVIEW_COMPLETE' }, content_text: '结论' }],
    title: '计划',
    description: '内容',
    store_id: 'store',
    free_keywords: [],
    category_id: 'category',
    tag_items: selected,
    reviewer_membership_id: 'reviewer',
  };
  modules['@/api/actions'] = {};
  modules['./responsibility'] = { isTransferring: () => false };
  modules['./verification'] = {};
  modules['./presentation'] = { useClock: () => ({ value: Date.now() }), reviewDue: () => false };
  modules['./read'] = { readAction: async () => ({ ...item }) };
  const page = load(
    'pages/todo/detail.vue',
    'row,blocked,suspended,retrySession,showNext,nextIntent',
  );
  hooks.load({ id: 'record' });
  hooks.show();
  await tick();
  page.nextIntent.value = '结论';
  let id = 0;
  modules['./submission-id'] = { submissionId: async () => String(++id) };
  report.preview = async () => ({ confirmation_id: 'confirmation', summary: { items: [] } });
  const form = load(
    'pages/todo/NextPlan.vue',
    'title,assignee,date,save,uncertain,pending,locked,error',
    {
      defineProps: () => ({
        get item() {
          return page.row.value;
        },
        get suspended() {
          return page.suspended.value;
        },
        get disabled() {
          return page.blocked.value;
        },
      }),
      defineEmits: () => () => {},
    },
  );
  await tick();
  form.assignee.value = 'actor';
  form.date.value = '2027-02-01T00:00:00+08:00';
  form.title.value = '改过的标题';
  return { page, form };
}

for (const status of [429, 503]) {
  test('下一轮经请求拦截器暂停 ' + status + '，恢复后仅按原确认及原提交标识重放', async () => {
    const fixture = recoverySession();
    const { modules, report, failure } = fixture;
    const bodies = [];
    let tagReads = 0;
    report.tags = async () => {
      tagReads++;
      return [{ id: 'category', items: [] }];
    };
    modules['./transport'].send = async (options) => {
      if (options.method === 'GET') return { assignees: [{ membership_id: 'actor' }] };
      bodies.push(options.data);
      if (bodies.length === 1) throw failure(status);
      return { id: 'created' };
    };
    const { page, form } = await nextPlan(fixture);
    await form.save();
    await form.save();
    await tick();
    assert.ok(page.suspended.value);
    assert.ok(page.showNext.value);
    assert.ok(form.uncertain.value);
    await page.retrySession();
    await tick();
    assert.equal(page.suspended.value, false);
    assert.ok(page.showNext.value);
    assert.ok(form.locked.value);
    assert.equal(form.title.value, '改过的标题');
    assert.equal(bodies.length, 1);
    await form.save();
    assert.equal(bodies.length, 2);
    assert.deepEqual(bodies[1], bodies[0]);
    assert.equal(tagReads, 1);
  });
}

test('下一轮预览后重验已选标签，改名或失效均不能用旧预览提交', async () => {
  for (const latest of [[], [{ id: 'tag', name: '改名' }], [{ id: 'tag', name: '原名' }]]) {
    const fixture = recoverySession();
    const { report, modules } = fixture;
    const selected = [{ id: 'tag', name: '原名' }];
    let reads = 0;
    report.tags = async () => [{ id: 'category', items: ++reads === 1 ? selected : latest }];
    modules['./transport'].send = async () => ({ assignees: [{ membership_id: 'actor' }] });
    const { form } = await nextPlan(fixture, selected);
    await form.save();
    assert.equal(reads, 2);
    assert.equal(!!form.pending.value, latest[0]?.name === '原名');
    if (!form.pending.value) assert.match(form.error.value, /标签/);
  }
});

test('下一轮预览中暂停，保留改选并复查候选，迟到预览不能替换新的确认', async () => {
  const fixture = recoverySession();
  const { modules, report, user } = fixture;
  let queries = 0;
  modules['./transport'].send = async () => {
    queries++;
    return { assignees: [{ membership_id: 'actor' }] };
  };
  const { page, form } = await nextPlan(fixture);
  const old = Promise.withResolvers();
  const ids = [];
  report.preview = async (_, source, body) => {
    ids.push(body.client_msg_id);
    return ids.length === 1 ? old.promise : { confirmation_id: 'fresh' };
  };
  const first = form.save();
  await tick();
  user.pause();
  await tick();
  await page.retrySession();
  await tick();
  assert.equal(form.pending.value, undefined);
  assert.equal(form.assignee.value, 'actor');
  assert.equal(queries, 2);
  await form.save();
  old.resolve({ confirmation_id: 'old' });
  await first;
  assert.deepEqual(ids, ['1', '1']);
  assert.equal(form.pending.value.preview.confirmation_id, 'fresh');
});

for (const status of [429, 503]) {
  test('列表遇 ' + status + ' 显示暂停，复验成功从首页重查，离开页面不重发', async () => {
    const { modules, load, hooks, user, failure } = recoverySession();
    modules['@dcloudio/uni-app'].onReachBottom = () => {};
    const { useList } = load('pages/report/use-list.ts');
    const calls = [];
    modules['./transport'].send = async (options) => {
      calls.push(options.data.cursor);
      if (options.data.cursor) throw failure(status);
      return { items: [{ id: 'new' }], next_cursor: 'more' };
    };
    const list = useList((cursor) => modules['@/utils/request'].http.get('/actions', { cursor }));
    hooks.show();
    await tick();
    await list.load(true);
    await tick();
    assert.equal(user.paused, true);
    assert.deepEqual(list.rows.value, []);
    assert.equal(list.next.value, null);
    assert.match(list.error.value, /重试|核验/);
    await list.load();
    assert.equal(user.paused, false);
    assert.equal(list.error.value, '');
    assert.deepEqual(list.rows.value, [{ id: 'new' }]);
    assert.deepEqual(calls, [undefined, 'more', undefined]);
    user.pause();
    await tick();
    const waiting = Promise.withResolvers();
    user.reloadProfile = () => waiting.promise;
    const pending = list.load();
    hooks.hide();
    user.paused = false;
    waiting.resolve();
    await pending;
    assert.equal(calls.length, 3);
    assert.deepEqual(list.rows.value, []);
  });
}

test('列表首次加载失败时保留暂停提示，复验切换门店后不再使用旧请求', async () => {
  const { modules, load, hooks, user, failure } = recoverySession();
  modules['@dcloudio/uni-app'].onReachBottom = () => {};
  const { useList } = load('pages/report/use-list.ts');
  let reads = 0;
  modules['./transport'].send = async () => {
    reads++;
    throw failure(503);
  };
  const list = useList(() => modules['@/utils/request'].http.get('/inspections'));
  hooks.show();
  await tick();
  assert.equal(user.paused, true);
  assert.match(list.error.value, /重试|核验/);
  user.reloadProfile = async () => {
    user.currentStoreId = 'other';
    user.viewEpoch++;
    user.paused = false;
  };
  await list.load();
  assert.equal(reads, 1);
  assert.deepEqual(list.rows.value, []);
  assert.ok(list.error.value);
});

test('转派候选持续不可用时，初次进入和复验后可独立办理延期', async () => {
  const { load, modules, user, failure } = recoverySession();
  const item = {
    id: 'record',
    action_type: 'COMPLIANCE_FIX',
    allowed_operations: ['action.transfer', 'action.defer'],
    canDefer: true,
  };
  let requests = 0;
  modules['./transport'].send = async () => {
    requests++;
    throw failure(503);
  };
  const mount = () =>
    load('pages/todo/ResponsibilityEditor.vue', 'open,mode', {
      defineProps: () => ({ item }),
      defineEmits: () => () => {},
    });
  const page = mount();
  await tick();
  assert.equal(requests, 0);
  await page.open('transfer');
  await tick();
  assert.equal(requests, 1);
  assert.equal(user.paused, true);
  await user.reloadProfile();
  const restored = mount();
  await tick();
  await restored.open('defer');
  assert.equal(restored.mode.value, 'defer');
  assert.equal(user.paused, false);
  assert.equal(requests, 1);
});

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

test('同一视角消息数与铃铛一致，切换后迟到的标读不跳转，失权不再加载', async () => {
  const { load, user, modules, hooks } = setup();
  const marked = Promise.withResolvers();
  const rows = [
    { id: 'one', is_read: false },
    { id: 'two', is_read: false },
  ];
  let reads = 0,
    marks = 0;
  user.checkScope = () => {};
  modules['@dcloudio/uni-app'].onReachBottom = () => {};
  modules['../report/use-list'] = load('pages/report/use-list.ts');
  modules['@/api/notifications'] = {
    fetchNotices: async () => {
      reads++;
      return { items: rows, unread_count: 2, next_cursor: null };
    },
    destination: () => '/pages/todo/detail?id=one',
    markRead: () => {
      marks++;
      return marked.promise;
    },
  };
  const bell = load('pages/home/NoticeBell.vue', 'unread', { defineProps: () => ({ active: true }) });
  const page = load('pages/notifications/index.vue', 'rows,open,problem');
  hooks.show();
  await tick();
  assert.equal(bell.unread.value, 2);
  assert.equal(page.rows.value.length, bell.unread.value);
  const late = page.open(rows[0]);
  assert.equal(marks, 1);
  user.can = () => false;
  user.viewEpoch = 1;
  marked.resolve();
  await late;
  hooks.show();
  await tick();
  assert.equal(page.rows.value.length, 0);
  assert.equal(bell.unread.value, undefined);
  assert.equal(page.problem.value, '');
  assert.equal(reads, 2);
});

test('微信待办链接拒绝跨企或缺任职，回前台重读原单，交接撤权清除旧内容', async () => {
  for (const mode of ['foreign', 'missing', 'active', 'switch']) {
    const { hooks, user, modules, failure } = setup();
    user.profile = { tenantId: 'record', membershipId: mode === 'missing' ? null : 'record' };
    let reads = 0;
    const view = modules['../report/use-record'].useRecord(
      async (id) => {
        if (++reads > 1) throw failure(403);
        return { id };
      },
      () => {},
      () => {},
    );
    hooks.load({ id: 'record', tenant: mode === 'foreign' ? 'other' : 'record' });
    hooks.show();
    await tick();
    if (mode === 'foreign' || mode === 'missing') {
      assert.equal(reads, 0);
    } else {
      assert.equal(view.row.value.id, 'record');
      hooks.hide();
      if (mode === 'switch') user.profile.membershipId = 'another';
      hooks.show();
      await tick();
      assert.equal(reads, mode === 'switch' ? 1 : 2);
    }
    assert.equal(view.row.value, undefined);
  }
});

function coldLink() {
  const { user, hooks, modules, failure } = recoverySession();
  Object.assign(user, {
    tenantId: 'record',
    profile: null,
    isLoggedIn: false,
    currentStoreId: '',
    partition: '',
  });
  const reads = [];
  const view = modules['../report/use-record'].useRecord(
    async (id) => {
      reads.push(id);
      return { id };
    },
    () => {},
    () => {},
  );
  function restore(profile = {}) {
    // /me 可能同时更新本地视图代次、门店和授权分区。
    user.viewEpoch++;
    user.profile = { tenantId: 'record', membershipId: 'record', ...profile };
    user.currentStoreId = 'store';
    user.partition = 'partition';
    user.isLoggedIn = true;
    user.paused = false;
  }
  function open(query = { id: 'record', tenant: 'record' }) {
    hooks.load(query);
    hooks.show();
  }
  return { user, hooks, failure, reads, view, restore, open };
}

test('微信待办冷启动只复验一次原会话，完成后读取原单并固定身份', async () => {
  const { user, hooks, reads, view, restore, open } = coldLink();
  const pending = Promise.withResolvers();
  let checks = 0;
  user.reloadProfile = async () => {
    checks++;
    restore();
    await pending.promise;
  };
  open();
  hooks.show();
  assert.equal(checks, 1);
  assert.equal(view.current(), false);
  assert.deepEqual(reads, []);
  pending.resolve();
  await tick();
  assert.deepEqual(reads, ['record']);
  assert.equal(view.row.value.id, 'record');
  assert.equal(view.current(), true);
  user.profile.membershipId = 'another';
  assert.equal(view.row.value, undefined);
  await view.reload();
  assert.deepEqual(reads, ['record']);
});

test('微信待办冷启动缺会话、跨企、参数无效或普通详情均不触发复验', async () => {
  for (const mode of ['empty', 'foreign', 'switching', 'id', 'tenant', 'ordinary']) {
    const { user, reads, open } = coldLink();
    if (mode === 'empty') user.draftScope = '';
    if (mode === 'foreign') user.tenantId = 'other';
    if (mode === 'switching') user.switching = true;
    let checks = 0;
    user.reloadProfile = async () => checks++;
    open({
      id: mode === 'id' ? '' : 'record',
      tenant: mode === 'ordinary' ? undefined : mode === 'tenant' ? '' : 'record',
    });
    await tick();
    assert.equal(checks, 0, mode);
    assert.deepEqual(reads, [], mode);
  }
});

test('微信待办冷启动复验中换会话、切企、离页或复验结果不匹配均不读原单', async () => {
  for (const mode of ['scope', 'switching', 'hide', 'unload', 'tenant', 'membership', 'session']) {
    const { user, hooks, reads, view, restore, open } = coldLink();
    const pending = Promise.withResolvers();
    user.reloadProfile = () => pending.promise;
    open();
    assert.equal(view.busy.value, true, mode);
    if (mode === 'scope') user.draftScope = 'another';
    if (mode === 'switching') user.switching = true;
    if (mode === 'hide' || mode === 'unload') hooks[mode]();
    restore({
      tenantId: mode === 'tenant' ? 'other' : 'record',
      membershipId: mode === 'membership' ? null : 'record',
    });
    if (mode === 'session') user.profile.sessionRef = 'another';
    pending.resolve();
    await tick();
    assert.equal(view.busy.value, false, mode);
    assert.deepEqual(reads, [], mode);
    assert.equal(view.row.value, undefined, mode);
    if (mode === 'hide') {
      hooks.show();
      await tick();
      assert.deepEqual(reads, ['record']);
    }
  }
});

test('微信待办冷启动复验暂停后可重试，恢复成功只读一次原单', async () => {
  const { user, failure, reads, view, restore, open } = coldLink();
  let checks = 0;
  user.reloadProfile = async () => {
    if (++checks === 1) {
      user.pause();
      throw failure(503);
    }
    restore();
  };
  open();
  await tick();
  assert.ok(view.suspended.value);
  assert.ok(view.error.value);
  assert.equal(view.busy.value, false);
  assert.deepEqual(reads, []);
  await view.retrySession();
  assert.equal(checks, 2);
  assert.equal(view.suspended.value, false);
  assert.equal(view.error.value, '');
  assert.deepEqual(reads, ['record']);
  assert.equal(view.row.value.id, 'record');
});
