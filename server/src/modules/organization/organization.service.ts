import { randomUUID } from 'node:crypto';
import { ConflictException, Injectable } from '@nestjs/common';
import type { Region, Store } from '@prisma/client';
import type { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { Models } from '../../infra/prisma/prisma.service';
import { pagination, regionEditInput, regionInput, storeInput } from './inputs';
import { ProtectedTransactions } from './write-transaction';
import { storeWhere } from '../../infra/prisma/store-scope';
import {
  regionsWhere,
  regionImpact,
  storeImpact,
  moveImpact,
} from '../permissions/organization-scope';
import type { ResourceResolver } from '../permissions/store-access.service';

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

type Receipt = { receipt_only: boolean; ids: string[]; committed: boolean };
async function projected<T extends { id: string }, R>(
  tx: Models,
  op: 'store.read' | 'region.read',
  row: T,
  view: (row: T) => R,
) {
  const { roleId } = requestContext.requireSubject();
  if (await tx.rolePermission.count({ where: { roleId, permissionCode: op } })) return view(row);
  return { receipt_only: true, ids: [row.id], committed: true };
}

@Injectable()
export class OrganizationService {
  constructor(private readonly transactions: ProtectedTransactions) {}

  regions(query: unknown) {
    const { page, args } = pagination('regions', query);
    return this.transactions.readScope('region.read', async (tx, plan) => {
      const rows = await tx.region.findMany({
        ...args,
        where: { ...args.where, ...regionsWhere(plan) },
      });
      return page(rows, regionView);
    });
  }

  stores(query: unknown) {
    const { page, args } = pagination('stores', query);
    return this.transactions.readScope('store.read', async (tx, plan) => {
      const rows = await tx.store.findMany({
        ...args,
        where: { ...args.where, ...storeWhere(plan) },
      });
      return page(rows, storeView);
    });
  }

  // Allocate within the same serializable transaction as the write, including disabled siblings.
  private async siblingName(tx: Models, name: string, parentId: string | null, exclude?: string) {
    const siblings = await tx.region.findMany({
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

  async createRegion(input: RegionInput) {
    const tenantId = requestContext.requireTenant();
    const parentId = input.parent_id;
    const target = parentId
      ? { kind: 'region' as const, id: parentId }
      : { kind: 'tenant' as const, id: tenantId };
    const id = randomUUID();
    let response: ReturnType<typeof regionView> | Receipt;
    await this.transactions.write({ op: 'region.create', target }, async (tx) => {
      const parent = parentId
        ? await tx.region.findUniqueOrThrow({ where: { id: parentId } })
        : null;
      const path = (parent?.path ?? '/') + id + '/';
      const result = await tx.region.create({
        data: {
          tenantId,
          id,
          parentId,
          path,
          status: input.status,
          sortOrder: input.sort_order,
          name: await this.siblingName(tx, input.name, parentId),
        },
      });
      response = await projected(tx, 'region.read', result, regionView);
      return { id, count: 1, affectedMembers: await regionImpact(tx, result) };
    });
    return response!;
  }

  async updateRegion(id: string, input: Partial<z.output<typeof regionEditInput>>) {
    const op = input.status ? 'region.status' : 'region.update';
    let response: ReturnType<typeof regionView> | Receipt;
    await this.transactions.write({ op, target: { kind: 'region', id } }, async (tx) => {
      const old = await tx.region.findUniqueOrThrow({ where: { id } });
      const name =
        input.name && input.name !== old.name
          ? await this.siblingName(tx, input.name, old.parentId, id)
          : input.name;
      const result = await tx.region.update({
        where: { id },
        data:
          op === 'region.status' ? { status: input.status } : { name, sortOrder: input.sort_order },
      });
      response = await projected(tx, 'region.read', result, regionView);
      return { id, count: 1, affectedMembers: await regionImpact(tx, result) };
    });
    return response!;
  }

  async deleteRegion(id: string) {
    await this.transactions.write(
      { op: 'region.delete', target: { kind: 'region', id } },
      async (tx) => {
        const row = await tx.region.findUniqueOrThrow({
          where: { id },
          include: { _count: { select: { children: true, stores: true, grantScopes: true } } },
        });
        if (row._count.children || row._count.stores || row._count.grantScopes)
          throw new ConflictException('区域仍有下级、门店或授权范围引用');
        const affectedMembers = await regionImpact(tx, row);
        await tx.region.delete({ where: { id } });
        return { id, count: 1, affectedMembers };
      },
    );
    return { id };
  }

  async createStore(input: StoreInput) {
    let response: ReturnType<typeof storeView> | Receipt;
    await this.transactions.write(
      { op: 'store.create', target: { kind: 'region', id: input.region_id } },
      async (tx) => {
        const result = await tx.store.create({
          data: {
            tenantId: requestContext.requireTenant(),
            regionId: input.region_id,
            name: input.name,
            storeCode: input.store_code,
            lifecycleStage: input.lifecycle_stage,
            status: input.status,
          },
        });
        response = await projected(tx, 'store.read', result, storeView);
        return { id: result.id, count: 1, affectedMembers: await storeImpact(tx, result) };
      },
    );
    return response!;
  }

  async updateStore(id: string, input: Partial<StoreInput>) {
    const actor = requestContext.requireSubject();
    const op = input.region_id ? 'store.move' : input.status ? 'store.status' : 'store.update';
    const resolve: ResourceResolver = async (tx, subject) => {
      const store = await tx.store.findUnique({ where: { id }, select: { tenantId: true } });
      if (!store || store.tenantId !== subject.tenantId) return null;
      return {
        tenantId: store.tenantId,
        id,
        revision: 0n,
        storeIds: [id],
        destinationRegionId: input.region_id,
        permitted: true,
      };
    };
    let response: ReturnType<typeof storeView> | Receipt;
    await this.transactions.write(
      { op, target: { kind: op === 'store.move' ? 'resource' : 'store', id }, resolve },
      async (tx) => {
        const affectedMembers = input.region_id
          ? await moveImpact(tx, actor, id, input.region_id)
          : undefined;
        const data = input.region_id
          ? { regionId: input.region_id }
          : input.status
            ? { status: input.status }
            : {
                name: input.name,
                storeCode: input.store_code,
                lifecycleStage: input.lifecycle_stage,
              };
        const result = await tx.store.update({ where: { id }, data });
        response = await projected(tx, 'store.read', result, storeView);
        return {
          id,
          count: 1,
          affectedMembers: affectedMembers ?? (await storeImpact(tx, result)),
        };
      },
    );
    return response!;
  }
}
