const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./report-helper.cjs');
const scenes = ['FOOD_SAFETY_DISPATCH', 'VERIFY_PENDING', 'OVERDUE_ALERT', 'DUE_SOON'];
test('仅模拟申请，缺模板跳过，原点击同步去重，complete 与异常均不写同意', () => {
  const { load } = setup();
  const api = load('api/subscription.ts');
  const calls = [];
  assert.equal(api.canSubscribe(scenes), false);
  api.installSimulation({
    templates: {
      FOOD_SAFETY_DISPATCH: 'x',
      VERIFY_PENDING: 'x',
      OVERDUE_ALERT: 'y',
      DUE_SOON: 'invalid',
    },
    request: (i) => calls.push(i),
  });
  const request = () => api.requestReminders(scenes, 'tenant', 'member');
  assert.equal(api.canSubscribe(['DUE_SOON']), false);
  request();
  request();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].tmplIds, ['x', 'y']);
  calls[0].complete({ x: 'accept' });
  request();
  calls[0].complete();
  request();
  assert.equal(calls.length, 2);
  api.installSimulation({
    templates: { OVERDUE_ALERT: 'template' },
    request: () => {
      throw new Error('取消');
    },
  });
  assert.doesNotThrow(request);
});
test('离线、缺操作或视角已切换不弹，申请只带原企业及任职', () => {
  const { load, modules, app, user } = setup();
  const api = (modules['@/api/subscription'] = load('api/subscription.ts'));
  const calls = [];
  api.installSimulation({
    templates: { VERIFY_PENDING: 'x' },
    request: (i) => {
      calls.push(i);
      i.complete();
    },
  });
  Object.assign(user, { viewEpoch: 2, tenantId: 'T', profile: { membershipId: 'M' } });
  const hint = load('pages/report/SubscribeHint.vue', 'request', {
    defineProps: () => ({ operation: 'inspection.confirm', scenes: ['VERIFY_PENDING'] }),
    defineExpose: () => {},
  });
  app.isConnected = false;
  hint.request();
  app.isConnected = true;
  user.can = () => false;
  hint.request();
  user.can = () => true;
  hint.request();
  user.viewEpoch++;
  hint.request();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].membershipId, 'M');
  assert.equal(calls[0].tenantId, 'T');
});
