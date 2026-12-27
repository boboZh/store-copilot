import { Injectable } from '@nestjs/common';
import type { BusinessProfile } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { Models, PrismaService } from '../../infra/prisma/prisma.service';
import { MemberDirectory, Membership } from '../members/member-directory';
import { changed, denied, unconfirmed } from '../permissions/authorization-errors';
import { operations } from '../permissions/catalog';
import { Authenticated, unauthorized } from './iam.service';

export function asMember<T>(id: Authenticated, work: () => Promise<T>) {
  return requestContext.runForTenant(id.tenant_id, work, {
    accountId: id.sub,
    membershipId: id.membership_id,
  });
}

function checkVersions(profile: BusinessProfile, member: Membership) {
  if (profile.accountId !== member.accountId) unconfirmed();
  if (
    profile.lastMembershipVersion > member.membershipVersion ||
    profile.lastAdminVersion > member.adminVersion
  )
    changed();
}

function available(profile: BusinessProfile) {
  if (profile.removedAt || profile.accessStatus === 'DISABLED') denied('LOCAL_USER_NOT_AUTHORIZED');
}

function watermark(member: Membership) {
  return { lastMembershipVersion: member.membershipVersion, lastAdminVersion: member.adminVersion };
}

@Injectable()
export class ProfileService {
  // Coalesce only the idempotent invitation lookup/insert for this login.
  // Every caller verifies the member and checks local state independently.
  private readonly provisioning = new Map<string, Promise<void>>();
  private readonly provisioned = new Map<string, number>();

  constructor(
    private readonly db: PrismaService,
    private readonly directory: MemberDirectory,
  ) {}

  private async persist(member: Membership, invitationId: string | null) {
    const tenantId = requestContext.requireTenant();
    const { membershipId, accountId } = member;
    await this.db.$transaction(async (tx) => {
      await this.db.ensureTenant(tenantId);
      await tx.businessProfile.createMany({
        data: {
          tenantId,
          membershipId,
          accountId,
          nameSnapshot: member.displayName,
          accessStatus: 'ACTIVE',
          ...watermark(member),
        },
        skipDuplicates: true,
      });
      await this.db.lockProfiles([membershipId]);
      const profile = await tx.businessProfile.findFirstOrThrow({ where: { membershipId } });
      checkVersions(profile, member);
      available(profile);
      if (invitationId) {
        await tx.invitationReceipt.createMany({
          data: { tenantId, membershipId, accountId, invitationId },
          skipDuplicates: true,
        });
        const receipt = await tx.invitationReceipt.findFirst({ where: { invitationId } });
        if (receipt?.membershipId !== membershipId || receipt.accountId !== accountId)
          unconfirmed();
      }
    });
  }

  // Called by a trusted authorization workflow before a person's first login.
  async precreate(membershipId: string, expectedAccount?: string) {
    const member = await this.directory.one(membershipId, expectedAccount);
    const observed = await this.observe(member);
    if (member.membershipStatus !== 'ACTIVE' || member.accountStatus !== 'ACTIVE')
      denied('BUSINESS_CONDITION_DENIED');
    await this.persist(member, null);
    if (!observed) await this.observe(member);
    return member;
  }

  // Return false only when there was no row to record the watermark on.
  // Removal commits independently, even when the initiating operation is refused.
  async observe(member: Membership): Promise<boolean> {
    if (this.db.inTransaction) throw new Error('成员状态须在业务事务前核验');
    const { membershipId, accountId } = member;
    const current = await this.db.businessProfile.findFirst({ where: { membershipId } });
    const removed = member.membershipStatus === 'REMOVED';
    if (!current && !removed) return false;
    if (current) checkVersions(current, member);
    if (
      current &&
      current.lastMembershipVersion === member.membershipVersion &&
      current.lastAdminVersion === member.adminVersion &&
      (!removed || current.removedAt)
    )
      return true;
    await this.db.$transaction(async (tx) => {
      const tenantId = requestContext.requireTenant();
      // A removal may win the race against the first invitation lookup.
      // ensureTenant also takes the exclusive control lock used by persist.
      if (!current) await this.db.ensureTenant(tenantId);
      else await this.db.lockTenantAuthz(removed ? 'update' : 'share');
      const now = new Date();
      let inserted = false;
      if (removed) {
        await tx.roleSession.updateMany({
          where: { membershipId, closedAt: null },
          data: { closedAt: now, roleId: null, grantId: null, contextVersion: { increment: 1 } },
        });
        if (!current) {
          const result = await tx.businessProfile.createMany({
            data: {
              tenantId,
              membershipId,
              accountId,
              nameSnapshot: member.displayName,
              accessStatus: 'DISABLED',
              ...watermark(member),
            },
            skipDuplicates: true,
          });
          inserted = result.count === 1;
        }
      }
      await this.db.lockProfiles([membershipId]);
      const profile = await tx.businessProfile.findFirstOrThrow({ where: { membershipId } });
      checkVersions(profile, member);
      const firstRemoval = removed && !profile.removedAt;
      await tx.businessProfile.updateMany({
        where: { membershipId, accountId },
        data: {
          ...watermark(member),
          ...(firstRemoval && { accessStatus: 'DISABLED', removedAt: now }),
        },
      });
      if (!firstRemoval) return;
      await tx.invitationReceipt.updateMany({
        where: { membershipId, revokedAt: null },
        data: { revokedAt: now },
      });
      const grants = await tx.memberGrant.findMany({
        where: { membershipId, status: 'ACTIVE' },
        select: {
          id: true,
          roleId: true,
          grantScopes: { select: { kind: true, purpose: true, regionId: true, storeId: true } },
        },
      });
      // IAM removal is applied by the system, independently of the triggering request.
      await tx.systemAuditLog.create({
        data: {
          tenantId: requestContext.requireTenant(),
          action: 'MEMBERSHIP_REMOVED',
          resourceType: 'MEMBERSHIP',
          resourceId: membershipId,
          targetMembershipId: membershipId,
          requestId: requestContext.getRequestId(),
          metadata: {
            before: { access: inserted ? null : profile.accessStatus, grants },
            after: { access: 'DISABLED', grants: [] },
            membership_version: member.membershipVersion.toString(),
            admin_version: member.adminVersion.toString(),
          },
        },
      });
      await tx.grantScope.deleteMany({ where: { grantId: { in: grants.map((g) => g.id) } } });
      await tx.memberGrant.updateMany({
        where: { membershipId, status: 'ACTIVE' },
        data: { status: 'REVOKED', revokedAt: now, revision: { increment: 1 } },
      });
      await tx.tenantAuthz.updateMany({
        where: { tenantId: requestContext.requireTenant() },
        data: { version: { increment: 1 } },
      });
    });
    return true;
  }

