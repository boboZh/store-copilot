import { ActionItemStatus, ActionItemType, RiskLevel } from '@prisma/client';
import { z } from 'zod';
import { query, uuid } from '../organization/inputs';

const timestamp = z.string().datetime({ offset: true }).pipe(z.coerce.date());
export const actionQuery = query
  .extend({
    store_id: uuid.optional(),
    category_id: uuid.optional(),
    tag_item_id: uuid.optional(),
    from: timestamp.optional(),
    to: timestamp.optional(),
    view: z.enum(['MINE', 'ATTENTION', 'FOLLOWING']).default('MINE'),
    status: z.nativeEnum(ActionItemStatus).optional(),
    action_type: z.nativeEnum(ActionItemType).optional(),
  })
  .refine(({ from, to }) => !from || !to || from <= to);
export type ActionQuery = z.output<typeof actionQuery>;

export const progressInput = z
  .object({
    content_text: z
      .string()
      .trim()
      .min(1)
      .refine((value) => !/[\0\p{Surrogate}]/u.test(value)),
  })
  .strict();
const images = z.array(z.string().min(1)).max(9);
export const submitInput = progressInput.extend({
  image_urls: images.min(1),
});
export const logPosition = z.object({ id: uuid, createdAt: timestamp });
export const actionPosition = z.object({
  bucket: z.number().int().min(0).max(3),
  deadlineAt: timestamp.nullable(),
  id: uuid,
});

export const transferInput = progressInput.extend({
  assignee_user_id: uuid,
  version: z.string().regex(/^(0|[1-9][0-9]{0,18})$/),
});
export const deferInput = z
  .object({
    deadline_at: timestamp,
    reason: progressInput.shape.content_text.optional(),
    review_conclusion: progressInput.shape.content_text.optional(),
  })
  .strict();
export type TransferInput = z.output<typeof transferInput>;
export type DeferInput = z.output<typeof deferInput>;

export const completeInput = progressInput.extend({ image_urls: images });
export const prepInput = completeInput.extend({
  image_urls: completeInput.shape.image_urls.default([]),
});
const text = progressInput.shape.content_text;
export const planInput = z
  .object({
    client_msg_id: uuid,
    store_id: uuid,
    category_id: uuid,
    tag_item_ids: z.array(uuid).refine((ids) => ids.length === new Set(ids).size),
    free_keywords: z.array(text),
    title: text,
    description: text,
    risk_level: z.nativeEnum(RiskLevel),
    action_type: z.literal('ACTION_PLAN'),
    reviewer_user_id: uuid,
    assignee_user_id: uuid,
    deadline_at: timestamp,
    evidence_image_urls: images,
  })
  .strict();
export type PlanInput = z.output<typeof planInput>;
