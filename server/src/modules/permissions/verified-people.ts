import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { BusinessProfile } from '@prisma/client';
import { Models } from '../../infra/prisma/prisma.service';
import { ProfileService } from '../auth/profile.service';
import { MemberDirectory, Membership } from '../members/member-directory';
import { unconfirmed } from './authorization-errors';
import { verifyMembers } from './eligibility';

export type PeopleCheck = {
  started: number;
  members: ReadonlyMap<string, Membership>;
};

export function byMembership(rows: BusinessProfile[]) {
  return new Map(rows.map((p) => [p.membershipId, p]));
}

@Injectable()
export class VerifiedPeople {
  constructor(
    private readonly directory: MemberDirectory,
    private readonly profiles: ProfileService,
    private readonly config: ConfigService,
  ) {}

  // Complete all batches before recording any change. Do not hold SQL locks across IAM.
  async check(rows: BusinessProfile[]): Promise<PeopleCheck> {
    const started = Date.now();
    const members = new Map<string, Membership>();
    await verifyMembers(rows, async (tenant, ids) => {
      const batch = await this.directory.verify(tenant, ids);
      for (const row of batch) members.set(row.membershipId, row);
      return batch;
    });
    for (const profile of rows) {
      const member = members.get(profile.membershipId)!;
      if (
        member.membershipStatus === 'REMOVED' ||
        profile.lastMembershipVersion !== member.membershipVersion ||
        profile.lastAdminVersion !== member.adminVersion
      )
        await this.profiles.observe(member);
    }
    return { started, members };
  }

  async current(tx: Models, check: PeopleCheck) {
    const ids = [...check.members.keys()];
    if (!ids.length) return new Map<string, BusinessProfile>();
    const rows = await tx.businessProfile.findMany({ where: { membershipId: { in: ids } } });
    if (
      rows.length !== ids.length ||
      Date.now() - check.started > Number(this.config.get('IAM_TIMEOUT_MS', 3000))
    )
      unconfirmed();
    for (const row of rows) {
      const member = check.members.get(row.membershipId);
      if (
        !member ||
        row.accountId !== member.accountId ||
        row.lastMembershipVersion !== member.membershipVersion ||
        row.lastAdminVersion !== member.adminVersion
      )
        unconfirmed();
    }
    return byMembership(rows);
  }
}

export function receiving(profile: BusinessProfile, member: Membership) {
  return (
    profile.accessStatus === 'ACTIVE' &&
    !profile.removedAt &&
    member.membershipStatus === 'ACTIVE' &&
    member.accountStatus === 'ACTIVE'
  );
}
