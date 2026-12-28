const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setup, tick } = require('./report-helper.cjs');
test('代理只向本站短期引用发送凭据，切角清理本地文件并拒绝迟到下载', async () => {
  const { modules, load, user } = setup();
  Object.assign(user, {
    profile: { sessionRef: 'first', contextVersion: '3' },
    token: 'verified',
    viewEpoch: 2,
    checkView(epoch) {
      assert.equal(this.viewEpoch, epoch);
    },
    accessToken: async () => 'verified',
  });
  const root = 'https://store.test/api/v1';
  modules['@/api/profile'] = {
    contextHeaders: (p) => ({
      'X-Context-Version': p.contextVersion,
      'X-Session-Ref': p.sessionRef,
    }),
  };
  modules['@/config'] = { appConfig: { apiBaseUrl: root } };
  modules['@/utils/request'] = {};
  const deleted = [],
    calls = [];
  const { downloadPrivate } = load('api/files.ts', '', {
    wx: {
      downloadFile: (o) => calls.push(o),
      getFileSystemManager: () => ({ unlink: ({ filePath }) => deleted.push(filePath) }),
    },
  });
  const url = root + '/files/00000000-0000-4000-8000-000000000001';
  const request = (link) => downloadPrivate(link, () => true);
  for (const bad of [
    url.replace('store.test', 'other.test'),
    url + '?redirect',
    url + '/..',
    url.replace('/files', '/submit'),
  ])
    await assert.rejects(request(bad));
  assert.equal(calls.length, 0);
  const first = request(url);
  await tick();
  assert.deepEqual(calls[0].header, {
    'X-Context-Version': '3',
    'X-Session-Ref': 'first',
    Authorization: 'Bearer verified',
  });
  calls[0].success({ statusCode: 200, tempFilePath: 'one' });
  assert.equal(await first, 'one');
  const second = request(url);
  await tick();
  user.viewEpoch++;
  calls[1].success({ statusCode: 200, tempFilePath: 'late' });
  await assert.rejects(second);
  assert.deepEqual(deleted, ['one', 'late']);
});

function downloads() {
  const { user, modules, load } = setup();
  const events = [], deleted = [], calls = [], bodies = new Map();
  const root = 'https://store.test/api/v1';
  const url = root + '/files/00000000-0000-4000-8000-000000000001';
  Object.assign(user, {
    profile: { sessionRef: 'session', contextVersion: '1' },
    token: 'token',
    viewEpoch: 1,
    credentialGeneration: 1,
    checkScope: (scope) => assert.equal(scope, user.draftScope),
    checkView: (epoch) => assert.equal(epoch, user.viewEpoch),
    isExpired: (error) => error.details?.reason === 'TOKEN_EXPIRED',
    accessToken: async (rejected) => {
      if (rejected) {
        assert.equal(rejected, user.token);
        events.push('refresh');
        user.credentialGeneration++;
        user.token = 'fresh';
      }
      return user.token;
    },
  });
  for (const method of ['expire', 'pause', 'clearStoreView'])
    user[method] = () => {
      events.push(method);
      user.viewEpoch++;
    };
  modules['@/api/profile'] = { contextHeaders: () => ({}) };
  modules['@/config'] = { appConfig: { apiBaseUrl: root } };
  modules['./transport'] = {};
  modules['@/utils/request'] = load('utils/request.ts');
  const { downloadPrivate } = load('api/files.ts', '', {
    wx: {
      downloadFile: (options) => calls.push(options),
      getFileSystemManager: () => ({
        statSync: (path) => ({ size: bodies.get(path).length }),
        readFileSync: (path) => bodies.get(path),
        unlink: ({ filePath }) => deleted.push(filePath),
      }),
    },
  });
  function reply(statusCode, reason) {
    const tempFilePath = 'file-' + calls.length;
    bodies.set(tempFilePath, JSON.stringify({ details: { reason } }));
    calls.at(-1).success({ statusCode, tempFilePath });
  }
  return { events, user, calls, reply, deleted, start: (current = () => true) => downloadPrivate(url, current) };
}

test('文件代理的身份和授权拒绝同步撤下已下载文件，单图失效不影响其他图片', async () => {
  for (const [status, reason, action] of [
    [401, 'SESSION_REVOKED', 'expire'],
    [403, 'PRODUCT_NOT_SUBSCRIBED', 'clearStoreView'],
    [409, 'ROLE_CONTEXT_CHANGED', 'clearStoreView'],
    [429, 'RATE_LIMITED', 'pause'],
    [503, 'AUTH_STATE_UNAVAILABLE', 'pause'],
    [403, 'PERMISSION_DENIED'],
    [404, 'NOT_FOUND'],
  ]) {
    const { start, reply, events, deleted, user } = downloads();
    const first = start();
    await tick();
    reply(200);
    assert.equal(await first, 'file-1');
    const pending = start();
    await tick();
    reply(status, reason);
    await assert.rejects(pending, { statusCode: status });
    assert.deepEqual(events, action ? [action] : []);
    assert.deepEqual(deleted, action ? ['file-2', 'file-1'] : ['file-2']);
    user.viewEpoch++;
  }
});

