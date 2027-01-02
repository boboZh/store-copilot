import { jobAccess } from '../permissions/jobs-v2';
import { prepareMemoNotices } from '../notifications/memo-alerts';
import { HttpException } from '@nestjs/common';
import { AiAccess, ObsoleteRound, withinBudget } from './ai-access';
import type { Checked } from './ai-writer';
import { Injectable } from '@nestjs/common';
import type { Prisma, VoiceMemo } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import type { Extraction } from './ai-processor';
import { AiProcessor } from './ai-processor';
import type { AiJob } from './ai-queue';
import { LlmRouterService, RouteUnavailable } from './llm-router.service';

export const executionMs = 120_000;
export const lifetimeMs = 180_000;
export const rounds = 2;
export const batchSelect = {
  id: true,
  aiRetryCount: true,
  aiAttemptCount: true,
  aiBatchStartedAt: true,
  aiExecutionStartedAt: true,
} as const;
export type Batch = Pick<VoiceMemo, keyof typeof batchSelect>;
type WriterTx = Pick<Prisma.TransactionClient, Uncapitalize<Prisma.ModelName>>;
export interface AiWriter {
  accept(job: AiJob, result: Extraction, tx: WriterTx, checked: Checked): Promise<void>;
}

export function deadlineOf(batch: Batch) {
  return Math.min(
    batch.aiBatchStartedAt.getTime() + lifetimeMs,
    batch.aiExecutionStartedAt ? batch.aiExecutionStartedAt.getTime() + executionMs : Infinity,
  );
}

function source(job: AiJob) {
  if (job.tenantId !== requestContext.requireTenant()) throw new Error('AI 任务租户不符');
  return { id: job.sourceId, aiRetryCount: job.retryCount };
}

@Injectable()
export class AiBatchService {
  constructor(
    private readonly db: PrismaService,
    private readonly processor: AiProcessor,
    private readonly router: LlmRouterService,
    private readonly access: AiAccess,
  ) {}

  private read(job: AiJob) {
    const where = source(job);
    return job.stream === 'A'
      ? this.db.voiceMemo.findFirst({
          where: { ...where, aiStatus: 'PENDING' },
          select: batchSelect,
        })
      : this.db.inspectionSession.findFirst({
          where: { ...where, aiStatus: 'PROCESSING' },
          select: batchSelect,
        });
  }

  // A recovered BullMQ job consumes the next round, never a fresh batch. This
  // comparison also fences the previous worker if it resumes after losing its lock.
  private async claim(job: AiJob, batch: Batch) {
    const where = { ...source(job), aiAttemptCount: batch.aiAttemptCount };
    const now = new Date();
    if (now.getTime() >= deadlineOf(batch) || batch.aiAttemptCount >= rounds) {
      await this.fail(job, batch);
      return;
    }
    const data = {
      aiAttemptCount: batch.aiAttemptCount + 1,
      aiExecutionStartedAt:
        batch.aiExecutionStartedAt ??
        new Date(Math.max(now.getTime(), batch.aiBatchStartedAt.getTime())),
    };
    const [claimed] =
      job.stream === 'A'
        ? await this.db.voiceMemo.updateManyAndReturn({
            where: { ...where, aiStatus: 'PENDING' },
            data,
            select: batchSelect,
          })
        : await this.db.inspectionSession.updateManyAndReturn({
            where: { ...where, aiStatus: 'PROCESSING' },
            data,
            select: batchSelect,
          });
    return claimed;
  }

  async fail(job: AiJob, batch: Batch) {
    const where = { ...source(job), aiAttemptCount: batch.aiAttemptCount };
    const data = {
      aiStatus: 'FAILED' as const,
      aiErrorMsg: Date.now() >= deadlineOf(batch) ? 'AI 解析超时' : 'AI 解析失败',
    };
    return job.stream === 'A'
      ? this.db.voiceMemo.updateMany({ where: { ...where, aiStatus: 'PENDING' }, data })
      : this.db.inspectionSession.updateMany({ where: { ...where, aiStatus: 'PROCESSING' }, data });
  }

