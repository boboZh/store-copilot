import type { ConfigService } from '@nestjs/config';
import type { Prisma } from '@prisma/client';
import type { Queue } from 'bullmq';
import { requestContext } from '../../common/context/request-context';
import type { PrismaService } from '../../infra/prisma/prisma.service';
import { dueReceipts } from './consent';
import { windowOpen } from './daily';
import { dayOf, dispatch, scheduled } from './delivery';
import { enabledSince } from './scenes';
import { realPending } from './wechat-delivery';
import { notificationJob, type Lane, type Message } from './notification-queue';

type Publish = Queue<Message>['addBulk'];
type DispatchKey = { createdAt: Date; id: string };
type DispatchPage = { after: DispatchKey; through: DispatchKey };

// Each lane has a separate cursor, so busy tenants cannot starve the next
// tenant or prevent consent checks. The durable rows survive a lost cursor.
export class NotificationPublisher {
  private readonly cursors = new Map<Lane, string>();
  private readonly dispatchPages = new Map<string, DispatchPage>();
  constructor(
    private readonly db: PrismaService,
    private readonly config: ConfigService,
    private readonly clock: () => Date,
  ) {}

  private async page(
    lane: Lane,
    now: Date,
    limit: number,
    cursor?: DispatchPage,
  ): Promise<{ rows: { id: string }[]; next?: DispatchPage }> {
    if (lane === 'consent') return { rows: await dueReceipts(this.db, this.config, now) };
    const since = enabledSince(this.config, now);
    if (!since) return { rows: [] };
    const where: Prisma.NotificationLogWhereInput = {
      ...realPending,
      scene: lane === 'dispatch' ? dispatch : { in: scheduled },
      createdAt: { gte: since },
      bizDate: { lte: dayOf(now) },
      OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
    };
    if (cursor) {
      const { after, through } = cursor;
      where.AND = [
        {
          OR: [
            { createdAt: { gt: after.createdAt } },
            { createdAt: after.createdAt, id: { gt: after.id } },
          ],
        },
        {
          OR: [
            { createdAt: { lt: through.createdAt } },
            { createdAt: through.createdAt, id: { lte: through.id } },
          ],
        },
      ];
    }
    const select = { id: true, createdAt: true } as const;
    const rows = await this.db.notificationLog.findMany({
      where,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select,
    });
    if (lane !== 'dispatch' || rows.length < limit) return { rows };
    // Bound each tenant's backlog once. New arrivals beyond this key belong
    // to the next sweep, even if workers have left every current row pending.
    const after = rows[rows.length - 1];
    const through =
      cursor?.through ??
      (await this.db.notificationLog.findFirst({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select,
      }));
    if (!through || through.id === after.id) return { rows };
    return { rows, next: { after, through } };
  }

  private revisits() {
    const tenants = [];
    for (const tenantId of this.dispatchPages.keys()) {
      tenants.push({ tenantId });
      if (tenants.length === 100) break;
    }
    return tenants;
  }

  async poll(addBulk: Publish, active: () => boolean) {
    for (const lane of ['consent', 'dispatch', 'scheduled'] as const) {
      const urgent = lane === 'dispatch';
      if (lane !== 'consent' && !enabledSince(this.config, this.clock())) continue;
      // BullMQ cannot prioritize dispatches it hasn't seen. Finish the
      // cross-tenant dispatch sweep, including any pages left for later ticks.
      if (
        lane === 'scheduled' &&
        (this.cursors.has('dispatch') || this.dispatchPages.size || !windowOpen(this.clock()))
      )
        continue;
      let budget = 100;
      const revisit = urgent && !this.cursors.has(lane) && this.dispatchPages.size > 0;
      const tenants = revisit
        ? this.revisits()
        : await this.db.aiWatchdogTenants(this.cursors.get(lane));
      for (const { tenantId } of tenants) {
        if (!active()) return;
        const now = this.clock();
        if (lane === 'scheduled' && !windowOpen(now)) return;
        const cursor = revisit ? this.dispatchPages.get(tenantId) : undefined;
        const { rows, next } = await requestContext.runForTenant(tenantId, () =>
          this.page(lane, now, Math.min(50, budget), cursor),
        );
        if (!active()) return;
        const batch = rows.slice(0, budget);
        if (batch.length) await addBulk(batch.map(({ id }) => notificationJob(tenantId, id, lane)));
        // Advance only after publication. Rotate unfinished tenants to the tail.
        if (revisit) this.dispatchPages.delete(tenantId);
        if (next) this.dispatchPages.set(tenantId, next);
        if (!revisit) this.cursors.set(lane, tenantId);
        budget -= batch.length;
        if (!budget) break;
      }
      const finishedPage =
        budget > 0 || (urgent && this.cursors.get(lane) === tenants.at(-1)?.tenantId);
      if (!revisit && finishedPage && tenants.length < 100) this.cursors.delete(lane);
    }
  }
}
