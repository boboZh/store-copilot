const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setup, tick, input } = require('./report-helper.cjs');

const card = {
  ...input,
  id: 'card',
  card_status: 'PENDING_CONFIRM',
  category_id: 'category',
  tag_items: [{ id: 'loss', name: '过期报损' }],
  target_membership_ids: ['person'],
  target_people: [{ membership_id: 'person', name: '张师傅' }],
};
const inspection = { id: 'record', ai_status: 'PENDING_CONFIRM', cards: [card] };
const memo = {
  id: 'record',
  store_id: 'other',
  ai_status: 'FAILED',
  content_text: '报损',
  cards: [],
};

for (const kind of ['memos']) {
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

test('转待办刷新失败保留输入，恢复后一次点击完成创建，连点只提交一次', async () => {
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
  let submitted;
  report.convert = async (_, payload) => {
    submitted = payload;
    writes++;
    return { id: 'new' };
  };
  const form = load(
    'pages/memos/ConvertForm.vue',
    'confirm, title, owner, reviewer, deadline, extra',
    {
      defineProps: () => ({
        card: source,
        get disabled() {
          return page.stale.value || page.busy.value;
        },
      }),
      defineEmits: () => () => {},
    },
  );
  form.title.value = '待办标题';
  form.owner.value = 'person';
  form.reviewer.value = 'second';
  report.preview = async (operation, id, payload) => {
    assert.equal(operation, 'memo.convert');
    assert.equal(payload.reviewer_membership_id, 'second');
    return { confirmation_id: 'id', expires_at: Date.now() };
  };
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
  await Promise.all([form.confirm(), form.confirm()]);
  assert.equal(writes, 1);
  assert.equal(submitted.title, '待办标题');
  assert.equal(submitted.confirmation_id, 'id');
  assert.deepEqual(submitted.evidence_image_urls, ['image-key']);
});

test('记事按记录所属门店限制手动交接，当前角色有交班读取时允许提交', async () => {
  const { user, report, open } = setup();
  user.can = (code) => code !== 'memo.handover.read' || user.stores[1].allowed;
  user.stores = [{ storeId: 'store' }, { storeId: 'other', allowed: false }];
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
  user.stores[1].allowed = true;
  assert.equal(page.choices.value.length, 2);
  await page.classify(data);
  assert.equal(submitted.length, 1);
});

test('整改两字段独立预选，空候选不提交，确认凭据过期不创建', async () => {
  const { load, modules, report, user } = setup();
  modules.vue = { ...modules.vue, onMounted() {}, onUnmounted() {} };
  modules['@/features/voice/images'] = {};
  modules['@/api/files'] = {};
  user.checkScope = () => {};
  const source = { ...card, canConvertToAction: true };
  const makeForm = () =>
    load(
      'pages/memos/ConvertForm.vue',
      'load,confirm,owner,reviewer,error,selected',
      {
        defineProps: () => ({ card: source, images: [{ object_key: '原图' }] }),
        defineEmits: () => () => {},
      },
    );
  const p = { membership_id: 'one', name: '甲' };
  let commits = 0,
    previews = 0;
  report.convert = async () => {
    commits++;
    return { receipt_only: true };
  };
  report.preview = async (op, id, data) => {
    previews++;
    assert.deepEqual(data.evidence_image_urls, []);
    return { expires_at: 1, confirmation_id: 'old' };
  };
  for (const side of ['assignee', 'reviewer']) {
    const form = makeForm();
    report.options = async () => ({
      assignees: side === 'assignee' ? [p] : [],
      reviewers: side === 'reviewer' ? [p] : [],
      default_deadline_at: 'time',
      ['default_' + side + '_membership_id']: p.membership_id,
    });
    await form.load();
    assert.equal(form.owner.value, side === 'assignee' ? 'one' : '');
    assert.equal(form.reviewer.value, side === 'reviewer' ? 'one' : '');
    await form.confirm();
    assert.equal(previews, 0);
  }
  const q = { membership_id: 'two', name: '乙' };
  for (const side of ['assignee', 'reviewer']) {
    const f = makeForm();
    report.options = async () => ({
      assignees: [p, q],
      reviewers: [p, q],
      ['default_' + side + '_membership_id']: 'two',
      default_deadline_at: 'time',
    });
    await f.load();
    assert.equal(f.owner.value, side === 'assignee' ? 'two' : 'one');
    assert.equal(f.reviewer.value, side === 'reviewer' ? 'two' : 'one');
    f.owner.value = 'two';
    f.reviewer.value = 'two';
    report.options = async () => ({
      assignees: [p, q],
      reviewers: [p],
      default_assignee_membership_id: 'one',
      default_reviewer_membership_id: 'one',
    });
    await f.load();
    assert.equal(f.owner.value, 'two');
    assert.equal(f.reviewer.value, '');
    assert.match(f.error.value, /复核人/);
    await f.confirm();
    assert.equal(previews, 0);
  }
  const form = makeForm();
  report.options = async () => ({ assignees: [p, q], reviewers: [p], default_deadline_at: 'time' });
  await form.load();
  assert.deepEqual([...form.selected.value], ['原图']);
  form.selected.value = [];
  form.owner.value = 'two';
  await form.confirm();
  assert.match(form.error.value, /过期/);
  assert.equal(commits, 0);
});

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

for (const kind of ['inspections']) {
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

test('历史姓名和标签以快照为准，字典停用、改名或暂不可用时仍显示原名，编辑不回传快照', async () => {
  const { open, report, modules } = setup();
  report.inspection = async () => ({ ...inspection, ai_status: 'CONFIRMED' });
  report.people = async () => ({ targets: [{ membership_id: 'person', name: '新名' }] });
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

test('巡查明确指定优先，手选刷新保留，失效阻断，未指定才用默认，预览不提交', async () => {
  const { report, open } = setup();
  let saved = 'input',
    members = ['default', 'input', 'other'];
  const list = () => members.map((membership_id) => ({ membership_id, name: membership_id }));
  report.inspection = async () => ({
    ...inspection,
    cards: [
      {
        ...card,
        generate_action: true,
        suggested_action_type: 'COMPLIANCE_FIX',
        assignee_membership_id: saved,
      },
    ],
  });
  report.people = async () => ({
    targets: [],
    assignees: list(),
    reviewers: list(),
    default_assignee_membership_id: 'default',
    assignee_reason: 'OK',
    reviewer_reason: 'UNSET',
  });
  const page = await open('inspections');
  page.cancel();
  const current = () => page.choices.value.card;
  assert.equal(current().assignee.id, 'input');
  assert.equal(current().reviewer.id, 'default');
  page.choose('card', 'assignee', 'other');
  await page.reload();
  assert.equal(current().assignee.id, 'other');
  saved = 'other';
  await page.reload();
  assert.equal(current().assignee.id, 'other');
  members = ['default'];
  await page.reload();
  assert.equal(current().assignee.id, '');
  assert.match(current().assignee.hint, /重新选择/);
  assert.ok(page.blocked.value);
  saved = null;
  await page.reload();
  assert.equal(current().assignee.id, 'default');
  const decisions = [
    { card_id: 'card', assignee_membership_id: 'default', reviewer_membership_id: 'default' },
  ];
  let commits = 0;
  report.preview = async (op, id, payload) => {
    assert.equal(op, 'inspection.confirm');
    assert.deepEqual(payload, { decisions });
    return { confirmation_id: 'token', summary: { items: [] } };
  };
  report.confirm = async (id, body, token) => {
    commits++;
    assert.deepEqual(body, decisions);
    assert.equal(token, 'token');
  };
  await page.confirm();
  assert.ok(page.preview.value);
  assert.equal(commits, 0);
  await page.confirm();
  assert.equal(commits, 1);
  members = [];
  await page.reload();
  assert.ok(page.blocked.value);
});
test('编辑摘要不重写执行人，手选和清空才发送任职', () => {
  const { load } = setup();
  let sent;
  const people = { targets: card.target_people, assignees: card.target_people };
  const page = load('pages/report/CardEditor.vue', 'choose,save,form', {
    defineProps: () => ({
      tags: [{ id: 'category', items: card.tag_items }],
      people,
      rosters: { COMPLIANCE_FIX: people },
      card: {
        ...card,
        evidence_image_urls: [],
        generate_action: true,
        suggested_action_type: 'COMPLIANCE_FIX',
        assignee_membership_id: 'person',
      },
    }),
    defineEmits: () => (name, payload) => (sent = payload),
  });
  page.form.value.summary = '更新摘要';
  page.save();
  assert.equal('assignee_membership_id' in sent, false);
  page.choose('person');
  page.save();
  assert.equal(sent.assignee_membership_id, 'person');
  page.form.value.generate_action = false;
  page.save();
  assert.equal('assignee_membership_id' in sent, false);
  page.choose(null);
  page.save();
  assert.equal(sent.assignee_membership_id, null);
  page.form.value.generate_action = true;
  page.choose(null);
  page.save();
  assert.equal(sent.assignee_membership_id, null);
});

const dispatchCard = {
  ...card,
  generate_action: true,
  suggested_action_type: 'COMPLIANCE_FIX',
  assignee_membership_id: null,
  evidence_image_urls: ['before'],
};
const first = { membership_id: 'one', name: '甲' };
const second = { membership_id: 'two', name: '乙' };
const candidates = {
  targets: [],
  assignees: [first, second],
  reviewers: [first, second],
  default_assignee_membership_id: 'one',
  assignee_reason: 'OK',
  reviewer_reason: 'UNSET',
};

test('巡查在别处确认后，即使标签请求失败也立即清除临时选择，显示确认时的姓名快照', async () => {
  const { report, open, hooks, failure } = setup();
  let current = { ...inspection, cards: [dispatchCard] };
  report.inspection = async () => current;
  report.people = async () => candidates;
  const page = await open('inspections');
  page.cancel();
  page.choose('card', 'assignee', 'two');
  assert.equal(page.assigneeLabel(page.cards.value[0]), second.name);
  hooks.hide();
  current = {
    ...inspection,
    ai_status: 'CONFIRMED',
    allowed_operations: [],
    cards: [
      {
        ...dispatchCard,
        card_status: 'CONFIRMED',
        action_item_id: 'task',
        assignee_membership_id: 'one',
        assignee_name_snapshot: '确认时的甲',
      },
    ],
  };
  report.tags = async () => {
    throw failure(0);
  };
  hooks.show();
  await tick();
  assert.ok(page.optionsError.value);
  assert.equal(page.row.value.ai_status, 'CONFIRMED');
  assert.equal(page.assigneeLabel(page.cards.value[0]), '确认时的甲');
  assert.deepEqual(page.choices.value, {});
});

test('巡查直接手选、改选、接受默认和保留 AI 人选均只预览后提交，刷新和重进显示最终人选', async () => {
  const { report, open, hooks } = setup();
  const zhang = { membership_id: 'one', name: '张三' };
  const li = { membership_id: 'two', name: '李四' };
  const original = {
    ...dispatchCard,
    assignee_membership_id: 'one',
    assignee_name_snapshot: '张三',
    extracted_entities: { assignee: { membershipId: 'one', name: '张三' } },
  };
  const cards = [
    { ...dispatchCard, id: 'manual' },
    { ...original, id: 'changed' },
    { ...dispatchCard, id: 'default' },
    { ...original, id: 'ai' },
  ];
  const final = [zhang, li, li, zhang];
  const decisions = cards.map(({ id }, index) => ({
    card_id: id,
    assignee_membership_id: final[index].membership_id,
    reviewer_membership_id: 'one',
  }));
  const previews = [];
  const commits = [];
  const edits = [];
  let current = { ...inspection, cards };
  report.inspection = async () => current;
  report.people = async () => ({
    ...candidates,
    assignees: [zhang, li],
    default_assignee_membership_id: 'two',
  });
  report.edit = async (...args) => edits.push(args);
  report.preview = async (...args) => {
    previews.push(args);
    return {
      confirmation_id: 'token',
      expires_at: Math.floor(Date.now() / 1000) + 60,
      summary: { items: final.map((assignee) => ({ assignee })) },
    };
  };
  report.confirm = async (...args) => {
    commits.push(args);
    current = {
      ...inspection,
      ai_status: 'CONFIRMED',
      allowed_operations: [],
      cards: cards.map((item, index) => ({
        ...item,
        card_status: 'CONFIRMED',
        action_item_id: 'task-' + item.id,
        assignee_membership_id: final[index].membership_id,
        assignee_name_snapshot: final[index].name,
      })),
    };
  };
  let page = await open('inspections');
  page.cancel();
  let subscriptions = 0;
  page.subscription.value = {
    request() {
      subscriptions++;
    },
  };
  page.choose('manual', 'assignee', 'one');
  page.choose('changed', 'assignee', 'two');
  await page.confirm();
  assert.deepEqual(previews, [['inspection.confirm', 'record', { decisions }]]);
  assert.deepEqual(
    page.preview.value.summary.items.map((item) => item.assignee),
    final,
  );
  assert.deepEqual(commits, []);
  assert.equal(subscriptions, 0);
  await page.confirm();
  assert.equal(subscriptions, 1);
  assert.deepEqual(commits, [['record', decisions, 'token']]);
  function checkConfirmed() {
    assert.equal(page.row.value.ai_status, 'CONFIRMED');
    assert.deepEqual(page.choices.value, {});
    assert.deepEqual(page.cards.value.map(page.assigneeLabel), ['张三', '李四', '李四', '张三']);
    assert.equal(page.cards.value[1].extracted_entities.assignee.name, '张三');
  }
  checkConfirmed();
  await page.reload();
  checkConfirmed();
  hooks.unload();
  page = await open('inspections');
  checkConfirmed();
  assert.deepEqual(edits, []);
});

test('巡查原执行人不可用时刷新、重进和只改摘要均留空，手选后才能预览提交', async () => {
  const { report, open, hooks } = setup();
  let current = { ...dispatchCard, extracted_entities: { assigneeUnavailable: true } };
  let roster = { ...candidates, default_assignee_membership_id: 'two' };
  const edits = [];
  const previews = [];
  const commits = [];
  report.inspection = async () => ({ ...inspection, cards: [current] });
  report.people = async () => roster;
  report.edit = async (id, cardId, data) => {
    edits.push(data);
    current = { ...current, ...data };
  };
  report.preview = async (op, id, data) => {
    previews.push(data.decisions);
    return { confirmation_id: 'preview' };
  };
  report.confirm = async (id, data, token) => commits.push({ data, token });

  let page = await open('inspections');
  page.cancel();
  async function checkEmpty() {
    const { assignee, reviewer } = page.choices.value.card;
    assert.equal(assignee.id, '');
    assert.match(assignee.hint, /原执行人不可用，请重新选择/);
    assert.equal(reviewer.id, 'one');
    assert.ok(page.ready.value && page.blocked.value);
    await page.confirm();
    assert.equal(page.preview.value, undefined);
    page.preview.value = { confirmation_id: 'stale' };
    await page.confirm();
    page.preview.value = undefined;
    assert.equal(previews.length, 0);
    assert.equal(commits.length, 0);
  }
  await checkEmpty();
  roster = { ...candidates, default_assignee_membership_id: null, assignee_reason: 'UNSET' };
  await page.reload();
  await checkEmpty();
  page.edit('card');
  await page.save({ summary: '更新摘要' });
  await checkEmpty();
  hooks.unload();
  page = await open('inspections');
  page.cancel();
  await checkEmpty();

  page.choose('card', 'assignee', 'two');
  await page.reload();
  assert.equal(page.choices.value.card.assignee.id, 'two');
  assert.deepEqual(edits, [{ summary: '更新摘要' }]);
  assert.equal(page.blocked.value, '');
  await page.confirm();
  const decision = {
    card_id: 'card',
    assignee_membership_id: 'two',
    reviewer_membership_id: 'one',
  };
  assert.deepEqual(previews, [[decision]]);
  assert.equal(commits.length, 0);
  await page.confirm();
  assert.deepEqual(commits, [{ data: [decision], token: 'preview' }]);
});

test('巡查原执行人不可用时编辑保存人选后重进保留，资格失效仍拦截', async () => {
  const { report, open, hooks, load } = setup();
  let current = { ...dispatchCard, extracted_entities: { assigneeUnavailable: true } };
  let roster = { ...candidates, targets: card.target_people };
  report.inspection = async () => ({ ...inspection, cards: [current] });
  report.people = async () => roster;
  report.edit = async (id, cardId, data) => {
    current = { ...current, ...data };
  };
  const page = await open('inspections');
  page.cancel();
  page.edit('card');
  let payload;
  const editor = load('pages/report/CardEditor.vue', 'choose,save,form,assignmentHint', {
    defineProps: () => ({
      tags: [{ id: 'category', items: card.tag_items }],
      people: roster,
      rosters: { COMPLIANCE_FIX: roster },
      card: current,
    }),
    defineEmits: () => (name, data) => (payload = data),
  });
  assert.equal(editor.form.value.assignee_membership_id, null);
  assert.match(editor.assignmentHint.value, /原执行人不可用，请重新选择/);
  editor.choose('two');
  editor.save();
  assert.equal(payload.assignee_membership_id, 'two');
  assert.equal('extracted_entities' in payload, false);
  await page.save(payload);
  assert.equal(page.choices.value.card.assignee.id, 'two');
  hooks.unload();
  const reopened = await open('inspections');
  reopened.cancel();
  assert.equal(reopened.choices.value.card.assignee.id, 'two');
  assert.equal(reopened.blocked.value, '');
  roster = { ...roster, assignees: [first] };
  await reopened.reload();
  assert.equal(reopened.choices.value.card.assignee.id, '');
  assert.match(reopened.choices.value.card.assignee.hint, /重新选择/);
  assert.ok(reopened.blocked.value);
});

test('巡查 AI 未给出人选时刷新和重进均按类型预选，整改用默认人或首位，计划不预选执行人', async () => {
  for (const configured of ['two', null]) {
    const { report, open, hooks } = setup();
    const cards = [
      { ...dispatchCard, id: 'specified', assignee_membership_id: 'one' },
      { ...dispatchCard, id: 'empty', extracted_entities: {} },
      { ...dispatchCard, id: 'available', extracted_entities: { assigneeUnavailable: false } },
      { ...dispatchCard, id: 'unavailable', extracted_entities: { assigneeUnavailable: true } },
      {
        ...dispatchCard,
        id: 'plan',
        suggested_action_type: 'ACTION_PLAN',
        deadline_at: '2027-01-15T00:00:00Z',
        extracted_entities: {},
      },
    ];
    report.inspection = async () => ({ ...inspection, cards });
    report.people = async () => ({ ...candidates, default_assignee_membership_id: configured });
    let page = await open('inspections');
    page.cancel();
    function checkChoices() {
      const choices = page.choices.value;
      assert.equal(choices.specified.assignee.id, 'one');
      assert.equal(choices.empty.assignee.id, configured ?? 'one');
      assert.equal(choices.available.assignee.id, configured ?? 'one');
      assert.equal(choices.unavailable.assignee.id, '');
      assert.equal(choices.plan.assignee.id, '');
      assert.equal(choices.plan.reviewer.id, 'one');
      assert.ok(page.blocked.value);
    }
    checkChoices();
    await page.reload();
    checkChoices();
    page.choose('empty', 'assignee', configured ? 'one' : 'two');
    await page.reload();
    assert.equal(page.choices.value.empty.assignee.id, configured ? 'one' : 'two');
    hooks.unload();
    page = await open('inspections');
    page.cancel();
    checkChoices();
  }
});

test('巡查预览后默认执行人和首位复核人失效，连续刷新仍须主动改选并重新预览', async () => {
  const { report, open, failure } = setup();
  report.inspection = async () => ({ ...inspection, cards: [dispatchCard] });
  let roster = candidates;
  report.people = async () => roster;
  const previews = [];
  report.preview = async (op, id, data) => {
    previews.push(data.decisions[0]);
    return { confirmation_id: 'preview' };
  };
  report.confirm = async () => {
    roster = {
      ...candidates,
      assignees: [second],
      reviewers: [second],
      assignee_reason: 'INVALID',
    };
    throw failure(409);
  };
  const page = await open('inspections');
  page.cancel();
  await page.confirm();
  await page.confirm();
  assert.equal(page.preview.value, undefined);
  await page.reload();
  for (const field of ['assignee', 'reviewer']) {
    assert.equal(page.choices.value.card[field].id, '');
    assert.match(page.choices.value.card[field].hint, /重新选择/);
    await page.confirm();
    assert.equal(previews.length, 1);
    page.choose('card', field, 'two');
  }
  await page.confirm();
  assert.deepEqual(previews, [
    { card_id: 'card', assignee_membership_id: 'one', reviewer_membership_id: 'one' },
    { card_id: 'card', assignee_membership_id: 'two', reviewer_membership_id: 'two' },
  ]);
});

test('巡查默认人按字段说明本店资格失效、暂不可用、未配置及本次类型不符', async () => {
  const { report, open } = setup();
  report.inspection = async () => ({ ...inspection, cards: [dispatchCard] });
  let reason;
  report.people = async () => ({
    ...candidates,
    default_assignee_membership_id: null,
    assignee_reason: reason,
    reviewer_reason: reason,
  });
  const page = await open('inspections');
  for (const [code, pattern] of [
    ['INVALID', /已无本店/],
    ['UNAVAILABLE', /暂时不可用/],
    ['UNSET', /未配置/],
    ['TYPE_MISMATCH', /无本次整改任务/],
  ]) {
    reason = code;
    await page.reload();
    const { assignee, reviewer } = page.choices.value.card;
    assert.match(assignee.hint, /默认执行人/);
    assert.match(reviewer.hint, /默认复核人/);
    for (const field of [assignee, reviewer]) {
      assert.match(field.hint, pattern);
      assert.equal(field.id, 'one');
    }
  }
});

test('巡查仅归档、仅派计划单不查询已剔除的整改候选，不依赖整改默认人', async () => {
  const { report, open, failure } = setup();
  const types = [];
  report.people = async (id, type) => {
    types.push(type);
    if (type === 'COMPLIANCE_FIX') throw failure(503);
    return candidates;
  };
  const removed = { ...dispatchCard, id: 'removed', card_status: 'DISCARDED' };
  let cards = [card, removed];
  report.inspection = async () => ({ ...inspection, cards });
  const commits = [];
  report.confirm = async (id, decisions, token) => commits.push({ decisions, token });
  report.preview = async () => ({ confirmation_id: 'plan' });
  const page = await open('inspections');
  page.cancel();
  await page.confirm();
  assert.deepEqual(commits, [{ decisions: [], token: undefined }]);
  assert.equal(types.some(Boolean), false);
  const plan = {
    ...dispatchCard,
    suggested_action_type: 'ACTION_PLAN',
    deadline_at: '2027-01-01T23:59:59+08:00',
    assignee_membership_id: 'two',
  };
  cards = [plan, { ...plan, id: 'another' }, removed];
  await page.reload();
  assert.deepEqual(types.filter(Boolean), ['ACTION_PLAN']);
  await page.confirm();
  await page.confirm();
  assert.equal(commits[1].token, 'plan');
  assert.equal(commits[1].decisions.length, 2);
  assert.equal(types.includes('COMPLIANCE_FIX'), false);
});

test('巡查编辑按所选类型加载执行人，忽略切换前迟到的响应，重试不丢表单', async () => {
  const { report, load, failure, hooks } = setup();
  report.inspection = async () => ({
    ...inspection,
    cards: [],
    allowed_operations: ['inspection.card.create', 'inspection.confirm'],
  });
  const old = Promise.withResolvers();
  const types = [];
  report.people = async (id, type) => {
    types.push(type);
    if (type === 'COMPLIANCE_FIX') return old.promise;
    if (types.length === 2) throw failure(0);
    return candidates;
  };
  const page = load(
    'pages/inspections/detail.vue',
    'edit, ready, loadRoster, rosters, rosterError',
  );
  hooks.load({ id: 'record' });
  hooks.show();
  await tick();
  page.edit('new');
  await tick();
  const editor = load('pages/report/CardEditor.vue', 'selectActionType, changeAction, form', {
    defineProps: () => ({}),
    defineEmits: () => (event, type) => {
      if (event === 'roster') void page.loadRoster(type);
    },
  });
  editor.form.value.summary = '草稿';
  editor.changeAction({ detail: { value: true } });
  editor.selectActionType('COMPLIANCE_FIX');
  assert.equal(page.ready.value, false);
  editor.selectActionType('ACTION_PLAN');
  await tick();
  assert.ok(page.rosterError.value);
  assert.equal(page.ready.value, false);
  editor.selectActionType('ACTION_PLAN');
  await tick();
  old.resolve(candidates);
  await tick();
  assert.equal(page.ready.value, true);
  assert.deepEqual(Object.keys(page.rosters.value), ['ACTION_PLAN']);
  assert.deepEqual(types, ['COMPLIANCE_FIX', 'ACTION_PLAN', 'ACTION_PLAN']);
  assert.equal(editor.form.value.summary, '草稿');
});

test('巡查预览前仅证据或标签变化时回显最新卡片，再核对后才能提交，签名轮换不影响预览', async () => {
  const { report, open } = setup();
  let active = dispatchCard;
  let signed = 0;
  report.inspection = async () => ({
    ...inspection,
    images: ['before', 'after'].map((object_key) => ({ object_key, signed_url: String(++signed) })),
    cards: [active],
  });
  report.people = async () => candidates;
  let previews = 0;
  let commits = 0;
  report.preview = async () => ({ confirmation_id: String(++previews) });
  report.confirm = async () => commits++;
  const page = await open('inspections');
  page.cancel();
  for (const patch of [
    { evidence_image_urls: ['after'] },
    { tag_item_ids: ['new'], tag_items: [{ id: 'new', name: '新标签' }] },
  ]) {
    active = { ...active, ...patch };
    await page.confirm();
    assert.equal(page.preview.value, undefined);
    assert.match(page.error.value, /重新核对/);
    assert.deepEqual(page.cards.value[0], active);
  }
  await page.confirm();
  assert.equal(page.preview.value.confirmation_id, '3');
  assert.equal(commits, 0);
  await page.confirm();
  assert.equal(commits, 1);
});

test('巡查明确保存原执行人或清空覆盖临时改选，省略字段保留临时选择，复核人独立', async () => {
  const { report, open } = setup();
  let saved = 'one';
  report.inspection = async () => ({
    ...inspection,
    cards: [{ ...dispatchCard, assignee_membership_id: saved }],
  });
  report.people = async () => candidates;
  report.edit = async (id, cardId, data) => {
    if ('assignee_membership_id' in data) saved = data.assignee_membership_id;
  };
  const page = await open('inspections');
  page.cancel();
  page.choose('card', 'reviewer', 'two');
  for (const original of ['one', null]) {
    saved = original;
    await page.reload();
    page.choose('card', 'assignee', 'two');
    page.edit('card');
    await page.save(input);
    assert.equal(page.choices.value.card.assignee.id, 'two');
    page.edit('card');
    await page.save({ ...input, assignee_membership_id: original });
    assert.equal(page.choices.value.card.assignee.id, 'one');
    assert.equal(page.choices.value.card.reviewer.id, 'two');
  }
});

test('纯归档不依赖评价名单或编辑字典，取消加载失败的编辑仍能归档', async () => {
  const { report, load, failure, hooks } = setup();
  report.inspection = async () => ({
    ...inspection,
    cards: [{ ...card, generate_action: false, target_membership_ids: [], target_people: [] }],
    allowed_operations: ['inspection.confirm', 'inspection.evaluate', 'inspection.card.update'],
  });
  let reads = 0;
  report.people = report.tags = async () => {
    reads++;
    throw failure(503);
  };
  let archived = 0;
  report.confirm = async () => archived++;
  const page = load('pages/inspections/detail.vue', 'edit, ready, cancel, confirm, optionsError');
  hooks.load({ id: 'record' });
  hooks.show();
  await tick();
  assert.equal(reads, 0);
  assert.equal(page.ready.value, true);
  page.edit(card.id);
  await tick();
  assert.equal(reads, 2);
  assert.ok(page.optionsError.value);
  assert.equal(page.ready.value, false);
  page.cancel();
  await page.confirm();
  assert.equal(archived, 1);
  assert.equal(reads, 2);
});

test('巡查编辑回执不明，核对回读值后以明确保存的执行人为准，省略时保留临时改选', async () => {
  for (const original of ['one', null]) {
    const { report, open, failure } = setup();
    report.inspection = async () => ({
      ...inspection,
      cards: [{ ...dispatchCard, assignee_membership_id: original }],
    });
    report.people = async () => candidates;
    report.edit = async () => {
      throw failure(0);
    };
    const page = await open('inspections');
    page.cancel();
    page.choose('card', 'reviewer', 'two');
    page.choose('card', 'assignee', 'two');
    for (const explicit of [false, true]) {
      page.edit('card');
      await page.save(explicit ? { ...input, assignee_membership_id: original } : input);
      assert.equal(page.review.value, 'check');
      page.closeReview();
      assert.equal(page.choices.value.card.assignee.id, explicit ? 'one' : 'two');
      assert.equal(page.choices.value.card.reviewer.id, 'two');
    }
  }
});

test('记事转待办按实际类型和职责提示默认人原因，无候选仍说明资格', () => {
  const { load, modules } = setup();
  modules.vue = { ...modules.vue, onMounted() {}, onUnmounted() {} };
  modules['@/features/voice/images'] = {};
  modules['@/api/files'] = {};
  const props = { card, categoryCode: 'PREP' };
  const form = load('pages/memos/ConvertForm.vue', 'reason', {
    defineProps: () => props,
    defineEmits: () => () => {},
  });
  for (const [field, duty] of [
    ['assignee', '执行'],
    ['reviewer', '复核'],
  ]) {
    for (const count of [1, 0]) {
      const hint = form.reason(field, 'TYPE_MISMATCH', count);
      assert.ok(hint.includes('默认' + duty + '人无本次筹备任务' + duty + '资格'));
      assert.equal(hint.includes('暂无合格人选'), !count);
    }
    assert.ok(form.reason(field, 'INVALID', 1).includes('已无本店' + duty + '资格'));
    assert.ok(form.reason(field, 'UNSET', 1).includes('未配置默认' + duty + '人'));
    assert.match(form.reason(field, 'UNAVAILABLE', 1), /暂时不可用/);
  }
  props.categoryCode = 'EQUIPMENT';
  assert.match(form.reason('assignee', 'TYPE_MISMATCH', 1), /无本次整改任务执行资格/);
});

test('记事分类字典超时后，转单仍按已保存的卡片路由说明资格', async () => {
  for (const [routing_target, task] of [
    ['PREP_ACTION', '筹备'],
    ['STORE_ACTION', '整改'],
  ]) {
    const { report, open, load, modules, failure } = setup();
    const source = { ...card, routing_target, canConvertToAction: true };
    report.memo = async () => ({ ...memo, ai_status: 'SUCCESS', cards: [source] });
    report.tags = async () => {
      throw failure(0);
    };
    const page = await open('memos');
    assert.deepEqual(page.choices.value, []);
    modules.vue = { ...modules.vue, onMounted() {}, onUnmounted() {} };
    modules['@/features/voice/images'] = {};
    modules['@/api/files'] = {};
    const form = load('pages/memos/ConvertForm.vue', 'reason', {
      defineProps: () => ({ card: page.row.value.cards[0] }),
      defineEmits: () => () => {},
    });
    assert.ok(
      form.reason('assignee', 'TYPE_MISMATCH', 0).includes('无本次' + task + '任务执行资格'),
    );
    assert.ok(
      form.reason('reviewer', 'TYPE_MISMATCH', 1).includes('无本次' + task + '任务复核资格'),
    );
  }
});

test('转单预览或提交时人选失效，刷新后要求重选，保留有效改选与草稿', async () => {
  for (const phase of ['preview', 'commit']) {
    const { load, modules, report, user } = setup();
    modules.vue = { ...modules.vue, onMounted() {}, onUnmounted() {} };
    modules['@/features/voice/images'] = {};
    modules['@/api/files'] = {};
    user.checkScope = () => {};
    const form = load(
      'pages/memos/ConvertForm.vue',
      'load,confirm,owner,reviewer,title,deadline,selected,error,refreshOptions,selectPerson',
      {
        defineProps: () => ({
          card: { ...card, canConvertToAction: true },
          images: [{ object_key: '原图' }],
        }),
        defineEmits: () => () => {},
      },
    );
    const a = { membership_id: 'one', name: '甲' };
    const b = { membership_id: 'two', name: '乙' };
    let reads = 0,
      previews = 0,
      commits = 0;
    const lostReviewer = phase === 'preview';
    report.options = async () => {
      reads++;
      if (!lostReviewer && reads === 2) throw new Error('刷新失败');
      return {
        assignees: reads === 1 || lostReviewer ? [a, b] : [a],
        reviewers: reads === 1 || !lostReviewer ? [a, b] : [a],
        default_deadline_at: 'time',
      };
    };
    const conflict = new modules['@/types/api'].RequestError({
      statusCode: 409,
      code: 10005,
      message: '人选已变化',
      details: { reason: 'CANDIDATE_CHANGED' },
    });
    report.preview = async () => {
      previews++;
      if (lostReviewer && previews === 1) throw conflict;
      return { confirmation_id: 'key', expires_at: Date.now() / 1000 + 300 };
    };
    report.convert = async () => {
      commits++;
      throw conflict;
    };
    await form.load();
    form.owner.value = form.reviewer.value = 'two';
    form.title.value = '修改后';
    form.deadline.value = 'later';
    await form.confirm();
    assert.equal(reads, 2);
    if (!lostReviewer) {
      assert.equal(form.refreshOptions.value, true);
      await form.confirm();
      assert.equal(previews, 1);
      await form.load();
    }
    assert.equal(form.owner.value, lostReviewer ? 'two' : '');
    assert.equal(form.reviewer.value, lostReviewer ? '' : 'two');
    assert.match(form.error.value, lostReviewer ? /复核人/ : /执行人/);
    assert.equal(form.title.value, '修改后');
    assert.equal(form.deadline.value, 'later');
    assert.deepEqual(form.selected.value, ['原图']);
    await form.confirm();
    assert.equal(previews, 1);
    form.selectPerson(lostReviewer ? 'reviewer' : 'assignee', 'one');
    await form.confirm();
    assert.equal(previews, 2);
    assert.equal(commits, lostReviewer ? 1 : 2);
    // 资格在重新取名单前恢复，两人都在名单中也要重新点选。
    await form.confirm();
    assert.equal(previews, 2);
    assert.match(form.error.value, /重新点选/);
    form.selectPerson(lostReviewer ? 'reviewer' : 'assignee', 'one');
    await form.confirm();
    assert.equal(previews, 3);
  }
});

test('巡查编辑回读同 ID 卡片有变动时保留草稿并阻止覆盖，重新编辑可提交', async () => {
  const { open, hooks, report } = setup();
  let saved = { ...dispatchCard, evidence_image_urls: ['原证据'] };
  report.inspection = async () => ({ ...inspection, cards: [{ ...saved }] });
  report.people = async () => candidates;
  let writes = 0;
  report.edit = async () => writes++;
  const page = await open('inspections');
  page.cancel();
  page.edit('card');
  hooks.hide();
  hooks.show();
  await tick();
  assert.equal(page.ready.value, true);
  hooks.hide();
  saved = { ...saved, evidence_image_urls: ['另一端的证据'] };
  hooks.show();
  await tick();
  assert.equal(page.editing.value, 'card');
  assert.equal(page.ready.value, false);
  await page.save(input);
  assert.equal(writes, 0);
  page.cancel();
  page.edit('card');
  assert.equal(page.ready.value, true);
  await page.save(saved);
  assert.equal(writes, 1);
});

test('巡查编辑遇版本冲突必须回读前台最新卡片，不能直接重试覆盖', async () => {
  const { open, report, failure } = setup();
  let saved = dispatchCard;
  report.inspection = async () => ({ ...inspection, cards: [saved] });
  report.people = async () => candidates;
  let writes = 0;
  report.edit = async () => {
    writes++;
    saved = { ...dispatchCard, summary: '另一端的摘要' };
    const conflict = failure(409);
    conflict.details = { reason: 'REVISION_CONFLICT' };
    throw conflict;
  };
  const page = await open('inspections');
  page.cancel();
  page.edit('card');
  await page.save(input);
  await page.save(input);
  assert.equal(writes, 1);
  assert.equal(page.editing.value, 'card');
  await page.reload();
  assert.equal(page.cards.value[0].summary, '另一端的摘要');
  assert.equal(page.ready.value, false);
  await page.save(input);
  assert.equal(writes, 1);
});

test('记事转待办弹窗按角色显示候选，长列表改选和取消互不影响', async () => {
  const { load, modules, report, user } = setup();
  modules.vue = { ...modules.vue, onMounted() {}, onUnmounted() {} };
  modules['@/features/voice/images'] = {};
  modules['@/api/files'] = {};
  user.checkScope = () => {};
  const form = load('pages/memos/ConvertForm.vue', 'load,picking,activeRole,pick,owner,reviewer', {
    defineProps: () => ({ card: { ...card, canConvertToAction: true } }),
    defineEmits: () => () => {},
  });
  const assignees = Array.from({ length: 100 }, (_, i) => ({
    membership_id: String(i),
    name: '成员' + i,
  }));
  report.options = async () => ({
    assignees,
    reviewers: assignees.slice(5, 7),
    default_deadline_at: 'time',
  });
  await form.load();
  form.picking.value = 'assignee';
  assert.equal(form.activeRole.value.people.length, 100);
  form.pick('99');
  assert.equal(form.activeRole.value, undefined);
  assert.equal(form.owner.value, '99');
  form.picking.value = 'reviewer';
  assert.equal(form.activeRole.value.people.length, 2);
  form.picking.value = undefined;
  assert.equal(form.reviewer.value, '5');
  form.picking.value = 'reviewer';
  form.pick('6');
  assert.equal(form.reviewer.value, '6');
  form.picking.value = 'assignee';
  assert.equal(form.activeRole.value.index, 99);
  assert.equal(form.activeRole.value.name, '成员99');
});

test('转待办选图与压缩期间仅显示图片加载状态，创建需单独点击', async () => {
  const { load, modules, report, user } = setup();
  modules.vue = { ...modules.vue, onMounted() {}, onUnmounted() {} };
  const picker = Promise.withResolvers();
  const compression = Promise.withResolvers();
  modules['@/features/voice/images'] = {
    chooseImages: () => picker.promise,
    compressTemporaryImage: () => compression.promise,
  };
  modules['@/api/files'] = {};
  user.checkScope = () => {};
  const form = load('pages/memos/ConvertForm.vue', 'choose,confirm,load,pending,busy,extra', {
    defineProps: () => ({ card: { ...card, canConvertToAction: true } }),
    defineEmits: () => () => {},
  });
  const people = [{ membership_id: 'one', name: '甲' }];
  report.options = async () => ({ assignees: people, reviewers: people, default_deadline_at: 'time' });
  const loading = form.load();
  assert.equal(form.pending.value, 'options');
  await loading;
  const choosing = form.choose();
  assert.equal(form.pending.value, 'images');
  picker.resolve(['photo']);
  await tick();
  assert.equal(form.pending.value, 'images');
  assert.equal(form.busy.value, true);
  let previews = 0;
  report.preview = async () => {
    previews++;
    return { confirmation_id: 'expired', expires_at: 1 };
  };
  await form.confirm();
  assert.equal(previews, 0);
  compression.resolve('compressed');
  await choosing;
  assert.equal(form.busy.value, false);
  assert.equal(form.extra.value[0].path, 'compressed');
  form.extra.value = [];
  const creating = form.confirm();
  assert.equal(form.pending.value, 'create');
  await creating;
  assert.equal(previews, 1);
  assert.equal(form.busy.value, false);
});
