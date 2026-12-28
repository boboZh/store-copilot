import { notifyRisk } from '../notifications/memo-alerts';
import { localCandidates } from '../permissions/eligibility';
import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { Prisma, RiskLevel, Route, VoiceMemo } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import type { Membership } from '../members/member-directory';
import { Models } from '../../infra/prisma/prisma.service';
import { TagRelationsService } from '../tags/tag-relations.service';

type Source = Pick<VoiceMemo, 'id' | 'storeId' | 'handoverTargetMembershipId'>;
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

@Injectable()
export class MemoWriter {
  constructor(
    private readonly db: PrismaService,
    private readonly tags: TagRelationsService,
  ) {}

  private async notify(recipient: Membership, cardId: string) {
    const now = new Date();
    await this.db.notificationLog.create({
      data: {
        tenantId: requestContext.requireTenant(),
        membershipId: recipient.membershipId,
        accountId: recipient.accountId,
        nameSnapshot: recipient.displayName,
        channel: 'IN_APP',
        scene: 'HANDOVER_ASSIGNED',
        bizType: 'MEMO_CARD',
        bizId: cardId,
        bizDate: new Date(new Date(now.getTime() + 28800000).toISOString().slice(0, 10)),
        title: '有一条交接需要你查看',
        sendStatus: 'SENT',
        sentAt: now,
      },
    });
  }

  async create(
    source: Source,
    input: Card,
    snapshot?: Prisma.InputJsonObject,
    recipient?: Membership,
  ) {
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
    if (
      routingTarget === 'HANDOVER' &&
      recipient &&
      source.handoverTargetMembershipId === recipient.membershipId &&
      (
        await localCandidates(
          this.db,
          ['notification.read', 'memo.handover.read', 'memo.handover.ack'],
          [source.storeId],
          undefined,
          [recipient.membershipId],
        )
      ).length
    )
      await this.notify(recipient, card.id);
    await notifyRisk(this.db, source.storeId, category.code, card);
    if (!snapshot) await this.tags.countNewCardWords([input]);
    return { ...card, category };
  }

  async accept(
    job: { stream: string; tenantId: string; sourceId: string; retryCount: number },
    result: { stream: string; cards: (Card & Prisma.InputJsonObject)[] },
    tx: Models,
    recipient?: Membership,
  ) {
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
      select: { id: true, storeId: true, handoverTargetMembershipId: true },
    });
    for (const card of result.cards) await this.create(source, card, card, recipient);
    await this.tags.countNewCardWords(result.cards);
    const updated = await tx.voiceMemo.updateMany({
      where,
      data: { aiStatus: 'SUCCESS', aiErrorMsg: null },
    });
    if (updated.count !== 1) throw new ConflictException('记事批次已变化');
  }
}