  private async checkActor(id: Authenticated, member: Membership) {
    const observed = await this.observe(member);
    if (member.membershipStatus !== 'ACTIVE')
      throw unauthorized('MEMBERSHIP_' + member.membershipStatus);
    if (member.accountStatus !== 'ACTIVE') throw unauthorized('ACCOUNT_DISABLED');
    if (member.membershipVersion !== BigInt(id.membership_version))
      throw unauthorized('MEMBERSHIP_VERSION_MISMATCH');
    return observed;
  }

  private async provision(id: Authenticated, member: Membership) {
    const key = JSON.stringify([
      id.tenant_id,
      id.sub,
      id.membership_id,
      id.client_id,
      id.sid,
      id.membership_version,
    ]);
    if ((this.provisioned.get(key) ?? 0) > Date.now()) return;
    const pending = this.provisioning.get(key);
    if (pending) return pending;
    const work = (async () => {
      const grant = await this.directory.invitation();
      if (grant !== null && typeof grant === 'object') {
        await this.checkActor(id, grant);
        unconfirmed();
      }
      await this.persist(member, grant);
      if (this.provisioned.size >= 4096)
        this.provisioned.delete(this.provisioned.keys().next().value!);
      this.provisioned.set(key, id.exp * 1000);
    })();
    this.provisioning.set(key, work);
    try {
      await work;
    } finally {
      this.provisioning.delete(key);
    }
  }

  async prepare(id: Authenticated) {
    const { accountId, membershipId } = requestContext.requireMember();
    if (
      requestContext.requireTenant() !== id.tenant_id ||
      accountId !== id.sub ||
      membershipId !== id.membership_id
    )
      unconfirmed();
    const member = await this.directory.one(membershipId, accountId);
    const observed = await this.checkActor(id, member);
    const existing = await this.db.businessProfile.findFirst({ where: { membershipId } });
    if (existing) available(existing);
    await this.provision(id, member);
    // The existence check above can already see a concurrent, older insert.
    // Only the original observation tells us whether this version was recorded.
    if (!observed) await this.observe(member);
    return member;
  }

  async access(tx: Models, member: Membership, client: Authenticated['client_type']) {
    const { membershipId } = member;
    const profile = await tx.businessProfile.findFirstOrThrow({ where: { membershipId } });
    checkVersions(profile, member);
    available(profile);
    const admin = client === 'WEB' && member.productAdmin;
    const roles = await tx.roleDefinition.findMany({
      where: {
        status: 'ACTIVE',
        deletedAt: null,
        OR: [
          ...(admin ? [{ kind: 'ADMIN' }] : []),
          {
            kind: { not: 'ADMIN' },
            memberGrants: {
              some: { membershipId, status: 'ACTIVE', grantScopes: { some: { purpose: 'USE' } } },
            },
          },
        ],
      },
      include: {
        rolePermissions: true,
        memberGrants: { where: { membershipId, status: 'ACTIVE' }, select: { id: true } },
      },
      orderBy: { id: 'asc' },
    });
    const choices = roles
      .filter((role) =>
        role.rolePermissions.some((edge) =>
          operations.get(edge.permissionCode)?.clients.some((c) => c === client),
        ),
      )
      .map((role) => ({
        id: role.id,
        name: role.name,
        kind: role.kind,
        grantId: role.memberGrants[0]?.id ?? null,
      }));
    const basic = await tx.invitationReceipt.findFirst({
      where: { membershipId, revokedAt: null },
    });
    const access = choices.length ? 'AUTHORIZED' : basic ? 'BASIC' : 'NONE';
    return { access, choices, displayName: member.displayName };
  }

  async load(id: Authenticated) {
    return asMember(id, async () => {
      const member = await this.prepare(id);
      return this.db.$transaction((tx) => this.access(tx, member, id.client_type), {
        isolationLevel: 'RepeatableRead',
      });
    });
  }
}
