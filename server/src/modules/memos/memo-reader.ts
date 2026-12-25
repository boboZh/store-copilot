import { Injectable, NotFoundException } from '@nestjs/common';
import { MemoCard, Prisma, VoiceMemo } from '@prisma/client';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { OssService } from '../files/oss.service';
import { decodeCursor, encodeCursor, parse, uuid } from '../organization/inputs';
import { detailFields, unavailable } from '../sop/detail';
import { StoreAccessService } from '../permissions/store-access.service';
import { HistoricalTag, presentTags, readHistoricalTags } from '../tags/tag-history';
import { TagRelationsService } from '../tags/tag-relations.service';
import { pinned } from '../notifications/memo-alerts';
import { assignableStores, convertible } from './memo-people';
import { MemoQuery } from './memo-inputs';

const position = z.object({
  createdAt: z.string().datetime().pipe(z.coerce.date()),
  id: uuid,
  pinned: z.boolean().optional(),
});
type Position = z.infer<typeof position>;
type Card = MemoCard & { category: { code: string } };
type Row = VoiceMemo & { cards: Card[] };
function hasPinned(row: Row) {
  return row.cards.some((card) => pinned(card.category.code, card.riskLevel));
}

function before(cursor?: Position): Prisma.VoiceMemoWhereInput {
  if (!cursor) return {};
  return {
    OR: [
      { createdAt: { lt: cursor.createdAt } },
      { createdAt: cursor.createdAt, id: { lt: cursor.id } },
    ],
  };
}

// Called only after filtering by current store and card visibility.
export function presentCard(
  card: Card,
  tags: HistoricalTag[],
  recipient: string | null,
  hasAssignee: boolean,
  canReadTask = false,
) {
  return {
    id: card.id,
    category_id: card.categoryId,
    ...presentTags(tags),
    free_keywords: card.freeKeywords,
    risk_level: card.riskLevel,
    summary: card.summary,
    routing_target: card.routingTarget,
    action_item_id: canReadTask ? card.actionItemId : null,
    canConvertToAction: !card.actionItemId && convertible(card.category.code) && hasAssignee,
    is_pinned: pinned(card.category.code, card.riskLevel),
    canAck:
      card.routingTarget === 'HANDOVER' &&
      !card.handoverAckedAt &&
      recipient === requestContext.requireUser(),
    handover_acked_at: card.handoverAckedAt,
    is_manual_classified: card.isManualClassified,
    extracted_entities: card.extractedEntities,
    ...unavailable,
  };
}

@Injectable()
export class MemoReader {
  constructor(
    private readonly db: PrismaService,
    private readonly access: StoreAccessService,
    private readonly tags: TagRelationsService,
    private readonly oss: OssService,
  ) {}

  // Manual classification reads its persisted relations inside the write transaction.
  async card(card: Card, recipient: string | null, hasAssignee: boolean) {
    const tags = await readHistoricalTags(this.db, 'MEMO_CARD', [card.id]);
    return presentCard(card, tags.get(card.id) ?? [], recipient, hasAssignee);
  }

