import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { RoleDefinition } from '@prisma/client';
import type { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCode } from '../../common/exceptions/error-code.enum';
import { Models } from '../../infra/prisma/prisma.service';
import { ProtectedTransactions } from '../organization/write-transaction';
import { denied } from '../permissions/authorization-errors';
import {
  blockers,
  checkImpact,
  grantable,
  impactRelations,
  roleActions,
  roleAccess,
  roleImpact,
  visibleRoles,
} from '../permissions/delegation';
import { AuthorizationService, ResourceResolver } from '../permissions/store-access.service';
import type { delegationInput, filterInput, patchInput, roleInput } from './inputs';

function summary({ id, name, kind, status, revision }: RoleDefinition) {
  return { id, name, kind, status, revision: revision.toString() };
}
async function mayRead(tx: Models, roleId: string) {
  return (await tx.rolePermission.count({ where: { roleId, permissionCode: 'role.read' } })) > 0;
}
function receipt(id: string) {
  return { receipt_only: true, ids: [id], committed: true };
}
function resource(id: string) {
  return { kind: 'resource', id } as const;
}
const directory: ResourceResolver = async (_tx, actor, _op, id) => ({
  tenantId: actor.tenantId,
  id,
  revision: 0n,
  permitted: id === actor.tenantId,
  storeIds: [],
});
async function setPermissions(tx: Models, tenantId: string, roleId: string, codes: string[]) {
  await tx.rolePermission.deleteMany({ where: { roleId, permissionCode: { notIn: codes } } });
  if (codes.length)
    await tx.rolePermission.createMany({
      data: codes.map((permissionCode) => ({ tenantId, roleId, permissionCode })),
      skipDuplicates: true,
    });
}

type Change = z.infer<typeof patchInput> | { permissions: string[] } | { remove: true };

@Injectable()
export class RolesService {
  constructor(
    private readonly transactions: ProtectedTransactions,
    private readonly authorization: AuthorizationService,
  ) {}

  private read<T>(
    work: (
      tx: Models,
      checked: import('../permissions/store-access.service').CheckedResource,
    ) => Promise<T>,
  ) {
    return this.transactions.read(
      { op: 'role.read', target: resource(requestContext.requireTenant()), resolve: directory },
      work,
    );
  }
  catalog() {
    return this.read(async (tx) => {
      const rows = await tx.permissionDefinition.findMany({
        orderBy: [{ module: 'asc' }, { code: 'asc' }],
      });
      return {
        grantable_permissions: [
          ...(await roleAccess(tx, requestContext.requireSubject())).grantable,
        ],
        items: rows.map(({ code, name, module, clients, scopeKind, configurable }) => ({
          code,
          name,
          module,
          clients,
          scope_kind: scopeKind,
          configurable,
        })),
      };
    });
  }
  list(filters: z.infer<typeof filterInput>) {
    const actor = requestContext.requireSubject();
    return this.read(async (tx, { plan }) => {
      const access = await roleAccess(tx, actor);
      const roles = await tx.roleDefinition.findMany({
        where: { ...visibleRoles(actor), ...filters },
        include: impactRelations,
        orderBy: [{ kind: 'asc' }, { id: 'asc' }],
      });
      return roles.map((row) => ({
        ...summary(row),
        allowed_operations: roleActions(actor, plan, row, access),
      }));
    });
  }
  detail(id: string) {
    const actor = requestContext.requireSubject();
    return this.read(async (tx, { plan }) => {
      const row = await tx.roleDefinition.findFirst({
        where: { id, ...visibleRoles(actor) },
        include: impactRelations,
      });
      if (!row) throw new NotFoundException();
      const targets = (kind: string) =>
        row.outgoingDelegatedRoles.filter((e) => e.kind === kind).map((e) => e.targetRoleId);
      return {
        ...summary(row),
        allowed_operations: roleActions(actor, plan, row, await roleAccess(tx, actor)),
        permissions: row.rolePermissions.map((e) => e.permissionCode),
        delegation:
          actor.grantId === null && row.kind === 'CUSTOM'
            ? {
                assignable_role_ids: targets('ASSIGN'),
                manageable_role_ids: targets('MANAGE'),
                grantable_permissions: row.outgoingDelegatedPermissions.map(
                  (e) => e.permissionCode,
                ),
              }
            : null,
      };
    });
  }

  async create(
    input: z.infer<typeof roleInput>,
    idempotencyKey: string,
    source?: string,
    ifMatch?: string,
  ) {
    const actor = requestContext.requireSubject();
    const { tenantId } = actor;
    let result: ReturnType<typeof summary> | undefined;
    async function readableSummary(tx: Models, id: string) {
      if (!(await mayRead(tx, actor.roleId))) return;
      const row = await tx.roleDefinition.findFirst({ where: { id, ...visibleRoles(actor) } });
      return row ? summary(row) : undefined;
    }
    const resolve: ResourceResolver = async (tx, subject, op, id, plan) => {
      await grantable(tx, subject, input.permissions);
      if (!source) return directory(tx, subject, op, id, plan);
      const role = await tx.roleDefinition.findFirst({
        where: { id, deletedAt: null },
        include: {
          incomingDelegatedRoles: { where: { sourceRoleId: subject.roleId, kind: 'MANAGE' } },
        },
      });
      if (!role) throw new NotFoundException();
      if (
        role.kind === 'ADMIN' ||
        (role.kind === 'CUSTOM' && subject.grantId && !role.incomingDelegatedRoles.length)
      )
        denied();
      return { id, tenantId, revision: role.revision, storeIds: [], permitted: true };
    };
    const saved = await this.transactions.write(
      {
        op: source ? 'role.copy' : 'role.create',
        target: resource(source ?? tenantId),
        resolve,
        ifMatch,
        idempotencyKey,
        payload: input,
        canReplay: async (tx, id) => {
          // The keyed receipt belongs to this operator. Recheck the original
          // action and source above, and disclose the current row only if visible.
          result = await readableSummary(tx, id);
          if (!result) return !!(await tx.roleDefinition.count({ where: { id, deletedAt: null } }));
          return true;
        },
      },
      async (tx) => {
        if (source) {
          const original = await tx.rolePermission.findMany({ where: { roleId: source } });
          const requested = new Set(input.permissions);
          if (
            original.length !== requested.size ||
            original.some((e) => !requested.has(e.permissionCode))
          )
            throw new BadRequestException('复制须与来源权限完全一致');
        }
        const row = await tx.roleDefinition.create({
          data: { tenantId, kind: 'CUSTOM', name: input.name, status: 'ACTIVE' },
        });
        await setPermissions(tx, tenantId, row.id, input.permissions);
        result = await readableSummary(tx, row.id);
        return { id: row.id, count: 1 };
      },
    );
    return result ?? receipt(saved.id);
  }

