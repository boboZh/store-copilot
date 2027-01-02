import { requestContext } from '../../common/context/request-context';
import { BadRequestException, Injectable } from '@nestjs/common';
import { InspectionSession } from '@prisma/client';
import { z } from 'zod';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { TagRelationsService } from '../tags/tag-relations.service';
import { project, ReportWork, revisionConflict } from '../memos/report-work';
import { currentPermissions } from '../permissions/candidate-source';
import { denied } from '../permissions/authorization-errors';
import { taskDuties } from '../permissions/eligibility';
import { VerifiedPeople } from '../permissions/verified-people';
import { candidateChanged } from '../organization/defaults';
import { cardInput, CardInput, CardPatch } from './inputs';
import { InspectionAccess, validatePeople } from './inspection-access';
import { InspectionReader } from './inspection-reader';
import { parse } from '../organization/inputs';

export function validateEvidence(row: InspectionSession, keys: string[]) {
  const allowed = new Set(z.array(z.string()).parse(row.imageUrls));
  if (keys.some((k) => !allowed.has(k))) throw new BadRequestException('仅可关联本次巡查的现场图');
}
function stale(): never {
  revisionConflict('巡查已变化，请刷新');
}
@Injectable()
export class InspectionEditor {
  constructor(
    private readonly db: PrismaService,
    private readonly access: InspectionAccess,
    private readonly reader: InspectionReader,
    private readonly tags: TagRelationsService,
    private readonly people: VerifiedPeople,
    private readonly work: ReportWork,
  ) {}
  add(sessionId: string, input: CardInput) {
    return this.save(sessionId, input);
  }
  update(sessionId: string, id: string, input: CardPatch) {
    return this.save(sessionId, input, id);
  }
  private async save(sessionId: string, input: CardPatch, id?: string) {
    const discard = input.card_status === 'DISCARDED';
    const op = discard
      ? 'inspection.card.discard'
      : id
        ? 'inspection.card.update'
        : 'inspection.card.create';
    const onlyDiscard = discard && Object.keys(input).length === 1;
    const before = await this.db.$transaction(
      async (tx) => {
        const session = await this.access.owned(sessionId, op);
        if (session.aiStatus !== 'PENDING_CONFIRM' && (id || session.aiStatus !== 'FAILED'))
          stale();
        const current = id ? await this.reader.card(sessionId, id) : undefined;
        if (current && current.card_status !== 'PENDING_CONFIRM') stale();
        const has = await currentPermissions(tx);
        if (discard && !onlyDiscard && !has('inspection.card.update')) denied();
        const next = onlyDiscard
          ? null
          : parse(cardInput, {
              ...(current && {
                category_id: current.category_id,
                tag_item_ids: current.tag_item_ids,
                free_keywords: current.free_keywords,
                risk_level: current.risk_level,
                summary: current.summary,
                generate_action: current.generate_action,
                suggested_action_type: current.suggested_action_type,
                assignee_membership_id: current.assignee_membership_id,
                target_membership_ids: current.target_membership_ids,
                deadline_at: current.deadline_at?.toISOString() ?? null,
                evidence_image_urls: current.evidence_image_urls,
              }),
              ...Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'card_status')),
              ...(input.deadline_at && { deadline_at: input.deadline_at.toISOString() }),
            });
        if (
          next &&
          (next.target_membership_ids.length || current?.target_membership_ids.length) &&
          !has('inspection.evaluate')
        )
          denied();
        if (next && next.generate_action && !next.suggested_action_type)
          throw new BadRequestException('请选择待办类型');
        if (
          next &&
          current?.suggested_action_type !== 'ACTION_PLAN' &&
          next.suggested_action_type === 'ACTION_PLAN' &&
          input.deadline_at === undefined
        )
          next.deadline_at = null;
        if (next) validateEvidence(session, next.evidence_image_urls);
        const ids = new Set(next?.target_membership_ids);
        if (next?.generate_action && next.assignee_membership_id)
          ids.add(next.assignee_membership_id);
        const rows = await tx.businessProfile.findMany({
          where: { membershipId: { in: [...ids] } },
        });
        if (rows.length !== ids.size) candidateChanged();
        return { session, next, current, rows };
      },
      { isolationLevel: 'RepeatableRead' },
    );
    const { session, next, current } = before;
    const check = await this.people.check(before.rows);
    if (requestContext.requireSubject().platform && next) {
      await validatePeople(this.db, session.storeId, check, next.target_membership_ids);
      const type = next.generate_action ? next.suggested_action_type : null;
      if (type && next.assignee_membership_id) {
        const duty =
          type === 'SOP_SUGGESTION' ? taskDuties.SOP_SUGGESTION.INSPECTION : taskDuties[type];
        await validatePeople(
          this.db,
          session.storeId,
          check,
          [next.assignee_membership_id],
          duty.execute,
        );
      }
    }
    const cardId = await this.work.write(
      op,
      session.storeId,
      [...check.members.keys()],
      async (tx) => {
        const row = await this.access.owned(sessionId, op);
        const has = await currentPermissions(tx);
        if (row.revision !== session.revision) stale();
        if (discard && !onlyDiscard && !has('inspection.card.update')) denied();
        if (
          next &&
          (next.target_membership_ids.length || current?.target_membership_ids.length) &&
          !has('inspection.evaluate')
        )
          denied();
        const changed = await tx.inspectionSession.updateMany({
          where: {
            id: sessionId,
            supervisorMembershipId: row.supervisorMembershipId,
            aiStatus: row.aiStatus,
            revision: session.revision,
          },
          data: {
            aiStatus: 'PENDING_CONFIRM',
            aiErrorMsg: null,
            inspectMode: row.inspectMode ?? 'REMOTE',
          },
        });
        if (!changed.count) stale();
        const where = { sessionId, id, cardStatus: 'PENDING_CONFIRM' as const };
        if (!next) {
          if (
            !id ||
            !(await tx.inspectionCard.updateMany({ where, data: { cardStatus: 'DISCARDED' } }))
              .count
          )
            stale();
          return id;
        }
        validateEvidence(row, next.evidence_image_urls);
        await this.people.current(tx, check);
        const targets = await validatePeople(tx, row.storeId, check, next.target_membership_ids);
        const type = next.generate_action ? next.suggested_action_type : null;
        const duties =
          type === 'SOP_SUGGESTION'
            ? taskDuties.SOP_SUGGESTION.INSPECTION
            : type
              ? taskDuties[type]
              : null;
        const member =
          duties && next.assignee_membership_id
            ? (
                await validatePeople(
                  tx,
                  row.storeId,
                  check,
                  [next.assignee_membership_id],
                  duties.execute,
                )
              )[0]
            : null;
        const data = {
          categoryId: next.category_id,
          summary: next.summary,
          freeKeywords: next.free_keywords,
          riskLevel: next.risk_level,
          generateAction: next.generate_action,
          suggestedActionType: type,
          deadlineAt: type ? next.deadline_at : null,
          evidenceImageUrls: next.evidence_image_urls,
          ...(input.assignee_membership_id !== undefined
            ? {
                assigneeMembershipId: member?.membershipId ?? null,
                assigneeAccountId: member?.accountId ?? null,
                assigneeNameSnapshot: member?.nameSnapshot ?? null,
              }
            : {}),
        };
        let cardId: string;
        if (id) {
          const saved = await tx.inspectionCard.updateMany({
            where,
            data: { ...data, cardStatus: input.card_status },
          });
          if (!saved.count) stale();
          cardId = id;
          if (input.category_id || input.tag_item_ids) {
            await tx.bizTagRelation.deleteMany({
              where: {
                bizId: id,
                bizType: 'INSPECTION_CARD',
                tagItemId: { notIn: next.tag_item_ids },
              },
            });
            await this.tags.attach('INSPECTION_CARD', id, next.tag_item_ids);
          } else await this.tags.requireEnabled(next.category_id, next.tag_item_ids);
          if (input.target_membership_ids)
            await tx.inspectionCardTarget.deleteMany({
              where: { cardId: id, membershipId: { notIn: next.target_membership_ids } },
            });
        } else {
          const created = await tx.inspectionCard.create({
            data: { tenantId: row.tenantId, sessionId, ...data, extractedEntities: {} },
          });
          cardId = created.id;
          await this.tags.attach('INSPECTION_CARD', cardId, next.tag_item_ids, next.free_keywords);
        }
        const added = targets.filter(
          (t) => !current?.target_membership_ids.includes(t.membershipId),
        );
        if (added.length)
          await tx.inspectionCardTarget.createMany({
            data: added.map((t) => ({ ...t, tenantId: row.tenantId, cardId })),
          });
        return cardId;
      },
    );
    return project([cardId], () =>
      this.db.$transaction(
        async () => {
          await this.access.owned(sessionId);
          return this.reader.card(sessionId, cardId);
        },
        { isolationLevel: 'RepeatableRead' },
      ),
    );
  }
}
