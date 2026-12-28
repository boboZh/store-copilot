import { BadRequestException } from '@nestjs/common';
import { Active, StoreLifecycleStage } from '@prisma/client';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { requestContext } from '../../common/context/request-context';
import { iamId as uuid } from '../../infra/base-platform/wire';
export { uuid };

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
const scope = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('TENANT') }).strict(),
  z.object({ kind: z.literal('REGION'), region_id: uuid }).strict(),
  z.object({ kind: z.literal('STORE'), store_id: uuid }).strict(),
]);
export type Scope = z.infer<typeof scope>;
function scopes(min: number) {
  return z
    .array(scope)
    .min(min)
    .refine((rows) => new Set(rows.map((row) => JSON.stringify(row))).size === rows.length)
    .transform((rows) => rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
}
export const grantUpdate = z
  .object({ use_scopes: scopes(1), assign_scopes: scopes(0).optional() })
  .strict();
export const grantCreate = grantUpdate.extend({ membership_id: uuid, role_id: uuid });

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

export const grantQuery = query.extend({
  membership_id: uuid.optional(),
  role_id: uuid.optional(),
  store_id: uuid.optional(),
  region_id: uuid.optional(),
});
function cursorContext(resource: string) {
  const { tenantId, membershipId, sessionRef, contextVersion } = requestContext.requireSubject();
  return createHash('sha256')
    .update(
      JSON.stringify([tenantId, membershipId, sessionRef, contextVersion.toString(), resource]),
    )
    .digest('base64url');
}

export function encodeCursor(resource: string, value: unknown) {
  return Buffer.from(JSON.stringify([cursorContext(resource), value])).toString('base64url');
}

export function decodeCursor(resource: string, cursor: string): unknown {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (Array.isArray(parsed) && parsed.length === 2 && parsed[0] === cursorContext(resource))
      return parsed[1];
  } catch {
    /* Invalid cursor. */
  }
  throw new BadRequestException('分页游标无效');
}

export function pagination(resource: string, input: unknown) {
  const { cursor, limit } = parse(query, input);
  resource += ':' + limit;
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
