import { PrismaService } from '../../infra/prisma/prisma.service';
import { BusinessAccess } from '../permissions/business-v2';
import type { Subject } from '../permissions/store-access.service';
import { createHash, randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { requestContext } from '../../common/context/request-context';
import { RedisService } from '../../infra/redis/redis.service';
import { RuntimeV2, RuntimeFailure, fail } from '../../infra/base-platform/runtime-v2';
import { V2Request, V2Response } from '../../infra/base-platform/platform-v2';
import { MemberDirectory } from '../members/member-directory';
import { current, V2AuthorizationService, versioned } from '../permissions/authorization-v2';
import { V2Identity } from './iam.service';
import { Expected, sessionRef } from './role-session';
import { View, V2SessionStore } from './v2-session-store';

type Row = Awaited<ReturnType<V2SessionStore['read']>>;
type Profile = V2Response<'getProfile'>;
const digest = (body: unknown) => createHash('sha256').update(JSON.stringify(body)).digest('hex');
function viewOf(row: Row): View | undefined {
  if (!row.view_kind) return;
  if (row.view_kind === 'TENANT') return { kind: 'TENANT' };
  if (!row.node_id) fail('AUTH_STATE_UNAVAILABLE');
  return { kind: row.view_kind, id: row.node_id };
}
function base(id: V2Identity, version: bigint, display_name: string) {
  return {
    account_id: id.sub,
    tenant_id: id.tenant_id,
    membership_id: id.membership_id,
    client_id: id.client_id,
    display_name,
    session_ref: sessionRef(id.sid),
    context_version: String(version),
  };
}
function context(row: Row) {
  const view = viewOf(row);
  if (!row.role_id || !row.grant_id || !view) fail('ACCESS_DENIED');
  return {
    role_id: row.role_id,
    grant_id: row.grant_id,
    view,
    context_version: String(row.context_version),
  };
}
@Injectable()
export class V2ProfileService {
  constructor(
    private readonly directory: MemberDirectory,
    private readonly db: PrismaService,
  ) {}
  async observe(member: import('../members/member-directory').Membership) {
    const tenantId = requestContext.requireTenant();
    const { membershipId, accountId } = member;
    const removed = member.membershipStatus === 'REMOVED';
    await this.db.$transaction(async (tx) => {
      await this.db.lockTenantAuthz(removed ? 'update' : 'share');
      if (removed) await this.db.closeMembership(membershipId);
      await this.db.lockProfiles([membershipId]);
      const old = await tx.businessProfile.findFirstOrThrow({ where: { membershipId, accountId } });
      if (
        old.lastMembershipVersion > member.membershipVersion ||
        old.lastAdminVersion > member.adminVersion
      )
        fail('AUTH_STATE_UNAVAILABLE');
      const first = removed && !old.removedAt;
      await tx.businessProfile.updateMany({
        where: { membershipId, accountId },
        data: {
          lastMembershipVersion: member.membershipVersion,
          lastAdminVersion: member.adminVersion,
          ...(first && { removedAt: new Date(), accessStatus: 'DISABLED' }),
        },
      });
      if (first) {
        await tx.invitationReceipt.updateMany({
          where: { membershipId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        await tx.systemAuditLog.create({
          data: {
            tenantId,
            action: 'MEMBERSHIP_REMOVED',
            resourceType: 'MEMBERSHIP',
            resourceId: membershipId,
            targetMembershipId: membershipId,
            requestId: requestContext.getRequestId(),
            metadata: {
              membership_version: String(member.membershipVersion),
              before: old.accessStatus,
              after: 'DISABLED',
            },
          },
        });
      }
    });
  }
  async member(id: V2Identity) {
    const member = await this.directory.one(id.membership_id, id.sub);
    if (
      member.membershipStatus !== 'ACTIVE' ||
      member.accountStatus !== 'ACTIVE' ||
      member.membershipVersion !== BigInt(id.membership_version)
    )
      fail('SESSION_REVOKED');
    return member;
  }
  async invitation() {
    const invite = await this.directory.invitation();
    if (invite !== null && typeof invite !== 'string') fail('SESSION_REVOKED');
    return invite;
  }
}

@Injectable()
export class V2RoleSessions {
  constructor(
    private readonly store: V2SessionStore,
    private readonly profiles: V2ProfileService,
    private readonly iam: RuntimeV2,
    private readonly auth: V2AuthorizationService,
    private readonly redis: RedisService,
    private readonly directory: MemberDirectory,
    private readonly db: PrismaService,
  ) {}
  async productContext(id: V2Identity, expected: Expected) {
    await this.store.read(id, expected);
  }
  async subject(id: V2Identity, expected: Expected): Promise<Subject> {
    const row = await this.store.read(id, expected);
    const selection = context(row);
    await this.validate(id, {
      role_id: selection.role_id,
      grant_id: selection.grant_id,
      view: selection.view,
    });
    await this.store.read(id, expected);
    return {
      tenantId: id.tenant_id,
      accountId: id.sub,
      membershipId: id.membership_id,
      clientId: id.client_id,
      clientType: id.client_type,
      sessionRef: expected.ref,
      roleId: selection.role_id,
      grantId: selection.grant_id,
      contextVersion: row.context_version,
      productAdmin: false,
      adminVersion: 0n,
      membershipVersion: BigInt(id.membership_version),
      platform: new BusinessAccess(id, selection, this.db, this.auth, this.directory),
    };
  }
  private async validate(id: V2Identity, selection: V2Request<'switchContext'>) {
    const result = await this.iam.call(id.tenant_id, 'validateContext', {
      ...versioned(id),
      ...selection,
    });
    current(id, result);
    if (
      result.binding.role_id !== selection.role_id ||
      (selection.grant_id && result.binding.grant_id !== selection.grant_id)
    )
      fail('AUTH_STATE_UNAVAILABLE');
    return result;
  }
  load(id: V2Identity, actions?: string[]): Promise<Profile> {
    return requestContext.runForTenant(
      id.tenant_id,
      async () => {
        const member = await this.profiles.member(id);
        const invite = await this.profiles.invitation();
        const roles = await this.iam.call(id.tenant_id, 'roleChoices', {
          subject: versioned(id).subject,
          limit: 2,
        });
        current(id, roles);
        const only = roles.items.length === 1 && !roles.next_cursor ? roles.items[0] : undefined;
        await this.store.prepare(id, member, invite, only);
        const row = await this.store.read(id);
        const common = base(id, row.context_version, member.displayName);
        if (!row.role_id || !row.grant_id) {
          return {
            ...common,
            access: roles.items.length ? 'SELECT_ROLE' : row.basic ? 'BASIC' : 'NONE',
          } as const;
        }
        const selection = { role_id: row.role_id, grant_id: row.grant_id };
        const view = viewOf(row);
        const checked = await this.validate(id, { ...selection, ...(view && { view }) });
        const expected = { ref: common.session_ref, version: common.context_version };
        const buttons =
          view && actions
            ? await this.auth.actions(id, context(row), { operations: actions })
            : undefined;
        await this.store.read(id, expected);
        if (!view) return { ...common, access: 'SELECT_VIEW', selection } as const;
        return {
          ...common,
          access: 'READY',
          selection,
          view,
          view_name: checked.view_name,
          ...(buttons && { available_actions: buttons.available_actions }),
        } as const;
      },
      { accountId: id.sub, membershipId: id.membership_id },
    );
  }

  async switch(id: V2Identity, expected: Expected, key: string, input: V2Request<'switchContext'>) {
    if (expected.ref !== sessionRef(id.sid)) fail('ROLE_CONTEXT_CHANGED');
    const command = { key, expected, digest: digest([expected.version, input]) };
    const row = await this.store.read(id);
    const replay = await this.store.receipt(id, command);
    if (replay) return replay;
    if (String(row.context_version) !== expected.version) fail('ROLE_CONTEXT_CHANGED');
    const member = await this.profiles.member(id);
    let view = input.view ?? viewOf(row);
    let checked;
    try {
      checked = await this.validate(id, { ...input, ...(view && { view }) });
    } catch (error) {
      if (
        input.view ||
        !view ||
        !(error instanceof RuntimeFailure) ||
        !['ACCESS_DENIED', 'SCOPE_DENIED', 'NOT_FOUND'].includes(error.reason)
      )
        throw error;
      // 仅在未显式指定视角且旧节点不再适用时清空，角色本身仍须独立核验。
      view = undefined;
      checked = await this.validate(id, input);
    }
    const selection = checked.binding;
    const changed =
      selection.role_id !== row.role_id ||
      selection.grant_id !== row.grant_id ||
      JSON.stringify(view) !== JSON.stringify(viewOf(row));
    const common = base(id, row.context_version + (changed ? 1n : 0n), member.displayName);
    const profile: Profile = view
      ? { ...common, access: 'READY', selection, view, view_name: checked.view_name }
      : { ...common, access: 'SELECT_VIEW', selection };
    return this.store.write(id, command, profile);
  }

  // IAM 的节点、角色请求不包含业务 context_version，外层游标需额外绑定本次视角。
  async page(
    id: V2Identity,
    expected: Expected,
    input: V2Request<'getNodes'> | V2Request<'getChoices'>,
  ) {
    await this.store.read(id, expected);
    const { cursor, ...filters } = input;
    const prefix =
      'iam:v2:cursor:' +
      digest([
        id.tenant_id,
        id.client_id,
        id.membership_id,
        expected.ref,
        expected.version,
        id.authz_version,
        id.org_authz_version,
        filters,
      ]) +
      ':';
    const inner = cursor ? await this.redis.get(prefix + digest(cursor)) : undefined;
    if (cursor && !inner) fail('CURSOR_STALE');
    const next = inner ? { cursor: inner } : {};
    const page =
      'role_id' in filters
        ? await this.iam.call(id.tenant_id, 'searchNodes', {
            ...versioned(id),
            ...filters,
            ...next,
          })
        : await this.iam.call(id.tenant_id, 'roleChoices', {
            subject: versioned(id).subject,
            ...filters,
            ...next,
          });
    current(id, page);
    if (page.next_cursor) {
      const token = randomUUID();
      await this.redis.set(prefix + digest(token), page.next_cursor, 300);
      page.next_cursor = token;
    }
    await this.store.read(id, expected);
    return page;
  }
  async alerts(
    id: V2Identity,
    expected: Expected,
    ids: string[],
    purpose: V2Request<'resolveScope'>['purpose'],
  ) {
    if (id.client_type !== 'WECHAT_MINI') fail('ACCESS_DENIED');
    const selection = context(await this.store.read(id, expected));
    const scopes = await Promise.all(
      ['loss.alert.read', 'memo.managed.read'].map((op) =>
        this.auth.scope(id, selection, op, purpose),
      ),
    );
    return this.store.alerts(id, expected, ids, scopes);
  }
  async actions(id: V2Identity, expected: Expected, input: V2Request<'checkMyActions'>) {
    const row = await this.store.read(id, expected);
    const result = await this.auth.actions(id, context(row), input);
    await this.store.read(id, expected);
    return result;
  }
  close(...args: Parameters<V2SessionStore['close']>) {
    return this.store.close(...args);
  }
}
