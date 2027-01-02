import { jobAccess } from './jobs-v2';
import { businessAccess } from './business-v2';
import { ForbiddenException } from '@nestjs/common';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCode } from '../../common/exceptions/error-code.enum';
import { requestContext } from '../../common/context/request-context';
import { Models } from '../../infra/prisma/prisma.service';
import { withinRegion } from '../../infra/prisma/store-scope';
import { Operation } from './catalog';
import { unconfirmed } from './authorization-errors';

// Supplied by the trusted domain service, never parsed from an HTTP request.
// All requirements, including any additional handover qualifications, are conjunctive.
type Operations = readonly [Operation, ...Operation[]];
type SopSource = 'INSPECTION' | 'PROMOTED';
export type Duty = Operations | { readonly source: SopSource; readonly operations: Operations };

// INSPECTION is only for a direct inspection suggestion without a snapshot.
// The domain must validate promotion snapshots and supply every source store,
// even when the promotion refers to a single store.
function sopDuties(source: SopSource) {
  const execute: Operations =
    source === 'INSPECTION'
      ? ['action.read', 'sop.task.receive']
      : ['action.read', 'sop.task.receive', 'sop.read'];
  const poolReview: Operations = ['action.read', 'sop.read', 'sop.review'];
  // The original inspection reviewer is the current inspection owner. Receiving
  // that duty does not itself authorize recording a decision in the pool.
  const reviewHandover: Operations =
    source === 'INSPECTION'
      ? ['action.read', 'handover.reviewer.receive']
      : [...poolReview, 'handover.reviewer.receive'];
  return {
    execute: { source, operations: execute },
    executeHandover: { source, operations: [...execute, 'handover.assignee.receive'] },
    reviewHandover: { source, operations: reviewHandover },
    poolReview: { source, operations: poolReview },
  } as const satisfies Record<string, Duty>;
}

const standardTaskDuties = {
  COMPLIANCE_FIX: {
    execute: ['action.read', 'action.rectify.execute'],
    review: ['action.read', 'action.rectify.review'],
  },
  NEW_STORE_PREP: {
    execute: ['action.read', 'action.prep.execute'],
    review: ['action.read', 'action.prep.review'],
  },
  ACTION_PLAN: {
    execute: ['action.read', 'action.plan.execute', 'action.plan.progress'],
    review: ['action.read', 'action.plan.review'],
  },
} as const satisfies Record<string, Record<'execute' | 'review', Duty>>;

export const taskDuties = {
  ...standardTaskDuties,
  SOP_SUGGESTION: {
    INSPECTION: sopDuties('INSPECTION'),
    PROMOTED: sopDuties('PROMOTED'),
  },
} as const;

export type Person = { membershipId: string; accountId: string };
export type VerifiedMember = Person & {
  membershipStatus: 'ACTIVE' | 'DISABLED' | 'REMOVED';
  accountStatus: 'ACTIVE' | 'DISABLED';
  membershipVersion: bigint;
};
export type MembershipVerifier = (tenant: string, ids: string[]) => Promise<VerifiedMember[]>;
export type VerifiedMembers = { tenantId: string; members: ReadonlyMap<string, VerifiedMember> };

// No transaction or locks across the network. Validate each complete batch before
// handing off to the local projection, and never reuse responses across requests.
export async function verifyMembers(
  people: readonly Person[],
  verify: MembershipVerifier,
): Promise<VerifiedMembers> {
  const tenantId = requestContext.requireTenant();
  const accounts = new Map<string, string>();
  for (const person of people) {
    if (accounts.has(person.membershipId) && accounts.get(person.membershipId) !== person.accountId)
      unconfirmed();
    accounts.set(person.membershipId, person.accountId);
  }
  const ids = [...accounts.keys()].sort();
  const members = new Map<string, VerifiedMember>();
  for (let offset = 0; offset < ids.length; offset += 200) {
    const batch = ids.slice(offset, offset + 200);
    const remaining = new Set(batch);
    let result: VerifiedMember[];
    try {
      result = await verify(tenantId, batch);
    } catch (error) {
      if (error instanceof BusinessException || error instanceof ForbiddenException) throw error;
      throw new BusinessException(ErrorCode.EXTERNAL_SERVICE_ERROR, '授权状态暂时不可用', 503, {
        reason: 'AUTH_STATE_UNAVAILABLE',
      });
    }
    if (!Array.isArray(result)) unconfirmed();
    for (const row of result) {
      if (
        !row ||
        !remaining.delete(row.membershipId) ||
        accounts.get(row.membershipId) !== row.accountId ||
        !['ACTIVE', 'DISABLED', 'REMOVED'].includes(row.membershipStatus) ||
        !['ACTIVE', 'DISABLED'].includes(row.accountStatus) ||
        typeof row.membershipVersion !== 'bigint' ||
        row.membershipVersion < 1n ||
        row.membershipVersion > 9007199254740991n
      )
        unconfirmed();
      members.set(row.membershipId, row);
    }
    if (remaining.size) unconfirmed();
  }
  return { tenantId, members };
}

const activeStore = {
  status: 'ACTIVE',
  region: { status: 'ACTIVE' },
} as const;

