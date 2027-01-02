import { businessAccess } from '../permissions/business-v2';
import {
  Body,
  Controller,
  Get,
  Headers,
  Injectable,
  NotFoundException,
  Param,
  Put,
  Query,
} from '@nestjs/common';
import type { ActionItemType, BusinessProfile, StoreDefault } from '@prisma/client';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCode } from '../../common/exceptions/error-code.enum';
import { Models } from '../../infra/prisma/prisma.service';
import { changed, unconfirmed } from '../permissions/authorization-errors';
import {
  CandidateQuery,
  candidateOperations,
  candidateQuery,
  candidateSource,
  currentPermissions,
} from '../permissions/candidate-source';
import { Duty, localCandidates, taskDuties } from '../permissions/eligibility';
import { RequireOperation, RequireSelectedOperation } from '../permissions/operation.guard';
import { PeopleCheck, receiving, VerifiedPeople } from '../permissions/verified-people';
import { parse, uuid } from './inputs';
import { ProtectedTransactions } from './write-transaction';

const update = z
  .object({ assignee_membership_id: uuid.nullable(), reviewer_membership_id: uuid.nullable() })
  .strict();
const empty = z.object({}).strict();
const target = (id: string) => ({ kind: 'store', id }) as const;
const configured = (row: StoreDefault | null) =>
  [row?.assigneeMembershipId, row?.reviewerMembershipId].filter((id): id is string => !!id);
const load = (tx: Models, storeId: string) => tx.storeDefault.findFirst({ where: { storeId } });
const version = (row: StoreDefault | null) => row?.revision ?? 0n;

export function candidateChanged(): never {
  throw new BusinessException(ErrorCode.CONFLICT, '人选资格已变化，请重新选择', 409, {
    reason: 'CANDIDATE_CHANGED',
  });
}

async function profilesFor(tx: Models, ids: string[]) {
  const unique = [...new Set(ids)];
  if (!unique.length) return [];
  const rows = await tx.businessProfile.findMany({ where: { membershipId: { in: unique } } });
  if (rows.length !== unique.length) throw new NotFoundException();
  return rows;
}

type Group = { assignees: Set<string>; reviewers: Set<string> };
async function duties(
  tx: Models,
  storeId: string,
  type: ActionItemType,
  limited?: string[],
  inspection = false,
): Promise<Group> {
  const actor = requestContext.requireSubject();
  async function members(duty: Duty) {
    const rows = await localCandidates(tx, duty, [storeId], undefined, limited);
    return new Set(rows.map((row) => row.membershipId));
  }
  const operations =
    type === 'SOP_SUGGESTION' ? taskDuties.SOP_SUGGESTION.INSPECTION : taskDuties[type];
  const assignees = await members(operations.execute);
  const reviewers = await members('review' in operations ? operations.review : ['action.read']);
  if (inspection && type !== 'COMPLIANCE_FIX') {
    // Non-rectification inspection tasks retain the current owner for review.
    const has = await currentPermissions(tx);
    if (
      !has('action.read') ||
      (type === 'NEW_STORE_PREP' && !has('action.prep.review')) ||
      (type === 'ACTION_PLAN' && !has('action.plan.review')) ||
      !reviewers.has(actor.membershipId)
    )
      reviewers.clear();
    else return { assignees, reviewers: new Set([actor.membershipId]) };
  }
  return { assignees, reviewers };
}

async function applicable(tx: Models, storeId: string, limited?: string[]) {
  const fix = await duties(tx, storeId, 'COMPLIANCE_FIX', limited);
  const prep = await duties(tx, storeId, 'NEW_STORE_PREP', limited);
  return {
    fix,
    prep,
    all: {
      assignees: new Set([...fix.assignees, ...prep.assignees]),
      reviewers: new Set([...fix.reviewers, ...prep.reviewers]),
    },
  };
}

