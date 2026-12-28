import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { RedisService } from '../../infra/redis/redis.service';
import {
  AiBatchService,
  Batch,
  batchSelect,
  deadlineOf,
  executionMs,
  lifetimeMs,
  rounds,
} from './ai-batch';
import { AiJob, AiQueue } from './ai-queue';

const interval = 60_000;
const pageSize = 100;
const tenantConcurrency = 4;
const queueConcurrency = 8;
const turnMs = 1000;
const sweepBudgetMs = 48_000;

// Start after the previous minute's last checked ID. On reaching the end,
// wrap once to include older IDs and newly eligible rows in the same sweep.
interface TrackCursor {
  after?: string;
  wrap?: string;
  through?: string;
}
interface ScanCursor {
  tenantId: string;
  A: TrackCursor | null;
  B: TrackCursor | null;
}

function resume(after?: string): TrackCursor {
  return after ? { after, wrap: after } : {};
}

@Injectable()
export class AiWatchdog {
  private readonly log = new Logger(AiWatchdog.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private resumeTenant?: string;
  private readonly positions = new Map<string, Partial<Record<AiJob['stream'], string>>>();

  constructor(
    private readonly db: PrismaService,
    private readonly redis: RedisService,
    private readonly queue: AiQueue,
    private readonly batches: AiBatchService,
  ) {}

  start() {
    if (this.timer) return;
    const tick = () => {
      if (this.running) return;
      this.running = this.sweep()
        .catch(() => this.log.error('AI 巡检失败'))
        .finally(() => {
          this.running = undefined;
        });
    };
    this.timer = setInterval(tick, interval);
    tick();
  }

  async stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }

  async sweep() {
    const now = Date.now();
    const before = new Date(now - interval);
    const groups: ScanCursor[][] = [];
    let after: string | undefined;
    // Finish database expiry for every tenant before any queue I/O.
    for (;;) {
      const tenants = await this.db.aiWatchdogTenants(after);
      if (!tenants.length) break;
      for (let i = 0; i < tenants.length; i += tenantConcurrency) {
        const group = tenants.slice(i, i + tenantConcurrency);
        await Promise.all(
          group.map(({ tenantId }) => this.forTenant(tenantId, () => this.expire(now))),
        );
        groups.push(
          group.map(({ tenantId }) => {
            const last = this.positions.get(tenantId);
            return { tenantId, A: resume(last?.A), B: resume(last?.B) };
          }),
        );
      }
      after = tenants[tenants.length - 1].tenantId;
    }

    const active = new Set(groups.flat().map((cursor) => cursor.tenantId));
    for (const id of this.positions.keys()) {
      if (!active.has(id)) this.positions.delete(id);
    }

    // Resume at the first unserved group after a busy minute. Each track
    // yields after a slow batch, so one backlog cannot monopolize the lease.
    const start = groups.findIndex((group) => group.some((t) => t.tenantId === this.resumeTenant));
    if (start > 0) groups.push(...groups.splice(0, start));
    this.resumeTenant = undefined;
    let pending = groups;
    while (pending.length) {
      const next: ScanCursor[][] = [];
      for (const group of pending) {
        if (Date.now() >= now + sweepBudgetMs) {
          this.resumeTenant = group[0].tenantId;
          return;
        }
        await Promise.all(
          group.map((cursor) =>
            this.forTenant(cursor.tenantId, () => this.scanTenant(cursor, before)).then((ok) => {
              if (!ok) cursor.A = cursor.B = null;
            }),
          ),
        );
        const more = group.filter((t) => t.A != null || t.B != null);
        if (more.length) next.push(more);
      }
      pending = next;
    }
  }

  private async forTenant(tenantId: string, work: () => Promise<void>) {
    try {
      await requestContext.runForTenant(tenantId, work);
      return true;
    } catch {
      this.log.error('AI 租户巡检失败');
      return false;
    }
  }

  private async expire(now: number) {
    const expired = {
      OR: [
        { aiBatchStartedAt: { lte: new Date(now - lifetimeMs) } },
        { aiExecutionStartedAt: { lte: new Date(now - executionMs) } },
      ],
    };
    const data = { aiStatus: 'FAILED' as const, aiErrorMsg: 'AI 解析超时' };
    await this.db.voiceMemo.updateMany({ where: { aiStatus: 'PENDING', ...expired }, data });
    await this.db.inspectionSession.updateMany({
      where: { aiStatus: 'PROCESSING', ...expired },
      data,
    });
  }

  private async scanTenant(cursor: ScanCursor, before: Date) {
    const { A, B } = cursor;
    // A failed or contested lease is retried on the next minute, not in a busy loop.
    cursor.A = cursor.B = null;
    const token = randomUUID();
    const key = 'ai:watchdog';
    if (!(await this.redis.acquireLock(key, token, 60))) return;
    try {
      if (A) cursor.A = await this.scan('A', before, A);
      if (B) cursor.B = await this.scan('B', before, B);
      const position = { A: cursor.A?.after, B: cursor.B?.after };
      if (position.A || position.B) this.positions.set(cursor.tenantId, position);
      else this.positions.delete(cursor.tenantId);
    } finally {
      await this.redis.releaseLock(key, token);
    }
  }

  private async scan(
    stream: AiJob['stream'],
    before: Date,
    cursor: TrackCursor,
  ): Promise<TrackCursor | null> {
    const until = Date.now() + turnMs;
    for (;;) {
      const { after, through } = cursor;
      const range = { ...(after ? { gt: after } : {}), ...(through ? { lte: through } : {}) };
      const where = { updatedAt: { lt: before }, ...(after || through ? { id: range } : {}) };
      const page = { select: batchSelect, orderBy: { id: 'asc' } as const, take: pageSize };
      const rows: Batch[] =
        stream === 'A'
          ? await this.db.voiceMemo.findMany({ ...page, where: { ...where, aiStatus: 'PENDING' } })
          : await this.db.inspectionSession.findMany({
              ...page,
              where: { ...where, aiStatus: 'PROCESSING' },
            });
      for (let i = 0; i < rows.length; i += queueConcurrency) {
        const group = rows.slice(i, i + queueConcurrency);
        const checks = await Promise.allSettled(
          group.map((row) =>
            this.check(
              {
                tenantId: requestContext.requireTenant(),
                stream,
                sourceId: row.id,
                retryCount: row.aiRetryCount,
              },
              row,
            ),
          ),
        );
        const failures = checks.filter((result) => result.status === 'rejected').length;
        if (failures) this.log.warn('AI 任务巡检暂不可用');
        // If the queue is unavailable, avoid paying one timeout per record.
        // No failed lookup counts as a missing job.
        if (failures === group.length) return null;
        cursor.after = group[group.length - 1].id;
        if (Date.now() >= until && (i + group.length < rows.length || rows.length === pageSize))
          return cursor;
      }
      if (rows.length < pageSize) {
        if (!cursor.wrap) return null;
        cursor = { through: cursor.wrap };
        if (Date.now() >= until) return cursor;
      }
    }
  }

  private async check(job: AiJob, row: Batch) {
    const state = await this.queue.state(job);
    const missing = state === 'unknown' || state === 'completed' || state === 'failed';
    if (Date.now() >= deadlineOf(row) || (missing && row.aiAttemptCount >= rounds)) {
      await this.batches.fail(job, row);
    } else if (missing && (await this.batches.canRecover(job, row))) {
      await this.queue.recover(job, state);
    }
  }
}
