import { dispatchesFor, taskScenes } from '../notifications/scenes';
import { detailFields, unavailable } from '../sop/detail';
import { ForbiddenException, Injectable } from '@nestjs/common';
import { ActionItem, Prisma } from '@prisma/client';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { Evidence } from '../memos/report-work';
import { AuthorizationService } from '../permissions/store-access.service';
import { currentPermissions } from '../permissions/candidate-source';
import { presentTags, readHistoricalTags } from '../tags/tag-history';
import { TagRelationsService } from '../tags/tag-relations.service';
import { query, decodeCursor, encodeCursor, parse } from '../organization/inputs';
import {
  capabilities,
  reviewerReceipts,
  participant,
  open,
  latestDecisions,
  TaskScope,
} from './action-access';
import { sourceStores, verifiedSources } from './action-sources';
import { outsideScope } from '../permissions/authorization-errors';
import { actionPage } from './action-page';
import { logPosition, ActionQuery } from './inputs';

@Injectable()
export class ActionReader {
  constructor(
    private readonly db: PrismaService,
    private readonly auth: AuthorizationService,
    private readonly files: Evidence,
    private readonly tags: TagRelationsService,
  ) {}
  private async scope(
    op: 'action.read' | 'action.attention.read' = 'action.read',
  ): Promise<TaskScope> {
    const has = await currentPermissions(this.db);
    if (!has(op)) throw new ForbiddenException();
    const plan = await this.auth.scope(this.db, requestContext.requireSubject(), op);
    return { stores: new Set(await this.db.scopedStoreIds(plan)), has };
  }
  async linked(ids: (string | null)[]) {
    const keys = ids.filter((id): id is string => !!id);
    if (!keys.length || !(await currentPermissions(this.db))('action.read'))
      return new Set<string>();
    const scope = await this.scope();
    const rows = await this.db.actionItem.findMany({ where: { id: { in: keys } } });
    const verified = await verifiedSources(this.db, rows.filter(participant), scope);
    return new Set(verified.keys());
  }
  async require(id: string) {
    const scope = await this.scope();
    const action = await this.db.actionItem.findFirstOrThrow({ where: { id } });
    // Check participation and the pool permission before distinguishing store scope.
    if (!participant(action) || (action.sopSnapshot !== null && !scope.has('sop.read')))
      throw new ForbiddenException('无权查看该待办');
    if (sourceStores(action).some((store) => !scope.stores.has(store))) outsideScope();
    if (!(await verifiedSources(this.db, [action], scope)).has(action.id))
      throw new ForbiddenException('无权查看该待办');
    return { action, scope };
  }
  detail(id: string) {
    return this.db.$transaction(
      async () => {
        const { action, scope } = await this.require(id);
        return (await this.present([action], false, new Date(), scope))[0];
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }
  list(input: ActionQuery) {
    return this.db.$transaction(
      async () => {
        const scope = await this.scope(
          input.view === 'MINE' ? 'action.read' : 'action.attention.read',
        );
        const now = new Date();
        const { rows, next_cursor } = await actionPage(this.db, this.tags, scope, input, now);
        return { items: await this.present(rows, true, now, scope), next_cursor };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  logs(id: string, input: z.output<typeof query>) {
    return this.db.$transaction(
      async () => {
        await this.require(id);
        const resource = 'action-logs:' + id;
        const cursor = input.cursor
          ? parse(logPosition, decodeCursor(resource, input.cursor))
          : undefined;
        const rows = await this.db.actionItemLog.findMany({
          where: {
            actionItemId: id,
            OR: cursor
              ? [
                  { createdAt: { lt: cursor.createdAt } },
                  { createdAt: cursor.createdAt, id: { lt: cursor.id } },
                ]
              : undefined,
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: input.limit + 1,
        });
        const items = await Promise.all(
          rows.slice(0, input.limit).map(async (row) => ({
            id: row.id,
            created_at: row.createdAt,
            log_type: row.logType,
            operator_name_snapshot: row.operatorNameSnapshot,
            content_text: row.contentText,
            images: await this.files.read(
              'ACTION',
              z.array(z.string()).parse(row.imageUrls),
              row.id,
              false,
              true,
            ),
            meta: row.logType === 'TRANSFER' ? publicTransfer(row.meta) : row.meta,
          })),
        );
        const last = rows[input.limit - 1];
        return {
          items,
          next_cursor:
            rows.length > input.limit
              ? encodeCursor(resource, { id: last.id, createdAt: last.createdAt })
              : null,
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  // Call only after checking current store and task access in this snapshot.
  private async present(rows: ActionItem[], thumbnail: boolean, now: Date, scope: TaskScope) {
    const member = requestContext.requireSubject().membershipId;
    const dispatched = thumbnail
      ? new Set<string>()
      : await dispatchesFor(this.db, rows, member, scope.has);
    const fields = await detailFields(
      this.db,
      scope,
      'ACTION_ITEM',
      rows.filter((row) => row.actionType === 'COMPLIANCE_FIX'),
    );
    const decisions = await latestDecisions(
      this.db,
      rows.map((row) => row.id),
    );
    const receipts =
      !scope.has('action.transfer') && scope.has('action.received.transfer')
        ? await reviewerReceipts(this.db, rows.filter(open))
        : new Set<string>();
    const tags = await readHistoricalTags(
      this.db,
      'ACTION_ITEM',
      rows.map((row) => row.id),
    );
    return Promise.all(
      rows.map(async (action) => {
        const id = action.id;
        const images = await this.files.read(
          'ACTION',
          z.array(z.string()).parse(action.evidenceImageUrls),
          id,
          thumbnail,
        );
        const allowed_operations = await capabilities(
          this.db,
          action,
          scope.has,
          decisions.get(id) === 'SUBMIT_VERIFY',
          now,
          receipts,
        );
        const sop = fields.get(id) ?? unavailable;
        if (sop.canPromoteToSop) allowed_operations.push('sop.promote');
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
          assignee_membership_id: action.assigneeMembershipId,
          reviewer_membership_id: action.reviewerMembershipId,
          deadline_at: action.deadlineAt,
          evidence_image_urls: action.evidenceImageUrls,
          images,
          allowed_operations,
          canDefer: allowed_operations.includes('action.defer'),
          subscription_scenes:
            !thumbnail && allowed_operations.includes('action.rectify.execute')
              ? taskScenes(action, member, scope.has, dispatched)
              : [],
          ...sop,
          created_at: action.createdAt,
          status: action.status,
          source_type: action.sourceType,
          source_id: action.sourceId,
          creator_name_snapshot: action.creatorNameSnapshot,
          assignee_name_snapshot: action.assigneeNameSnapshot,
          reviewer_name_snapshot: action.reviewerNameSnapshot,
          original_deadline_at: action.originalDeadlineAt,
          defer_count: action.deferCount,
          is_overdue: open(action) && !!action.deadlineAt && action.deadlineAt < now,
          is_rejected:
            action.status === 'TODO' &&
            action.actionType === 'COMPLIANCE_FIX' &&
            decisions.get(id) === 'REJECT',
          completed_at: action.completedAt,
          close_reason: action.closeReason,
        };
      }),
    );
  }
}

// The database retains account mappings for audit only.
function publicTransfer(meta: Prisma.JsonValue) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
  const result = { ...meta };
  for (const field of ['from', 'to', 'operator']) {
    const value = result[field];
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const person = { ...value };
      delete person.accountId;
      result[field] = person;
    }
  }
  return result;
}