  async canRecover(job: AiJob, batch: Batch) {
    const round = { ...job, attempt: batch.aiAttemptCount };
    try {
      const check = await this.access.prepare(round, []);
      await this.db.$transaction((tx) => this.access.current(tx, round, check), {
        isolationLevel: 'RepeatableRead',
      });
      if (Date.now() < deadlineOf(batch)) return true;
    } catch (e) {
      if (e instanceof ObsoleteRound) return false;
      if (!(e instanceof HttpException && e.getStatus() === 403)) throw e;
    }
    await this.fail(job, batch);
    return false;
  }

  private async commit(job: AiJob, batch: Batch, result: Extraction, writer: AiWriter) {
    const deadline = deadlineOf(batch);
    if (Date.now() >= deadline) return this.fail(job, batch).then(() => undefined);
    const round = { ...job, attempt: batch.aiAttemptCount };
    const ids =
      result.stream === 'B'
        ? result.cards.flatMap((c) =>
            [...c.targets, ...(c.assignee ? [c.assignee] : [])].map((p) => p.membershipId),
          )
        : [];
    const check = await withinBudget(deadline, () => this.access.prepare(round, ids));
    if (jobAccess() && result.stream === 'A') {
      const source = await this.db.voiceMemo.findFirstOrThrow({ where: { id: job.sourceId } });
      const tags = await this.db.tagCategory.findMany({
        where: { id: { in: result.cards.map((c) => c.categoryId) } },
      });
      await prepareMemoNotices(
        this.db,
        source.storeId,
        tags.map((t) => t.code),
        source.handoverTargetMembershipId,
      );
    }
    await this.db.$transaction(async (tx) => {
      const verified = await this.access.lock(tx, round, check);
      const where = { ...source(job), aiAttemptCount: batch.aiAttemptCount };
      // Lock by conditional update before handing the same transaction to the writer.
      const data = { updatedAt: new Date() };
      const locked =
        job.stream === 'A'
          ? await tx.voiceMemo.updateMany({ where: { ...where, aiStatus: 'PENDING' }, data })
          : await tx.inspectionSession.updateMany({
              where: { ...where, aiStatus: 'PROCESSING' },
              data,
            });
      if (!locked.count) return;
      if (Date.now() >= deadline) throw new Error('AI 批次已过期');
      await writer.accept(job, result, tx, { ...check, ...verified });
      const select = { id: true } as const;
      const accepted =
        job.stream === 'A'
          ? await tx.voiceMemo.findFirst({ where: { ...where, aiStatus: 'SUCCESS' }, select })
          : await tx.inspectionSession.findFirst({
              where: { ...where, aiStatus: 'PENDING_CONFIRM' },
              select,
            });
      if (!accepted || Date.now() >= deadline) throw new Error('AI 写入未完成或已过期');
    });
  }

  private async runRound(job: AiJob, batch: Batch, writer: AiWriter) {
    const deadline = deadlineOf(batch);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new RouteUnavailable(false);
    let timeout: NodeJS.Timeout | undefined;
    try {
      // A stuck context lookup must also stop consuming execution time. The
      // router, transaction and DB trigger independently reject late work.
      await Promise.race([
        this.processor.process(
          { ...job, attempt: batch.aiAttemptCount },
          {
            generate: (request, validate, before) =>
              this.router.generate(request, validate, deadline, before),
            accept: (_, result) => this.commit(job, batch, result, writer),
          },
          deadline,
        ),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new RouteUnavailable(false)), remaining);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }

  async run(job: AiJob, writer: AiWriter) {
    let batch = await this.read(job);
    while (batch) {
      const claimed = await this.claim(job, batch);
      if (!claimed) return;
      try {
        await this.runRound(job, claimed, writer);
        return;
      } catch (error) {
        if (
          error instanceof RouteUnavailable &&
          error.retryable &&
          claimed.aiAttemptCount < rounds &&
          Date.now() < deadlineOf(claimed)
        ) {
          batch = claimed;
          continue;
        }
        await this.fail(job, claimed);
        if (!(
          error instanceof RouteUnavailable ||
          error instanceof ObsoleteRound ||
          error instanceof HttpException
        ))
          throw error;
        return;
      }
    }
  }
}
