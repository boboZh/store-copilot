import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { MemberDirectory } from '../src/modules/members/member-directory';
import { RoleSessions } from '../src/modules/auth/role-session';
import { ProfileService } from '../src/modules/auth/profile.service';
import { raw } from './rbac-fixture';
import { fixture as identity } from './profile-fixture';
import { managementApp, managementTenant } from './management-fixture';

let http: Awaited<ReturnType<typeof managementApp>>;
beforeAll(async () => {
  http = await managementApp();
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await http?.app.close();
});
const key = () => ({ 'idempotency-key': randomUUID() });
const match = { 'if-match': '"1"' };
const region = (region_id: string) => ({ kind: 'REGION', region_id });
const store = (store_id: string) => ({ kind: 'STORE', store_id });
async function setup() {
  const f = await managementTenant([
    'member.read',
    'grant.read',
    'grant.create',
    'grant.update',
    'grant.revoke',
  ]);
  const { tenantId, west, east, selected, delegate } = f;
  const { id, member } = identity();
  const directory = http.app.get(MemberDirectory);
  const verify = jest.spyOn(directory, 'verify').mockImplementation(async (t, ids) => {
    expect(t).toBe(tenantId);
    return Promise.all(
      ids.map(async (membershipId) => {
        if (membershipId === member.membershipId) return { ...member };
        const row = await raw.businessProfile.findFirstOrThrow({
          where: { tenantId, membershipId },
        });
        return { ...member, membershipId, accountId: row.accountId };
      }),
    );
  });
  jest.spyOn(directory, 'invitation').mockResolvedValue(null);
  const manager = await raw.roleDefinition.findFirstOrThrow({
    where: { tenantId, builtinCode: 'MANAGER' },
  });
  const a = randomUUID(),
    b = randomUUID();
  for (const [id, regionId] of [
    [a, west],
    [b, east],
  ])
    await raw.store.create({
      data: { tenantId, id, regionId, storeCode: id, name: '同名店', lifecycleStage: 'REGULAR' },
    });
  await raw.delegatedRole.create({
    data: { tenantId, sourceRoleId: selected, targetRoleId: manager.id, kind: 'ASSIGN' },
  });
  await raw.grantScope.create({
    data: {
      tenantId,
      grantId: delegate.grantId!,
      purpose: 'ASSIGN',
      kind: 'REGION',
      regionId: west,
    },
  });
  const body = {
    membership_id: member.membershipId,
    role_id: manager.id,
    use_scopes: [region(west)],
  };
  return {
    ...f,
    a,
    b,
    body,
    member,
    verify,
    directory,
    login: {
      ...id,
      tenant_id: tenantId,
      client_type: 'WECHAT_MINI' as const,
      client_id: 'cli_00000000000040008000000000000002',
    },
  };
}

it('audits attempted role and member at both denial stages without creating a profile', async () => {
  const { tenantId, delegate, admin, body, east, selected } = await setup();
  const denied = { ...body, membership_id: admin.membershipId, use_scopes: [region(east)] };
  expect((await http.call(delegate, 'POST', '/grants', denied, key())).statusCode).toBe(403);
  await raw.rolePermission.deleteMany({
    where: { tenantId, roleId: selected, permissionCode: 'grant.create' },
  });
  expect((await http.call(delegate, 'POST', '/grants', body, key())).statusCode).toBe(403);
  expect(
    (await http.call(delegate, 'POST', '/grants', { ...body, membership_id: 'invalid' }, key()))
      .statusCode,
  ).toBe(403);
  const entries = await raw.systemAuditLog.findMany({
    where: { tenantId, action: 'grant.create' },
  });
  expect(entries).toHaveLength(3);
  for (const entry of entries) {
    expect(entry.resourceId).toBe(body.role_id);
    expect(entry.metadata).toMatchObject({ result: 'DENIED' });
  }
  expect(entries).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        targetMembershipId: admin.membershipId,
        metadata: expect.objectContaining({ requested_membership_id: admin.membershipId }),
      }),
      expect.objectContaining({
        targetMembershipId: null,
        metadata: expect.objectContaining({ requested_membership_id: body.membership_id }),
      }),
      expect.objectContaining({
        targetMembershipId: null,
        metadata: { result: 'DENIED', reason: 'PERMISSION_DENIED' },
      }),
    ]),
  );
  expect(
    await raw.businessProfile.count({ where: { tenantId, membershipId: body.membership_id } }),
  ).toBe(0);
});

