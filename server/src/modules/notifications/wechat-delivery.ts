import { prepareDelivery } from './access';
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { NotificationLog, Prisma } from '@prisma/client';
import type Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import type { Models, PrismaService } from '../../infra/prisma/prisma.service';
import { latestVerification } from '../actions/action-access';
import { eligible } from './access';
import { allowed, dayOf, dispatch, type Outcome } from './delivery';
import { templates, enabledSince } from './scenes';
import { WechatIamError } from './wechat-iam';
import { WechatRuntime } from './wechat-runtime';
import { renderMessage, WechatSender } from './wechat-send';
import { reserve, type SendTurn } from './wechat-slot';

export const realPending = {
  channel: 'WECHAT_SUBSCRIBE',
  deliverySource: 'REAL',
  sendStatus: 'PENDING',
} as const;
const backoff = [5, 30, 120];
// C07a's opaque version is not the credential. Keep it only on the pending
// rejection, never in the queue, a terminal error or a log message.
const rejectedPrefix = 'TOKEN_REJECTED:';
function rejectedVersion(row: NotificationLog) {
  if (row.tokenRetries && row.attemptId && row.errorMsg?.startsWith(rejectedPrefix))
    return row.errorMsg.slice(rejectedPrefix.length);
}

function nextTime(row: NotificationLog, date: Date) {
  if (row.scene === dispatch || allowed(row.scene, date)) return date;
  const morning = +dayOf(date) + 3600000;
  return new Date(morning > +date ? morning : morning + 86400000);
}

function pending(row: NotificationLog) {
  return {
    ...realPending,
    id: row.id,
    attemptId: row.attemptId,
    transientRetries: row.transientRetries,
    tokenRetries: row.tokenRetries,
    nextAttemptAt: row.nextAttemptAt,
    bindingId: row.bindingId,
  };
}
function preference(row: NotificationLog) {
  return {
    membershipId: row.membershipId,
    clientId: row.clientId!,
    appId: row.appId!,
    scene: row.scene,
    templateId: row.templateId!,
  };
}
function unknown(id: string, attemptId: string) {
  return { id, attemptId, sendStatus: 'FAILED', errorMsg: 'DELIVERY_UNKNOWN' } as const;
}
function skip(errorMsg: string) {
  return { sendStatus: 'SKIPPED', errorMsg, nextAttemptAt: null } as const;
}
function failure(errorMsg: string) {
  return { sendStatus: 'FAILED', errorMsg, nextAttemptAt: null } as const;
}

export class WechatDelivery {
  private readonly qps: number;
  private readonly logger = new Logger('WechatDelivery');
  constructor(
    private readonly db: PrismaService,
    private readonly config: ConfigService,
    private readonly redis: Redis,
    private readonly runtime: WechatRuntime,
    private readonly sender: Pick<WechatSender, 'send'>,
    private readonly clock = () => new Date(),
  ) {
    this.qps = Number(config.get('WECHAT_SEND_QPS', 5));
  }

  private mapping(row: NotificationLog, now: Date) {
    const since = enabledSince(this.config, now);
    const { clientId, appId } = this.runtime.target;
    if (!since || row.createdAt < since || row.clientId !== clientId || row.appId !== appId) return;
    return templates(this.config, clientId).find(
      (t) =>
        t.scene === row.scene &&
        t.template_id === row.templateId &&
        t.version === row.templateVersion &&
        t.app_id === appId,
    );
  }

  private retry(
    row: NotificationLog,
    reason: string,
    retryAfter = 0,
  ): Prisma.NotificationLogUpdateManyMutationInput {
    const seconds = backoff[row.transientRetries];
    if (!seconds) return failure(reason);
    const wait = Math.max(retryAfter, seconds + Math.random() * seconds * 0.2);
    const nextAttemptAt = nextTime(row, new Date(+this.clock() + Math.ceil(wait * 1000)));
    return {
      sendStatus: 'PENDING',
      errorMsg: rejectedVersion(row) ? row.errorMsg : reason,
      transientRetries: { increment: 1 },
      nextAttemptAt,
    };
  }

  private async update(
    row: NotificationLog,
    data: Prisma.NotificationLogUpdateManyMutationInput,
    attemptId?: string,
  ) {
    const where = attemptId ? unknown(row.id, attemptId) : pending(row);
    const updated = await this.db.notificationLog.updateMany({ where, data });
    if (updated.count && data.sendStatus === 'FAILED')
      this.logger.warn({ event: row.id, attemptId, outcome: data.errorMsg });
  }

  private async local(tx: Models, row: NotificationLog, now: Date) {
    const profile = await tx.businessProfile.findFirst({
      where: {
        membershipId: row.membershipId,
        accountId: row.accountId,
        accessStatus: 'ACTIVE',
        removedAt: null,
      },
      select: { membershipId: true },
    });
    if (!profile || !(await eligible(tx, [row], now, undefined, 'WECHAT_SUBSCRIBE')).has(row))
      return { stop: skip('INELIGIBLE') };
    const choice = await tx.wechatSubscriptionPreference.findFirst({ where: preference(row) });
    if (
      choice &&
      choice.status === 'PENDING' &&
      (row.bindingId || choice.sequence === row.preferenceSequence)
    )
      return { stop: { nextAttemptAt: nextTime(row, new Date(+now + 5000)) } };
    if (
      !choice ||
      choice.status !== 'ALLOWED' ||
      !row.bindingId ||
      choice.bindingId !== row.bindingId ||
      choice.sequence < row.preferenceSequence!
    )
      return { stop: skip('NOT_SUBSCRIBED') };
    return { sequence: choice.sequence };
  }

