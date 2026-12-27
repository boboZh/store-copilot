import { ConflictException } from '@nestjs/common';
import { ActionItemStatus } from '@prisma/client';
import { z } from 'zod';
import { uuid } from '../organization/inputs';

export const openStatuses: ActionItemStatus[] = ['TODO', 'IN_PROGRESS_OR_VERIFY'];
const kind = z.enum(['ASSIGNEE', 'REVIEWER', 'PENDING_INSPECTION']);
const version = z.string().min(1);
export const previewQuery = z.object({ source_user_id: uuid, store_id: uuid, kind }).strict();
export const submission = z
  .object({
    version,
    kind,
    target_user_id: uuid,
    ids: z
      .array(uuid)
      .nonempty()
      .refine((ids) => new Set(ids).size === ids.length),
  })
  .strict();
export const handoverQuery = z.object({ storeId: uuid, source: uuid, kind }).strict();
export const handoverBody = handoverQuery.extend({ target: uuid, version });
export const memberQuery = z
  .object({
    storeId: uuid.optional(),
    keyword: z.string().trim().min(1).optional(),
    pendingOnly: z.enum(['true', 'false']).optional(),
  })
  .strict();

export type Scope = z.output<typeof handoverQuery>;
export type Kind = Scope['kind'];
export type MemberQuery = z.output<typeof memberQuery>;
export type Person = { userId: string; name: string };

export function stale(): never {
  throw new ConflictException('交接范围或版本已变化，请重新预览');
}
