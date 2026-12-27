const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setup, tick, input } = require('./report-helper.cjs');

const card = {
  ...input,
  id: 'card',
  card_status: 'PENDING_CONFIRM',
  category_id: 'category',
  tag_items: [{ id: 'loss', name: '过期报损' }],
  target_user_ids: ['person'],
  target_people: [{ user_id: 'person', name: '张师傅' }],
};
const inspection = { id: 'record', ai_status: 'PENDING_CONFIRM', cards: [card] };
const memo = {
  id: 'record',
  store_id: 'other',
  ai_status: 'FAILED',
  content_text: '报损',
  cards: [],
};

test('巡查刷新人员失败时保留原卡编辑，重新加载候选后才接受提交', async () => {
  const { report, open, failure, hooks } = setup();
  report.inspection = async () => inspection;
  const roster = report.people;
  const page = await open('inspections');
  page.edit(card.id);
  let edits = 0;
  report.edit = async () => edits++;
  report.people = async () => {
    throw failure(0);
  };
  hooks.hide();
  hooks.show();
  await tick();
  assert.equal(page.editing.value, card.id);
  assert.ok(page.optionsError.value);
  assert.equal(page.ready.value, false);
  await page.save(input);
  assert.equal(edits, 0);
  report.people = roster;
  await page.reload();
  assert.equal(page.editing.value, card.id);
  assert.equal(page.ready.value, true);
  await page.save(input);
  assert.equal(edits, 1);
});

test('旧卡改为行动计划后原截止日不充当复盘日，重复选中同类型保留已选日期', () => {
  const { load, modules } = setup();
  const original = {
    ...card,
    generate_action: true,
    suggested_action_type: 'COMPLIANCE_FIX',
    deadline_at: '2027-01-01T23:59:59+08:00',
  };
  const editor = load('pages/report/CardEditor.vue', 'form, selectActionType', {
    defineProps: () => ({ card: original, tags: [] }),
    defineEmits: () => () => {},
  });
  const form = editor.form.value;
  assert.equal(form.deadline_at, original.deadline_at);
  editor.selectActionType('ACTION_PLAN');
  assert.equal(form.deadline_at, null);
  assert.equal(modules['./model'].needsDate(form), true);
  form.deadline_at = '2027-01-05T23:59:59+08:00';
  editor.selectActionType('ACTION_PLAN');
  assert.equal(form.deadline_at, '2027-01-05T23:59:59+08:00');
  assert.equal(modules['./model'].needsDate(form), false);
});

for (const kind of ['memos', 'inspections']) {
  test(kind + ' 返回前台读取超时保留输入，成功回读前不能写入，换号后清空', async () => {
    const { open, hooks, user, report, failure } = setup();
    let reads = 0;
    let writes = 0;
    report.memo = report.inspection = async () => {
      if (++reads === 2) throw failure(0);
      return kind === 'memos' ? memo : inspection;
    };
    report.add = report.classify = report.confirm = async () => writes++;
    const page = await open(kind);
    const previous = page.row.value;
    hooks.hide();
    hooks.show();
    await tick();
    assert.equal(page.stale.value, true);
    assert.equal(page.row.value, previous);
    assert.ok(page.manual?.value || page.editing?.value === 'new');
    await (page.save || page.classify)(input);
    assert.equal(writes, 0);
    if (kind === 'inspections') {
      page.cancel();
      await page.confirm();
      assert.equal(writes, 0);
    }
    await page.reload();
    assert.equal(page.stale.value, false);
    if (kind === 'inspections') page.edit('new');
    await (page.save || page.classify)(input);
    assert.equal(writes, 1);
    if (kind === 'inspections') page.edit('new');
    else page.manual.value = true;
    user.draftScope = 'other';
    await tick();
    assert.equal(page.row.value, undefined);
    assert.ok(!page.manual?.value && !page.editing?.value);
  });
}

test('转待办保留输入，刷新失败或上传中失去提交资格不会创建待办', async () => {
  const { open, report, hooks, load, modules, failure, user } = setup();
  const source = { ...card, canConvertToAction: true };
  let reads = 0;
  report.memo = async () => {
    if (++reads === 2) throw failure(0);
    return { ...memo, ai_status: 'SUCCESS', cards: [source] };
  };
  const page = await open('memos');
  page.manual.value = false;
  page.converting.value = card.id;
  const upload = Promise.withResolvers();
  modules.vue = { ...modules.vue, onMounted() {}, onUnmounted() {} };
  modules['@/features/voice/images'] = { imageSize: async () => 1, readImage: async () => ({}) };
  modules['@/api/files'] = { uploadPrivateImage: () => upload.promise };
  user.checkScope = () => {};
  let writes = 0;
  report.convert = async () => {
    writes++;
    return { id: 'new' };
  };
  const form = load('pages/memos/ConvertForm.vue', 'confirm, title, owner, deadline, extra', {
    defineProps: () => ({
      card: source,
      get disabled() {
        return page.stale.value || page.busy.value;
      },
    }),
    defineEmits: () => () => {},
  });
  form.title.value = '待办标题';
  form.owner.value = 'person';
  form.deadline.value = '2027-01-05T23:59:59+08:00';
  form.extra.value = [{ path: 'photo' }];
  const saving = form.confirm();
  await tick();
  hooks.hide();
  hooks.show();
  await tick();
  upload.resolve('image-key');
  await saving;
  assert.equal(page.stale.value, true);
  assert.equal(page.converting.value, card.id);
  assert.equal(page.row.value.cards[0], source);
  await form.confirm();
  assert.equal(writes, 0);
  await page.reload();
  assert.equal(form.title.value, '待办标题');
  await form.confirm();
  assert.equal(writes, 1);
});

test('记事按记录所属门店限制手动交接，兼任店员时允许提交', async () => {
  const { user, report, open } = setup();
  user.stores = [
    { storeId: 'store', roles: ['STAFF'] },
    { storeId: 'other', roles: ['SUPERVISOR'] },
  ];
  report.memo = async () => memo;
  report.tags = async () => [
    { id: 'handover', code: 'HANDOVER' },
    { id: 'category', code: 'LOSS' },
  ];
  const submitted = [];
  report.classify = async (id, data) => submitted.push(data);
  const page = await open('memos');
  assert.deepEqual(
    page.choices.value.map((c) => c.id),
    ['category'],
  );
  const data = { ...input, category_id: 'handover' };
  await page.classify(data);
  assert.equal(submitted.length, 0);
  user.stores[1].roles.push('STAFF');
  assert.equal(page.choices.value.length, 2);
  await page.classify(data);
  assert.equal(submitted.length, 1);
});

test('历史姓名和标签以快照为准，字典停用、改名或暂不可用时仍显示原名，编辑不回传快照', async () => {
  const { open, report, modules } = setup();
  report.inspection = async () => ({ ...inspection, ai_status: 'CONFIRMED' });
  report.people = async () => ({ targets: [{ user_id: 'person', name: '新名' }] });
  const page = await open('inspections');
  assert.equal(page.targets(card), '张师傅');
  const { tagLine, draft, classification } = modules['./model'];
  const category = { id: 'category', name: '报损', items: [{ id: 'loss', name: '新标签' }] };
  assert.equal(tagLine([category], card), '报损 · 过期报损');
  assert.equal(tagLine([{ ...category, items: [] }], card), '报损 · 过期报损');
  assert.match(tagLine([], card), /过期报损/);
  for (const data of [draft(card), classification(card)]) {
    assert.equal('tag_items' in data || 'target_people' in data, false);
    assert.deepEqual(data.tag_item_ids, ['loss']);
  }
});
