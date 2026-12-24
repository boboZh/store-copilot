import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { InspectionSession } from '@prisma/client';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { TagRelationsService } from '../tags/tag-relations.service';
import { lockWorkStore } from '../transfers/work-store-lock';
import { CardInput, CardPatch } from './inputs';
import { InspectionAccess } from './inspection-access';
import { InspectionReader } from './inspection-reader';

export function validateEvidence(row: InspectionSession, keys: string[]) {
  const allowed = new Set(z.array(z.string()).parse(row.imageUrls));
  if (keys.some((key) => !allowed.has(key)))
    throw new BadRequestException('仅可关联本次巡查的现场图');
}

@Injectable()
export class InspectionEditor {
  constructor(
    private readonly db: PrismaService,
    private readonly access: InspectionAccess,
    private readonly reader: InspectionReader,
    private readonly tags: TagRelationsService,
  ) {}

  private async lock(id: string, allowFailed: boolean) {
    const before = await this.access.owned(id);
    await lockWorkStore(this.db, before.storeId);
    const row = await this.access.owned(id);
    const failed = allowFailed && row.aiStatus === 'FAILED';
    if (!failed && row.aiStatus !== 'PENDING_CONFIRM')
      throw new ConflictException('当前巡查不可编辑');
    const changed = await this.db.inspectionSession.updateMany({
      where: {
        id,
        supervisorUserId: row.supervisorUserId,
        aiStatus: row.aiStatus,
        revision: row.revision,
      },
      data: {
        aiStatus: 'PENDING_CONFIRM',
        aiErrorMsg: null,
        inspectMode: row.inspectMode ?? 'REMOTE',
      },
    });
    if (!changed.count) throw new ConflictException('巡查状态已变化，请刷新');
    return row;
  }

  private async values(row: InspectionSession, input: CardInput) {
    validateEvidence(row, input.evidence_image_urls);
    const { assignees, targets } = await this.access.roster(row.storeId);
    const assignee = assignees.find((p) => p.user_id === input.assignee_user_id);
    if (input.generate_action && !input.suggested_action_type)
      throw new BadRequestException('请选择待办类型');
    if (input.generate_action && input.assignee_user_id && !assignee)
      throw new ConflictException('执行人已失效');
    const people = input.target_user_ids.map((userId) => {
      const target = targets.find((p) => p.user_id === userId);
      if (!target) throw new ConflictException('评价对象已失效');
      return { userId, userNameSnapshot: target.name };
    });
    const data = {
      categoryId: input.category_id,
      freeKeywords: input.free_keywords,
      riskLevel: input.risk_level,
      summary: input.summary,
      generateAction: input.generate_action,
      suggestedActionType: input.generate_action ? input.suggested_action_type : null,
      assigneeUserId: input.generate_action ? (assignee?.user_id ?? null) : null,
      assigneeNameSnapshot: input.generate_action ? (assignee?.name ?? null) : null,
      deadlineAt: input.generate_action ? input.deadline_at : null,
      evidenceImageUrls: input.evidence_image_urls,
    };
    return { data, people };
  }
  private async saveTargets(
    cardId: string,
    people: { userId: string; userNameSnapshot: string }[],
  ) {
    if (people.length)
      await this.db.inspectionCardTarget.createMany({
        data: people.map((p) => ({ ...p, tenantId: requestContext.requireTenant(), cardId })),
      });
  }
  add(sessionId: string, input: CardInput) {
    return this.db.$transaction(async () => {
      const row = await this.lock(sessionId, true);
      const { data, people } = await this.values(row, input);
      const card = await this.db.inspectionCard.create({
        data: {
          tenantId: requestContext.requireTenant(),
          sessionId,
          ...data,
          extractedEntities: {},
        },
      });
      await this.tags.attach('INSPECTION_CARD', card.id, input.tag_item_ids, input.free_keywords);
      await this.saveTargets(card.id, people);
      return this.reader.card(sessionId, card.id);
    });
  }
  update(sessionId: string, id: string, input: CardPatch) {
    return this.db.$transaction(async () => {
      const row = await this.lock(sessionId, false);
      const current = await this.reader.card(sessionId, id);
      if (current.card_status !== 'PENDING_CONFIRM') throw new ConflictException('该卡片不可编辑');
      const where = { id, sessionId, cardStatus: 'PENDING_CONFIRM' as const };
      if (input.card_status && Object.keys(input).length === 1) {
        await this.db.inspectionCard.update({ where, data: { cardStatus: 'DISCARDED' } });
        return this.reader.card(sessionId, id);
      }
      const next = {
        ...current,
        free_keywords: z.array(z.string()).parse(current.free_keywords),
        evidence_image_urls: z.array(z.string()).parse(current.evidence_image_urls),
        ...input,
      };
      // A correction deadline is not a review date. A partial edit may omit it.
      if (
        current.suggested_action_type !== 'ACTION_PLAN' &&
        input.suggested_action_type === 'ACTION_PLAN' &&
        input.deadline_at === undefined
      )
        next.deadline_at = null;
      const { data, people } = await this.values(row, next);
      const replacingTags = input.tag_item_ids !== undefined || input.category_id !== undefined;
      if (!replacingTags) {
        await this.tags.requireEnabled(next.category_id, next.tag_item_ids);
      }
      await this.db.inspectionCard.update({
        where,
        data: { ...data, cardStatus: input.card_status },
      });
      if (replacingTags) {
        await this.db.bizTagRelation.deleteMany({
          // Keep snapshots for unchanged IDs even on a full form submission.
          where: { bizId: id, bizType: 'INSPECTION_CARD', tagItemId: { notIn: next.tag_item_ids } },
        });
        await this.tags.attach('INSPECTION_CARD', id, next.tag_item_ids);
      }
      if (input.target_user_ids) {
        await this.db.inspectionCardTarget.deleteMany({
          where: { cardId: id, userId: { notIn: input.target_user_ids } },
        });
        const kept = new Set(current.target_user_ids);
        await this.saveTargets(
          id,
          people.filter((person) => !kept.has(person.userId)),
        );
      }
      return this.reader.card(sessionId, id);
    });
  }
}
