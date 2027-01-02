import { lossAlertsSql } from '../../infra/prisma/loss-alerts';
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, PrismaClient } from '@prisma/client';
import { requestContext } from '../../common/context/request-context';
import { V2Response, meV2 } from '../../infra/base-platform/platform-v2';
import { fail } from '../../infra/base-platform/runtime-v2';
import type { V2Identity } from './iam.service';
import { sessionRef, Expected } from './role-session';
import type { Membership } from '../members/member-directory';

type Profile = V2Response<'getProfile'>;
export type Selection = V2Response<'validateContext'>['binding'];
export type View = Extract<Profile, { access: 'READY' }>['view'];
type Binding = Pick<V2Identity, 'sub' | 'tenant_id' | 'membership_id' | 'client_id' | 'sid'>;
type Row = {
  role_id: string | null;
  grant_id: string | null;
  view_kind: View['kind'] | null;
  node_id: string | null;
  context_version: bigint;
  org_authz_version: bigint;
  authz_version: bigint;
  basic: boolean;
  closed_at: Date | null;
  membership_id: string;
  account_id: string;
  access_status: string;
  last_membership_version: bigint;
};
export type Switch = { key: string; digest: string; expected: Expected };
function key(id: Binding) {
  return Prisma.sql`s.tenant_id=${id.tenant_id} AND s.client_id=${id.client_id} AND s.session_ref=${sessionRef(id.sid)}`;
}

export function live(id: V2Identity) {
  if (Date.now() >= id.deadline * 1000) fail('SESSION_REVOKED');
}

@Injectable()
export class V2SessionStore implements OnModuleDestroy {
  private readonly db: PrismaClient;
  constructor(config: ConfigService) {
    this.db = new PrismaClient({ datasourceUrl: config.getOrThrow('DATABASE_URL') });
  }
  async replicaVersion(tenant: string) {
    const [row] = await this.db.$queryRaw<
      { org_authz_version: bigint }[]
    >`SELECT org_authz_version FROM org_replica_versions WHERE tenant_id=${tenant}`;
    return row?.org_authz_version;
  }
  async alerts(
    id: V2Identity,
    expected: Expected,
    ids: string[],
    scopes: { stores: Prisma.Sql; restriction: 'SELF' | 'NONE' }[],
  ) {
    const owner = scopes.some((s) => s.restriction === 'SELF')
      ? Prisma.sql`AND m.creator_membership_id=${id.membership_id}::uuid`
      : Prisma.empty;
    const visibility = Prisma.sql`${Prisma.join(
      scopes.map((s) => Prisma.sql`AND m.store_id IN (${s.stores})`),
      ' ',
    )} ${owner}`;
    const rows = await this.db.$queryRaw<{ store_id: string }[]>(
      lossAlertsSql(id.tenant_id, ids, new Date(), undefined, visibility),
    );
    if ((await this.replicaVersion(id.tenant_id)) !== BigInt(id.org_authz_version))
      fail('AUTH_STATE_UNAVAILABLE');
    await this.read(id, expected);
    const hits = new Set(rows.map((r) => r.store_id));
    return { alert_store_ids: ids.filter((key) => hits.has(key)) };
  }
  async replicaIds(tenant: string) {
    const rows = await this.db.$queryRaw<
      { store_id: string }[]
    >`SELECT store_id FROM stores WHERE tenant_id=${tenant} ORDER BY store_id`;
    return rows.map((row) => row.store_id);
  }
  async onModuleDestroy() {
    await this.db.$disconnect();
  }

