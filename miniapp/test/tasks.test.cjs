const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setup, tick } = require('./report-helper.cjs');
test('待办跨页回读最新验收证据，详情和日志不一致时中止展示', async () => {
  const { load, report, modules } = setup();
  const photos = [{ object_key: 'before' }];
  report.action = async () => ({
    id: 'record',
    images: photos,
    status: 'IN_PROGRESS_OR_VERIFY',
    action_type: 'COMPLIANCE_FIX',
    is_rejected: false,
  });
  const submission = { log_type: 'SUBMIT_VERIFY', images: [{ object_key: 'after' }] };
  modules['@/api/actions'] = {
    fetchLogs: async (id, cursor) =>
      cursor
        ? { items: [submission], next_cursor: null }
        : { items: [{ log_type: 'DEFER' }], next_cursor: 'older' },
  };
  const { readAction } = load('pages/todo/read.ts');
  const data = await readAction('record');
  assert.equal(data.logs[1], submission);
  assert.deepEqual(data.images, photos);
  submission.log_type = 'REJECT';
  await assert.rejects(() => readAction('record'), /重新读取/);
});
test('截止精确到毫秒，已完成不标超期，筹备与整改显示不同复核状态', () => {
  const { load } = setup();
  const { due, statusText } = load('pages/todo/presentation.ts');
  const deadline_at = '2026-12-28T00:00:00+08:00';
  const row = { status: 'IN_PROGRESS_OR_VERIFY', action_type: 'COMPLIANCE_FIX', deadline_at };
  assert.equal(statusText(row), '待验收');
  assert.equal(statusText({ ...row, action_type: 'NEW_STORE_PREP' }), '待复核');
  assert.equal(due(row, Date.parse(deadline_at)).overdue, false);
  assert.equal(due(row, Date.parse(deadline_at) + 1).overdue, true);
  assert.equal(due({ ...row, status: 'DONE' }, Date.parse(deadline_at) + 1).overdue, false);
});
test('同人整改必须先提交后验收，失去操作资格不能靠旧点击重发', async () => {
  const { load, modules, hooks, failure } = setup();
  let calls = 0;
  let rights = ['action.rectify.execute'];
  const logs = [];
  modules['@/api/actions'] = {};
  modules['@/utils/request'] = {};
  modules['./responsibility'] = {};
  modules['./presentation'] = { useClock: () => ({ value: 0 }), reviewDue: () => false };
  modules['./read'] = {
    readAction: async () => ({
      id: 'record',
      allowed_operations: rights,
      action_type: 'COMPLIANCE_FIX',
      status: logs.length ? 'IN_PROGRESS_OR_VERIFY' : 'TODO',
      logs: [...logs],
    }),
  };
  modules['./verification'] = {
    sendDecision: async () => {
      calls++;
      logs.push({ log_type: 'SUBMIT_VERIFY' });
      rights = ['action.rectify.review'];
      throw failure(0);
    },
  };
  const page = load('pages/todo/detail.vue', 'canVerify,verify,confirmReview,review,reload,row');
  hooks.load({ id: 'record' });
  hooks.show();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(page.canVerify.value, true);
  await page.verify({ operation: 'approve' });
  assert.equal(calls, 0);
  await page.verify({ operation: 'submit-verify' });
  assert.equal(page.review.value, 'check');
  assert.equal(page.row.value.status, 'IN_PROGRESS_OR_VERIFY');
  await page.verify({ operation: 'approve' });
  assert.equal(calls, 1);
  page.confirmReview();
  assert.equal(page.canVerify.value, true);
  rights = [];
  await page.reload();
  assert.equal(page.canVerify.value, false);
  await page.verify({ operation: 'approve' });
  assert.equal(calls, 1);
});
test('明确冲突要求核对，最小回执原样保留', async () => {
  const { load, modules, failure } = setup();
  const receipt = { receipt_only: true, committed: true, ids: ['record'] };
  let conflict = true;
  modules['@/utils/request'] = {
    http: {
      post: async () => {
        if (conflict) throw failure(409);
        return receipt;
      },
    },
  };
  const { sendDecision } = load('pages/todo/verification.ts');
  await assert.rejects(() => sendDecision('record', { operation: 'reject' }), /核对/);
  conflict = false;
  assert.equal(await sendDecision('record', { operation: 'approve' }), receipt);
});

