import { ConflictException, Injectable } from '@nestjs/common';
import { InspectMode, Prisma } from '@prisma/client';
import { z } from 'zod';
import { Models, PrismaService } from '../../infra/prisma/prisma.service';
import { requestContext } from '../../common/context/request-context';
import { TagRelationsService } from '../tags/tag-relations.service';
import { CardInput } from './inputs';

type Snapshot = { membershipId: string; accountId: string; nameSnapshot: string };
type Extraction = {
  fields: CardInput;
  original: Prisma.InputJsonObject;
  // Only an explicit, verified reference from the user's input, never a guessed default.
  specified: Snapshot | null;
  targets: Snapshot[];
};

@Injectable()
export class InspectionWriter {
  constructor(
    private readonly db: PrismaService,
    private readonly tags: TagRelationsService,
  ) {}
  // The worker owns the source lock and supplies the verified projection and immutable extraction separately.
  async accept(
    job: { tenantId: string; sourceId: string; retryCount: number },
    result: { cards: Extraction[]; inspectMode: InspectMode | null },
    tx: Models,
  ) {
    if (!this.db.inTransaction || job.tenantId !== requestContext.requireTenant())
      throw new Error('巡查写入上下文不匹配');
    const where = {
      id: job.sourceId,
      aiRetryCount: job.retryCount,
      aiStatus: 'PROCESSING' as const,
    };
    const row = await tx.inspectionSession.findFirstOrThrow({ where });
    const images = result.cards.length === 1 ? z.array(z.string()).parse(row.imageUrls) : [];
    const tenantId = job.tenantId;
    for (const { fields: f, original, specified, targets } of result.cards) {
      const a = f.generate_action ? specified : null;
      if (a && a.membershipId !== f.assignee_membership_id)
        throw new ConflictException('执行人未明确指定');
      const card = await tx.inspectionCard.create({
        data: {
          tenantId,
          sessionId: row.id,
          categoryId: f.category_id,
          summary: f.summary,
          riskLevel: f.risk_level,
          freeKeywords: f.free_keywords,
          generateAction: f.generate_action,
          suggestedActionType: f.suggested_action_type,
          deadlineAt: f.deadline_at,
          evidenceImageUrls: images,
          extractedEntities: original,
          assigneeMembershipId: a?.membershipId,
          assigneeAccountId: a?.accountId,
          assigneeNameSnapshot: a?.nameSnapshot,
          assigneeOrigin: a ? 'AI' : null,
        },
      });
      await this.tags.attach('INSPECTION_CARD', card.id, f.tag_item_ids);
      if (targets.length)
        await tx.inspectionCardTarget.createMany({
          data: targets.map((t) => ({ ...t, tenantId, cardId: card.id })),
        });
    }
    await this.tags.countNewCardWords(
      result.cards.map(({ fields: f }) => ({
        categoryId: f.category_id,
        freeKeywords: f.free_keywords,
      })),
    );
    const changed = await tx.inspectionSession.updateMany({
      where,
      data: {
        aiStatus: 'PENDING_CONFIRM',
        inspectMode: row.submittedInspectMode ?? row.inspectMode ?? result.inspectMode ?? 'REMOTE',
        aiErrorMsg: null,
      },
    });
    if (!changed.count) throw new ConflictException('巡查批次已变化');
  }
}
