import { ConflictException, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import type { AiWriter } from '../ai/ai-batch';
import { lockWorkStore } from '../transfers/work-store-lock';
import { TagRelationsService } from '../tags/tag-relations.service';
import { inspectionTargets } from './inspection-access';

@Injectable()
export class InspectionWriter implements AiWriter {
  constructor(
    private readonly db: PrismaService,
    private readonly tags: TagRelationsService,
  ) {}
  async accept(...[job, result, tx]: Parameters<AiWriter['accept']>) {
    if (
      !this.db.inTransaction ||
      job.stream !== 'B' ||
      result.stream !== 'B' ||
      job.tenantId !== requestContext.requireTenant()
    )
      throw new Error('巡查写入上下文不匹配');
    const where = {
      id: job.sourceId,
      aiRetryCount: job.retryCount,
      aiStatus: 'PROCESSING' as const,
    };
    const row = await tx.inspectionSession.findFirstOrThrow({ where });
    await lockWorkStore(this.db, row.storeId);
    const eligible = result.cards.some((card) => card.targets.length)
      ? await inspectionTargets(tx, row.storeId)
      : new Map<string, string>();
    const images = result.cards.length === 1 ? z.array(z.string()).parse(row.imageUrls) : [];
    const tenantId = job.tenantId;
    for (const card of result.cards) {
      const created = await tx.inspectionCard.create({
        data: {
          tenantId,
          sessionId: row.id,
          categoryId: card.categoryId,
          summary: card.summary,
          riskLevel: card.riskLevel,
          freeKeywords: card.freeKeywords,
          generateAction: card.generateAction,
          suggestedActionType: card.suggestedActionType,
          assigneeUserId: card.assignee?.userId,
          assigneeNameSnapshot: card.assignee?.name,
          deadlineAt: card.deadlineAt,
          evidenceImageUrls: images,
          extractedEntities: card,
        },
      });
      await this.tags.attach('INSPECTION_CARD', created.id, card.tagItemIds);
      // Keep the original AI identities in extractedEntities, even if they left during inference.
      const targets = card.targets.flatMap(({ userId }) => {
        const userNameSnapshot = eligible.get(userId);
        return userNameSnapshot === undefined
          ? []
          : [{ tenantId, cardId: created.id, userId, userNameSnapshot }];
      });
      if (targets.length) await tx.inspectionCardTarget.createMany({ data: targets });
    }
    await this.tags.countNewCardWords(result.cards);
    const changed = await tx.inspectionSession.updateMany({
      where,
      data: {
        aiStatus: 'PENDING_CONFIRM',
        inspectMode: row.submittedInspectMode ?? row.inspectMode ?? result.inspectMode,
        aiErrorMsg: null,
      },
    });
    if (changed.count !== 1) throw new ConflictException('巡查批次已变化');
  }
}
