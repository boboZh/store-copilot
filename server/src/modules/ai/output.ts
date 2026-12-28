import { ActionItemType, InspectMode, RiskLevel } from '@prisma/client';
import { z } from 'zod';
import { resolveTags } from '../tags/tag-relations.service';
import type { AiContext, Person } from './ai-context';
import { messages } from './prompt';

const text = z
  .string()
  .trim()
  .min(1)
  .refine((value) => !value.includes('\u0000') && !/\p{Surrogate}/u.test(value));
const unique = z.array(text).refine((items) => new Set(items).size === items.length);
const memo = z
  .object({
    category: text,
    tags: z
      .array(text)
      .nonempty()
      .refine((tags) => new Set(tags).size === tags.length),
    risk_level: z.nativeEnum(RiskLevel),
    summary: text,
    free_keywords: unique,
  })
  .strict();

const inspection = memo
  .extend({
    generate_action: z.boolean(),
    suggested_action_type: z.nativeEnum(ActionItemType).nullable(),
    assignee_ref: z.string().nullable(),
    target_refs: z.array(z.string()),
    deadline_at: text.nullable(),
    execution_due_at: text.nullable(),
  })
  .refine((card) => {
    if (!card.generate_action)
      return (
        card.suggested_action_type === null &&
        card.assignee_ref === null &&
        card.deadline_at === null &&
        card.execution_due_at === null
      );
    return (
      card.suggested_action_type !== null &&
      (card.execution_due_at === null || card.suggested_action_type === 'ACTION_PLAN')
    );
  });

const memoResult = z.object({ cards: z.array(memo) }).strict();
const inspectionResult = z
  .object({ cards: z.array(inspection), inspect_mode: z.nativeEnum(InspectMode).nullable() })
  .strict();

function objectSchema(properties: Record<string, unknown>) {
  return {
    type: 'object',
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}

// Constrain the provider to the actual dictionary and roster. A non-conforming provider's
// unknown names still go through the business fallbacks, never directly into foreign keys.
export function modelRequest(ctx: AiContext) {
  const isInspection = ctx.stream === 'B';
  const strings = { type: 'array', items: { type: 'string' } };
  const nullable = { type: ['string', 'null'] };
  // Match only identities already shown to the model. The server alone decides
  // whether that member can execute this card's particular action type.
  const references = [...ctx.people.keys()];
  const targets = [...ctx.people].filter(([, p]) => p.evaluate).map(([ref]) => ref);
  const base = {
    category: { type: 'string', enum: ctx.categories.map((c) => c.name) },
    tags: {
      type: 'array',
      items: {
        type: 'string',
        enum: [...new Set(ctx.categories.flatMap((c) => c.items.map((t) => t.name)))],
      },
    },
    risk_level: { type: 'string', enum: Object.values(RiskLevel) },
    summary: { type: 'string' },
    free_keywords: strings,
  } satisfies Record<keyof z.infer<typeof memo>, unknown>;
  const full = {
    ...base,
    generate_action: { type: 'boolean' },
    suggested_action_type: { ...nullable, enum: [...Object.values(ActionItemType), null] },
    assignee_ref: { ...nullable, enum: [...references, null] },
    target_refs: {
      type: 'array',
      items: { type: 'string', ...(targets.length ? { enum: targets } : {}) },
      ...(!targets.length && { maxItems: 0 }),
    },
    deadline_at: nullable,
    execution_due_at: nullable,
  } satisfies Record<keyof z.infer<typeof inspection>, unknown>;
  const schema = objectSchema({
    cards: { type: 'array', items: objectSchema(isInspection ? full : base) },
    ...(isInspection
      ? { inspect_mode: { ...nullable, enum: [...Object.values(InspectMode), null] } }
      : {}),
  });
  return {
    messages: messages(ctx),
    response_format: { type: 'json_schema', json_schema: { name: 'retail', strict: true, schema } },
  } as const;
}

function deadline(value: string | null, referenceTime: string) {
  if (value === null) return null;
  const input = value === '今天下班前' ? referenceTime.slice(0, 10) + '下班前' : value;
  const match = /^(\d{4}-\d{2}-\d{2})(下班前|T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\+08:00)?$/.exec(
    input,
  );
  if (!match) throw new Error('时间格式无效');
  const [, date, suffix] = match;
  const day = new Date(date + 'T00:00:00Z');
  if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== date)
    throw new Error('日期无效');
  if (!suffix) return date + 'T23:59:59+08:00';
  if (suffix === '下班前') return date + 'T21:00:00+08:00';
  return input;
}

function mapCard(ctx: AiContext, card: z.infer<typeof memo>) {
  const code = ctx.categories.find((c) => c.name === card.category)?.code ?? 'OTHER';
  const resolved = resolveTags(ctx.categories, code, card.tags, card.free_keywords);
  const category = ctx.categories.find((c) => c.id === resolved.categoryId)!;
  if (
    !resolved.freeKeywords.length &&
    category.items.some((t) => t.is_default_other && resolved.tagItemIds.includes(t.id))
  )
    throw new Error('兜底标签缺少自由词');
  const tags = resolved.tagItemIds.map((id) => category.items.find((t) => t.id === id)!.name);
  return {
    categoryId: category.id,
    category: category.name,
    tagItemIds: resolved.tagItemIds,
    tags,
    freeKeywords: resolved.freeKeywords,
    riskLevel: card.risk_level,
    summary: card.summary,
  };
}

function identity(person: Person) {
  return { membershipId: person.membershipId, name: person.name };
}

// The model resolves intent per card. A missing reference allows the usual
// defaults. A supplied reference that fails identity or duty checks must not.
function resolveAssignee(ctx: AiContext, card: z.infer<typeof inspection>) {
  const { assignee_ref: ref, suggested_action_type: type } = card;
  if (ref === null) return { assignee: null };
  const person = ctx.people.get(ref);
  if (!person || !type || !person.execute.includes(type))
    return { assignee: null, assigneeUnavailable: true };

  // The submitter has a dedicated identity, independent of duplicate display names.
  if (
    ref !== 'S1' &&
    [...ctx.people.values()].some(
      (other) => other.membershipId !== person.membershipId && other.name === person.name,
    )
  )
    return { assignee: null, assigneeUnavailable: true };
  return { assignee: identity(person) };
}

function mapInspection(ctx: AiContext, card: z.infer<typeof inspection>) {
  const targets = new Map<string, ReturnType<typeof identity>>();
  for (const ref of card.target_refs) {
    const person = ctx.people.get(ref);
    if (person?.evaluate) targets.set(person.membershipId, identity(person));
  }
  return {
    ...mapCard(ctx, card),
    generateAction: card.generate_action,
    suggestedActionType: card.suggested_action_type,
    ...resolveAssignee(ctx, card),
    targets: [...targets.values()],
    deadlineAt: deadline(card.deadline_at, ctx.referenceTime),
    executionDueAt: deadline(card.execution_due_at, ctx.referenceTime),
  };
}

export function parseOutput(ctx: AiContext, raw: string) {
  try {
    const data: unknown = JSON.parse(raw);
    if (ctx.stream === 'A') {
      const result = memoResult.parse(data);
      return { stream: 'A' as const, cards: result.cards.map((card) => mapCard(ctx, card)) };
    }
    const result = inspectionResult.parse(data);
    return {
      stream: 'B' as const,
      inspectMode: ctx.inspectMode ?? result.inspect_mode ?? 'REMOTE',
      cards: result.cards.map((card) => mapInspection(ctx, card)),
    };
  } catch {
    throw new Error('AI 结构化结果无效');
  }
}
