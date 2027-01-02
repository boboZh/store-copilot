import { Qualifications } from './qualifications-v2';
import { requestContext } from '../../common/context/request-context';
import { fail } from '../../infra/base-platform/runtime-v2';
import type { V2Request } from '../../infra/base-platform/platform-v2';
import type { PrismaService, Models } from '../../infra/prisma/prisma.service';
import type { ScopePlan } from '../../infra/prisma/store-scope';
import type { V2Identity } from '../auth/iam.service';
import { live } from '../auth/v2-session-store';
import type { MemberDirectory } from '../members/member-directory';
import { Context, V2AuthorizationService, versioned, interactive } from './authorization-v2';
import { Operation, operations } from './catalog';
import type { VerifiedMembers, Person } from './eligibility';

type Purpose = V2Request<'resolveScope'>['purpose'];
const fresh = new Set<Operation>([
  'memo.create',
  'memo.handover.assign',
  'inspection.create',
  'action.plan.create',
  'memo.convert',
  'sop.promote',
  'store.default.update',
]);
function purpose(op: Operation): Purpose {
  if (fresh.has(op)) return 'NEW';
  if (
    op.startsWith('handover.') ||
    op.startsWith('departure.') ||
    op === 'action.transfer' ||
    op === 'store.default.read'
  )
    return 'OPEN';
  return op.endsWith('.read') || op === 'sop.export' ? 'HISTORY' : 'OPEN';
}

export function businessAccess() {
  return requestContext.hasSubject() ? requestContext.requireSubject().platform : undefined;
}

const actions: Operation[] = [
  'action.read',
  'action.attention.read',
  'action.transfer',
  'action.defer',
  'action.plan.create',
  'action.plan.progress',
  'action.plan.review',
  'action.plan.execute',
  'action.prep.complete',
  'action.prep.close',
  'action.prep.execute',
  'action.prep.review',
  'action.rectify.execute',
  'action.rectify.review',
  'sop.read',
  'sop.review',
  'sop.promote',
  'sop.export',
];
const reports: Operation[] = [
  'memo.own.read',
  'memo.managed.read',
  'memo.handover.read',
  'memo.handover.ack',
  'memo.convert',
  'memo.card.create',
  'memo.ai.retry',
];
const inspections: Operation[] = [
  'inspection.read',
  'inspection.received.read',
  'inspection.confirm',
  'inspection.evaluate',
  'inspection.card.create',
  'inspection.card.update',
  'inspection.card.discard',
  'inspection.ai.retry',
  'inspection.create',
];
function pageCodes(op: Operation): Operation[] {
  if (op.startsWith('memo.')) return [...reports, ...actions];
  if (op.startsWith('inspection.')) return [...inspections, ...actions];
  if (op.startsWith('sop.'))
    return [...actions, 'sop.frequency.read', 'memo.managed.read', 'memo.own.read'];
  if (op.startsWith('action.')) return actions;
  if (op.startsWith('store.default.')) return ['store.default.read'];
  if (op.startsWith('tag.') || op.startsWith('keyword.')) return ['tag.read'];
  if (op === 'rule.update') return ['rule.read'];
  return [];
}

// 实例只属于一次已验证的请求。锁内只能消费该次请求按完整目标复核过的资格。
export class BusinessAccess {
  private readonly plans = new Map<string, ScopePlan>();
  private readonly flags = new Map<string, boolean>();
  private operation?: Operation;
  private qualifications?: Qualifications;
  constructor(
    readonly id: V2Identity,
    readonly context: Context,
    readonly db: PrismaService,
    private readonly auth: V2AuthorizationService,
    private readonly directory: MemberDirectory,
  ) {}
  get self() {
    return (
      this.operation !== undefined &&
      this.plans.get(this.operation)?.replica?.restriction === 'SELF'
    );
  }
  get currentOperation() {
    return this.operation;
  }
  private remote() {
    live(this.id);
    if (this.db.holdingLocks) fail('AUTH_STATE_UNAVAILABLE');
  }
  async enter(op: Operation) {
    await this.plan(op);
    this.operation = op;
    if (!op.endsWith('.read')) await this.permissions(pageCodes(op));
    if (op === 'memo.ai.retry') await this.plan('memo.create');
    if (op === 'inspection.ai.retry') {
      await this.plan('inspection.create');
      await this.plan('inspection.read');
    }
    if (op === 'notification.mark') await this.plan('notification.read');
  }
  async plan(op: Operation): Promise<ScopePlan> {
    live(this.id);
    const cached = this.plans.get(op);
    if (cached) return cached;
    this.remote();
    const replica = await this.auth.scope(this.id, this.context, op, purpose(op));
    const plan = {
      tenantId: this.id.tenant_id,
      membershipId: this.id.membership_id,
      roleId: this.context.role_id,
      tenantWide: this.context.view.kind === 'TENANT',
      structural: false,
      regionRoots: [],
      storeIds: [],
      replica,
    };
    this.plans.set(op, plan);
    this.flags.set(op, true);
    return plan;
  }
  async write(op: Operation, stores: readonly string[], extra: Operation[] = []) {
    this.remote();
    const plan = await this.plan(op);
    const result = await this.auth.actions(this.id, this.context, {
      operations: [...new Set([op, ...extra])],
      store_ids: [...stores],
      purpose: purpose(op),
    });
    if (
      result.operation_results.some(
        (r) => !r.allowed || r.restriction !== plan.replica?.restriction,
      )
    )
      fail('ACCESS_DENIED');
  }
  async current(operation = this.operation) {
    if (!operation) fail('ACCESS_DENIED');
    return this.permissions(pageCodes(operation));
  }
  async permissions(codes: readonly Operation[]) {
    const missing = [...new Set(codes)].filter(
      (code) => !this.flags.has(code) && interactive(this.id, code),
    );
    if (missing.length) {
      this.remote();
      const contextual = missing.filter(
        (code) => operations.get(code)?.scopeKind !== 'STORE' || this.context.view.kind === 'STORE',
      );
      if (contextual.length) {
        const result = await this.auth.actions(this.id, this.context, {
          operations: contextual,
          purpose: this.operation ? purpose(this.operation) : 'OPEN',
        });
        for (const item of result.operation_results) this.flags.set(item.operation, item.allowed);
      }
      for (const code of missing.filter((c) => !contextual.includes(c))) {
        try {
          await this.plan(code);
        } catch (e) {
          if (!(
            e instanceof Error &&
            'reason' in e &&
            ['ACCESS_DENIED', 'SCOPE_DENIED'].includes(String(e.reason))
          ))
            throw e;
          this.flags.set(code, false);
        }
      }
    }
    return (code: Operation) => this.flags.get(code) === true;
  }
  async candidates(
    tx: Models,
    ops: readonly Operation[],
    stores: string[],
    verified?: VerifiedMembers,
    limited?: readonly string[],
    grantId?: string,
  ): Promise<Person[]> {
    const operation = this.operation;
    if (!operation || grantId) fail('ACCESS_DENIED');
    if (!this.qualifications) {
      this.qualifications = new Qualifications(
        this.db,
        this.directory,
        { operator: { ...versioned(this.id), context: this.context, operation } },
        this.id.org_authz_version,
        operation.startsWith('handover.') || operation === 'action.transfer' ? 'OPEN' : 'NEW',
      );
    }
    return this.qualifications.candidates(tx, ops, stores, verified, limited);
  }
}