it('preauthorizes before first login, deduplicates concurrent grants and replays only live results', async () => {
  const { admin, body, login, tenantId, refresh, a } = await setup();
  const grant = (headers: Record<string, string>) =>
    http.call(admin, 'POST', '/grants', body, headers);
  const headers = [key(), key()];
  const attempts = await Promise.all(headers.map(grant));
  expect(attempts.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  const index = attempts.findIndex((r) => r.statusCode === 200);
  const saved = attempts[index].json().data;
  expect(saved).toMatchObject({ ...body, revision: '1', assign_scopes: [] });
  await refresh(admin);
  expect((await grant(headers[index])).json().data).toEqual(saved);
  expect((await grant(headers[1 - index])).statusCode).toBe(409);
  expect(
    await raw.memberGrant.count({
      where: { tenantId, membershipId: login.membership_id, status: 'ACTIVE' },
    }),
  ).toBe(1);
  const session = http.app.get(RoleSessions);
  const profile = await session.load(login);
  expect(profile).toMatchObject({ access: 'AUTHORIZED', grant_id: saved.id, stores: [{ id: a }] });
  expect(
    (await http.call(admin, 'DELETE', '/grants/' + saved.id, undefined, match)).statusCode,
  ).toBe(200);
  expect(await raw.grantScope.count({ where: { tenantId, grantId: saved.id } })).toBe(0);
  expect(await session.load(login)).toMatchObject({
    current_role_id: null,
    grant_id: null,
    stores: [],
  });
  await refresh(admin);
  expect((await grant(headers[index])).statusCode).toBe(404);
  const audit = await raw.systemAuditLog.findFirstOrThrow({
    where: { tenantId, action: 'grant.revoke' },
  });
  expect(audit.metadata).toMatchObject({
    before: { scopes: [{ purpose: 'USE', kind: 'REGION' }] },
    after: { scopes: [], status: 'REVOKED' },
  });
});
it('enforces both boundaries on the full old and new footprint even after a filtered read', async () => {
  const { tenantId, west, delegate, body, a, b, member, refresh } = await setup();
  const created = await http.call(delegate, 'POST', '/grants', body, key());
  expect(created.statusCode).toBe(200);
  const id = created.json().data.id;
  await refresh(delegate);
  const url = '/grants/' + id;
  expect(
    (await http.call(delegate, 'PUT', url, { use_scopes: [store(b)] }, match)).statusCode,
  ).toBe(403);
  expect(
    (await http.call(delegate, 'PUT', url, { use_scopes: [store(a)] }, match)).json().data,
  ).toMatchObject({ revision: '2', use_scopes: [store(a)] });
  await refresh(delegate);
  expect(
    (await http.call(delegate, 'PUT', url, { use_scopes: [region(west)] }, match)).statusCode,
  ).toBe(409);
  const full = (
    await http.call(delegate, 'GET', '/grants?membership_id=' + member.membershipId)
  ).json().data;
  expect(full).toMatchObject({
    assignable_role_ids: [body.role_id],
    assign_scopes: [region(west)],
    items: [{ id, use_scopes: [store(a)], allowed_operations: ['grant.update', 'grant.revoke'] }],
  });
  await raw.grantScope.create({
    data: { tenantId, grantId: id, purpose: 'USE', kind: 'STORE', storeId: b },
  });
  await raw.grantScope.deleteMany({
    where: { tenantId, grantId: delegate.grantId!, regionId: { not: west } },
  });
  const list = await http.call(delegate, 'GET', '/grants?membership_id=' + member.membershipId);
  expect(list.json().data.items).toEqual([
    expect.objectContaining({ id, use_scopes: [store(a)], allowed_operations: [] }),
  ]);
  expect(
    (await http.call(delegate, 'PUT', url, { use_scopes: [store(a)] }, { 'if-match': '"2"' }))
      .statusCode,
  ).toBe(403);
  expect(
    (await http.call(delegate, 'DELETE', url, undefined, { 'if-match': '"2"' })).statusCode,
  ).toBe(403);
  expect(await raw.grantScope.count({ where: { tenantId, grantId: id } })).toBe(2);
});
it('keeps ASSIGN inside USE, preserves omitted boundaries and blocks redelegation and self expansion', async () => {
  const { admin, delegate, body, a, b, verify, refresh, tenantId } = await setup();
  for (const extra of [
    { assign_scopes: [] },
    { membership_id: delegate.membershipId },
    { role_id: admin.roleId },
    { use_scopes: [store(b)] },
  ])
    expect(
      (await http.call(delegate, 'POST', '/grants', { ...body, ...extra }, key())).statusCode,
    ).toBe(403);
  expect(verify).not.toHaveBeenCalled();
  expect(
    (await http.call(admin, 'POST', '/grants', { ...body, assign_scopes: [store(b)] }, key()))
      .statusCode,
  ).toBe(403);
  const created = (
    await http.call(admin, 'POST', '/grants', { ...body, assign_scopes: [store(a)] }, key())
  ).json().data;
  await refresh(admin);
  await refresh(delegate);
  const url = '/grants/' + created.id;
  const input = { use_scopes: [store(a)] };
  expect((await http.call(delegate, 'PUT', url, input, match)).statusCode).toBe(403);
  expect((await http.call(admin, 'PUT', url, input, match)).json().data.assign_scopes).toEqual([
    store(a),
  ]);
  expect(await raw.grantScope.count({ where: { tenantId, grantId: created.id } })).toBe(2);
});
it('rejects stale candidates including directory account mismatches and confirmed removal', async () => {
  const { tenantId, admin, body, member, directory, refresh } = await setup();
  const search = new MemberDirectory(
    new ConfigService({
      NODE_ENV: 'test',
      BASE_PLATFORM_MODE: 'mock',
      IAM_MEMBER_FIXTURES: JSON.stringify(
        [member, { ...member, membershipId: randomUUID() }].map((m) => ({
          tenant_id: tenantId,
          membership_id: m.membershipId,
          account_id: m.accountId,
          display_name: m.displayName,
          member_status: 'ACTIVE',
        })),
      ),
    }),
  );
  jest.spyOn(directory, 'search').mockImplementation(search.search.bind(search));
  const page = (await http.call(admin, 'GET', '/members?limit=1')).json().data;
  expect(page.items).toEqual([{ membership_id: member.membershipId, name: member.displayName }]);
  await refresh(admin);
  expect(
    (await http.call(admin, 'GET', '/members?limit=1&cursor=' + page.next_cursor)).statusCode,
  ).toBe(400);
  const grant = () => http.call(admin, 'POST', '/grants', body, key());
  const original = member.accountId;
  member.accountId = randomUUID();
  expect((await grant()).statusCode).toBe(503);
  member.accountId = original;
  member.membershipStatus = 'DISABLED';
  expect((await grant()).statusCode).toBe(403);
  member.membershipStatus = 'REMOVED';
  expect((await grant()).statusCode).toBe(403);
  expect(
    await raw.memberGrant.count({ where: { tenantId, membershipId: member.membershipId } }),
  ).toBe(0);
  expect(
    (
      await raw.businessProfile.findFirstOrThrow({
        where: { tenantId, membershipId: member.membershipId },
      })
    ).removedAt,
  ).not.toBeNull();
});
it('allows two managers in one store, one person in two roles, filtered pagination and independent revocation', async () => {
  const { tenantId, admin, body, a, member, refresh, verify } = await setup();
  const ids = [member.membershipId, randomUUID()];
  for (const membership_id of ids) {
    member.membershipId = membership_id;
    member.accountId = randomUUID();
    const result = await http.call(
      admin,
      'POST',
      '/grants',
      { ...body, membership_id, use_scopes: [store(a)] },
      key(),
    );
    expect(result.statusCode).toBe(200);
    await refresh(admin);
  }
  const { id } = await raw.roleDefinition.findFirstOrThrow({
    where: { tenantId, builtinCode: 'STAFF' },
  });
  expect(
    (
      await http.call(
        admin,
        'POST',
        '/grants',
        { ...body, membership_id: ids[1], role_id: id },
        key(),
      )
    ).statusCode,
  ).toBe(200);
  await refresh(admin);
  const url = '/grants?role_id=' + body.role_id + '&store_id=' + a + '&limit=1';
  const first = (await http.call(admin, 'GET', url)).json().data;
  expect(first.items).toHaveLength(1);
  const second = (await http.call(admin, 'GET', url + '&cursor=' + first.next_cursor)).json().data;
  expect(second.next_cursor).toBeNull();
  expect(new Set([first.items[0].membership_id, second.items[0].membership_id])).toEqual(
    new Set(ids),
  );
  expect(
    (await http.call(admin, 'GET', '/grants?membership_id=' + ids[1])).json().data.items,
  ).toHaveLength(2);
  verify.mockRejectedValue(new Error('not reachable'));
  expect(
    (await http.call(admin, 'DELETE', '/grants/' + first.items[0].id, undefined, match)).statusCode,
  ).toBe(200);
});
it('verifies a visible page before returning it and invalidates it on a confirmed removal', async () => {
  const { admin, member, body, refresh, tenantId, verify } = await setup();
  expect((await http.call(admin, 'POST', '/grants', body, key())).statusCode).toBe(200);
  await refresh(admin);
  const list = () => http.call(admin, 'GET', '/grants?membership_id=' + member.membershipId);
  verify.mockResolvedValueOnce([]);
  expect((await list()).statusCode).toBe(503);
  const count = () =>
    raw.memberGrant.count({
      where: { tenantId, membershipId: member.membershipId, status: 'ACTIVE' },
    });
  expect(await count()).toBe(1);
  member.membershipStatus = 'REMOVED';
  member.membershipVersion++;
  expect((await list()).statusCode).toBe(409);
  expect(await count()).toBe(0);
  await refresh(admin);
  expect((await list()).json().data.items).toEqual([]);
});
it('keeps the preallocated grant id on first login and rejects further delegation', async () => {
  const { delegate, member, body, tenantId, login, refresh, custom, selected, verify } =
    await setup();
  const result = await http.call(delegate, 'POST', '/grants', body, key());
  expect(result.statusCode).toBe(200);
  const session = await http.app.get(RoleSessions).load(login);
  expect(session.grant_id).toBe(result.json().data.id);
  expect(
    await raw.memberGrant.count({
      where: {
        tenantId,
        membershipId: member.membershipId,
        roleId: body.role_id,
        status: 'ACTIVE',
      },
    }),
  ).toBe(1);
  await refresh(delegate);
  const target = await custom('含委派', ['role.create']);
  await raw.delegatedRole.create({
    data: { tenantId, sourceRoleId: selected, targetRoleId: target, kind: 'ASSIGN' },
  });
  await raw.delegatedPermission.create({
    data: { tenantId, sourceRoleId: target, permissionCode: 'role.read' },
  });
  verify.mockClear();
  expect(
    (await http.call(delegate, 'POST', '/grants', { ...body, role_id: target }, key())).statusCode,
  ).toBe(403);
  expect(verify).not.toHaveBeenCalled();
});

async function childRegion(tenantId: string, parentId: string) {
  const parent = await raw.region.findFirstOrThrow({ where: { tenantId, id: parentId } });
  const id = randomUUID();
  await raw.region.create({
    data: { tenantId, id, parentId, path: parent.path + id + '/', name: '子区' },
  });
  return id;
}

it('keeps explicit child assignments selectable without access to the region tree', async () => {
  const { tenantId, admin, delegate, west, body, refresh } = await setup();
  const child = await childRegion(tenantId, west);
  const assign = [region(west), region(child)];
  const update = await http.call(
    admin,
    'PUT',
    '/grants/' + delegate.grantId,
    { use_scopes: [region(west)], assign_scopes: assign },
    match,
  );
  expect(update.statusCode).toBe(200);
  await refresh(delegate);
  expect((await http.call(delegate, 'GET', '/regions')).statusCode).toBe(403);
  const page = (await http.call(delegate, 'GET', '/grants')).json().data;
  expect(page.assign_scopes).toHaveLength(2);
  expect(page.assign_scopes).toEqual(expect.arrayContaining(assign));
  const input = { ...body, use_scopes: [region(child)] };
  const saved = await http.call(delegate, 'POST', '/grants', input, key());
  expect(saved.statusCode).toBe(200);
  expect(saved.json().data.use_scopes).toEqual([region(child)]);
});

it('keeps the direct store inside ASSIGN after its broader USE root is disabled', async () => {
  const { tenantId, admin, delegate, west, a, body, refresh } = await setup();
  const child = await childRegion(tenantId, west);
  await raw.store.update({ where: { id: a }, data: { regionId: child } });
  const boundary = { use_scopes: [region(west), store(a)], assign_scopes: [region(child)] };
  expect(
    (await http.call(admin, 'PUT', '/grants/' + delegate.grantId, boundary, match)).statusCode,
  ).toBe(200);
  await refresh(delegate);
  const list = () => http.call(delegate, 'GET', '/grants?role_id=' + body.role_id);
  expect((await list()).json().data.assign_scopes).toEqual([region(child)]);
  await raw.region.update({ where: { id: west }, data: { status: 'DISABLED' } });
  const input = { ...body, use_scopes: [store(a)] };
  const created = await http.call(delegate, 'POST', '/grants', input, key());
  expect(created.statusCode).toBe(200);
  const { id } = created.json().data;
  await refresh(delegate);
  expect((await list()).json().data).toMatchObject({
    assignable_role_ids: [body.role_id],
    assign_scopes: [store(a)],
    items: [{ id, allowed_operations: ['grant.update', 'grant.revoke'] }],
  });
  const url = '/grants/' + id;
  expect(
    (await http.call(delegate, 'PUT', url, { use_scopes: [region(child)] }, match)).statusCode,
  ).toBe(403);
  expect(
    (await http.call(delegate, 'PUT', url, { use_scopes: [store(a)] }, match)).statusCode,
  ).toBe(200);
  await refresh(delegate);
  expect(
    (await http.call(delegate, 'DELETE', url, undefined, { 'if-match': '"2"' })).statusCode,
  ).toBe(200);
});

it('allows self narrowing only from active old roots and preserves independent revocation', async () => {
  const { tenantId, delegate, west, body, hold, verify } = await setup();
  const root = await childRegion(tenantId, west);
  const child = await childRegion(tenantId, root);
  const id = await hold(body.role_id, [root], delegate.membershipId);
  await raw.region.update({ where: { id: root }, data: { status: 'DISABLED' } });
  const list = () => http.call(delegate, 'GET', '/grants?role_id=' + body.role_id);
  const narrow = () =>
    http.call(delegate, 'PUT', '/grants/' + id, { use_scopes: [region(child)] }, match);
  expect((await narrow()).statusCode).toBe(403);
  expect(verify).not.toHaveBeenCalled();
  expect((await list()).json().data.items).toMatchObject([
    { id, use_scopes: [region(root)], allowed_operations: ['grant.revoke'] },
  ]);
  await raw.region.update({ where: { id: root }, data: { status: 'ACTIVE' } });
  expect((await list()).json().data.items).toMatchObject([
    { id, allowed_operations: ['grant.update', 'grant.revoke'] },
  ]);
  expect((await narrow()).json().data).toMatchObject({
    revision: '2',
    use_scopes: [region(child)],
  });
});

it.each(['membershipVersion', 'adminVersion'] as const)(
  'rejects a delayed grant page after a newer %s is observed without a tenant change',
  async (version) => {
    const { admin, member, body, refresh, verify } = await setup();
    expect((await http.call(admin, 'POST', '/grants', body, key())).statusCode).toBe(200);
    await refresh(admin);
    const list = () => http.call(admin, 'GET', '/grants?membership_id=' + member.membershipId);
    const profiles = http.app.get(ProfileService);
    verify.mockImplementationOnce(async () => {
      const delayed = { ...member };
      member[version]++;
      if (version === 'membershipVersion') member.membershipStatus = 'DISABLED';
      await profiles.observe(member);
      return [delayed];
    });
    expect((await list()).statusCode).toBe(409);
    const allowed =
      version === 'membershipVersion' ? ['grant.revoke'] : ['grant.update', 'grant.revoke'];
    expect((await list()).json().data.items).toMatchObject([{ allowed_operations: allowed }]);
  },
);