  async change(id: string, ifMatch: string | undefined, input: Change) {
    const actor = requestContext.requireSubject();
    const { tenantId } = actor;
    const op =
      'remove' in input
        ? 'role.delete'
        : 'permissions' in input
          ? 'role.permissions.update'
          : input.status
            ? 'role.disable'
            : 'role.update';
    let result: ReturnType<typeof summary> | undefined;
    await this.transactions.write(
      {
        op,
        ifMatch,
        target: resource(id),
        resolve: async (tx, subject, _operation, _id, plan) => {
          const role = await roleImpact(tx, id);
          if ('status' in input && input.name)
            await this.authorization.scope(tx, subject, 'role.update');
          checkImpact(subject, plan, role, 'permissions' in input || 'status' in input);
          const current = role.rolePermissions.map((e) => e.permissionCode);
          if ('permissions' in input) {
            const next = new Set(input.permissions);
            const previous = new Set(current);
            await grantable(tx, subject, [
              ...current.filter((code) => !next.has(code)),
              ...input.permissions.filter((code) => !previous.has(code)),
            ]);
          } else if ('status' in input) await grantable(tx, subject, current);
          if ('remove' in input) {
            const refs = blockers(role, subject);
            if (refs.length)
              throw new BusinessException(
                ErrorCode.CONFLICT,
                '请先解除引用：' + refs.join('、'),
                409,
                { reason: 'REVISION_CONFLICT' },
              );
          }
          return { tenantId, id, revision: role.revision, permitted: true, storeIds: [] };
        },
      },
      async (tx, checked) => {
        if ('permissions' in input) await setPermissions(tx, tenantId, id, input.permissions);
        const data =
          'remove' in input
            ? { deletedAt: new Date(), status: 'DISABLED' }
            : 'permissions' in input
              ? {}
              : { name: input.name, status: input.status };
        const row = await tx.roleDefinition.update({
          where: { tenantId_id: { tenantId, id }, revision: checked.revision, deletedAt: null },
          data: { ...data, revision: { increment: 1 } },
        });
        if (await mayRead(tx, actor.roleId)) result = summary(row);
        return { id, count: 1 };
      },
    );
    return 'remove' in input ? { id } : (result ?? receipt(id));
  }

  async delegate(id: string, ifMatch: string | undefined, input: z.infer<typeof delegationInput>) {
    const actor = requestContext.requireSubject();
    const { tenantId } = actor;
    let result: ReturnType<typeof summary> | undefined;
    await this.transactions.write(
      {
        op: 'delegation.update',
        ifMatch,
        target: { kind: 'tenant', id: tenantId },
        tenantResourceId: id,
      },
      async (tx, checked) => {
        const {
          assignable_role_ids: assign,
          manageable_role_ids: manage,
          grantable_permissions: codes,
        } = input;
        const targets = [...new Set([...assign, ...manage])];
        const roles = await tx.roleDefinition.findMany({
          where: { id: { in: [id, ...targets] }, deletedAt: null },
        });
        if (roles.length !== new Set([id, ...targets]).size) throw new NotFoundException();
        if (
          targets.includes(id) ||
          roles.some(
            (r) =>
              r.kind === 'ADMIN' || ((r.id === id || manage.includes(r.id)) && r.kind !== 'CUSTOM'),
          )
        )
          denied();
        await grantable(tx, actor, codes);
        const source = { tenantId, sourceRoleId: id };
        // Retain historical edges to deleted definitions. These cannot be selected again.
        await tx.delegatedRole.deleteMany({
          where: { sourceRoleId: id, targetRole: { deletedAt: null } },
        });
        await tx.delegatedPermission.deleteMany({ where: { sourceRoleId: id } });
        if (targets.length)
          await tx.delegatedRole.createMany({
            data: [
              ...assign.map((targetRoleId) => ({ ...source, kind: 'ASSIGN', targetRoleId })),
              ...manage.map((targetRoleId) => ({ ...source, kind: 'MANAGE', targetRoleId })),
            ],
          });
        if (codes.length)
          await tx.delegatedPermission.createMany({
            data: codes.map((permissionCode) => ({ ...source, permissionCode })),
          });
        result = summary(
          await tx.roleDefinition.update({
            where: { tenantId_id: { tenantId, id }, revision: checked.revision },
            data: { revision: { increment: 1 } },
          }),
        );
        return { id, count: 1 };
      },
    );
    return result;
  }
}
