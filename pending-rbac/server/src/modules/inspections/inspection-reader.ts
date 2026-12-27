import { ForbiddenException, Injectable } from '@nestjs/common';
import { InspectionCard, InspectionSession } from '@prisma/client';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { RedisService } from '../../infra/redis/redis.service';
import { decodeCursor, encodeCursor, parse, uuid } from '../organization/inputs';
import { OssService } from '../files/oss.service';
import { presentTags, readHistoricalTags } from '../tags/tag-history';
import { TagRelationsService } from '../tags/tag-relations.service';
import { InspectionAccess } from './inspection-access';
import { Filters } from './inputs';

const position = z.object({ id: uuid, createdAt: z.string().datetime().pipe(z.coerce.date()) });
type Card = InspectionCard & { targets: { userId: string; userNameSnapshot: string }[] };
type Row = InspectionSession & { cards: Card[] };
const include = {
  targets: {
    select: { userId: true, userNameSnapshot: true },
    orderBy: { userId: 'asc' as const },
  },
};
const key = (id: string) => 'inspect_status:' + id;
type Stamp = { revision: string; status: InspectionSession['aiStatus'] };

@Injectable()
export class InspectionReader {
  constructor(
    private readonly db: PrismaService,
    private readonly redis: RedisService,
    private readonly access: InspectionAccess,
    private readonly tags: TagRelationsService,
    private readonly oss: OssService,
  ) {}

  private async present(cards: Card[]) {
    const tags = await readHistoricalTags(
      this.db,
      'INSPECTION_CARD',
      cards.map((c) => c.id),
    );
    return cards.map((c) => ({
      id: c.id,
      category_id: c.categoryId,
      ...presentTags(tags.get(c.id)),
      free_keywords: c.freeKeywords,
      risk_level: c.riskLevel,
      summary: c.summary,
      generate_action: c.generateAction,
      suggested_action_type: c.suggestedActionType,
      assignee_user_id: c.assigneeUserId,
      assignee_name_snapshot: c.assigneeNameSnapshot,
      target_user_ids: c.targets.map((t) => t.userId),
      target_people: c.targets.map((t) => ({ user_id: t.userId, name: t.userNameSnapshot })),
      deadline_at: c.deadlineAt,
      evidence_image_urls: c.evidenceImageUrls,
      card_status: c.cardStatus,
      action_item_id: c.actionItemId,
      extracted_entities: c.extractedEntities,
    }));
  }
  async card(sessionId: string, id: string) {
    const card = await this.db.inspectionCard.findFirstOrThrow({
      where: { sessionId, id },
      include,
    });
    return (await this.present([card]))[0];
  }
  private async render(rows: Row[], thumbnail: boolean) {
    const cards = await this.present(rows.flatMap((row) => row.cards));
    const byId = new Map(cards.map((c) => [c.id, c]));
    return Promise.all(
      rows.map(async (row) => ({
        id: row.id,
        store_id: row.storeId,
        created_at: row.createdAt,
        inspect_mode: row.inspectMode,
        raw_text: row.rawText,
        supervisor_name_snapshot: row.supervisorNameSnapshot,
        confirmed_at: row.confirmedAt,
        ai_status: row.aiStatus,
        ai_batch_started_at: row.aiBatchStartedAt,
        images: await Promise.all(
          z
            .array(z.string())
            .parse(row.imageUrls)
            .map((k) => this.oss.read('INSPECTION', k, thumbnail)),
        ),
        cards: row.cards.map((c) => byId.get(c.id)!),
      })),
    );
  }

