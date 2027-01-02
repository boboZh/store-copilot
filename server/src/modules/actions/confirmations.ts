import { businessAccess } from '../permissions/business-v2';
import { DispatchPublisher } from '../notifications/notification-queue';
import { writeWithConsent } from '../notifications/scenes';
import {
  Body,
  Controller,
  HttpCode,
  Injectable,
  NotFoundException,
  Post,
  Query,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCode } from '../../common/exceptions/error-code.enum';
import { isTransactionConflict } from '../../common/exceptions/transaction-conflict';
import { Models, PrismaService } from '../../infra/prisma/prisma.service';
import { storeWhere } from '../../infra/prisma/store-scope';
import { RedisService } from '../../infra/redis/redis.service';
import { parse, uuid } from '../organization/inputs';
import { candidateChanged } from '../organization/defaults';
import { changed, outsideScope } from '../permissions/authorization-errors';
import { RequireSelectedOperation } from '../permissions/operation.guard';
import { AuthorizationService, rejectStoreAccess } from '../permissions/store-access.service';
import { VerifiedPeople, PeopleCheck } from '../permissions/verified-people';
import { Creation, PreviewInput, previewInput } from './confirmation-input';
import { ProposedTask, Responsibility, resolveResponsibilities } from './responsibility';

export function staleConfirmation(): never {
  throw new BusinessException(ErrorCode.CONFLICT, '确认内容已变化或过期，请重新确认', 409, {
    reason: 'CONFIRMATION_STALE',
  });
}
function unavailable(): never {
  throw new BusinessException(ErrorCode.EXTERNAL_SERVICE_ERROR, '确认服务暂时不可用', 503, {
    reason: 'AUTH_STATE_UNAVAILABLE',
  });
}

export function digest(value: unknown) {
  // DTOs convert instants to Date; JSON serializes those in UTC. Preserve order of arrays.
  return createHash('sha256')
    .update(
      JSON.stringify(value, (_key, v: unknown) => {
        if (typeof v === 'bigint') return v.toString();
        if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
        return Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        );
      }),
    )
    .digest('hex');
}
export type Draft = {
  // Include immutable source evidence and revision, not just the displayed summary.
  version: unknown;
  items: ProposedTask[];
  related?: string[];
  validate?: (check: PeopleCheck) => Promise<void>;
  write: (
    responsibilities: Responsibility[],
    check: PeopleCheck,
    dispatches: string[],
  ) => Promise<string[]>;
};
export type CreationAdapter = {
  // Must also work on a committed source. No mutation or new-recipient checks on replay.
  access: (tx: Models) => Promise<string[]>;
  // A consumed aggregate is no longer in the live frequency query.
  committedStores?: (tx: Models, ids: string[]) => Promise<string[]>;
  afterScope?: (tx: Models) => Promise<void>;
  draft: (tx: Models, claimed: boolean) => Promise<Draft>;
  replay?: (tx: Models) => Promise<string[] | null>;
  prepare?: () => Promise<void>;
  // Only inspection confirmation must claim before reading any business rows.
  claim?: (tx: Models, version: unknown) => Promise<void>;
};
type Factory = (input: PreviewInput) => CreationAdapter;
type Preview = { requestHash: string; summaryHash: string; expires: number };
const receipt = z.object({ request_hash: z.string(), action_ids: z.array(uuid).nonempty() });

function binding(input: PreviewInput) {
  const {
    tenantId,
    accountId,
    membershipId,
    roleId,
    grantId,
    sessionRef,
    contextVersion,
    clientId,
  } = requestContext.requireSubject();
  return digest({
    input,
    tenantId,
    accountId,
    membershipId,
    roleId,
    grantId,
    sessionRef,
    contextVersion,
    clientId,
  });
}
function key(id: string) {
  return 'confirmation:' + id;
}
function participants(draft: Draft) {
  return [
    ...new Set([
      ...draft.items.flatMap((i) => [i.assignee_membership_id, i.reviewer_membership_id]),
      ...(draft.related ?? []),
    ]),
  ].sort();
}

@Injectable()
export class Confirmations {
  private readonly sources = new Map<Creation, Factory>();
  constructor(
    private readonly db: PrismaService,
    private readonly redis: RedisService,
    private readonly auth: AuthorizationService,
    private readonly people: VerifiedPeople,
    private readonly publisher: DispatchPublisher,
  ) {}
  register(operation: Creation, factory: Factory) {
    if (this.sources.has(operation)) throw new Error('重复的确认来源');
    this.sources.set(operation, factory);
  }
  private source(input: PreviewInput) {
    const factory = this.sources.get(input.operation);
    if (!factory) throw new NotFoundException();
    return factory(input);
  }