test('完成旧计划后才出现下一轮，取消只关闭新建表单', async () => {
  const { load, modules, hooks } = setup();
  let count = 0;
  modules['@/api/actions'] = {};
  modules['@/utils/request'] = {};
  modules['./responsibility'] = {};
  modules['./presentation'] = { useClock: () => ({ value: Date.now() }), reviewDue: () => true };
  modules['./read'] = {
    readAction: async () => ({
      id: 'record',
      action_type: 'ACTION_PLAN',
      allowed_operations: count
        ? ['action.plan.create']
        : ['action.plan.review', 'action.plan.create'],
      status: count ? 'DONE' : 'TODO',
      logs: count ? [{ meta: { operation: 'REVIEW_COMPLETE' }, content_text: '结论' }] : [],
    }),
  };
  modules['./verification'] = {
    sendDecision: async () => {
      count++;
    },
  };
  const page = load('pages/todo/detail.vue', 'showNext,finishPlan,nextIntent,row');
  hooks.load({ id: 'record' });
  hooks.show();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(page.showNext.value, false);
  await page.finishPlan('结论', true);
  assert.equal(page.showNext.value, true);
  page.nextIntent.value = '';
  assert.equal(page.row.value.status, 'DONE');
  assert.equal(page.showNext.value, false);
  assert.equal(count, 1);
});
test('新计划不沿用旧执行人和图片，取消预览无写入，回执不明沿用原标识', async () => {
  const { load, modules, user, report, failure } = setup();
  modules.vue = { ...modules.vue, onBeforeUnmount: () => {} };
  user.profile = { membershipId: 'reviewer' };
  const requests = [];
  let id = 0;
  modules['./submission-id'] = { submissionId: async () => String(++id) };
  modules['@/utils/request'] = {
    http: {
      get: async () => ({ assignees: [{ membership_id: 'person', name: '执行人' }] }),
      post: async (_, body) => {
        requests.push(body);
        if (requests.length === 1) throw failure(0);
        return { id: 'new' };
      },
    },
  };
  report.tags = async () => [{ id: 'group', items: [] }];
  report.preview = async (op, source, body) => {
    assert.equal(op, 'action.plan.create');
    assert.equal(source, null);
    assert.deepEqual(body.evidence_image_urls, []);
    assert.equal('source_id' in body, false);
    return { confirmation_id: 'token' + body.client_msg_id, summary: { items: [] } };
  };
  const item = {
    store_id: 'shop',
    title: '标题',
    description: '说明',
    risk_level: 'NEUTRAL',
    category_id: 'group',
    tag_items: [],
    free_keywords: [],
    assignee_membership_id: 'person',
    reviewer_membership_id: 'reviewer',
    deadline_at: '旧日期',
    images: ['old'],
  };
  let created;
  const form = load('pages/todo/NextPlan.vue', 'assignee,date,pending,save,uncertain', {
    defineProps: () => ({ item }),
    defineEmits: () => (_, result) => (created = result),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(form.assignee.value, '');
  assert.equal(form.date.value, '');
  form.assignee.value = 'person';
  form.date.value = '2027-04-01T23:59:59+08:00';
  await form.save();
  assert.ok(form.pending.value);
  form.pending.value = undefined;
  assert.equal(requests.length, 0);
  await form.save();
  await form.save();
  assert.equal(form.uncertain.value, true);
  assert.equal(requests.length, 1);
  await form.save();
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(requests[0].confirmation_id, 'token2');
  assert.equal(created.id, 'new');
});
test('下一轮回执不明后重试遇到凭证过期，续期不重发，手动重试保留原确认和内容', async () => {
  for (const conflict of [false, true]) {
    const { load, modules, user, report, failure } = setup();
    modules.vue = { ...modules.vue, onBeforeUnmount() {} };
    Object.assign(user, {
      profile: { membershipId: 'reviewer' },
      token: 'old',
      accessToken: async () => user.token,
      isExpired: (error) => error.details?.reason === 'TOKEN_EXPIRED',
      checkScope: (scope) => assert.equal(scope, user.draftScope),
      checkView: (epoch) => assert.equal(epoch, user.viewEpoch),
    });
    const requests = [];
    const expired = failure(401);
    expired.details = { reason: 'TOKEN_EXPIRED' };
    modules['@/api/profile'] = { contextHeaders: () => ({}) };
    modules['./transport'] = {
      send: async ({ method, data, header }) => {
        if (method === 'GET') return { assignees: [{ membership_id: 'person' }] };
        requests.push({ body: structuredClone(data), token: header.Authorization });
        if (requests.length === 1) throw failure(0);
        if (user.token === 'old') throw expired;
        if (conflict) throw failure(409);
        return { id: 'original' };
      },
    };
    modules['@/utils/request'] = load('utils/request.ts');
    let ids = 0,
      previews = 0;
    modules['./submission-id'] = { submissionId: async () => String(++ids) };
    report.preview = async () => ({
      confirmation_id: 'preview' + ++previews,
      summary: { items: [] },
    });
    const item = {
      store_id: 'store',
      title: '下一轮',
      description: '内容',
      risk_level: 'NEUTRAL',
      category_id: 'category',
      tag_items: [],
      free_keywords: ['重点'],
      reviewer_membership_id: 'reviewer',
    };
    const created = [];
    const form = load(
      'pages/todo/NextPlan.vue',
      'assignee,date,save,pending,uncertain,locked,error',
      {
        defineProps: () => ({ item }),
        defineEmits: () => (_, result) => created.push(result),
      },
    );
    await tick();
    form.assignee.value = 'person';
    form.date.value = '2027-04-01T23:59:59+08:00';
    await form.save();
    const original = form.pending.value;
    await form.save();
    assert.ok(form.uncertain.value);
    await form.save();
    assert.match(form.error.value, /凭证到期/);
    assert.equal(form.pending.value, original);
    assert.ok(form.uncertain.value);
    assert.ok(form.locked.value);
    user.token = 'renewed';
    await tick();
    assert.equal(requests.length, 2);
    assert.deepEqual(created, []);
    await form.save();
    assert.equal(ids, 1);
    assert.equal(previews, 1);
    assert.equal(requests.length, 3);
    assert.equal(requests[2].token, 'Bearer renewed');
    assert.deepEqual(requests[1].body, requests[0].body);
    assert.deepEqual(requests[2].body, requests[0].body);
    if (conflict) {
      assert.deepEqual(created, []);
      assert.equal(form.pending.value, undefined);
      assert.equal(form.uncertain.value, false);
      assert.equal(form.locked.value, false);
    } else assert.deepEqual(created, [{ id: 'original' }]);
  }
});
test('转派版本保持字符串，未授转派不请求候选，核对后才提交', async () => {
  const { load, modules, user } = setup();
  let calls = 0,
    sent;
  user.profile = { membershipId: 'actor' };
  const version = '9007199254740993';
  modules['@/utils/request'] = {
    http: {
      get: async () => {
        calls++;
        return {
          version,
          current_assignee: { membership_id: 'old' },
          assignees: [{ membership_id: 'new', name: '接收人' }],
        };
      },
    },
  };
  const item = {
    id: 'task',
    assignee_membership_id: 'old',
    allowed_operations: [],
    reviewer_membership_id: 'actor',
  };
  const form = () =>
    load('pages/todo/ResponsibilityEditor.vue', 'open,pick,reason,confirm', {
      defineProps: () => ({ item }),
      defineEmits: () => (_, value) => (sent = value),
    });
  form();
  assert.equal(calls, 0);
  item.allowed_operations = ['action.received.transfer'];
  const page = form();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 0);
  await page.open('transfer');
  assert.equal(calls, 1);
  page.pick({ detail: { value: '0' } });
  page.confirm();
  assert.equal(sent, undefined);
  page.reason.value = '分工调整';
  assert.equal(sent, undefined);
  page.confirm();
  assert.deepEqual(sent, {
    operation: 'transfer',
    body: { version, assignee_membership_id: 'new', content_text: '分工调整' },
  });
});

test('仅有关注列表权限时不导航，也不请求待办详情与日志', async () => {
  const { user, modules, load, report } = setup();
  user.can = (op) => op === 'action.attention.read';
  let calls = 0;
  const request = async () => {
    calls++;
    throw new Error('不应请求');
  };
  report.action = request;
  modules['@/api/actions'] = { fetchLogs: request };
  modules['./presentation'] = {};
  const { readAction } = load('pages/todo/read.ts');
  await assert.rejects(() => readAction('record'), /详情/);
  assert.equal(calls, 0);
  const { openTask } = load('pages/todo/TaskList.vue', 'openTask', {
    defineProps: () => ({ rows: [] }),
    defineEmits: () => () => {},
  });
  // The test runtime has no navigateTo. An attempted navigation would throw.
  openTask('record');
});

test('只有延期权的实际复核人到复盘日须双填，之前仅填普通延期内容', () => {
  const { load, modules } = setup();
  modules['@/utils/request'] = {};
  const item = {
    id: 'plan',
    action_type: 'ACTION_PLAN',
    deadline_at: '2026-12-28T00:00:00+08:00',
    canDefer: true,
    allowed_operations: ['action.defer'],
  };
  const sent = [];
  const form = (reviewing) =>
    load('pages/todo/ResponsibilityEditor.vue', 'mayDefer,open,date,reason,conclusion,confirm', {
      defineProps: () => ({ item, reviewing, disabled: false }),
      defineEmits: () => (_, value) => sent.push(value),
    });
  const later = '2026-12-30T00:00:00+08:00';
  const due = form(true);
  assert.equal(due.mayDefer.value, true);
  due.open('defer');
  due.date.value = later;
  due.reason.value = '推迟';
  due.confirm();
  assert.equal(sent.length, 0);
  due.conclusion.value = '还需跟进';
  due.reason.value = ' ';
  due.confirm();
  assert.equal(sent.length, 0);
  due.reason.value = '推迟';
  due.confirm();
  assert.deepEqual(sent[0], {
    operation: 'defer',
    body: { deadline_at: later, reason: '推迟', review_conclusion: '还需跟进' },
  });
  const early = form(false);
  early.open('defer');
  early.date.value = later;
  early.confirm();
  assert.deepEqual(sent[1], { operation: 'defer', body: { deadline_at: later } });
  item.allowed_operations.push('action.plan.review');
  assert.equal(form(true).mayDefer.value, false);
  item.allowed_operations = [];
  assert.equal(form(true).mayDefer.value, false);
});

test('复盘日延期成功只清除已提交的复盘草稿，保留同人另写的进展', async () => {
  for (const canReview of [false, true]) {
    const { load, modules, hooks } = setup();
    const allowed_operations = ['action.plan.progress', 'action.defer'];
    if (canReview) allowed_operations.push('action.plan.review');
    const item = { id: 'record', action_type: 'ACTION_PLAN', status: 'TODO', allowed_operations };
    let saved = 0;
    let cleared = 0;
    modules['@/api/actions'] = {};
    modules['@/utils/request'] = {};
    modules['./verification'] = {};
    modules['./presentation'] = { useClock: () => ({ value: Date.now() }), reviewDue: () => true };
    modules['./read'] = { readAction: async () => ({ ...item }) };
    modules['./responsibility'] = { changeTask: async () => saved++ };
    const page = load('pages/todo/detail.vue', 'editor,change,reviewing,canWrite');
    hooks.load({ id: 'record' });
    hooks.show();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(page.canWrite.value, true);
    assert.equal(page.reviewing.value, canReview);
    page.editor.value = { clear: () => cleared++ };
    await page.change({
      operation: 'defer',
      body: {
        deadline_at: '2027-02-01T00:00:00+08:00',
        reason: '需延期',
        review_conclusion: '复盘结论',
      },
    });
    assert.equal(saved, 1);
    assert.equal(cleared, canReview ? 1 : 0);
  }
});

test('用户改办延期或刷新待办后，迟到的转派名单不能打开表单', async () => {
  const { load, modules } = setup();
  const props = modules.vue.reactive({
    item: {
      id: 'task',
      assignee_membership_id: 'old',
      canDefer: true,
      allowed_operations: ['action.defer', 'action.transfer'],
    },
  });
  const pending = Promise.withResolvers();
  modules['@/utils/request'] = { http: { get: () => pending.promise } };
  const page = load('pages/todo/ResponsibilityEditor.vue', 'open,mode,options', {
    defineProps: () => props,
    defineEmits: () => () => {},
  });
  const loading = page.open('transfer');
  await page.open('defer');
  pending.resolve({ current_assignee: { membership_id: 'old' }, assignees: [], version: '1' });
  await loading;
  assert.equal(page.mode.value, 'defer');
  assert.equal(page.options.value, undefined);
  props.item = { ...props.item };
  const next = page.open('transfer');
  props.item = { ...props.item, allowed_operations: ['action.defer'] };
  await next;
  assert.equal(page.mode.value, '');
  assert.equal(page.options.value, undefined);
});
