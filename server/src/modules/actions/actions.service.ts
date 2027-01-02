import { businessAccess } from '../permissions/business-v2';
import { taskDuties, localCandidates } from '../permissions/eligibility';
import { ConfigService } from '@nestjs/config';
import { capabilities, open } from './action-access';
import { denied } from '../permissions/authorization-errors';
import { currentPermissions } from '../permissions/candidate-source';
import { ConflictException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { ReportWork, Evidence, project, revisionConflict } from '../memos/report-work';
import { ActionReader } from './action-reader';
import { latestVerification } from './action-access';
import { Verification, verificationOperation, operator, unchanged } from './verification';
import { verificationEvent } from './verification-event';

@Injectable()
export class ActionsService {
  constructor(
    private readonly config: ConfigService,
    private readonly db: PrismaService,
    private readonly work: ReportWork,
    private readonly files: Evidence,
    private readonly reader: ActionReader,
  ) {}
  async verify(id: string, input: Verification) {
    const { before, op } = await this.db.$transaction(
      async (tx) => {
        const before = await tx.actionItem.findFirstOrThrow({ where: { id } });
        const { op } = verificationOperation(before, input);
        await this.work.store(tx, op, before.storeId);
        return { before, op };
      },
      { isolationLevel: 'RepeatableRead' },
    );
    const keys = 'image_urls' in input ? input.image_urls : [];
    await this.files.verify('ACTION', keys, before.storeId, op, id);
    if (
      businessAccess() &&
      before.actionType === 'COMPLIANCE_FIX' &&
      (input.type === 'SUBMIT_VERIFY' || input.type === 'REJECT')
    ) {
      const pending = input.type === 'SUBMIT_VERIFY';
      const duty = taskDuties.COMPLIANCE_FIX[pending ? 'review' : 'execute'];
      const targets = [pending ? before.reviewerMembershipId : before.assigneeMembershipId];
      await localCandidates(this.db, duty, [before.storeId], undefined, targets);
      await localCandidates(
        this.db,
        ['notification.read', ...duty],
        [before.storeId],
        undefined,
        targets,
      );
    }
    await this.work.write(
      op,
      before.storeId,
      [before.assigneeMembershipId, before.reviewerMembershipId],
      async (tx, _, name) => {
        const row = await tx.actionItem.findFirst({
          where: unchanged(before),
          include: { logs: latestVerification },
        });
        if (!row) revisionConflict('待办已变化，请刷新');
        const { status } = verificationOperation(row, input);
        if (
          (input.type === 'APPROVE' || input.type === 'REJECT') &&
          row.logs[0]?.logType !== 'SUBMIT_VERIFY'
        )
          throw new ConflictException('没有可复核的提交，请刷新后核对');
        const result = await tx.actionItem.updateMany({
          where: unchanged(row),
          data: {
            status,
            closeReason: status === 'CLOSED' ? input.content_text : null,
            completedAt: status === 'DONE' ? new Date() : null,
          },
        });
        if (result.count !== 1) revisionConflict('待办已变化，请刷新');
        const log = await tx.actionItemLog.create({
          data: {
            ...operator(name),
            actionItemId: id,
            logType:
              input.type === 'COMPLETE'
                ? 'PROGRESS'
                : input.type === 'SUBMIT_PREP'
                  ? 'SUBMIT_VERIFY'
                  : input.type,
            meta:
              input.type === 'COMPLETE'
                ? {
                    operation:
                      row.actionType === 'ACTION_PLAN' ? 'REVIEW_COMPLETE' : 'DIRECT_COMPLETE',
                  }
                : undefined,
            contentText: input.content_text,
            imageUrls: keys,
          },
        });
        if (
          row.actionType === 'COMPLIANCE_FIX' &&
          (input.type === 'SUBMIT_VERIFY' || input.type === 'REJECT')
        )
          await verificationEvent(tx, row, input.type, log.createdAt, this.config);
      },
    );
    return project([id], () => this.reader.detail(id));
  }

  async progress(id: string, contentText: string) {
    const start = await this.db.actionItem.findFirstOrThrow({ where: { id } });
    await this.work.write('action.plan.progress', start.storeId, [], async (tx, _, name) => {
      const row = await tx.actionItem.findFirst({ where: unchanged(start) });
      if (!row) revisionConflict('待办已变化，请刷新');
      if (row.actionType !== 'ACTION_PLAN' || !open(row))
        throw new ConflictException('仅未结行动计划可追加进展');
      const allowed = capabilities(row, await currentPermissions(tx), false, new Date());
      if (!allowed.includes('action.plan.progress')) denied('BUSINESS_CONDITION_DENIED');
      await tx.actionItemLog.create({
        data: { ...operator(name), actionItemId: id, logType: 'PROGRESS', contentText },
      });
    });
    return project([id], () => this.reader.detail(id));
  }
}
