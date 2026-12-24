const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const id = (i) => '00000000-0000-4000-8000-' + String(i).padStart(12, '0');
const first = { tenant_id: id(1), tenant_name: '甲' };
const second = { tenant_id: id(2), tenant_name: '乙' };
const biz = (data) => ({ statusCode: 200, data: { code: 0, data } });
const iam = (data) => ({ statusCode: 200, data });
function me(tenant = first, account = id(3)) {
  return {
    user_id: account,
    tenant_id: tenant.tenant_id,
    permissions: ['home:view'],
    roles: ['MANAGER', 'SUPERVISOR'].map((role_code, i) => ({
      id: id(100 + i),
      user_id: account,
      store_id: id(4),
      role_code,
      user_name_snapshot: '李明',
      status: 'ACTIVE',
    })),
    stores: [4, 5].map((n) => ({
      id: id(n),
      name: '同名店',
      store_code: 'S' + n,
      lifecycle_stage: 'REGULAR',
      region_id: id(6),
      status: 'ACTIVE',
    })),
    supervised_store_ids: [id(5)],
  };
}

function setup(testPhoneEnabled = false) {
  const calls = [];
  const replies = [];
  let loginCount = 0;
  const cache = new Map([
    ['sc_access_token', 'old-token'],
    ['sc_tenant_id', 'old-tenant'],
  ]);
  const launches = [];
  const networkListeners = new Set();
  const uni = {
    onNetworkStatusChange: (listener) => networkListeners.add(listener),
    offNetworkStatusChange: (listener) => networkListeners.delete(listener),
    reLaunch: ({ url }) => launches.push(url),
    navigateBack: () => launches.push('back'),
    navigateTo: ({ url }) => launches.push(url),
    showToast: () => {},
    setStorageSync: (k, v) => cache.set(k, v),
    getStorageSync: (k) => cache.get(k),
    removeStorageSync: (k) => cache.delete(k),
    login: async () => ({ code: `wx-code-${++loginCount}` }),
    request(options) {
      calls.push(options);
      const reply = replies.shift();
      assert.ok(reply, 'unexpected call: ' + options.url);
      if (typeof reply === 'function') reply(options);
      else options.success(reply);
    },
  };
  const modules = {
    '@/config': {
      appConfig: {
        testPhoneEnabled,
        apiBaseUrl: 'https://biz/api/v1',
        iamBaseUrl: 'https://iam/api',
      },
    },
    vue: require('vue'),
    pinia: require('pinia'),
  };
  function load(source) {
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    });
    const exports = {};
    new Function('exports', 'require', 'uni', outputText)(
      exports,
      (key) => {
        assert.ok(modules[key], 'missing module ' + key);
        return modules[key];
      },
      uni,
    );
    return exports;
  }
  for (const name of [
    'types/api',
    'types/domain',
    'utils/storage',
    'utils/transport',
    'api/auth',
    'api/profile',
    'stores/user',
    'utils/request',
    'api/files',
  ]) {
    const source = fs.readFileSync(path.join(__dirname, '../src', name + '.ts'), 'utf8');
    modules['@/' + name] = load(source);
    if (name === 'api/auth') modules['./auth'] = modules['@/api/auth'];
    if (name === 'utils/transport') modules['./transport'] = modules['@/utils/transport'];
    if (name === 'stores/user') {
      const pinia = modules.pinia.createPinia();
      modules['@/stores'] = {
        pinia,
        useUserStore: () => modules['@/stores/user'].useUserStore(pinia),
      };
    }
  }
  modules['@/features/voice/queue'] = { useVoiceQueue: () => ({ pending: 0 }) };
  function launchApp(sync, cleanDraftImages) {
    const { useAppStore } = load(
      fs.readFileSync(path.join(__dirname, '../src/stores/app.ts'), 'utf8'),
    );
    modules['@/stores'].useAppStore = () => useAppStore(modules['@/stores'].pinia);
    modules['@/features/voice/queue'] = { useVoiceQueue: () => ({ sync }) };
    modules['@/features/voice/images'] = { cleanDraftImages };
    modules['@dcloudio/uni-app'] = { onLaunch: (fn) => fn(), onShow: () => {} };
    uni.getNetworkType = ({ success }) => success({ networkType: 'wifi' });
    const source = fs
      .readFileSync(path.join(__dirname, '../src/App.vue'), 'utf8')
      .split('<script setup lang="ts">')[1]
      .split('</script>')[0];
    load(source);
  }
  function loginPage(name = 'login') {
    const hooks = {};
    modules['@dcloudio/uni-app'] = {
      onShow: (fn) => (hooks.show = fn),
      onLoad: (fn) => (hooks.open = fn),
      onUnload: (fn) => (hooks.close = fn),
    };
    const source = fs
      .readFileSync(path.join(__dirname, '../src/pages/' + name + '/index.vue'), 'utf8')
      .split('<script setup lang="ts">')[1]
      .split('</script>')[0];
    if (name === 'mine')
      return { ...load(source + '\nexport { select, switchTenant, logout };'), ...hooks };
    return {
      ...load(source + '\nexport { authorize, choose, message, step, cancel, testLogin, phone, start, reset };'),
      ...hooks,
    };
  }
  const store = () => modules['@/stores/user'].useUserStore(modules.pinia.createPinia());
  const user = modules['@/stores'].useUserStore();
  user.hydrate();
  return {
    calls,
    replies,
    store,
    cache,
    user,
    launches,
    networkListeners,
    uni,
    loginPage,
    launchApp,
    ...modules['@/api/files'],
    ...modules['@/api/auth'],
    ...modules['@/utils/request'],
  };
}

