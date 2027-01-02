import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../infra/prisma/prisma.service';
import { RuntimeV2, fail } from '../../infra/base-platform/runtime-v2';
import { requestContext } from '../../common/context/request-context';
import type { MemberDirectory } from '../members/member-directory';
import { Qualifications } from './qualifications-v2';

type Kind = 'AI' | 'NOTIFY';
type Dependencies = { runtime: RuntimeV2; directory: MemberDirectory; config: ConfigService };
const clients = new WeakMap<PrismaService, Dependencies>();
const active = new WeakMap<object, JobAccess>();
export function configureWorkerV2(
  db: PrismaService,
  runtime: RuntimeV2,
  directory: MemberDirectory,
  config: ConfigService,
) {
  if (config.get('IAM_SERVICE_ID') !== 'store-worker') fail('ACCESS_DENIED');
  clients.set(db, { runtime, directory, config });
}
export function isWorkerV2(db: PrismaService) {
  return clients.has(db);
}
export function jobAccess() {
  const ctx = requestContext.get();
  return ctx ? active.get(ctx) : undefined;
}
export async function beginJob(db: PrismaService, kind: Kind) {
  const deps = clients.get(db);
  if (!deps) return;
  const key = requestContext.get();
  if (!key || requestContext.hasSubject() || db.holdingLocks) fail('ACCESS_DENIED');
  active.delete(key);
  const purpose = deps.config.get<string>('IAM_' + kind + '_JOB_PURPOSE');
  if (!purpose || !/^[A-Z][A-Z0-9_]{0,31}$/.test(purpose)) fail('AUTH_STATE_UNAVAILABLE');
  const job = new JobAccess(db, deps, purpose, await db.directoryVersion(), kind);
  active.set(key, job);
  return job;
}

type Source = { aiActorMembershipId: string; aiRoleId: string; aiGrantId: string; storeId: string };
export class JobAccess {
  readonly qualified: Qualifications;
  private readonly decisions = new Map<string, Set<string>>();
  constructor(
    readonly db: PrismaService,
    private readonly deps: Dependencies,
    private readonly job_purpose: string,
    private readonly version: number,
    private readonly kind: Kind,
  ) {
    this.qualified = new Qualifications(
      db,
      deps.directory,
      { job_purpose },
      version,
      kind === 'AI' ? 'NEW' : 'OPEN',
    );
  }
  async checkVersion() {
    if ((await this.db.directoryVersion()) !== this.version) fail('VERSION_CONFLICT');
  }
  async authority(row: Source, required: string[], optional: string[]) {
    if (this.kind !== 'AI') fail('ACCESS_DENIED');
    await this.checkVersion();
    const operations = [...required, ...optional];
    const body = {
      job_purpose: this.job_purpose,
      membership_id: row.aiActorMembershipId,
      binding: { role_id: row.aiRoleId, grant_id: row.aiGrantId },
      operations,
      store_ids: [row.storeId],
      purpose: 'NEW' as const,
    };
    const key = JSON.stringify(body);
    const previous = this.decisions.get(key);
    if (previous) return previous;
    if (this.db.holdingLocks) fail('AUTH_STATE_UNAVAILABLE');
    const result = await this.deps.runtime.call(requestContext.requireTenant(), 'checkJob', body);
    if (result.org_authz_version !== this.version) fail('VERSION_CONFLICT');
    if (
      result.max_age_seconds !== 0 ||
      result.operation_results.length !== operations.length ||
      operations.some(
        (code) => !result.operation_results.some((item) => item.operation === code),
      ) ||
      result.allowed !== result.operation_results.every((r) => r.allowed)
    )
      fail('AUTH_STATE_UNAVAILABLE');
    const allowed = new Set(
      result.operation_results.filter((r) => r.allowed).map((r) => r.operation),
    );
    if (required.some((op) => !allowed.has(op))) fail('ACCESS_DENIED');
    this.decisions.set(key, allowed);
    return allowed;
  }
}
