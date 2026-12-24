import { ForbiddenException, Injectable } from '@nestjs/common';
import { ActionItem } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { FilesService } from '../files/files.service';
import { StoreAccessService } from '../permissions/store-access.service';
import { presentTags, readHistoricalTags } from '../tags/tag-history';
import { openStatuses } from '../transfers/transfer-inputs';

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
  ) {}

  async detail(id: string) {
    return this.db.$transaction(
      async () => {
        const action = await this.db.actionItem.findFirstOrThrow({ where: { id } });
        await this.access.requireStore(action.storeId, 'A');
        requireParticipant(action);
        const tags = await readHistoricalTags(this.db, 'ACTION_ITEM', [action.id]);
        const images = await this.files.images('ACTION', id, false);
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
          canDefer:
            open &&
            action.actionType !== 'SOP_SUGGESTION' &&
            [action.creatorUserId, action.reviewerUserId].includes(requestContext.requireUser()),
          canPromoteToSop: false,
          hitHighFrequency: false,
          promotedSopId: action.promotedSopId,
          created_at: action.createdAt,
          status: action.status,
          source_type: action.sourceType,
          source_id: action.sourceId,
          creator_name_snapshot: action.creatorNameSnapshot,
          assignee_name_snapshot: action.assigneeNameSnapshot,
          reviewer_name_snapshot: action.reviewerNameSnapshot,
          original_deadline_at: action.originalDeadlineAt,
          defer_count: action.deferCount,
          is_overdue: open && !!action.deadlineAt && action.deadlineAt.getTime() < Date.now(),
          completed_at: action.completedAt,
          close_reason: action.closeReason,
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }
}
