import { ActionReader } from '../actions/action-reader';
import { ConflictException, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { Models, PrismaService } from '../../infra/prisma/prisma.service';
import { copyTags } from '../actions/copy-tags';
import { confirmedMemo, memoPayload } from '../actions/confirmation-input';
import {
  Confirmations,
  CreationAdapter,
  digest,
  staleConfirmation,
} from '../actions/confirmations';
import { imageId } from '../files/image';
import { StoreDefaults } from '../organization/defaults';
import { currentPermissions, memoTaskType } from '../permissions/candidate-source';
import { denied } from '../permissions/authorization-errors';
import { Evidence, project, ReportWork } from './report-work';

type Payload = z.output<typeof memoPayload>;
export function originalSelection(metadata: unknown, payload: Payload, actionId: string) {
  const row = z
    .object({ payload_hash: z.string(), action_ids: z.tuple([z.string()]) })
    .safeParse(metadata);
  if (
    !row.success ||
    row.data.payload_hash !== digest(payload) ||
    row.data.action_ids[0] !== actionId
  )
    staleConfirmation();
  return [actionId];
}

@Injectable()
export class MemoActions {
  constructor(
    private readonly db: PrismaService,
    private readonly reader: ActionReader,
    private readonly work: ReportWork,
    private readonly defaults: StoreDefaults,
    private readonly evidence: Evidence,
    private readonly confirmations: Confirmations,
  ) {
    confirmations.register('memo.convert', (input) => {
      if (input.operation !== 'memo.convert') staleConfirmation();
      return this.adapter(input.source_id, input.payload);
    });
  }
  async source(tx: Models, id: string) {
    const card = await tx.memoCard.findFirstOrThrow({
      where: { id, category: { workstream: 'A' } },
      include: {
        category: { select: { code: true } },
        memo: { select: { creatorMembershipId: true, imageUrls: true, storeId: true } },
      },
    });
    const type = memoTaskType(card.category.code);
    const has = await currentPermissions(tx);
    const author =
      card.memo.creatorMembershipId === requestContext.requireSubject().membershipId &&
      has('memo.own.read');
    if (
      !type ||
      !(
        author ||
        (has('memo.managed.read') &&
          (!requestContext.requireSubject().platform?.self ||
            card.memo.creatorMembershipId === requestContext.requireSubject().membershipId))
      )
    )
      denied('BUSINESS_CONDITION_DENIED');
    return { card, type, author, store: card.memo.storeId } as const;
  }
  async options(id: string) {
    const { type, store } = await this.db.$transaction(
      async (tx) => {
        const source = await this.source(tx, id);
        await this.work.store(tx, 'memo.convert', source.store);
        if (source.card.actionItemId) throw new ConflictException('已创建待办');
        return source;
      },
      { isolationLevel: 'RepeatableRead' },
    );
    const options = await this.defaults.candidates(store, {
      purpose: 'MEMO',
      source_id: id,
      action_type: type,
    });
    const day = new Date(Date.now() + 86400000 + 28800000).toISOString().slice(0, 10);
    return { ...options, default_deadline_at: day + 'T23:59:00+08:00' };
  }
  private adapter(id: string, payload: Payload): CreationAdapter {
    let prepare: () => Promise<void>;
    return {
      access: async (tx) => [(await this.source(tx, id)).store],
      prepare: () => prepare(),
      replay: async (tx) => {
        const { card } = await this.source(tx, id);
        if (!card.actionItemId) return null;
        const receipt = await tx.systemAuditLog.findFirst({
          where: {
            action: 'TASK_CONFIRMED',
            operatorMembershipId: requestContext.requireSubject().membershipId,
            AND: [
              { metadata: { path: ['operation'], equals: 'memo.convert' } },
              { metadata: { path: ['source_id'], equals: id } },
            ],
          },
        });
        if (!receipt) denied();
        return originalSelection(receipt.metadata, payload, card.actionItemId);
      },
      draft: async (tx) => {
        const { card, type, author, store } = await this.source(tx, id);
        if (card.actionItemId) staleConfirmation();
        const originals = new Set(z.array(z.string()).parse(card.memo.imageUrls));
        const uploads = payload.evidence_image_urls.filter((key) => {
          if (key.split('/')[1] !== 'MEMO') return true;
          if (!author || !originals.has(key)) denied();
          imageId('MEMO', key);
          return false;
        });
        prepare = () => this.evidence.verify('ACTION', uploads, store, 'memo.convert', id);
        const title = payload.title ?? card.summary,
          description = payload.description ?? card.summary;
        return {
          version: {
            card,
            tags: await tx.bizTagRelation.findMany({
              where: { bizType: 'MEMO_CARD', bizId: id },
              orderBy: { tagItemId: 'asc' },
            }),
          },
          items: [
            {
              action_type: type,
              title,
              description,
              source_ids: [id],
              deadline_at: payload.deadline_at,
              assignee_membership_id: payload.assignee_membership_id,
              reviewer_membership_id: payload.reviewer_membership_id,
            },
          ],
          write: async ([roles]) => {
            const action = await tx.actionItem.create({
              data: {
                tenantId: requestContext.requireTenant(),
                storeId: store,
                sourceType: 'MEMO',
                sourceId: id,
                ...roles,
                actionType: type,
                categoryId: card.categoryId,
                riskLevel: card.riskLevel,
                freeKeywords: z.array(z.string()).parse(card.freeKeywords),
                title,
                description,
                deadlineAt: payload.deadline_at,
                originalDeadlineAt: payload.deadline_at,
                evidenceImageUrls: payload.evidence_image_urls,
              },
            });
            await copyTags(this.db, 'MEMO_CARD', id, action.id);
            const link = await tx.memoCard.updateMany({
              where: { id, actionItemId: null },
              data: { actionItemId: action.id },
            });
            if (link.count !== 1) staleConfirmation();
            return [action.id];
          },
        };
      },
    };
  }
  async create(id: string, input: z.output<typeof confirmedMemo>) {
    const { confirmation_id, ...payload } = input;
    const ids = await this.confirmations.commit(confirmation_id, {
      operation: 'memo.convert',
      source_id: id,
      payload,
    });
    return project(ids, () => this.reader.detail(ids[0]));
  }
}
