import { Injectable } from '@nestjs/common';
import { Models, PrismaService } from '../../infra/prisma/prisma.service';
import { requestContext } from '../../common/context/request-context';
import { Duty, localCandidates } from '../permissions/eligibility';
import { VerifiedPeople } from '../permissions/verified-people';
import { candidateChanged } from '../organization/defaults';

export interface RosterRequest<T> {
  duty: Duty;
  stores: string[];
  exclude?: string;
  data: T;
}
@Injectable()
export class Assignees {
  constructor(
    private readonly db: PrismaService,
    private readonly people: VerifiedPeople,
  ) {}
  async list<T>(source: (tx: Models) => Promise<RosterRequest<T>>) {
    const snapshot = async (tx: Models) => {
      const request = await source(tx);
      const candidates = await localCandidates(tx, request.duty, request.stores);
      const ids = candidates.map((row) => row.membershipId).filter((id) => id !== request.exclude);
      return { ...request, ids };
    };
    const before = await this.db.$transaction(
      async (tx) => {
        const request = await snapshot(tx);
        const rows = await tx.businessProfile.findMany({
          where: { membershipId: { in: request.ids } },
        });
        return { request, rows };
      },
      { isolationLevel: 'RepeatableRead' },
    );
    const check = await this.people.check(before.rows);
    return this.db.$transaction(
      async (tx) => {
        const now = await snapshot(tx);
        if (JSON.stringify(now) !== JSON.stringify(before.request)) candidateChanged();
        await this.people.current(tx, check);
        const valid = await localCandidates(tx, now.duty, now.stores, {
          tenantId: requestContext.requireTenant(),
          members: check.members,
        });
        return {
          ...now.data,
          assignees: valid.map((row) => ({
            membership_id: row.membershipId,
            name: check.members.get(row.membershipId)!.displayName,
          })),
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }
}
