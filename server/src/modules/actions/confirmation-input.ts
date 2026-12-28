import { z } from 'zod';
import { RiskLevel } from '@prisma/client';
import { uuid } from '../organization/inputs';

const text = z.string().refine((s) => !!s.trim() && !/[\0\p{Surrogate}]/u.test(s));
const unique = (ids: string[]) => new Set(ids).size === ids.length;
const deadline_at = z.string().datetime({ offset: true }).pipe(z.coerce.date());
const pair = { assignee_membership_id: uuid, reviewer_membership_id: uuid };
export const memoPayload = z
  .object({
    ...pair,
    title: text.optional(),
    description: text.optional(),
    deadline_at,
    evidence_image_urls: z.array(text).refine(unique),
  })
  .strict();
const decision = z.object({ ...pair, card_id: uuid }).strict();
export const decisions = z.array(decision).refine((rows) => unique(rows.map((row) => row.card_id)));
const inspectionPayload = z
  .object({ decisions: decisions.refine((rows) => rows.length > 0) })
  .strict();
const planPayload = z
  .object({
    ...pair,
    client_msg_id: uuid,
    store_id: uuid,
    category_id: uuid,
    tag_item_ids: z.array(uuid).refine(unique),
    free_keywords: z.array(text),
    title: text,
    description: text,
    risk_level: z.nativeEnum(RiskLevel),
    action_type: z.literal('ACTION_PLAN'),
    deadline_at,
    evidence_image_urls: z.array(text).max(9),
  })
  .strict();
const sopBase = z
  .object({ title: text.transform((s) => s.trim()), description: text.transform((s) => s.trim()) })
  .strict();
export const sopPayload = z.union([
  sopBase.extend({ biz_type: z.enum(['MEMO_CARD', 'ACTION_ITEM']), biz_id: uuid }),
  sopBase.extend({ tag_item_id: uuid, version: z.string().regex(/^[a-f0-9]{64}$/) }),
]);

export const previewInput = z
  .discriminatedUnion('operation', [
    z
      .object({ operation: z.literal('memo.convert'), source_id: uuid, payload: memoPayload })
      .strict(),
    z
      .object({
        operation: z.literal('inspection.confirm'),
        source_id: uuid,
        payload: inspectionPayload,
      })
      .strict(),
    z
      .object({
        operation: z.literal('action.plan.create'),
        source_id: z.null(),
        payload: planPayload,
      })
      .strict(),
    z
      .object({
        operation: z.literal('sop.promote'),
        source_id: uuid.nullable(),
        payload: sopPayload,
      })
      .strict(),
  ])
  .refine(
    (row) =>
      row.operation !== 'sop.promote' ||
      row.source_id === ('biz_id' in row.payload ? row.payload.biz_id : null),
  );
export type PreviewInput = z.output<typeof previewInput>;
export type Creation = PreviewInput['operation'];
export const confirmedMemo = memoPayload.extend({ confirmation_id: uuid });
export const confirmedPlan = planPayload.extend({ confirmation_id: uuid });
export const confirmedInspection = inspectionPayload.extend({ confirmation_id: uuid });