const session = {
  status: 'SUCCESS',
  access_token: 'token',
  refresh_token: 'r'.repeat(43),
  expires_in: 1800,
  token_type: 'Bearer',
  scope: '',
};

test('单个旧键清理失败仍清理后续旧键并恢复待复验的新版会话', async () => {
  const { store, user, replies, cache, uni } = setup();
  replies.push(biz(me()), biz(me()));
  await store().signIn(session);
  cache.set('sc_access_token', 'legacy');
  cache.set('sc_tenant_id', 'legacy-tenant');
  const remove = uni.removeStorageSync;
  uni.removeStorageSync = (key) => {
    if (key === 'sc_access_token') throw new Error('remove failed');
    remove(key);
  };
  user.hydrate();
  assert.equal(cache.has('sc_tenant_id'), false);
  assert.equal(user.token, session.access_token);
  assert.equal(user.isLoggedIn, false);
  await user.reloadProfile();
  assert.equal(user.isLoggedIn, true);
});

test('会话读取或无效会话清理失败后仍初始化，重新登录并联网时触发重发', async () => {
  const { nextTick } = require('vue');
  for (const failure of ['read', 'clear']) {
    const { launchApp, uni, cache, networkListeners, user, replies } = setup();
    const messages = [];
    const syncs = [];
    let cleanups = 0;
    uni.showToast = ({ title }) => messages.push(title);
    const failSession = (operation) => (key, value) => {
      if (key === 'sc_session_v2') throw new Error('storage unavailable');
      return operation(key, value);
    };
    const storage = { ...uni };
    if (failure === 'read') {
      uni.getStorageSync = failSession(storage.getStorageSync);
    } else {
      cache.set('sc_session_v2', { pair: {} });
      uni.removeStorageSync = failSession(storage.removeStorageSync);
      uni.setStorageSync = failSession(storage.setStorageSync);
    }
    launchApp((retry) => syncs.push(retry), () => cleanups++);
    assert.match(messages[0], /重新登录/);
    assert.equal(user.isLoggedIn, false);
    assert.equal(user.token, '');
    assert.equal(cleanups, 1);
    assert.equal(networkListeners.size, 1);
    const [networkChanged] = networkListeners;
    networkChanged({ isConnected: false, networkType: 'none' });
    await nextTick();
    Object.assign(uni, storage);
    replies.push(biz(me()));
    await user.signIn(session);
    await nextTick();
    assert.deepEqual(syncs, []);
    networkChanged({ isConnected: true, networkType: 'wifi' });
    await nextTick();
    assert.deepEqual(syncs, [true]);
  }
});

