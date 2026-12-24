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
    draftScope: 'session',
    isLoggedIn: true,
    currentStoreId: 'store',
    currentStore: { roles: ['SUPERVISOR'] },
    stores: [],
  });
  const progress = { observe: () => () => {}, refresh: async () => {}, dismiss() {} };
  const report = {
    tags: async () => [{ id: 'category' }],
    people: async () => ({ assignees: [], targets: [] }),
  };
  const toasts = [];
  const modules = {
    vue,
    '@/stores': { useUserStore: () => user, useAppStore: () => app },
    '@/api/auth': { validId: (id) => id === 'record' },
    '@/api/report': { report },
    '@dcloudio/uni-app': {
      onLoad: (fn) => (hooks.load = fn),
      onShow: (fn) => (hooks.show = fn),
      onHide: (fn) => (hooks.hide = fn),
      onUnload: (fn) => (hooks.unload = fn),
    },
    '../report/progress': { useProgress: () => progress },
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
    new Function('require', 'exports', 'uni', ...Object.keys(globals), outputText)(
      (key) => {
        assert.ok(modules[key], 'missing ' + key);
        return modules[key];
      },
      out,
      { showToast: ({ title }) => toasts.push(title) },
      ...Object.values(globals),
    );
    return out;
  }
  modules['@/types/api'] = load('types/api.ts');
  modules['./model'] = modules['../report/model'] = load('pages/report/model.ts');
  modules['../report/use-record'] = load('pages/report/use-record.ts');
  const failure = (statusCode) =>
    new modules['@/types/api'].RequestError({ statusCode, code: 50000, message: '请求失败' });
  async function open(kind) {
    const methods =
      kind === 'memos'
        ? 'classify, manual, converting, choices'
        : 'save, edit, editing, closeReview, discard, cancel, confirm, cards, targets, optionsError';
    const page = load(
      'pages/' + kind + '/detail.vue',
      'review, finishReview, reload, row, error, busy, stale, retry, ready, ' + methods,
    );
    hooks.load({ id: 'record' });
    hooks.show();
    await tick();
    if (kind === 'memos') page.manual.value = true;
    else page.edit('new');
    return page;
  }
  return { hooks, app, user, report, open, load, failure, toasts, progress, modules };
}

module.exports = { setup, tick, input };