const activeGrant = {
  status: 'ACTIVE',
  profile: { accessStatus: 'ACTIVE', removedAt: null },
  tenant: { seedVersion: 3 },
} as const;
const activeRole = { kind: { not: 'ADMIN' }, status: 'ACTIVE', deletedAt: null } as const;
const useScopes = {
  where: { purpose: 'USE' },
  select: { kind: true, storeId: true, region: { select: { path: true, status: true } } },
} as const;

type UseScope = {
  kind: string;
  storeId: string | null;
  region: { path: string; status: string } | null;
};
function covers(scopes: UseScope[], storeId: string, path: string) {
  return scopes.some(
    (scope) =>
      scope.kind === 'TENANT' ||
      scope.storeId === storeId ||
      (scope.region?.status === 'ACTIVE' &&
        scope.region.path.length > 1 &&
        withinRegion(path, scope.region.path)),
  );
}

// Resolve a page of different duties without combining roles or stores across grants.
export async function recipientAccess(
  tx: Models,
  stores: string[],
  memberships: string[],
  grantId?: string,
) {
  const targets = await tx.store.findMany({
    where: { ...activeStore, id: { in: [...new Set(stores)] } },
    select: { id: true, region: { select: { path: true } } },
  });
  const paths = new Map(targets.map((store) => [store.id, store.region.path]));
  const grants = await tx.memberGrant.findMany({
    where: {
      ...activeGrant,
      id: grantId,
      membershipId: { in: [...new Set(memberships)] },
      role: activeRole,
    },
    select: {
      membershipId: true,
      profile: { select: { accountId: true } },
      role: { select: { rolePermissions: { select: { permissionCode: true } } } },
      grantScopes: useScopes,
    },
  });
  const byMember = new Map<string, typeof grants>();
  for (const grant of grants) {
    const rows = byMember.get(grant.membershipId) ?? [];
    rows.push(grant);
    byMember.set(grant.membershipId, rows);
  }
  return (person: Person, ids: string[], ops: readonly Operation[]) => {
    if (!ids.length || !ops.length) return false;
    return (
      byMember.get(person.membershipId)?.some(
        ({ profile, role, grantScopes }) =>
          profile.accountId === person.accountId &&
          ops.every((op) => role.rolePermissions.some((p) => p.permissionCode === op)) &&
          ids.every((id) => {
            const path = paths.get(id);
            return path !== undefined && covers(grantScopes, id, path);
          }),
      ) ?? false
    );
  };
}

// Query grants in sets, then intersect stores per grant before deduplicating people.
export async function localCandidates(
  tx: Models,
  duty: Duty,
  stores: readonly string[],
  verified?: VerifiedMembers,
  limited?: readonly string[],
  grantId?: string,
): Promise<Person[]> {
  const tenantId = requestContext.requireTenant();
  if (verified && verified.tenantId !== tenantId) unconfirmed();
  const ids = [...new Set(stores)];
  if ('source' in duty && duty.source === 'INSPECTION' && ids.length !== 1) return [];
  const operations = 'source' in duty ? duty.operations : duty;
  if (!ids.length || !operations.length || limited?.length === 0) return [];
  const platform = businessAccess();
  if (platform) return platform.candidates(tx, operations, ids, verified, limited, grantId);
  const job = jobAccess();
  if (job) return job.qualified.candidates(tx, operations, ids, verified, limited);
  const targets = await tx.store.findMany({
    where: { id: { in: ids }, ...activeStore },
    select: { id: true, region: { select: { path: true } } },
  });
  if (targets.length !== ids.length) return [];
  const grants = await tx.memberGrant.findMany({
    where: {
      ...activeGrant,
      ...(grantId && { id: grantId }),
      ...((verified || limited) && {
        membershipId: { in: verified ? [...verified.members.keys()] : [...limited!] },
      }),
      role: activeRole,
    },
    select: {
      membershipId: true,
      profile: { select: { accountId: true, lastMembershipVersion: true } },
      // Batch the required permissions by role instead of joining a correlated
      // EXISTS per operation to every grant. Empty USE scopes fail covers below.
      role: {
        select: {
          rolePermissions: {
            where: { permissionCode: { in: [...operations] } },
            select: { permissionCode: true },
          },
        },
      },
      grantScopes: useScopes,
    },
    orderBy: { membershipId: 'asc' },
  });
  const people = new Map<string, Person>();
  for (const { membershipId, profile, role, grantScopes } of grants) {
    if (!operations.every((op) => role.rolePermissions.some((p) => p.permissionCode === op)))
      continue;
    if (!targets.every((store) => covers(grantScopes, store.id, store.region.path))) continue;
    if (verified) {
      const row = verified.members.get(membershipId);
      if (
        !row ||
        row.membershipId !== membershipId ||
        row.accountId !== profile.accountId ||
        row.membershipVersion < profile.lastMembershipVersion
      )
        unconfirmed();
      if (row.accountStatus !== 'ACTIVE' || row.membershipStatus !== 'ACTIVE') continue;
    }
    people.set(membershipId, { membershipId, accountId: profile.accountId });
  }
  return [...people.values()];
}