  private async read(input: MemoQuery, id?: string) {
    const user = requestContext.requireUser();
    let cursor = input.cursor ? parse(position, decodeCursor('memos', input.cursor)) : undefined;
    const { stores, floorStores, managedStores, where } = await this.access.memoScope(
      input.store_id,
    );
    const visible: Prisma.MemoCardWhereInput = { ...where, categoryId: input.category_id };
    const authorized: Prisma.VoiceMemoWhereInput[] = [{ cards: { some: visible } }];
    // Only the author can see pending, failed or empty extractions. Card
    // filters must not let the author or another reader probe hidden cards.
    if (!input.category_id && !input.tag_item_id) authorized.push({ creatorUserId: user });

    const rows: Row[] = [];
    // Only a visible redline card in the filtered result can move a memo
    // into the first group. Each group has its own keyset position.
    const redline: Prisma.MemoCardWhereInput = {
      AND: [visible, { category: { code: 'COMPLAINT' }, riskLevel: 'FOOD_SAFETY_REDLINE' }],
    };
    for (const first of cursor?.pinned === false ? [false] : [true, false]) {
      if (rows.length > input.limit) break;
      const take = input.limit + 1 - rows.length;
      const tagged = input.tag_item_id
        ? await this.db.reportPageIds({
            type: 'MEMO_CARD',
            tagItemId: input.tag_item_id,
            categoryId: input.category_id,
            from: input.from,
            to: input.to,
            after: cursor,
            pinned: first,
            stores,
            floorStores,
            managedStores,
            take,
          })
        : undefined;
      if (!tagged || tagged.length) {
        const batch: Row[] = await this.db.voiceMemo.findMany({
          where: {
            id: tagged ? { in: tagged.map((row) => row.id) } : id,
            storeId: { in: stores },
            createdAt: { gte: input.from, lte: input.to },
            OR: authorized,
            AND: before(cursor),
            cards: tagged ? undefined : first ? { some: redline } : { none: redline },
          },
          include: {
            cards: {
              where: visible,
              include: { category: { select: { code: true } } },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take,
        });
        if (input.tag_item_id) {
          // Trim siblings only within this bounded page of matching parents.
          const ids = batch.flatMap((row) => row.cards.map((card) => card.id));
          const matched = new Set(await this.tags.filter('MEMO_CARD', input.tag_item_id, ids));
          for (const row of batch) {
            const cards = row.cards.filter((card) => matched.has(card.id));
            if (cards.length && hasPinned({ ...row, cards }) === first)
              rows.push({ ...row, cards });
          }
        } else rows.push(...batch);
      }
      cursor = undefined;
    }
    const page = rows.slice(0, input.limit);
    const last = page[page.length - 1];
    const candidates = new Set<string>();
    const linked: string[] = [];
    for (const row of page) {
      for (const card of row.cards) {
        if (card.actionItemId) linked.push(card.actionItemId);
        else if (convertible(card.category.code)) candidates.add(row.storeId);
      }
    }
    const available = await assignableStores(this.db, candidates);
    const tasks = new Set(
      linked.length
        ? (
            await this.db.actionItem.findMany({
              where: {
                id: { in: linked },
                storeId: { in: stores },
                OR: [{ creatorUserId: user }, { assigneeUserId: user }, { reviewerUserId: user }],
              },
              select: { id: true },
            })
          ).map((task) => task.id)
        : [],
    );
    const tags = await readHistoricalTags(
      this.db,
      'MEMO_CARD',
      page.flatMap((row) => row.cards.map((card) => card.id)),
    );
    const fields =
      id && page.length
        ? await detailFields(
            this.db,
            this.access,
            page[0].storeId,
            'MEMO_CARD',
            page[0].cards.filter((c) => c.category.code === 'COMPLAINT'),
          )
        : undefined;
    return {
      items: page.map((row) => ({
        id: row.id,
        store_id: row.storeId,
        created_at: row.createdAt,
        ai_status: row.aiStatus,
        ai_batch_started_at: row.aiBatchStartedAt,
        creator_name_snapshot: row.creatorNameSnapshot,
        ...(row.creatorUserId === user
          ? { content_text: row.contentText, keys: z.array(z.string()).parse(row.imageUrls) }
          : {}),
        cards: row.cards
          .map((card) => ({
            ...presentCard(
              card,
              tags.get(card.id) ?? [],
              row.handoverTargetUserId,
              available.has(row.storeId),
              !!card.actionItemId && tasks.has(card.actionItemId),
            ),
            ...fields?.get(card.id),
          }))
          .sort((a, b) => Number(b.is_pinned) - Number(a.is_pinned)),
      })),
      next_cursor:
        rows.length > input.limit
          ? encodeCursor('memos', {
              createdAt: last.createdAt,
              id: last.id,
              pinned: hasPinned(last),
            })
          : null,
    };
  }

  private async page(input: MemoQuery, id?: string) {
    const page = await this.db.$transaction(
      async () => {
        if (id) {
          const memo = await this.db.voiceMemo.findFirstOrThrow({
            where: { id },
            select: { storeId: true },
          });
          return this.read({ ...input, store_id: memo.storeId }, id);
        }
        return this.read(input);
      },
      { isolationLevel: 'RepeatableRead' },
    );
    // Sign only the author's keys from the authorized snapshot, outside the transaction.
    const items = await Promise.all(
      page.items.map(async ({ keys, ...item }) => {
        if (!keys) return item;
        const images = await Promise.all(keys.map((key) => this.oss.read('MEMO', key, !id)));
        return { ...item, images };
      }),
    );
    return { items, next_cursor: page.next_cursor };
  }

  list(input: MemoQuery) {
    return this.page(input);
  }

  async detail(id: string) {
    const { items } = await this.page({ limit: 1 }, id);
    if (!items.length) throw new NotFoundException('未找到记事');
    return items[0];
  }
}
