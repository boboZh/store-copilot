import {
  ConflictException,
  ForbiddenException,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import { InspectionSession, Prisma } from '@prisma/client';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCode } from '../../common/exceptions/error-code.enum';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AiQueue } from '../ai/ai-queue';
import { FilesService } from '../files/files.service';
import { StoreAccessService } from '../permissions/store-access.service';
import { Submission } from './inputs';
import { InspectionReader } from './inspection-reader';
import { InspectionAccess } from './inspection-access';

@Injectable()
export class InspectionsService {
  private readonly log = new Logger(InspectionsService.name);
  constructor(
    private readonly db: PrismaService,
    private readonly stores: StoreAccessService,
    private readonly access: InspectionAccess,
    private readonly reader: InspectionReader,
    private readonly files: FilesService,
    private readonly queue: AiQueue,
  ) {}

  private publish(row: Pick<InspectionSession, 'id' | 'aiRetryCount'>) {
    void this.queue
      .enqueue('B', row.id, row.aiRetryCount)
      .catch(() => this.log.warn('巡查已受理，等待巡检补投'));
    return this.reader.detail(row.id);
  }
  private replay(row: InspectionSession, input: Submission) {
    if (row.submittedByUserId !== requestContext.requireUser())
      throw new ForbiddenException('不可重放他人的巡查');
    if (
      row.storeId !== input.store_id ||
      row.submittedInspectMode !== input.inspect_mode ||
      row.rawText !== input.raw_text ||
      JSON.stringify(row.imageUrls) !== JSON.stringify(input.image_urls)
    )
      throw new ConflictException('提交标识对应的巡查内容不一致');
    if (row.supervisorUserId !== row.submittedByUserId) {
      throw new BusinessException(
        ErrorCode.INSPECTION_TRANSFERRED,
        '巡查已移交',
        HttpStatus.CONFLICT,
      );
    }
    return this.reader.detail(row.id);
  }
  async submit(input: Submission) {
    await this.stores.requireStore(input.store_id, 'B');
    const where = { clientMsgId: input.client_msg_id };
    const existing = await this.db.inspectionSession.findFirst({ where });
    if (existing) return this.replay(existing, input);
    await this.files.verifyUploads('INSPECTION', input.image_urls);
    const user = requestContext.requireUser();
    let created;
    try {
      created = await this.db.$transaction(
        async () => {
          const store = await this.stores.requireStore(input.store_id, 'B');
          const { bindings } = await this.stores.current();
          const role = bindings.find((b) => b.roleCode === 'SUPERVISOR');
          if (!role) throw new ForbiddenException('仅管辖督导可提交巡查');
          return this.db.inspectionSession.create({
            data: {
              tenantId: requestContext.requireTenant(),
              ...where,
              submittedByUserId: user,
              supervisorUserId: user,
              supervisorNameSnapshot: role.userNameSnapshot,
              storeId: store.id,
              storeLifecycleSnapshot: store.lifecycleStage,
              imageUrls: input.image_urls,
              rawText: input.raw_text,
              inspectMode: input.inspect_mode,
              submittedInspectMode: input.inspect_mode,
            },
          });
        },
        { isolationLevel: 'RepeatableRead' },
      );
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002')
        throw error;
      const winner = await this.db.inspectionSession.findFirst({ where });
      if (!winner) throw error;
      return this.replay(winner, input);
    }
    return this.publish(created);
  }
  async retry(id: string) {
    const next = await this.db.$transaction(async () => {
      const row = await this.access.owned(id);
      await this.stores.requireStore(row.storeId, 'B');
      const [batch] = await this.db.inspectionSession.updateManyAndReturn({
        where: {
          id,
          storeId: row.storeId,
          aiStatus: 'FAILED',
          supervisorUserId: row.supervisorUserId,
          aiRetryCount: row.aiRetryCount,
        },
        data: {
          aiStatus: 'PROCESSING',
          aiRetryCount: { increment: 1 },
          aiBatchStartedAt: new Date(),
          aiExecutionStartedAt: null,
          aiAttemptCount: 0,
          aiErrorMsg: null,
        },
        select: { id: true, aiRetryCount: true },
      });
      if (!batch) throw new ConflictException('仅可重试解析失败的巡查');
      return batch;
    });
    return this.publish(next);
  }
}
