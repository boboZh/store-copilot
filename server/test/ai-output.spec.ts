import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { AiContext } from '@/modules/ai/ai-context';
import { modelRequest, parseOutput } from '@/modules/ai/output';

const folder = resolve(__dirname, '../../docs/poc/retail-voice-eval');
const dictionary: Record<'A' | 'B', Record<string, string[]>> = JSON.parse(
  readFileSync(resolve(folder, 'dictionary.json'), 'utf8'),
);

function context(stream: 'A' | 'B' = 'B'): AiContext {
  const ctx: AiContext = {
    stream,
    transcript: '今天整理展架，汇总原料。',
    referenceTime: '2026-12-16T10:00:00+08:00',
    storeName: '测试店',
    stage: 'REGULAR',
    inspectMode: null,
    people: new Map(),
    categories: Object.entries(dictionary[stream]).map(([name, items], i) => ({
      id: 'category-' + i,
      code: name.startsWith('其他') ? 'OTHER' : 'code-' + i,
      name,
      workstream: stream,
      items: items.map((label, j) => ({
        id: 'tag-' + i + '-' + j,
        category_id: 'category-' + i,
        name: label,
        prompt_hint: null,
        sort_order: j,
        status: 'ENABLED',
        is_default_other: label === '其他',
      })),
    })),
  };
  if (stream === 'B')
    for (const ref of ['S1', 'U1', 'U2', 'U3', 'U4'])
      ctx.people.set(ref, {
        membershipId: 'private-' + ref,
        name: (
          { S1: '周宁', U1: '李明', U2: '王强', U3: '陈芳', U4: '赵敏' } as Record<string, string>
        )[ref],
        execute: ['ACTION_PLAN', 'COMPLIANCE_FIX', 'SOP_SUGGESTION', 'NEW_STORE_PREP'],
        evaluate: true,
      });
  return ctx;
}

const base = {
  category: '标准与食安',
  tags: ['设备维保'],
  summary: '冷柜维修',
  risk_level: 'NORMAL_ISSUE',
  free_keywords: [],
  generate_action: true,
  suggested_action_type: 'COMPLIANCE_FIX',
  assignee_ref: 'U1',
  target_refs: [],
  deadline_at: null,
  execution_due_at: null,
};
function result(patch: Record<string, unknown>, ctx = context(), mode: string | null = 'ONSITE') {
  const parsed = parseOutput(
    ctx,
    JSON.stringify({ inspect_mode: mode, cards: [{ ...base, ...patch }] }),
  );
  if (parsed.stream !== 'B') throw new Error('expected inspection');
  return { card: parsed.cards[0], mode: parsed.inspectMode };
}

it('emits strict native schemas with per-track names, roster aliases and no internal IDs', () => {
  for (const stream of ['A', 'B'] as const) {
    const req = modelRequest(context(stream));
    expect(req.response_format.type).toBe('json_schema');
    const { strict, schema } = req.response_format.json_schema;
    expect(strict).toBe(true);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(stream === 'A' ? ['cards'] : ['cards', 'inspect_mode']);
    expect(schema.properties.cards).toMatchObject({
      type: 'array',
      items: {
        additionalProperties: false,
        properties: { category: { enum: Object.keys(dictionary[stream]) } },
      },
    });
    expect(JSON.stringify(req)).not.toMatch(/private-|tag-\d|category-\d/);
    if (stream === 'A') expect(JSON.stringify(req)).not.toMatch(/assignee_ref|target_refs|U1/);
    else expect(JSON.stringify(req)).toContain('"U4"');
  }
});