test('已绑定微信直接登录，IAM 与业务地址及请求头隔离', async () => {
  const { calls, replies, loginWithWechat, http, user } = setup();
  replies.push({ statusCode: 200, data: session }, biz(me()), biz(true));
  const result = await loginWithWechat();
  assert.deepEqual(result, session);
  assert.equal(user.isLoggedIn, false);
  assert.equal(calls[0].url, 'https://iam/api/auth/wechat/login');
  assert.deepEqual(calls[0].data, { code: 'wx-code-1' });
  assert.equal(calls[0].header.Authorization, undefined);
  assert.equal(calls[0].header['x-tenant-id'], undefined);
  await user.signIn(result);
  assert.equal(calls[1].url, 'https://biz/api/v1/me');
  assert.equal(await http.get('/example'), true);
  assert.equal(calls[2].header.Authorization, 'Bearer token');
  assert.equal(calls[2].url, 'https://biz/api/v1/example');
  assert.equal(calls[1].header.Authorization, 'Bearer token');
  assert.equal(calls[1].header['x-tenant-id'], undefined);
});

test('首次授权绑定后选择企业', async () => {
  const { calls, replies, loginWithWechat, bindPhone } = setup();
  replies.push(
    { statusCode: 200, data: { status: 'BINDING_REQUIRED' } },
    {
      statusCode: 200,
      data: {
        status: 'TENANT_SELECTION_REQUIRED',
        tenants: [
          { tenant_id: id(1), tenant_name: '甲' },
          { tenant_id: id(2), tenant_name: '乙' },
        ],
      },
    },
    { statusCode: 200, data: session },
  );
  const first = await loginWithWechat();
  assert.equal(first.status, 'BINDING_REQUIRED');
  const second = await bindPhone('phone');
  assert.equal(second.status, 'TENANT_SELECTION_REQUIRED');
  const last = await loginWithWechat(second.tenants[0].tenant_id);
  assert.equal(last.access_token, 'token');
  assert.deepEqual(calls[0].data, { code: 'wx-code-1' });
  assert.equal(calls[1].url, 'https://iam/api/auth/wechat/bind');
  assert.deepEqual(calls[1].data, { code: 'wx-code-2', phone_code: 'phone' });
  assert.equal(calls[1].header.Authorization, undefined);
  assert.equal(calls[1].header['x-tenant-id'], undefined);
  assert.equal(calls[2].url, 'https://iam/api/auth/wechat/login');
  assert.deepEqual(calls[2].data, { code: 'wx-code-3', tenant_id: id(1) });
  assert.ok(calls.every((c) => c.method === 'POST' && c.url.startsWith('https://iam/')));
});

test('登录返回 BINDING_REQUIRED 时等待手机号授权，取消不发请求，授权后使用新凭证', async () => {
  const { calls, replies, loginWithWechat, bindPhone } = setup();
  replies.push(
    { statusCode: 200, data: { status: 'BINDING_REQUIRED' } },
    { statusCode: 200, data: session },
  );
  assert.deepEqual(await loginWithWechat(), { status: 'BINDING_REQUIRED' });
  await assert.rejects(bindPhone(''), /重新授权/);
  assert.equal(calls.length, 1);
  assert.equal((await bindPhone('authorized')).status, 'SUCCESS');
  assert.deepEqual(calls[1].data, { code: 'wx-code-2', phone_code: 'authorized' });
});

test('直接选择企业，使用新微信凭证登录', async () => {
  const { calls, replies, loginWithWechat } = setup();
  replies.push(
    {
      statusCode: 200,
      data: {
        status: 'TENANT_SELECTION_REQUIRED',
        tenants: [{ tenant_id: id(2), tenant_name: '乙' }],
      },
    },
    { statusCode: 200, data: session },
  );
  const first = await loginWithWechat();
  await loginWithWechat(first.tenants[0].tenant_id);
  assert.deepEqual(calls[1].data, { code: 'wx-code-2', tenant_id: id(2) });
});

test('拒绝未知状态、非法令牌和空租户列表', async () => {
  const { replies, loginWithWechat } = setup();
  for (const data of [
    { status: 'UNKNOWN' },
    { ...session, refresh_token: '' },
    { ...session, refresh_token: 'r'.repeat(42) },
    { ...session, refresh_token: 'r'.repeat(42) + '+' },
    { ...session, openid: 'unexpected' },
    { ...session, expires_in: -1 },
    { status: 'TENANT_SELECTION_REQUIRED', tenants: [] },
    { status: 'TENANT_SELECTION_REQUIRED', tenants: [{}] },
    { status: 'BINDING_REQUIRED', access_token: 'unexpected' },
    { status: 'SUCCESS', code: 0, data: session },
  ]) {
    replies.push({ statusCode: 200, data });
    await assert.rejects(loginWithWechat());
  }
});

