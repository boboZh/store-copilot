import { ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { ActionReader, requireParticipant } from '../actions/action-reader';
import { copyTags } from '../actions/copy-tags';
import { shanghaiTime } from '../ai/ai-context';
import { FilesService } from '../files/files.service';
import { imageId } from '../files/image';
import { write } from '../organization/write-transaction';
import { StoreAccessService } from '../permissions/store-access.service';
import { lockWorkStore } from '../transfers/work-store-lock';
import { MemoActionInput } from './memo-inputs';
import { convertible, memoPeople } from './memo-people';

const assignmentChange = z.object({
  previousRevision: z.string().regex(/^\d+$/),
  from: z.object({ userId: z.string().min(1) }),
});

@Injectable()
export class MemoActions {
  constructor(
    private readonly db: PrismaService,
    private readonly access: StoreAccessService,
    private readonly files: FilesService,
    private readonly reader: ActionReader,
  ) {}

  private async source(id: string, lockForCreation = false) {
    const origin = await this.db.memoCard.findFirstOrThrow({
      where: { id },
      select: { actionItemId: true, memo: { select: { storeId: true } } },
    });
    const storeId = origin.memo.storeId;
    // A linked card is read-only in this snapshot. memoCardWhere still checks
    // the active store and current scope for every replay.
    if (lockForCreation && !origin.actionItemId) await lockWorkStore(this.db, storeId);
    const scope = await this.access.memoCardWhere(storeId);
    const card = await this.db.memoCard.findFirst({
      where: { id, AND: scope },
      include: {
        category: { select: { code: true } },
        memo: { select: { creatorUserId: true, imageUrls: true, storeId: true } },
      },
    });
    if (!card || !convertible(card.category.code))
      throw new ForbiddenException('无权从该卡创建待办');
    return card;
  }

  async options(id: string) {
    return this.db.$transaction(
      async () => {
        const card = await this.source(id);
        if (card.actionItemId) throw new ConflictException('已创建待办');
        const { assignees } = await memoPeople(this.db, card.memo.storeId);
        if (!assignees.length) throw new ConflictException('暂无可用的店长或督导');
        const tomorrow = shanghaiTime(new Date(Date.now() + 86400000)).slice(0, 10);
        return {
          assignees: assignees.map((p) => ({ user_id: p.userId, name: p.name })),
          default_assignee_user_id: assignees[0].userId,
          default_deadline_at: tomorrow + 'T23:59:00+08:00',
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  private evidence(memo: { creatorUserId: string; imageUrls: unknown }, input: MemoActionInput) {
    const uploads: string[] = [];
    const original = new Set(z.array(z.string()).parse(memo.imageUrls));
    for (const key of input.evidence_image_urls) {
      if (key.split('/')[1] === 'MEMO') {
        if (memo.creatorUserId !== requestContext.requireUser() || !original.has(key))
          throw new ForbiddenException('仅作者可选择本条记事的图片');
        imageId('MEMO', key);
      } else {
        imageId('ACTION', key);
        uploads.push(key);
      }
    }
    return uploads;
  }

  private async originalAssignee(action: { id: string; assigneeUserId: string }) {
    const changes = await this.db.actionItemLog.findMany({
      where: {
        actionItemId: action.id,
        logType: 'TRANSFER',
        meta: { path: ['kind'], equals: 'ASSIGNEE' },
      },
      select: { meta: true },
    });
    // Transfers write the previous version in the same transaction. Timestamps
    // can tie, and a later transfer can even return the task to its first owner.
    let earliest: bigint | undefined;
    let original = action.assigneeUserId;
    for (const { meta } of changes) {
      const change = assignmentChange.safeParse(meta);
      if (!change.success) throw new ConflictException('无法核对首次确认的执行人');
      const revision = BigInt(change.data.previousRevision);
      if (earliest === undefined || revision < earliest) {
        earliest = revision;
        original = change.data.from.userId;
      }
    }
    return original;
  }

  async create(id: string, input: MemoActionInput) {
    const initial = await this.source(id);
    // Verify immutable upload receipts and OSS metadata before acquiring the store lock.
    // A replay reads only persisted evidence and does not depend on a fresh upload.
    if (!initial.actionItemId)
      await this.files.verifyUploads('ACTION', this.evidence(initial.memo, input));
    // Match PC scope changes and transfers. Source visibility, eligible
    // reviewers and creator bindings must all come from one transaction snapshot.
    const createOrReplay = async () => {
      const card = await this.source(id, true);
      const storeId = card.memo.storeId;
      const title = input.title ?? card.summary;
      const description = input.description ?? card.summary;
      if (card.actionItemId) {
        const action = await this.db.actionItem.findFirstOrThrow({
          where: { id: card.actionItemId, storeId, sourceType: 'MEMO', sourceId: id },
        });
        requireParticipant(action);
        if (
          action.title !== title ||
          action.description !== description ||
          (await this.originalAssignee(action)) !== input.assignee_user_id ||
          action.originalDeadlineAt?.getTime() !== input.deadline_at.getTime() ||
          JSON.stringify(action.evidenceImageUrls) !== JSON.stringify(input.evidence_image_urls)
        )
          throw new ConflictException('已创建的待办与本次确认内容不一致');
        return action.id;
      }
      if (initial.actionItemId) throw new ConflictException('待办关联已变化');
      this.evidence(card.memo, input);
      const { assignees, reviewer } = await memoPeople(this.db, storeId);
      const assignee = assignees.find((p) => p.userId === input.assignee_user_id);
      if (!assignee || !reviewer) throw new ConflictException('人选已变更，请刷新后重新确认');
      const { bindings } = await this.access.current();
      const operator =
        bindings.find((b) => b.storeId === storeId && b.roleCode !== 'SUPERVISOR') ??
        bindings.find((b) => b.roleCode === 'SUPERVISOR');
      if (!operator) throw new ForbiddenException('无门店权限');
      const action = await this.db.actionItem.create({
        data: {
          tenantId: requestContext.requireTenant(),
          storeId,
          sourceType: 'MEMO',
          sourceId: id,
          creatorUserId: requestContext.requireUser(),
          creatorNameSnapshot: operator.userNameSnapshot,
          assigneeUserId: assignee.userId,
          assigneeNameSnapshot: assignee.name,
          reviewerUserId: reviewer.userId,
          reviewerNameSnapshot: reviewer.name,
          actionType: card.category.code === 'PREP' ? 'NEW_STORE_PREP' : 'COMPLIANCE_FIX',
          categoryId: card.categoryId,
          riskLevel: card.riskLevel,
          freeKeywords: z.array(z.string()).parse(card.freeKeywords),
          title,
          description,
          deadlineAt: input.deadline_at,
          originalDeadlineAt: input.deadline_at,
          evidenceImageUrls: input.evidence_image_urls,
        },
      });
      await copyTags(this.db, 'MEMO_CARD', id, action.id);
      const updated = await this.db.memoCard.updateMany({
        where: { id, actionItemId: null },
        data: { actionItemId: action.id },
      });
      if (updated.count !== 1) throw new ConflictException('卡片已关联待办');
      return action.id;
    };
    const actionId = await write(this.db, createOrReplay, { retryP2034Once: true });
    return this.reader.detail(actionId);
  }
}