it('maps only exact category-scoped names and uses both levels of fallback', () => {
  const ctx = context();
  const category = ctx.categories.find((c) => c.name === base.category)!;
  const valid = category.items.find((t) => t.name === '设备维保')!;
  const other = category.items.find((t) => t.is_default_other)!;
  expect(result({ tags: ['设备维保', '储备人才', '冷柜报警'] }).card).toMatchObject({
    categoryId: category.id,
    tagItemIds: [valid.id, other.id],
    freeKeywords: ['储备人才', '冷柜报警'],
  });
  expect(result({ category: '未命中' }).card).toMatchObject({
    category: '其他巡查事项',
    tags: ['其他'],
    freeKeywords: ['设备维保'],
  });
  expect(
    result({ assignee_ref: 'private-U1', target_refs: ['U9', 'U1', 'U1', 'U3'] }).card,
  ).toMatchObject({
    assignee: null,
    targets: [{ membershipId: 'private-U1' }, { membershipId: 'private-U3' }],
  });
  expect(result({ assignee_ref: null }).card.assignee).toBeNull();
  const self = context();
  self.transcript = '由我负责';
  expect(result({ assignee_ref: 'S1' }, self).card.assignee?.membershipId).toBe('private-S1');
});

it('manual selection always wins, unknown mode falls back to REMOTE', () => {
  expect(result({}, context(), null).mode).toBe('REMOTE');
  expect(result({}, context()).mode).toBe('ONSITE');
  const ctx = context();
  ctx.inspectMode = 'REMOTE';
  expect(result({}, ctx).mode).toBe('REMOTE');
});

it.each([
  ['2028-02-29', '2028-02-29T23:59:59+08:00'],
  ['今天下班前', '2026-12-16T21:00:00+08:00'],
  ['2026-12-17下班前', '2026-12-17T21:00:00+08:00'],
  ['2026-12-17T10:05:00+08:00', '2026-12-17T10:05:00+08:00'],
])('normalizes %s in Shanghai time', (input, expected) => {
  expect(result({ deadline_at: input }).card.deadlineAt).toBe(expected);
});

it('does not infer review from execution date, default to today or assign an unknown person', () => {
  const { card } = result({
    suggested_action_type: 'ACTION_PLAN',
    assignee_ref: 'U55',
    execution_due_at: '2026-12-21',
  });
  expect(card).toMatchObject({
    assignee: null,
    deadlineAt: null,
    executionDueAt: '2026-12-21T23:59:59+08:00',
  });
});

it.each([
  { summary: '  ' },
  { summary: '\u0000' },
  { summary: '\ud800' },
  { tags: [] },
  { tags: ['其他'] },
  { tags: ['设备维保', '设备维保'] },
  { risk_level: 'CRITICAL' },
  { suggested_action_type: 'CUSTOM' },
  { generate_action: false },
  { generate_action: true, suggested_action_type: null },
  { assignee_user_id: 'foreign' },
  { deadline_at: '2026-02-29' },
  { deadline_at: '2026-11-31' },
  { deadline_at: '2026-12-01T24:00:00+08:00' },
  { deadline_at: '2026-12-01T08:01:02Z' },
  { execution_due_at: '2026-12-17' },
  { extracted_entities: {} },
  { image_urls: ['private'] },
])('rejects invalid or additional fields without logging response %#', (patch) => {
  expect(() => result(patch)).toThrow(/^AI 结构化结果无效$/);
});

it('rejects invalid JSON, extra keys, forged workflow controls and partially invalid batches', () => {
  for (const raw of [
    'not JSON',
    '{"cards":[],"tenant_id":"other"}',
    JSON.stringify({ cards: [base] }),
  ])
    expect(() => parseOutput(context('A'), raw)).toThrow();
  expect(() => result({}, context(), 'manual')).toThrow();
  expect(() =>
    parseOutput(
      context(),
      JSON.stringify({ inspect_mode: null, cards: [base, { ...base, unknown: true }] }),
    ),
  ).toThrow();
});