function configuration(
  row: StoreDefault | null,
  profiles: Map<string, BusinessProfile>,
  check: PeopleCheck | undefined,
  all: Group,
  actual = all,
) {
  function reasonFor(id: string | null | undefined, possible: Set<string>, suitable: Set<string>) {
    if (!id) return 'UNSET';
    const member = check?.members.get(id),
      profile = profiles.get(id);
    if (!member || !profile) return 'UNKNOWN';
    if (
      profile.removedAt ||
      profile.accessStatus === 'DISABLED' ||
      member.membershipStatus === 'REMOVED'
    )
      return 'INVALID';
    if (!receiving(profile, member)) return 'UNAVAILABLE';
    if (!possible.has(id)) return 'INVALID';
    return suitable.has(id) ? 'OK' : 'TYPE_MISMATCH';
  }
  return {
    revision: version(row).toString(),
    assignee: row?.assigneeMembershipId
      ? { membership_id: row.assigneeMembershipId, name: row.assigneeNameSnapshot! }
      : null,
    reviewer: row?.reviewerMembershipId
      ? { membership_id: row.reviewerMembershipId, name: row.reviewerNameSnapshot! }
      : null,
    assignee_reason: reasonFor(row?.assigneeMembershipId, all.assignees, actual.assignees),
    reviewer_reason: reasonFor(row?.reviewerMembershipId, all.reviewers, actual.reviewers),
  };
}

@Injectable()
export class StoreDefaults {
  constructor(
    private readonly transactions: ProtectedTransactions,
    private readonly people: VerifiedPeople,
  ) {}

  async read(storeId: string) {
    const operation = { op: 'store.default.read', target: target(storeId) } as const;
    const before = await this.transactions.read(operation, async (tx) => {
      const row = await load(tx, storeId);
      return { row, profiles: await profilesFor(tx, configured(row)) };
    });
    let check: PeopleCheck | undefined;
    try {
      check = await this.people.check(before.profiles);
    } catch (error) {
      // Only a configuration view may display an unverified historical snapshot.
      if (!(error instanceof BusinessException && error.getStatus() === 503)) throw error;
    }
    return this.transactions.read(operation, async (tx) => {
      const row = await load(tx, storeId);
      if (version(row) !== version(before.row)) changed('REVISION_CONFLICT');
      let profiles = new Map<string, BusinessProfile>();
      if (check) {
        try {
          profiles = await this.people.current(tx, check);
        } catch (error) {
          // Verification can also expire while waiting for this second snapshot.
          // The store and revision have been checked. Only the people are unknown.
          if (!(error instanceof BusinessException && error.getStatus() === 503)) throw error;
        }
      }
      const { all } = await applicable(tx, storeId, configured(row));
      return configuration(row, profiles, check, all);
    });
  }

  async candidates(storeId: string, input: CandidateQuery) {
    const op = candidateOperations[input.purpose];
    const snapshot = async (tx: Models, checked: { revision?: bigint }) => {
      const source =
        input.purpose === 'DEFAULT'
          ? await candidateSource(tx, storeId, input)
          : {
              defaults: input.purpose === 'MEMO' || input.action_type === 'COMPLIANCE_FIX',
              version: checked.revision!.toString(),
            };
      const row = source.defaults ? await load(tx, storeId) : null;
      const groups =
        source.defaults || input.purpose === 'DEFAULT' ? await applicable(tx, storeId) : null;
      const actual =
        input.purpose === 'DEFAULT'
          ? groups!.all
          : groups
            ? input.action_type === 'COMPLIANCE_FIX'
              ? groups.fix
              : groups.prep
            : await duties(tx, storeId, input.action_type, undefined, true);
      const ids = [
        ...new Set([...actual.assignees, ...actual.reviewers, ...configured(row)]),
      ].sort();
      return { ids, source, row, actual, groups };
    };
    const operation =
      input.purpose === 'DEFAULT'
        ? { op, target: target(storeId) }
        : {
            op,
            target: { kind: 'resource' as const, id: input.source_id },
            resolve: async (tx: Models) => {
              const source = await candidateSource(tx, storeId, input);
              return {
                id: input.source_id,
                tenantId: requestContext.requireTenant(),
                storeIds: [storeId],
                permitted: true,
                revision: input.purpose === 'INSPECTION' ? BigInt(source.version) : 0n,
              };
            },
          };
    const before = await this.transactions.read(operation, async (tx, checked) => {
      const initial = await snapshot(tx, checked);
      return { ...initial, profiles: await profilesFor(tx, initial.ids) };
    });
    const check = await this.people.check(before.profiles);
    return this.transactions.read(operation, async (tx, checked) => {
      const { ids, source, row, actual, groups } = await snapshot(tx, checked);
      if (
        source.version !== before.source.version ||
        version(row) !== version(before.row) ||
        ids.join() !== before.ids.join()
      )
        candidateChanged();
      const profiles = await this.people.current(tx, check);
      const list = (set: Set<string>) =>
        ids.flatMap((id) => {
          const member = check.members.get(id)!;
          return set.has(id) && receiving(profiles.get(id)!, member)
            ? [{ membership_id: id, name: member.displayName }]
            : [];
        });
      const result = { assignees: list(actual.assignees), reviewers: list(actual.reviewers) };
      if (!source.defaults || !groups) return result;
      const view = configuration(row, profiles, check, groups.all, actual);
      return {
        ...result,
        assignee_reason: view.assignee_reason,
        reviewer_reason: view.reviewer_reason,
        default_assignee_membership_id:
          view.assignee_reason === 'OK' ? view.assignee!.membership_id : null,
        default_reviewer_membership_id:
          view.reviewer_reason === 'OK' ? view.reviewer!.membership_id : null,
      };
    });
  }

