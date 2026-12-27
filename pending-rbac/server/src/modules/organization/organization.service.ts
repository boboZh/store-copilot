import { randomUUID } from 'node:crypto';
import { ConflictException, Injectable } from '@nestjs/common';
import type { Region, Store } from '@prisma/client';
import type { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { pagination, regionEditInput, regionInput, storeInput } from './inputs';
import { write } from './write-transaction';

type RegionInput = z.output<typeof regionInput>;
type StoreInput = z.output<typeof storeInput>;

function regionView(region: Region) {
  return {
    id: region.id,
    name: region.name,
    parent_id: region.parentId,
    sort_order: region.sortOrder,
    status: region.status,
    path: region.path,
  };
}
function storeView(store: Store) {
  return {
    id: store.id,
    name: store.name,
    store_code: store.storeCode,
    region_id: store.regionId,
    lifecycle_stage: store.lifecycleStage,
    status: store.status,
  };
}

@Injectable()
export class OrganizationService {
  constructor(private readonly db: PrismaService) {}

  async regions(query: unknown) {
    const { page, args } = pagination('regions', query);
    return page(await this.db.region.findMany(args), regionView);
  }

  private async parentPath(parentId: string | null) {
    if (!parentId) return '/';
    const parent = await this.db.region.findUniqueOrThrow({ where: { id: parentId } });
    return parent.path.endsWith('/') ? parent.path : parent.path + '/';
  }

  // Allocate within the same serializable transaction as the write, including disabled siblings.
  private async siblingName(name: string, parentId: string | null, exclude?: string) {
    const siblings = await this.db.region.findMany({
      where: { parentId, ...(exclude ? { id: { not: exclude } } : {}) },
      select: { name: true },
    });
    if (!siblings.some((row) => row.name === name)) return name;
    let next = 2;
    for (const row of siblings) {
      if (!row.name.startsWith(name)) continue;
      const match = /^（([1-9]\d*)）$/.exec(row.name.slice(name.length));
      if (match && Number.isSafeInteger(Number(match[1]) + 1)) {
        next = Math.max(next, Number(match[1]) + 1);
      }
    }
    return name + '（' + next + '）';
  }

  createRegion(input: RegionInput) {
    return write(this.db, async () => {
      const id = randomUUID();
      const path = (await this.parentPath(input.parent_id)) + id + '/';
      const region = await this.db.region.create({
        data: {
          id,
          tenantId: requestContext.requireTenant(),
          path,
          parentId: input.parent_id,
          name: await this.siblingName(input.name, input.parent_id),
          sortOrder: input.sort_order,
          status: input.status,
        },
      });
      return regionView(region);
    });
  }

  updateRegion(id: string, input: Partial<z.output<typeof regionEditInput>>) {
    return write(this.db, async () => {
      let name = input.name;
      if (name !== undefined) {
        const current = await this.db.region.findUniqueOrThrow({ where: { id } });
        if (current.name !== name) name = await this.siblingName(name, current.parentId, id);
      }
      return regionView(
        await this.db.region.update({
          where: { id },
          data: {
            name,
            sortOrder: input.sort_order,
            status: input.status,
          },
        }),
      );
    });
  }

  deleteRegion(id: string) {
    return write(this.db, async () => {
      const region = await this.db.region.findUniqueOrThrow({
        where: { id },
        select: { _count: { select: { children: true, stores: true } } },
      });
      if (
        region._count.children ||
        region._count.stores ||
        (await this.db.supervisorScope.count({ where: { scopeType: 'REGION', scopeId: id } }))
      ) {
        throw new ConflictException('区域仍有下级、门店或督导管辖记录');
      }
      return this.db.region.delete({ where: { id }, select: { id: true } });
    });
  }

  async stores(query: unknown) {
    const { page, args } = pagination('stores', query);
    return page(await this.db.store.findMany(args), storeView);
  }

  private async auditStore(before: Store | null, after: Store) {
    await this.db.systemAuditLog.create({
      data: {
        tenantId: requestContext.requireTenant(),
        operatorId: requestContext.requireUser(),
        requestId: requestContext.getRequestId(),
        resourceType: 'STORE',
        resourceId: after.id,
        action: !before
          ? 'STORE_CREATED'
          : before.lifecycleStage !== after.lifecycleStage
            ? 'STORE_LIFECYCLE_CHANGED'
            : 'STORE_UPDATED',
        metadata: { before: before ? storeView(before) : null, after: storeView(after) },
      },
    });
  }

  createStore(input: StoreInput) {
    return write(this.db, async () => {
      await this.db.region.findUniqueOrThrow({ where: { id: input.region_id } });
      const store = await this.db.store.create({
        data: {
          tenantId: requestContext.requireTenant(),
          name: input.name,
          storeCode: input.store_code,
          regionId: input.region_id,
          lifecycleStage: input.lifecycle_stage,
          status: input.status,
        },
      });
      await this.auditStore(null, store);
      return storeView(store);
    });
  }

  updateStore(id: string, input: Partial<StoreInput>) {
    return write(this.db, async () => {
      const before = await this.db.store.findUniqueOrThrow({ where: { id } });
      if (input.region_id)
        await this.db.region.findUniqueOrThrow({ where: { id: input.region_id } });
      const after = await this.db.store.update({
        where: { id },
        data: {
          name: input.name,
          storeCode: input.store_code,
          regionId: input.region_id,
          lifecycleStage: input.lifecycle_stage,
          status: input.status,
        },
      });
      await this.auditStore(before, after);
      return storeView(after);
    });
  }
}
