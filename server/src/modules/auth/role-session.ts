import { memoScenes } from '../notifications/scenes';
import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';

import { z } from 'zod';
import { Models, PrismaService } from '../../infra/prisma/prisma.service';
import { storeWhere } from '../../infra/prisma/store-scope';
import { iamId } from '../../infra/base-platform/wire';
import { operations } from '../permissions/catalog';
import { changed, denied } from '../permissions/authorization-errors';
import { Subject } from '../permissions/store-access.service';
import { Authenticated, ExpiredAccessToken, unauthorized } from './iam.service';
import { asMember, ProfileService } from './profile.service';
import { requestContext } from '../../common/context/request-context';

export const sessionRef = (sid: string) => createHash('sha256').update(sid).digest('hex');
export type Expected = { ref: string; version: string };
type Binding = {
  tenant_id: string;
  client_id: string;
  sid: string;
  membership_id: string;
  sub: string;
};
const text = z.string().regex(/\S/);
const role = z
  .object({ id: iamId, name: text, kind: z.enum(['CUSTOM', 'ADMIN', 'PRESET']) })
  .strict();
const store = z
  .object({
    id: iamId,
    name: text,
    store_code: text,
    region_id: iamId,
    status: z.literal('ACTIVE'),
    lifecycle_stage: z.enum(['PREPARING', 'RAMP_UP', 'REGULAR']),
    loss_frequency_alert: z.boolean().optional(),
    subscription_scenes: z.array(
      z.enum(['FOOD_SAFETY_DISPATCH', 'VERIFY_PENDING', 'OVERDUE_ALERT']),
    ),
  })
  .strict();
export const profileSchema = z
  .object({
    account_id: iamId,
    tenant_id: iamId,
    membership_id: iamId,
    client_id: text,
    display_name: text,
    session_ref: z.string().regex(/^[a-f0-9]{64}$/),
    context_version: z.string().regex(/^[1-9]\d*$/),
    access: z.enum(['NONE', 'BASIC', 'AUTHORIZED']),
    roles: z.array(role),
    current_role_id: iamId.nullable(),
    grant_id: iamId.nullable(),
    tenant_scope: z.boolean(),
    region_ids: z.array(iamId),
    stores: z.array(store),
    permissions: z.array(text),
  })
  .strict()
  .refine((p) => {
    const current = p.roles.find((r) => r.id === p.current_role_id);
    const unique = (values: string[]) => new Set(values).size === values.length;
    if (
      !unique(p.roles.map((r) => r.id)) ||
      !unique(p.permissions) ||
      !unique(p.region_ids) ||
      !unique(p.stores.map((s) => s.id)) ||
      p.roles.length > 0 !== (p.access === 'AUTHORIZED')
    )
      return false;
    if (!p.current_role_id)
      return (
        !p.grant_id &&
        !p.tenant_scope &&
        !p.permissions.length &&
        !p.region_ids.length &&
        !p.stores.length
      );
    return !!current && (current.kind === 'ADMIN') === (p.grant_id === null);
  });
export type SessionProfile = z.infer<typeof profileSchema>;
type Choice = Awaited<ReturnType<ProfileService['access']>>['choices'][number];
function key(id: Binding) {
  return { tenantId: id.tenant_id, clientId: id.client_id, sessionRef: sessionRef(id.sid) };
}
function live(id: Authenticated) {
  const now = Date.now();
  if (id.absoluteExpiresAt * 1000 <= now) throw unauthorized('SESSION_REVOKED');
  if (id.exp * 1000 <= now) throw new ExpiredAccessToken();
}
function selection(choice?: Choice) {
  return { roleId: choice?.id ?? null, grantId: choice?.grantId ?? null };
}

@Injectable()
export class RoleSessions {
  constructor(
    private readonly db: PrismaService,
    private readonly profiles: ProfileService,
  ) {}

  load(id: Authenticated) {
    return this.resolve(id, { kind: 'read' }).then((result) => result.profile);
  }
  select(id: Authenticated, expected: Expected, roleId: string) {
    return this.resolve(id, { kind: 'select', expected, roleId }).then((result) => result.profile);
  }
  async productContext(id: Authenticated, expected: Expected) {
    const { profile } = await this.resolve(id, { kind: 'authorize', expected });
    if (profile.access === 'NONE') denied();
  }
  async subject(id: Authenticated, expected: Expected) {
    const { actor } = await this.resolve(id, { kind: 'authorize', expected });
    if (!actor) denied();
    return actor;
  }

