import { ConflictException, Injectable } from '@nestjs/common';
import { InspectionCard, InspectionSession, Prisma } from '@prisma/client';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { copyTags } from '../actions/copy-tags';
import { dispatchEvent } from '../notifications/dispatch';
import { InspectionAccess } from './inspection-access';
import { validateEvidence } from './inspection-editor';

type People = Awaited<ReturnType<InspectionAccess['roster']>>;

@Injectable()
export class InspectionConfirmation {
  constructor(
    private readonly db: PrismaService,
    private readonly access: InspectionAccess,
  ) {}

  async confirm(id: string) {
    try {
      return await this.db.$transaction(
        async () => {
          if (!(await this.db.claimInspection(id))) {
            await this.access.owned(id);
            throw new ConflictException('巡查不在待确认状态，请刷新');
          }
          const row = await this.access.owned(id);
          const people = await this.access.roster(row.storeId);
          const cards = await this.db.inspectionCard.findMany({
            where: { sessionId: id, cardStatus: 'PENDING_CONFIRM' },
            include: { targets: { select: { userId: true } } },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          });
          const eligible = new Set(people.targets.map((person) => person.user_id));
          for (const card of cards) {
            if (card.targets.some((target) => !eligible.has(target.userId)))
              throw new ConflictException('评价对象已失效，请重新选择');
          }
          const actionIds: string[] = [];
          for (const card of cards) {
            const actionId = card.generateAction ? await this.dispatch(row, card, people) : null;
            const updated = await this.db.inspectionCard.updateMany({
              where: {
                id: card.id,
                sessionId: id,
                cardStatus: 'PENDING_CONFIRM',
                actionItemId: null,
              },
              data: { cardStatus: 'CONFIRMED', actionItemId: actionId },
            });
            if (updated.count !== 1) throw new ConflictException('卡片已变化，请刷新');
            if (actionId) actionIds.push(actionId);
          }
          return { inspection_id: id, action_ids: actionIds };
        },
        // Explicit assignees and manager fallback must see the same role bindings.
        { isolationLevel: 'RepeatableRead' },
      );
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        (error.code === 'P2034' ||
          (error.code === 'P2010' &&
            (error.meta?.code === '55P03' || error.meta?.code === '40001')))
      )
        throw new ConflictException('门店正在办理其他操作，请刷新后重新确认');
      throw error;
    }
  }

  private async dispatch(session: InspectionSession, card: InspectionCard, people: People) {
    const actionType = card.suggestedActionType;
    if (!actionType) throw new ConflictException('请选择待办类型');
    if (actionType === 'ACTION_PLAN' && !card.deadlineAt)
      throw new ConflictException('请先选择行动计划复盘日');
    const id = card.assigneeUserId ?? people.default_assignee_user_id;
    const assignee = people.assignees.find((p) => p.user_id === id);
    if (!assignee) throw new ConflictException('执行人不可用，请重新选择');
    const evidence = z.array(z.string()).parse(card.evidenceImageUrls);
    validateEvidence(session, evidence);
    const action = await this.db.actionItem.create({
      data: {
        tenantId: requestContext.requireTenant(),
        storeId: session.storeId,
        sourceType: 'INSPECTION',
        sourceId: card.id,
        categoryId: card.categoryId,
        actionType,
        freeKeywords: z.array(z.string()).parse(card.freeKeywords),
        riskLevel: card.riskLevel,
        title: card.summary,
        description: card.summary,
        evidenceImageUrls: evidence,
        creatorUserId: session.supervisorUserId,
        creatorNameSnapshot: session.supervisorNameSnapshot,
        reviewerUserId: session.supervisorUserId,
        reviewerNameSnapshot: session.supervisorNameSnapshot,
        assigneeUserId: assignee.user_id,
        assigneeNameSnapshot: assignee.name,
        originalDeadlineAt: card.deadlineAt,
        deadlineAt: card.deadlineAt,
      },
    });
    await copyTags(this.db, 'INSPECTION_CARD', card.id, action.id);
    await dispatchEvent(this.db, action, people.managerUserId);
    return action.id;
  }
}
