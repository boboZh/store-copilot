import { TagAdmin } from './tag-admin';
import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Stream, TagItem, TagStatus } from '@prisma/client';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { RedisService } from '../../infra/redis/redis.service';
import { decodeCursor, encodeCursor, parse, uuid } from '../organization/inputs';

type Input = {
  counts_as_loss?: boolean;
  name: string;
  prompt_hint: string | null;
  sort_order: number;
  status: TagStatus;
};
// The prompt uses classification fields only. Cached dictionaries can predate loss flags.
type Category = Awaited<ReturnType<TagsService['list']>>[number];
type PromptDictionary = (Omit<Category, 'items'> & {
  items: Omit<Category['items'][number], 'counts_as_loss'>[];
})[];
type Page = { category_id?: string; cursor?: string; limit: number };

export function presentTag(item: TagItem) {
  return {
    id: item.id,
    category_id: item.categoryId,
    name: item.name,
    prompt_hint: item.promptHint,
    sort_order: item.sortOrder,
    status: item.status,
    is_default_other: item.isDefaultOther,
    counts_as_loss: item.countsAsLoss,
  };
}

@Injectable()
export class TagsService {
  private readonly logger = new Logger(TagsService.name);
  constructor(
    private readonly db: PrismaService,
    private readonly admin: TagAdmin,
    private readonly redis: RedisService,
  ) {}

  directory(stream?: Stream) {
    return this.admin.read('tag.read', () => this.list(stream));
  }

  async list(workstream?: Stream, enabledOnly = false) {
    const categories = await this.db.tagCategory.findMany({
      where: { workstream },
      orderBy: [{ workstream: 'asc' }, { code: 'asc' }],
      select: {
        id: true,
        workstream: true,
        code: true,
        name: true,
        items: {
          where: enabledOnly ? { status: 'ENABLED' } : {},
          orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        },
      },
    });
    return categories.map((category) => ({ ...category, items: category.items.map(presentTag) }));
  }

  async forPrompt(stream: Stream): Promise<PromptDictionary> {
    if (this.db.inTransaction) return this.list(stream, true);
    const key = 'tags:' + stream;
    const token = 'loading:' + randomUUID();
    let owned = false;
    try {
      const cached = await this.redis.get(key);
      if (cached?.startsWith('['))
        return JSON.parse(cached) as Awaited<ReturnType<TagsService['list']>>;
      if (!cached) owned = await this.redis.acquireLock(key, token, 10);
    } catch {
      this.logger.warn('词典缓存不可读，使用数据库');
    }
    const result = await this.list(stream, true);
    if (owned)
      await this.redis
        .publishIfOwned(key, token, result, 300)
        .catch(() => this.logger.warn('词典缓存写入失败'));
    return result;
  }

  private async change(
    op: 'tag.create' | 'tag.update' | 'tag.status' | 'keyword.promote',
    id: string,
    additional: 'tag.status' | 'tag.create' | undefined,
    work: (limit: number, categoryId: string) => Promise<TagItem>,
  ) {
    const token = 'changing:' + randomUUID();
    let key: string | undefined;
    try {
      return await this.admin.write(op, id, additional, async () => {
        const categoryId =
          op === 'tag.create'
            ? id
            : op === 'keyword.promote'
              ? (await this.db.tagFreeKeyword.findUniqueOrThrow({ where: { id } })).categoryId
              : (await this.db.tagItem.findUniqueOrThrow({ where: { id } })).categoryId;
        const limit = await this.db.lockTagConfiguration(categoryId);
        const category = await this.db.tagCategory.findUniqueOrThrow({
          where: { id: categoryId },
        });
        const item = await work(limit, categoryId);
        // Replace any in-flight reader lease before commit. Readers bypass the marker.
        key = 'tags:' + category.workstream;
        try {
          await this.redis.set(key, token, 30);
        } catch {
          throw new ServiceUnavailableException('词典缓存失效失败，请重试');
        }
        return { id: item.id, value: presentTag(item) };
      });
    } finally {
      if (key)
        await this.redis
          .releaseLock(key, token)
          .catch(() => this.logger.warn('词典缓存标记等待过期'));
    }
  }