test('IAM 异常保留字符串错误码和 HTTP 状态，401 不清除其他会话', async () => {
  const { replies, loginWithWechat } = setup();
  for (const [statusCode, code] of [
    [400, 'INVALID_WECHAT_REQUEST'],
    [401, 'INVALID_WECHAT_CODE'],
    [401, 'INVALID_WECHAT_PHONE_CODE'],
    [401, 'INVALID_BINDING_TOKEN'],
    [401, 'INVALID_SESSION'],
    [403, 'WECHAT_ACCESS_DENIED'],
    [403, 'WECHAT_LOGIN_BLOCKED'],
    [409, 'WECHAT_BINDING_CONFLICT'],
    [429, 'WECHAT_RATE_LIMITED'],
    [502, 'WECHAT_EXCHANGE_FAILED'],
    [503, 'WECHAT_NOT_CONFIGURED'],
    [503, 'WECHAT_LOGIN_UNAVAILABLE'],
  ]) {
    replies.push({ statusCode, data: { code } });
    await assert.rejects(
      loginWithWechat(),
      (err) =>
        err.statusCode === statusCode && err.code === code && !err.message.startsWith('请求失败'),
    );
  }
});

test('单租户从 /me 取真实身份，重启复验后恢复选择，退出清空会话', async () => {
  const { store, cache, replies, user } = setup();
  assert.equal(cache.size, 0);
  replies.push(biz(me()), biz(me()));
  await user.signIn(session);
  assert.equal(user.tenantId, first.tenant_id);
  user.setView(id(5), 'SUPERVISOR');
  assert.equal(cache.size, 1);
  const restored = store();
  restored.hydrate();
  assert.equal(restored.isLoggedIn, false);
  await restored.reloadProfile();
  assert.equal(restored.isLoggedIn, true);
  assert.equal(restored.currentStoreId, id(5));
  assert.equal(restored.isSupervisor, true);
  assert.equal(restored.draftScope, user.draftScope);
  restored.clearSession();
  assert.equal(cache.size, 0);
  assert.equal(restored.profile, null);
});

test('只按实际管辖门店展示督导，可同店兼任和撤销，兼职、执行总监均不自动获得督导权限', async () => {
  const { user, replies } = setup();
  const original = me();
  original.roles.push(
    ...['PART_TIME', 'DIRECTOR', 'STAFF'].map((role_code, i) => ({
      ...original.roles[0],
      id: id(110 + i),
      role_code,
    })),
  );
  replies.push(
    biz(original),
    biz({ ...original, supervised_store_ids: [id(4), id(5)] }),
    biz(original),
  );
  await user.signIn(session);
  assert.deepEqual(user.stores[0].roles, ['MANAGER', 'PART_TIME', 'DIRECTOR', 'STAFF']);
  assert.deepEqual(user.stores[1].roles, ['SUPERVISOR']);
  assert.throws(() => user.setView(id(4), 'SUPERVISOR'));
  assert.throws(() => user.setView(id(5), 'MANAGER'));
  await user.reloadProfile();
  user.setView(id(4), 'SUPERVISOR');
  assert.equal(user.isManager, false);
  assert.equal(user.isSupervisor, true);
  await user.reloadProfile();
  assert.equal(user.isSupervisor, false);
  assert.equal(user.isManager, true);
});

test('回退视角写盘失败时立即应用最新门店和权限，不能选回已撤销的督导视角', async () => {
  const { user, replies, uni } = setup();
  const revoked = me();
  revoked.stores.pop();
  revoked.supervised_store_ids = [];
  replies.push(biz(me()), biz(revoked));
  await user.signIn(session);
  user.setView(id(5), 'SUPERVISOR');
  uni.setStorageSync = () => {
    throw Error('quota');
  };
  await assert.rejects(user.reloadProfile(), /存储/);
  assert.equal(user.currentStoreId, id(4));
  assert.equal(user.currentRole, 'MANAGER');
  assert.deepEqual(user.profile.supervisedStoreIds, []);
  assert.deepEqual(user.stores.map((store) => store.storeId), [id(4)]);
  assert.throws(() => user.setView(id(5), 'SUPERVISOR'), /权限/);
});

