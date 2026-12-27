import { ConflictException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { Prisma, VoiceMemo } from '@prisma/client';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCode } from '../../common/exceptions/error-code.enum';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AiQueue } from '../ai/ai-queue';
import { FilesService } from '../files/files.service';
import { StoreAccessService } from '../permissions/store-access.service';
import { convertible, memoPeople } from './memo-people';
import { ManualCard, Submission } from './memo-inputs';
import { MemoReader } from './memo-reader';
import { handoverMember, MemoWriter } from './memo-writer';

function replay(memo: VoiceMemo, input: Submission) {
  if (memo.creatorUserId !== requestContext.requireUser())
    throw new ForbiddenException('无权重放他人的记事');
  if (
    memo.storeId !== input.store_id ||
    memo.contentText !== input.content_text ||
    memo.handoverTargetUserId !== input.handover_target_user_id ||
    JSON.stringify(memo.imageUrls) !== JSON.stringify(input.image_urls)
  )
    throw new ConflictException('相同提交标识的记事内容不一致');
  return memo.id;
}

@Injectable()
export class MemosService {
  private readonly logger = new Logger(MemosService.name);
  constructor(
    private readonly db: PrismaService,
    private readonly access: StoreAccessService,
    private readonly files: FilesService,
    private readonly queue: AiQueue,
    private readonly writer: MemoWriter,
    private readonly reader: MemoReader,
  ) {}

  private publish(memo: Pick<VoiceMemo, 'id' | 'aiRetryCount'>) {
    // The durable pending record is also the watchdog's recovery source.
    void this.queue
      .enqueue('A', memo.id, memo.aiRetryCount)
      .catch(() => this.logger.warn('记事已受理，队列投递失败，等待巡检补投'));
  }

  private async insert(input: Submission) {
    const user = requestContext.requireUser();
    const store = await this.access.requireStore(input.store_id, 'A');
    const { bindings } = await this.access.current();
    const binding =
      bindings.find((b) => b.storeId === store.id && b.roleCode !== 'SUPERVISOR') ??
      bindings.find((b) => b.roleCode === 'SUPERVISOR');
    if (!binding) throw new ForbiddenException('无该门店的在职绑定');
    const target = input.handover_target_user_id;
    // Claim the unique client ID first. A concurrent winner must be replayed
    // before we can tell the client it is safe to change the recipient.
    const memo = await this.db.voiceMemo.create({
      data: {
        tenantId: requestContext.requireTenant(),
        clientMsgId: input.client_msg_id,
        storeId: store.id,
        storeLifecycleSnapshot: store.lifecycleStage,
        creatorUserId: user,
        creatorNameSnapshot: binding.userNameSnapshot,
        handoverTargetUserId: target,
        contentText: input.content_text,
        imageUrls: input.image_urls,
      },
      select: { id: true, aiRetryCount: true },
    });
    if (target && !(await this.writer.eligible(store.id, target))) {
      // Throwing rolls back the insert. No job has been published yet.
      throw new BusinessException(
        ErrorCode.HANDOVER_RECIPIENT_UNAVAILABLE,
        '交接接收人已不可选，请重新选择或舍弃原稿',
      );
    }
    return memo;
  }

  async submit(input: Submission) {
    await this.access.requireStore(input.store_id, 'A');
    const where = { clientMsgId: input.client_msg_id };
    const existing = await this.db.voiceMemo.findFirst({ where });
    if (existing) return this.reader.detail(replay(existing, input));
    await this.files.verifyUploads('MEMO', input.image_urls);
    let created;
    try {
      created = await this.db.$transaction(() => this.insert(input), {
        isolationLevel: 'RepeatableRead',
      });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002')
        throw error;
      // Read the concurrent winner outside the aborted transaction.
      const winner = await this.db.voiceMemo.findFirst({ where });
      if (!winner) throw error;
      return this.reader.detail(replay(winner, input));
    }
    this.publish(created);
    return this.reader.detail(created.id);
  }

  private async owned(id: string) {
    const memo = await this.db.voiceMemo.findFirstOrThrow({
      where: { id, creatorUserId: requestContext.requireUser() },
    });
    await this.access.requireStore(memo.storeId, 'A');
    return memo;
  }

  async retry(id: string) {
    const next = await this.db.$transaction(async () => {
      const memo = await this.owned(id);
      const [batch] = await this.db.voiceMemo.updateManyAndReturn({
        where: {
          id,
          storeId: memo.storeId,
          creatorUserId: memo.creatorUserId,
          aiStatus: 'FAILED',
          aiRetryCount: memo.aiRetryCount,
        },
        data: {
          aiStatus: 'PENDING',
          aiRetryCount: { increment: 1 },
          aiBatchStartedAt: new Date(),
          aiExecutionStartedAt: null,
          aiAttemptCount: 0,
          aiErrorMsg: null,
        },
        select: { id: true, aiRetryCount: true },
      });
      if (!batch) throw new ConflictException('仅可重试解析失败的记事');
      return batch;
    });
    this.publish(next);
    return this.reader.detail(id);
  }

  classify(id: string, input: ManualCard) {
    return this.db.$transaction(async () => {
      const memo = await this.owned(id);
      if (memo.aiStatus === 'PENDING') throw new ConflictException('记事仍在解析中');
      const updated = await this.db.voiceMemo.updateMany({
        where: {
          id,
          creatorUserId: memo.creatorUserId,
          aiStatus: memo.aiStatus,
          aiRetryCount: memo.aiRetryCount,
        },
        data: { aiStatus: memo.aiStatus === 'FAILED' ? 'MANUAL' : memo.aiStatus },
      });
      if (!updated.count) throw new ConflictException('记事状态已变更，请刷新');
      const card = await this.writer.create(memo, {
        categoryId: input.category_id,
        tagItemIds: input.tag_item_ids,
        freeKeywords: input.free_keywords,
        riskLevel: input.risk_level,
        summary: input.summary,
      });
      // Even an author must be a current floor employee to see a handover.
      if (
        card.routingTarget === 'HANDOVER' &&
        !(await this.writer.eligible(memo.storeId, memo.creatorUserId))
      )
        throw new ForbiddenException('无本店交接权限');
      const available =
        convertible(card.category.code) &&
        (await memoPeople(this.db, memo.storeId)).assignees.length > 0;
      return this.reader.card(card, memo.handoverTargetUserId, available);
    });
  }

  acknowledge(id: string) {
    return this.db.$transaction(async () => {
      const userId = requestContext.requireUser();
      // Check recipient, role and active store in the write itself. An earlier
      // canAck response is never sufficient after a transfer or deactivation.
      const where: Prisma.MemoCardWhereInput = {
        id,
        category: { workstream: 'A', code: 'HANDOVER' },
        memo: {
          handoverTargetUserId: userId,
          store: { roles: { some: handoverMember(userId) } },
        },
      };
      const updated = await this.db.memoCard.updateMany({
        where: { ...where, handoverAckedAt: null },
        data: { handoverAckedAt: new Date(), handoverAckedBy: userId },
      });
      if (!updated.count) {
        const replay = await this.db.memoCard.findFirst({
          where: { ...where, handoverAckedBy: userId, handoverAckedAt: { not: null } },
          select: { id: true },
        });
        if (!replay) throw new ForbiddenException('仅本店在职的指定接收人可确认交接');
      }
      return { id };
    });
  }
}
