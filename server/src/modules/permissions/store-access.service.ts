import { ForbiddenException, HttpStatus, Injectable } from '@nestjs/common';
import { Prisma, Store, Stream } from '@prisma/client';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCode } from '../../common/exceptions/error-code.enum';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { RedisService } from '../../infra/redis/redis.service';

function denied(): never {
  throw new BusinessException(
    ErrorCode.STORE_SCOPE_DENIED,
    '无该门店的操作权限',
    HttpStatus.FORBIDDEN,
  );
}

function subtree(path: string): Prisma.RegionWhereInput {
  // Match whole segments. Prisma startsWith uses LIKE, so escape pattern characters.
  const prefix = (path.endsWith('/') ? path : path + '/').replace(/[\\%_]/g, '\\$&');
  return { OR: [{ path }, { path: { startsWith: prefix } }] };
}

@Injectable()
export class StoreAccessService {
  constructor(
    private readonly db: PrismaService,
    private readonly redis: RedisService,
  ) {}

  private async supervised(userId: string, cachedIds?: string[]): Promise<Store[]> {
    const grants = await this.db.supervisorScope.findMany({ where: { userId } });
    const storeIds = grants.filter((g) => g.scopeType === 'STORE').map((g) => g.scopeId);
    const regionIds = grants.filter((g) => g.scopeType === 'REGION').map((g) => g.scopeId);
    const roots = await this.db.region.findMany({
      where: { id: { in: regionIds }, status: 'ACTIVE' },
      select: { path: true },
    });
    // A stale or forged cache entry can never grant a store. Recheck both
    // the current scope and the store's current region, including on a hit.
    return this.db.store.findMany({
      where: {
        status: 'ACTIVE',
        region: { status: 'ACTIVE' },
        ...(cachedIds ? { id: { in: cachedIds } } : {}),
        OR: [
          { id: { in: storeIds } },
          ...roots
            .filter((root) => root.path.length > 0)
            .map((root) => ({ region: subtree(root.path) })),
        ],
      },
      orderBy: { id: 'asc' },
    });
  }

  async current() {
    const access = await this.forProfile();
    if (!access.bindings.length) throw new ForbiddenException('联系管理员添加账号');
    if (!access.stores.size) denied();
    return access;
  }

  // Management profiles may have no store assignments. Business checks still use current().
  async forProfile() {
    const userId = requestContext.requireUser();
    const where: Prisma.UserStoreRoleWhereInput = {
      userId,
      status: 'ACTIVE',
      store: { status: 'ACTIVE', region: { status: 'ACTIVE' } },
    };
    const inTransaction = this.db.inTransaction;
    // This probe only decides whether to fetch cache hints, never authorization.
    const probe = inTransaction
      ? null
      : await this.db.userStoreRole.findFirst({
          where: { ...where, roleCode: 'SUPERVISOR' },
          select: { id: true },
        });
    const cached = probe ? await this.redis.readScope(userId).catch(() => null) : null;
    const ids = z.array(z.string().uuid()).safeParse(cached?.stores);

    // Even include.store may run a separate query. Resolve all access from one snapshot.
    const readSnapshot = async () => {
      const bindings = await this.db.userStoreRole.findMany({
        where,
        include: { store: true },
        orderBy: { id: 'asc' },
      });
      const scope = bindings.some((role) => role.roleCode === 'SUPERVISOR')
        ? await this.supervised(userId, ids.success ? ids.data : undefined)
        : null;
      return { bindings, scope };
    };
    const { bindings, scope } = inTransaction
      ? await readSnapshot()
      : await this.db.$transaction(readSnapshot, { isolationLevel: 'RepeatableRead' });

    if (scope && cached && !ids.success) {
      await this.redis
        .cacheScope(
          userId,
          scope.map((store) => store.id),
          cached.generation,
        )
        .catch(() => undefined);
    }
    const supervised = scope ?? [];
    const direct = bindings.filter((role) => role.roleCode !== 'SUPERVISOR');
    const stores = new Map(direct.map((role) => [role.storeId, role.store]));
    for (const store of supervised) stores.set(store.id, store);
    return { bindings, stores, supervised: new Set(supervised.map((store) => store.id)) };
  }

  async requireStore(storeId: string, stream: Stream) {
    const access = await this.current();
    const store = access.stores.get(storeId);
    if (!store || (stream !== 'A' && !(stream === 'B' && access.supervised.has(storeId)))) denied();
    return store;
  }

  // Recompute for each read, even for the original author. Historic name
  // snapshots are display fields, never evidence of current membership.
  async memoScope(storeId?: string) {
    const access = await this.current();
    if (storeId && !access.stores.has(storeId)) denied();
    const stores = storeId ? [storeId] : [...access.stores.keys()];
    const floor = new Set<string>();
    const managed = new Set(stores.filter((id) => access.supervised.has(id)));
    for (const role of access.bindings) {
      if (storeId && role.storeId !== storeId) continue;
      if (['PART_TIME', 'STAFF', 'MANAGER'].includes(role.roleCode)) floor.add(role.storeId);
      if (role.roleCode === 'MANAGER') managed.add(role.storeId);
    }
    const floorStores = [...floor];
    const managedStores = [...managed];
    const where: Prisma.MemoCardWhereInput = {
      memo: { storeId: { in: stores } },
      category: { workstream: 'A' },
      OR: [
        { memo: { storeId: { in: floorStores } }, category: { code: 'HANDOVER' } },
        {
          memo: { storeId: { in: managedStores } },
          category: { code: { notIn: ['HANDOVER', 'OTHER'] } },
        },
        {
          memo: { creatorUserId: requestContext.requireUser() },
          category: { code: { not: 'HANDOVER' } },
        },
      ],
    };
    return { stores, floorStores, managedStores, where };
  }

  async memoCardWhere(storeId: string): Promise<Prisma.MemoCardWhereInput> {
    return (await this.memoScope(storeId)).where;
  }
}
