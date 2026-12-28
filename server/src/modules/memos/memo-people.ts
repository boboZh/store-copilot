import { Injectable } from '@nestjs/common';
import { requestContext } from '../../common/context/request-context';
import { Models, PrismaService } from '../../infra/prisma/prisma.service';
import { localCandidates } from '../permissions/eligibility';
import { PeopleCheck, VerifiedPeople } from '../permissions/verified-people';
import { AuthorizationService } from '../permissions/store-access.service';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCode } from '../../common/exceptions/error-code.enum';

const duty = ['memo.handover.read', 'memo.handover.ack'] as const;
export function unavailableRecipient(): never {
  throw new BusinessException(
    ErrorCode.HANDOVER_RECIPIENT_UNAVAILABLE,
    '交接接收人已不可选，请重新选择或舍弃原稿',
  );
}

@Injectable()
export class MemoPeople {
  constructor(
    private readonly db: PrismaService,
    private readonly auth: AuthorizationService,
    private readonly people: VerifiedPeople,
  ) {}
  async access(tx: Models, storeId: string) {
    const actor = requestContext.requireSubject();
    await this.auth.scope(tx, actor, 'memo.create');
    await this.auth.require(tx, actor, 'memo.handover.assign', { kind: 'store', id: storeId });
  }
  async prepare(storeId: string, id?: string, assign = true) {
    const rows = await this.db.$transaction(
      async (tx) => {
        if (assign) await this.access(tx, storeId);
        const candidates = await localCandidates(
          tx,
          duty,
          [storeId],
          undefined,
          id ? [id] : undefined,
        );
        return tx.businessProfile.findMany({
          where: { membershipId: { in: candidates.map((c) => c.membershipId) } },
        });
      },
      { isolationLevel: 'RepeatableRead' },
    );
    return this.people.check(rows);
  }
  async eligible(tx: Models, storeId: string, check: PeopleCheck) {
    await this.people.current(tx, check);
    const candidates = await localCandidates(tx, duty, [storeId], {
      tenantId: requestContext.requireTenant(),
      members: check.members,
    });
    return candidates.map((c) => check.members.get(c.membershipId)!);
  }
  async options(storeId: string) {
    const check = await this.prepare(storeId);
    return this.db.$transaction(
      async (tx) => {
        await this.access(tx, storeId);
        return (await this.eligible(tx, storeId, check)).map((m) => ({
          membership_id: m.membershipId,
          name: m.displayName,
        }));
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }
}
