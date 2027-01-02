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
test('流转记录显示真实延期原因，隐藏默认文案，保留其他操作原文', () => {
  const { load, modules } = setup();
  modules['@/api/actions'] = {};
  const { logContent } = load('pages/todo/read.ts');
  const log = { log_type: 'DEFER', content_text: '延期' };
  assert.equal(logContent({ ...log, meta: { reason: null } }), '');
  assert.equal(logContent({ ...log, meta: { reason: '  ' } }), '');
  assert.equal(logContent({ ...log, meta: { reason: '设备放假' } }), '延期原因：设备放假');
  assert.equal(logContent({ ...log, meta: { reason: '延期' } }), '延期原因：延期');
  assert.equal(logContent(log), '');
  assert.equal(logContent({ ...log, content_text: '等配件' }), '延期原因：等配件');
  assert.equal(logContent({ ...log, log_type: 'PROGRESS' }), '延期');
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
  modules['./responsibility'] = { isTransferring: () => false };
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
  const available = require('vue').ref(false);
  modules['@/api/subscription'].canSubscribe = () => available.value;
  const page = load('pages/todo/detail.vue', 'canVerify,verification,showReminder,showSubmit,verify,confirmReview,review,reload,row');
  hooks.load({ id: 'record' });
  hooks.show();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(page.canVerify.value, true);
  assert.equal(page.showSubmit.value, true);
  page.verification.value = { ready: true };
  assert.equal(page.showReminder.value, false);
  available.value = true;
  assert.equal(page.showReminder.value, true);
  page.verification.value.ready = false;
  assert.equal(page.showReminder.value, false);
  await page.verify({ operation: 'approve' });
  assert.equal(calls, 0);
  await page.verify({ operation: 'submit-verify' });
  assert.equal(page.review.value, 'check');
  assert.equal(page.row.value.status, 'IN_PROGRESS_OR_VERIFY');
  assert.equal(page.showSubmit.value, false);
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
  modules['./responsibility'] = { isTransferring: () => false };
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
  await form().open('transfer');
  assert.equal(calls, 0);
  item.allowed_operations = ['action.transfer'];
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

test('延期弹窗取消重开还原原期限，需刷新时关闭并阻止旧表单提交', async () => {
  const { load, modules } = setup();
  modules['@/utils/request'] = {};
  const props = modules.vue.reactive({
    item: {
      deadline_at: '2027-01-01T23:59:00+08:00',
      canDefer: true,
      allowed_operations: ['action.defer'],
    },
    needsRefresh: false,
    reviewing: false,
    disabled: false,
  });
  const form = load(
    'pages/todo/ResponsibilityEditor.vue',
    'open,closeDefer,deferring,date,reason,ready,confirm',
    { defineProps: () => props, defineEmits: () => () => assert.fail('不应提交') },
  );
  await form.open('defer');
  assert.equal(form.deferring.value, true);
  assert.equal(form.ready.value, false);
  form.reason.value = '临时调整';
  form.date.value = '2027-01-02T23:59:00+08:00';
  assert.equal(form.ready.value, true);
  form.closeDefer();
  assert.equal(form.deferring.value, false);
  await form.open('defer');
  assert.equal(form.reason.value, '');
  assert.equal(form.date.value, props.item.deadline_at);
  form.date.value = '2027-01-02T23:59:00+08:00';
  props.needsRefresh = true;
  await tick();
  assert.equal(form.deferring.value, false);
  form.confirm();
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
    load('pages/todo/ResponsibilityEditor.vue', 'mayDefer,showDefer,open,date,reason,conclusion,confirm', {
      defineProps: () => ({ item, reviewing, disabled: false }),
      defineEmits: () => (_, value) => sent.push(value),
    });
  const later = '2026-12-30T00:00:00+08:00';
  const due = form(true);
  assert.equal(due.mayDefer.value, true);
  assert.equal(due.showDefer.value, true);
  due.open('defer');
  assert.equal(due.showDefer.value, false);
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
    modules['./responsibility'] = { changeTask: async () => saved++, isTransferring: () => false };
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

const reassignment = {
  operation: 'transfer',
  body: { content_text: '调班', assignee_membership_id: 'new', version: '9007199254740993' },
};
async function transferPage(mode, depth = 2, duringPost) {
  const { load, hooks, modules, user, failure, toasts, uni } = setup();
  user.profile = { membershipId: 'actor' };
  user.viewEpoch = 1;
  user.pause = () => {
    user.paused = true;
    user.viewEpoch++;
  };
  user.reloadProfile = async () => {
    user.paused = false;
  };
  const navigation = [];
  uni.navigateBack = ({ success }) => {
    navigation.push('back');
    success();
  };
  uni.switchTab = ({ url, complete }) => {
    navigation.push(url);
    complete();
  };
  const calls = [];
  let reads = 0;
  const updated = {
    id: 'record',
    status: 'TODO',
    reviewer_membership_id: mode === 'creator' ? 'reviewer' : 'actor',
    assignee_membership_id: 'new',
    allowed_operations: [],
    logs: [{ log_type: 'TRANSFER' }],
  };
  modules['@/api/actions'] = {};
  modules['./presentation'] = { useClock: () => ({ value: 0 }), reviewDue: () => false };
  modules['./verification'] = {};
  modules['./read'] = {
    readAction: async () => {
      reads++;
      if (reads === 1)
        return {
          ...updated,
          assignee_membership_id: 'old',
          allowed_operations: ['action.transfer'],
          logs: [],
        };
      if (['lost403', 'paused403', 'receipt', 'denied'].includes(mode)) throw failure(403);
      return updated;
    },
  };
  modules['@/utils/request'] = {
    http: {
      post: async (url, body) => {
        calls.push({ url, body });
        assert.equal(page.transferring.value, true);
        if (duringPost) await duringPost({ hooks, user, modules, load, uni });
        if (mode === 'denied') throw failure(403);
        if (mode === 'paused403') {
          user.pause();
          throw failure(0);
        }
        if (mode === 'background') hooks.hide();
        if (mode === 'wrongId') return { receipt_only: true, committed: true, ids: ['other'] };
        if (mode === 'uncommitted')
          return { receipt_only: true, committed: false, ids: ['record'] };
        if (mode === 'receipt' || mode === 'background')
          return { receipt_only: true, committed: true, ids: ['record'] };
        if (mode === 'lost403' || mode === 'lost') throw failure(0);
        if (mode === 'conflict') throw failure(409);
        return updated;
      },
    },
  };
  modules['./responsibility'] = load('pages/todo/responsibility.ts');
  const page = load(
    'pages/todo/detail.vue',
    'row,change,review,unknownTransfer,changed,reload,retrySession,suspended,transferring',
    { getCurrentPages: () => Array(depth) },
  );
  hooks.load({ id: 'record' });
  hooks.show();
  await tick();
  await Promise.all([page.change(reassignment), page.change(reassignment)]);
  assert.equal(page.transferring.value, false);
  assert.deepEqual(calls, [{ url: '/actions/record/transfer', body: reassignment.body }]);
  return {
    page,
    toasts,
    navigation,
    get reads() {
      return reads;
    },
    calls,
    hooks,
    user,
  };
}
test('AC43 仍任复核人留页，更新执行人、操作和流转记录', async () => {
  const { page, reads, toasts, navigation } = await transferPage('reviewer');
  assert.equal(reads, 2);
  assert.deepEqual(toasts, ['已转派']);
  assert.deepEqual(navigation, []);
  assert.equal(page.row.value.assignee_membership_id, 'new');
  assert.deepEqual(page.row.value.allowed_operations, []);
  assert.equal(page.row.value.logs[0].log_type, 'TRANSFER');
});
test('AC43 仅创建人或最小回执清理并退出，直达时切回个人待办，不额外回读', async () => {
  for (const mode of ['creator', 'receipt'])
    for (const depth of [1, 2]) {
      const { page, reads, toasts, navigation } = await transferPage(mode, depth);
      assert.equal(reads, 1);
      assert.equal(page.row.value, undefined);
      assert.deepEqual(navigation, [depth === 1 ? '/pages/todo/index' : 'back']);
      assert.deepEqual(toasts, ['已转派']);
    }
});
test('AC43 丢响应后回读含 403 均提示核对，409 明确冲突，均不重发', async () => {
  for (const mode of ['lost403', 'lost', 'wrongId', 'uncommitted', 'conflict']) {
    const { page, reads, toasts, navigation, calls } = await transferPage(mode);
    assert.equal(reads, 2);
    assert.deepEqual(toasts, []);
    assert.deepEqual(navigation, []);
    assert.equal(page.unknownTransfer.value, mode !== 'conflict');
    assert.equal(page.changed.value, mode === 'conflict');
    if (mode === 'lost403') assert.equal(page.row.value, undefined);
    else assert.equal(page.review.value, 'check');
    await page.change(reassignment);
    assert.equal(calls.length, 1);
  }
});

test('AC43 后台收到最小回执即清理，回到前台才导航', async () => {
  const { page, hooks, toasts, navigation } = await transferPage('background');
  assert.equal(page.row.value, undefined);
  assert.deepEqual(navigation, []);
  hooks.show();
  await tick();
  assert.deepEqual(navigation, ['back']);
  assert.deepEqual(toasts, ['已转派']);
});
test('AC43 在途断网先暂停，原身份恢复回读 403 仍提示核对，切换身份则清除', async () => {
  const result = await transferPage('paused403');
  const { page, calls, user, toasts } = result;
  assert.equal(page.suspended.value, true);
  await page.retrySession();
  assert.equal(result.reads, 2);
  assert.equal(page.row.value, undefined);
  assert.equal(page.unknownTransfer.value, true);
  await page.change(reassignment);
  assert.equal(calls.length, 1);
  assert.deepEqual(toasts, []);
  user.profile.membershipId = 'other';
  assert.equal(page.unknownTransfer.value, false);
});
test('AC43 断网后未复验就返回，暂停面板已提示核对，切换身份后清除', async () => {
  const { readFileSync } = require('node:fs');
  const { resolve } = require('node:path');
  const { parse } = require('vue/compiler-sfc');
  const { compile } = require('vue');
  const source = readFileSync(resolve(__dirname, '../src/pages/todo/detail.vue'), 'utf8');
  const panel = parse(source).descriptor.template.ast.children.find((node) =>
    node.props?.some((prop) => prop.name === 'if' && prop.exp.content === 'suspended'),
  );
  const render = compile(panel.loc.source, { isCustomElement: () => true });
  const { page, hooks, calls } = await transferPage('paused403');
  const message = (unknownTransfer) => {
    const view = render(
      { suspended: true, unknownTransfer, error: '服务暂不可用', busy: false },
      [],
    );
    return view.children.map((child) => child.children).join('');
  };
  assert.equal(page.suspended.value, true);
  assert.match(message(page.unknownTransfer.value), /转派结果待核对/);
  assert.match(message(page.unknownTransfer.value), /避免重复提交/);
  hooks.unload();
  assert.equal(calls.length, 1);
  const other = await transferPage('paused403');
  other.user.profile.membershipId = 'other';
  assert.equal(other.page.unknownTransfer.value, false);
  assert.doesNotMatch(message(other.page.unknownTransfer.value), /转派/);
});
test('AC43 后台成功后暂停，仅原身份复验通过才退出，不再回读详情', async () => {
  for (const changed of [false, true]) {
    const result = await transferPage('background');
    const { user, hooks, navigation, toasts } = result;
    user.pause();
    if (changed) user.profile.membershipId = 'other';
    hooks.show();
    await tick();
    assert.equal(result.reads, 1);
    assert.deepEqual(navigation, changed ? [] : ['back']);
    assert.deepEqual(toasts, changed ? [] : ['已转派']);
  }
});
test('AC43 详情卸载后才收到回执，可见的个人待办和首页从头刷新，不再次导航', async () => {
  for (const home of [false, true]) {
    let list;
    let reads = 0;
    const result = await transferPage('receipt', 2, async ({ hooks, modules, load }) => {
      hooks.unload();
      modules['@/api/actions'].fetchActions = async (_, __, cursor) => {
        assert.equal(cursor, undefined);
        return { items: ++reads === 1 ? [{ id: 'record' }] : [], next_cursor: null };
      };
      const show = [];
      if (home) {
        modules['../todo/responsibility'] = modules['./responsibility'];
        modules['../todo/presentation'] = modules['./presentation'];
        modules.vue = { ...modules.vue, onMounted: (fn) => show.push(fn), onUnmounted() {} };
        list = load('pages/home/HomeTasks.vue', 'rows', { defineProps: () => ({ active: true }) });
      } else {
        modules['@dcloudio/uni-app'].onShow = (fn) => show.push(fn);
        modules['@dcloudio/uni-app'].onReachBottom = () => {};
        modules['../report/use-list'] = load('pages/report/use-list.ts');
        list = load('pages/todo/index.vue', 'rows');
      }
      show.forEach((fn) => fn());
      await tick();
      assert.deepEqual(list.rows.value, [{ id: 'record' }]);
    });
    await tick();
    assert.equal(reads, 2);
    assert.deepEqual(list.rows.value, []);
    assert.deepEqual(result.navigation, []);
    assert.deepEqual(result.toasts, ['已转派']);
  }
});
test('AC43 详情卸载后切换身份，迟到回执不提示、不导航', async () => {
  const result = await transferPage('receipt', 2, ({ hooks, user }) => {
    hooks.unload();
    user.profile.membershipId = 'other';
  });
  assert.deepEqual(result.navigation, []);
  assert.deepEqual(result.toasts, []);
});
test('AC43 先卸载再断网，仅同一身份提示核对，不采信旧代次结果', async () => {
  for (const mode of ['lost', 'receipt', 'conflict']) {
    for (const recovery of ['paused', 'resumed', 'switched']) {
      const result = await transferPage(mode, 2, ({ hooks, user }) => {
        hooks.unload();
        user.pause();
        if (recovery === 'switched') user.profile.membershipId = 'other';
        if (recovery !== 'paused') user.paused = false;
      });
      assert.deepEqual(result.toasts, recovery === 'switched' ? [] : ['转派结果待核对']);
      assert.deepEqual(result.navigation, []);
      assert.equal(result.calls.length, 1);
    }
  }
});
test('AC43 返回待办时从首页刷新，转出任务不残留', async () => {
  const { load, modules, hooks } = setup();
  modules['@dcloudio/uni-app'].onReachBottom = () => {};
  const { useList } = load('pages/report/use-list.ts');
  let requests = 0;
  const list = useList(async (cursor) => {
    assert.equal(cursor, undefined);
    requests++;
    return {
      items: requests === 1 ? [{ id: 'record' }] : [],
      next_cursor: requests === 1 ? 'more' : null,
    };
  });
  hooks.show();
  await tick();
  assert.deepEqual(list.rows.value, [{ id: 'record' }]);
  hooks.hide();
  hooks.show();
  await tick();
  assert.equal(requests, 2);
  assert.deepEqual(list.rows.value, []);
});
test('AC41 无候选禁用提交，预览冲突要求刷新，不复用旧名单', async () => {
  const { load, modules, failure } = setup();
  const events = [];
  let calls = 0;
  modules['@/utils/request'] = {
    http: {
      get: async () => {
        if (calls++) throw failure(409);
        return { current_assignee: { membership_id: 'old' }, assignees: [], version: '1' };
      },
    },
  };
  const item = {
    id: 'record',
    assignee_membership_id: 'old',
    allowed_operations: ['action.transfer'],
  };
  const form = load(
    'pages/todo/ResponsibilityEditor.vue',
    'open,mode,reason,ready,confirm,options',
    {
      defineProps: () => ({ item }),
      defineEmits: () => (event) => events.push(event),
    },
  );
  await form.open('transfer');
  form.reason.value = '换班';
  assert.equal(form.ready.value, false);
  form.confirm();
  assert.deepEqual(events, []);
  form.mode.value = '';
  await form.open('transfer');
  assert.equal(form.options.value, undefined);
  assert.deepEqual(events, ['refresh']);
});

test('AC43 旧快照提交 403 只提示并退出，不发布成功或重发', async () => {
  const events = [];
  const { page, navigation, reads, toasts } = await transferPage('denied', 2, ({ uni }) => {
    uni.$on('task:transferred', (id) => events.push(id));
  });
  assert.deepEqual(events, []);
  assert.deepEqual(navigation, ['back']);
  assert.deepEqual(toasts, ['任务已转派或无权操作']);
  assert.equal(reads, 1);
  assert.equal(page.row.value, undefined);
});
test('AC43 返回并重开同单，遮罩阻止旧按钮，确认成功只广播一次，回读失权退出', async () => {
  for (const mode of ['receipt', 'creator', 'reviewer', 'lost403', 'lost', 'conflict', 'denied']) {
    const events = [];
    let reopened;
    let masked;
    const result = await transferPage(mode, 2, async ({ hooks, modules, load, uni }) => {
      hooks.unload();
      uni.$on('task:transferred', (id) => events.push(id));
      const read = modules['./read'].readAction;
      let pending = true;
      modules['./read'].readAction = async (id) =>
        pending
          ? { id, assignee_membership_id: 'old', allowed_operations: ['action.transfer'] }
          : read(id);
      reopened = load(
        'pages/todo/detail.vue',
        'row,change,review,unknownTransfer,changed,transferring,blocked',
        {
          getCurrentPages: () => Array(2),
        },
      );
      hooks.load({ id: 'record' });
      hooks.show();
      await tick();
      masked = reopened.transferring.value && reopened.blocked.value;
      if (masked) await reopened.change(reassignment);
      pending = false;
    });
    await tick();
    assert.equal(masked, true, mode);
    assert.equal(reopened.transferring.value, false);
    assert.deepEqual(events, ['receipt', 'creator', 'reviewer'].includes(mode) ? ['record'] : []);
    assert.equal(result.calls.length, 1);
    assert.equal(result.reads, 2);
    const exit = ['receipt', 'creator', 'denied'].includes(mode);
    assert.deepEqual(result.navigation, exit ? ['back'] : []);
    if (mode === 'lost403' || exit) assert.equal(reopened.row.value, undefined);
    else assert.equal(reopened.row.value.assignee_membership_id, 'new');
    assert.equal(reopened.unknownTransfer.value, mode.startsWith('lost'));
    if (mode === 'conflict') assert.equal(reopened.changed.value, true);
    assert.equal(result.toasts.length, 1);
  }
});
test('AC43 详情只响应同单事件，回执前发起的读取迟到也不能恢复旧操作，卸载后取消监听', async () => {
  let reopened, release, bus;
  const result = await transferPage('reviewer', 2, async ({ hooks, modules, load, uni }) => {
    hooks.unload();
    bus = uni;
    const read = modules['./read'].readAction;
    modules['./read'].readAction = (id) =>
      release ? read(id) : new Promise((resolve) => (release = resolve));
    reopened = load('pages/todo/detail.vue', 'row,blocked');
    hooks.load({ id: 'record' });
    hooks.show();
    uni.$emit('task:transferred', 'different');
    await tick();
  });
  await tick();
  assert.equal(result.reads, 2);
  release({ id: 'record', assignee_membership_id: 'old', allowed_operations: ['action.transfer'] });
  await tick();
  assert.equal(reopened.row.value.assignee_membership_id, 'new');
  result.hooks.unload();
  bus.$emit('task:transferred', 'record');
  await tick();
  assert.equal(result.reads, 2);
});