  private async inspect(initial: NotificationLog, claim: boolean) {
    await prepareDelivery(this.db, [initial], this.clock(), 'WECHAT_SUBSCRIBE');
    return this.db.$transaction(
      async (tx) => {
        await this.db.lockTenantAuthz('share');
        await this.db.lockProfiles([initial.membershipId]);
        await this.db.lockNotificationTask(initial.bizId);
        const where = pending(initial);
        const row = await tx.notificationLog.findFirst({ where });
        if (!row) return;
        const now = this.clock();
        const bizDate = dayOf(now);
        const stop = async (data: Prisma.NotificationLogUpdateManyMutationInput) => {
          await tx.notificationLog.updateMany({ where, data });
          return undefined;
        };
        if (row.bizDate > bizDate || (row.nextAttemptAt && row.nextAttemptAt > now)) return;
        if (!allowed(row.scene, now)) return stop({ nextAttemptAt: nextTime(row, now) });
        const item = this.mapping(row, now);
        if (!item) return stop(skip('CONFIG_CHANGED'));
        const result = await this.local(tx, row, now);
        if (result.stop) return stop(result.stop);
        if (
          +row.bizDate !== +bizDate &&
          (await tx.notificationLog.findFirst({
            where: {
              bizDate,
              membershipId: row.membershipId,
              scene: row.scene,
              bizId: row.bizId,
              channel: row.channel,
            },
            select: { id: true },
          }))
        )
          return stop(skip('DUPLICATE'));
        if (!claim) return { ready: true } as const;
        const task = await tx.actionItem.findFirstOrThrow({
          where: { id: row.bizId },
          select: {
            store: { select: { name: true } },
            category: { select: { name: true, isSystemFixed: true } },
            actionType: true,
            deadlineAt: true,
            logs: { ...latestVerification, select: { createdAt: true } },
          },
        });
        const message = renderMessage(item, row, {
          store: task.store.name,
          category: task.category.isSystemFixed ? task.category.name : undefined,
          actionType: task.actionType,
          deadline: task.deadlineAt,
          submitted: task.logs[0]?.createdAt,
        });
        if (!message) return stop(failure('INVALID_FIELDS'));
        const attemptId = randomUUID(),
          attemptSequence = result.sequence;
        const changed = await tx.notificationLog.updateMany({
          where,
          data: {
            bizDate,
            attemptId,
            attemptSequence,
            sendStatus: 'FAILED',
            errorMsg: 'DELIVERY_UNKNOWN',
            nextAttemptAt: null,
          },
        });
        if (changed.count === 1) return { attemptId, attemptSequence, bizDate, message } as const;
      },
      // Read after acquiring the locks. A snapshot taken while waiting could
      // predate the refusal that just released the profile lock.
      { isolationLevel: 'ReadCommitted' },
    );
  }

  // The handshake can outlive a refusal or reassignment. Read the claimed
  // attempt under the same locks as inspect, then release them before I/O.
  private async stillEligible(row: NotificationLog, attemptId: string, sequence: bigint) {
    await prepareDelivery(this.db, [row], this.clock(), 'WECHAT_SUBSCRIBE');
    return this.db.$transaction(
      async (tx) => {
        await this.db.lockTenantAuthz('share');
        await this.db.lockProfiles([row.membershipId]);
        await this.db.lockNotificationTask(row.bizId);
        const claimed = await tx.notificationLog.findFirst({
          where: unknown(row.id, attemptId),
        });
        if (!claimed || claimed.attemptSequence !== sequence) return false;
        const result = await this.local(tx, claimed, this.clock());
        return result.sequence === sequence;
      },
      { isolationLevel: 'ReadCommitted' },
    );
  }

  private async dependency(row: NotificationLog, error: unknown) {
    const reason = error instanceof WechatIamError ? error.reason : 'UNAVAILABLE';
    if (reason === 'PRODUCT_NOT_SUBSCRIBED') return this.update(row, skip(reason));
    if (reason === 'CONFIGURATION') return this.update(row, failure(reason));
    const retryAfter = error instanceof WechatIamError ? error.retryAfter : undefined;
    await this.update(row, this.retry(row, reason, retryAfter));
  }

