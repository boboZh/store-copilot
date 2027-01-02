import { requestContext } from '../../common/context/request-context';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { currentPermissions } from '../permissions/candidate-source';
import { AuthorizationService } from '../permissions/store-access.service';
import { denied } from '../permissions/authorization-errors';
import { TaskScope } from '../actions/action-access';

export async function sopScope(
  db: PrismaService,
  auth: AuthorizationService,
  operation: 'sop.read' | 'sop.export' | 'sop.review' | 'sop.frequency.read',
): Promise<TaskScope> {
  const plan = await auth.scope(db, requestContext.requireSubject(), operation);
  const has = await currentPermissions(db, operation);
  if (operation !== 'sop.frequency.read' && !has('sop.read')) denied();
  return { has, stores: new Set(await db.scopedStoreIds(plan)) };
}

export function ownTask() {
  const actor = requestContext.requireSubject();
  if (!actor.platform?.self) return {};
  const id = actor.membershipId;
  return {
    AND: [
      {
        OR: [
          { assigneeMembershipId: id },
          { reviewerMembershipId: id },
          { creatorMembershipId: id },
        ],
      },
    ],
  };
}
