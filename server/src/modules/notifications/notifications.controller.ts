import {
  Controller,
  Get,
  Header,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { NotificationLog, Prisma } from '@prisma/client';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { IamGuard } from '../auth/me.controller';
import { decodeCursor, encodeCursor, parse, query, uuid } from '../organization/inputs';
import { StoreAccessService } from '../permissions/store-access.service';
import { covered } from '../sop/scope';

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
  return { userId: requestContext.requireUser(), channel: 'IN_APP', sendStatus: 'SENT' } as const;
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
@UseGuards(IamGuard)
export class NotificationsController {
  constructor(
    private readonly db: PrismaService,
    private readonly access: StoreAccessService,
  ) {}

  // Resolve polymorphic references in batches, using the same snapshot as the inbox.
  private async visibility() {
    const { stores, supervised } = await this.access.current();
    const { where } = await this.access.memoScope();
    const user = requestContext.requireUser();
    return async (rows: NotificationLog[]) => {
      const ids = (type: NotificationLog['bizType']) =>
        rows.filter((r) => r.bizType === type).map((r) => r.bizId);
      const actions = ids('ACTION_ITEM');
      const cards = ids('MEMO_CARD');
      const visible = new Set<string>();
      const memos = new Map<string, string>();
      if (actions.length) {
        const tasks = await this.db.actionItem.findMany({
          where: {
            id: { in: actions },
            storeId: { in: [...stores.keys()] },
            OR: [{ creatorUserId: user }, { assigneeUserId: user }, { reviewerUserId: user }],
          },
          select: { id: true, sopSnapshot: true, storeId: true },
        });
        for (const task of tasks)
          if (task.sopSnapshot == null || covered(task, supervised)) visible.add(task.id);
      }
      if (cards.length) {
        const items = await this.db.memoCard.findMany({
          where: { ...where, id: { in: cards } },
          select: { id: true, memoId: true },
        });
        for (const item of items) memos.set(item.id, item.memoId);
      }
      return rows.flatMap((row) => {
        if (row.bizType === 'ACTION_ITEM' && visible.has(row.bizId)) return [present(row, null)];
        const memoId = row.bizType === 'MEMO_CARD' && memos.get(row.bizId);
        return memoId ? [present(row, memoId)] : [];
      });
    };
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Query() input: unknown) {
    const { cursor, limit, is_read } = parse(filters, input);
    const resource = 'notifications:' + requestContext.requireUser() + ':' + (is_read ?? 'all');
    const start = cursor ? parse(position, decodeCursor(resource, cursor)) : undefined;
    return this.db.$transaction(
      async () => {
        const visible = await this.visibility();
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

  @Post(':id/read')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async read(@Param('id') value: string) {
    const id = parse(uuid, value);
    const mark = () =>
      this.db.$transaction(
        async () => {
          const where = { ...inbox(), id };
          const row = await this.db.notificationLog.findFirst({ where });
          if (!row) throw new NotFoundException('消息不可用');
          const visible = await this.visibility();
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