test('拒绝不完整的管辖集合、错误的角色绑定或无在职门店，不写入会话', async () => {
  const { user, replies, cache } = setup();
  const profile = me();
  for (const change of [
    { supervised_store_ids: undefined },
    { supervised_store_ids: [id(9)] },
    { supervised_store_ids: [id(5), id(5)] },
    { roles: [profile.roles[0]] },
    { roles: [{ ...profile.roles[0], user_id: id(9) }, profile.roles[1]] },
    { roles: [] },
    { stores: [] },
    { stores: [{ ...profile.stores[0], status: 'DISABLED' }, profile.stores[1]] },
  ]) {
    replies.push(biz({ ...profile, ...change }));
    await assert.rejects(user.signIn(session));
    assert.equal(user.isLoggedIn, false);
    assert.equal(cache.size, 0);
  }
});

const newPair = { ...session, access_token: 'next-token', refresh_token: 's'.repeat(43) };
test('目标身份、租户或权限不匹配以及写入失败均保留原上下文，切换成功一次替换', async () => {
  const { user, replies, cache, calls, uni } = setup();
  replies.push(biz(me()));
  await user.signIn(session, first);
  user.setView(id(5), 'SUPERVISOR');
  const scope = user.draftScope;
  const original = cache.get('sc_session_v2');
  for (const reply of [
    biz(me()),
    biz(me(second, id(7))),
    { statusCode: 401 },
    { statusCode: 403 },
    { statusCode: 503 },
  ]) {
    replies.push(reply);
    await assert.rejects(user.signIn(newPair, second));
    assert.equal(calls.at(-1).header.Authorization, 'Bearer next-token');
    assert.equal(user.tenantName, '甲');
    assert.equal(user.currentRole, 'SUPERVISOR');
    assert.equal(cache.get('sc_session_v2'), original);
  }
  replies.push(biz(me(second)), biz(me(second)));
  const set = uni.setStorageSync;
  uni.setStorageSync = () => {
    throw Error('quota');
  };
  await assert.rejects(user.signIn(newPair, second), /存储/);
  assert.equal(user.token, 'token');
  uni.setStorageSync = set;
  await user.signIn(newPair, second);
  assert.equal(user.tenantName, '乙');
  assert.equal(user.currentRole, 'MANAGER');
  assert.equal(user.token, 'next-token');
  assert.notEqual(user.draftScope, scope);
  assert.equal(cache.size, 1);
});

test('旧会话迟到的成功或 401 都不能污染新企业', async () => {
  const { user, replies, http, launches } = setup();
  let success, denied;
  replies.push(
    biz(me()),
    (o) => (success = o.success),
    (o) => (denied = o.success),
    biz(me(second)),
  );
  await user.signIn(session);
  const a = http.get('/a');
  const b = http.get('/b');
  await new Promise(setImmediate);
  await user.signIn(newPair, second);
  success(biz(true));
  denied({ statusCode: 401 });
  await Promise.all([assert.rejects(a, /变更/), assert.rejects(b, /变更/)]);
  assert.equal(user.token, 'next-token');
  assert.equal(launches.length, 0);
});

test('并发恢复和业务请求仅刷新一次，刷新不携带 AT，轮换后保存新令牌', async () => {
  const { user, cache, store, replies, calls } = setup();
  const { status, ...rotated } = newPair;
  replies.push(biz(me()), iam(rotated), biz(me()));
  await user.signIn(session);
  cache.get('sc_session_v2').expiresAt = Date.now() - 1;
  const restored = store();
  restored.hydrate();
  await Promise.all([
    restored.reloadProfile(),
    restored.reloadProfile(),
    ...Array.from({ length: 18 }, () => restored.accessToken()),
  ]);
  assert.equal(calls.length, 3);
  assert.equal(calls[1].url, 'https://iam/api/auth/refresh');
  assert.equal(calls[1].header.Authorization, undefined);
  assert.deepEqual(calls[1].data, { refresh_token: session.refresh_token });
  assert.equal(calls[2].header.Authorization, 'Bearer next-token');
  assert.equal(cache.get('sc_session_v2').pair.refresh_token, newPair.refresh_token);
});

test('刷新失败或带 status 的刷新响应不重放，旧令牌清空', async () => {
  for (const failure of [iam(newPair), { statusCode: 401 }, (o) => o.fail({ errMsg: 'timeout' })]) {
    const { user, cache, store, replies, calls, launches } = setup();
    replies.push(biz(me()), failure);
    await user.signIn(session);
    cache.get('sc_session_v2').expiresAt = 0;
    const restored = store();
    restored.hydrate();
    await assert.rejects(restored.reloadProfile());
    await assert.rejects(restored.accessToken());
    assert.equal(calls.length, 2);
    assert.equal(cache.size, 0);
    assert.equal(launches.length, 1);
  }
});

