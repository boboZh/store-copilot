import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import { iamId } from '../../infra/base-platform/wire';

const name = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^\0]+$/);
const status = z.enum(['ACTIVE', 'DISABLED']);
function unique(item: z.ZodString) {
  return z
    .array(item)
    .refine((items) => new Set(items).size === items.length)
    .transform((items) => items.sort());
}
const permissions = unique(z.string().min(1));
export const roleInput = z.object({ name, permissions }).strict();
export const filterInput = z
  .object({ kind: z.enum(['ADMIN', 'PRESET', 'CUSTOM']).optional(), status: status.optional() })
  .strict();
export const patchInput = z
  .object({ name: name.optional(), status: status.optional() })
  .strict()
  .refine((p) => p.name !== undefined || p.status !== undefined);
export const permissionInput = z.object({ permissions }).strict();
export const delegationInput = z
  .object({
    assignable_role_ids: unique(iamId),
    manageable_role_ids: unique(iamId),
    grantable_permissions: permissions,
  })
  .strict();
export function validated<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new BadRequestException('角色参数不符合要求');
  return result.data;
}
