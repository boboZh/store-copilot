const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const id = (i) => '00000000-0000-4000-8000-' + String(i).padStart(12, '0');
const clientId = 'cli_00000000000040008000000000000001';
const unbound = {
  statusCode: 409,
  data: { code: 'UNBOUND_EXTERNAL_IDENTITY', binding_ticket: 'ticket', expires_in: 300 },
};
const first = { tenant_id: id(1), tenant_name: '甲' };
const second = { tenant_id: id(2), tenant_name: '乙' };
const biz = (data) => ({ statusCode: 200, data: { code: 0, data } });
const iam = (data) => ({ statusCode: 200, data });
function me(tenant = first, account = id(3)) {
  return {
    user_id: account,
    client_id: clientId,
    session_ref: (tenant === first ? 'a' : 'b').repeat(64),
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
    showModal: ({ success }) => success({ confirm: true }),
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
        clientId,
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
      ...load(
        source +
          '\nexport { authorize, choose, message, step, cancel, testLogin, phone, start, reset };',
      ),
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
  membership_id: id(7), membership_version: 1,
  tenant_id: first.tenant_id,
  tenant_fallback: false,
  access_token: 'token',
  refresh_token: 'r'.repeat(43),
  expires_in: 1800,
  token_type: 'Bearer',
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
    launchApp(
      (retry) => syncs.push(retry),
      () => cleanups++,
    );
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
  assert.deepEqual(result, { ...session, status: 'SUCCESS' });
  assert.equal(user.isLoggedIn, false);
  assert.equal(calls[0].url, 'https://iam/api/auth/wechat/login');
  assert.deepEqual(calls[0].data, { code: 'wx-code-1', client_id: clientId });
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

test('仅 409 未绑定可取票，手机绑定只消费一次，不另取微信 code', async () => {
  const { calls, replies, loginWithWechat, bindPhone, cache } = setup();
  replies.push(unbound, iam(session));
  assert.deepEqual(await loginWithWechat(), { status: 'BINDING_REQUIRED' });
  assert.equal(cache.size, 0);
  assert.equal((await bindPhone('phone')).status, 'SUCCESS');
  assert.deepEqual(calls[1].data, { binding_ticket: 'ticket', phone_code: 'phone' });
  assert.equal(calls[1].header.Authorization, undefined);
  await assert.rejects(bindPhone('phone'), /过期/);
  assert.equal(calls.length, 2);
});

test('取消或过期后不复用票据，其他冲突不进入授权页', async (t) => {
  const { loginWithWechat, bindPhone, replies } = setup();
  replies.push(unbound, unbound, { statusCode: 409, data: { code: 'IDENTITY_CONFLICT' } });
  await loginWithWechat();
  await assert.rejects(bindPhone(''));
  await assert.rejects(bindPhone('other'));
  await loginWithWechat();
  const end = Date.now() + 300000;
  t.mock.method(Date, 'now', () => end);
  await assert.rejects(bindPhone('other'), /过期/);
  await assert.rejects(loginWithWechat(), /其他身份/);
});

test('接受无 scope 八字段及不透明刷新令牌，拒绝额外信息', async () => {
  const { loginWithWechat, replies } = setup();
  replies.push(iam({ ...session, refresh_token: 'opaque', extra: 'extra' }));
  await assert.rejects(loginWithWechat());
  replies.push(iam({ ...session, refresh_token: 'opaque' }));
  assert.deepEqual(await loginWithWechat(), {
    status: 'SUCCESS',
    ...session,
    refresh_token: 'opaque',
  });
});

test('拒绝未知状态、非法令牌和空租户列表', async () => {
  const { replies, loginWithWechat } = setup();
  for (const data of [
    { status: 'UNKNOWN' },
    { ...session, refresh_token: '' },
    { ...session, tenant_id: undefined },
    { ...session, membership_id: undefined },
    { ...session, membership_id: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' },
    { ...session, membership_version: '1' },
    { ...session, membership_version: 0 },
    { ...session, tenant_fallback: 0 },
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
  assert.deepEqual(
    user.stores.map((store) => store.storeId),
    [id(4)],
  );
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
const switched = { ...newPair, tenant_id: second.tenant_id };
const candidates = iam({ account_id: id(3), tenant_id: first.tenant_id, tenants: [first, second] });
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
    await assert.rejects(user.signIn(switched, second));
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
  await assert.rejects(user.signIn(switched, second), /存储/);
  assert.equal(user.token, 'token');
  uni.setStorageSync = set;
  await user.signIn(switched, second);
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
  await user.signIn(switched, second);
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
  assert.deepEqual(calls[1].data, { refresh_token: session.refresh_token, client_id: clientId });
  assert.equal(calls[2].header.Authorization, 'Bearer next-token');
  assert.equal(cache.get('sc_session_v2').pair.refresh_token, newPair.refresh_token);
});

test('刷新失败或带 status 的刷新响应不重放，旧令牌清空', async () => {
  for (const failure of [
    iam({ ...newPair, status: 'SUCCESS' }),
    iam(switched),
    iam({ ...newPair, tenant_fallback: true }),
    { statusCode: 401 },
    (o) => o.fail({ errMsg: 'timeout' }),
  ]) {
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
    biz(me()),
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
    replies.push(
      biz(me()),
      action === 'server' ? { statusCode: 503 } : (o) => o.fail({ errMsg: 'timeout' }),
    );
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
    replies.push(unbound);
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
    assert.deepEqual(calls.at(-2).data, { code: 'wx-code-2', client_id: clientId });
    assert.equal(user.token, newPair.access_token);
    assert.deepEqual(launches, ['/pages/home/index']);
  }
});

test('登录页拒绝手机号后重新取票，绑定后直接进入 IAM 选定企业', async () => {
  const { user, loginPage, replies, calls, launches } = setup();
  const page = loginPage();
  replies.push(unbound, unbound, iam(switched), biz(me(second)));
  await page.open({});
  page.authorize({ detail: { errMsg: 'deny' } });
  assert.match(page.message.value, /取消/);
  assert.equal(calls.length, 1);
  await page.start();
  page.authorize({ detail: { code: 'phone-code' } });
  await new Promise(setImmediate);
  assert.deepEqual(calls[2].data, { binding_ticket: 'ticket', phone_code: 'phone-code' });
  assert.equal(user.tenantId, second.tenant_id);
  assert.deepEqual(launches, ['/pages/home/index']);
});

test('主动切换用当前 AT 查询候选并换租户，取消后丢弃迟到的 /me', async () => {
  const { user, replies, calls, loginPage, launches } = setup();
  let done;
  replies.push(biz(me()), candidates, iam(switched), (o) => (done = o.success));
  await user.signIn(session, first);
  const page = loginPage();
  await page.open({ switch: '1' });
  page.choose(second);
  await new Promise(setImmediate);
  assert.equal(calls[1].url, 'https://iam/api/iam/me');
  assert.equal(calls[2].url, 'https://iam/api/auth/switch-tenant');
  assert.deepEqual(calls[2].data, { target_tenant_id: second.tenant_id });
  assert.equal(calls[2].header.Authorization, 'Bearer token');
  page.cancel();
  done(biz(me(second)));
  await new Promise(setImmediate);
  assert.equal(user.token, 'token');
  assert.deepEqual(launches, ['back']);
});

test('切企返回或系统卸载后，签发成功或回包丢失均提示原会话重新核对偏好', async () => {
  for (const stage of ['issued', 'awaiting', 'timeout', 'denied', 'replaced', 'beforeSend']) {
    const { user, uni, loginPage, replies, launches, calls, cache } = setup();
    const messages = [];
    uni.showToast = ({ title }) => messages.push(title);
    let request;
    replies.push(biz(me()), candidates);
    if (stage === 'issued') replies.push(iam(switched));
    replies.push((o) => (request = o));
    await user.signIn(session, first);
    const original = cache.get('sc_session_v2');
    const page = loginPage();
    await page.open({ switch: '1' });
    page.choose(second);
    if (stage !== 'beforeSend') await new Promise(setImmediate);
    if (stage === 'issued') page.cancel();
    page.close();
    if (stage === 'replaced') {
      replies.push(biz(me(second)));
      await user.signIn(switched, second);
    }
    if (stage === 'issued') request.success(biz(me(second)));
    else if (stage === 'timeout') request.fail({ errMsg: 'timeout' });
    else if (stage === 'denied') request.success({ statusCode: 403 });
    else if (stage !== 'beforeSend') request.success(iam(switched));
    await new Promise(setImmediate);
    if (stage === 'beforeSend') assert.equal(calls.length, 2);
    if (stage === 'replaced') assert.equal(user.tenantId, second.tenant_id);
    else {
      assert.equal(user.draftScope, original.scopeId);
      assert.equal(cache.get('sc_session_v2'), original);
    }
    assert.deepEqual(launches, stage === 'issued' ? ['back'] : []);
    if (['issued', 'awaiting', 'timeout'].includes(stage)) {
      assert.equal(messages.length, 1);
      assert.match(messages[0], /重新(核对|同步)企业偏好/);
    } else assert.deepEqual(messages, []);
  }
});

test('测试手机号默认关闭，开启后只走业务模拟接口，选择租户后也不保存手机号', async () => {
  const phone = '13000000000';
  const disabled = setup();
  await assert.rejects(disabled.loginWithTestPhone(phone));
  assert.equal(disabled.calls.length, 0);
  const { loginPage, replies, user, calls, cache } = setup(true);
  replies.push(
    biz({ status: 'TENANT_SELECTION_REQUIRED', tenants: [first, second] }),
    biz({ ...switched, status: 'SUCCESS' }),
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
  replies.push(biz(me()), biz(me()), candidates, iam(switched), biz(me(second)), biz(me(second)));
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
  replies.push({ statusCode: 204 });
  await mine.logout();
  assert.equal(calls.at(-1).url, 'https://iam/api/auth/logout');
  assert.equal(calls.at(-1).data, undefined);
  assert.equal(calls.at(-1).header.Authorization, 'Bearer next-token');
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
  await user.signIn(switched, second);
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
  assert.equal(user.isLoggedIn, true);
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

for (const cause of ['过期', '401', '手动重置']) {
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
  await user.signIn(switched, second);
  rejectProfile({ statusCode: 401 });
  await opening;
  await page.start();
  page.reset();
  assert.equal(user.token, newPair.access_token);
  assert.equal(calls.length, 3);
  assert.deepEqual(launches, []);
  page.close();
});

test('零门店仍可查看企业，最后一店撤销后清空视角，跨企业须换 sid', async () => {
  const { user, replies } = setup();
  const empty = { ...me(), roles: [], stores: [], supervised_store_ids: [] };
  replies.push(
    biz(me()),
    biz(empty),
    candidates,
    biz({ ...me(second), session_ref: 'a'.repeat(64) }),
  );
  await user.signIn(session);
  await user.reloadProfile();
  assert.equal(user.isLoggedIn, true);
  assert.equal(user.currentStore, undefined);
  assert.equal(user.currentRole, undefined);
  assert.deepEqual(await user.candidates(), [first, second]);
  await assert.rejects(user.signIn(switched, second));
  assert.equal(user.tenantId, first.tenant_id);
});
test('仅到期读请求可被动合并刷新，写入不重发', async () => {
  const { user, replies, calls, http } = setup();
  const expired = { statusCode: 401, data: { code: 10002, details: { reason: 'TOKEN_EXPIRED' } } };
  replies.push(biz(me()), expired, expired, iam(newPair), biz(me()), biz(1), biz(1), expired);
  await user.signIn(session);
  assert.deepEqual(await Promise.all([http.get('/a'), http.get('/b')]), [1, 1]);
  await assert.rejects(http.post('/write', {}), /未自动重发/);
  assert.equal(calls.filter((row) => row.url.endsWith('/auth/refresh')).length, 1);
  assert.equal(calls.filter((row) => row.url.endsWith('/write')).length, 1);
  assert.equal(user.token, 'next-token');
});
test('429 保留请求号并退避，5xx 不回显上游原文', async () => {
  const { replies, calls, loginWithWechat } = setup();
  replies.push(
    { statusCode: 503, data: { message: 'secret' } },
    {
      statusCode: 429,
      header: { 'Retry-After': '3' },
      data: { code: 'RATE_LIMITED', request_id: 'test-id' },
    },
  );
  await assert.rejects(loginWithWechat(), (e) => !e.message.includes('secret'));
  await assert.rejects(loginWithWechat(), (e) => e.requestId === 'test-id');
  await assert.rejects(loginWithWechat(), /秒后重试/);
  assert.equal(calls.length, 2);
});
test('退出未获 204 时只提示本地退出，不影响之后的登录', async () => {
  const { user, replies, launches } = setup();
  replies.push(biz(me()), { statusCode: 200, data: {} });
  await user.signIn(session);
  await user.logout();
  assert.equal(user.token, '');
  assert.match(launches.at(-1), /local=1/);
});

test('退出仅在到期时换发一次，撤销不依赖业务 /me 或保存新凭证', async () => {
  for (const localExpiry of [true, false]) {
    const { user, replies, calls, cache, uni, launches } = setup();
    const expired = { statusCode: 401, data: { code: 'TOKEN_EXPIRED' } };
    replies.push(biz(me()));
    await user.signIn(session);
    if (localExpiry) cache.get('sc_session_v2').expiresAt = 0;
    else replies.push(expired);
    replies.push(iam(newPair), { statusCode: 204 });
    let writes = 0;
    uni.setStorageSync = () => {
      writes++;
      throw Error('quota');
    };
    await Promise.all([user.logout(), user.logout()]);
    assert.equal(writes, 0);
    assert.equal(calls.length, localExpiry ? 3 : 4);
    assert.equal(calls.at(-2).url, 'https://iam/api/auth/refresh');
    assert.equal(calls.at(-2).data.refresh_token, session.refresh_token);
    assert.equal(calls.at(-1).url, 'https://iam/api/auth/logout');
    assert.equal(calls.at(-1).header.Authorization, 'Bearer next-token');
    assert.equal(calls.at(-1).data, undefined);
    assert.equal(cache.size, 0);
    assert.deepEqual(launches, ['/pages/login/index?logout=1']);
  }
});

test('退出复用业务轮换中的 IAM 请求，阻断业务访问并丢弃迟到的 /me', async () => {
  for (const waitingFor of ['refresh', 'profile', 'protected']) {
    const { user, replies, calls, cache, launches } = setup();
    let finish;
    const pause = (o) => (finish = o.success);
    replies.push(biz(me()), waitingFor === 'refresh' ? pause : iam(newPair));
    if (waitingFor === 'profile') replies.push(pause);
    if (waitingFor === 'protected') replies.push({ statusCode: 503 });
    replies.push({ statusCode: 204 });
    await user.signIn(session);
    const business = assert.rejects(user.accessToken('token'));
    await new Promise(setImmediate);
    const leaving = user.logout();
    await assert.rejects(user.accessToken());
    if (waitingFor === 'refresh') finish(iam(newPair));
    await leaving;
    assert.equal(calls.filter((r) => r.url.endsWith('/refresh')).length, 1);
    assert.equal(calls.length, waitingFor === 'refresh' ? 3 : 4);
    assert.equal(calls.at(-1).url, 'https://iam/api/auth/logout');
    assert.equal(calls.at(-1).header.Authorization, 'Bearer next-token');
    if (waitingFor === 'profile') finish(biz(me()));
    await business;
    assert.equal(cache.size, 0);
    assert.equal(user.token, '');
    assert.deepEqual(launches, ['/pages/login/index?logout=1']);
  }
});

test('退出轮换遇到错企业、回退、再次到期或会话替换均不再换发，不误撤销新会话', async () => {
  for (const cause of ['tenant', 'fallback', 'expired', 'replaced']) {
    const { user, replies, calls, cache, launches } = setup();
    let finish;
    replies.push(biz(me()), (o) => (finish = o.success));
    await user.signIn(session);
    cache.get('sc_session_v2').expiresAt = 0;
    const leaving = user.logout();
    if (cause === 'replaced') {
      replies.push(biz(me(second)));
      await user.signIn(switched, second);
    }
    if (cause === 'expired') replies.push({ statusCode: 401, data: { code: 'TOKEN_EXPIRED' } });
    const pair =
      cause === 'tenant' ? switched : { ...newPair, tenant_fallback: cause === 'fallback' };
    finish(iam(pair));
    await leaving;
    assert.equal(calls.filter((r) => r.url.endsWith('/refresh')).length, 1);
    const revokes = calls.filter((r) => r.url.endsWith('/logout'));
    assert.equal(revokes.length, cause === 'expired' ? 1 : 0);
    if (cause === 'replaced') {
      assert.deepEqual(launches, []);
      assert.equal(user.tenantId, second.tenant_id);
      assert.equal(cache.get('sc_session_v2').tenantId, second.tenant_id);
    } else {
      assert.equal(cache.size, 0);
      assert.deepEqual(launches, ['/pages/login/index?logout=1&local=1']);
    }
  }
});

test('退出以外的轮换仍须核对账号、客户端和原会话才能提供 AT', async () => {
  for (const profile of [
    me(first, id(7)),
    { ...me(), client_id: 'another-client' },
    { ...me(), session_ref: 'b'.repeat(64) },
  ]) {
    const { user, replies, cache } = setup();
    replies.push(biz(me()), iam(newPair), biz(profile));
    await user.signIn(session);
    await assert.rejects(user.accessToken('token'), /刷新身份异常/);
    assert.equal(user.token, '');
    assert.equal(cache.size, 0);
  }
});

test('刷新 503 不回写或重发原 RT，明确拒绝和普通资源保护不清除会话', async () => {
  for (const [statusCode, code] of [
    [503, 'AUTH_STATE_UNAVAILABLE'],
    [503, 'UNKNOWN'],
    [403, 'ACCESS_DENIED'],
    [429, 'RATE_LIMITED'],
  ]) {
    const { user, store, http, replies, calls, cache, launches } = setup();
    replies.push(
      biz(me()),
      { statusCode: 503, data: { code: 50003, details: { reason: 'AUTH_STATE_UNAVAILABLE' } } },
      { statusCode, data: { code } },
    );
    await user.signIn(session);
    await assert.rejects(http.get('/example'));
    assert.equal(user.isLoggedIn, true);
    const saved = cache.get('sc_session_v2');
    saved.expiresAt = 0;
    await Promise.all([assert.rejects(user.accessToken()), assert.rejects(user.reloadProfile())]);
    const restored = store();
    restored.hydrate();
    if (statusCode === 503) {
      assert.equal(cache.size, 0);
      assert.equal(user.token, '');
      await assert.rejects(user.accessToken());
      await assert.rejects(restored.reloadProfile());
      assert.deepEqual(launches, ['/pages/login/index?expired=1']);
    } else {
      assert.equal(cache.get('sc_session_v2'), saved);
      assert.equal(user.isLoggedIn, true);
      assert.equal(restored.token, session.access_token);
      assert.deepEqual(launches, []);
    }
    assert.equal(calls.length, 3);
    assert.equal(calls.at(-1).url, 'https://iam/api/auth/refresh');
  }
});

test('刷新因产品停用被拒时撤下门店权限，限流保留视角，恢复后重新核对档案', async () => {
  for (const statusCode of [403, 429]) {
    const { user, replies, cache, launches } = setup();
    replies.push(biz(me()), {
      statusCode,
      data: { code: statusCode === 403 ? 'ACCESS_DENIED' : 'RATE_LIMITED' },
    });
    await user.signIn(session);
    cache.get('sc_session_v2').expiresAt = 0;
    await assert.rejects(user.reloadProfile(), (error) => error.statusCode === statusCode);
    assert.equal(user.isLoggedIn, true);
    assert.deepEqual(launches, []);
    if (statusCode === 403) {
      assert.deepEqual(user.stores, []);
      assert.deepEqual(user.profile.supervisedStoreIds, []);
      assert.equal(user.currentStoreId, '');
      assert.equal(user.currentRole, undefined);
      assert.equal(cache.get('sc_session_v2').storeId, '');
      assert.throws(() => user.setView(id(4), 'MANAGER'));
      replies.push(iam(newPair), biz(me()));
      await user.reloadProfile();
    }
    assert.equal(user.currentStoreId, id(4));
    assert.equal(user.currentRole, 'MANAGER');
  }
});

test('刷新 403 后迟到的 /me 成功不能恢复权限，重新核验后才可恢复', async () => {
  const { user, replies, cache, calls, launches } = setup();
  let finishProfile;
  replies.push(biz(me()), (o) => (finishProfile = o.success), {
    statusCode: 403,
    data: { code: 'ACCESS_DENIED' },
  });
  await user.signIn(session);
  const pending = user.reloadProfile();
  await new Promise(setImmediate);
  await assert.rejects(user.accessToken(session.access_token), (error) => error.statusCode === 403);
  finishProfile(biz(me()));
  await assert.rejects(pending, /重新获取门店/);
  assert.deepEqual(user.stores, []);
  assert.deepEqual(user.profile.supervisedStoreIds, []);
  assert.equal(user.currentStoreId, '');
  assert.equal(user.currentRole, undefined);
  assert.equal(cache.get('sc_session_v2').storeId, '');
  assert.equal(cache.get('sc_session_v2').role, undefined);
  assert.equal(user.token, session.access_token);
  assert.deepEqual(launches, []);

  replies.push(biz(me()));
  await user.reloadProfile();
  assert.equal(calls.at(-1).url, 'https://biz/api/v1/me');
  assert.equal(calls.length, 4);
  assert.equal(user.currentStoreId, id(4));
  assert.equal(cache.get('sc_session_v2').role, 'MANAGER');
});

test('刷新 403 后迟到的 /me 明确撤销仍清理原会话，不影响新登录', async () => {
  for (const replaced of [false, true]) {
    const { user, replies, cache, launches } = setup();
    let finishProfile;
    replies.push(biz(me()), (o) => (finishProfile = o.success), {
      statusCode: 403,
      data: { code: 'ACCESS_DENIED' },
    });
    await user.signIn(session);
    const pending = user.reloadProfile();
    await new Promise(setImmediate);
    await assert.rejects(user.accessToken(session.access_token), (e) => e.statusCode === 403);
    if (replaced) {
      user.clearSession();
      replies.push(biz(me(second, id(7))));
      await user.signIn(switched);
    }
    finishProfile({
      statusCode: 401,
      data: { code: 10002, details: { reason: 'SESSION_REVOKED' } },
    });
    await assert.rejects(pending, (error) => error.details.reason === 'SESSION_REVOKED');
    if (replaced) {
      assert.equal(user.token, switched.access_token);
      assert.equal(cache.get('sc_session_v2').userId, id(7));
      assert.deepEqual(launches, []);
    } else {
      assert.equal(user.token, '');
      assert.equal(user.profile, null);
      assert.equal(cache.size, 0);
      assert.deepEqual(launches, ['/pages/login/index?expired=1']);
    }
  }
});

test('刷新 429 不作废在途 /me 的权限更新', async () => {
  const { user, replies, cache } = setup();
  let finishProfile;
  replies.push(biz(me()), (o) => (finishProfile = o.success), {
    statusCode: 429,
    data: { code: 'RATE_LIMITED' },
  });
  await user.signIn(session);
  const pending = user.reloadProfile();
  await new Promise(setImmediate);
  await assert.rejects(user.accessToken(session.access_token), (error) => error.statusCode === 429);
  assert.equal(user.currentRole, 'MANAGER');
  finishProfile(biz({ ...me(), roles: [], stores: [], supervised_store_ids: [] }));
  await pending;
  assert.deepEqual(user.stores, []);
  assert.equal(cache.get('sc_session_v2').role, undefined);
});

test('原 /me 返回 403 作废在途轮换档案，重查仅使用已换发的新令牌', async () => {
  const { user, replies, cache, calls, launches } = setup();
  let finishOriginal, finishRotated;
  replies.push(
    biz(me()),
    (o) => (finishOriginal = o.success),
    iam(newPair),
    (o) => (finishRotated = o.success),
    biz(me()),
  );
  await user.signIn(session);
  const original = user.reloadProfile();
  await new Promise(setImmediate);
  const rotating = user.accessToken(session.access_token);
  await new Promise(setImmediate);
  finishOriginal({ statusCode: 403 });
  await assert.rejects(original, (error) => error.statusCode === 403);
  finishRotated(biz(me()));
  await assert.rejects(rotating, /重新获取门店/);
  assert.deepEqual(user.stores, []);
  assert.equal(user.currentRole, undefined);
  assert.equal(cache.size, 0);
  assert.deepEqual(launches, []);

  await user.reloadProfile();
  assert.equal(calls.filter((call) => call.url.endsWith('/refresh')).length, 1);
  assert.equal(calls.at(-1).header.Authorization, 'Bearer next-token');
  assert.equal(user.currentRole, 'MANAGER');
  assert.equal(cache.get('sc_session_v2').pair.refresh_token, newPair.refresh_token);
});

test('退出请求尚未送达时冷启动不能恢复原登录，迟到的撤销不清理新身份', async () => {
  const { user, store, replies, cache, launches } = setup();
  let finish;
  replies.push(biz(me()), (request) => {
    finish = request.success;
  });
  await user.signIn(session);
  const leaving = user.logout();
  const restarted = store();
  restarted.hydrate();
  assert.equal(restarted.token, '');
  assert.equal(cache.has('sc_session_v2'), false);
  replies.push(biz(me(second)));
  await user.signIn(switched, second);
  finish({ statusCode: 204 });
  await leaving;
  assert.equal(cache.get('sc_session_v2').tenantId, second.tenant_id);
  assert.deepEqual(launches, []);
});

test('轮换已成功而业务 /me 暂时保护时仅重查新凭证，旧 RT 不得落盘或重放', async () => {
  const { user, replies, calls, cache } = setup();
  replies.push(
    biz(me()),
    iam(newPair),
    { statusCode: 503, data: { code: 50003, details: { reason: 'AUTH_STATE_UNAVAILABLE' } } },
    biz(me()),
  );
  await user.signIn(session);
  await assert.rejects(user.accessToken('token'));
  assert.equal(cache.size, 0);
  assert.throws(() => user.setView(id(4), 'MANAGER'));
  await user.reloadProfile();
  assert.equal(calls.filter((r) => r.url.endsWith('/refresh')).length, 1);
  assert.equal(calls.at(-1).header.Authorization, 'Bearer next-token');
  assert.equal(cache.get('sc_session_v2').pair.refresh_token, newPair.refresh_token);
});

test('IAM 选择的回退企业只在登录提示一次，恢复、刷新不重放提示', async () => {
  const { user, replies, store, uni } = setup();
  const messages = [];
  uni.showToast = ({ title }) => messages.push(title);
  replies.push(biz(me()), biz(me()), iam(newPair), biz(me()));
  await user.signIn({ ...session, tenant_fallback: true });
  const restored = store();
  restored.hydrate();
  await restored.reloadProfile();
  await restored.accessToken('token');
  assert.equal(messages.length, 1);
  assert.match(messages[0], /上次企业/);
});
test('目标企业已撤权时保留来源身份，切换失败不刷新', async () => {
  const { user, replies, calls } = setup();
  replies.push(biz(me()), { statusCode: 403, data: { code: 'ACCESS_DENIED' } });
  await user.signIn(session);
  await assert.rejects(user.changeTenant(second.tenant_id), (e) => e.statusCode === 403);
  assert.equal(user.tenantId, first.tenant_id);
  assert.equal(user.token, 'token');
  assert.equal(calls.length, 2);
});