  private remember(row: Pick<InspectionSession, 'id' | 'revision' | 'aiStatus'>) {
    return this.redis
      .setJson(key(row.id), { revision: String(row.revision), status: row.aiStatus }, 5)
      .catch(() => undefined);
  }
  async detail(id: string) {
    // Never cache raw text, signed URLs, membership or edit permissions.
    const cached = await this.redis.getJson<Stamp>(key(id)).catch(() => null);
    const result = await this.db.$transaction(
      async () => {
        const row = await this.access.owned(id);
        const unchanged =
          cached?.revision === String(row.revision) && cached.status === row.aiStatus;
        const processing = unchanged && cached.status === 'PROCESSING';
        const cards = processing
          ? []
          : await this.db.inspectionCard.findMany({
              where: { sessionId: id },
              include,
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            });
        return { row, unchanged, item: (await this.render([{ ...row, cards }], false))[0] };
      },
      { isolationLevel: 'RepeatableRead' },
    );
    if (!result.unchanged) await this.remember(result.row);
    return result.item;
  }
  async summary() {
    // The previous latest ID is only a hint. Recheck ownership and query for newer rows
    // so incoming handovers or completed confirmations cannot leave a stale red dot.
    const supervisorUserId = requestContext.requireUser();
    const hintKey = 'inspect_latest:' + supervisorUserId;
    const id = await this.redis.get(hintKey).catch(() => null);
    const cached =
      id && uuid.safeParse(id).success
        ? await this.redis.getJson<Stamp>(key(id)).catch(() => null)
        : null;
    const result = await this.db.$transaction(
      async () => {
        const { allowed, supervised } = await this.access.storePermissions();
        const select = { id: true, revision: true, aiStatus: true, createdAt: true };
        const where = {
          supervisorUserId,
          storeId: { in: [...allowed] },
          aiStatus: 'PENDING_CONFIRM' as const,
        };
        if (allowed.size > supervised.size) {
          // Count and select the newest authorized receipt in one query, without
          // materializing the director's entire transfer history.
          const [first] = await this.db.reportPageIds({
            type: 'INSPECTION_CARD',
            stores: [...allowed],
            supervised: [...supervised],
            status: where.aiStatus,
            count: true,
            take: 1,
          });
          if (!first) return { count: 0, latest: null };
          const latest = await this.db.inspectionSession.findFirstOrThrow({
            where: { ...where, id: first.id },
            select,
          });
          return { count: first.total!, latest };
        }
        const count = await this.db.inspectionSession.count({ where });
        if (!count) return { count, latest: null };
        const prior =
          cached?.status === 'PENDING_CONFIRM' && id
            ? await this.db.inspectionSession.findFirst({ where: { ...where, id }, select })
            : null;
        const valid = prior && String(prior.revision) === cached?.revision ? prior : null;
        if (count === 1 && valid) return { count, latest: valid };
        const latest = await this.db.inspectionSession.findFirst({
          where: { ...where, createdAt: valid ? { gte: valid.createdAt } : undefined },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select,
        });
        return { count, latest };
      },
      { isolationLevel: 'RepeatableRead' },
    );
    if (result.latest)
      await Promise.all([
        this.remember(result.latest),
        this.redis.set(hintKey, result.latest.id, 5).catch(() => undefined),
      ]);
    return { count: result.count, latest_id: result.latest?.id ?? null };
  }

  list(input: Filters) {
    return this.db.$transaction(
      async () => {
        const { allowed, supervised } = await this.access.storePermissions();
        if (input.store_id && !allowed.has(input.store_id))
          throw new ForbiddenException('无本店巡查权限');
        const stores = input.store_id ? [input.store_id] : [...allowed];
        const cardWhere = { categoryId: input.category_id };
        const after = input.cursor
          ? parse(position, decodeCursor('inspections', input.cursor))
          : undefined;
        const take = input.limit + 1;
        const page =
          input.tag_item_id || stores.some((store) => !supervised.has(store))
            ? await this.db.reportPageIds({
                type: 'INSPECTION_CARD',
                stores,
                supervised: [...supervised],
                tagItemId: input.tag_item_id,
                categoryId: input.category_id,
                status: input.ai_status,
                from: input.from,
                to: input.to,
                after,
                take,
              })
            : undefined;
        if (page && !page.length) return { items: [], next_cursor: null };
        const rows: Row[] = await this.db.inspectionSession.findMany({
          where: {
            id: page ? { in: page.map((row) => row.id) } : undefined,
            storeId: { in: stores },
            supervisorUserId: requestContext.requireUser(),
            aiStatus: input.ai_status,
            createdAt: { gte: input.from, lte: input.to },
            cards: input.category_id ? { some: cardWhere } : undefined,
            OR: after
              ? [
                  { createdAt: { lt: after.createdAt } },
                  { createdAt: after.createdAt, id: { lt: after.id } },
                ]
              : undefined,
          },
          include: {
            cards: { where: cardWhere, include, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take,
        });
        if (input.tag_item_id) {
          const matched = new Set(
            await this.tags.filter(
              'INSPECTION_CARD',
              input.tag_item_id,
              rows.flatMap((r) => r.cards.map((c) => c.id)),
            ),
          );
          for (const row of rows) row.cards = row.cards.filter((c) => matched.has(c.id));
        }
        const last = rows[input.limit - 1];
        return {
          items: await this.render(rows.slice(0, input.limit), true),
          next_cursor:
            rows.length > input.limit
              ? encodeCursor('inspections', { id: last.id, createdAt: last.createdAt })
              : null,
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }
}
