import { ForbiddenException, Injectable } from '@nestjs/common';
import { ActionItem } from '@prisma/client';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { FilesService } from '../files/files.service';
import { OssService } from '../files/oss.service';
import { detailFields, unavailable } from '../sop/detail';
import { requireCoverage } from '../sop/scope';
import { StoreAccessService } from '../permissions/store-access.service';
import { presentTags, readHistoricalTags } from '../tags/tag-history';
import { openStatuses } from '../transfers/transfer-inputs';
import { rejectedIds } from './verification';
import { canDefer } from './responsibility';

const keyList = z.array(z.string());

export function requireParticipant(action: ActionItem) {
  const user = requestContext.requireUser();
  if (![action.creatorUserId, action.assigneeUserId, action.reviewerUserId].includes(user))
    throw new ForbiddenException('无权查看该待办');
}

@Injectable()
export class ActionReader {
  constructor(
    private readonly db: PrismaService,
    private readonly access: StoreAccessService,
    private readonly files: FilesService,
    private readonly oss?: OssService,
  ) {}

  async detail(id: string) {
    return this.db.$transaction(
      async () => {
        const action = await this.db.actionItem.findFirstOrThrow({ where: { id } });
        await this.access.requireStore(action.storeId, 'A');
        requireParticipant(action);
        if (action.sopSnapshot != null)
          requireCoverage(action, (await this.access.current()).supervised);
        const [detail] = await this.present([action], false, new Date());
        if (action.actionType !== 'COMPLIANCE_FIX') return detail;
        const fields = await detailFields(this.db, this.access, action.storeId, 'ACTION_ITEM', [
          action,
        ]);
        return { ...detail, ...fields.get(id) };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  private images(action: ActionItem, thumbnail: boolean) {
    if (Array.isArray(action.evidenceImageUrls) && !action.evidenceImageUrls.length) return [];
    const oss = this.oss;
    if (!thumbnail || !oss) return this.files.images('ACTION', action.id, thumbnail);

    // actionPage already scoped these rows in the same transaction. Copied evidence
    // may retain its original prefix, which must agree with the stored task source.
    const keys = keyList.parse(action.evidenceImageUrls);
    return Promise.all(
      keys.map((key) => {
        const source =
          (action.sourceType === 'INSPECTION' || action.sourceType === 'MEMO') &&
          key.split('/')[1] === action.sourceType
            ? action.sourceType
            : 'ACTION';
        return oss.read(source, key, true);
      }),
    );
  }

  // Call only after checking current store and task access in this snapshot.
  async present(rows: ActionItem[], thumbnail: boolean, now: Date) {
    const rejected = await rejectedIds(
      this.db,
      rows
        .filter((row) => row.status === 'TODO' && row.actionType === 'COMPLIANCE_FIX')
        .map((row) => row.id),
    );
    const tags = await readHistoricalTags(
      this.db,
      'ACTION_ITEM',
      rows.map((row) => row.id),
    );
    return Promise.all(
      rows.map(async (action) => {
        const id = action.id;
        const images = await this.images(action, thumbnail);
        const open = openStatuses.includes(action.status);
        return {
          id,
          store_id: action.storeId,
          category_id: action.categoryId,
          ...presentTags(tags.get(action.id)),
          free_keywords: action.freeKeywords,
          risk_level: action.riskLevel,
          title: action.title,
          description: action.description,
          action_type: action.actionType,
          assignee_user_id: action.assigneeUserId,
          reviewer_user_id: action.reviewerUserId,
          deadline_at: action.deadlineAt,
          evidence_image_urls: action.evidenceImageUrls,
          images,
          canDefer: canDefer(action),
          ...unavailable,
          created_at: action.createdAt,
          status: action.status,
          source_type: action.sourceType,
          source_id: action.sourceId,
          creator_name_snapshot: action.creatorNameSnapshot,
          assignee_name_snapshot: action.assigneeNameSnapshot,
          reviewer_name_snapshot: action.reviewerNameSnapshot,
          original_deadline_at: action.originalDeadlineAt,
          defer_count: action.deferCount,
          is_overdue: open && !!action.deadlineAt && action.deadlineAt < now,
          is_rejected: rejected.has(id),
          completed_at: action.completedAt,
          close_reason: action.closeReason,
        };
      }),
    );
  }
}
