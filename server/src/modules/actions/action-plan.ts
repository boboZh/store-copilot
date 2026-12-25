import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { ActionItem } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { shanghaiTime } from '../ai/ai-context';
import { InspectionAccess } from '../inspections/inspection-access';
import { dispatchEvent } from '../notifications/dispatch';
import { StoreAccessService } from '../permissions/store-access.service';
import { TagRelationsService } from '../tags/tag-relations.service';
import { PlanInput } from './inputs';

export function reviewDue(action: ActionItem, now = new Date()) {
  return (
    action.actionType === 'ACTION_PLAN' &&
    !!action.deadlineAt &&
    shanghaiTime(now).slice(0, 10) >= shanghaiTime(action.deadlineAt).slice(0, 10)
  );
}

export async function planReviewer(db: PrismaService, access: StoreAccessService, storeId: string) {
  const userId = requestContext.requireUser();
  const { stores, supervised, bindings } = await access.current();
  const operator =
    bindings.find((b) => b.storeId === storeId && b.roleCode !== 'SUPERVISOR') ??
    bindings.find((b) => b.roleCode === 'SUPERVISOR' && supervised.has(storeId));
  if (!stores.has(storeId) || !operator) throw new ForbiddenException('无门店权限');
  // Closed plans still identify the reviewer. No link to one particular predecessor.
  const assigned = await db.actionItem.findFirst({
    where: { storeId, actionType: 'ACTION_PLAN', reviewerUserId: userId },
    select: { id: true },
  });
  if (!assigned) throw new ForbiddenException('仅本店行动计划复核人可新建下一轮');
  return { userId, name: operator.userNameSnapshot };
}

export function planHash(input: PlanInput) {
  // ActionInput is flat. Parsed dates serialize to UTC, arrays keep their original order.
  const keys = Object.keys(input)
    .filter((key) => key !== 'client_msg_id')
    .sort();
  return createHash('sha256').update(JSON.stringify(input, keys)).digest('hex');
}

export async function existingPlan(db: PrismaService, input: PlanInput, hash: string) {
  const row = await db.actionItem.findFirst({
    where: { creatorUserId: requestContext.requireUser(), clientMsgId: input.client_msg_id },
  });
  if (row && (row.createPayloadHash !== hash || row.storeId !== input.store_id))
    throw new ConflictException('该提交标识已用于其他内容，请核对已创建的计划');
  return row;
}

export async function insertPlan(
  db: PrismaService,
  people: InspectionAccess,
  tags: TagRelationsService,
  input: PlanInput,
  hash: string,
  reviewer: { userId: string; name: string },
) {
  const roster = await people.roster(input.store_id);
  const target = roster.assignees.find((p) => p.user_id === input.assignee_user_id);
  if (!target) throw new ConflictException('执行人已不可选，请刷新后重选');
  const category = await db.tagCategory.findFirst({
    where: { id: input.category_id, workstream: 'B' },
    select: { id: true },
  });
  if (!category) throw new BadRequestException('请选择有效的巡查分类');
  const action = await db.actionItem.create({
    data: {
      tenantId: requestContext.requireTenant(),
      storeId: input.store_id,
      actionType: input.action_type,
      sourceType: 'MANUAL',
      sourceId: null,
      clientMsgId: input.client_msg_id,
      createPayloadHash: hash,
      creatorUserId: reviewer.userId,
      creatorNameSnapshot: reviewer.name,
      reviewerUserId: reviewer.userId,
      reviewerNameSnapshot: reviewer.name,
      assigneeUserId: target.user_id,
      assigneeNameSnapshot: target.name,
      title: input.title,
      description: input.description,
      categoryId: category.id,
      riskLevel: input.risk_level,
      freeKeywords: input.free_keywords,
      evidenceImageUrls: input.evidence_image_urls,
      deadlineAt: input.deadline_at,
      originalDeadlineAt: input.deadline_at,
    },
  });
  if (input.tag_item_ids.length) await tags.attach('ACTION_ITEM', action.id, input.tag_item_ids);
  await dispatchEvent(db, action, roster.managerUserId);
  return action;
}
