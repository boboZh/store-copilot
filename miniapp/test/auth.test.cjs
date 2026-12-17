const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

function setup() {
  const calls = [];
  const replies = [];
  let loginCount = 0;
  const cache = new Map([
    ['sc_access_token', 'old-token'],
    ['sc_tenant_id', 'old-tenant'],
  ]);
  const uni = {
    setStorageSync: (k, v) => cache.set(k, v),
    getStorageSync: (k) => cache.get(k),
    removeStorageSync: (k) => cache.delete(k),
    login: async () => ({ code: `wx-code-${++loginCount}` }),
    request(options) {
      calls.push(options);
      options.success(replies.shift());
    },
  };
  const modules = {
    '@/config': { appConfig: { apiBaseUrl: 'https://biz/api/v1', iamBaseUrl: 'https://iam/api' } },
    '@/stores': { useUserStore: () => ({ clearSession: () => assert.fail('unexpected logout') }) },
    vue: require('vue'),
    pinia: require('pinia'),
  };
  for (const name of ['types/api', 'utils/storage', 'stores/user', 'utils/request', 'api/auth']) {
    if (name === 'utils/request') modules['./storage'] = modules['@/utils/storage'];
    const source = fs.readFileSync(path.join(__dirname, '../src', name + '.ts'), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    });
    const exports = {};
    new Function('exports', 'require', 'uni', outputText)(exports, (key) => modules[key], uni);
    modules['@/' + name] = exports;
  }
  const store = () => modules['@/stores/user'].useUserStore(modules.pinia.createPinia());
  return { calls, replies, store, cache, ...modules['@/api/auth'], ...modules['@/utils/request'] };
}

const session = {
  status: 'SUCCESS',
  access_token: 'token',
  refresh_token: 'refresh',
  expires_in: 1800,
  token_type: 'Bearer',
  scope: '',
};

test('已绑定微信直接登录，IAM 与业务地址及请求头隔离', async () => {
  const { calls, replies, loginWithWechat, http } = setup();
  replies.push(
    { statusCode: 200, data: session },
    { statusCode: 200, data: { code: 0, data: true } },
  );
  const result = await loginWithWechat();
  assert.deepEqual(result, session);
  assert.equal(calls[0].url, 'https://iam/api/auth/wechat/login');
  assert.deepEqual(calls[0].data, { code: 'wx-code-1' });
  assert.equal(calls[0].header.Authorization, undefined);
  assert.equal(calls[0].header['x-tenant-id'], undefined);
  assert.equal(await http.get('/example'), true);
  assert.equal(calls[1].url, 'https://biz/api/v1/example');
  assert.equal(calls[1].header.Authorization, 'Bearer old-token');
  assert.equal(calls[1].header['x-tenant-id'], 'old-tenant');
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
          { tenant_id: 'a', tenant_name: '甲' },
          { tenant_id: 'b', tenant_name: '乙' },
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
  assert.deepEqual(calls[2].data, { code: 'wx-code-3', tenant_id: 'a' });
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
        tenants: [{ tenant_id: 'b', tenant_name: '乙' }],
      },
    },
    { statusCode: 200, data: session },
  );
  const first = await loginWithWechat();
  await loginWithWechat(first.tenants[0].tenant_id);
  assert.deepEqual(calls[1].data, { code: 'wx-code-2', tenant_id: 'b' });
});

test('拒绝未知状态、非法令牌和空租户列表', async () => {
  const { replies, loginWithWechat } = setup();
  for (const data of [
    { status: 'UNKNOWN' },
    { ...session, refresh_token: '' },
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

test('保存并恢复双令牌，清除旧租户，退出和过期均清除会话', () => {
  const { store, cache } = setup();
  const user = store();
  const start = Date.now();
  user.setSession(session);
  assert.equal(cache.has('sc_tenant_id'), false);
  const restored = store();
  restored.hydrate();
  assert.equal(restored.token, 'token');
  assert.equal(restored.refreshToken, 'refresh');
  assert.ok(restored.expiresAt >= start + 1800000);
  assert.equal(restored.draftScope, user.draftScope);
  restored.clearSession();
  assert.equal(cache.size, 0);
  restored.setSession(session, 'b');
  assert.equal(cache.get('sc_tenant_id'), 'b');
  assert.notEqual(restored.draftScope, user.draftScope);
  cache.set('sc_expires_at', Date.now() - 1);
  restored.hydrate();
  assert.equal(restored.isLoggedIn, false);
  assert.equal(cache.size, 0);
});
