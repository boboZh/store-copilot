import { prepareMemoNotices } from '../notifications/memo-alerts';
import { AiQueue } from '../ai/ai-queue';
import { ConflictException, Injectable } from '@nestjs/common';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { denied } from '../permissions/authorization-errors';
import { currentPermissions } from '../permissions/candidate-source';
import { ManualCard, Submission } from './memo-inputs';
import { MemoReader } from './memo-reader';
import { MemoWriter } from './memo-writer';
import { MemoPeople, unavailableRecipient } from './memo-people';
import { ReportWork, Evidence, project, revisionConflict } from './report-work';

@Injectable()
export class MemosService {
  constructor(
    private readonly db: PrismaService,
    private readonly work: ReportWork,
    private readonly people: MemoPeople,
    private readonly writer: MemoWriter,
    private readonly reader: MemoReader,
    private readonly evidence: Evidence,
    private readonly queue: AiQueue,
  ) {}

  async retry(id: string) {
    const actor = requestContext.requireSubject();
    const row = await this.db.voiceMemo.findFirstOrThrow({ where: { id } });
    if (row.creatorMembershipId !== actor.membershipId) denied('BUSINESS_CONDITION_DENIED');
    await this.work.write('memo.ai.retry', row.storeId, [], async (tx, store, name) => {
      await this.work.store(tx, 'memo.create', row.storeId);

      if (row.aiStatus !== 'FAILED') throw new ConflictException('解析状态已变化，请刷新');
      const updated = await tx.voiceMemo.updateMany({
        where: {
          id,
          storeId: store.id,
          creatorMembershipId: actor.membershipId,
          aiStatus: 'FAILED',
          aiRetryCount: row.aiRetryCount,
        },
        data: {
          aiStatus: 'PENDING',
          aiRetryCount: { increment: 1 },
          aiRoleId: actor.roleId,
          aiGrantId: actor.grantId!,
          aiOperation: 'memo.ai.retry',
          aiActorMembershipId: actor.membershipId,
          aiActorAccountId: actor.accountId,
          aiActorNameSnapshot: name,
        },
      });
      if (!updated.count) throw new ConflictException('解析状态已变化，请刷新');
    });
    await this.queue.publish('A', id, row.aiRetryCount + 1);
    return project([id], () => this.reader.detail(id));
  }

  async submit(input: Submission) {
    const actor = requestContext.requireSubject();
    const { store_id: storeId, handover_target_membership_id: target } = input;
    const replay = () =>
      this.db.$transaction(
        async (tx) => {
          await this.work.store(tx, 'memo.create', storeId);
          if (target) await this.people.access(tx, storeId);
          const row = await tx.voiceMemo.findFirst({ where: { clientMsgId: input.client_msg_id } });
          if (!row) return null;
          if (row.creatorMembershipId !== actor.membershipId) denied();
          if (
            row.storeId !== storeId ||
            row.handoverTargetMembershipId !== target ||
            row.contentText !== input.content_text ||
            JSON.stringify(input.image_urls) !== JSON.stringify(row.imageUrls)
          )
            throw new ConflictException('相同标识的记事内容不一致');
          return row.id;
        },
        { isolationLevel: 'RepeatableRead' },
      );
    let id = await replay();
    if (!id) {
      try {
        await this.evidence.verify('MEMO', input.image_urls, storeId, 'memo.create', null);
        const check = target ? await this.people.prepare(storeId, target) : null;
        id = await this.work.write(
          'memo.create',
          storeId,
          check ? [...check.members.keys()] : [],
          async (tx, store, name) => {
            if (target) await this.people.access(tx, storeId);
            const member = check ? (await this.people.eligible(tx, storeId, check))[0] : null;
            // Claim the key before reporting a stale recipient. An accepted concurrent
            // request must be replayed outside the aborted transaction.
            const memo = await tx.voiceMemo.create({
              data: {
                tenantId: actor.tenantId,
                storeId,
                storeLifecycleSnapshot: store.lifecycleStage,
                clientMsgId: input.client_msg_id,
                contentText: input.content_text,
                imageUrls: input.image_urls,
                creatorMembershipId: actor.membershipId,
                creatorAccountId: actor.accountId,
                creatorNameSnapshot: name,
                handoverTargetMembershipId: member?.membershipId,
                handoverTargetAccountId: member?.accountId,
                handoverTargetNameSnapshot: member?.displayName,
                aiActorMembershipId: actor.membershipId,
                aiActorAccountId: actor.accountId,
                aiActorNameSnapshot: name,
                aiGrantId: actor.grantId!,
                aiRoleId: actor.roleId,
                aiOperation: 'memo.create',
              },
            });
            if (target && member?.membershipId !== target) unavailableRecipient();
            return memo.id;
          },
        );
        await this.queue.publish('A', id, 0);
      } catch (error) {
        id = await replay();
        if (!id) throw error;
      }
    }
    const memoId = id;
    return project([memoId], () => this.reader.detail(memoId));
  }

