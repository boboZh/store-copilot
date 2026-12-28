const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./report-helper.cjs');
const tick = () => new Promise(setImmediate);
const scenes = ['FOOD_SAFETY_DISPATCH', 'VERIFY_PENDING', 'OVERDUE_ALERT'];
const items = scenes.map((scene, i) => ({ scene, template_id: 'template-' + i }));

function fixture() {
  const f = setup();
  const { user, modules, load } = f;
  f.app = modules.vue.reactive(f.app);
  modules['@/stores'].useAppStore = () => f.app;
  Object.assign(user, {
    viewEpoch: 1,
    profile: {
      access: 'AUTHORIZED',
      grantId: 'grant',
      currentRoleId: 'role',
      contextVersion: '1',
      sessionRef: 'a'.repeat(64),
      tenantId: 'tenant',
      membershipId: 'member',
      clientId: 'client',
      userId: 'account',
    },
  });
  const calls = [],
    reports = [],
    prepares = [];
  const wx = { requestSubscribeMessage: (options) => calls.push(options) };
  const state = { items, expires: Date.now() + 60000 };
  modules['@/api/auth'] = { validId: (v) => typeof v === 'string' && v.startsWith('request-') };
  modules['@/utils/request'] = {
    http: {
      post: async (url, body, options) => {
        assert.equal(options.silentError, true);
        if (url === '/me/wechat-subscriptions/prepare') {
          assert.deepEqual(body, {});
          prepares.push(body);
          return {
            request_id: 'request-' + prepares.length,
            expires_at: new Date(state.expires).toISOString(),
            items: state.items,
          };
        }
        assert.equal(url, '/me/wechat-subscriptions/result');
        reports.push(body);
        if (state.drop) throw Error('offline');
        return { recorded: true };
      },
    },
  };
  const api = (modules['@/api/subscription'] = load('api/subscription.ts', '', { wx }));
  const hint = (props) =>
    load('pages/report/SubscribeHint.vue', 'request', {
      defineProps: () => props,
      defineExpose: () => {},
    });
  return { ...f, api, wx, calls, reports, prepares, state, hint };
}

test('记住选择后同日两次提交和手动再申请各用独立申请，逐模板回执，重复 success 无效', async () => {
  const f = fixture();
  const submit = f.hint({ operation: 'memo.create' }),
    manual = f.hint({ manual: true });
  await tick();
  assert.equal(f.prepares.length, 1);
  assert.equal(f.calls.length, 0);
  for (const entry of [submit, submit, manual, manual, submit]) {
    const before = f.calls.length;
    entry.request();
    assert.equal(f.calls.length, before + 1);
    manual.request();
    assert.equal(f.calls.length, before + 1);
    const wx = f.calls.at(-1);
    assert.deepEqual(
      wx.tmplIds,
      items.map((t) => t.template_id),
    );
    const response = { 'template-0': 'accept', 'template-1': 'reject', 'template-2': 'accept' };
    wx.success(response);
    wx.success(response);
    wx.complete();
    wx.complete();
    await tick();
    assert.equal(f.reports.length, before + 1);
    assert.deepEqual(f.reports.at(-1), {
      request_id: 'request-' + (before + 1),
      items: items.map(({ template_id }) => ({ template_id, result: response[template_id] })),
    });
  }
});

test('过滤和缺项归一，拒绝、取消、异常与回执丢失均不阻止下一次申请', async () => {
  const f = fixture();
  const hint = f.hint({ operation: 'inspection.confirm' });
  await tick();
  f.state.drop = true;
  hint.request();
  const first = f.calls[0];
  first.success({ 'template-0': 'ban', 'template-2': 'filter' });
  first.complete();
  await tick();
  assert.deepEqual(
    f.reports[0].items.map((i) => i.result),
    ['ban', 'unknown', 'unknown'],
  );
  hint.request();
  first.complete();
  hint.request();
  assert.equal(f.calls.length, 2);
  f.calls[1].fail();
  f.calls[1].complete({ 'template-1': 'accept' });
  await tick();
  hint.request();
  f.calls[2].complete();
  f.calls[2].success({ 'template-0': 'accept' });
  await tick();
  assert.equal(f.reports.length, 1);
  f.wx.requestSubscribeMessage = () => {
    throw Error('cancel');
  };
  assert.doesNotThrow(() => hint.request());
  await tick();
  assert.equal(f.api.canSubscribe(), true);
});

test('离线、过期、空模板、冲突映射和缺少入口权限均不拉起，切企切角换会话丢弃旧结果', async () => {
  for (const change of [
    { tenantId: 'other' },
    { sessionRef: 'other' },
    { contextVersion: '2' },
    { membershipId: 'other' },
  ]) {
    const f = fixture();
    const hint = f.hint({ operation: 'memo.create' });
    await tick();
    f.user.can = () => false;
    hint.request();
    f.user.can = () => true;
    f.app.isConnected = false;
    hint.request();
    assert.equal(f.calls.length, 0);
    f.app.isConnected = true;
    hint.request();
    assert.equal(f.calls.length, 0);
    await tick();
    assert.equal(f.prepares.length, 2);
    hint.request();
    const first = f.calls[0];
    Object.assign(f.user.profile, change);
    first.success({ 'template-0': 'accept' });
    first.complete();
    assert.equal(f.reports.length, 0);
  }
  for (const config of [
    { items: [] },
    { items: [items[0], items[0]] },
    { items: [{ scene: 'DUE_SOON', template_id: 'x' }] },
    { expires: 0 },
  ]) {
    const f = fixture();
    Object.assign(f.state, config);
    await f.api.prefetchReminders();
    f.api.requestReminders();
    assert.equal(f.calls.length, 0);
  }
  const f = fixture();
  f.state.items = [items[1]];
  await f.api.prefetchReminders();
  f.api.requestReminders();
  assert.deepEqual(f.calls[0].tmplIds, ['template-1']);
});

test('整改先校验说明和照片，提交不等微信，筹备和复核不申请', async () => {
  const f = fixture();
  f.user.checkScope = () => {};
  f.modules.vue = { ...f.modules.vue, onBeforeUnmount: () => {} };
  f.modules['@/api/files'] = {};
  f.modules['@/features/voice/images'] = {};
  const props = { prep: false, submitting: true, disabled: false };
  const saved = [];
  const page = f.load(
    'pages/todo/VerificationEditor.vue',
    'submit,decide,photos,text,subscription',
    {
      defineProps: () => props,
      defineEmits: () => (event, data) => saved.push(data.operation),
    },
  );
  page.subscription.value = f.hint({ operation: 'action.rectify.execute' });
  await tick();
  await page.submit();
  page.text.value = '完成清洁';
  await page.submit();
  assert.equal(f.calls.length, 0);
  page.photos.value = [{ path: 'a', key: 'image' }];
  await page.submit();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(saved, ['submit-verify']);
  f.calls[0].complete();
  await tick();
  props.prep = true;
  await page.submit();
  props.submitting = false;
  page.decide('approve');
  assert.equal(f.calls.length, 1);
  assert.deepEqual(saved, ['submit-verify', 'submit-prep', 'approve']);
});
