import { AiQueue } from '../ai/ai-queue';
import { ConflictException, Injectable } from '@nestjs/common';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCode } from '../../common/exceptions/error-code.enum';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { Evidence, ReportWork, project } from '../memos/report-work';
import { denied } from '../permissions/authorization-errors';
import { Submission } from './inputs';
import { InspectionReader } from './inspection-reader';

@Injectable()
export class InspectionsService {
  constructor(
    private readonly db: PrismaService,
    private readonly work: ReportWork,
    private readonly reader: InspectionReader,
    private readonly files: Evidence,
    private readonly queue: AiQueue,
  ) {}
  async retry(id: string) {
    const actor = requestContext.requireSubject();
    const row = await this.db.inspectionSession.findFirstOrThrow({ where: { id } });
    if (row.supervisorMembershipId !== actor.membershipId) denied('BUSINESS_CONDITION_DENIED');
    await this.work.write('inspection.ai.retry', row.storeId, [], async (tx, store, name) => {
      await this.work.store(tx, 'inspection.create', row.storeId);
      await this.work.store(tx, 'inspection.read', row.storeId);
      if (row.aiStatus !== 'FAILED') throw new ConflictException('解析状态已变化，请刷新');
      const updated = await tx.inspectionSession.updateMany({
        where: {
          id,
          storeId: store.id,
          supervisorMembershipId: actor.membershipId,
          aiStatus: 'FAILED',
          aiRetryCount: row.aiRetryCount,
        },
        data: {
          aiStatus: 'PROCESSING',
          aiRetryCount: { increment: 1 },
          aiRoleId: actor.roleId,
          aiGrantId: actor.grantId!,
          aiOperation: 'inspection.ai.retry',
          aiActorMembershipId: actor.membershipId,
          aiActorAccountId: actor.accountId,
          aiActorNameSnapshot: name,
        },
      });
      if (!updated.count) throw new ConflictException('解析状态已变化，请刷新');
    });
    await this.queue.publish('B', id, row.aiRetryCount + 1);
    return project([id], () => this.reader.detail(id));
  }

  async submit(input: Submission) {
    const a = requestContext.requireSubject();
    const {
      store_id: storeId,
      client_msg_id: clientMsgId,
      raw_text: rawText,
      image_urls: imageUrls,
      inspect_mode: inspectMode,
    } = input;
    const replay = () =>
      this.db.$transaction(
        async (tx) => {
          await this.work.store(tx, 'inspection.create', storeId);
          const row = await tx.inspectionSession.findFirst({ where: { clientMsgId } });
          if (!row) return null;
          if (row.submittedByMembershipId !== a.membershipId) denied();
          if (
            row.storeId !== storeId ||
            row.rawText !== rawText ||
            row.submittedInspectMode !== inspectMode ||
            JSON.stringify(row.imageUrls) !== JSON.stringify(imageUrls)
          )
            throw new ConflictException('相同提交标识的巡查内容不一致');
          if (row.supervisorMembershipId !== a.membershipId)
            throw new BusinessException(ErrorCode.INSPECTION_TRANSFERRED, '巡查已移交', 409);
          return row.id;
        },
        { isolationLevel: 'RepeatableRead' },
      );
    let id = await replay();
    if (!id) {
      try {
        await this.files.verify('INSPECTION', imageUrls, storeId, 'inspection.create', null);
        id = await this.work.write('inspection.create', storeId, [], async (tx, store, name) => {
          const owner = await tx.businessProfile.findFirst({
            where: { membershipId: a.membershipId, accessStatus: 'ACTIVE', removedAt: null },
          });
          if (!owner) denied('BUSINESS_CONDITION_DENIED');
          const row = await tx.inspectionSession.create({
            data: {
              tenantId: a.tenantId,
              clientMsgId,
              storeId,
              storeLifecycleSnapshot: store.lifecycleStage,
              imageUrls,
              rawText,
              inspectMode,
              submittedInspectMode: inspectMode,
              supervisorMembershipId: a.membershipId,
              supervisorAccountId: a.accountId,
              supervisorNameSnapshot: name,
              submittedByMembershipId: a.membershipId,
              submittedByAccountId: a.accountId,
              submittedByNameSnapshot: name,
              aiRoleId: a.roleId,
              aiGrantId: a.grantId!,
              aiOperation: 'inspection.create',
              aiActorMembershipId: a.membershipId,
              aiActorAccountId: a.accountId,
              aiActorNameSnapshot: name,
            },
          });
          return row.id;
        });
        await this.queue.publish('B', id, 0);
      } catch (error) {
        id = await replay();
        if (!id) throw error;
      }
    }
    const session = id;
    return project([session], () => this.reader.detail(session));
  }
}