test('轮换期间迟到的 /me 只回退内存视角，轮换完成后新令牌与新视角一起保存', async (t) => {
  const { user, replies, cache, store } = setup();
  const { status, ...rotated } = newPair;
  let finishProfile, finishRefresh;
  replies.push(
    biz({ ...me(), supervised_store_ids: [id(4), id(5)] }),
    (o) => (finishProfile = o.success),
    (o) => (finishRefresh = o.success),
  );
  await user.signIn(session);
  user.setView(id(4), 'SUPERVISOR');
  const pending = user.reloadProfile();
  await new Promise(setImmediate);
  const expiredAt = cache.get('sc_session_v2').expiresAt;
  t.mock.method(Date, 'now', () => expiredAt);
  const refresh = user.accessToken();
  assert.equal(cache.size, 0);
  finishProfile(biz(me()));
  await pending;
  assert.equal(user.currentRole, 'MANAGER');
  assert.equal(cache.size, 0);
  const restarted = store();
  restarted.hydrate();
  assert.equal(restarted.token, '');
  finishRefresh(iam(rotated));
  assert.equal(await refresh, newPair.access_token);
  assert.equal(cache.get('sc_session_v2').role, 'MANAGER');
  assert.deepEqual(cache.get('sc_session_v2').pair, rotated);
});

test('离线冷启动后只复验已保存的会话，重连早于或晚于 /me 失败都能恢复', async () => {
  for (const early of [true, false]) {
    const { user, replies, calls, store, loginPage, networkListeners, launches } = setup();
    let fail;
    replies.push(biz(me()), (o) => (fail = o.fail), biz(me()));
    await store().signIn(session);
    user.hydrate();
    const page = loginPage();
    const opening = page.open({});
    await new Promise(setImmediate);
    const [networkChanged] = networkListeners;
    networkChanged({ isConnected: false });
    if (early) networkChanged({ isConnected: true });
    assert.equal(user.isLoggedIn, false);
    assert.equal(calls.length, 2);
    fail({ errMsg: 'network unavailable' });
    await opening;
    if (!early) {
      assert.equal(user.isLoggedIn, false);
      networkChanged({ isConnected: true });
    }
    networkChanged({ isConnected: true });
    await new Promise(setImmediate);
    assert.equal(user.isLoggedIn, true);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].url, 'https://biz/api/v1/me');
    assert.equal(calls[2].header.Authorization, 'Bearer token');
    assert.deepEqual(launches, ['/pages/home/index']);
    page.close();
    assert.equal(networkListeners.size, 0);
  }
});

test('复验失败后重置、卸载、退出或非网络错误都不会因联网自动登录', async () => {
  for (const action of ['reset', 'unload', 'logout', 'server']) {
    const { user, store, loginPage, replies, calls, networkListeners, launches } = setup();
    replies.push(biz(me()), action === 'server' ? { statusCode: 503 } : (o) => o.fail({ errMsg: 'timeout' }));
    await store().signIn(session);
    user.hydrate();
    const page = loginPage();
    await page.open({});
    const [networkChanged] = networkListeners;
    if (action === 'reset') page.reset();
    if (action === 'unload') page.close();
    if (action === 'logout') user.clearSession();
    networkChanged({ isConnected: true });
    await new Promise(setImmediate);
    assert.equal(calls.length, 2);
    assert.equal(user.isLoggedIn, false);
    assert.deepEqual(launches, []);
  }
});

test('单企业绑定成功后 /me 失败或绑定响应丢失，重试微信登录无需再次授权手机号', async () => {
  for (const lostResponse of [true, false]) {
    const { user, loginPage, replies, calls, launches } = setup();
    const page = loginPage();
    replies.push(iam({ status: 'BINDING_REQUIRED' }));
    if (lostResponse) replies.push((o) => o.fail({ errMsg: 'timeout' }));
    else replies.push(iam(session), { statusCode: 503 });
    replies.push(iam(newPair), biz(me()));
    await page.open({});
    page.authorize({ detail: { code: 'phone-code' } });
    await new Promise(setImmediate);
    assert.equal(user.token, '');
    assert.equal(page.step.value, undefined);
    assert.ok(page.message.value);
    await page.start();
    assert.equal(calls.at(-2).url, 'https://iam/api/auth/wechat/login');
    assert.deepEqual(calls.at(-2).data, { code: 'wx-code-3' });
    assert.equal(user.token, newPair.access_token);
    assert.deepEqual(launches, ['/pages/home/index']);
  }
});

