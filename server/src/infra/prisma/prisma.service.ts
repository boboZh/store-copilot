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
import { tenantQuery } from './tenant-query';

type Models = Pick<Prisma.TransactionClient, Uncapitalize<Prisma.ModelName>>;
type Transaction = { dirty: boolean; client?: Models };
type Options = { isolationLevel?: Prisma.TransactionIsolationLevel };
type InteractiveOptions = Options & { maxWait?: number; timeout?: number };
const scopeModels = new Set(['Store', 'Region', 'SupervisorScope', 'UserStoreRole']);

@Injectable()
export class PrismaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);
  readonly #tagLock = new AsyncLocalStorage<boolean>();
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
        case 'REGION':
          count = await db.region.count({ where });
          break;
        case 'STORE':
          count = await db.store.count({ where });
          break;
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
          if (!model && this.#tagLock.getStore() && requestContext.requireTenant() === tenantId)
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
  async lockTagConfiguration(categoryId?: string) {
    const tx = this.#transactions.getStore()?.client as Prisma.TransactionClient | undefined;
    if (!tx) throw new Error('标签配置锁需要交互事务');
    const tenant = requestContext.requireTenant();
    return this.#tagLock.run(true, async () => {
      const [rule] = await tx.$queryRaw<
        { tag_limit: number }[]
      >`SELECT tag_limit FROM tenant_rules WHERE tenant_id = ${tenant} FOR UPDATE`;
      if (!rule) throw new Error('请先初始化租户词典和规则');
      const filter =
        categoryId === undefined ? Prisma.empty : Prisma.sql`AND id = ${categoryId}::uuid`;
      await tx.$queryRaw`SELECT id FROM tag_categories WHERE tenant_id = ${tenant} ${filter} ORDER BY id FOR UPDATE`;
      return rule.tag_limit;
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
  get region() {
    return this.#models.region;
  }
  get store() {
    return this.#models.store;
  }
  get userStoreRole() {
    return this.#models.userStoreRole;
  }
  get supervisorScope() {
    return this.#models.supervisorScope;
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
  get notificationLog() {
    return this.#models.notificationLog;
  }
  get tenantRule() {
    return this.#models.tenantRule;
  }
}