  async deliver(id: string, turn?: SendTurn) {
    const row = await this.db.notificationLog.findFirst({ where: { ...realPending, id } });
    const now = this.clock();
    if (!row || !enabledSince(this.config, now) || !(await this.inspect(row, false))) return;
    let credential, slot;
    try {
      credential = await this.runtime.credential(rejectedVersion(row));
      slot = await reserve(this.redis, this.runtime.target.appId, this.qps, turn);
    } catch (error) {
      return this.dependency(row, error);
    }
    if (!slot) return 'requeue' as const;
    let called = false;
    try {
      let recipient;
      try {
        recipient = (await this.runtime.resolveRecipients([row.membershipId])).get(
          row.membershipId,
        );
        if (!recipient) throw new WechatIamError('UNAVAILABLE');
      } catch (error) {
        return this.dependency(row, error);
      }
      if (recipient.status !== 'AVAILABLE' || recipient.binding_id !== row.bindingId)
        return this.update(row, skip('RECIPIENT_CHANGED'));
      if (+dayOf(this.clock()) !== +dayOf(now)) return 'requeue' as const;
      const claim = await this.inspect(row, true);
      if (!claim || !claim.attemptId) return;
      const { attemptId, attemptSequence, bizDate, message } = claim;
      const lease = slot;
      const token = credential;
      let sentAt = now;
      const ready = async () => {
        if (!(await lease.valid().catch(() => false))) return false;
        const item = this.mapping(row, this.clock());
        sentAt = this.clock();
        return (
          item?.environment === message.miniprogram_state &&
          this.runtime.current(token) &&
          allowed(row.scene, sentAt) &&
          +dayOf(sentAt) === +bizDate &&
          +bizDate === +dayOf(now)
        );
      };
      const defer = async () => {
        await this.update(
          row,
          {
            attemptId: row.attemptId,
            attemptSequence: row.attemptSequence,
            sendStatus: 'PENDING',
            nextAttemptAt: nextTime(row, this.clock()),
            errorMsg: row.errorMsg,
          },
          attemptId,
        );
        return 'requeue' as const;
      };
      // Check both before opening the connection and after the handshake.
      // Only the actual POST starts the shared minimum interval.
      if (!(await ready())) return defer();
      const onWrite = () => {
        called = true;
        void lease.release(true);
      };
      const started = performance.now();
      const receipt = this.sender.send(message, recipient.openid, token.value, {
        beforeWrite: async () =>
          (await this.stillEligible(row, attemptId, attemptSequence)) && ready(),
        onWrite,
      });
      const outcome = await receipt.catch((): Outcome => ({ kind: 'UNKNOWN' }));
      if ('deferred' in outcome) return defer();
      if (!called && outcome.kind !== 'NOT_CALLED') onWrite();
      this.logger.debug({
        operation: 'WECHAT_SEND',
        attemptId,
        elapsedMs: Math.round(performance.now() - started),
        outcome: outcome.kind,
      });
      return this.settle(row, outcome, attemptId, attemptSequence, sentAt, token.version);
    } finally {
      if (!called) await slot.release(false);
    }
  }

  private async settle(
    row: NotificationLog,
    outcome: Outcome,
    attemptId: string,
    attemptSequence: bigint,
    start: Date,
    version: string,
  ) {
    const { id } = row;
    const uncalled = { attemptId: row.attemptId, attemptSequence: row.attemptSequence };
    if (outcome.kind === 'NOT_CALLED')
      return this.update(row, { ...uncalled, ...this.retry(row, 'NOT_CALLED') }, attemptId);
    if (outcome.kind === 'UNKNOWN') {
      this.logger.warn({ event: id, attemptId, outcome: 'DELIVERY_UNKNOWN' });
      return;
    }
    const { code } = outcome;
    if (code === 0)
      return this.update(row, { sendStatus: 'SENT', sentAt: start, errorMsg: null }, attemptId);
    if (code === 43101) {
      return this.db.$transaction(async (tx) => {
        await this.db.lockProfiles([row.membershipId]);
        const result = await tx.notificationLog.updateMany({
          where: unknown(id, attemptId),
          data: skip('43101'),
        });
        if (result.count)
          await tx.wechatSubscriptionPreference.updateMany({
            where: {
              ...preference(row),
              status: 'ALLOWED',
              sequence: attemptSequence,
              bindingId: row.bindingId,
            },
            data: { status: 'DENIED' },
          });
      });
    }
    if (code === 40001 || code === 42001) {
      this.runtime.reject(version);
      if (!row.tokenRetries) {
        // Another replica must be able to resume even if IAM has not yet
        // seen the rejection (e.g. the first request was rate limited).
        const rejection = rejectedPrefix + version;
        try {
          await this.runtime.credential(version);
        } catch (error) {
          const data =
            error instanceof WechatIamError && error.reason === 'CONFIGURATION'
              ? failure('CONFIGURATION')
              : this.retry(
                  row,
                  'TOKEN_UNAVAILABLE',
                  error instanceof WechatIamError ? error.retryAfter : undefined,
                );
          if (data.sendStatus === 'PENDING') data.errorMsg = rejection;
          return this.update(row, { ...data, tokenRetries: 1 }, attemptId);
        }
        await this.update(
          row,
          {
            sendStatus: 'PENDING',
            errorMsg: rejection,
            tokenRetries: 1,
            nextAttemptAt: nextTime(row, this.clock()),
          },
          attemptId,
        );
        return 'requeue' as const;
      }
    }
    return this.update(row, failure(String(code)), attemptId);
  }
}