test('跨页面或视角的明确撤销仍处理，旧凭据迟到不得清掉新凭据', async () => {
  for (const status of [401, 403]) {
    for (const rotated of [true, false]) {
      const { start, reply, user, events } = downloads();
      let active = true;
      const pending = start(() => active);
      await tick();
      active = false;
      user.viewEpoch++;
      if (rotated) user.credentialGeneration++;
      reply(status, status === 401 ? 'SESSION_REVOKED' : 'LOCAL_USER_NOT_AUTHORIZED');
      await assert.rejects(pending);
      assert.deepEqual(events, rotated ? [] : [status === 401 ? 'expire' : 'clearStoreView']);
    }
  }
});

test('文件 GET 明确到期仅续期一次并重新核对视图，仍过期不循环', async () => {
  for (const status of [200, 401]) {
    const { start, reply, calls, events, deleted, user } = downloads();
    const pending = start();
    await tick();
    reply(401, 'TOKEN_EXPIRED');
    await tick();
    assert.equal(calls[1].header.Authorization, 'Bearer fresh');
    reply(status, 'TOKEN_EXPIRED');
    if (status === 200) assert.equal(await pending, 'file-2');
    else await assert.rejects(pending, { statusCode: 401 });
    assert.deepEqual(events, ['refresh']);
    assert.equal(calls.length, 2);
    user.viewEpoch++;
    assert.deepEqual(deleted, ['file-1', 'file-2']);
  }
});

test('详情保留草稿，复验后仅挂载新图片，迟到的旧下载立即释放', async () => {
  const { createRenderer } = require('vue');
  const fs = require('node:fs');
  const path = require('node:path');
  for (const kind of ['memos', 'inspections', 'todo']) {
    const { modules, load, hooks, user } = setup();
    const calls = [], deleted = [];
    modules['@/api/files'] = {
      downloadPrivate: (url) => new Promise((resolve) => calls.push({ url, resolve })),
      releasePrivate: (file) => deleted.push(file),
    };
    let finishRead, photos;
    user.viewEpoch = 1;
    user.reloadProfile = async () => { user.paused = false; };
    const record = (url) => ({ id: 'record', images: [{ object_key: 'key', signed_url: url }] });
    const page = modules['../report/use-record'].useRecord(
      async () => user.viewEpoch === 1 ? record('old') : new Promise((resolve) => { finishRead = resolve; }),
      () => {},
      () => {},
      { active: () => true, revoke() {} },
    );
    hooks.load({ id: 'record' });
    hooks.show();
    await tick();
    // 使用真实详情模板中的图片挂载条件，与 useRecord 一起驱动 Photos 生命周期。
    const source = fs.readFileSync(path.join(__dirname, '../src/pages', kind, 'detail.vue'), 'utf8');
    const template = source.match(/<Photos [^>]*:images="row.images"[^>]*\/>/)[0];
    const root = {};
    const app = createRenderer({
      createComment: () => ({}),
      insert() {},
      remove() {},
      parentNode: () => root,
      nextSibling: () => null,
    }).createApp({
      template,
      setup: () => page,
      components: {
        Photos: {
          props: ['images'],
          setup(props) {
            photos = load('pages/report/Photos.vue', 'paths', {
              defineProps: () => props,
              defineEmits: () => () => {},
            });
            return () => null;
          },
        },
      },
    });
    app.mount(root);
    user.paused = true;
    user.viewEpoch++;
    await tick();
    const pending = page.retrySession();
    await tick();
    assert.equal(page.row.value.images[0].signed_url, 'old');
    assert.deepEqual(calls.map((call) => call.url), ['old']);
    finishRead(record('new'));
    await pending;
    await tick();
    assert.deepEqual(calls.map((call) => call.url), ['old', 'new']);
    calls[1].resolve('new.jpg');
    calls[0].resolve('old.jpg');
    await tick();
    assert.deepEqual([...photos.paths.value], ['new.jpg']);
    assert.deepEqual(deleted, ['old.jpg']);
    app.unmount();
    assert.deepEqual(deleted, ['old.jpg', 'new.jpg']);
  }
});
