import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { ActionItem, Prisma } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { InspectionAccess } from '../inspections/inspection-access';
import { eligibleSupervisors } from '../sop/assignees';
import { requireCoverage } from '../sop/scope';
import { StoreAccessService } from '../permissions/store-access.service';
import { openStatuses, Person } from '../transfers/transfer-inputs';
import { lockWorkStore } from '../transfers/work-store-lock';
import { reviewDue } from './action-plan';
import { DeferInput, TransferInput } from './inputs';

// The caller must already have checked current access to the task's store.
export function canDefer(action: ActionItem) {
  return (
    openStatuses.includes(action.status) &&
    action.actionType !== 'SOP_SUGGESTION' &&
    action.reviewerUserId === requestContext.requireUser()
  );
}

async function responsible(
  db: PrismaService,
  access: StoreAccessService,
  id: string,
  transfer: boolean,
) {
  const userId = requestContext.requireUser();
  const action = await db.actionItem.findFirstOrThrow({ where: { id } });
  const { bindings, stores, supervised } = await access.current();
  const storeId = action.storeId;
  const supervisor = supervised.has(storeId) && bindings.find((b) => b.roleCode === 'SUPERVISOR');
  const local = bindings.filter((b) => b.storeId === storeId && b.roleCode !== 'SUPERVISOR');
  const operator = supervisor || local[0];
  if (!stores.has(storeId) || !operator) throw new ForbiddenException('无门店权限');
  requireCoverage(action, supervised);
  if (transfer) {
    if (action.reviewerUserId !== userId) throw new ForbiddenException('仅当前复核人可转派');
    if (!supervisor) {
      // A director binding alone does not grant the right to reassign a task.
      const director = local.some((b) => b.roleCode === 'DIRECTOR');
      const received =
        director &&
        (await db.actionItemLog.findFirst({
          where: {
            actionItemId: id,
            logType: 'TRANSFER',
            AND: [
              { meta: { path: ['kind'], equals: 'REVIEWER' } },
              { meta: { path: ['storeId'], equals: storeId } },
              { meta: { path: ['to', 'userId'], equals: userId } },
            ],
          },
          select: { id: true },
        }));
      if (!received) throw new ForbiddenException('无该待办的转派权限');
    }
  } else if (action.reviewerUserId !== userId) {
    throw new ForbiddenException('仅当前复核人可延期');
  }
  if (!openStatuses.includes(action.status)) throw new ConflictException('待办已闭环');
  return { action, operator: { userId, name: operator.userNameSnapshot } };
}

async function candidates(db: PrismaService, people: InspectionAccess, action: ActionItem) {
  const { assignees } = await people.roster(action.storeId);
  const eligible = action.sopSnapshot != null ? await eligibleSupervisors(db, [action]) : null;
  return assignees.filter(
    (person) =>
      person.user_id !== action.assigneeUserId && (!eligible || eligible.has(person.user_id)),
  );
}

export async function transferOptions(
  db: PrismaService,
  access: StoreAccessService,
  people: InspectionAccess,
  id: string,
) {
  const { action } = await responsible(db, access, id, true);
  return {
    version: action.revision.toString(),
    current_assignee: { user_id: action.assigneeUserId, name: action.assigneeNameSnapshot },
    assignees: await candidates(db, people, action),
  };
}

async function saveChange(
  db: PrismaService,
  action: ActionItem,
  operator: Person,
  data: Prisma.ActionItemUpdateManyMutationInput,
  logType: 'TRANSFER' | 'DEFER',
  contentText: string,
  meta: Prisma.InputJsonObject,
) {
  const updated = await db.actionItem.updateMany({
    where: {
      id: action.id,
      storeId: action.storeId,
      status: action.status,
      revision: action.revision,
    },
    data,
  });
  if (updated.count !== 1) throw new ConflictException('任务信息已变化，请刷新后重新确认');
  await db.actionItemLog.create({
    data: {
      tenantId: requestContext.requireTenant(),
      actionItemId: action.id,
      logType,
      contentText,
      operatorUserId: operator.userId,
      operatorNameSnapshot: operator.name,
      meta: {
        ...meta,
        storeId: action.storeId,
        operator,
        previousStatus: action.status,
        previousRevision: action.revision.toString(),
      },
    },
  });
  return db.actionItem.findFirstOrThrow({ where: { id: action.id } });
}

export async function changeResponsibility(
  db: PrismaService,
  access: StoreAccessService,
  people: InspectionAccess,
  id: string,
  input: TransferInput | DeferInput,
) {
  const origin = await db.actionItem.findFirstOrThrow({ where: { id }, select: { storeId: true } });
  await lockWorkStore(db, origin.storeId);
  const { action, operator } = await responsible(db, access, id, 'assignee_user_id' in input);
  if ('assignee_user_id' in input) {
    if (input.version !== action.revision.toString())
      throw new ConflictException('任务信息已变化，请重新确认转派');
    const target = (await candidates(db, people, action)).find(
      (person) => person.user_id === input.assignee_user_id,
    );
    if (!target) throw new ConflictException('接收人已不可选，请重新确认转派');
    // Preserve the same history as PC handover for memo conversion replays.
    return saveChange(
      db,
      action,
      operator,
      { assigneeUserId: target.user_id, assigneeNameSnapshot: target.name },
      'TRANSFER',
      input.content_text,
      {
        kind: 'ASSIGNEE',
        from: { userId: action.assigneeUserId, name: action.assigneeNameSnapshot },
        to: { userId: target.user_id, name: target.name },
      },
    );
  }
  if (!canDefer(action)) throw new ConflictException('该待办不支持延期');
  if (reviewDue(action)) {
    if (!input.review_conclusion || !input.reason)
      throw new BadRequestException('请分别填写复盘结论和延期原因');
  } else if (input.review_conclusion) {
    throw new BadRequestException('当前任务未到复盘日或无需复盘，请刷新后核对');
  }
  if (action.riskLevel === 'FOOD_SAFETY_REDLINE' && !input.reason)
    throw new BadRequestException('食安红线任务必须填写延期原因');
  if (action.deadlineAt && input.deadline_at <= action.deadlineAt)
    throw new ConflictException('延期时间须晚于当前期限，请重新核对');
  return saveChange(
    db,
    action,
    operator,
    { deadlineAt: input.deadline_at, deferCount: { increment: 1 } },
    'DEFER',
    input.reason ?? '延期',
    {
      previousDeadlineAt: action.deadlineAt?.toISOString() ?? null,
      deadlineAt: input.deadline_at.toISOString(),
      reason: input.reason ?? null,
      ...(input.review_conclusion ? { review_conclusion: input.review_conclusion } : {}),
    },
  );
}