  private read<T>(work: (tx: Models) => Promise<T>) {
    return this.db.$transaction(work, { isolationLevel: 'RepeatableRead' });
  }
  private async authorized(
    tx: Models,
    input: PreviewInput,
    adapter: CreationAdapter,
    result?: string[],
  ) {
    const plan = await this.auth.scope(tx, requestContext.requireSubject(), input.operation);
    const source =
      result && adapter.committedStores
        ? await adapter.committedStores(tx, result)
        : await adapter.access(tx);
    const stores = [...new Set(source)].sort();
    if (!stores.length) outsideScope();
    if (
      (plan.replica
        ? (await this.db.replicaStores(stores, plan)).length
        : await tx.store.count({ where: { AND: [storeWhere(plan), { id: { in: stores } }] } })) !==
      stores.length
    )
      return rejectStoreAccess(tx, stores);
    await adapter.afterScope?.(tx);
    return stores;
  }
  private async original(tx: Models, id: string, input: PreviewInput) {
    const row = await tx.systemAuditLog.findFirst({
      where: { resourceId: id, action: 'TASK_CONFIRMED' },
    });
    if (!row) return null;
    const result = receipt.safeParse(row.metadata);
    if (!result.success || result.data.request_hash !== binding(input)) staleConfirmation();
    return result.data.action_ids;
  }
  private async verify(input: PreviewInput, adapter: CreationAdapter, archive = false) {
    const initial = await this.read(async (tx) => {
      const stores = await this.authorized(tx, input, adapter);
      const draft = await adapter.draft(tx, false);
      if (archive !== (draft.items.length === 0)) staleConfirmation();
      const ids = participants(draft);
      const rows = await tx.businessProfile.findMany({ where: { membershipId: { in: ids } } });
      if (rows.length !== ids.length) candidateChanged();
      return { stores, rows, fingerprint: digest(draft), version: draft.version };
    });
    await adapter.prepare?.();
    const check = await this.people.check(initial.rows);
    return { ...initial, check };
  }
  private async evaluate(
    tx: Models,
    input: PreviewInput,
    adapter: CreationAdapter,
    initial: Awaited<ReturnType<Confirmations['verify']>>,
    claimed = false,
  ) {
    const stores = await this.authorized(tx, input, adapter);
    const draft = await adapter.draft(tx, claimed);
    if (stores.join() !== initial.stores.join() || digest(draft) !== initial.fingerprint)
      staleConfirmation();
    const roles = await resolveResponsibilities(
      tx,
      this.people,
      initial.check,
      input.operation,
      stores,
      draft.items,
    );
    await draft.validate?.(initial.check);
    const items = draft.items.map((item, i) => ({
      action_type: item.action_type,
      title: item.title,
      description: item.description,
      deadline_at: item.deadline_at?.toISOString() ?? null,
      source_ids: item.source_ids,
      assignee: {
        membership_id: roles[i].assigneeMembershipId,
        name: roles[i].assigneeNameSnapshot,
      },
      reviewer: {
        membership_id: roles[i].reviewerMembershipId,
        name: roles[i].reviewerNameSnapshot,
      },
    }));
    const summary = { items };
    return {
      draft,
      roles,
      summary,
      summaryHash: digest({ stores, summary, source: initial.fingerprint }),
    };
  }
  async preview(input: PreviewInput) {
    const adapter = this.source(input);
    const initial = await this.verify(input, adapter);
    const { summary, summaryHash } = await this.read((tx) =>
      this.evaluate(tx, input, adapter, initial),
    );
    const id = randomUUID(),
      expires = Math.floor(Date.now() / 1000) + 300;
    try {
      await this.redis.setJson(key(id), { requestHash: binding(input), summaryHash, expires }, 300);
    } catch {
      unavailable();
    }
    return { confirmation_id: id, expires_at: expires, summary };
  }
  async commit(id: string | null, input: PreviewInput): Promise<string[]> {
    const archive = id === null;
    if (archive && (input.operation !== 'inspection.confirm' || input.payload.decisions.length))
      staleConfirmation();
    const actor = requestContext.requireSubject();
    const adapter = this.source(input);
    let validPreview = false;
    const replay = () =>
      this.read(async (tx) => {
        if (!archive && adapter.committedStores) {
          await this.auth.scope(tx, actor, input.operation);
          const result = await this.original(tx, id, input);
          if (result) await this.authorized(tx, input, adapter, result);
          return result;
        }
        await this.authorized(tx, input, adapter);
        if (archive) return null;
        const exact = await this.original(tx, id, input);
        if (exact || !validPreview || !adapter.replay) return exact;
        return adapter.replay(tx);
      });
    const existing = await replay();
    if (existing) return existing;
    try {
      const hash = binding(input);
      let preview: Preview | null = null;
      if (!archive) {
        try {
          preview = await this.redis.getJson<Preview>(key(id));
        } catch {
          unavailable();
        }

        if (
          !preview ||
          preview.requestHash !== hash ||
          !Number.isSafeInteger(preview.expires) ||
          preview.expires * 1000 <= Date.now()
        )
          staleConfirmation();
        validPreview = true;
        if (adapter.replay) {
          const prior = await replay();
          if (prior) return prior;
        }
      }
      const initial = await this.verify(input, adapter, archive);
      if (actor.platform) await this.read((tx) => this.evaluate(tx, input, adapter, initial));
      await actor.platform?.write(input.operation, initial.stores);
      const result = await writeWithConsent(
        this.db,
        async (tx) => {
          await this.db.lockTenantAuthz('share');
          if (
            (await this.db.lockRoleSession(actor.clientId, actor.sessionRef)) !== actor.membershipId
          )
            changed('SESSION_CHANGED');
          await this.db.lockProfiles([actor.membershipId, ...initial.check.members.keys()]);
          await this.auth.scope(tx, actor, input.operation);
          if (input.operation === 'inspection.confirm') {
            if (!adapter.claim) staleConfirmation();
            await adapter.claim(tx, initial.version);
          } else {
            for (const storeId of initial.stores) {
              const lock = businessAccess()
                ? await businessAccess()!.db.lockBusinessStore(storeId)
                : await tx.store.updateMany({
                    where: { id: storeId, status: 'ACTIVE' },
                    data: { status: 'ACTIVE' },
                  });
              if (lock.count !== 1) staleConfirmation();
            }
          }
          const { roles, draft, summaryHash } = await this.evaluate(
            tx,
            input,
            adapter,
            initial,
            true,
          );
          if (
            !archive &&
            (!preview ||
              summaryHash !== preview.summaryHash ||
              preview.expires * 1000 <= Date.now())
          )
            staleConfirmation();
          // Collect only this transaction's events. A consent conflict may
          // roll the attempt back and build a fresh draft.
          const dispatches: string[] = [];
          const ids = await draft.write(roles, initial.check, dispatches);
          if (ids.length !== roles.length || new Set(ids).size !== ids.length) staleConfirmation();
          if (archive) return { ids, dispatches };
          const creator = roles[0];
          await tx.systemAuditLog.create({
            data: {
              tenantId: actor.tenantId,
              operatorMembershipId: actor.membershipId,
              operatorAccountId: actor.accountId,
              operatorNameSnapshot: creator.creatorNameSnapshot,
              roleId: actor.roleId,
              contextVersion: actor.contextVersion,
              requestId: requestContext.getRequestId(),
              action: 'TASK_CONFIRMED',
              resourceType: 'CONFIRMATION',
              resourceId: id,
              metadata: {
                operation: input.operation,
                source_id: input.source_id,
                request_hash: hash,
                payload_hash: digest(input.payload),
                summary_hash: summaryHash,
                role_id: actor.roleId,
                action_ids: ids,
                responsibilities: roles,
              },
            },
          });
          return { ids, dispatches };
        },
        { isolationLevel: 'Serializable', timeout: 15000 },
      );
      if (result.dispatches.length) await this.publisher.publish(result.dispatches);
      // A committed receipt is authoritative even if Redis cleanup fails.
      if (!archive) await this.redis.del(key(id)).catch(() => undefined);
      return result.ids;
    } catch (error) {
      const winner = await replay().catch((failure: unknown) => {
        if (
          failure instanceof Prisma.PrismaClientKnownRequestError &&
          isTransactionConflict(failure)
        )
          staleConfirmation();
        throw failure;
      });
      if (winner) return winner;
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        (error.code === 'P2002' ||
          error.code === 'P2003' ||
          isTransactionConflict(error) ||
          error.meta?.code === '55P03')
      )
        staleConfirmation();
      throw error;
    }
  }
}

@Controller('confirmations')
export class ConfirmationController {
  constructor(private readonly confirmations: Confirmations) {}
  @Post()
  @HttpCode(200)
  @RequireSelectedOperation((req) => parse(previewInput, req.body).operation)
  preview(@Body() body: unknown, @Query() query: unknown) {
    parse(z.object({}).strict(), query);
    return this.confirmations.preview(parse(previewInput, body));
  }
}