  async save(storeId: string, input: z.infer<typeof update>, ifMatch: string) {
    const { assignee_membership_id: a, reviewer_membership_id: r } = input;
    const ids = [...new Set([a, r].filter((id): id is string => !!id))];
    const operation = { op: 'store.default.update', target: target(storeId) } as const;
    const tenantId = requestContext.requireTenant();
    let check: PeopleCheck;
    let old: StoreDefault | null;
    let response: ReturnType<typeof configuration> | undefined;
    await this.transactions.write(
      {
        ...operation,
        ifMatch,
        relatedMembershipIds: ids,
        prepare: async () => {
          const profiles = await this.transactions.read(operation, async (tx) => {
            const rows = await profilesFor(tx, ids);
            const { all } = await applicable(tx, storeId, ids);
            if ((a && !all.assignees.has(a)) || (r && !all.reviewers.has(r))) candidateChanged();
            return rows;
          });
          check = await this.people.check(profiles);
        },
        loadRevision: async (tx) => {
          // Use the same store write lock as other changes to open responsibilities.
          const lock = businessAccess()
            ? await businessAccess()!.db.lockBusinessStore(storeId)
            : await tx.store.updateMany({
                where: { id: storeId, status: 'ACTIVE' },
                data: { status: 'ACTIVE' },
              });
          if (lock.count !== 1) changed('REVISION_CONFLICT');
          old = await load(tx, storeId);
          return version(old);
        },
      },
      async (tx) => {
        const profiles = await this.people.current(tx, check);
        const { all } = await applicable(tx, storeId, ids);
        function name(id: string | null, allowed: Set<string>) {
          if (!id) return null;
          const member = check.members.get(id);
          if (!member) unconfirmed();
          if (!allowed.has(id) || !receiving(profiles.get(id)!, member)) candidateChanged();
          return member.displayName;
        }
        const data = {
          assigneeMembershipId: a,
          reviewerMembershipId: r,
          assigneeNameSnapshot: name(a, all.assignees),
          reviewerNameSnapshot: name(r, all.reviewers),
        };
        const result = old
          ? await tx.storeDefault.updateMany({
              where: { storeId, revision: old.revision },
              data: { ...data, revision: { increment: 1 } },
            })
          : await tx.storeDefault.createMany({
              data: { ...data, tenantId, storeId },
              skipDuplicates: true,
            });
        if (result.count === 1 && (await currentPermissions(tx))('store.default.read'))
          response = configuration(await load(tx, storeId), profiles, check, all);
        return {
          id: storeId,
          count: result.count,
          affectedMembers: new Set([...ids, ...configured(old)]).size,
        };
      },
    );
    return response ?? { receipt_only: true, ids: [storeId], committed: true };
  }
}

@Controller('stores/:id')
export class StoreDefaultsController {
  constructor(private readonly service: StoreDefaults) {}
  @Get('defaults')
  @RequireOperation('store.default.read')
  read(@Param('id') id: string, @Query() query: unknown) {
    parse(empty, query);
    return this.service.read(parse(uuid, id));
  }
  @Put('defaults')
  @RequireOperation('store.default.update')
  save(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('if-match') version: string,
    @Query() query: unknown,
  ) {
    parse(empty, query);
    return this.service.save(parse(uuid, id), parse(update, body), version);
  }
  @Get('candidates')
  @RequireSelectedOperation((req) => candidateOperations[parse(candidateQuery, req.query).purpose])
  candidates(@Param('id') id: string, @Query() query: unknown) {
    return this.service.candidates(parse(uuid, id), parse(candidateQuery, query));
  }
}
