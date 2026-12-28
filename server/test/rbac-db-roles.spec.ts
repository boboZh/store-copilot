import { randomUUID } from 'node:crypto';
import * as tenantQueries from '../src/infra/prisma/tenant-query';
import { raw } from './rbac-fixture';
import { managementApp, managementTenant } from './management-fixture';

let http: Awaited<ReturnType<typeof managementApp>>;
beforeAll(async () => {
  http = await managementApp();
});
afterAll(async () => {
  await http?.app.close();
});
const match = { 'if-match': '"1"' };
const key = () => ({ 'idempotency-key': randomUUID() });
const ops = [
  'role.read',
  'role.create',
  'role.copy',
  'role.update',
  'role.disable',
  'role.permissions.update',
  'role.delete',
];
const edges = (
  manage: string[],
  assign: string[] = [],
  codes: string[] = ['inspection.create'],
) => ({
  manageable_role_ids: manage,
  assignable_role_ids: assign,
  grantable_permissions: codes,
});
async function fixture(permissions = ops) {
  const f = await managementTenant(permissions);
  const id = await f.custom('区内角色');
  const url = '/roles/' + id;
  const config = '/roles/' + f.selected + '/delegation';
  async function allow(list = [id], assign: string[] = [], codes?: string[]) {
    const response = await http.call(f.admin, 'PUT', config, edges(list, assign, codes), match);
    expect(response.statusCode).toBe(200);
    await f.refresh(f.delegate);
    await f.refresh(f.admin);
  }
  return { ...f, id, url, config, allow };
}
it('copies each template exactly with no grants, delegation or built-in code, and revalidates receipts', async () => {
  const { admin, tenantId, refresh } = await fixture();
  const catalog = (await http.call(admin, 'GET', '/permissions')).json().data.items;
  expect(catalog).toHaveLength(87);
  expect(catalog.filter((p: { configurable: boolean }) => !p.configurable)).toEqual([
    expect.objectContaining({ code: 'delegation.update' }),
  ]);
  const presets = (await http.call(admin, 'GET', '/roles?kind=PRESET')).json().data;
  expect(presets).toHaveLength(5);
  for (const preset of presets) {
    const url = '/roles/' + preset.id;
    const { permissions } = (await http.call(admin, 'GET', url)).json().data;
    const body = { name: preset.name, permissions };
    expect((await http.call(admin, 'PATCH', url, { status: 'DISABLED' }, match)).statusCode).toBe(
      403,
    );
    expect(
      (
        await http.call(
          admin,
          'POST',
          url + '/copy',
          { ...body, permissions: [] },
          { ...match, ...key() },
        )
      ).statusCode,
    ).toBe(400);
    const headers = { ...match, ...key() };
    const copy = (await http.call(admin, 'POST', url + '/copy', body, headers)).json().data;
    expect(copy).toMatchObject({ kind: 'CUSTOM', name: preset.name, revision: '1' });
    expect((await http.call(admin, 'GET', url)).statusCode).toBe(409);
    await refresh(admin);
    expect(
      (
        await http.call(
          admin,
          'POST',
          url + '/copy',
          { ...body, permissions: [...permissions].reverse() },
          headers,
        )
      ).json().data,
    ).toEqual(copy);
    expect(
      (await http.call(admin, 'POST', url + '/copy', { ...body, name: '不同' }, headers))
        .statusCode,
    ).toBe(409);
    expect((await http.call(admin, 'GET', '/roles/' + copy.id)).json().data).toMatchObject({
      permissions,
      delegation: edges([], [], []),
    });
    expect(await raw.memberGrant.count({ where: { tenantId, roleId: copy.id } })).toBe(0);
  }
});
it('rejects escalation, mixed patches, non-visible roles, malformed sets and unauthorized copies', async () => {
  const { admin, delegate, config, allow, url, selected, refresh } = await fixture(
    ops.filter((o) => o !== 'role.update'),
  );
  await allow();
  expect((await http.call(delegate, 'GET', '/roles/' + selected)).statusCode).toBe(404);
  expect((await http.call(delegate, 'GET', url)).json().data.delegation).toBeNull();
  expect(
    (await http.call(delegate, 'PATCH', url, { name: '越界', status: 'DISABLED' }, match))
      .statusCode,
  ).toBe(403);
  expect((await http.call(delegate, 'PUT', config, edges([]), match)).statusCode).toBe(403);
  expect(
    (await http.call(admin, 'PUT', config, edges([admin.roleId]), { 'if-match': '"2"' }))
      .statusCode,
  ).toBe(403);
  const preset = (await http.call(delegate, 'GET', '/roles?kind=PRESET')).json().data[0];
  expect(preset.allowed_operations).toEqual([]);
  const detail = (await http.call(delegate, 'GET', url)).json().data;
  expect(detail.allowed_operations).toContain('role.permissions.update');
  expect(detail.allowed_operations).not.toContain('role.update');
  expect(
    (await http.call(delegate, 'GET', '/permissions')).json().data.grantable_permissions,
  ).toEqual(['inspection.create']);
  const source = '/roles/' + preset.id;
  const permissions = (await http.call(delegate, 'GET', source)).json().data.permissions;
  expect(
    (
      await http.call(
        delegate,
        'POST',
        source + '/copy',
        { name: '越权', permissions },
        { ...match, ...key() },
      )
    ).statusCode,
  ).toBe(403);
  for (const [body, status] of [
    [{ name: '同名', permissions: ['delegation.update'] }, 403],
    [{ name: '同名', permissions: ['inspection.create', 'inspection.create'] }, 400],
    [{ name: '同名', permissions: [], delegation: edges([]) }, 400],
  ] as const)
    expect((await http.call(delegate, 'POST', '/roles', body, key())).statusCode).toBe(status);
  const headers = key();
  const create = () =>
    http.call(delegate, 'POST', '/roles', { name: '同名', permissions: [] }, headers);
  const created = await create();
  expect(created.statusCode).toBe(200);
  const stored = await raw.roleDefinition.findFirstOrThrow({
    where: { tenantId: delegate.tenantId, name: '同名', kind: 'CUSTOM' },
  });
  expect(created.json().data).toEqual({ receipt_only: true, committed: true, ids: [stored.id] });
  expect((await http.call(delegate, 'GET', url)).statusCode).toBe(409);
  await refresh(delegate);
  expect((await create()).json().data).toEqual(created.json().data);
  const createdUrl = '/roles/' + created.json().data.ids[0];
  expect((await http.call(delegate, 'GET', createdUrl)).statusCode).toBe(404);
  expect((await http.call(delegate, 'DELETE', createdUrl, undefined, match)).statusCode).toBe(403);
});
it('returns only the receipt for a delegated copy until the new role becomes visible', async () => {
  const { admin, delegate, tenantId, url, id, allow, config, refresh } = await fixture();
  await allow();
  const headers = { ...key(), ...match };
  const body = { name: '受托复制', permissions: [] };
  const copy = () => http.call(delegate, 'POST', url + '/copy', body, headers);
  const first = await copy();
  expect(first.statusCode).toBe(200);
  const stored = await raw.roleDefinition.findFirstOrThrow({
    where: { tenantId, name: body.name, kind: 'CUSTOM' },
  });
  expect(first.json().data).toEqual({ receipt_only: true, committed: true, ids: [stored.id] });
  await refresh(delegate);
  expect((await http.call(delegate, 'GET', '/roles/' + stored.id)).statusCode).toBe(404);
  expect((await copy()).json().data).toEqual(first.json().data);
  await refresh(admin);
  const grant = await http.call(admin, 'PUT', config, edges([id, stored.id]), {
    'if-match': '"2"',
  });
  expect(grant.statusCode).toBe(200);
  await refresh(delegate);
  expect((await copy()).json().data).toEqual({
    id: stored.id,
    name: body.name,
    kind: 'CUSTOM',
    status: 'ACTIVE',
    revision: '1',
  });
  expect(await raw.roleDefinition.count({ where: { tenantId, name: body.name } })).toBe(1);
});
it('keeps only historical MANAGE after delegated deletion and excludes deleted targets from every view', async () => {
  const { delegate, admin, tenantId, url, id, allow, selected, refresh, config } = await fixture();
  await allow();
  expect((await http.call(admin, 'DELETE', url, undefined, match)).statusCode).toBe(409);
  expect((await http.call(delegate, 'DELETE', url, undefined, match)).json().data).toEqual({ id });
  await refresh(admin);
  await refresh(delegate);
  expect((await http.call(delegate, 'GET', url)).statusCode).toBe(404);
  expect(
    (await http.call(admin, 'GET', '/roles/' + selected)).json().data.delegation
      .manageable_role_ids,
  ).toEqual([]);
  expect(
    (await http.call(admin, 'PATCH', url, { status: 'ACTIVE' }, { 'if-match': '"2"' })).statusCode,
  ).toBe(404);
  expect((await http.call(admin, 'PUT', config, edges([]), { 'if-match': '"2"' })).statusCode).toBe(
    200,
  );
  expect(await raw.delegatedRole.count({ where: { tenantId, targetRoleId: id } })).toBe(1);
});
it.each(['holder', 'ASSIGN', 'other MANAGE', 'outgoing'])(
  'blocks removal for %s',
  async (reason) => {
    const { delegate, id, tenantId, url, allow, west, custom, hold } = await fixture();
    await allow([id], reason === 'ASSIGN' ? [id] : []);
    if (reason === 'holder') await hold(id, [west]);
    if (reason === 'other MANAGE' || reason === 'outgoing') {
      const other = await custom('另一角色');
      await raw.delegatedRole.create({
        data: {
          tenantId,
          sourceRoleId: reason === 'outgoing' ? id : other,
          targetRoleId: reason === 'outgoing' ? other : id,
          kind: 'MANAGE',
        },
      });
    }
    expect((await http.call(delegate, 'DELETE', url, undefined, match)).statusCode).toBe(409);
  },
);
it('checks diffs, full status transitions, holder impact and immediate delegation shrink', async () => {
  const { delegate, admin, id, tenantId, url, allow, west, hold, refresh, config } =
    await fixture();
  await allow();
  await hold(id, [west]);
  const edit = () =>
    http.call(delegate, 'PUT', url + '/permissions', { permissions: ['inspection.create'] }, match);
  expect((await edit()).json().data.revision).toBe('2');
  const audit = await raw.systemAuditLog.findFirstOrThrow({ where: { tenantId, resourceId: id } });
  expect(audit.metadata).toMatchObject({
    affected_members: 1,
    before: { permissions: [] },
    after: { permissions: ['inspection.create'] },
  });
  for (const [status, revision] of [
    ['DISABLED', '2'],
    ['ACTIVE', '3'],
  ]) {
    await refresh(delegate);
    expect(
      (
        await http.call(delegate, 'PATCH', url, { status }, { 'if-match': '"' + revision + '"' })
      ).json().data.status,
    ).toBe(status);
  }
  await refresh(admin);
  expect(
    (await http.call(admin, 'PUT', config, edges([id], [], []), { 'if-match': '"2"' })).statusCode,
  ).toBe(200);
  await refresh(delegate);
  expect(
    (
      await http.call(
        delegate,
        'PUT',
        url + '/permissions',
        { permissions: [] },
        { 'if-match': '"4"' },
      )
    ).statusCode,
  ).toBe(403);
  expect(
    (await http.call(delegate, 'PATCH', url, { status: 'DISABLED' }, { 'if-match': '"4"' }))
      .statusCode,
  ).toBe(403);
  expect(await raw.memberGrant.count({ where: { tenantId, roleId: id, status: 'ACTIVE' } })).toBe(
    1,
  );
});
it('lists leaf and parent region holders together without per-role child counts', async () => {
  const { tenantId, delegate, id, west, east, custom, hold, allow } = await fixture();
  const parentRole = await custom('含子区角色');
  const child = randomUUID();
  await raw.region.create({
    data: {
      tenantId,
      id: child,
      name: '子区',
      parentId: east,
      path: '/' + east + '/' + child + '/',
    },
  });
  await hold(id, [west]);
  await hold(parentRole, [east]);
  await allow([id, parentRole]);
  const queries = jest.spyOn(tenantQueries, 'tenantQuery');
  try {
    const list = await http.call(delegate, 'GET', '/roles?kind=CUSTOM');
    expect(list.statusCode).toBe(200);
    expect(list.json().data).toHaveLength(2);
    expect(list.json().data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id,
          allowed_operations: [
            'role.copy',
            'role.update',
            'role.disable',
            'role.permissions.update',
          ],
        }),
        expect.objectContaining({ id: parentRole, allowed_operations: ['role.copy'] }),
      ]),
    );
    const calls = queries.mock.calls.map(([model, operation]) => model + '.' + operation);
    expect(calls).toContain('RoleDefinition.findMany');
    expect(calls).not.toContain('Region.count');
  } finally {
    queries.mockRestore();
  }
});
it.each(['self', 'shared', 'descendant', 'outgoing', 'ASSIGN'])(
  'rejects %s impact with no revision change and separate audit',
  async (reason) => {
    const { tenantId, delegate, id, west, east, hold, allow, url } = await fixture();
    await allow();
    const grantId = await hold(id, [west], reason === 'self' ? delegate.membershipId : undefined);
    if (reason === 'shared') await hold(id, [east]);
    if (reason === 'descendant') {
      const child = randomUUID();
      await raw.region.create({
        data: {
          tenantId,
          id: child,
          name: '子区',
          parentId: west,
          path: '/' + west + '/' + child + '/',
        },
      });
    }
    if (reason === 'outgoing')
      await raw.delegatedPermission.create({
        data: { tenantId, sourceRoleId: id, permissionCode: 'role.read' },
      });
    if (reason === 'ASSIGN')
      await raw.grantScope.create({
        data: { tenantId, grantId, purpose: 'ASSIGN', kind: 'REGION', regionId: west },
      });
    expect((await http.call(delegate, 'GET', url)).json().data.allowed_operations).not.toContain(
      'role.permissions.update',
    );
    expect(
      (
        await http.call(
          delegate,
          'PUT',
          url + '/permissions',
          { permissions: ['inspection.create'] },
          match,
        )
      ).statusCode,
    ).toBe(403);
    expect((await raw.roleDefinition.findFirstOrThrow({ where: { tenantId, id } })).revision).toBe(
      1n,
    );
    expect(
      (await raw.systemAuditLog.findFirstOrThrow({ where: { tenantId, resourceId: id } })).metadata,
    ).toEqual({ result: 'DENIED', reason: 'PERMISSION_DENIED' });
  },
);
it('serializes a new holder with permission edits and checks the full post-conflict footprint', async () => {
  const { tenantId, delegate, id, west, east, hold, allow, url, refresh, person } = await fixture();
  await allow();
  await hold(id, [west]);
  const { membershipId } = await person();
  const edit = () =>
    http.call(delegate, 'PUT', url + '/permissions', { permissions: ['inspection.create'] }, match);
  let pending: ReturnType<typeof edit> | undefined;
  await raw.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT version FROM tenant_authz WHERE tenant_id=${tenantId} FOR UPDATE`;
    const row = await tx.memberGrant.create({
      data: { tenantId, roleId: id, membershipId, status: 'ACTIVE' },
    });
    await tx.grantScope.create({
      data: { tenantId, grantId: row.id, purpose: 'USE', kind: 'REGION', regionId: east },
    });
    pending = edit();
    await new Promise((resolve) => setTimeout(resolve, 80));
    await tx.tenantAuthz.update({ where: { tenantId }, data: { version: { increment: 1 } } });
  });
  expect((await pending!).statusCode).toBe(409);
  await refresh(delegate);
  expect((await edit()).statusCode).toBe(403);
});
it('only returns a receipt for a write-only role and rechecks its rights on replay', async () => {
  const { delegate, refresh, tenantId, selected } = await fixture(['role.create']);
  const headers = key(),
    body = { name: '新定义', permissions: [] };
  const create = () => http.call(delegate, 'POST', '/roles', body, headers);
  const first = (await create()).json().data;
  expect(first).toEqual({ receipt_only: true, committed: true, ids: [expect.any(String)] });
  await refresh(delegate);
  expect((await create()).json().data).toEqual(first);
  await raw.rolePermission.deleteMany({
    where: { tenantId, roleId: selected, permissionCode: 'role.create' },
  });
  expect((await create()).statusCode).toBe(403);
  expect(await raw.roleDefinition.count({ where: { tenantId, name: body.name } })).toBe(1);
});
it('filters other tenants and copies a delegated definition without transferring its edges', async () => {
  const { admin, delegate, tenantId, selected, id, allow } = await fixture();
  await allow();
  const other = await fixture();
  expect((await http.call(admin, 'GET', other.url)).statusCode).toBe(404);
  expect((await http.call(delegate, 'DELETE', other.url, undefined, match)).statusCode).toBe(404);
  const permissions = [...ops];
  const copy = await http.call(
    admin,
    'POST',
    '/roles/' + selected + '/copy',
    { name: '复制', permissions },
    { ...key(), 'if-match': '"2"' },
  );
  const copyId = copy.json().data.id;
  expect(copyId).not.toBe(id);
  expect(await raw.delegatedRole.count({ where: { tenantId, sourceRoleId: copyId } })).toBe(0);
  expect(await raw.delegatedPermission.count({ where: { tenantId, sourceRoleId: copyId } })).toBe(
    0,
  );
  expect(await raw.memberGrant.count({ where: { tenantId, roleId: copyId } })).toBe(0);
});