  private resolve(
    id: Authenticated,
    request:
      | { kind: 'read' }
      | { kind: 'select'; expected: Expected; roleId: string }
      | { kind: 'authorize'; expected: Expected },
  ) {
    const binding = key(id);
    if (request.kind !== 'read' && request.expected.ref !== binding.sessionRef)
      changed('SESSION_CHANGED');
    return asMember(id, async () => {
      const member = await this.profiles.prepare(id);
      // Inserting a session takes a foreign-key KEY SHARE lock on its profile.
      // Serialize first inserts before that lock to avoid concurrent upgrades to
      // FOR UPDATE from two devices. The pre-read only chooses the lock mode.
      const creating =
        request.kind === 'read' &&
        !(await this.db.roleSession.findFirst({
          where: binding,
          select: { membershipId: true },
        }));
      return this.db.$transaction(async (tx) => {
        const control = await this.db.lockTenantAuthz(creating ? 'update' : 'share');
        const expiresAt = new Date(id.absoluteExpiresAt * 1000);
        // Only a successful INSERT is eligible for first-login auto selection.
        const first =
          creating &&
          (
            await tx.roleSession.createMany({
              data: {
                ...binding,
                membershipId: id.membership_id,
                expiresAt,
                authzVersion: control.version,
                adminVersion: member.adminVersion,
              },
              skipDuplicates: true,
            })
          ).count === 1;
        if (
          (await this.db.lockRoleSession(binding.clientId, binding.sessionRef)) !== id.membership_id
        )
          changed('SESSION_CHANGED');
        await this.db.lockProfiles([id.membership_id]);
        const row = await tx.roleSession.findFirstOrThrow({ where: binding });
        live(id);
        if (row.closedAt || row.expiresAt.getTime() !== expiresAt.getTime())
          changed('SESSION_CHANGED');
        const { choices, access, displayName } = await this.profiles.access(
          tx,
          member,
          id.client_type,
        );
        let current = choices.find((c) => c.id === row.roleId && c.grantId === row.grantId);
        const adminChanged =
          row.roleId !== null && row.grantId === null && row.adminVersion !== member.adminVersion;
        const outdated =
          row.authzVersion !== control.version || adminChanged || (row.roleId !== null && !current);
        let advance = false;
        if (request.kind === 'read') {
          if (first && choices.length === 1) current = choices[0];
          if (adminChanged) current = undefined;
          advance = outdated;
        } else {
          if (outdated || row.contextVersion.toString() !== request.expected.version) changed();
          if (request.kind === 'select') {
            current = choices.find((c) => c.id === request.roleId);
            if (!current) denied();
            advance = row.roleId !== current.id;
          }
        }
        if (first || advance) {
          const data = {
            ...selection(current),
            adminVersion: member.adminVersion,
            authzVersion: control.version,
            contextVersion: row.contextVersion + (advance ? 1n : 0n),
          };
          const updated = await tx.roleSession.updateMany({
            where: { ...binding, closedAt: null, contextVersion: row.contextVersion },
            data,
          });
          if (updated.count !== 1) changed();
          Object.assign(row, data);
        }
        const actor: Subject | undefined = current
          ? {
              ...binding,
              clientType: id.client_type,
              membershipId: member.membershipId,
              accountId: member.accountId,
              grantId: current.grantId,
              roleId: current.id,
              contextVersion: row.contextVersion,
              adminVersion: member.adminVersion,
              membershipVersion: member.membershipVersion,
              productAdmin: member.productAdmin,
            }
          : undefined;
        const view =
          actor && request.kind !== 'authorize'
            ? await this.view(tx, actor)
            : { tenant_scope: false, region_ids: [], stores: [], permissions: [] };
        return {
          actor,
          profile: {
            account_id: id.sub,
            tenant_id: id.tenant_id,
            membership_id: id.membership_id,
            client_id: id.client_id,
            session_ref: binding.sessionRef,
            context_version: row.contextVersion.toString(),
            display_name: displayName,
            roles: choices.map(({ id, name, kind }) => ({ id, name, kind })),
            current_role_id: row.roleId,
            grant_id: row.grantId,
            access,
            ...view,
          },
        };
      });
    });
  }

