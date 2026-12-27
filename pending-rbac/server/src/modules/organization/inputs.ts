import { BadRequestException } from '@nestjs/common';
import { Active, Role, Scope, StoreLifecycleStage } from '@prisma/client';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';

export const uuid = z
  .string()
  .uuid()
  .transform((id) => id.toLowerCase());
const text = z.string().trim().min(1);
const status = z.nativeEnum(Active);
export const regionInput = z
  .object({
    name: text,
    parent_id: uuid.nullable(),
    sort_order: z.number().int().min(0).max(2147483647),
    status,
  })
  .strict();
export const regionEditInput = regionInput.pick({ name: true, sort_order: true, status: true });
export const storeInput = z
  .object({
    name: text,
    store_code: text,
    region_id: uuid,
    lifecycle_stage: z.nativeEnum(StoreLifecycleStage),
    status,
  })
  .strict();
export const roleInput = z
  .object({ user_id: uuid, store_id: uuid, role_code: z.nativeEnum(Role), status })
  .strict();
export const scopeInput = z
  .object({ user_id: uuid, scope_type: z.nativeEnum(Scope), scope_id: uuid })
  .strict();

export function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw new BadRequestException('参数无效或含未允许的字段');
  return result.data;
}

export function patch<T extends z.AnyZodObject>(schema: T, data: unknown): Partial<z.output<T>> {
  const result = parse(schema.partial(), data);
  if (!Object.keys(result).length) throw new BadRequestException('请至少提供一个变更字段');
  return result;
}

export const query = z
  .object({
    cursor: z
      .string()
      .min(1)
      .max(2048)
      .regex(/^[\w-]+$/)
      .optional(),
    limit: z
      .string()
      .regex(/^[1-9]\d*$/)
      .transform(Number)
      .pipe(z.number().int().max(100))
      .default('20'),
  })
  .strict();
export const memberQuery = query.extend({ keyword: text.optional() });

export function encodeCursor(resource: string, value: unknown) {
  return Buffer.from(JSON.stringify([requestContext.requireTenant(), resource, value])).toString(
    'base64url',
  );
}

export function decodeCursor(resource: string, cursor: string): unknown {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (
      Array.isArray(parsed) &&
      parsed[0] === requestContext.requireTenant() &&
      parsed[1] === resource
    )
      return parsed[2];
  } catch {
    /* Invalid cursor. */
  }
  throw new BadRequestException('分页游标无效');
}

export function pagination(resource: string, input: unknown) {
  const { cursor, limit } = parse(query, input);
  const after = cursor ? parse(uuid, decodeCursor(resource, cursor)) : undefined;
  return {
    args: {
      where: after ? { id: { gt: after } } : {},
      orderBy: { id: 'asc' as const },
      take: limit + 1,
    },
    page<T extends { id: string }, R>(rows: T[], map: (row: T) => R) {
      return {
        items: rows.slice(0, limit).map(map),
        next_cursor: rows.length > limit ? encodeCursor(resource, rows[limit - 1].id) : null,
      };
    },
  };
}