test('登录页拒绝手机号时不绑定，允许后新 code 选企业，最后才进入工作台', async () => {
  const { user, loginPage, replies, calls, launches } = setup();
  const page = loginPage();
  replies.push(
    iam({ status: 'BINDING_REQUIRED' }),
    iam({ status: 'TENANT_SELECTION_REQUIRED', tenants: [first, second] }),
    iam(session),
    biz(me(second)),
  );
  await page.open({});
  page.authorize({ detail: { errMsg: 'deny' } });
  assert.match(page.message.value, /取消/);
  assert.equal(calls.length, 1);
  page.authorize({ detail: { code: 'phone-code' } });
  await new Promise(setImmediate);
  assert.equal(page.step.value.status, 'TENANT_SELECTION_REQUIRED');
  assert.equal(user.isLoggedIn, false);
  page.choose(second);
  await new Promise(setImmediate);
  assert.deepEqual(calls[2].data, { code: 'wx-code-3', tenant_id: second.tenant_id });
  assert.equal(user.tenantId, second.tenant_id);
  assert.deepEqual(launches, ['/pages/home/index']);
});

test('主动切换走微信重新登录，取消后丢弃迟到的 /me', async () => {
  const { user, replies, calls, loginPage, launches } = setup();
  let done;
  replies.push(
    biz(me()),
    iam({ status: 'TENANT_SELECTION_REQUIRED', tenants: [first, second] }),
    iam(newPair),
    (o) => (done = o.success),
  );
  await user.signIn(session, first);
  const page = loginPage();
  await page.open({ switch: '1' });
  page.choose(second);
  await new Promise(setImmediate);
  assert.deepEqual(calls[2].data, { code: 'wx-code-2', tenant_id: second.tenant_id });
  assert.equal(calls[2].header.Authorization, undefined);
  page.cancel();
  done(biz(me(second)));
  await new Promise(setImmediate);
  assert.equal(user.token, 'token');
  assert.deepEqual(launches, ['back']);
});

test('测试手机号默认关闭，开启后只走业务模拟接口，选择租户后也不保存手机号', async () => {
  const phone = '13000000000';
  const disabled = setup();
  await assert.rejects(disabled.loginWithTestPhone(phone));
  assert.equal(disabled.calls.length, 0);
  const { loginPage, replies, user, calls, cache } = setup(true);
  replies.push(
    biz({ status: 'TENANT_SELECTION_REQUIRED', tenants: [first, second] }),
    biz(session),
    biz(me(second)),
  );
  const page = loginPage();
  await page.open({ logout: '1' });
  page.phone.value = phone;
  await page.testLogin();
  page.choose(second);
  await new Promise(setImmediate);
  assert.equal(calls[0].url, 'https://biz/api/v1/auth/test-phone');
  assert.equal(calls[1].header.Authorization, undefined);
  assert.deepEqual(calls[1].data, { phone, tenant_id: second.tenant_id });
  assert.equal(user.isTest, true);
  assert.equal(JSON.stringify([...cache]).includes(phone), false);
});

test('业务 401 清空本地身份，不自动重放业务请求', async () => {
  const { user, replies, cache, http, calls, launches } = setup();
  replies.push(biz(me()), { statusCode: 401 });
  await user.signIn(session);
  await assert.rejects(http.post('/example', {}));
  assert.equal(user.isLoggedIn, false);
  assert.equal(cache.size, 0);
  assert.equal(calls.length, 2);
  assert.equal(launches.length, 1);
});
test('我的页面切换门店视角、换企业、重启恢复和退出', async () => {
  const { loginPage, user, replies, calls, launches, cache, store } = setup();
  replies.push(
    biz(me()),
    biz(me()),
    iam({ status: 'TENANT_SELECTION_REQUIRED', tenants: [first, second] }),
    iam(newPair),
    biz(me(second)),
    biz(me(second)),
  );
  await user.signIn(session, first);
  const mine = loginPage('mine');
  await mine.show();
  mine.select(id(5), 'SUPERVISOR');
  assert.equal(user.currentRole, 'SUPERVISOR');
  mine.switchTenant();
  assert.equal(launches[0], '/pages/login/index?switch=1');
  const change = loginPage();
  await change.open({ switch: '1' });
  change.choose(first);
  assert.equal(calls.length, 3);
  change.choose(second);
  await new Promise(setImmediate);
  assert.equal(user.tenantId, second.tenant_id);
  assert.equal(user.currentRole, 'MANAGER');
  assert.equal(launches.at(-1), '/pages/home/index');
  assert.equal(calls[4].header.Authorization, 'Bearer next-token');
  const restored = store();
  restored.hydrate();
  await restored.reloadProfile();
  assert.equal(restored.tenantName, '乙');
  mine.logout();
  assert.equal(cache.size, 0);
  assert.equal(launches.at(-1), '/pages/login/index?logout=1');
});