  private async view(tx: Models, actor: Subject) {
    const { roleId, grantId, tenantId, membershipId, clientType } = actor;
    const scopes = grantId
      ? await tx.grantScope.findMany({
          where: { grantId, purpose: 'USE' },
          include: { region: true },
        })
      : [];
    const tenantWide = !grantId || scopes.some((s) => s.kind === 'TENANT');
    const roots = scopes.flatMap((s) => (s.region?.status === 'ACTIVE' ? [s.region] : []));
    const plan = {
      tenantId,
      membershipId,
      roleId,
      tenantWide,
      structural: false,
      regionRoots: roots.map((r) => r.path),
      storeIds: scopes.flatMap((s) => (s.storeId ? [s.storeId] : [])),
    };
    const edges = await tx.rolePermission.findMany({
      where: { roleId },
      orderBy: { permissionCode: 'asc' },
    });
    const permissions = edges.flatMap(({ permissionCode }) => {
      const op = operations.get(permissionCode);
      if (
        !op ||
        op.qualification ||
        !op.clients.some((c) => c === clientType) ||
        (!op.configurable && grantId) ||
        (op.scopeKind === 'TENANT' && !tenantWide)
      )
        return [];
      return [permissionCode];
    });
    const stores = await tx.store.findMany({ where: storeWhere(plan), orderBy: { id: 'asc' } });
    const codes = new Set(edges.map((x) => x.permissionCode));
    const scenes =
      clientType === 'WECHAT_MINI' &&
      grantId &&
      codes.has('memo.create') &&
      (await tx.businessProfile.findFirst({
        where: { membershipId, accessStatus: 'ACTIVE', removedAt: null },
      }))
        ? await memoScenes(
            tx,
            membershipId,
            stores.map((s) => s.id),
            (op) => codes.has(op),
          )
        : undefined;
    const canReadAlerts =
      permissions.includes('loss.alert.read') && permissions.includes('memo.managed.read');
    const alerts = canReadAlerts
      ? await this.db.lossAlerts(
          stores.map((s) => s.id),
          new Date(),
        )
      : null;
    return {
      permissions,
      tenant_scope: tenantWide,
      region_ids: roots.map((r) => r.id).sort(),
      stores: stores.map((s) => ({
        id: s.id,
        name: s.name,
        store_code: s.storeCode,
        region_id: s.regionId,
        lifecycle_stage: s.lifecycleStage,
        status: s.status,
        ...(alerts?.has(s.id) ? { loss_frequency_alert: true } : {}),
        subscription_scenes: [...(scenes?.get(s.id) ?? [])].sort(),
      })),
    };
  }

  // Logout is terminal regardless of selected role. Switching requires the
  // original context and must not close a changed or unrelated session.
  async close(id: Binding, expected?: Expected, idempotent = true) {
    const binding = key(id);
    if (expected && expected.ref !== binding.sessionRef) changed('SESSION_CHANGED');
    return requestContext.runForTenant(
      binding.tenantId,
      () =>
        this.db.$transaction(async (tx) => {
          await this.db.lockTenantAuthz('share');
          if (
            (await this.db.lockRoleSession(binding.clientId, binding.sessionRef)) !==
            id.membership_id
          )
            changed('SESSION_CHANGED');
          await this.db.lockProfiles([id.membership_id]);
          const row = await tx.roleSession.findFirst({
            where: { ...binding, profile: { accountId: id.sub } },
          });
          if (!row || (row.closedAt && !idempotent)) changed('SESSION_CHANGED');
          if (!row.closedAt) {
            if (expected && expected.version !== row.contextVersion.toString()) changed();
            const update = await tx.roleSession.updateMany({
              where: { ...binding, closedAt: null, contextVersion: row.contextVersion },
              data: {
                closedAt: new Date(),
                contextVersion: { increment: 1 },
                roleId: null,
                grantId: null,
              },
            });
            if (update.count !== 1) changed();
          }
          return { closed: true };
        }),
      { membershipId: id.membership_id, accountId: id.sub },
    );
  }
}
