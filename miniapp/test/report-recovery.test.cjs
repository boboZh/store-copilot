const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setup, tick } = require('./report-helper.cjs');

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
    let show, hide;
    user.can = (code) => permissions.includes(code);
    modules.vue = {
      ...modules.vue,
      onMounted: (fn) => (show = fn),
      onUnmounted: (fn) => (hide = fn),
    };
    modules['../todo/presentation'] = { useClock: () => 0 };
    modules['@/api/actions'] = {
      fetchActions: async (view) => {
        calls.push(view);
        return { items: [], next_cursor: null };
      },
    };
    const page = load('pages/home/HomeTasks.vue', 'select');
    show();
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
  const bell = load('pages/home/NoticeBell.vue', 'unread');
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
