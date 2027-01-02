import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { history } from './history';
import type { BusinessProfile, Departure } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCode } from '../../common/exceptions/error-code.enum';
import { Models } from '../../infra/prisma/prisma.service';
import { ProtectedTransactions } from '../organization/write-transaction';
import { changed, denied } from '../permissions/authorization-errors';
import { PeopleCheck, VerifiedPeople } from '../permissions/verified-people';
import { remaining } from './remaining';

function tenant() {
  return { kind: 'tenant' as const, id: requestContext.requireTenant() };
}
function receipt(row: Departure) {
  return { id: row.id, mode: row.mode, status: row.status, revision: row.revision.toString() };
}
async function load(tx: Models, membershipId: string) {
  const profile = await tx.businessProfile.findFirst({
    where: { membershipId },
    include: { departure: true },
  });
  if (!profile) throw new NotFoundException();
  return profile;
}
@Injectable()
export class DeparturesService {
  constructor(
    private readonly transactions: ProtectedTransactions,
    private readonly people: VerifiedPeople,
  ) {}
  list(input: Parameters<typeof history>[1]) {
    return this.transactions.read({ op: 'departure.preview', target: tenant() }, (tx) =>
      history(tx, input),
    );
  }

  // A recorded REMOVED is terminal. Never require a former employee to
  // appear in the active directory or use a new membership as a substitute.
  private verifySource(profile: BusinessProfile) {
    let check: PeopleCheck;
    return {
      prepare: async () => {
        if (!profile.removedAt) check = await this.people.check([profile]);
      },
      current: async (tx: Models) => {
        if (!profile.removedAt) await this.people.current(tx, check);
        return load(tx, profile.membershipId);
      },
      verifiedTarget(person: BusinessProfile) {
        return {
          membershipVersion: person.lastMembershipVersion,
          adminVersion: person.lastAdminVersion,
          source: profile.removedAt ? 'LOCAL_REMOVED' : 'IAM',
        } as const;
      },
    };
  }
  async preview(membershipId: string) {
    const operation = { op: 'departure.preview' as const, target: tenant() };
    const profile = await this.transactions.read(operation, (tx) => load(tx, membershipId));
    const { prepare, current } = this.verifySource(profile);
    await prepare();
    return this.transactions.read(operation, async (tx) => {
      const { nameSnapshot: name, departure } = await current(tx);
      return {
        membership_id: membershipId,
        name,
        departure_id: departure?.id ?? null,
        status: departure?.status ?? 'NONE',
        revision: departure?.revision.toString() ?? '0',
        ...(await remaining(tx, membershipId)),
      };
    });
  }
  async start(membershipId: string) {
    const operation = { op: 'departure.start' as const, target: tenant() };
    const profile = await this.transactions.read(operation, (tx) => load(tx, membershipId));
    if (profile.departure) return receipt(profile.departure);
    const { prepare, current, verifiedTarget } = this.verifySource(profile);
    let created: Departure | undefined;
    await this.transactions.write(
      {
        ...operation,
        relatedMembershipIds: [membershipId],
        tenantResourceId: membershipId,
        prepare,
      },
      async (tx) => {
        const person = await current(tx);
        const emergency = person.removedAt !== null;
        if (!emergency && person.accessStatus !== 'ACTIVE') denied('BUSINESS_CONDITION_DENIED');
        const actor = requestContext.requireSubject();
        // Re-read after acquiring the exclusive tenant lock, even if the preview was empty.
        await remaining(tx, membershipId);
        if (!emergency) {
          const updated = await tx.businessProfile.updateMany({
            where: { membershipId, accessStatus: 'ACTIVE', removedAt: null },
            data: { accessStatus: 'LEAVING' },
          });
          if (updated.count !== 1) changed('REVISION_CONFLICT');
        }
        created = await tx.departure.create({
          data: {
            tenantId: actor.tenantId,
            membershipId,
            mode: emergency ? 'EMERGENCY' : 'NORMAL',
            status: 'OPEN',
            startedBy: actor.membershipId,
            startedAt: new Date(),
          },
        });
        return { id: created.id, count: 1, verifiedTarget: verifiedTarget(person) };
      },
    );
    return receipt(created!);
  }
  async complete(id: string, ifMatch: string | undefined) {
    if (!ifMatch || !/^"[0-9]+"$/.test(ifMatch))
      throw new BadRequestException('需要带引号的 If-Match 版本');
    const op = 'departure.complete';
    const operation = { op, target: tenant() } as const;
    const profile = await this.transactions.read(operation, async (tx) => {
      const row = await tx.departure.findFirst({ where: { id } });
      if (!row) throw new NotFoundException();
      if (row.revision !== BigInt(ifMatch.slice(1, -1))) changed('REVISION_CONFLICT');
      return load(tx, row.membershipId);
    });
    if (profile.departure?.status === 'DONE') return receipt(profile.departure);
    const { membershipId } = profile;
    const { prepare, current, verifiedTarget } = this.verifySource(profile);
    let done: Departure | undefined;
    await this.transactions.write(
      {
        ...operation,
        tenantResourceId: id,
        ifMatch,
        relatedMembershipIds: [membershipId],
        prepare,
      },
      async (tx, checked) => {
        const person = await current(tx);
        if (!person.removedAt && person.accessStatus !== 'LEAVING')
          denied('BUSINESS_CONDITION_DENIED');
        const { stores, grants } = await remaining(tx, membershipId);
        if (stores.length)
          throw new BusinessException(ErrorCode.CONFLICT, '请先处理剩余工作和默认职责', 409, {
            reason: 'DEPARTURE_BLOCKED',
            stores,
          });
        const now = new Date();
        const result = await tx.businessProfile.updateMany({
          where: { membershipId, accessStatus: person.accessStatus },
          data: { accessStatus: 'DISABLED' },
        });
        const platform = requestContext.requireSubject().platform;
        if (platform) await platform.db.closeMembership(membershipId);
        else
          await tx.roleSession.updateMany({
            where: { membershipId, closedAt: null },
            data: { closedAt: now, roleId: null, grantId: null, contextVersion: { increment: 1 } },
          });
        await tx.invitationReceipt.updateMany({
          where: { membershipId, revokedAt: null },
          data: { revokedAt: now },
        });
        if (!platform) {
          await tx.grantScope.deleteMany({ where: { grantId: { in: grants.map((g) => g.id) } } });
          const revoked = await tx.memberGrant.updateMany({
            where: { membershipId, status: 'ACTIVE' },
            data: { status: 'REVOKED', revokedAt: now, revision: { increment: 1 } },
          });
          if (revoked.count !== grants.length) changed('REVISION_CONFLICT');
        }
        done = await tx.departure.update({
          where: {
            tenantId_id: { tenantId: requestContext.requireTenant(), id },
            membershipId,
            status: 'OPEN',
            revision: checked.revision,
          },
          data: {
            status: 'DONE',
            completedAt: now,
            completedBy: requestContext.requireSubject().membershipId,
            revision: { increment: 1 },
            result: { revoked_grants: grants, access_status: 'DISABLED', stores: [] },
          },
        });
        return { id, count: result.count, verifiedTarget: verifiedTarget(person) };
      },
    );
    return receipt(done!);
  }
}
