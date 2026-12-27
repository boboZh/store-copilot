import { ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { OssService } from '../files/oss.service';
import { FilesService } from '../files/files.service';
import { InspectionAccess } from '../inspections/inspection-access';
import { decodeCursor, encodeCursor, parse, query } from '../organization/inputs';
import { write } from '../organization/write-transaction';
import { requireCoverage } from '../sop/scope';
import { StoreAccessService } from '../permissions/store-access.service';
import { TagRelationsService } from '../tags/tag-relations.service';
import { openStatuses } from '../transfers/transfer-inputs';
import { lockWorkStore } from '../transfers/work-store-lock';
import { existingPlan, insertPlan, planHash, planReviewer } from './action-plan';
import { actionPage } from './action-page';
import { ActionReader, requireParticipant } from './action-reader';
import { ActionQuery, PlanInput, logPosition, DeferInput, TransferInput } from './inputs';
import { changeResponsibility, transferOptions } from './responsibility';
import { Verification, verifyAction, checkOperation } from './verification';

@Injectable()
export class ActionsService {
  constructor(
    private readonly db: PrismaService,
    private readonly access: StoreAccessService,
    private readonly reader: ActionReader,
    private readonly tags: TagRelationsService,
    private readonly oss: OssService,
    private readonly files: FilesService,
    private readonly people: InspectionAccess,
  ) {}

  list(input: ActionQuery) {
    return this.db.$transaction(
      async () => {
        const scope = await this.access.current();
        const now = new Date();
        const { rows, next_cursor } = await actionPage(this.db, this.tags, scope, input, now);
        return { items: await this.reader.present(rows, true, now), next_cursor };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  logs(id: string, input: z.output<typeof query>) {
    return this.db.$transaction(
      async () => {
        const action = await this.db.actionItem.findFirstOrThrow({ where: { id } });
        await this.access.requireStore(action.storeId, 'A');
        requireParticipant(action);
        if (action.sopSnapshot != null)
          requireCoverage(action, (await this.access.current()).supervised);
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
            images: await Promise.all(
              z
                .array(z.string())
                .parse(row.imageUrls)
                .map((key) => this.oss.read('ACTION', key, false)),
            ),
            meta: row.meta,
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

  options(id: string) {
    return this.db.$transaction(() => transferOptions(this.db, this.access, this.people, id), {
      isolationLevel: 'RepeatableRead',
    });
  }

  change(id: string, input: TransferInput | DeferInput) {
    return write(this.db, async () => {
      const updated = await changeResponsibility(this.db, this.access, this.people, id, input);
      return (await this.reader.present([updated], false, new Date()))[0];
    });
  }

  planOptions(storeId: string) {
    return this.db.$transaction(
      async () => {
        await planReviewer(this.db, this.access, storeId);
        const { assignees, default_assignee_user_id } = await this.people.roster(storeId);
        return { assignees, default_assignee_user_id };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  async create(input: PlanInput) {
    if (input.reviewer_user_id !== requestContext.requireUser())
      throw new ForbiddenException('新计划须由本人复核');
    const hash = planHash(input);
    const replay = () =>
      this.db.$transaction(
        async () => {
          await planReviewer(this.db, this.access, input.store_id);
          const existing = await existingPlan(this.db, input, hash);
          if (existing) return (await this.reader.present([existing], false, new Date()))[0];
        },
        { isolationLevel: 'RepeatableRead' },
      );

    // Replay must not depend on current assignee eligibility or the original upload receipt.
    if (input.evidence_image_urls.length) {
      const result = await replay();
      if (result) return result;
      await this.files.verifyUploads('ACTION', input.evidence_image_urls);
    }
    try {
      return await write(
        this.db,
        async () => {
          await this.access.requireStore(input.store_id, 'A');
          await lockWorkStore(this.db, input.store_id);
          const reviewer = await planReviewer(this.db, this.access, input.store_id);
          const existing = await existingPlan(this.db, input, hash);
          const row =
            existing ?? (await insertPlan(this.db, this.people, this.tags, input, hash, reviewer));
          return (await this.reader.present([row], false, new Date()))[0];
        },
        { retryP2034Once: true },
      );
    } catch (e) {
      // Concurrent winners can commit after the serializable snapshot. Read only, never resubmit.
      const unique = e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
      if (unique || e instanceof ConflictException) {
        const result = await replay();
        if (result) return result;
        if (unique) throw new ConflictException('创建冲突，请核对已创建的计划');
      }
      throw e;
    }
  }

  async verify(id: string, input: Verification) {
    if ('image_urls' in input && input.image_urls.length) {
      const initial = await this.db.actionItem.findFirstOrThrow({ where: { id } });
      await this.access.requireStore(initial.storeId, 'A');
      checkOperation(initial, input);
      input = { ...input, image_urls: await this.files.verifyUploads('ACTION', input.image_urls) };
    }
    return write(this.db, async () => {
      const updated = await verifyAction(this.db, this.access, id, input);
      return (await this.reader.present([updated], false, new Date()))[0];
    });
  }

  progress(id: string, contentText: string) {
    return write(this.db, async () => {
      const user = requestContext.requireUser();
      const action = await this.db.actionItem.findFirstOrThrow({ where: { id } });
      const { bindings, stores, supervised } = await this.access.current();
      if (
        !stores.has(action.storeId) ||
        ![action.assigneeUserId, action.reviewerUserId].includes(user)
      )
        throw new ForbiddenException('仅任务执行人或复核人可追加进展');
      if (action.actionType !== 'ACTION_PLAN' || !openStatuses.includes(action.status))
        throw new ConflictException('仅执行中的行动计划可追加进展');
      const operator =
        bindings.find((b) => b.storeId === action.storeId && b.roleCode !== 'SUPERVISOR') ??
        bindings.find((b) => b.roleCode === 'SUPERVISOR' && supervised.has(action.storeId));
      if (!operator) throw new ForbiddenException('无门店权限');
      await lockWorkStore(this.db, action.storeId);
      await this.db.actionItemLog.create({
        data: {
          tenantId: requestContext.requireTenant(),
          actionItemId: id,
          logType: 'PROGRESS',
          operatorUserId: user,
          operatorNameSnapshot: operator.userNameSnapshot,
          contentText,
        },
      });
      return (await this.reader.present([action], false, new Date()))[0];
    });
  }
}
