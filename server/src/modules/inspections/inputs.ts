import { ActionItemType, InspectionStatus, InspectMode, RiskLevel } from '@prisma/client';
import { z } from 'zod';
import { query, uuid } from '../organization/inputs';

const text = z.string().refine((value) => !!value.trim() && !/[\0\p{Surrogate}]/u.test(value));
const date = z.string().datetime({ offset: true }).pipe(z.coerce.date());
const unique = (ids: string[]) => new Set(ids).size === ids.length;
export const submission = z
  .object({
    client_msg_id: text,
    store_id: uuid,
    raw_text: text,
    image_urls: z.array(text).max(9).refine(unique).default([]),
    inspect_mode: z.nativeEnum(InspectMode).nullable(),
  })
  .strict();
export const filters = query
  .extend({
    store_id: uuid.optional(),
    from: date.optional(),
    to: date.optional(),
    category_id: uuid.optional(),
    tag_item_id: uuid.optional(),
    ai_status: z.nativeEnum(InspectionStatus).optional(),
  })
  .refine((row) => !row.from || !row.to || row.from <= row.to);
export const cardInput = z
  .object({
    category_id: uuid,
    tag_item_ids: z.array(uuid).min(1).refine(unique),
    free_keywords: z.array(text).transform((words) => [...new Set(words.map((w) => w.trim()))]),
    risk_level: z.nativeEnum(RiskLevel),
    summary: text,
    generate_action: z.boolean(),
    suggested_action_type: z.nativeEnum(ActionItemType).nullable(),
    assignee_membership_id: uuid.nullable().optional(),
    target_membership_ids: z.array(uuid).refine(unique),
    deadline_at: date.nullable(),
    evidence_image_urls: z.array(text).refine(unique),
  })
  .strict();
export const cardPatch = cardInput
  .partial()
  .extend({ card_status: z.literal('DISCARDED').optional() })
  .refine((row) => Object.keys(row).length > 0);
export type Submission = z.output<typeof submission>;
export type Filters = z.output<typeof filters>;
export type CardInput = z.output<typeof cardInput>;
export type CardPatch = z.output<typeof cardPatch>;

export const peopleQuery = z
  .object({ action_type: z.nativeEnum(ActionItemType).optional() })
  .strict();
import { confirmedInspection } from '../actions/confirmation-input';
export const confirmation = z.union([
  confirmedInspection,
  z.object({ decisions: z.tuple([]) }).strict(),
]);
