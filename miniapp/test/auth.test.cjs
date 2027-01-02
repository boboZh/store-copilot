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
    account_id: account,
    membership_id: tenant === first ? id(7) : id(8),
    display_name: '李明',
    client_id: clientId,
    session_ref: (tenant === first ? 'a' : 'b').repeat(64),
    tenant_id: tenant.tenant_id,
    access: 'AUTHORIZED',
    context_version: '1',
    current_role_id: id(100),
    grant_id: id(201),
    tenant_scope: false,
    region_ids: [],
    permissions: ['memo.own.read'],
    roles: [100, 101].map((n) => ({ id: id(n), name: '门店协作', kind: 'CUSTOM' })),
    stores: [4, 5].map((n) => ({
      id: id(n),
      name: '同名店',
      store_code: 'S' + n,
      lifecycle_stage: 'REGULAR',
      region_id: id(6),
      status: 'ACTIVE',
    })),
  };
}

function at(target = first, changes = {}) {
  const claims = {
    sub: id(3),
    client_id: clientId,
    client_type: 'WECHAT_MINI',
    tenant_id: target.tenant_id,
    membership_id: target === first ? id(7) : id(8),
    sid: target === first ? id(11) : id(12),
    account_token_version: 1,
    membership_version: 1,
    tenant_version: 1,
    entitlement_version: 1,
    ...changes,
  };
  return 'header.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature';
}
function noRole() {
  return {
    ...me(),
    context_version: '2',
    access: 'BASIC',
    roles: [],
    permissions: [],
    stores: [],
    grant_id: null,
    current_role_id: null,
  };
}
function nextRole() {
  return {
    ...me(),
    context_version: '2',
    current_role_id: id(101),
    grant_id: id(202),
    stores: [me().stores[1]],
  };
}
function setup(testPhoneEnabled = false, platformV2 = false) {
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
    base64ToArrayBuffer: (raw) => Uint8Array.from(Buffer.from(raw, 'base64')).buffer,
    switchTab: ({ url }) => launches.push(url),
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
      const success = options.success;
      options.success = (res) =>
        success({
          header: {
            'X-Session-Ref': options.header['X-Session-Ref'],
            'X-Context-Version': options.url.endsWith('/me/role')
              ? res.data?.data?.context_version
              : options.header['X-Context-Version'],
          },
          ...res,
        });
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
        platformV2,
        platformUrl: 'https://biz/api/v2',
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
    new Function('exports', 'require', 'uni', 'getCurrentPages', 'wx', outputText)(
      exports,
      (key) => {
        assert.ok(modules[key], 'missing module ' + key);
        return modules[key];
      },
      uni,
      () => [{ route: 'pages/home/index' }],
      { getRandomValues: async () => ({ randomValues: new Uint8Array(16).buffer }) },
    );
    return exports;
  }
  modules['../../../shared/platform-v2'] = load(
    fs.readFileSync(path.join(__dirname, '../../shared/platform-v2.ts'), 'utf8'),
  );
  for (const name of [
    'types/api',
    'types/domain',
    'utils/storage',
    'utils/transport',
    'api/auth',
    'api/platform',
    'api/profile',
    'stores/user',
    'utils/request',
    'api/files',
  ]) {
    const source = fs.readFileSync(path.join(__dirname, '../src', name + '.ts'), 'utf8');
    modules['@/' + name] = load(source);
    if (name === 'api/profile') modules['./profile'] = modules['@/api/profile'];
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
    modules['@/pages/report/progress'] = { useProgress: () => ({ acceptReceipt() {} }) };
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
      onHide: (fn) => (hooks.hide = fn),
      onLoad: (fn) => (hooks.open = fn),
      onUnload: (fn) => (hooks.close = fn),
    };
    const source = fs
      .readFileSync(path.join(__dirname, '../src/pages/' + name + '/index.vue'), 'utf8')
      .split('<script setup lang="ts">')[1]
      .split('</script>')[0];
    if (name === 'mine')
      return {
        ...load(
          source +
            '\nexport { openSwitcher, rows, choices, activeRow, pick, tenantError, loadTenants, logout };',
        ),
        ...hooks,
      };
    return {
      ...load(
        source +
          '\nexport { authorize, choose,resume, message, step, cancel, testLogin, phone, start, reset };',
      ),
      ...hooks,
    };
  }
  const store = () => modules['@/stores/user'].useUserStore(modules.pinia.createPinia());
  const user = modules['@/stores'].useUserStore();
  user.hydrate();
  return {
    calls,
    picker: (source) => {
      modules['@dcloudio/uni-app'] = { onHide: () => {} };
      modules['../../../../shared/platform-v2'] = modules['../../../shared/platform-v2'];
      return load(source);
    },
    loginCount: () => loginCount,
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
  membership_id: id(7),
  membership_version: 1,
  tenant_id: first.tenant_id,
  tenant_fallback: false,
  access_token: at(),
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

test('会话读取或无效会话清理失败后仍初始化，重新登录并联网时复验', async () => {
  const { nextTick } = require('vue');
  for (const failure of ['read', 'clear']) {
    const { launchApp, uni, cache, networkListeners, user, replies } = setup();
    const messages = [];
    const syncs = [];
    let cleanups = 0;
    uni.showToast = ({ title }) => messages.push(title);
    const failSession = (operation) => (key, value) => {
      if (key === 'sc_session_v3') throw new Error('storage unavailable');
      return operation(key, value);
    };
    const storage = { ...uni };
    if (failure === 'read') {
      uni.getStorageSync = failSession(storage.getStorageSync);
    } else {
      cache.set('sc_session_v3', { pair: {} });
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
    replies.push(biz(me()));
    networkChanged({ isConnected: true, networkType: 'wifi' });
    await nextTick();
    await new Promise(setImmediate);
    assert.equal(user.can('memo.own.read'), true);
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
  assert.equal(calls[2].header.Authorization, 'Bearer ' + session.access_token);
  assert.equal(calls[2].url, 'https://biz/api/v1/example');
  assert.equal(calls[1].header.Authorization, 'Bearer ' + session.access_token);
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
  replies.push(biz(me()));
  await user.selectStore(id(5));
  assert.equal(cache.size, 1);
  const restored = store();
  restored.hydrate();
  assert.equal(restored.isLoggedIn, false);
  await restored.reloadProfile();
  assert.equal(restored.isLoggedIn, true);
  assert.equal(restored.currentStoreId, id(5));
  assert.equal(restored.currentRole, id(100));
  assert.equal(restored.draftScope, user.draftScope);
  restored.clearSession();
  assert.equal(cache.size, 0);
  assert.equal(restored.profile, null);
});

test('同名同权角色只采纳服务端返回范围，另一会话独立，A→B→A 旧版本不可提交', async () => {
  const { user, replies, calls, store, http } = setup();
  const peer = store();
  replies.push(
    biz(me()),
    biz({ ...me(), session_ref: 'c'.repeat(64) }),
    biz(nextRole()),
    biz({ ...me(), context_version: '3' }),
  );
  await user.signIn(session);
  await peer.signIn({ ...session, access_token: at(first, { sid: id(99) }) });
  const old = user.viewEpoch,
    original = user.partition;
  await user.selectRole(id(101));
  assert.equal(user.currentStoreId, id(5));
  assert.equal(user.currentRole, id(101));
  assert.notEqual(user.partition, original);
  assert.equal(peer.currentRole, id(100));
  assert.equal(peer.profile.contextVersion, '1');
  assert.equal(calls[2].method, 'PUT');
  assert.deepEqual(calls[2].data, { role_id: id(101) });
  assert.equal(calls[2].header['X-Context-Version'], '1');
  assert.equal(calls[2].header['X-Session-Ref'], 'a'.repeat(64));
  await user.selectRole(id(100));
  assert.equal(user.profile.contextVersion, '3');
  await assert.rejects(http.post('/write', {}, { viewEpoch: old }), /变更/);
  assert.equal(calls.length, 4);
});

test('回退视角写盘失败时立即应用最新门店和权限，不能选回已撤销的门店', async () => {
  const { user, replies, uni } = setup();
  const revoked = me();
  revoked.stores.pop();
  revoked.context_version = '2';
  replies.push(biz(me()), biz(me()), biz(revoked));
  await user.signIn(session);
  await user.selectStore(id(5));
  uni.setStorageSync = () => {
    throw Error('quota');
  };
  await assert.rejects(user.reloadProfile(), /存储/);
  assert.equal(user.currentStoreId, id(4));
  assert.equal(user.currentRole, id(100));
  assert.deepEqual(user.profile.permissions, ['memo.own.read']);
  assert.deepEqual(
    user.stores.map((store) => store.storeId),
    [id(4)],
  );
  replies.push(biz(revoked));
  await assert.rejects(user.selectStore(id(5)), /权限/);
});

test('拒绝旧管辖字段、错误的角色绑定和版本或停用门店，不写入会话', async () => {
  const { user, replies, cache } = setup();
  const profile = me();
  for (const change of [
    { stores: [{ ...profile.stores[0], subscription_scenes: [] }] },
    { supervised_store_ids: undefined },
    { supervised_store_ids: [id(9)] },
    { supervised_store_ids: [id(5), id(5)] },
    { roles: [profile.roles[1]] },
    { grant_id: null },
    { context_version: 1 },
    { membership_id: id(19) },
    { roles: [{ ...profile.roles[0], user_id: id(9) }, profile.roles[1]] },
    { roles: [] },
    { permissions: ['a', 'a'] },
    { stores: [{ ...profile.stores[0], status: 'DISABLED' }, profile.stores[1]] },
  ]) {
    replies.push(biz({ ...profile, ...change }));
    await assert.rejects(user.signIn(session));
    assert.equal(user.isLoggedIn, false);
    assert.equal(cache.size, 0);
  }
});

const newPair = {
  ...session,
  access_token: at(first, { jti: 'next' }),
  refresh_token: 's'.repeat(43),
};
const switched = {
  ...newPair,
  tenant_id: second.tenant_id,
  membership_id: id(8),
  access_token: at(second),
};
const candidates = iam({ account_id: id(3), tenant_id: first.tenant_id, tenants: [first, second] });
test('关闭后目标身份不符、暂时保护和写盘失败不得恢复来源，只重试目标复验', async () => {
  const { user, replies, calls, uni, cache } = setup();
  replies.push(
    biz(me()),
    iam(switched),
    biz({ closed: true }),
    biz(me(second, id(9))),
    { statusCode: 503 },
    biz(me(second)),
    biz(me(second)),
  );
  await user.signIn(session, first);
  await assert.rejects(user.changeTenant(second));
  assert.equal(user.switching, true);
  assert.equal(user.currentRole, undefined);
  assert.equal(cache.size, 0);
  await assert.rejects(user.confirmTenant());
  const save = uni.setStorageSync;
  uni.setStorageSync = () => {
    throw Error('quota');
  };
  await assert.rejects(user.confirmTenant(), /存储/);
  uni.setStorageSync = save;
  await user.confirmTenant();
  assert.equal(user.tenantId, second.tenant_id);
  assert.equal(calls.filter((c) => c.url.endsWith('/me/close-context')).length, 1);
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
  user.clearSession();
  await user.signIn(switched, second);
  success(biz(true));
  denied({ statusCode: 401 });
  await Promise.all([assert.rejects(a, /变更/), assert.rejects(b, /变更/)]);
  assert.equal(user.token, switched.access_token);
  assert.equal(launches.length, 0);
});

test('并发恢复和业务请求仅刷新一次，刷新不携带 AT，轮换后保存新令牌', async () => {
  const { user, cache, store, replies, calls } = setup();
  const { status, ...rotated } = newPair;
  replies.push(biz(me()), iam(rotated), biz(me()));
  await user.signIn(session);
  cache.get('sc_session_v3').expiresAt = Date.now() - 1;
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
  assert.equal(calls[2].header.Authorization, 'Bearer ' + newPair.access_token);
  assert.equal(cache.get('sc_session_v3').pair.refresh_token, newPair.refresh_token);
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
    cache.get('sc_session_v3').expiresAt = 0;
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
    biz({ ...nextRole(), context_version: '1' }),
    (o) => (finishProfile = o.success),
    (o) => (finishRefresh = o.success),
    biz({ ...me(), context_version: '2' }),
  );
  await user.signIn(session);

  const pending = user.reloadProfile();
  await new Promise(setImmediate);
  const expiredAt = cache.get('sc_session_v3').expiresAt;
  t.mock.method(Date, 'now', () => expiredAt);
  const refresh = user.accessToken();
  assert.equal(cache.size, 0);
  finishProfile(biz({ ...me(), context_version: '2' }));
  await pending;
  assert.equal(user.currentRole, id(100));
  assert.equal(cache.size, 0);
  const restarted = store();
  restarted.hydrate();
  assert.equal(restarted.token, '');
  finishRefresh(iam(rotated));
  assert.equal(await refresh, newPair.access_token);
  assert.equal(cache.get('sc_session_v3').role, id(100));
  assert.deepEqual(cache.get('sc_session_v3').pair, rotated);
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
    assert.equal(calls[2].header.Authorization, 'Bearer ' + session.access_token);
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

test('切企关闭丢包只重试原会话确认，关闭前不启用目标或发送业务', async () => {
  const { user, replies, calls, loginPage, http, cache, launches } = setup();
  replies.push(
    biz(me()),
    candidates,
    iam(switched),
    (o) => o.fail({ errMsg: 'timeout' }),
    biz({ closed: true }),
    biz(me(second)),
  );
  await user.signIn(session, first);
  const page = loginPage();
  await page.open({ switch: '1' });
  await page.choose(second);
  assert.equal(user.switching, true);
  assert.equal(user.token, session.access_token);
  assert.equal(cache.size, 0);
  await assert.rejects(http.get('/example'));
  await assert.rejects(user.changeTenant(second));
  assert.equal(calls.length, 4);
  await page.resume();
  assert.equal(user.token, switched.access_token);
  assert.equal(user.tenantName, '乙');
  assert.equal(calls[1].url, 'https://iam/api/iam/me');
  assert.deepEqual(calls[2].data, { target_tenant_id: second.tenant_id });
  for (const req of calls.slice(3, 5)) {
    assert.equal(req.url, 'https://biz/api/v1/me/close-context');
    assert.equal(req.method, 'POST');
    assert.equal(req.data, undefined);
    assert.equal(req.header.Authorization, 'Bearer ' + session.access_token);
    assert.equal(req.header['X-Context-Version'], '1');
    assert.equal(req.header['X-Session-Ref'], 'a'.repeat(64));
  }
  assert.equal(calls[5].header.Authorization, 'Bearer ' + switched.access_token);
  assert.deepEqual(launches, ['/pages/home/index']);
});

test('切企在途断网，已签发目标保留，联网后只复核来源、关闭并验证目标', async () => {
  const { user, replies, calls, launchApp, networkListeners, cache } = setup();
  launchApp(
    () => {},
    () => {},
  );
  const [networkChanged] = networkListeners;
  let issue;
  replies.push(biz(me()), (o) => (issue = o.success));
  await user.signIn(session);
  const sending = user.changeTenant(second);
  await new Promise(setImmediate);
  await assert.rejects(user.accessToken(session.access_token), /切换待确认/);
  networkChanged({ isConnected: false, networkType: 'none' });
  assert.equal(user.paused, true);
  replies.push((o) => o.fail({ errMsg: 'offline' }));
  issue(iam(switched));
  await assert.rejects(sending);
  assert.equal(user.switching, true);
  assert.equal(user.token, session.access_token);
  assert.equal(user.currentRole, undefined);
  assert.equal(cache.size, 0);
  networkChanged({ isConnected: true, networkType: 'wifi' });
  await assert.rejects(user.changeTenant(second), /切换待确认/);
  replies.push(biz(nextRole()), biz({ closed: true }), biz(me(second)));
  await user.confirmTenant();
  assert.deepEqual(
    calls.map((c) => c.url.split('/').pop()),
    ['me', 'switch-tenant', 'me', 'me', 'close-context', 'me'],
  );
  assert.equal(calls[4].header.Authorization, 'Bearer ' + session.access_token);
  assert.equal(calls[4].header['X-Context-Version'], '2');
  assert.equal(user.token, switched.access_token);
});

test('切企在途本人版本推进，旧企业列表作废，关闭复核不得回退来源版本', async () => {
  const { user, replies, calls } = setup();
  let issue, list;
  replies.push(
    biz(me()),
    (o) => (issue = o.success),
    (o) => (list = o.success),
    biz(nextRole()),
  );
  await user.signIn(session);
  const sending = user.changeTenant(second);
  const reading = user.candidates();
  await new Promise(setImmediate);
  await user.reloadProfile();
  list(candidates);
  await assert.rejects(reading, /视角已变更/);
  replies.push(biz(me()));
  issue(iam(switched));
  await assert.rejects(sending, /原会话不匹配/);
  assert.equal(user.switching, true);
  assert.equal(user.can('memo.own.read'), false);
  replies.push(biz(nextRole()), biz({ closed: true }), biz(me(second)));
  await user.confirmTenant();
  assert.equal(calls.filter((c) => c.url.endsWith('/switch-tenant')).length, 1);
  assert.equal(calls.at(-2).header['X-Context-Version'], '2');
  assert.equal(user.tenantId, second.tenant_id);
});

test('取得原凭据后、切企发出前开始轮换，旧凭据不发切企请求', async () => {
  const { user, replies, calls } = setup();
  let refresh;
  replies.push(biz(me()), (o) => (refresh = o.success), biz(me()));
  await user.signIn(session);
  const sending = user.changeTenant(second);
  const rotating = user.accessToken(session.access_token);
  await assert.rejects(sending, /正在更新登录信息/);
  refresh(iam(newPair));
  assert.equal(await rotating, newPair.access_token);
  assert.deepEqual(
    calls.map((c) => c.url.split('/').pop()),
    ['me', 'refresh', 'me'],
  );
});

test('切企在途暂停并退出，注销确认前迟到的签发结果不能接管会话', async () => {
  const { user, replies, calls } = setup();
  let issue, revoke;
  replies.push(
    biz(me()),
    (o) => (issue = o.success),
    (o) => (revoke = o.success),
  );
  await user.signIn(session);
  const sending = user.changeTenant(second);
  await new Promise(setImmediate);
  user.pause();
  const logout = user.logout();
  issue(iam(switched));
  await assert.rejects(sending, /正在退出登录/);
  assert.equal(user.switching, false);
  revoke({ statusCode: 204 });
  await logout;
  assert.equal(user.token, '');
  assert.equal(calls.length, 3);
});

test('取消先于签发不再发请求，卸载后未知结果提示核对偏好，换号不接续迟到目标', async () => {
  for (const stage of ['beforeSend', 'timeout', 'denied', 'replaced', 'issued']) {
    const { user, replies, loginPage, uni, calls, launches } = setup();
    const messages = [];
    uni.showToast = ({ title }) => messages.push(title);
    let finish;
    replies.push(biz(me()), candidates, (o) => (finish = o));
    await user.signIn(session);
    const page = loginPage();
    await page.open({ switch: '1' });
    const sending = page.choose(second);
    if (stage !== 'beforeSend') await new Promise(setImmediate);
    page.close();
    if (stage === 'replaced') {
      user.clearSession();
      replies.push(biz(me()));
      await user.signIn(session);
    }
    if (stage === 'timeout') finish.fail({ errMsg: 'timeout' });
    if (stage === 'denied') finish.success({ statusCode: 403 });
    if (stage === 'replaced' || stage === 'issued') {
      replies.push((o) => o.fail({ errMsg: 'timeout' }));
      finish.success(iam(switched));
    }
    await sending;
    assert.equal(user.tenantId, first.tenant_id);
    assert.deepEqual(launches, []);
    assert.equal(calls.length, stage === 'beforeSend' ? 2 : stage === 'replaced' ? 4 : 3);
    assert.equal(user.switching, stage === 'issued');
    if (['timeout', 'issued'].includes(stage)) assert.match(messages[0], /企业偏好/);
    else assert.deepEqual(messages, []);
  }
});
test('测试手机号默认关闭，开启后只走业务模拟接口，选择租户后也不保存手机号', async () => {
  const phone = '13000000000';
  const disabled = setup();
  await assert.rejects(disabled.loginWithTestPhone(phone));
  assert.equal(disabled.calls.length, 0);
  const { loginPage, replies, user, calls, cache, uni } = setup(true);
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
  const mine = loginPage('mine');
  replies.push(biz(me(second)));
  await mine.show();
  mine.openSwitcher('tenant');
  assert.deepEqual(
    mine.choices.value.map((t) => t.name),
    ['甲', '乙'],
  );
  assert.equal(calls.length, 4);
  let modal;
  uni.showModal = (options) => (modal = options);
  mine.pick(first.tenant_id);
  assert.equal(modal.editable, true);
  replies.push(biz({ ...session, status: 'SUCCESS' }), biz({ closed: true }), biz(me()));
  await modal.success({ confirm: true, content: phone });
  assert.equal(user.tenantId, first.tenant_id);
  assert.deepEqual(calls[4].data, { phone, tenant_id: first.tenant_id });
  assert.deepEqual(await user.candidates(), [first, second]);
  assert.equal(calls.length, 7);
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
const oneTenant = iam({ account_id: id(3), tenant_id: first.tenant_id, tenants: [first] });

test('我的依次显示企业、门店、角色，只有多项可切换', async () => {
  for (const multiple of ['store', 'role', 'tenant', 'none']) {
    const { loginPage, user, replies, calls, launches } = setup();
    const profile = me();
    if (multiple !== 'role') profile.roles.pop();
    if (multiple !== 'store') profile.stores.pop();
    replies.push(biz(profile), biz(profile), multiple === 'tenant' ? candidates : oneTenant);
    await user.signIn(session);
    const mine = loginPage('mine');
    await mine.show();
    assert.deepEqual(
      mine.rows.value.map((row) => [row.label, row.value]),
      [
        ['企业', '甲'],
        ['门店', '同名店'],
        ['角色', '门店协作'],
      ],
    );
    for (const row of mine.rows.value) {
      if (row.kind === multiple) continue;
      assert.equal(row.action, '');
      mine.openSwitcher(row.kind);
      assert.equal(mine.activeRow.value, undefined);
    }
    if (multiple !== 'none') {
      mine.openSwitcher(multiple);
      assert.equal(mine.activeRow.value.kind, multiple);
      const expected = { store: [4, 5], role: [100, 101], tenant: [1, 2] };
      assert.deepEqual(
        mine.choices.value.map((v) => v.id),
        expected[multiple].map(id),
      );
    }
    assert.equal(calls.length, 3);
    assert.deepEqual(launches, []);
  }
});

test('切换门店不换角色和企业，重名门店显示编码，当前项及其他列表的选项不可提交', async () => {
  const { loginPage, user, replies, calls, launches } = setup();
  replies.push(biz(me()), biz(me()), candidates, biz(me()));
  await user.signIn(session, first);
  const mine = loginPage('mine');
  const refreshing = mine.show();
  mine.openSwitcher('store');
  assert.equal(mine.activeRow.value, undefined);
  await refreshing;
  mine.openSwitcher('store');
  assert.equal(mine.activeRow.value.detail, 'S4');
  assert.match(mine.choices.value[1].detail, /^S5 · /);
  mine.pick(user.currentStoreId);
  mine.pick(id(101));
  assert.equal(mine.activeRow.value.kind, 'store');
  assert.equal(calls.length, 3);
  const selecting = mine.pick(id(5));
  assert.equal(mine.activeRow.value, undefined);
  mine.pick(id(4));
  await selecting;
  assert.equal(calls.length, 4);
  assert.equal(user.currentStoreId, id(5));
  assert.equal(user.currentRole, id(100));
  assert.equal(user.tenantId, first.tenant_id);
  assert.deepEqual(launches, ['/pages/home/index']);
});

test('切换角色后优先保留仍有权限的门店，重新发放同一角色授权不继承旧店', async () => {
  const { loginPage, user, replies } = setup();
  const newRole = { ...nextRole(), stores: me().stores };
  replies.push(
    biz(me()),
    biz(me()),
    biz(me()),
    oneTenant,
    biz(newRole),
    biz({ ...newRole, grant_id: id(203), context_version: '3' }),
  );
  await user.signIn(session, first);
  await user.selectStore(id(5));
  const mine = loginPage('mine');
  await mine.show();
  mine.openSwitcher('role');
  await mine.pick(id(101));
  assert.equal(user.currentRole, id(101));
  assert.equal(user.currentStoreId, id(5));
  assert.equal(user.tenantId, first.tenant_id);
  await user.reloadProfile();
  assert.equal(user.currentStoreId, id(4));
});

test('尚未选定角色时先明确选择，多角色弹出列表，唯一角色直接启用', async () => {
  for (const multiple of [false, true]) {
    const { loginPage, user, replies } = setup();
    const profile = {
      ...noRole(),
      context_version: '1',
      access: 'AUTHORIZED',
      roles: multiple ? me().roles : me().roles.slice(1),
    };
    replies.push(
      biz(profile),
      biz(profile),
      oneTenant,
      biz({ ...nextRole(), roles: profile.roles }),
    );
    await user.signIn(session);
    const mine = loginPage('mine');
    await mine.show();
    assert.deepEqual(
      mine.rows.value.map((row) => row.kind),
      ['tenant', 'role'],
    );
    assert.equal(mine.rows.value[1].action, multiple ? '切换' : '启用');
    await mine.openSwitcher('role');
    if (multiple) {
      assert.equal(user.currentRole, undefined);
      assert.equal(mine.choices.value.length, 2);
      await mine.pick(id(101));
    }
    assert.equal(mine.activeRow.value, undefined);
    assert.equal(user.currentRole, id(101));
    assert.equal(user.currentStoreId, id(5));
  }
});

test('企业列表暂不可用时仍可选角色和门店，独立重试并忽略离页后的结果', async () => {
  const { loginPage, user, replies } = setup();
  let finish;
  replies.push(biz(me()), biz(me()), { statusCode: 503 }, (o) => (finish = o.success));
  await user.signIn(session, first);
  const mine = loginPage('mine');
  await mine.show();
  assert.match(mine.tenantError.value, /企业/);
  assert.deepEqual(
    mine.rows.value.map((r) => r.action),
    ['', '切换', '切换'],
  );
  const pending = mine.loadTenants();
  await new Promise(setImmediate);
  mine.openSwitcher('store');
  assert.equal(mine.activeRow.value.kind, 'store');
  mine.hide();
  finish(candidates);
  await pending;
  assert.equal(mine.activeRow.value, undefined);
  assert.equal(mine.rows.value[0].action, '');
});

test('我的没有角色时仍可切换企业，选中目标才确认，取消保留原企业', async () => {
  const { loginPage, user, replies, launches, uni } = setup();
  replies.push(biz(noRole()), biz(noRole()), candidates);
  await user.signIn(session, first);
  const mine = loginPage('mine');
  await mine.show();
  let modal;
  uni.showModal = (options) => (modal = options);
  mine.openSwitcher('tenant');
  assert.equal(modal, undefined);
  assert.equal(mine.choices.value.length, 2);
  mine.pick(second.tenant_id);
  assert.equal(mine.activeRow.value, undefined);
  assert.match(modal.title, /乙/);
  await modal.success({ confirm: false });
  assert.equal(user.tenantId, first.tenant_id);
  assert.deepEqual(launches, []);
});

test('我的页面切换角色、换企业、重启恢复和退出', async () => {
  const { loginPage, user, replies, calls, launches, cache, store } = setup();
  replies.push(
    biz(me()),
    biz(me()),
    candidates,
    biz(nextRole()),
    biz(nextRole()),
    candidates,
    iam(switched),
    biz({ closed: true }),
    biz(me(second)),
    biz(me(second)),
  );
  await user.signIn(session, first);
  const mine = loginPage('mine');
  await mine.show();
  mine.openSwitcher('role');
  await mine.pick(id(101));
  assert.equal(mine.activeRow.value, undefined);
  assert.equal(user.currentRole, id(101));
  assert.equal(user.currentStoreId, id(5));
  const storeRow = mine.rows.value.find((row) => row.kind === 'store');
  assert.equal(storeRow.action, '');
  assert.equal(storeRow.detail, undefined);
  mine.hide();
  await mine.show();
  mine.openSwitcher('tenant');
  mine.pick(first.tenant_id);
  assert.equal(calls.length, 6);
  mine.pick(second.tenant_id);
  assert.equal(mine.activeRow.value, undefined);
  await new Promise(setImmediate);
  assert.equal(user.tenantId, second.tenant_id);
  assert.equal(user.currentRole, id(100));
  assert.equal(launches.at(-1), '/pages/home/index');
  assert.deepEqual(calls[6].data, { target_tenant_id: second.tenant_id });
  assert.equal(calls[8].header.Authorization, 'Bearer ' + switched.access_token);
  const restored = store();
  restored.hydrate();
  await restored.reloadProfile();
  assert.equal(restored.tenantName, '乙');
  replies.push({ statusCode: 204 });
  await mine.logout();
  assert.equal(calls.at(-1).url, 'https://iam/api/auth/logout');
  assert.equal(calls.at(-1).data, undefined);
  assert.equal(calls.at(-1).header.Authorization, 'Bearer ' + switched.access_token);
  assert.equal(cache.size, 0);
  assert.equal(launches.at(-1), '/pages/login/index?logout=1');
});

test('退出或切换后旧预签名响应不能用于上传', async () => {
  const { user, replies, uploadPrivateImage } = setup();
  let done;
  replies.push(biz(me()), (o) => (done = o.success), biz(me(second)));
  await user.signIn(session);
  const pending = uploadPrivateImage('MEMO', 'image/png', new ArrayBuffer(4), {
    store_id: user.currentStoreId,
    operation: 'memo.create',
    resource_id: null,
  });
  await new Promise(setImmediate);
  user.clearSession();
  await user.signIn(switched, second);
  done(biz({ object_key: first.tenant_id + '/MEMO/20261224/example.png' }));
  await assert.rejects(pending, /变更/);
});

test('仅显示服务端投影门店，明确拒绝撤下视角', async () => {
  const { user, replies } = setup();
  const current = me();
  current.roles.shift();
  current.current_role_id = id(101);
  current.stores.shift();
  replies.push(biz(current), { statusCode: 403 });
  await user.signIn(session);
  assert.equal(user.currentStoreId, id(5));
  assert.equal(user.currentRole, id(101));
  await assert.rejects(user.reloadProfile(), /联系管理员/);
  assert.equal(user.isLoggedIn, true);
  assert.equal(user.stores.length, 0);
});

test('测试凭证到期不向 IAM 请求刷新，保存的会话需先复验权限', async () => {
  const { user, cache, store, http, replies, calls } = setup(true);
  replies.push(biz(me()));
  await user.signIn(session, undefined, true);
  cache.get('sc_session_v3').expiresAt = 0;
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
    if (cause === '过期') cache.get('sc_session_v3').expiresAt = 0;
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
  user.clearSession();
  await user.signIn(switched, second);
  rejectProfile({ statusCode: 401 });
  await opening;
  await page.start();
  page.reset();
  assert.equal(user.token, switched.access_token);
  assert.equal(calls.length, 3);
  assert.deepEqual(launches, []);
  page.close();
});

test('零门店仍可查看企业，最后一店撤销后清空视角，跨企业须换 sid', async () => {
  const { user, replies } = setup();
  const empty = noRole();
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
  replies.splice(0, 0, iam(switched), biz({ closed: true }));
  await assert.rejects(user.changeTenant(second));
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
  assert.equal(user.token, newPair.access_token);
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
    if (localExpiry) cache.get('sc_session_v3').expiresAt = 0;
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
    assert.equal(calls.at(-1).header.Authorization, 'Bearer ' + newPair.access_token);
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
    const business = assert.rejects(user.accessToken(session.access_token));
    await new Promise(setImmediate);
    const leaving = user.logout();
    await assert.rejects(user.accessToken());
    if (waitingFor === 'refresh') finish(iam(newPair));
    await leaving;
    assert.equal(calls.filter((r) => r.url.endsWith('/refresh')).length, 1);
    assert.equal(calls.length, waitingFor === 'refresh' ? 3 : 4);
    assert.equal(calls.at(-1).url, 'https://iam/api/auth/logout');
    assert.equal(calls.at(-1).header.Authorization, 'Bearer ' + newPair.access_token);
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
    cache.get('sc_session_v3').expiresAt = 0;
    const leaving = user.logout();
    if (cause === 'replaced') {
      replies.push(biz(me(second)));
      user.clearSession();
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
      assert.equal(cache.get('sc_session_v3').tenantId, second.tenant_id);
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
    await assert.rejects(user.accessToken(session.access_token), /刷新身份异常/);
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
    const saved = cache.get('sc_session_v3');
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
      assert.equal(cache.get('sc_session_v3'), saved);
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
    cache.get('sc_session_v3').expiresAt = 0;
    await assert.rejects(user.reloadProfile(), (error) => error.statusCode === statusCode);
    assert.equal(user.isLoggedIn, true);
    assert.deepEqual(launches, []);
    if (statusCode === 403) {
      assert.deepEqual(user.stores, []);
      assert.deepEqual(user.profile.permissions, []);
      assert.equal(user.currentStoreId, '');
      assert.equal(user.currentRole, undefined);
      assert.equal(cache.get('sc_session_v3').storeId, '');
      assert.equal(user.can('memo.own.read'), false);
      replies.push(iam(newPair), biz(me()));
      await user.reloadProfile();
    }
    assert.equal(user.currentStoreId, id(4));
    assert.equal(user.currentRole, id(100));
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
  assert.deepEqual(user.profile.permissions, []);
  assert.equal(user.currentStoreId, '');
  assert.equal(user.currentRole, undefined);
  assert.equal(cache.get('sc_session_v3').storeId, '');
  assert.equal(cache.get('sc_session_v3').role, undefined);
  assert.equal(user.token, session.access_token);
  assert.deepEqual(launches, []);

  replies.push(biz(me()));
  await user.reloadProfile();
  assert.equal(calls.at(-1).url, 'https://biz/api/v1/me');
  assert.equal(calls.length, 4);
  assert.equal(user.currentStoreId, id(4));
  assert.equal(cache.get('sc_session_v3').role, id(100));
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
      const other = { ...switched, access_token: at(second, { sub: id(7) }) };
      await user.signIn(other);
    }
    finishProfile({
      statusCode: 401,
      data: { code: 10002, details: { reason: 'SESSION_REVOKED' } },
    });
    await assert.rejects(pending, (error) => error.details.reason === 'SESSION_REVOKED');
    if (replaced) {
      assert.equal(user.token, at(second, { sub: id(7) }));
      assert.equal(cache.get('sc_session_v3').userId, id(7));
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
  assert.equal(user.currentRole, id(100));
  finishProfile(biz(noRole()));
  await pending;
  assert.deepEqual(user.stores, []);
  assert.equal(cache.get('sc_session_v3').role, undefined);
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
  assert.equal(calls.at(-1).header.Authorization, 'Bearer ' + newPair.access_token);
  assert.equal(user.currentRole, id(100));
  assert.equal(cache.get('sc_session_v3').pair.refresh_token, newPair.refresh_token);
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
  assert.equal(cache.has('sc_session_v3'), false);
  replies.push(biz(me(second)));
  user.clearSession();
  await user.signIn(switched, second);
  finish({ statusCode: 204 });
  await leaving;
  assert.equal(cache.get('sc_session_v3').tenantId, second.tenant_id);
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
  await assert.rejects(user.accessToken(session.access_token));
  assert.equal(cache.size, 0);
  assert.equal(user.can('memo.own.read'), false);
  await user.reloadProfile();
  assert.equal(calls.filter((r) => r.url.endsWith('/refresh')).length, 1);
  assert.equal(calls.at(-1).header.Authorization, 'Bearer ' + newPair.access_token);
  assert.equal(cache.get('sc_session_v3').pair.refresh_token, newPair.refresh_token);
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
  await restored.accessToken(session.access_token);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /上次企业/);
});
test('目标企业已撤权时保留来源身份，切换失败不刷新', async () => {
  const { user, replies, calls } = setup();
  replies.push(biz(me()), { statusCode: 403, data: { code: 'ACCESS_DENIED' } });
  await user.signIn(session);
  await assert.rejects(user.changeTenant(second), (e) => e.statusCode === 403);
  assert.equal(user.tenantId, first.tenant_id);
  assert.equal(user.token, session.access_token);
  assert.equal(calls.length, 2);
});

test('关闭确认 409 复查原身份后使用新版本，不再次请求 IAM 切企', async () => {
  const { replies, calls, user } = setup();
  replies.push(
    biz(me()),
    iam(switched),
    { statusCode: 409, data: { code: 10005, details: { reason: 'ROLE_CONTEXT_CHANGED' } } },
    biz(nextRole()),
    biz({ closed: true }),
    biz(me(second)),
  );
  await user.signIn(session);
  await assert.rejects(user.changeTenant(second));
  assert.equal(user.can('memo.own.read'), false);
  await Promise.all([user.confirmTenant(), user.confirmTenant()]);
  assert.deepEqual(
    calls.map((c) => c.url.split('/').pop()),
    ['me', 'switch-tenant', 'close-context', 'me', 'close-context', 'me'],
  );
  assert.equal(calls[4].header['X-Context-Version'], '2');
  assert.equal(user.tenantId, second.tenant_id);
});

test('仅原会话明确终态撤销视为关闭，令牌过期要求重登，未知 401 不确认', async () => {
  for (const reason of ['TOKEN_EXPIRED', 'SESSION_REVOKED', 'MEMBERSHIP_REVOKED', 'UNKNOWN']) {
    const { user, replies, calls, launches } = setup();
    replies.push(
      biz(me()),
      iam(switched),
      { statusCode: 401, data: { code: 10002, details: { reason } } },
      biz(me(second)),
    );
    await user.signIn(session);
    if (reason.endsWith('REVOKED')) {
      await user.changeTenant(second);
      assert.equal(user.tenantId, second.tenant_id);
    } else {
      await assert.rejects(user.changeTenant(second));
      assert.equal(calls.length, 3);
      assert.notEqual(user.token, switched.access_token);
      if (reason === 'TOKEN_EXPIRED') assert.deepEqual(launches, ['/pages/login/index?expired=1']);
      else assert.equal(user.switching, true);
    }
  }
});

test('登录包和 AT 核对任职与版本，轮换核对四版、本人和 sid', async () => {
  const { user, replies } = setup();
  for (const patch of [
    { membership_version: 2 },
    { membership_id: id(9) },
    { client_type: 'WEB' },
    { sub: id(80) },
  ]) {
    replies.push(biz(me()));
    await assert.rejects(user.signIn({ ...session, access_token: at(first, patch) }));
    assert.equal(user.isLoggedIn, false);
  }
  for (const patch of [
    { sid: id(99) },
    { tenant_version: 2 },
    { account_token_version: 3 },
    { entitlement_version: 3 },
  ]) {
    replies.push(biz(me()), iam({ ...newPair, access_token: at(first, patch) }));
    await user.signIn(session);
    await assert.rejects(user.accessToken(session.access_token));
    assert.equal(user.token, '');
  }
});

test('同 AT 切角后迟到的业务成功丢弃，迟到的明确撤销仍清理', async () => {
  const { user, replies, http } = setup();
  let success, denied;
  replies.push(
    biz(me()),
    (o) => (success = o.success),
    (o) => (denied = o.success),
    biz(nextRole()),
  );
  await user.signIn(session);
  const a = http.get('/a'),
    b = http.get('/b');
  await new Promise(setImmediate);
  await user.selectRole(id(101));
  success(biz('old'));
  await assert.rejects(a, /视角/);
  assert.equal(user.currentRole, id(101));
  denied({ statusCode: 401, data: { code: 10002, details: { reason: 'SESSION_REVOKED' } } });
  await assert.rejects(b);
  assert.equal(user.token, '');
});

test('凭据轮换后旧 AT 的成功和撤销都不能影响新凭据', async () => {
  const { user, replies, http } = setup();
  let success, denied;
  replies.push(
    biz(me()),
    (o) => (success = o.success),
    (o) => (denied = o.success),
    iam(newPair),
    biz(me()),
  );
  await user.signIn(session);
  const a = http.get('/a'),
    b = http.get('/b');
  await new Promise(setImmediate);
  await user.accessToken(session.access_token);
  success(biz('old'));
  denied({ statusCode: 401, data: { code: 10002, details: { reason: 'SESSION_REVOKED' } } });
  await Promise.all([assert.rejects(a), assert.rejects(b)]);
  assert.equal(user.token, newPair.access_token);
});

test('读请求刷新后版本改变，禁止在新视角重放。旧版本回包及回显错位均丢弃', async () => {
  const { user, replies, http, calls } = setup();
  const version = '9007199254740993';
  replies.push(
    biz(me()),
    { statusCode: 401, data: { code: 10002, details: { reason: 'TOKEN_EXPIRED' } } },
    iam(newPair),
    biz({ ...nextRole(), context_version: version }),
    biz(me()),
    { ...biz('stale'), header: { 'x-session-ref': 'a'.repeat(64), 'x-context-version': '1' } },
  );
  await user.signIn(session);
  await assert.rejects(http.get('/a'), /视角/);
  assert.equal(calls.length, 4);
  await assert.rejects(user.reloadProfile(), /版本/);
  assert.equal(user.profile.contextVersion, version);
  await assert.rejects(http.get('/a'), /上下文/);
  assert.equal(calls.at(-1).header['X-Context-Version'], version);
});

test('多角色待选与基础准入均为空视角，明确选择后才投影门店，任职标识参与分区', async () => {
  const { user, replies, calls } = setup();
  replies.push(
    biz({ ...noRole(), access: 'AUTHORIZED', roles: me().roles, context_version: '1' }),
    biz(nextRole()),
    biz({ ...noRole(), context_version: '3' }),
  );
  await user.signIn(session);
  assert.equal(user.currentRole, undefined);
  assert.equal(user.stores.length, 0);
  await user.selectRole(id(101));
  assert.equal(user.partition, [first.tenant_id, id(3), id(7), id(101), id(202), id(5)].join(':'));
  await user.reloadProfile();
  assert.equal(user.partition, '');
  assert.equal(user.currentRole, undefined);
  assert.equal(calls.length, 3);
});

test('关闭成功后离页不采纳迟到目标，回来只重读新档案', async () => {
  const { user, loginPage, replies, calls, launches } = setup();
  let finish;
  replies.push(
    biz(me()),
    candidates,
    iam(switched),
    biz({ closed: true }),
    (o) => (finish = o.success),
    biz(me(second)),
  );
  await user.signIn(session);
  const page = loginPage();
  await page.open({ switch: '1' });
  const switching = page.choose(second);
  await new Promise(setImmediate);
  page.close();
  finish(biz(me(second)));
  await switching;
  assert.equal(user.switching, true);
  assert.equal(user.currentRole, undefined);
  assert.deepEqual(launches, []);
  await user.confirmTenant();
  assert.equal(user.tenantId, second.tenant_id);
  assert.equal(calls.filter((c) => c.url.endsWith('/me/close-context')).length, 1);
});

test('429 和服务不可用暂停操作并保留身份，重新核验后恢复，不覆盖旧表单头', async () => {
  for (const statusCode of [429, 503]) {
    const { user, replies, http, calls } = setup();
    replies.push(biz(me()), { statusCode }, biz(nextRole()));
    await user.signIn(session);
    await assert.rejects(http.get('/example'));
    assert.equal(user.paused, true);
    assert.equal(user.can('memo.own.read'), false);
    assert.equal(user.token, session.access_token);
    await user.reloadProfile();
    assert.equal(user.can('memo.own.read'), true);
    await assert.rejects(http.post('/write', {}, { header: { 'x-context-version': '1' } }), /变更/);
    assert.equal(calls.length, 3);
  }
});

test('新凭据查档被拒后不重放 RT，后续仅复验新 AT', async () => {
  const { user, replies, calls, cache } = setup();
  replies.push(biz(me()), iam(newPair), { statusCode: 403 }, biz(nextRole()));
  await user.signIn(session);
  await assert.rejects(user.accessToken(session.access_token));
  assert.equal(user.currentRole, undefined);
  assert.equal(cache.size, 0);
  await user.reloadProfile();
  assert.equal(user.currentRole, id(101));
  assert.equal(calls.filter((c) => c.url.endsWith('/refresh')).length, 1);
  assert.equal(calls.at(-1).header.Authorization, 'Bearer ' + newPair.access_token);
});

test('重登不读取旧会话，重新授予新 grant 不沿用前次分区或门店偏好', async () => {
  const { user, store, cache, replies } = setup();
  cache.set('sc_session_v2', { pair: session });
  const restored = store();
  restored.hydrate();
  assert.equal(restored.token, '');
  assert.equal(cache.has('sc_session_v2'), false);
  replies.push(biz(me()), biz(me()), biz({ ...me(), context_version: '2', grant_id: id(888) }));
  await user.signIn(session);
  await user.selectStore(id(5));
  const old = user.partition;
  await user.reloadProfile();
  assert.notEqual(user.partition, old);
  assert.equal(user.currentStoreId, id(4));
  assert.equal(cache.get('sc_session_v3').grantId, id(888));
});

test('断网只保留本次已核实的本地录入能力，服务暂停、冷启动和失权后均不借用', async () => {
  const { store, user, replies } = setup();
  replies.push(biz({ ...me(), permissions: ['memo.create'] }));
  await user.signIn(session);
  user.disconnect();
  assert.equal(user.can('memo.create'), false);
  assert.equal(user.canDraft('memo.create'), true);
  assert.equal(user.canDraft('inspection.create'), false);
  const cold = store();
  cold.hydrate();
  assert.equal(cold.canDraft('memo.create'), false);
  user.pause();
  assert.equal(user.canDraft('memo.create'), false);
  replies.push(biz(me()));
  await user.reloadProfile();
  assert.equal(user.canDraft('memo.create'), false);
});

test('订阅接口限流或不可用不暂停业务，普通请求仍按原规则暂停', async () => {
  const { user, replies, http } = setup();
  replies.push(biz(me()));
  await user.signIn(session);
  for (const op of ['prepare', 'result']) {
    replies.push({
      statusCode: op === 'prepare' ? 429 : 503,
      data: { code: 50003, message: '服务繁忙' },
    });
    await assert.rejects(http.post('/me/wechat-subscriptions/' + op, {}, { silentError: true }));
    assert.equal(user.paused, false);
  }
  replies.push({ statusCode: 503, data: { code: 50003, message: '服务繁忙' } });
  await assert.rejects(http.get('/memos'));
  assert.equal(user.paused, true);
});
function v2Summary(version = '1', store = 4) {
  return {
    account_id: id(3),
    membership_id: id(7),
    client_id: clientId,
    display_name: '李明',
    tenant_id: id(1),
    session_ref: 'a'.repeat(64),
    context_version: version,
    access: 'READY',
    selection: { role_id: id(100), grant_id: id(201) },
    view: { kind: 'STORE', id: id(store) },
    view_name: '同名店',
  };
}
const businessPair = { ...session, access_token: at(first, { authz_version: 3 }) };
const roleChoice = {
  ...v2Summary().selection,
  name: '督导',
  can_use_tenant_view: false,
  scope_type: 'ORG_SUBTREE',
};
function platformReply(data, version = '1') {
  return {
    statusCode: 200,
    data,
    header: { 'X-Session-Ref': 'a'.repeat(64), 'X-Context-Version': version },
  };
}
function v2Node(n) {
  return {
    kind: 'STORE',
    id: id(n),
    name: '同名店',
    revision: 1,
    store_code: 'S' + n,
    parent_id: id(6),
    effective_status: 'ACTIVE',
    status: 'ACTIVE',
    lifecycle_stage: 'REGULAR',
    planned_opening_date: null,
    actual_opening_date: null,
  };
}
function profileReplies(p = v2Summary(), hits = [id(4)]) {
  const reply = (data) => platformReply(data, p.context_version);
  const allowed = ['memo.create', 'loss.alert.read', 'memo.managed.read'];
  return [
    reply(p),
    reply({ items: [roleChoice], authz_version: 3, org_authz_version: 1 }),
    (options) =>
      options.success(
        reply({
          available_actions: allowed,
          operation_results: options.data.operations.map((operation) => ({
            operation,
            allowed: allowed.includes(operation),
            restriction: allowed.includes(operation) ? 'NONE' : 'DENY',
          })),
        }),
      ),
    reply({ items: [v2Node(5), v2Node(4)], org_authz_version: 1 }),
    reply({ alert_store_ids: hits }),
  ];
}
test('V2 同名门店按 ID 匹配，单页探测一次，实时角标可撤下', async () => {
  const env = setup(false, true);
  env.replies.push(...profileReplies(), ...profileReplies(v2Summary(), []));
  await env.user.signIn(businessPair);
  assert.equal(env.user.currentStore.storeCode, 'S4');
  assert.equal(env.user.currentStore.lossFrequencyAlert, true);
  assert.equal(env.calls.filter((c) => c.url.endsWith('/me/actions')).length, 1);
  assert.deepEqual(env.calls.at(-1).data, { store_ids: [id(4)], purpose: 'OPEN' });
  await env.user.reloadProfile();
  assert.equal(env.user.currentStore.lossFrequencyAlert, false);
  assert(env.calls.every((c) => c.url.includes('/api/v2/')));
});
test('V2 改权立即清会话并弹窗，返回登录页与网络恢复均不自动调用微信', async () => {
  const env = setup(false, true);
  let modal;
  env.uni.showModal = (options) => {
    modal = options;
  };
  env.replies.push(...profileReplies(), { statusCode: 401, data: { code: 'REAUTH_REQUIRED' } });
  await env.user.signIn(businessPair);
  await assert.rejects(env.user.reloadProfile());
  assert.equal(env.user.token, '');
  assert.equal(env.user.partition, '');
  assert.equal(env.launches.length, 0);
  assert.match(modal.content, /权限/);
  modal.success({ confirm: true });
  assert.equal(env.launches.length, 1);
  await env.loginPage().open({});
  for (const cb of env.networkListeners) cb({ isConnected: true });
  assert.equal(env.loginCount(), 0);
  assert.equal(env.calls.length, 6);
});
test('V2 未获全范围不能主动申请，切换失败保留视角，成功按服务端版本切换并隔离原草稿', async () => {
  const env = setup(false, true);
  const next = v2Summary('2', 5);
  env.replies.push(
    ...profileReplies(),
    { statusCode: 403, data: { code: 'SCOPE_DENIED' } },
    ...profileReplies(next, []),
  );
  await env.user.signIn(businessPair);
  const partition = env.user.partition;
  const epoch = env.user.viewEpoch;
  await assert.rejects(env.user.selectPlatform(roleChoice, { kind: 'TENANT' }));
  await assert.rejects(env.user.selectPlatform(roleChoice, next.view));
  assert.equal(env.user.partition, partition);
  assert.equal(env.user.paused, false);
  await env.user.selectPlatform(roleChoice, next.view);
  assert.notEqual(env.user.partition, partition);
  assert.throws(() => env.user.checkView(epoch));
  assert.equal(env.user.profile.contextVersion, '2');
  assert.equal(env.user.currentStore.storeCode, 'S5');
  const change = env.calls[6];
  assert.equal(change.method, 'PUT');
  assert.match(change.header['Idempotency-Key'], /^[0-9a-f-]{36}$/);
  assert.equal(change.header['X-Context-Version'], '1');
  assert.deepEqual(change.data, { ...next.selection, view: next.view });
});
test('V2 拒绝旧资料、缺失授权基线和越界角标', async () => {
  const env = setup(false, true);
  env.replies.push(
    platformReply(me()),
    ...profileReplies(),
    ...profileReplies(v2Summary(), [id(5)]),
  );
  await assert.rejects(env.user.signIn(businessPair));
  await assert.rejects(env.user.signIn(session));
  await assert.rejects(env.user.signIn(businessPair));
  assert.equal(env.user.isLoggedIn, false);
});

test('V2 选店分页及用途切换后丢弃迟到页面，不覆盖当前门店与角标', async () => {
  const env = setup(false, true);
  env.replies.push(...profileReplies());
  await env.user.signIn(businessPair);
  const source = fs
    .readFileSync(path.join(__dirname, '../src/pages/mine/PlatformPicker.vue'), 'utf8')
    .split('<script setup lang="ts">')[1]
    .split('</script>')[0];
  const page = env.picker(source + '\nexport {open,items,setPurpose,more,alerts,close};');
  const tick = () => new Promise((r) => setImmediate(r));
  let late;
  env.replies.push(
    platformReply({ items: [roleChoice], authz_version: 3, org_authz_version: 1 }),
    (req) => {
      late = req;
    },
  );
  await page.open();
  await tick();
  assert.equal(late.data.purpose, 'NEW');
  env.replies.push(
    platformReply({ items: [v2Node(4)], org_authz_version: 1, next_cursor: 'second' }),
    platformReply({ alert_store_ids: [id(4)] }),
  );
  page.setPurpose('OPEN');
  await tick();
  assert.deepEqual([...page.alerts.value], [id(4)]);
  env.replies.push(platformReply({ items: [v2Node(5)], org_authz_version: 1 }));
  page.more();
  await tick();
  assert.equal(env.calls.at(-1).data.cursor, 'second');
  assert.equal(env.calls.at(-1).data.purpose, 'OPEN');
  late.success(platformReply({ items: [v2Node(4)], org_authz_version: 1 }));
  await tick();
  assert.deepEqual([...page.alerts.value], []);
  assert.equal(page.items.value[0].id, id(5));
  page.close();
});
