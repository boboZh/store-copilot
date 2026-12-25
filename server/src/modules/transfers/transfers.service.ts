import { randomBytes } from 'node:crypto';
import {
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { RedisService } from '../../infra/redis/redis.service';
import { write } from '../organization/write-transaction';
import { eligibleSupervisors } from '../sop/assignees';
import { TransferAdmin } from './transfer-admin';
import { Kind, openStatuses, Person, Scope, stale } from './transfer-inputs';
import { lockWorkStore } from './work-store-lock';
import { TransferPeople } from './transfer-people.service';

const ttlSeconds = 300;
const batchSize = 200;
type Entry = { id: string; revision: string; status: string; name: string };
type Preview = { scope: Scope; entries: Entry[] };
type Commit = {
  kind: Kind;
  version: string;
  target: string;
  ids?: string[];
  source?: string;
  storeId?: string;
};

function previewKey(version: string) {
  return 'handover:' + requestContext.requireUser() + ':' + version;
}

function cacheFailure(): never {
  throw new ServiceUnavailableException('交接预览暂不可用，请稍后重新预览');
}

@Injectable()
export class TransfersService {
  constructor(
    private readonly db: PrismaService,
    private readonly cache: RedisService,
    private readonly admin: TransferAdmin,
    private readonly people: TransferPeople,
  ) {}

  private async entries(scope: Scope): Promise<Entry[]> {
    const { source, storeId, kind } = scope;
    if (kind === 'PENDING_INSPECTION') {
      const sessions = await this.db.inspectionSession.findMany({
        where: { storeId, supervisorUserId: source, aiStatus: 'PENDING_CONFIRM' },
        orderBy: { id: 'asc' },
        select: { id: true, revision: true, aiStatus: true, supervisorNameSnapshot: true },
      });
      return sessions.map((s) => ({
        id: s.id,
        revision: s.revision.toString(),
        status: s.aiStatus,
        name: s.supervisorNameSnapshot,
      }));
    }
    const assignee = kind === 'ASSIGNEE';
    const items = await this.db.actionItem.findMany({
      where: {
        storeId,
        status: { in: openStatuses },
        ...(assignee ? { assigneeUserId: source } : { reviewerUserId: source }),
      },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        revision: true,
        status: true,
        assigneeNameSnapshot: true,
        reviewerNameSnapshot: true,
      },
    });
    return items.map((item) => ({
      id: item.id,
      revision: item.revision.toString(),
      status: item.status,
      name: assignee ? item.assigneeNameSnapshot : item.reviewerNameSnapshot,
    }));
  }

  private async storePath(storeId: string) {
    const store = await this.db.store.findFirst({
      where: { id: storeId, status: 'ACTIVE', region: { status: 'ACTIVE' } },
      select: { region: { select: { path: true } } },
    });
    return store?.region.path;
  }

  // A mixed batch still moves as one unit. Never remove individual tasks
  // from the preview to make an otherwise ineligible recipient fit.
  private async candidates(scope: Scope, path: string) {
    const people = await this.people.candidates(scope, path);
    if (scope.kind === 'PENDING_INSPECTION' || !people.length) return people;
    const proposals = await this.db.actionItem.findMany({
      where: {
        storeId: scope.storeId,
        status: { in: openStatuses },
        actionType: 'SOP_SUGGESTION',
        ...(scope.kind === 'ASSIGNEE'
          ? { assigneeUserId: scope.source }
          : { reviewerUserId: scope.source }),
      },
      select: { storeId: true, sopSnapshot: true },
    });
    const promoted = proposals.filter((r) => r.sopSnapshot != null);
    if (!promoted.length) return people;
    const eligible = await eligibleSupervisors(this.db, promoted);
    return people.filter((person) => eligible.has(person.userId));
  }

  async preview(scope: Scope, withOptions = false) {
    const { entries, options } = await this.db.$transaction(
      async () => {
        const path = await this.storePath(scope.storeId);
        if (!path) throw new NotFoundException('未找到有效门店');
        const entries = await this.entries(scope);
        const options = withOptions ? await this.candidates(scope, path) : [];
        return { entries, options };
      },
      { isolationLevel: 'RepeatableRead' },
    );
    const version = randomBytes(32).toString('base64url');
    if (entries.length) {
      await this.cache
        .setJson(previewKey(version), { scope, entries }, ttlSeconds)
        .catch(cacheFailure);
    }
    return { ids: entries.map((entry) => entry.id), version, options };
  }

  async commit(input: Commit) {
    if (!/^[\w-]{43}$/.test(input.version)) stale();
    const key = previewKey(input.version);
    const preview = await this.cache.getJson<Preview>(key).catch(cacheFailure);
    if (!preview || !preview.entries.length) stale();
    const { scope, entries } = preview;
    if (input.kind !== scope.kind) stale();
    if (input.ids) {
      const ids = new Set(input.ids);
      if (input.ids.length !== entries.length || entries.some((entry) => !ids.has(entry.id)))
        stale();
    } else if (input.source !== scope.source || input.storeId !== scope.storeId) stale();

    // Resolve the audit name before taking a database lock (may call IAM).
    const operator = await this.admin.operator();
    return write(this.db, async () => {
      await lockWorkStore(this.db, scope.storeId);
      const path = await this.storePath(scope.storeId);
      if (!path) stale();
      const current = await this.entries(scope);
      if (
        current.length !== entries.length ||
        current.some(
          (entry, i) =>
            entry.id !== entries[i].id ||
            entry.status !== entries[i].status ||
            entry.revision !== entries[i].revision,
        )
      )
        stale();
      const target = (await this.candidates(scope, path)).find(
        (person) => person.userId === input.target,
      );
      if (!target) throw new ConflictException('接收人不符合当前门店与职责要求，请重新选择');

      // Bound statement size while keeping every batch under the same store lock.
      for (let i = 0; i < current.length; i += batchSize) {
        await this.moveBatch(scope, current.slice(i, i + batchSize), target, operator);
      }
      // DEL is atomic. Expiration or another consumer aborts the entire SQL
      // transaction. If commit fails after DEL the caller must preview again.
      if ((await this.cache.del(key).catch(cacheFailure)) !== 1) stale();
      return { transferred: current.length };
    });
  }

  private async moveBatch(scope: Scope, entries: Entry[], target: Person, operator: Person) {
    const { storeId, kind, source } = scope;
    const tenantId = requestContext.requireTenant();
    const where = {
      storeId,
      OR: entries.map(({ id, revision }) => ({ id, revision: BigInt(revision) })),
    };
    const metadata = (entry: Entry) => ({
      storeId,
      kind,
      from: { userId: source, name: entry.name },
      to: target,
      operator,
      previousRevision: entry.revision,
      previousStatus: entry.status,
    });
    if (kind === 'PENDING_INSPECTION') {
      const moved = await this.db.inspectionSession.updateMany({
        where: { ...where, aiStatus: 'PENDING_CONFIRM', supervisorUserId: source },
        data: { supervisorUserId: target.userId, supervisorNameSnapshot: target.name },
      });
      if (moved.count !== entries.length) stale();
      // Only the audit display column is limited to 128 Unicode code points.
      const operatorName = Array.from(operator.name).slice(0, 128).join('');
      await this.db.systemAuditLog.createMany({
        data: entries.map((entry) => ({
          tenantId,
          operatorId: operator.userId,
          operatorName,
          requestId: requestContext.getRequestId(),
          resourceType: 'INSPECTION_SESSION',
          resourceId: entry.id,
          action: 'TRANSFER',
          metadata: metadata(entry),
        })),
      });
      return;
    }
    const assignee = kind === 'ASSIGNEE';
    const moved = await this.db.actionItem.updateMany({
      where: {
        ...where,
        status: { in: openStatuses },
        ...(assignee ? { assigneeUserId: source } : { reviewerUserId: source }),
      },
      data: assignee
        ? { assigneeUserId: target.userId, assigneeNameSnapshot: target.name }
        : { reviewerUserId: target.userId, reviewerNameSnapshot: target.name },
    });
    if (moved.count !== entries.length) stale();
    await this.db.actionItemLog.createMany({
      data: entries.map((entry) => ({
        tenantId,
        actionItemId: entry.id,
        logType: 'TRANSFER' as const,
        operatorUserId: operator.userId,
        operatorNameSnapshot: operator.name,
        contentText: assignee ? '执行职责交接' : '复核职责交接',
        meta: metadata(entry),
      })),
    });
  }
}