it('normalizes all 50 offline annotation examples (79 independent cards) without model access', () => {
  const files = readdirSync(resolve(folder, 'annotations')).filter((file) =>
    /^[AB]\d+.json$/.test(file),
  );
  expect(files).toHaveLength(50);
  let total = 0;
  for (const name of files) {
    const sample = JSON.parse(readFileSync(resolve(folder, 'annotations', name), 'utf8'));
    const ctx = context(name.startsWith('A') ? 'A' : 'B');
    ctx.transcript = sample.transcript;
    const parsed = parseOutput(ctx, JSON.stringify(sample.expected));
    parsed.cards.forEach((card, i) => {
      const source = sample.expected.cards[i];
      expect(card.category).toBe(source.category);
      expect(card.tags).toEqual(source.tags);
      expect(card.summary).toBe(source.summary);
      expect(JSON.stringify(card)).not.toContain(ctx.transcript);
      if (parsed.stream === 'B') {
        const inspection = parsed.cards[i];
        expect(inspection.assignee?.membershipId ?? null).toBe(
          // These samples supply model outputs. The server does not reinterpret B05's text.
          source.assignee_ref ? 'private-' + source.assignee_ref : null,
        );
        expect(inspection.deadlineAt).toBe(source.deadline_at);
        expect(inspection.executionDueAt).toBe(source.execution_due_at);
      }
      total++;
    });
  }
  expect(total).toBe(79);
});

it('checks the action type and ambiguous identities without interpreting the transcript', () => {
  const ctx = context();
  ctx.transcript = '由李明负责整改';
  const p = ctx.people.get('U1')!;
  expect(result({}, ctx).card.assignee?.membershipId).toBe(p.membershipId);
  p.evaluate = false;
  p.execute = ['ACTION_PLAN'];
  expect(result({ target_refs: ['U1', 'U4'] }, ctx).card).toMatchObject({
    assignee: null,
    targets: [{ membershipId: 'private-U4' }],
  });
  ctx.people.get('U2')!.name = p.name;
  p.execute = ['COMPLIANCE_FIX'];
  expect(result({}, ctx).card.assignee).toBeNull();
  ctx.people.get('U2')!.name = '王强';
  ctx.transcript = '不要让李明处理';
  expect(result({ assignee_ref: null }, ctx).card.assignee).toBeNull();
});
it.each([
  ['执行人是李明', 'U1'],
  ['李明明天换插头', 'U1'],
  ['这件事归李明管', 'U1'],
  ['整改执行人：我本人。', 'S1'],
  ['执行人是我', 'S1'],
  ['不是李明，改成王强', 'U2'],
])(
  'accepts the model assignment for %s without interpreting the transcript again',
  (transcript, ref) => {
    const ctx = context();
    ctx.transcript = transcript;
    expect(result({ assignee_ref: ref }, ctx).card).toMatchObject({
      assignee: { membershipId: 'private-' + ref },
    });
  },
);

it('only flags a supplied reference that fails identity or type checks', () => {
  const ctx = context();
  ctx.transcript = '冷柜由我负责。门锁也要修，找谁还没定。后门交给李明。';
  ctx.people.get('U1')!.execute = ['ACTION_PLAN'];
  const parsed = parseOutput(
    ctx,
    JSON.stringify({
      inspect_mode: null,
      cards: [
        { ...base, assignee_ref: 'S1' },
        { ...base, assignee_ref: null },
        { ...base, assignee_ref: 'U1' },
      ],
    }),
  );
  if (parsed.stream !== 'B') throw new Error();
  expect(parsed.cards[0].assignee?.membershipId).toBe('private-S1');
  expect(parsed.cards[1].assignee).toBeNull();
  for (const card of parsed.cards.slice(0, 2))
    expect(card).not.toHaveProperty('assigneeUnavailable');
  expect(parsed.cards[2]).toMatchObject({ assignee: null, assigneeUnavailable: true });
  expect(result({ assignee_ref: 'U55' }, ctx).card).toMatchObject({
    assignee: null,
    assigneeUnavailable: true,
  });
});

it('keeps explicit identity separate from eligibility and accepts a null when no one was extracted', () => {
  const ctx = context();
  ctx.people.get('S1')!.execute = [];
  expect(modelRequest(ctx).response_format.json_schema.schema.properties.cards).toMatchObject({
    items: { properties: { assignee_ref: { enum: expect.arrayContaining(['S1', null]) } } },
  });
  expect(result({ assignee_ref: 'S1' }, ctx).card).toMatchObject({
    assignee: null,
    assigneeUnavailable: true,
  });
  expect(result({ assignee_ref: null }, ctx).card).not.toHaveProperty('assigneeUnavailable');
});
