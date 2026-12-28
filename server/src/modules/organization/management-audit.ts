import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { Models } from '../../infra/prisma/prisma.service';
import type { Operation } from '../permissions/catalog';

type RecordState = {
  values: Prisma.InputJsonObject;
  revision?: bigint;
  membershipId?: string;
  affectedMembers?: number;
};

// Read only the managed fields. Never persist a DTO, an arbitrary callback result,
// profile data, or credentials as a substitute for a committed resource snapshot.
async function readState(tx: Models, op: Operation, id: string): Promise<RecordState> {
  const where = { id };
  if (op === 'rule.update') {
    const values = await tx.tenantRule.findFirstOrThrow({
      where,
      select: {
        lossDays: true,
        lossCount: true,
        sopDays: true,
        sopCount: true,
        sopStores: true,
        tagLimit: true,
      },
    });
    return { values, affectedMembers: 0 };
  }
  if (op === 'keyword.promote') {
    const values = await tx.tagFreeKeyword.findFirstOrThrow({
      where,
      select: { id: true, categoryId: true, status: true, promotedTagId: true },
    });
    return { values, affectedMembers: 0 };
  }
  if (op.startsWith('tag.')) {
    const { promptHint, ...item } = await tx.tagItem.findFirstOrThrow({
      where,
      select: {
        categoryId: true,
        name: true,
        status: true,
        sortOrder: true,
        countsAsLoss: true,
        promptHint: true,
      },
    });
    return {
      values: {
        ...item,
        promptDigest:
          promptHint === null ? null : createHash('sha256').update(promptHint).digest('hex'),
      },
      affectedMembers: 0,
    };
  }
  if (op.startsWith('grant.')) {
    const { revision, grantScopes, profile, ...grant } = await tx.memberGrant.findFirstOrThrow({
      where,
      select: {
        membershipId: true,
        roleId: true,
        status: true,
        revision: true,
        profile: { select: { lastMembershipVersion: true, lastAdminVersion: true } },
        grantScopes: {
          select: { purpose: true, kind: true, regionId: true, storeId: true },
          orderBy: [{ purpose: 'asc' }, { kind: 'asc' }, { regionId: 'asc' }, { storeId: 'asc' }],
        },
      },
    });
    return {
      values: {
        ...grant,
        revision: revision.toString(),
        scopes: grantScopes,
        membershipVersion: profile.lastMembershipVersion.toString(),
        adminVersion: profile.lastAdminVersion.toString(),
      },
      membershipId: grant.membershipId,
      affectedMembers: 1,
    };
  }
  if (op.startsWith('role.') || op === 'delegation.update') {
    const role = await tx.roleDefinition.findFirstOrThrow({
      where,
      select: {
        name: true,
        kind: true,
        status: true,
        deletedAt: true,
        revision: true,
        rolePermissions: { select: { permissionCode: true }, orderBy: { permissionCode: 'asc' } },
        outgoingDelegatedRoles: {
          select: { kind: true, targetRoleId: true },
          orderBy: [{ kind: 'asc' }, { targetRoleId: 'asc' }],
        },
        outgoingDelegatedPermissions: {
          select: { permissionCode: true },
          orderBy: { permissionCode: 'asc' },
        },
        _count: { select: { memberGrants: { where: { status: 'ACTIVE' } } } },
      },
    });
    return {
      revision: role.revision,
      values: {
        name: role.name,
        kind: role.kind,
        status: role.status,
        deletedAt: role.deletedAt?.toISOString() ?? null,
        revision: role.revision.toString(),
        permissions: role.rolePermissions.map((edge) => edge.permissionCode),
        delegatedRoles: role.outgoingDelegatedRoles,
        grantablePermissions: role.outgoingDelegatedPermissions.map((edge) => edge.permissionCode),
      },
      affectedMembers: role._count.memberGrants,
    };
  }
  if (op.startsWith('region.')) {
    const values = await tx.region.findFirstOrThrow({
      where,
      select: { name: true, status: true, parentId: true, sortOrder: true },
    });
    return { values };
  }
  if (op === 'store.default.update') {
    const row = await tx.storeDefault.findFirst({
      where: { storeId: id },
      select: {
        revision: true,
        assigneeMembershipId: true,
        assigneeNameSnapshot: true,
        reviewerMembershipId: true,
        reviewerNameSnapshot: true,
      },
    });
    return {
      values: {
        revision: row?.revision.toString() ?? '0',
        assigneeMembershipId: row?.assigneeMembershipId ?? null,
        assigneeNameSnapshot: row?.assigneeNameSnapshot ?? null,
        reviewerMembershipId: row?.reviewerMembershipId ?? null,
        reviewerNameSnapshot: row?.reviewerNameSnapshot ?? null,
      },
    };
  }
  if (op.startsWith('store.')) {
    const values = await tx.store.findFirstOrThrow({
      where,
      select: { name: true, storeCode: true, status: true, regionId: true, lifecycleStage: true },
    });
    return { values };
  }
  if (op.startsWith('departure.')) {
    const { revision, ...departure } = await tx.departure.findFirstOrThrow({
      where,
      select: { membershipId: true, mode: true, status: true, revision: true },
    });
    return {
      revision,
      values: { ...departure, revision: revision.toString() },
      membershipId: departure.membershipId,
      affectedMembers: 1,
    };
  }
  throw new Error('缺少管理审计字段定义');
}

const creates = new Set<Operation>([
  'tag.create',
  'region.create',
  'store.create',
  'role.create',
  'role.copy',
  'grant.create',
  'departure.start',
]);

// Capture the old ranges before revocation deletes them. For creation the request
// target is the parent or copy source, so only the result identifies the new row.
export async function beginManagementAudit(tx: Models, op: Operation, targetId: string) {
  if (!/^(region|store|grant|role|delegation|departure|tag|keyword|rule)\./.test(op)) return;
  if (op === 'rule.update') {
    const rule = await tx.tenantRule.findUniqueOrThrow({
      where: { tenantId: targetId },
      select: { id: true },
    });
    targetId = rule.id;
  }
  const creating = creates.has(op);
  const before = creating ? null : await readState(tx, op, targetId);
  const finish = async (resultId: string) => {
    if (op === 'keyword.promote') {
      const after = await readState(tx, op, targetId);
      if (after.values.promotedTagId !== resultId) throw new Error('转正后的标签与审计目标不一致');
      const tag = await readState(tx, 'tag.create', resultId);
      return {
        before: before!.values,
        after: { ...after.values, createdTag: tag.values },
        affectedMembers: 0,
        membershipId: undefined,
      };
    }
    if (!creating && resultId !== targetId) throw new Error('管理审计目标不一致');
    const after = op === 'region.delete' ? null : await readState(tx, op, resultId);
    return {
      before: before?.values ?? null,
      after: after?.values ?? null,
      membershipId: after?.membershipId ?? before?.membershipId,
      affectedMembers: after?.affectedMembers ?? before?.affectedMembers,
    };
  };
  return { revision: before?.revision, finish };
}