  private async checkRoom(categoryId: string, limit: number) {
    const count = await this.db.tagItem.count({ where: { categoryId, status: 'ENABLED' } });
    if (count >= limit) throw new ConflictException('已达到该大类的启用上限');
  }

  private async checkLoss(categoryId: string, enabled?: boolean, system = false) {
    if (!enabled) return;
    if (
      system ||
      !(await this.db.tagCategory.count({
        where: { id: categoryId, workstream: 'A', code: 'LOSS' },
      }))
    )
      throw new BadRequestException('仅报损与库存的普通标签可计入报损预警');
  }

  private async insert(categoryId: string, input: Input, limit: number) {
    await this.checkLoss(categoryId, input.counts_as_loss);
    if (input.name === '其他') throw new ConflictException('其他为系统保留名称');
    if (input.status === 'ENABLED') await this.checkRoom(categoryId, limit);
    return this.db.tagItem.create({
      data: {
        tenantId: requestContext.requireTenant(),
        categoryId,
        countsAsLoss: input.counts_as_loss,
        name: input.name,
        promptHint: input.prompt_hint,
        sortOrder: input.sort_order,
        status: input.status,
      },
    });
  }

  create(categoryId: string, input: Input) {
    return this.change('tag.create', categoryId, undefined, (limit) =>
      this.insert(categoryId, input, limit),
    );
  }

  async update(id: string, input: Partial<Input>) {
    const where = { id };
    const edits = Object.keys(input).some((k) => k !== 'status');
    return this.change(
      edits ? 'tag.update' : 'tag.status',
      id,
      edits && input.status ? 'tag.status' : undefined,
      async (limit, categoryId) => {
        const item = await this.db.tagItem.findUniqueOrThrow({ where: { id, categoryId } });
        await this.checkLoss(categoryId, input.counts_as_loss, item.isDefaultOther);
        if (
          item.isDefaultOther &&
          (input.status === 'DISABLED' || (input.name && input.name !== item.name))
        )
          throw new ConflictException('系统其他标签不可停用或改名');
        if (!item.isDefaultOther && input.name === '其他')
          throw new ConflictException('其他为系统保留名称');
        if (item.status === 'DISABLED' && input.status === 'ENABLED')
          await this.checkRoom(categoryId, limit);
        return this.db.tagItem.update({
          where,
          data: {
            countsAsLoss: input.counts_as_loss,
            name: input.name,
            promptHint: input.prompt_hint,
            sortOrder: input.sort_order,
            status: input.status,
          },
        });
      },
    );
  }

  keywords(page: Page) {
    return this.admin.read('keyword.read', () => this.pending(page));
  }
  private async pending({ category_id: categoryId, cursor, limit }: Page) {
    const resource = 'keywords:' + (categoryId ?? '*') + ':' + limit;
    const after = cursor
      ? parse(
          z.tuple([z.number().int().positive().max(2147483647), uuid]),
          decodeCursor(resource, cursor),
        )
      : undefined;
    const rows = await this.db.tagFreeKeyword.findMany({
      where: {
        categoryId,
        status: 'PENDING',
        OR: after
          ? [{ hitCount: { lt: after[0] } }, { hitCount: after[0], id: { gt: after[1] } }]
          : undefined,
      },
      orderBy: [{ hitCount: 'desc' }, { id: 'asc' }],
      take: limit + 1,
    });
    const last = rows[limit - 1];
    return {
      items: rows.slice(0, limit).map((row) => ({
        id: row.id,
        category_id: row.categoryId,
        keyword: row.keyword,
        hit_count: row.hitCount,
      })),
      next_cursor: rows.length > limit ? encodeCursor(resource, [last.hitCount, last.id]) : null,
    };
  }

  async promote(id: string, input: Input) {
    return this.change('keyword.promote', id, 'tag.create', async (limit, categoryId) => {
      const word = await this.db.tagFreeKeyword.findUniqueOrThrow({ where: { id, categoryId } });
      if (word.status !== 'PENDING') throw new ConflictException('自由词已处理');
      const tag = await this.insert(categoryId, input, limit);
      const changed = await this.db.tagFreeKeyword.updateMany({
        where: { id, categoryId, status: 'PENDING' },
        data: { status: 'PROMOTED', promotedTagId: tag.id },
      });
      if (!changed.count) throw new ConflictException('自由词已处理');
      return tag;
    });
  }
}
