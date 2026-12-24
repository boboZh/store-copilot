import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { Biz, Stream } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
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

  // Call inside the authorized business write. Count words only for original cards,
  // never for copies onto actions or subsequent edits.
  async attach(bizType: Biz, bizId: string, tagItemIds: string[], newCardWords: string[] = []) {
    if (!this.db.inTransaction) throw new Error('标签关联须与业务写入使用同一事务');
    const tenantId = requestContext.requireTenant();
    const { categoryId, stream } = await this.category(bizType, bizId);
    const ids = [...new Set(tagItemIds)];
    const category = await this.db.tagCategory.findUniqueOrThrow({ where: { id: categoryId } });
    const count = await this.db.tagItem.count({
      where: { categoryId, id: { in: ids }, status: 'ENABLED' },
    });
    if ((stream && category.workstream !== stream) || !ids.length || count !== ids.length)
      throw new BadRequestException('标签已停用或与业务分类不符');
    await this.db.bizTagRelation.createMany({
      data: ids.map((tagItemId) => ({ tenantId, bizType, bizId, tagItemId })),
    });
    if (bizType === 'ACTION_ITEM') return;
    for (const keyword of uniqueWords(newCardWords).sort()) {
      const key = { tenantId, categoryId, keyword };
      await this.db.tagFreeKeyword.upsert({
        where: { tenantId_categoryId_keyword: key },
        create: key,
        update: { hitCount: { increment: 1 } },
      });
    }
  }

  async history(bizType: Biz, bizId: string) {
    const rows = await this.db.bizTagRelation.findMany({
      where: { bizType, bizId },
      include: { tagItem: true },
      orderBy: { tagItemId: 'asc' },
    });
    return rows.map(({ tagItem }) => ({
      ...presentTag(tagItem),
      display_name: tagItem.status === 'DISABLED' ? tagItem.name + '（已停用）' : tagItem.name,
    }));
  }

  async filter(bizType: Biz, tagItemId: string, authorizedIds: string[]) {
    const rows = await this.db.bizTagRelation.findMany({
      where: { bizType, tagItemId, bizId: { in: authorizedIds } },
      select: { bizId: true },
    });
    return rows.map((row) => row.bizId);
  }
}
