import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { Biz, Stream } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { historicalTagName } from './tag-history';
import { presentTag, TagsService } from './tags.service';

function uniqueWords(values: string[]) {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

// AI must resolve against the same dictionary snapshot used for that request.
export function resolveTags(
  categories: Awaited<ReturnType<TagsService['forPrompt']>>,
  code: string,
  names: string[],
  keywords: string[],
) {
  const category =
    categories.find((c) => c.code === code.trim()) ?? categories.find((c) => c.code === 'OTHER');
  const other = category?.items.find((item) => item.is_default_other);
  if (!category || !other) throw new ServiceUnavailableException('租户词典缺少系统兜底项');
  const ids = new Set<string>();
  const words = new Set(uniqueWords(keywords));
  for (const name of uniqueWords(names)) {
    const item = category.items.find((tag) => tag.name === name);
    if (item) ids.add(item.id);
    else words.add(name);
  }
  if (!ids.size || words.size) ids.add(other.id);
  return { categoryId: category.id, tagItemIds: [...ids], freeKeywords: [...words] };
}

@Injectable()
export class TagRelationsService {
  constructor(
    private readonly db: PrismaService,
    private readonly tags: TagsService,
  ) {}

  // Resolve at ingestion, never reinterpret historical names after a rename.
  async resolve(stream: Stream, code: string, names: string[], keywords: string[] = []) {
    const categories = await this.tags.forPrompt(stream);
    return resolveTags(categories, code, names, keywords);
  }

  private async category(bizType: Biz, id: string) {
    const args = { where: { id }, select: { categoryId: true } } as const;
    if (bizType === 'MEMO_CARD')
      return { ...(await this.db.memoCard.findUniqueOrThrow(args)), stream: 'A' };
    if (bizType === 'INSPECTION_CARD')
      return { ...(await this.db.inspectionCard.findUniqueOrThrow(args)), stream: 'B' };
    const action = await this.db.actionItem.findUniqueOrThrow({
      where: { id },
      select: { categoryId: true, sourceType: true },
    });
    const stream = { MEMO: 'A', INSPECTION: 'B', MANUAL: undefined }[action.sourceType];
    return { categoryId: action.categoryId, stream };
  }

  async requireEnabled(categoryId: string, ids: string[]) {
    const count = await this.db.tagItem.count({
      where: { categoryId, id: { in: ids }, status: 'ENABLED' },
    });
    if (!ids.length || count !== ids.length)
      throw new BadRequestException('标签已停用或与业务分类不符');
  }

  // Call inside the authorized business write. Count words only for original cards,
  // never for copies onto actions or subsequent edits.
  async attach(bizType: Biz, bizId: string, tagItemIds: string[], newCardWords: string[] = []) {
    if (!this.db.inTransaction) throw new Error('标签关联须与业务写入使用同一事务');
    const tenantId = requestContext.requireTenant();
    const { categoryId, stream } = await this.category(bizType, bizId);
    const ids = [...new Set(tagItemIds)];
    const category = await this.db.tagCategory.findUniqueOrThrow({ where: { id: categoryId } });
    if (stream && category.workstream !== stream)
      throw new BadRequestException('标签已停用或与业务分类不符');
    await this.requireEnabled(categoryId, ids);
    await this.db.bizTagRelation.createMany({
      data: ids.map((tagItemId) => ({ tenantId, bizType, bizId, tagItemId })),
      // Inspection edits retain unchanged relations and their original snapshots.
      skipDuplicates: true,
    });
    if (bizType !== 'ACTION_ITEM' && newCardWords.length)
      await this.countNewCardWords([{ categoryId, freeKeywords: newCardWords }]);
  }

  // Multi-card writers call this once, after all store locks have been acquired.
  // Order the entire batch, since different stores share the same keyword rows.
  async countNewCardWords(cards: { categoryId: string; freeKeywords: string[] }[]) {
    if (!this.db.inTransaction) throw new Error('自由词计数须与建卡使用同一事务');
    const tenantId = requestContext.requireTenant();
    const categories = new Map<string, Map<string, number>>();
    for (const card of cards) {
      const counts = categories.get(card.categoryId) ?? new Map<string, number>();
      for (const word of uniqueWords(card.freeKeywords))
        counts.set(word, (counts.get(word) ?? 0) + 1);
      categories.set(card.categoryId, counts);
    }
    for (const categoryId of [...categories.keys()].sort()) {
      const counts = categories.get(categoryId)!;
      for (const keyword of [...counts.keys()].sort()) {
        const key = { tenantId, categoryId, keyword };
        const hits = counts.get(keyword)!;
        // Concurrent first hits must also converge on the unique row.
        const inserted = await this.db.tagFreeKeyword.createMany({
          data: [{ ...key, hitCount: hits }],
          skipDuplicates: true,
        });
        if (!inserted.count)
          await this.db.tagFreeKeyword.update({
            where: { tenantId_categoryId_keyword: key },
            data: { hitCount: { increment: hits } },
          });
      }
    }
  }

  async history(bizType: Biz, bizId: string) {
    const rows = await this.db.bizTagRelation.findMany({
      where: { bizType, bizId },
      include: { tagItem: true },
      orderBy: { tagItemId: 'asc' },
    });
    return rows.map((row) => {
      const name = historicalTagName(row);
      return { ...presentTag(row.tagItem), name, display_name: name };
    });
  }

  async filter(bizType: Biz, tagItemId: string, authorizedIds: string[]) {
    const rows = await this.db.bizTagRelation.findMany({
      where: { bizType, tagItemId, bizId: { in: authorizedIds } },
      select: { bizId: true },
    });
    return rows.map((row) => row.bizId);
  }
}
