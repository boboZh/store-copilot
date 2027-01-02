import {
  Controller,
  Get,
  Header,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { NotificationLog, Prisma } from '@prisma/client';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { RequireOperation } from '../permissions/operation.guard';
import { changed, denied } from '../permissions/authorization-errors';
import { eligible } from './access';
import { digest } from '../actions/confirmations';

import { decodeCursor, encodeCursor, parse, query, uuid } from '../organization/inputs';
import { AuthorizationService } from '../permissions/store-access.service';

const filters = query.extend({ is_read: z.enum(['true', 'false']).optional() });
const position = z.object({ id: uuid, createdAt: z.string().datetime().pipe(z.coerce.date()) });
type Position = z.infer<typeof position>;
function before(cursor?: Position): Prisma.NotificationLogWhereInput {
  if (!cursor) return {};
  return {
    OR: [
      { createdAt: { lt: cursor.createdAt } },
      { createdAt: cursor.createdAt, id: { lt: cursor.id } },
    ],
  };
}
function inbox() {
  return {
    membershipId: requestContext.requireSubject().membershipId,
    accountId: requestContext.requireSubject().accountId,
    channel: 'IN_APP',
    sendStatus: 'SENT',
  } as const;
}
function present(row: NotificationLog, memoId: string | null) {
  return {
    id: row.id,
    title: row.title,
    scene: row.scene,
    created_at: row.createdAt,
    is_read: row.isRead,
    biz_type: row.bizType,
    biz_id: row.bizId,
    memo_id: memoId,
  };
}

@ApiBearerAuth()
@Controller('notifications')
export class NotificationsController {
  constructor(
    private readonly db: PrismaService,
    private readonly access: AuthorizationService,
  ) {}

  // Resolve polymorphic references in batches, using the same snapshot as the inbox.
  private async visibility(
    tx: import('../../infra/prisma/prisma.service').Models,
    markTargets?: Set<string>,
  ) {
    const actor = requestContext.requireSubject();
    await this.access.scope(tx, actor, 'notification.read');
    const grant = actor.grantId;
    if (!grant) denied();
    return async (rows: NotificationLog[]) => {
      const visible = await eligible(tx, rows, new Date(), grant, 'IN_APP', markTargets);
      return rows.flatMap((r) => (visible.has(r) ? [present(r, visible.get(r) ?? null)] : []));
    };
  }

  @RequireOperation('notification.read')
  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Query() input: unknown) {
    const { cursor, limit, is_read } = parse(filters, input);
    const resource =
      'notifications:' +
      digest([inbox(), requestContext.requireSubject().grantId, is_read ?? 'all']);
    const start = cursor ? parse(position, decodeCursor(resource, cursor)) : undefined;
    return this.db.$transaction(
      async (tx) => {
        const visible = await this.visibility(tx);
        const items: ReturnType<typeof present>[] = [];
        let unread_count = 0;
        let after: Position | undefined;
        // Once the page is full, only unread rows can affect the result.
        for (;;) {
          const rows: NotificationLog[] = await this.db.notificationLog.findMany({
            where: {
              ...inbox(),
              AND: [
                before(after),
                items.length > limit || is_read === 'false'
                  ? { isRead: false }
                  : start
                    ? { OR: [{ isRead: false }, before(start)] }
                    : {},
              ],
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: 200,
          });
          for (const item of await visible(rows)) {
            if (!item.is_read) unread_count++;
            if (
              items.length > limit ||
              (is_read !== undefined && item.is_read !== (is_read === 'true'))
            )
              continue;
            if (
              start &&
              (item.created_at > start.createdAt ||
                (+item.created_at === +start.createdAt && item.id >= start.id))
            )
              continue;
            items.push(item);
          }
          if (rows.length < 200) break;
          after = rows[rows.length - 1];
        }
        const more = items.length > limit;
        if (more) items.pop();
        const last = items.at(-1);
        return {
          items,
          unread_count,
          next_cursor:
            more && last
              ? encodeCursor(resource, { id: last.id, createdAt: last.created_at })
              : null,
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  @RequireOperation('notification.mark')
  @Post(':id/read')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async read(@Param('id') value: string) {
    const id = parse(uuid, value);
    const targets = new Set<string>();
    if (requestContext.requireSubject().platform)
      await this.db.$transaction(async (tx) => {
        const row = await tx.notificationLog.findFirstOrThrow({ where: { ...inbox(), id } });
        if (!(await (await this.visibility(tx, targets))([row])).length)
          throw new NotFoundException('消息不可用');
      });
    await requestContext
      .requireSubject()
      .platform?.write('notification.mark', [...targets], ['notification.read']);
    const mark = () =>
      this.db.$transaction(
        async (tx) => {
          const actor = requestContext.requireSubject();
          await this.db.lockTenantAuthz('share');
          if (
            (await this.db.lockRoleSession(actor.clientId, actor.sessionRef)) !== actor.membershipId
          )
            changed('SESSION_CHANGED');
          await this.db.lockProfiles([actor.membershipId]);
          await this.access.scope(tx, actor, 'notification.mark');
          const where = { ...inbox(), id };
          const row = await this.db.notificationLog.findFirst({ where });
          if (!row) throw new NotFoundException('消息不可用');
          const visible = await this.visibility(tx);
          if (!(await visible([row])).length) throw new NotFoundException('消息不可用');
          if (!row.isRead)
            await this.db.notificationLog.updateMany({ where, data: { isRead: true } });
          return { id };
        },
        { isolationLevel: 'RepeatableRead' },
      );
    try {
      return await mark();
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034')
        return mark();
      throw error;
    }
  }
}
