import { uuid } from '../organization/inputs';
import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';

export const business = z.enum(['MEMO', 'INSPECTION', 'ACTION']);
export type Business = z.infer<typeof business>;
export const bytes = z
  .number()
  .int()
  .min(1)
  .max(5 * 1024 * 1024);
export const upload = z
  .object({
    biz_type: business,
    content_type: z.string().regex(/^image\/[a-z0-9][a-z0-9.+-]*$/),
    size_bytes: bytes,
  })
  .strict();
export type Upload = z.infer<typeof upload>;
const operations = z.enum([
  'memo.create',
  'inspection.create',
  'memo.convert',
  'action.plan.create',
  'action.rectify.execute',
  'action.prep.execute',
  'action.prep.complete',
  'action.plan.review',
]);
export const ticket = upload
  .extend({
    store_id: uuid,
    operation: operations,
    resource_id: uuid.nullable(),
  })
  .superRefine((value, ctx) => {
    const op = value.operation;
    const biz =
      op === 'memo.create' ? 'MEMO' : op === 'inspection.create' ? 'INSPECTION' : 'ACTION';
    const existing = biz === 'ACTION' && op !== 'action.plan.create';
    if (value.biz_type !== biz || existing !== !!value.resource_id)
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: '图片用途与业务资源不匹配' });
  });
export type Ticket = z.infer<typeof ticket>;

export function createKey(type: Business) {
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' })
    .format(new Date())
    .replaceAll('-', '');
  return [requestContext.requireTenant(), type, date, randomUUID()].join('/');
}

export function imageId(type: Business, key: string) {
  if (typeof key !== 'string') throw new BadRequestException('图片对象路径无效');
  const [tenant, biz, date, id, ...rest] = key.split('/');
  if (
    tenant !== requestContext.requireTenant() ||
    biz !== type ||
    rest.length ||
    !/^\d{8}$/.test(date) ||
    !z.string().uuid().safeParse(id).success ||
    date !==
      new Date(Date.UTC(+date.slice(0, 4), +date.slice(4, 6) - 1, +date.slice(6)))
        .toISOString()
        .slice(0, 10)
        .replaceAll('-', '')
  )
    throw new BadRequestException('图片对象路径无效');
  return id;
}