test('退出或切换后旧预签名响应不能用于上传', async () => {
  const { user, replies, uploadPrivateImage } = setup();
  let done;
  replies.push(biz(me()), (o) => (done = o.success), biz(me(second)));
  await user.signIn(session);
  const pending = uploadPrivateImage('MEMO', 'image/png', new ArrayBuffer(4));
  await new Promise(setImmediate);
  await user.signIn(newPair, second);
  done(biz({ object_key: first.tenant_id + '/MEMO/20261224/example.png' }));
  await assert.rejects(pending, /变更/);
});

test('仅有督导绑定且绑定门店不在管辖集合时仅显示实际管辖店', async () => {
  const { user, replies } = setup();
  const current = me();
  current.roles.shift();
  current.stores.shift();
  replies.push(biz(current), { statusCode: 403 });
  await user.signIn(session);
  assert.equal(user.currentStoreId, id(5));
  assert.equal(user.isSupervisor, true);
  await assert.rejects(user.reloadProfile(), /联系管理员/);
  assert.equal(user.isLoggedIn, false);
  assert.equal(user.stores.length, 0);
});

test('测试凭证到期不向 IAM 请求刷新，保存的会话需先复验权限', async () => {
  const { user, cache, store, http, replies, calls } = setup(true);
  replies.push(biz(me()));
  await user.signIn(session, undefined, true);
  cache.get('sc_session_v2').expiresAt = 0;
  const restored = store();
  restored.hydrate();
  await assert.rejects(restored.reloadProfile(), /测试凭证/);
  assert.equal(calls.length, 1);
  assert.equal(cache.size, 0);
  user.clearSession();
  await assert.rejects(http.get('/example'), /核对门店权限/);
});

for (const cause of ['过期', '401', '403', '手动重置']) {
  test(`会话清理失败后存储恢复可在原页重试登录（${cause}）`, async () => {
    const { user, store, loginPage, replies, calls, cache, uni, launches } = setup();
    replies.push(biz(me()));
    await store().signIn(session);
    if (cause === '过期') cache.get('sc_session_v2').expiresAt = 0;
    else replies.push({ statusCode: cause === '手动重置' ? 503 : Number(cause) });
    user.hydrate();
    const page = loginPage();
    const { removeStorageSync, setStorageSync } = uni;
    uni.removeStorageSync = uni.setStorageSync = () => {
      throw new Error('storage unavailable');
    };
    await page.open({});
    if (cause === '手动重置') page.reset();
    assert.equal(user.draftScope, '');
    assert.equal(calls.length, cause === '过期' ? 1 : 2);
    assert.deepEqual(launches, []);

    Object.assign(uni, { removeStorageSync, setStorageSync });
    replies.push(iam(newPair), biz(me()));
    await page.start();
    assert.equal(user.token, newPair.access_token);
    assert.deepEqual(launches, ['/pages/home/index']);
    assert.equal(calls.at(-2).url, 'https://iam/api/auth/wechat/login');
    page.close();
  });
}

test('旧登录页的核验失败和重置都不能接管后来登录的会话', async () => {
  const { user, store, loginPage, replies, calls, launches } = setup();
  let rejectProfile;
  replies.push(biz(me()), (o) => (rejectProfile = o.success), biz(me(second)));
  await store().signIn(session);
  user.hydrate();
  const page = loginPage();
  const opening = page.open({});
  await new Promise(setImmediate);
  await user.signIn(newPair, second);
  rejectProfile({ statusCode: 401 });
  await opening;
  await page.start();
  page.reset();
  assert.equal(user.token, newPair.access_token);
  assert.equal(calls.length, 3);
  assert.deepEqual(launches, []);
  page.close();
});