  // 不依赖旧本地目录种子，身份由 C04 与当前 JWT 共同确认。
  async prepare(id: V2Identity, member: Membership, invite: string | null, only?: Selection) {
    const t = id.tenant_id,
      m = id.membership_id,
      a = id.sub;
    await this.db.$transaction(async (tx) => {
      await tx.$executeRaw`INSERT INTO tenant_authz(tenant_id) VALUES (${t}) ON CONFLICT DO NOTHING`;
      await tx.$executeRaw`INSERT INTO business_profiles(tenant_id,membership_id,account_id,name_snapshot,access_status,last_membership_version)
      VALUES (${t},${m}::uuid,${a}::uuid,${member.displayName},'ACTIVE',${member.membershipVersion})
      ON CONFLICT (tenant_id,membership_id) DO NOTHING`;
      if (invite) {
        await tx.$executeRaw`INSERT INTO invitation_receipts(tenant_id,membership_id,account_id,invitation_id)
        VALUES (${t},${m}::uuid,${a}::uuid,${invite}::uuid) ON CONFLICT DO NOTHING`;
        const [binding] = await tx.$queryRaw<
          { valid: boolean }[]
        >`SELECT membership_id=${m}::uuid AND account_id=${a}::uuid AS valid
          FROM invitation_receipts WHERE tenant_id=${t} AND invitation_id=${invite}::uuid`;
        if (!binding?.valid) fail('AUTH_STATE_UNAVAILABLE');
      }
      await tx.$executeRaw`INSERT INTO role_sessions(tenant_id,client_id,session_ref,membership_id,role_id,grant_id,
           authz_version,org_authz_version,expires_at)
      VALUES (${t},${id.client_id},${sessionRef(id.sid)},${m}::uuid,${only?.role_id ?? null}::uuid,${only?.grant_id ?? null}::uuid,
        ${id.authz_version},${id.org_authz_version},${new Date(id.absoluteExpiresAt * 1000)})
      ON CONFLICT DO NOTHING`;
      const row = await this.read(id, undefined, tx);
      if (row.last_membership_version < member.membershipVersion)
        await tx.$executeRaw`UPDATE business_profiles SET last_membership_version=${member.membershipVersion}
        WHERE tenant_id=${t} AND membership_id=${m}::uuid AND last_membership_version<${member.membershipVersion}`;
      await tx.$executeRaw`UPDATE role_sessions s SET expires_at=${new Date(id.absoluteExpiresAt * 1000)},org_authz_version=${id.org_authz_version}
      WHERE ${key(id)} AND org_authz_version<=${id.org_authz_version}
        AND (expires_at<>${new Date(id.absoluteExpiresAt * 1000)} OR org_authz_version<>${id.org_authz_version})`;
    });
  }
  async read(id: V2Identity, expected?: Expected, tx?: Prisma.TransactionClient) {
    live(id);
    const [row] = await (tx ?? this.db).$queryRaw<Row[]>`
      SELECT s.role_id,s.grant_id,s.view_kind,s.node_id,s.context_version,s.authz_version,s.org_authz_version,s.closed_at,
        EXISTS(SELECT 1 FROM invitation_receipts i WHERE i.tenant_id=s.tenant_id AND i.membership_id=s.membership_id
          AND i.account_id=p.account_id AND i.revoked_at IS NULL) AS basic,
        s.membership_id,p.account_id,p.access_status,p.last_membership_version
      FROM role_sessions s JOIN business_profiles p USING(tenant_id,membership_id)
      WHERE ${key(id)} AND s.expires_at>now() AND p.removed_at IS NULL ${tx ? Prisma.sql`FOR UPDATE OF s FOR NO KEY UPDATE OF p` : Prisma.empty}`;
    if (
      !row ||
      row.closed_at ||
      row.account_id !== id.sub ||
      row.membership_id !== id.membership_id
    )
      fail('SESSION_REVOKED');
    if (row.authz_version !== BigInt(id.authz_version)) fail('REAUTH_REQUIRED');
    if (row.org_authz_version > BigInt(id.org_authz_version)) fail('VERSION_CONFLICT');
    if (row.access_status === 'DISABLED') fail('ACCESS_DENIED');
    if (row.last_membership_version > BigInt(id.membership_version)) fail('SESSION_REVOKED');
    if (
      expected &&
      (expected.ref !== sessionRef(id.sid) || expected.version !== String(row.context_version))
    )
      fail('ROLE_CONTEXT_CHANGED');
    return row;
  }
  async receipt(id: V2Identity, command: Switch, tx: Prisma.TransactionClient = this.db) {
    const [row] = await tx.$queryRaw<{ digest: string; receipt: unknown }[]>`
    SELECT digest,receipt FROM context_receipts WHERE tenant_id=${id.tenant_id} AND client_id=${id.client_id}
      AND session_ref=${sessionRef(id.sid)} AND idempotency_key=${command.key}::uuid AND expires_at>now()`;
    if (!row) return;
    if (row.digest !== command.digest) fail('REQUEST_CONFLICT');
    return meV2.getProfile.response.parse(row.receipt);
  }
  async write(
    id: V2Identity,
    command: Switch,
    profile: Extract<Profile, { access: 'SELECT_VIEW' | 'READY' }>,
  ) {
    return this.db.$transaction(async (tx) => {
      const before = await this.read(id, undefined, tx);
      const replay = await this.receipt(id, command, tx);
      if (replay) return replay;
      if (String(before.context_version) !== command.expected.version) fail('ROLE_CONTEXT_CHANGED');
      const view = profile.access === 'READY' ? profile.view : undefined;
      const node = view && view.kind !== 'TENANT' ? view.id : null;
      const ref = sessionRef(id.sid);
      const count = await tx.$executeRaw`
       UPDATE role_sessions s SET role_id=${profile.selection.role_id}::uuid,grant_id=${profile.selection.grant_id}::uuid,
         view_kind=${view?.kind ?? null},node_id=${node}::uuid,context_version=${BigInt(profile.context_version)},
         last_idempotency_key=${command.key}::uuid,last_idempotency_digest=${command.digest},
         org_authz_version=${id.org_authz_version}
       WHERE ${key(id)} AND s.org_authz_version<=${id.org_authz_version}`;
      if (!count) fail('VERSION_CONFLICT');
      await tx.$executeRaw`DELETE FROM context_receipts WHERE tenant_id=${id.tenant_id} AND client_id=${id.client_id}
       AND session_ref=${ref} AND expires_at<=now()`;
      await tx.$executeRaw`INSERT INTO context_receipts(tenant_id,client_id,session_ref,idempotency_key,digest,receipt)
       VALUES (${id.tenant_id},${id.client_id},${ref},${command.key}::uuid,${command.digest},${JSON.stringify(profile)}::jsonb)`;
      const audit = {
        before: {
          role_id: before.role_id,
          grant_id: before.grant_id,
          view_kind: before.view_kind,
          node_id: before.node_id,
          version: String(before.context_version),
        },
        after: { ...profile.selection, view, version: profile.context_version },
        authz_version: id.authz_version,
        org_authz_version: id.org_authz_version,
        product: id.aud[0],
      };
      await tx.$executeRaw`INSERT INTO system_audit_logs(id,tenant_id,operator_membership_id,operator_account_id,
       operator_name_snapshot,action,resource_type,resource_id,request_id,context_version,metadata)
       VALUES (gen_random_uuid(),${id.tenant_id},${id.membership_id}::uuid,${id.sub}::uuid,${profile.display_name},
       'CONTEXT_CHANGED','ROLE_SESSION',${ref},${requestContext.getRequestId() ?? null},${BigInt(profile.context_version)},${JSON.stringify(audit)}::jsonb)`;
      live(id);
      return profile;
    });
  }
  async close(id: Binding, expected?: Expected, idempotent = true) {
    if (expected && expected.ref !== sessionRef(id.sid)) fail('ROLE_CONTEXT_CHANGED');
    const closed = await this.db
      .$executeRaw`UPDATE role_sessions s SET closed_at=now(),role_id=NULL,grant_id=NULL,
       view_kind=NULL,node_id=NULL,context_version=context_version+1 WHERE ${key(id)}
       AND membership_id=${id.membership_id}::uuid AND closed_at IS NULL
       AND EXISTS (SELECT 1 FROM business_profiles p WHERE p.tenant_id=s.tenant_id
         AND p.membership_id=s.membership_id AND p.account_id=${id.sub}::uuid)
       ${expected ? Prisma.sql`AND context_version=${BigInt(expected.version)}` : Prisma.empty}`;
    if (!closed) {
      if (!idempotent) fail('ROLE_CONTEXT_CHANGED');
      const [replay] = await this.db.$queryRaw<{ closed: boolean }[]>`
        SELECT true AS closed FROM role_sessions s JOIN business_profiles p USING(tenant_id,membership_id)
        WHERE ${key(id)} AND s.membership_id=${id.membership_id}::uuid AND p.account_id=${id.sub}::uuid
          AND s.closed_at IS NOT NULL ${expected ? Prisma.sql`AND s.context_version=${BigInt(expected.version) + 1n}` : Prisma.empty}`;
      if (!replay) fail('ROLE_CONTEXT_CHANGED');
    }
    return { closed: true };
  }
}
