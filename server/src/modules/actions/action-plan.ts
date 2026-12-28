import { ConfigService } from '@nestjs/config';
import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { Models } from '../../infra/prisma/prisma.service';
import { ReportWork, Evidence, project } from '../memos/report-work';
import { taskDuties } from '../permissions/eligibility';
import { currentPermissions } from '../permissions/candidate-source';
import { denied } from '../permissions/authorization-errors';
import { TagRelationsService } from '../tags/tag-relations.service';
import { dispatchEvent } from '../inspections/dispatch';
import { ActionReader } from './action-reader';
import { confirmedPlan } from './confirmation-input';
import { Confirmations, CreationAdapter, digest } from './confirmations';
import { Assignees } from './assignees';
type PlanInput = Omit<z.output<typeof confirmedPlan>, 'confirmation_id'>;
@Injectable()
export class ActionPlan {
  constructor(
    private readonly config: ConfigService,
    private readonly work: ReportWork,
    private readonly assignees: Assignees,
    private readonly confirmations: Confirmations,
    private readonly evidence: Evidence,
    private readonly tags: TagRelationsService,
    private readonly reader: ActionReader,
  ) {
    confirmations.register('action.plan.create', (input) => {
      if (input.operation !== 'action.plan.create') throw new BadRequestException();
      return this.adapter(input.payload);
    });
  }
  async reviewer(tx: Models, storeId: string) {
    const reviewerMembershipId = requestContext.requireSubject().membershipId;
    const has = await currentPermissions(tx);
    if (!taskDuties.ACTION_PLAN.review.every(has)) denied();
    const actual = await tx.actionItem.findFirst({
      where: { storeId, actionType: 'ACTION_PLAN', reviewerMembershipId },
      select: { id: true },
    });
    if (!actual) denied('BUSINESS_CONDITION_DENIED');
  }
  options(store: string) {
    return this.assignees.list(async (tx) => {
      await this.work.store(tx, 'action.plan.create', store);
      await this.reviewer(tx, store);
      return { duty: taskDuties.ACTION_PLAN.execute, stores: [store], data: {} };
    });
  }
  async create(input: z.output<typeof confirmedPlan>) {
    const { confirmation_id, ...payload } = input;
    const ids = await this.confirmations.commit(confirmation_id, {
      operation: 'action.plan.create',
      source_id: null,
      payload,
    });
    return project(ids, () => this.reader.detail(ids[0]));
  }
  private adapter(input: PlanInput): CreationAdapter {
    const { client_msg_id, ...content } = input;
    const hash = digest(content);
    const actor = requestContext.requireSubject();
    return {
      access: async () => [input.store_id],
      afterScope: async (tx) => {
        if (input.reviewer_membership_id !== actor.membershipId)
          denied('BUSINESS_CONDITION_DENIED');
        await this.reviewer(tx, input.store_id);
      },
      prepare: () =>
        this.evidence.verify(
          'ACTION',
          input.evidence_image_urls,
          input.store_id,
          'action.plan.create',
          null,
        ),
      replay: async (tx) => {
        const existing = await tx.actionItem.findFirst({
          where: { creatorMembershipId: actor.membershipId, clientMsgId: client_msg_id },
        });
        if (!existing) return null;
        if (existing.createPayloadHash !== hash || existing.storeId !== input.store_id)
          throw new ConflictException('提交标识已用于其他内容');
        return [existing.id];
      },
      draft: async (tx) => {
        const category = await tx.tagCategory.findFirst({
          where: { id: input.category_id, workstream: 'B' },
          select: { id: true },
        });
        if (!category) throw new BadRequestException('请选择有效的巡查分类');
        // The relationship trigger snapshots the name at creation. Bind those same
        // names to the preview without changing the idempotency hash of the request.
        const tags = input.tag_item_ids.length
          ? await tx.tagItem.findMany({
              where: {
                id: { in: input.tag_item_ids },
                categoryId: category.id,
                status: 'ENABLED',
              },
              orderBy: { id: 'asc' },
              select: { id: true, name: true },
            })
          : [];
        if (tags.length !== input.tag_item_ids.length)
          throw new BadRequestException('标签已停用或与业务分类不符');
        const items = [{ ...input, source_ids: [] }];
        return {
          version: { hash, tags },
          items,
          write: async ([role], _check, dispatches) => {
            const plan = await tx.actionItem.create({
              data: {
                ...role,
                tenantId: actor.tenantId,
                storeId: input.store_id,
                categoryId: category.id,
                sourceType: 'MANUAL',
                sourceId: null,
                actionType: input.action_type,
                clientMsgId: client_msg_id,
                createPayloadHash: hash,
                title: input.title,
                description: input.description,
                riskLevel: input.risk_level,
                freeKeywords: input.free_keywords,
                evidenceImageUrls: input.evidence_image_urls,
                deadlineAt: input.deadline_at,
                originalDeadlineAt: input.deadline_at,
              },
            });
            if (input.tag_item_ids.length)
              await this.tags.attach('ACTION_ITEM', plan.id, input.tag_item_ids);
            dispatches.push(...(await dispatchEvent(tx, plan, this.config)));
            return [plan.id];
          },
        };
      },
    };
  }
}
