import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { Prisma, RiskLevel, Route, VoiceMemo } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import type { AiWriter } from '../ai/ai-batch';
import { shanghaiTime } from '../ai/ai-context';
import { notifyRisk } from '../notifications/memo-alerts';
import { TagRelationsService } from '../tags/tag-relations.service';

type Source = Pick<VoiceMemo, 'id' | 'storeId' | 'handoverTargetUserId'>;
type Card = {
  categoryId: string;
  tagItemIds: string[];
  riskLevel: RiskLevel;
  freeKeywords: string[];
  summary: string;
};

function route(code: string): Route {
  switch (code) {
    case 'HANDOVER':
      return 'HANDOVER';
    case 'PREP':
      return 'PREP_ACTION';
    case 'PRODUCT':
      return 'PRODUCT_POOL';
    case 'COMPLAINT':
    case 'EQUIPMENT':
      return 'STORE_ACTION';
    default:
      return 'ARCHIVE';
  }
}

export function handoverMember(userId: string): Prisma.UserStoreRoleWhereInput {
  return {
    userId,
    status: 'ACTIVE',
    roleCode: { in: ['PART_TIME', 'STAFF', 'MANAGER'] },
    store: { status: 'ACTIVE', region: { status: 'ACTIVE' } },
  };
}

@Injectable()
export class MemoWriter implements AiWriter {
  constructor(
    private readonly db: PrismaService,
    private readonly tags: TagRelationsService,
  ) {}

  async eligible(storeId: string, userId: string) {
    return !!(await this.db.userStoreRole.findFirst({
      where: { storeId, ...handoverMember(userId) },
      select: { id: true },
    }));
  }

  private async notify(source: Source, cardId: string) {
    const userId = source.handoverTargetUserId;
    // A recipient may have left between submission and extraction. Preserve
    // the card without notifying or reassigning a former employee.
    if (!userId || !(await this.eligible(source.storeId, userId))) return;
    const now = new Date();
    await this.db.notificationLog.create({
      data: {
        tenantId: requestContext.requireTenant(),
        userId,
        channel: 'IN_APP',
        scene: 'HANDOVER_ASSIGNED',
        bizType: 'MEMO_CARD',
        bizId: cardId,
        bizDate: new Date(shanghaiTime(now).slice(0, 10)),
        title: '有一条交接需要你查看',
        sendStatus: 'SENT',
        sentAt: now,
      },
    });
  }

  async create(source: Source, input: Card, snapshot?: Prisma.InputJsonObject) {
    if (!this.db.inTransaction) throw new Error('建卡需要原单事务');
    const category = await this.db.tagCategory.findFirst({
      where: { id: input.categoryId, workstream: 'A' },
      select: { code: true },
    });
    if (!category) throw new BadRequestException('记事分类无效');
    const routingTarget = route(category.code);
    const card = await this.db.memoCard.create({
      data: {
        tenantId: requestContext.requireTenant(),
        memoId: source.id,
        routingTarget,
        categoryId: input.categoryId,
        summary: input.summary,
        riskLevel: input.riskLevel,
        freeKeywords: input.freeKeywords,
        extractedEntities: snapshot ?? {},
        isManualClassified: !snapshot,
      },
    });
    await this.tags.attach('MEMO_CARD', card.id, input.tagItemIds);
    if (routingTarget === 'HANDOVER') await this.notify(source, card.id);
    await notifyRisk(this.db, source.storeId, category.code, card);
    if (!snapshot) await this.tags.countNewCardWords([input]);
    return { ...card, category };
  }

  async accept(...[job, result, tx]: Parameters<AiWriter['accept']>) {
    if (
      job.stream !== 'A' ||
      result.stream !== 'A' ||
      job.tenantId !== requestContext.requireTenant()
    )
      throw new Error('非本租户的记事任务');
    // AiBatchService already holds the source row lock. All injected delegates
    // share its transaction, including tag counts and the assignment notice.
    const where = { id: job.sourceId, aiRetryCount: job.retryCount, aiStatus: 'PENDING' as const };
    const source = await tx.voiceMemo.findFirstOrThrow({
      where,
      select: { id: true, storeId: true, handoverTargetUserId: true },
    });
    for (const card of result.cards) await this.create(source, card, card);
    await this.tags.countNewCardWords(result.cards);
    const updated = await tx.voiceMemo.updateMany({
      where,
      data: { aiStatus: 'SUCCESS', aiErrorMsg: null },
    });
    if (updated.count !== 1) throw new ConflictException('记事批次已变化');
  }
}
