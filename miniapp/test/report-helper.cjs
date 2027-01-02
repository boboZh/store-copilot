const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const vue = require('vue');

const tick = () => new Promise((resolve) => setImmediate(resolve));
const input = { summary: '西瓜报损', tag_item_ids: ['loss'], free_keywords: [] };

function setup() {
  const hooks = {};
  const app = { isConnected: true };
  const user = vue.reactive({
    can: () => true,
    draftScope: 'session',
    isLoggedIn: true,
    currentStoreId: 'store',
    currentStore: { storeId: 'store' },
    stores: [],
  });
  const progress = { observe: () => () => {}, refresh: async () => {}, dismiss() {} };
  const report = {
    tags: async () => [{ id: 'category' }],
    people: async () => ({ assignees: [], reviewers: [], targets: [] }),
  };
  const toasts = [];
  const events = new (require('node:events').EventEmitter)();
  const uni = {
    showToast: ({ title }) => toasts.push(title),
    $on: events.on.bind(events),
    $off: events.off.bind(events),
    $emit: events.emit.bind(events),
  };
  const modules = {
    '@/api/subscription': { canSubscribe: () => false },
    vue,
    '@/stores': { useUserStore: () => user, useAppStore: () => app },
    '@/api/auth': { validId: (id) => id === 'record' },
    '@/api/report': { report },
    '@dcloudio/uni-app': {
      onLoad: (fn) => (hooks.load = fn),
      onShow: (fn) => (hooks.show = fn),
      onHide: (fn) => (hooks.hide = fn),
      onUnload(fn) {
        const previous = hooks.unload;
        hooks.unload = () => {
          previous?.();
          fn();
        };
      },
    },
    '../report/progress': { useProgress: () => progress },
    '../todo/responsibility': { transferRevision: vue.ref(0) },
    '@/pages/report/progress': { useProgress: () => progress },
    '@/api/health': {},
  };
  function load(file, expose = '', globals = {}) {
    let source = fs.readFileSync(path.join(__dirname, '../src', file), 'utf8');
    if (file.endsWith('.vue')) {
      source = source.split('<script setup lang="ts">')[1].split('</script>')[0];
      source = source.replace('import.meta.env.DEV', 'false') + '\nexport {' + expose + '};';
    }
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
    });
    const out = {};
    const bindings = { defineExpose: () => {}, ...globals };
    new Function('require', 'exports', 'uni', ...Object.keys(bindings), outputText)(
      (key) => {
        assert.ok(modules[key], 'missing ' + key);
        return modules[key];
      },
      out,
      uni,
      ...Object.values(bindings),
    );
    return out;
  }
  modules['@/types/api'] = load('types/api.ts');
  modules['./model'] = modules['../report/model'] = load('pages/report/model.ts');
  modules['../report/use-record'] = load('pages/report/use-record.ts');
  const failure = (statusCode) =>
    new modules['@/types/api'].RequestError({ statusCode, code: 50000, message: '请求失败' });
  async function open(kind) {
    if (kind === 'inspections') {
      const read = report.inspection;
      report.inspection = async (...params) => ({
        allowed_operations: [
          'ai.retry',
          'card.create',
          'card.update',
          'card.discard',
          'confirm',
          'evaluate',
        ].map((v) => 'inspection.' + v),
        ...(await read(...params)),
      });
    }
    const methods =
      kind === 'memos'
        ? 'classify, manual, converting, choices'
        : 'save, edit, editing, closeReview, discard, cancel, confirm, cards, targets, optionsError, choose, choices, assigneeLabel, preview, blocked, subscription';
    const page = load(
      'pages/' + kind + '/detail.vue',
      'retry, review, finishReview, reload, row, error, busy, stale, ready, ' + methods,
    );
    hooks.load({ id: 'record' });
    hooks.show();
    await tick();
    if (kind === 'memos') page.manual.value = true;
    else page.edit('new');
    return page;
  }
  return { hooks, app, user, report, open, load, failure, toasts, progress, modules, uni };
}

module.exports = { setup, tick, input };
