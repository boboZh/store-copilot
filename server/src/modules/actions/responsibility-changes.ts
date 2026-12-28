import { Injectable, BadRequestException, ConflictException } from '@nestjs/common';
import { ActionItem, Prisma } from '@prisma/client';
import { ReportWork, project, revisionConflict } from '../memos/report-work';
import { denied } from '../permissions/authorization-errors';
import { ActionReader } from './action-reader';
import { open, reviewerReceipt, reviewDue } from './action-access';
import { verifiedSources } from './action-sources';
import { operator, unchanged } from './verification';
import { Assignees } from './assignees';
import { TransferInput, DeferInput } from './inputs';

import { requestContext } from '../../common/context/request-context';
import { Models, PrismaService } from '../../infra/prisma/prisma.service';
import { candidateChanged } from '../organization/defaults';
import { currentPermissions } from '../permissions/candidate-source';
import { localCandidates, taskDuties } from '../permissions/eligibility';
import { VerifiedPeople } from '../permissions/verified-people';
export function executionDuty(row: ActionItem) {
  return row.actionType === 'SOP_SUGGESTION'
    ? taskDuties.SOP_SUGGESTION[row.sopSnapshot === null ? 'INSPECTION' : 'PROMOTED'].execute
    : taskDuties[row.actionType].execute;
}
@Injectable()
export class ResponsibilityChanges {
  constructor(
    private readonly db: PrismaService,
    private readonly work: ReportWork,
    private readonly assignees: Assignees,
    private readonly people: VerifiedPeople,
    private readonly reader: ActionReader,
  ) {}
  private async responsible(tx: Models, id: string, transfer: boolean) {
    const row = await tx.actionItem.findFirstOrThrow({ where: { id } });
    const has = await currentPermissions(tx);
    const op = transfer
      ? has('action.transfer')
        ? 'action.transfer'
        : 'action.received.transfer'
      : 'action.defer';
    if (row.reviewerMembershipId !== requestContext.requireSubject().membershipId || !has(op))
      denied();
    if (op === 'action.received.transfer' && !(await reviewerReceipt(tx, row)))
      denied('BUSINESS_CONDITION_DENIED');
    if (!open(row)) throw new ConflictException('待办已闭环');
    if (!transfer && row.actionType === 'SOP_SUGGESTION')
      throw new ConflictException('该待办不支持延期');
    const stores = (await verifiedSources(tx, [row])).get(row.id);
    if (!stores || (row.sopSnapshot !== null && !has('sop.read')))
      denied('BUSINESS_CONDITION_DENIED');
    await this.work.stores(tx, op, stores);
    return { row, stores, op } as const;
  }
  options(id: string) {
    return this.assignees.list(async (tx) => {
      const { row, stores } = await this.responsible(tx, id, true);
      return {
        stores,
        duty: executionDuty(row),
        exclude: row.assigneeMembershipId,
        data: {
          version: row.revision.toString(),
          current_assignee: {
            membership_id: row.assigneeMembershipId,
            name: row.assigneeNameSnapshot,
          },
        },
      };
    });
  }
  async change(id: string, input: TransferInput | DeferInput) {
    const target = 'assignee_membership_id' in input ? input.assignee_membership_id : null;
    const before = await this.db.$transaction(
      async (tx) => {
        const access = await this.responsible(tx, id, !!target);
        const { row, stores } = access;
        if ('version' in input && input.version !== row.revision.toString()) stale();
        if (target) {
          if (
            target === row.assigneeMembershipId ||
            !(await localCandidates(tx, executionDuty(row), stores, undefined, [target])).length
          )
            candidateChanged();
        }
        return {
          ...access,
          profile: target
            ? await tx.businessProfile.findFirstOrThrow({ where: { membershipId: target } })
            : null,
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
    const check = before.profile ? await this.people.check([before.profile]) : null;
    await this.work.write(
      before.op,
      before.row.storeId,
      [before.row.assigneeMembershipId, ...(target ? [target] : [])],
      async (tx, _, name) => {
        const { row, stores, op } = await this.responsible(tx, id, !!target);
        if (
          row.revision !== before.row.revision ||
          op !== before.op ||
          stores.join() !== before.stores.join()
        )
          stale();
        const save = async (
          data: Prisma.ActionItemUncheckedUpdateManyInput,
          logType: 'TRANSFER' | 'DEFER',
          contentText: string,
          meta: Prisma.InputJsonObject,
        ) => {
          if ((await tx.actionItem.updateMany({ where: unchanged(row), data })).count !== 1)
            stale();
          await tx.actionItemLog.create({
            data: {
              ...operator(name),
              actionItemId: id,
              logType,
              contentText,
              meta: {
                ...meta,
                storeId: row.storeId,
                operator: { membershipId: requestContext.requireSubject().membershipId, name },
                previousStatus: row.status,
                previousRevision: row.revision.toString(),
              },
            },
          });
        };
        if ('assignee_membership_id' in input) {
          if (
            !target ||
            !check ||
            input.version !== row.revision.toString() ||
            target === row.assigneeMembershipId
          )
            stale();
          await this.people.current(tx, check);
          const member = check.members.get(target);
          const candidates = await localCandidates(tx, executionDuty(row), stores, {
            tenantId: row.tenantId,
            members: check.members,
          });
          if (!member || !candidates.some((c) => c.membershipId === target)) candidateChanged();
          return save(
            {
              assigneeMembershipId: target,
              assigneeAccountId: member.accountId,
              assigneeNameSnapshot: member.displayName,
            },
            'TRANSFER',
            input.content_text,
            {
              kind: 'ASSIGNEE',
              from: {
                membershipId: row.assigneeMembershipId,
                accountId: row.assigneeAccountId,
                name: row.assigneeNameSnapshot,
              },
              to: { membershipId: target, accountId: member.accountId, name: member.displayName },
            },
          );
        }
        validateDeferral(row, input);
        return save(
          { deadlineAt: input.deadline_at, deferCount: { increment: 1 } },
          'DEFER',
          input.reason ?? '延期',
          {
            previousDeadlineAt: row.deadlineAt?.toISOString() ?? null,
            deadlineAt: input.deadline_at.toISOString(),
            reason: input.reason ?? null,
            ...(input.review_conclusion ? { review_conclusion: input.review_conclusion } : {}),
          },
        );
      },
      before.stores,
    );
    return project([id], () => this.reader.detail(id));
  }
}
function stale(): never {
  revisionConflict('任务信息已变化，请刷新后重新确认');
}
function validateDeferral(action: ActionItem, input: DeferInput) {
  if (reviewDue(action, new Date())) {
    if (!input.review_conclusion || !input.reason)
      throw new BadRequestException('请分别填写复盘结论和延期原因');
  } else if (input.review_conclusion)
    throw new BadRequestException('当前任务未到复盘日或无需复盘，请刷新后核对');
  if (action.riskLevel === 'FOOD_SAFETY_REDLINE' && !input.reason)
    throw new BadRequestException('食安红线任务必须填写延期原因');
  if (action.deadlineAt && input.deadline_at <= action.deadlineAt)
    throw new ConflictException('延期时间须晚于当前期限，请重新核对');
}
