const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setup, tick } = require('./report-helper.cjs');
const { reactive } = require('vue');

for (const group of [false, true])
  test('SOP 二次确认和切角清理 · ' + (group ? '高频' : '单条'), async () => {
    const { modules, report, load, user } = setup();
    modules.vue = { ...modules.vue, onUnmounted() {} };
    const alert = {
      tag_item_id: 'tag',
      tag_name: '效期',
      version: 'v',
      hit_count: 3,
      store_count: 2,
    };
    const props = reactive(
      group ? { alert } : { kind: 'MEMO_CARD', source: { id: 'card', canPromoteToSop: true } },
    );
    modules['@/api/sop'] = {};
    const writes = [];
    user.profile = { membershipId: 'member' };
    user.can = (code) =>
      ['sop.read', 'sop.promote', 'sop.review', 'action.read', 'sop.frequency.read'].includes(code);
    const page = load(
      'pages/todo/SopPromote.vue',
      'open,save,confirm,preview,description,title,error,reset',
      {
        defineProps: () => props,
        defineEmits: () => (event, data) => writes.push([event, data]),
      },
    );
    const person = { membership_id: 'member', name: '林' };
    let expires = 0;
    report.preview = async (op, source_id, payload) => {
      assert.equal(op, 'sop.promote');
      assert.equal(source_id, group ? null : 'card');
      assert.equal(payload.confirmation_id, undefined);
      return {
        confirmation_id: 'key',
        expires_at: expires,
        summary: {
          items: [
            {
              ...payload,
              action_type: 'SOP_SUGGESTION',
              assignee: person,
              reviewer: person,
              deadline_at: null,
            },
          ],
        },
      };
    };
    page.open(group ? alert : undefined);
    page.title.value = '效期';
    page.description.value = '检查';
    await page.save();
    assert.ok(page.preview.value);
    page.confirm();
    assert.match(page.error.value, /过期/);
    expires = Date.now() / 1000 + 300;
    await page.save();
    user.viewEpoch = 2;
    await tick();
    page.confirm();
    assert.equal(writes.length, 0);
    page.open(group ? alert : undefined);
    page.title.value = '效期';
    page.description.value = '检查';
    await page.save();
    assert.equal(writes.length, 0);
    page.confirm();
    page.confirm();
    assert.deepEqual(writes, [
      [
        'save',
        {
          title: '效期',
          description: '检查',
          confirmation_id: 'key',
          ...(group
            ? { tag_item_id: 'tag', version: 'v' }
            : { biz_type: 'MEMO_CARD', biz_id: 'card' }),
        },
      ],
    ]);
  });
test('单独统计权可读高频列表，不能借用池读权，迟到列表丢弃', async () => {
  const { modules, load, user } = setup();
  modules.vue = { ...modules.vue, onUnmounted() {} };
  let finish;
  user.can = (code) => code === 'sop.frequency.read';
  let reads = 0;
  modules['@/api/sop'] = {
    fetchSuggestions: async () => {
      reads++;
    },
    fetchAlerts: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  };
  modules['./sop-export'] = {};
  modules['@/api/files'] = {};
  const props = reactive({ active: true });
  const page = load('pages/todo/SopPool.vue', 'alerts,rows,refresh', { defineProps: () => props });
  finish({ items: [{ tag_item_id: 'tag' }], next_cursor: null });
  await tick();
  assert.equal(page.alerts.value.length, 1);
  const pending = page.refresh();
  props.active = false;
  await tick();
  finish({ items: [{ tag_item_id: 'old' }], next_cursor: null });
  await pending;
  assert.equal(reads, 0);
  assert.equal(page.alerts.value.length, 0);
});
test('导出下载完成前切角则不打开文件', async () => {
  const { modules, load } = setup();
  modules.vue = { ...modules.vue, onUnmounted() {} };
  modules['@/api/sop'] = {
    exportSuggestions: async () => ({
      download_url: 'https://example.test/api/v1/files/mock',
      expires_at: new Date(Date.now() + 10000).toISOString(),
    }),
  };
  const { shareSuggestions } = load('pages/todo/sop-export.ts');
  let current = true;
  await shareSuggestions(
    'PDF',
    ['id'],
    () => current,
    async () => {
      current = false;
      return 'test.pdf';
    },
  );
  assert.equal(current, false);
});

test('SOP 下载失效或打开失败立即释放，文档展示期间保留，返回或卸载后清理', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const ts = require('typescript');
  const source = fs.readFileSync(path.join(__dirname, '../src/pages/todo/sop-export.ts'), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
  });
  for (const scenario of ['stale', 'failed', 'return', 'unmount']) {
    const { modules, load } = setup();
    const props = reactive({ active: true });
    let unmount;
    const opened = [], released = [];
    modules.vue = { ...modules.vue, onUnmounted: (fn) => { unmount = fn; } };
    modules['@/api/sop'] = {
      fetchAlerts: async () => ({ items: [] }),
      fetchSuggestions: async () => ({ items: [{ id: 'id' }] }),
      exportSuggestions: async () => ({
        download_url: 'private',
        expires_at: new Date(Date.now() + 10000).toISOString(),
      }),
    };
    modules['@/api/files'] = {
      downloadPrivate: async () => {
        if (scenario === 'stale') props.active = false;
        return 'local.pdf';
      },
      releasePrivate: (file) => released.push(file),
    };
    modules['./sop-export'] = {};
    new Function('require', 'exports', 'uni', outputText)(
      (name) => modules[name], modules['./sop-export'], {
        openDocument: async ({ filePath }) => {
          opened.push(filePath);
          if (scenario === 'failed') throw new Error('无法打开');
          props.active = false;
          await tick();
          assert.deepEqual(released, []);
        },
      },
    );
    const pool = load('pages/todo/SopPool.vue', 'share,toggleAll', { defineProps: () => props });
    await tick();
    pool.toggleAll();
    await pool.share('PDF');
    assert.deepEqual(opened, scenario === 'stale' ? [] : ['local.pdf']);
    if (scenario === 'return' || scenario === 'unmount') {
      assert.deepEqual(released, []);
      if (scenario === 'return') {
        props.active = true;
        await tick();
      }
    }
    if (scenario !== 'unmount') assert.deepEqual(released, ['local.pdf']);
    unmount();
    assert.deepEqual(released, ['local.pdf']);
  }
});
