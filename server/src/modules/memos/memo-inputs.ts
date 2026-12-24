import { RiskLevel } from '@prisma/client';
import { z } from 'zod';
import { query, uuid } from '../organization/inputs';

// Preserve the submitted text and idempotency key verbatim for replay checks.
const text = z.string().refine((value) => !!value.trim() && !/[\0\p{Surrogate}]/u.test(value));
export const submission = z
  .object({
    client_msg_id: text,
    store_id: uuid,
    content_text: text,
    image_urls: z.array(text).max(9).default([]),
    handover_target_user_id: uuid.nullable().default(null),
  })
  .strict();

const timestamp = z.string().datetime({ offset: true }).pipe(z.coerce.date());
export const memoQuery = query
  .extend({
    store_id: uuid.optional(),
    category_id: uuid.optional(),
    tag_item_id: uuid.optional(),
    from: timestamp.optional(),
    to: timestamp.optional(),
  })
  .refine(({ from, to }) => !from || !to || from <= to);

export const manualCard = z
  .object({
    category_id: uuid,
    tag_item_ids: z
      .array(uuid)
      .min(1)
      .refine((ids) => new Set(ids).size === ids.length),
    free_keywords: z.array(text).transform((words) => [...new Set(words.map((w) => w.trim()))]),
    summary: text,
    risk_level: z.nativeEnum(RiskLevel),
  })
  .strict();

export type Submission = z.infer<typeof submission>;
export type MemoQuery = z.infer<typeof memoQuery>;
export type ManualCard = z.infer<typeof manualCard>;

export const memoAction = z
  .object({
    title: text.optional(),
    description: text.optional(),
    assignee_user_id: uuid,
    deadline_at: timestamp,
    evidence_image_urls: z.array(text).refine((keys) => new Set(keys).size === keys.length),
  })
  .strict();
export type MemoActionInput = z.infer<typeof memoAction>;
