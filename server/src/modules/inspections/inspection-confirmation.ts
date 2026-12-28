import { ConfigService } from '@nestjs/config';
import { ConflictException, Injectable } from '@nestjs/common';
import { ActionItem } from '@prisma/client';
import { z } from 'zod';
import { PrismaService, Models } from '../../infra/prisma/prisma.service';
import { Confirmations, CreationAdapter, staleConfirmation } from '../actions/confirmations';
import { insertActionTags } from '../actions/copy-tags';
import { currentPermissions } from '../permissions/candidate-source';
import { denied } from '../permissions/authorization-errors';
import { InspectionAccess, validatePeople } from './inspection-access';
import { validateEvidence } from './inspection-editor';
import { confirmation } from './inputs';
import { dispatchEvents } from './dispatch';

type Input = z.output<typeof confirmation>;
@Injectable()
export class InspectionConfirmation {
  constructor(
    private readonly config: ConfigService,
    private readonly db: PrismaService,
    private readonly access: InspectionAccess,
    private readonly confirmations: Confirmations,
  ) {
    confirmations.register('inspection.confirm', (input) => {
      if (input.operation !== 'inspection.confirm') staleConfirmation();
      return this.adapter(input.source_id, input.payload.decisions);
    });
  }
  async confirm(id: string, input: Input) {
    const ids = await this.confirmations.commit(
      'confirmation_id' in input ? input.confirmation_id : null,
      { operation: 'inspection.confirm', source_id: id, payload: { decisions: input.decisions } },
    );
    return { inspection_id: id, action_ids: ids };
  }
  private adapter(id: string, decisions: Input['decisions']): CreationAdapter {
    return {
      access: async () => [(await this.access.owned(id, 'inspection.confirm')).storeId],
      claim: async (_tx, version) => {
        const { revision } = z.object({ revision: z.bigint() }).parse(version);
        if (!(await this.db.claimInspection(id, revision))) staleConfirmation();
      },
      draft: (tx, claimed) => this.draft(tx, id, decisions, claimed),
    };
  }
  private async draft(
    tx: Models,
    id: string,
    decisions: Input['decisions'],
    claimed: boolean,
  ): Promise<import('../actions/confirmations').Draft> {
    const row = await this.access.owned(id, 'inspection.confirm');
    if (row.aiStatus !== (claimed ? 'CONFIRMED' : 'PENDING_CONFIRM')) staleConfirmation();
    const cards = await tx.inspectionCard.findMany({
      where: { sessionId: id, cardStatus: { not: 'DISCARDED' } },
      include: { targets: { orderBy: { membershipId: 'asc' } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const targets = [...new Set(cards.flatMap((c) => c.targets.map((t) => t.membershipId)))];
    if (targets.length && !(await currentPermissions(tx))('inspection.evaluate')) denied();
    const byId = new Map(cards.filter((c) => c.generateAction).map((c) => [c.id, c]));
    if (
      byId.size !== decisions.length ||
      new Set(decisions.map((d) => d.card_id)).size !== decisions.length
    )
      staleConfirmation();
    for (const card of cards) {
      if (card.cardStatus !== 'PENDING_CONFIRM' || card.actionItemId) staleConfirmation();
      validateEvidence(row, z.array(z.string()).parse(card.evidenceImageUrls));
    }
    const items = decisions.map((d) => {
      const card = byId.get(d.card_id);
      if (!card?.suggestedActionType) staleConfirmation();
      if (card.suggestedActionType === 'ACTION_PLAN' && !card.deadlineAt)
        throw new ConflictException('请先选择行动计划复盘日');
      if (
        card.suggestedActionType !== 'COMPLIANCE_FIX' &&
        d.reviewer_membership_id !== row.supervisorMembershipId
      )
        staleConfirmation();
      return {
        action_type: card.suggestedActionType,
        source_ids: [card.id],
        title: card.summary,
        description: card.summary,
        deadline_at: card.deadlineAt,
        assignee_membership_id: d.assignee_membership_id,
        reviewer_membership_id: d.reviewer_membership_id,
      };
    });
    const tags = await tx.bizTagRelation.findMany({
      where: { bizType: 'INSPECTION_CARD', bizId: { in: cards.map((c) => c.id) } },
      orderBy: [{ bizId: 'asc' }, { tagItemId: 'asc' }],
    });
    return {
      // The database advances revision exactly once on our successful claim.
      version: { revision: row.revision - (claimed ? 1n : 0n), cards, tags, images: row.imageUrls },
      related: targets,
      items,
      validate: async (check) => {
        await validatePeople(tx, row.storeId, check, targets);
      },
      write: async (roles, _check, dispatches) => {
        const created = new Map<string, ActionItem>();
        for (const [index, item] of items.entries()) {
          const card = byId.get(item.source_ids[0])!;
          const action = await tx.actionItem.create({
            data: {
              tenantId: row.tenantId,
              storeId: row.storeId,
              sourceType: 'INSPECTION',
              sourceId: card.id,
              categoryId: card.categoryId,
              actionType: item.action_type,
              title: item.title,
              description: item.description,
              riskLevel: card.riskLevel,
              freeKeywords: z.array(z.string()).parse(card.freeKeywords),
              evidenceImageUrls: z.array(z.string()).parse(card.evidenceImageUrls),
              deadlineAt: card.deadlineAt,
              originalDeadlineAt: card.deadlineAt,
              ...roles[index],
            },
          });
          created.set(card.id, action);
        }
        // Copy the exact tag snapshots bound to this draft. Archive-only cards have no action.
        const actionTags = tags.flatMap(({ bizId, tagItemId, tagNameSnapshot }) => {
          const action = created.get(bizId);
          return action ? [{ actionId: action.id, tagItemId, tagNameSnapshot }] : [];
        });
        await insertActionTags(this.db, actionTags);
        const actions = [...created.values()];
        dispatches.push(...(await dispatchEvents(tx, actions, this.config)));
        for (const card of cards) {
          // Use the task's verified identity at dispatch. Later transfers only change the task.
          const action = created.get(card.id);
          const updated = await tx.inspectionCard.updateMany({
            where: {
              id: card.id,
              sessionId: id,
              cardStatus: 'PENDING_CONFIRM',
              actionItemId: null,
            },
            data: {
              cardStatus: 'CONFIRMED',
              actionItemId: action?.id ?? null,
              ...(action
                ? {
                    assigneeMembershipId: action.assigneeMembershipId,
                    assigneeAccountId: action.assigneeAccountId,
                    assigneeNameSnapshot: action.assigneeNameSnapshot,
                  }
                : {}),
            },
          });
          if (updated.count !== 1) staleConfirmation();
        }
        return actions.map((action) => action.id);
      },
    };
  }
}
