import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, SupervisorScope, UserStoreRole } from '@prisma/client';
import type { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { pagination, roleInput, scopeInput } from '../organization/inputs';
import { write } from '../organization/write-transaction';
import { MemberDirectory } from './member-directory';

type Binding = z.output<typeof roleInput>;
type Grant = z.output<typeof scopeInput>;

function roleView(row: UserStoreRole) {
  return {
    id: row.id,
    user_id: row.userId,
    store_id: row.storeId,
    role_code: row.roleCode,
    status: row.status,
    user_name_snapshot: row.userNameSnapshot,
  };
}
function scopeView(row: SupervisorScope) {
  return { id: row.id, user_id: row.userId, scope_type: row.scopeType, scope_id: row.scopeId };
}

@Injectable()
export class MembersService {
  constructor(
    private readonly db: PrismaService,
    private readonly directory: MemberDirectory,
  ) {}

  async roles(query: unknown) {
    const { page, args } = pagination('roles', query);
    return page(await this.db.userStoreRole.findMany(args), roleView);
  }

  async saveRole(input: Binding): Promise<ReturnType<typeof roleView>>;
  async saveRole(input: Pick<Binding, 'status'>, id: string): Promise<ReturnType<typeof roleView>>;
  async saveRole(input: Pick<Binding, 'status'>, id?: string) {
    const byId = id ? await this.db.userStoreRole.findUniqueOrThrow({ where: { id } }) : null;
    const target = byId ? { ...roleView(byId), status: input.status } : (input as Binding);
    const previous =
      !id && target.status === 'ACTIVE'
        ? await this.db.userStoreRole.findFirst({
            where: {
              tenantId: requestContext.requireTenant(),
              userId: target.user_id,
              storeId: target.store_id,
              roleCode: target.role_code,
              status: 'DISABLED',
            },
          })
        : byId;
    // Deactivation must work after IAM has removed the person. No other changes
    // may rely on an old name or a browser-supplied identity snapshot.
    const disabling = previous && input.status === 'DISABLED' && Object.keys(input).length === 1;
    const name = disabling
      ? previous.userNameSnapshot
      : await this.directory.activeName(target.user_id);
    try {
      return await write(this.db, async () => {
        if (!disabling) {
          await this.db.store.findUniqueOrThrow({
            where: {
              id: target.store_id,
              ...(target.status === 'ACTIVE'
                ? { status: 'ACTIVE', region: { status: 'ACTIVE' } }
                : {}),
            },
          });
        }
        const data = {
          userId: target.user_id,
          storeId: target.store_id,
          roleCode: target.role_code,
          status: target.status,
          userNameSnapshot: name,
        };
        if (previous) {
          // The directory lookup ran outside this transaction. Do not overwrite a newer binding.
          const changed = await this.db.userStoreRole.updateMany({
            where: {
              id: previous.id,
              userId: previous.userId,
              storeId: previous.storeId,
              roleCode: previous.roleCode,
              status: previous.status,
              userNameSnapshot: previous.userNameSnapshot,
            },
            data: { status: target.status, userNameSnapshot: name },
          });
          if (changed.count !== 1) throw new ConflictException('绑定已变更，请刷新后重试');
          return roleView(
            await this.db.userStoreRole.findUniqueOrThrow({ where: { id: previous.id } }),
          );
        }
        return roleView(
          await this.db.userStoreRole.create({
            data: { ...data, tenantId: requestContext.requireTenant() },
          }),
        );
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        if (
          target.role_code === 'MANAGER' &&
          target.status === 'ACTIVE' &&
          (await this.db.userStoreRole.count({
            where: {
              storeId: target.store_id,
              roleCode: 'MANAGER',
              status: 'ACTIVE',
              ...(id ? { id: { not: id } } : {}),
            },
          }))
        ) {
          throw new ConflictException('该门店已有在职店长');
        }
        throw new ConflictException('该成员已绑定此门店和角色');
      }
      throw error;
    }
  }

  async scopes(query: unknown) {
    const { page, args } = pagination('scopes', query);
    return page(await this.db.supervisorScope.findMany(args), scopeView);
  }

  async saveScope(target: Grant) {
    await this.directory.activeName(target.user_id);
    return write(this.db, async () => {
      const supervisor = await this.db.userStoreRole.findFirst({
        where: {
          userId: target.user_id,
          roleCode: 'SUPERVISOR',
          status: 'ACTIVE',
          store: { status: 'ACTIVE', region: { status: 'ACTIVE' } },
        },
      });
      if (!supervisor) throw new NotFoundException('未找到在职督导');
      const where = { id: target.scope_id, status: 'ACTIVE' as const };
      if (target.scope_type === 'REGION') await this.db.region.findUniqueOrThrow({ where });
      else
        await this.db.store.findUniqueOrThrow({
          where: { ...where, region: { status: 'ACTIVE' } },
        });
      const data = {
        userId: target.user_id,
        scopeType: target.scope_type,
        scopeId: target.scope_id,
      };
      return scopeView(
        await this.db.supervisorScope.create({
          data: { ...data, tenantId: requestContext.requireTenant() },
        }),
      );
    });
  }

  deleteScope(id: string) {
    return this.db.supervisorScope.delete({ where: { id }, select: { id: true } });
  }
}
