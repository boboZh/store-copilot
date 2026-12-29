import { AsyncLocalStorage } from 'node:async_hooks';
import {
  ForbiddenException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, PrismaClient } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { RedisService } from '../redis/redis.service';
import { ScopePlan, storeSql } from './store-scope';
import { tenantQuery } from './tenant-query';

export type Models = Pick<Prisma.TransactionClient, Uncapitalize<Prisma.ModelName>>;
type Transaction = { dirty: boolean; client?: Models };
type Options = { isolationLevel?: Prisma.TransactionIsolationLevel };
type InteractiveOptions = Options & { maxWait?: number; timeout?: number };
const scopeModels = new Set([
  'Store',
  'Region',
  'TenantAuthz',
  'PermissionDefinition',
  'RoleDefinition',
  'RolePermission',
  'MemberGrant',
  'GrantScope',
  'DelegatedRole',
  'DelegatedPermission',
  'BusinessProfile',
  'Departure',
]);

@Injectable()
export class PrismaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);
  readonly #fixedSql = new AsyncLocalStorage<boolean>();
  readonly #root: PrismaClient;
  readonly #transactions = new AsyncLocalStorage<Transaction>();
  readonly #clients = new WeakMap<object, PrismaClient>();
  private readonly connectOnBoot: boolean;

  constructor(
    config: ConfigService,
    private readonly redis: RedisService,
  ) {
    const url = config.get<string>('database.url');
    this.#root = new PrismaClient({ datasources: url ? { db: { url } } : undefined });
    this.connectOnBoot = config.get<boolean>('database.connectOnBoot', true);
  }

  async onModuleInit() {
    if (this.connectOnBoot) await this.#root.$connect();
  }

  async onModuleDestroy() {
    await this.#root.$disconnect();
  }

  async ping() {
    await this.#root.$queryRaw`SELECT 1`;
    return true;
  }

  // A background sweep may enumerate initialized tenant IDs only. All source
  // reads and writes must then use the tenant-scoped delegates.
  async aiWatchdogTenants(after?: string) {
    if (requestContext.get() || this.inTransaction) throw new ForbiddenException('仅允许后台巡检');
    return this.#root.tenantRule.findMany({
      where: after ? { tenantId: { gt: after } } : {},
      orderBy: { tenantId: 'asc' },
      select: { tenantId: true },
      take: 100,
    });
  }

  async #invalidate() {
    // A cache failure must not report a committed write as rolled back.
    try {
      await this.redis.invalidateScopes();
    } catch {
      this.logger.warn('Scope cache unavailable. Reads will recheck current grants.');
    }
  }

  async #validateTargets(targets: { type: string; id: string }[], tenantId: string) {
    const db = this.#transactions.getStore()?.client ?? this.#root;
    const groups = new Map<string, Set<string>>();
    for (const { type, id } of targets) {
      const ids = groups.get(type) ?? new Set<string>();
      ids.add(id);
      groups.set(type, ids);
    }
    for (const [type, ids] of groups) {
      const where = { id: { in: [...ids] }, tenantId };
      let count = 0;
      switch (type) {
        case 'MEMO':
        case 'MEMO_CARD':
          count = await db.memoCard.count({ where });
          break;
        case 'INSPECTION':
        case 'INSPECTION_CARD':
          count = await db.inspectionCard.count({ where });
          break;
        case 'ACTION_ITEM':
          count = await db.actionItem.count({ where });
          break;
      }
      if (count !== ids.size) throw new ForbiddenException('引用目标不属于当前租户');
    }
  }

  get #client() {
    const tenantId = requestContext.requireTenant();
    const context = requestContext.get()!;
    const existing = this.#clients.get(context);
    if (existing) return existing;
    const client = this.#root.$extends({
      name: 'business-tenant',
      query: {
        $allOperations: async ({ model, operation, args, query }) => {
          if (!model && this.#fixedSql.getStore() && requestContext.requireTenant() === tenantId)
            return query(args);
          if (!model || requestContext.requireTenant() !== tenantId) {
            throw new ForbiddenException('禁止原生 SQL 或跨租户调用');
          }
          const scoped = tenantQuery(model, operation, args, tenantId);
          if (scoped.targets.length) await this.#validateTargets(scoped.targets, tenantId);
          const result = await query(scoped.args);
          if (scoped.write && scopeModels.has(model)) {
            const transaction = this.#transactions.getStore();
            if (transaction) transaction.dirty = true;
            else await this.#invalidate();
          }
          return result;
        },
      },
    });
    // Query-only extension preserves generated delegates and transaction overloads.
    const extended = client as unknown as PrismaClient;
    this.#clients.set(context, extended);
    return extended;
  }

  // Only these fixed statements run with raw access. Never pass a caller callback into this scope.
  #lockTransaction() {
    const tx = this.#transactions.getStore()?.client;
    if (!tx) throw new Error('身份锁需要交互事务');
    return tx as Prisma.TransactionClient;
  }

  // The caller supplies only a verified tenant. Reuse the profile transaction when present.
  async ensureTenant(tenantId: string): Promise<void> {
    if (requestContext.requireTenant() !== tenantId)
      throw new ForbiddenException('禁止跨租户初始化');
    const initialize = async () => {
      const tx = this.#lockTransaction();
      await tx.tenantAuthz.createMany({ data: [{ tenantId }], skipDuplicates: true });
      const { seedVersion } = await this.lockTenantAuthz('update');
      await this.#fixedSql.run(true, async () => {
        if (seedVersion === 0) {
          await tx.$queryRaw`SELECT public.seed_builtin_v3(${tenantId})`;
        } else if (seedVersion === 3) {
          await tx.$queryRaw`SELECT public.verify_builtin_v3(${tenantId})`;
        } else {
          throw new Error('不支持的租户初始化版本');
        }
      });
    };
    if (this.inTransaction) return initialize();
    await this.$transaction(initialize);
  }

  // Callers acquire control, session and profile locks in that order before business locks.
  async lockTenantAuthz(mode: 'share' | 'update') {
    const tx = this.#lockTransaction();
    const tenant = requestContext.requireTenant();
    const lock = mode === 'update' ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR SHARE`;
    return this.#fixedSql.run(true, async () => {
      const [control] = await tx.$queryRaw<{ version: bigint; seedVersion: number }[]>`
        SELECT version, seed_version AS "seedVersion" FROM tenant_authz
        WHERE tenant_id = ${tenant} ${lock}`;
      if (!control) throw new Error('缺少租户控制行');
      return control;
    });
  }

  async lockRoleSession(clientId: string, sessionRef: string) {
    const tx = this.#lockTransaction();
    const tenant = requestContext.requireTenant();
    return this.#fixedSql.run(true, async () => {
      const rows = await tx.$queryRaw<{ membershipId: string }[]>`
        SELECT membership_id AS "membershipId" FROM role_sessions
        WHERE tenant_id = ${tenant} AND client_id = ${clientId} AND session_ref = ${sessionRef}
        FOR UPDATE`;
      return rows[0]?.membershipId ?? null;
    });
  }

  // Called under the exclusive tenant lock before locking the departing profiles.
  // Expiry does not close a session. Include every row that completion will close.
  async lockOpenRoleSessions(membershipIds: readonly string[]) {
    const tx = this.#lockTransaction();
    const tenant = requestContext.requireTenant();
    if (!membershipIds.length) return;
    await this.#fixedSql.run(true, async () => {
      await tx.$queryRaw`SELECT 1 FROM role_sessions
        WHERE tenant_id = ${tenant} AND membership_id = ANY(${[...membershipIds]}::uuid[])
          AND closed_at IS NULL
        ORDER BY client_id, session_ref FOR UPDATE`;
    });
  }

  async lockProfiles(membershipIds: string[]) {
    const tx = this.#lockTransaction();
    const tenant = requestContext.requireTenant();
    const ids = [...new Set(membershipIds)];
    if (!ids.length) return;
    await this.#fixedSql.run(true, async () => {
      const rows = await tx.$queryRaw<{ membership_id: string }[]>`
        SELECT membership_id FROM business_profiles
        WHERE tenant_id = ${tenant} AND membership_id = ANY(${ids}::uuid[])
        ORDER BY membership_id FOR UPDATE`;
      if (rows.length !== ids.length) throw new ForbiddenException('未找到当前租户的成员关系');
    });
  }

  // Keep the task and its latest decision stable during the short delivery review.
  async lockNotificationTask(id: string) {
    const tx = this.#lockTransaction();
    const tenant = requestContext.requireTenant();
    await this.#fixedSql.run(true, async () => {
      await tx.$queryRaw`SELECT 1 FROM action_items
        WHERE tenant_id = ${tenant} AND id = ${id}::uuid FOR SHARE`;
    });
  }

  async scopedStoreIds(plan: ScopePlan) {
    const tx = this.#lockTransaction();
    if (
      plan.tenantId !== requestContext.requireTenant() ||
      plan.membershipId !== requestContext.requireMember().membershipId
    )
      throw new ForbiddenException('范围不属于当前身份');
    return this.#fixedSql.run(true, async () => {
      const rows = await tx.$queryRaw<
        { id: string }[]
      >`SELECT s.id FROM stores s WHERE ${storeSql(plan)} ORDER BY s.id`;
      return rows.map((r) => r.id);
    });
  }

  async lockTagConfiguration(categoryId?: string) {
    const tx = this.#transactions.getStore()?.client as Prisma.TransactionClient | undefined;
    if (!tx) throw new Error('标签配置锁需要交互事务');
    const tenant = requestContext.requireTenant();
    return this.#fixedSql.run(true, async () => {
      const [rule] = await tx.$queryRaw<
        { tag_limit: number }[]
      >`SELECT tag_limit FROM tenant_rules WHERE tenant_id = ${tenant} FOR UPDATE`;
      if (!rule) throw new Error('请先初始化租户词典和规则');
      const filter =
        categoryId === undefined ? Prisma.empty : Prisma.sql`AND id = ${categoryId}::uuid`;
      // Configuration writers serialize on the rule. Keep category locks
      // compatible with the FK checks of cards inserted in arbitrary order.
      await tx.$queryRaw`SELECT id FROM tag_categories WHERE tenant_id = ${tenant} ${filter} ORDER BY id FOR NO KEY UPDATE`;
      return rule.tag_limit;
    });
  }

  // Page parents in the same snapshot as the subsequent Prisma include. Only
  // visible, matching cards may contribute to the memo's pinned group.
  async reportPageIds(
    filter: {
      stores: string[];
      categoryId?: string;
      from?: Date;
      to?: Date;
      after?: { createdAt: Date; id: string };
      take: number;
    } & (
      | {
          type: 'MEMO_CARD';
          tagItemId: string;
          floorStores: string[];
          ownStores: string[];
          managedStores: string[];
          pinned: boolean;
        }
      | {
          type: 'INSPECTION_CARD';
          tagItemId?: string;
          supervised: string[];
          status?: string;
          count?: boolean;
        }
    ),
  ) {
    const tx = this.#transactions.getStore()?.client as Prisma.TransactionClient | undefined;
    if (!tx) throw new Error('列表分页需要交互事务');
    const tenant = requestContext.requireTenant();
    const membershipId = requestContext.requireMember().membershipId;
    const { after, categoryId, from, to, stores, take, tagItemId } = filter;
    const common = Prisma.sql`
      p.tenant_id = ${tenant} AND p.store_id = ANY(${stores}::uuid[])
      ${categoryId ? Prisma.sql`AND c.category_id = ${categoryId}::uuid` : Prisma.empty}
      ${from ? Prisma.sql`AND p.created_at >= ${from}` : Prisma.empty}
      ${to ? Prisma.sql`AND p.created_at <= ${to}` : Prisma.empty}
      ${after ? Prisma.sql`AND (p.created_at, p.id) < (${after.createdAt}, ${after.id}::uuid)` : Prisma.empty}
    `;
    const order = Prisma.sql`ORDER BY p.created_at DESC, p.id DESC LIMIT ${take}`;
    return this.#fixedSql.run(true, async (): Promise<{ id: string; total?: number }[]> => {
      if (filter.type === 'MEMO_CARD') {
        return await tx.$queryRaw<{ id: string }[]>`
          SELECT p.id FROM biz_tag_relations b
          JOIN memo_cards c ON c.tenant_id = b.tenant_id AND c.id = b.biz_id
          JOIN voice_memos p ON p.tenant_id = c.tenant_id AND p.id = c.memo_id
          JOIN tag_categories k ON k.tenant_id = c.tenant_id AND k.id = c.category_id
          WHERE b.tenant_id = ${tenant} AND b.biz_type = 'MEMO_CARD'
            AND b.tag_item_id = ${filter.tagItemId}::uuid AND ${common}
            AND k.workstream = 'A' AND (
              (k.code = 'HANDOVER' AND p.store_id = ANY(${filter.floorStores}::uuid[]))
              OR (k.code NOT IN ('HANDOVER', 'OTHER') AND p.store_id = ANY(${filter.managedStores}::uuid[]))
              OR (k.code <> 'HANDOVER' AND p.store_id = ANY(${filter.ownStores}::uuid[]) AND p.creator_membership_id = ${membershipId}::uuid)
            )
          GROUP BY p.id
          HAVING bool_or(k.code = 'COMPLAINT' AND c.risk_level = 'FOOD_SAFETY_REDLINE') = ${filter.pinned}
          ${order}`;
      }
      // Unfiltered sessions may have no cards yet. Received access requires
      // a receipt in this store, even if the original submitter is now the owner.
      const cards =
        tagItemId || categoryId
          ? Prisma.sql`JOIN inspection_cards c ON c.tenant_id = p.tenant_id AND c.session_id = p.id`
          : Prisma.empty;
      const tags = tagItemId
        ? Prisma.sql`JOIN biz_tag_relations b ON b.tenant_id = c.tenant_id AND b.biz_id = c.id
            AND b.biz_type = 'INSPECTION_CARD' AND b.tag_item_id = ${tagItemId}::uuid`
        : Prisma.empty;
      const status = filter.status
        ? Prisma.sql`AND p.ai_status = ${filter.status}::"InspectionStatus"`
        : Prisma.empty;
      const total = filter.count ? Prisma.sql`, (count(*) OVER ())::int AS total` : Prisma.empty;
      return await tx.$queryRaw<{ id: string; total?: number }[]>`
        SELECT p.id ${total} FROM inspection_sessions p ${cards} ${tags}
        WHERE ${common} ${status} AND p.supervisor_membership_id = ${membershipId}::uuid
          AND (p.store_id = ANY(${filter.supervised}::uuid[]) OR EXISTS (
            SELECT 1 FROM system_audit_logs a
            WHERE a.tenant_id = p.tenant_id AND a.resource_type = 'INSPECTION_SESSION'
              AND a.resource_id = p.id::text AND a.action = 'TRANSFER'
              AND a.metadata->>'kind' = 'PENDING_INSPECTION'
              AND a.metadata->>'storeId' = p.store_id::text
              AND a.metadata #> '{to,membershipId}' = to_jsonb(${membershipId}::text)
          ))
        GROUP BY p.id ${order}`;
    });
  }

  // Polymorphic tag links cannot be joined through Prisma relations. Restrict both
  // sides of each join to the same tenant, including during a worker transaction.
  async lossAlerts(storeIds: string[], now: Date, triggerId?: string) {
    if (!storeIds.length) return new Set<string>();
    const tenant = requestContext.requireTenant();
    const tx = (this.#transactions.getStore()?.client ?? this.#client) as Prisma.TransactionClient;
    const trigger = triggerId ? Prisma.sql`AND bool_or(c.id = ${triggerId}::uuid)` : Prisma.empty;
    const rows = await this.#fixedSql.run(
      true,
      async () =>
        await tx.$queryRaw<{ store_id: string }[]>`
      WITH clock AS (SELECT (${now}::timestamptz AT TIME ZONE 'Asia/Shanghai')::date AS today)
      SELECT m.store_id
      FROM voice_memos m CROSS JOIN clock
      JOIN tenant_rules r ON r.tenant_id = m.tenant_id
      JOIN memo_cards c ON c.tenant_id = m.tenant_id AND c.memo_id = m.id
      JOIN biz_tag_relations b ON b.tenant_id = c.tenant_id AND b.biz_type = 'MEMO_CARD' AND b.biz_id = c.id
      JOIN tag_items t ON t.tenant_id = c.tenant_id AND t.id = b.tag_item_id AND t.category_id = c.category_id
      JOIN tag_categories k ON k.tenant_id = c.tenant_id AND k.id = c.category_id
      WHERE m.tenant_id = ${tenant} AND m.store_id = ANY(${storeIds}::uuid[])
        AND k.workstream = 'A' AND k.code = 'LOSS' AND t.counts_as_loss
        AND today - (m.created_at AT TIME ZONE 'Asia/Shanghai')::date < r.loss_days
        AND m.created_at < ((today + 1)::timestamp AT TIME ZONE 'Asia/Shanghai')
      GROUP BY m.store_id, r.loss_count
      HAVING count(DISTINCT c.id) >= r.loss_count ${trigger}
    `,
    );
    return new Set(rows.map((row) => row.store_id));
  }

  // Confirmation must claim the session before inspecting any cards. A transfer
  // locks the store first, so the second lock here must never wait for it.
  async claimInspection(id: string, revision: bigint) {
    const tx = this.#transactions.getStore()?.client as Prisma.TransactionClient | undefined;
    if (!tx) throw new Error('确认巡查需要交互事务');
    const tenant = requestContext.requireTenant();
    const owner = requestContext.requireMember().membershipId;
    return this.#fixedSql.run(true, async () => {
      const updated = await tx.$queryRaw<{ store_id: string }[]>`
        UPDATE inspection_sessions SET ai_status='CONFIRMED', confirmed_at=NOW(), updated_at=NOW()
        WHERE tenant_id=${tenant} AND id=${id}::uuid AND supervisor_membership_id=${owner}::uuid
          AND ai_status='PENDING_CONFIRM' AND revision=${revision}
        RETURNING store_id`;
      if (updated.length !== 1) return false;
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM stores WHERE tenant_id=${tenant} AND id=${updated[0].store_id}::uuid
        FOR NO KEY UPDATE NOWAIT`;
      if (locked.length !== 1) return false;
      // A Serializable transfer can already have a snapshot while it waits for
      // this lock. Publish a new row version so that it must recheck its preview.
      const changed = await tx.$executeRaw`
        UPDATE stores SET status = status
        WHERE tenant_id=${tenant} AND id=${locked[0].id}::uuid AND status='ACTIVE'`;
      return changed === 1;
    });
  }

  get inTransaction() {
    return !!this.#transactions.getStore();
  }

  async $transaction<T>(work: (tx: Models) => Promise<T>, options?: InteractiveOptions): Promise<T>;
  async $transaction<T extends Prisma.PrismaPromise<unknown>[]>(
    work: [...T],
    options?: Options,
  ): Promise<{ [K in keyof T]: Awaited<T[K]> }>;
  async $transaction(
    work: ((tx: Models) => Promise<unknown>) | Prisma.PrismaPromise<unknown>[],
    options?: InteractiveOptions,
  ) {
    const client = this.#client;
    if (this.inTransaction) throw new Error('请复用当前事务');
    const state: Transaction = { dirty: false };
    const result = await this.#transactions.run(state, () => {
      if (Array.isArray(work)) return client.$transaction(work, options);
      return client.$transaction(async (tx) => {
        state.client = tx;
        return work(tx);
      }, options);
    });
    if (state.dirty) await this.#invalidate();
    return result;
  }

  get #models(): Models {
    return this.#transactions.getStore()?.client ?? this.#client;
  }

  // Expose only extended model delegates. No raw client or unrestricted SQL API.
  get systemAuditLog() {
    return this.#models.systemAuditLog;
  }
  get businessProfile() {
    return this.#models.businessProfile;
  }
  get invitationReceipt() {
    return this.#models.invitationReceipt;
  }
  get region() {
    return this.#models.region;
  }
  get store() {
    return this.#models.store;
  }
  get tenantAuthz() {
    return this.#models.tenantAuthz;
  }
  get permissionDefinition() {
    return this.#models.permissionDefinition;
  }
  get roleDefinition() {
    return this.#models.roleDefinition;
  }
  get rolePermission() {
    return this.#models.rolePermission;
  }
  get memberGrant() {
    return this.#models.memberGrant;
  }
  get grantScope() {
    return this.#models.grantScope;
  }
  get delegatedRole() {
    return this.#models.delegatedRole;
  }
  get delegatedPermission() {
    return this.#models.delegatedPermission;
  }
  get roleSession() {
    return this.#models.roleSession;
  }
  get storeDefault() {
    return this.#models.storeDefault;
  }
  get departure() {
    return this.#models.departure;
  }
  get tagCategory() {
    return this.#models.tagCategory;
  }
  get tagItem() {
    return this.#models.tagItem;
  }
  get bizTagRelation() {
    return this.#models.bizTagRelation;
  }
  get tagFreeKeyword() {
    return this.#models.tagFreeKeyword;
  }
  get voiceMemo() {
    return this.#models.voiceMemo;
  }
  get memoCard() {
    return this.#models.memoCard;
  }
  get inspectionSession() {
    return this.#models.inspectionSession;
  }
  get inspectionCard() {
    return this.#models.inspectionCard;
  }
  get inspectionCardTarget() {
    return this.#models.inspectionCardTarget;
  }
  get actionItem() {
    return this.#models.actionItem;
  }
  get actionItemLog() {
    return this.#models.actionItemLog;
  }
  // Allocate once per request, shared by every template in its snapshot.
  async nextSubscriptionSequence() {
    const tx = this.#lockTransaction();
    return this.#fixedSql.run(true, async () => {
      const [row] = await tx.$queryRaw<
        { value: bigint }[]
      >`SELECT nextval('public.wechat_request_sequence') AS value`;
      return row.value;
    });
  }

  get wechatSubscriptionReceipt() {
    return this.#models.wechatSubscriptionReceipt;
  }
  get wechatSubscriptionPreference() {
    return this.#models.wechatSubscriptionPreference;
  }
  get notificationLog() {
    return this.#models.notificationLog;
  }
  get tenantRule() {
    return this.#models.tenantRule;
  }
}