  async classify(id: string, input: ManualCard) {
    const { membershipId } = requestContext.requireSubject();
    const source = await this.db.$transaction(
      async (tx) => {
        const memo = await tx.voiceMemo.findFirstOrThrow({
          where: { id, creatorMembershipId: membershipId },
        });
        await this.work.store(tx, 'memo.card.create', memo.storeId);
        const category = await tx.tagCategory.findFirst({
          where: { id: input.category_id, workstream: 'A' },
        });
        if (category?.code === 'HANDOVER' && !(await currentPermissions(tx))('memo.handover.read'))
          denied();
        return {
          ...memo,
          categoryCode: category?.code,
          target: category?.code === 'HANDOVER' ? memo.handoverTargetMembershipId : null,
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
    const check = source.target
      ? await this.people.prepare(source.storeId, source.target, false)
      : null;
    await prepareMemoNotices(this.db, source.storeId, [source.categoryCode ?? ''], source.target);
    const cardId = await this.work.write(
      'memo.card.create',
      source.storeId,
      source.target ? [source.target] : [],
      async (tx) => {
        const memo = await tx.voiceMemo.findFirstOrThrow({
          where: { id, storeId: source.storeId, creatorMembershipId: membershipId },
        });
        if (
          memo.aiStatus === 'PENDING' ||
          memo.aiStatus !== source.aiStatus ||
          memo.aiRetryCount !== source.aiRetryCount
        )
          revisionConflict('记事状态已变更');
        const updated = await tx.voiceMemo.updateMany({
          where: {
            id,
            creatorMembershipId: membershipId,
            aiStatus: memo.aiStatus,
            aiRetryCount: memo.aiRetryCount,
          },
          data: { aiStatus: memo.aiStatus === 'FAILED' ? 'MANUAL' : memo.aiStatus },
        });
        if (!updated.count) revisionConflict('记事状态已变更');
        const member = check ? (await this.people.eligible(tx, memo.storeId, check))[0] : undefined;
        const card = await this.writer.create(
          memo,
          {
            categoryId: input.category_id,
            tagItemIds: input.tag_item_ids,
            freeKeywords: input.free_keywords,
            summary: input.summary,
            riskLevel: input.risk_level,
          },
          undefined,
          member,
        );
        if (
          card.routingTarget === 'HANDOVER' &&
          !(await currentPermissions(tx))('memo.handover.read')
        )
          denied();
        return card.id;
      },
    );
    return project([cardId], async () =>
      (await this.reader.detail(id)).cards.find((c) => c.id === cardId),
    );
  }
  async acknowledge(id: string) {
    const actor = requestContext.requireSubject();
    const { memo } = await this.db.memoCard.findFirstOrThrow({
      where: { id },
      select: { memo: { select: { storeId: true } } },
    });
    const { storeId } = memo;
    const where = {
      id,
      category: { workstream: 'A' as const, code: 'HANDOVER' },
      memo: { storeId, handoverTargetMembershipId: actor.membershipId },
    };
    const replay = () =>
      this.db.$transaction(
        async (tx) => {
          await this.work.store(tx, 'memo.handover.ack', storeId);
          if (!(await currentPermissions(tx))('memo.handover.read')) denied();
          return tx.memoCard.findFirst({
            where: {
              ...where,
              handoverAckedByMembershipId: actor.membershipId,
              handoverAckedAt: { not: null },
            },
          });
        },
        { isolationLevel: 'RepeatableRead' },
      );
    try {
      await this.work.write('memo.handover.ack', storeId, [], async (tx, _store, name) => {
        if (!(await currentPermissions(tx))('memo.handover.read')) denied();
        const result = await tx.memoCard.updateMany({
          where: { ...where, handoverAckedAt: null },
          data: {
            handoverAckedAt: new Date(),
            handoverAckedByMembershipId: actor.membershipId,
            handoverAckedByAccountId: actor.accountId,
            handoverAckedByNameSnapshot: name,
          },
        });
        if (!result.count) denied('BUSINESS_CONDITION_DENIED');
      });
    } catch (error) {
      if (!(await replay())) throw error;
    }
    return { id };
  }
}
