import { randomUUID } from 'node:crypto';
import { managementApp, managementTenant } from './management-fixture';
import { raw, db } from './rbac-fixture';
import { requestContext } from '../src/common/context/request-context';
import { Subject } from '../src/modules/permissions/store-access.service';
let http: Awaited<ReturnType<typeof managementApp>>;
beforeAll(async () => {
  http = await managementApp();
});
afterAll(async () => {
  await http?.app.close();
});
const area = (name: string, parent_id: string | null = null) => ({
  name,
  parent_id,
  status: 'ACTIVE',
  sort_order: 0,
});
const shop = (region_id: string, store_code = 'S1') => ({
  name: '同名店',
  region_id,
  store_code,
  status: 'ACTIVE',
  lifecycle_stage: 'PREPARING',
});
async function setup(
  ops = [
    'region.read',
    'region.status',
    'region.create',
    'store.create',
    'store.read',
    'store.update',
    'store.status',
    'store.move',
  ],
) {
  const f = await managementTenant(ops);
  const { tenantId, admin, delegate, east, refresh } = f;
  await raw.grantScope.deleteMany({
    where: { tenantId, grantId: delegate.grantId!, regionId: east },
  });
  const list = async (path: string, actor: Subject = delegate) => {
    const response = await http.call(actor, 'GET', path);
    expect(response.statusCode).toBe(200);
    return response.json().data.items;
  };
  async function create(path: string, body: object, actor: Subject = admin) {
    const response = await http.call(actor, 'POST', path, body);
    expect(response.statusCode).toBe(200);
    await refresh(admin);
    await refresh(delegate);
    return response.json().data;
  }
  return { ...f, create, list };
}
it('uses the requested parent as the audit target for denied creation', async () => {
  const { tenantId, delegate, west, east } = await setup(['region.read']);
  expect((await http.call(delegate, 'POST', '/regions', area('顶级'))).statusCode).toBe(403);
  expect((await http.call(delegate, 'POST', '/regions', area('下级', west))).statusCode).toBe(403);
  expect((await http.call(delegate, 'POST', '/stores', shop(east))).statusCode).toBe(403);
  const entries = await raw.systemAuditLog.findMany({
    where: { tenantId, operatorMembershipId: delegate.membershipId },
    select: { action: true, resourceId: true },
  });
  expect(entries).toEqual(
    expect.arrayContaining([
      { action: 'region.create', resourceId: tenantId },
      { action: 'region.create', resourceId: west },
      { action: 'store.create', resourceId: east },
    ]),
  );
});

it('creates the first root and store in an empty tenant, including disabled siblings and numbering gaps', async () => {
  const tenantId = randomUUID(),
    membershipId = randomUUID(),
    accountId = randomUUID();
  await requestContext.runForTenant(tenantId, () => db.ensureTenant(tenantId));
  const { id: roleId } = await raw.roleDefinition.findFirstOrThrow({
    where: { tenantId, kind: 'ADMIN' },
  });
  await raw.businessProfile.create({
    data: { tenantId, membershipId, accountId, nameSnapshot: '首位管理员', accessStatus: 'ACTIVE' },
  });
  const row = {
    tenantId,
    membershipId,
    roleId,
    grantId: null,
    clientId: 'web',
    sessionRef: 'f'.repeat(64),
    contextVersion: 1n,
  };
  await raw.roleSession.create({ data: { ...row, expiresAt: new Date(Date.now() + 600000) } });
  const admin: Subject = {
    ...row,
    accountId,
    productAdmin: true,
    adminVersion: 1n,
    membershipVersion: 1n,
    clientType: 'WEB',
  };
  const create = async (path: string, body: object) => {
    const response = await http.call(admin, 'POST', path, body);
    expect(response.statusCode).toBe(200);
    admin.contextVersion++;
    const { version } = await raw.tenantAuthz.findUniqueOrThrow({ where: { tenantId } });
    await raw.roleSession.updateMany({
      where: { tenantId },
      data: { authzVersion: version, contextVersion: admin.contextVersion },
    });
    return response.json().data;
  };
  expect((await http.call(admin, 'GET', '/regions')).json().data.items).toEqual([]);
  const root = await create('/regions', area('华北区'));
  const first = await create('/stores', shop(root.id));
  expect(first.region_id).toBe(root.id);
  expect((await http.call(admin, 'POST', '/stores', shop(root.id))).statusCode).toBe(409);
  await create('/regions', { ...area('华北区（3）'), status: 'DISABLED' });
  const fourth = await create('/regions', area('华北区'));
  expect(fourth.name).toBe('华北区（4）');
  const child = await create('/regions', area('华北区', root.id));
  expect(child.path).toBe('/' + root.id + '/' + child.id + '/');
  expect((await http.call(admin, 'DELETE', '/regions/' + root.id)).statusCode).toBe(409);
  expect((await http.call(admin, 'DELETE', '/regions/' + child.id)).statusCode).toBe(200);
});
it('inherits new stores, projects only authorized branches, and invalidates a stale read after a move', async () => {
  const { tenantId, create, west, east, delegate, admin, list, refresh } = await setup();
  expect((await http.call(delegate, 'POST', '/regions', area('越界'))).statusCode).toBe(403);
  const child = await create('/regions', area('子区', west), delegate);
  expect(await list('/regions')).toHaveLength(2);
  expect((await http.call(delegate, 'POST', '/stores', shop(east))).statusCode).toBe(403);
  const a = await create('/stores', shop(child.id));
  const b = await create('/stores', shop(east, 'S2'));
  expect(await list('/stores')).toEqual([a]);
  expect(
    (await http.call(delegate, 'PATCH', '/stores/' + b.id + '/region', { region_id: west }))
      .statusCode,
  ).toBe(403);
  expect(
    (await http.call(delegate, 'PATCH', '/stores/' + a.id + '/region', { region_id: east }))
      .statusCode,
  ).toBe(403);
  const moved = await http.call(admin, 'PATCH', '/stores/' + a.id + '/region', { region_id: east });
  expect(moved.json().data.region_id).toBe(east);
  expect((await http.call(delegate, 'GET', '/stores')).statusCode).toBe(409);
  await refresh(delegate);
  expect(await list('/stores')).toEqual([]);
  const log = await raw.systemAuditLog.findFirstOrThrow({
    where: {
      tenantId,
      action: 'store.move',
      resourceId: a.id,
      operatorMembershipId: admin.membershipId,
    },
  });
  expect(log.metadata).toMatchObject({
    before: { regionId: child.id },
    after: { regionId: east },
    affected_members: 1,
  });
});
it('handles disabled branches structurally, keeps status independent and rejects referenced deletes', async () => {
  const { delegate, admin, create, west, east, refresh, list } = await setup();
  expect((await http.call(admin, 'DELETE', '/regions/' + west)).statusCode).toBe(409);
  const row = await create('/stores', shop(west));
  const url = '/stores/' + row.id;
  for (const path of [url, '/regions/' + west]) {
    expect(
      (await http.call(delegate, 'PATCH', path + '/status', { status: 'DISABLED' })).statusCode,
    ).toBe(200);
    await refresh(delegate);
  }
  expect(await list('/stores')).toMatchObject([{ status: 'DISABLED' }]);
  const result = await http.call(delegate, 'PATCH', url, {
    lifecycle_stage: 'RAMP_UP',
    status: 'ACTIVE',
    region_id: east,
  });
  expect(result.json().data).toMatchObject({
    lifecycle_stage: 'RAMP_UP',
    status: 'DISABLED',
    region_id: west,
  });
  expect(
    (await http.call(delegate, 'PATCH', url + '/status', { status: 'ACTIVE' })).statusCode,
  ).toBe(200);
  await refresh(delegate);
  expect(
    (await http.call(delegate, 'PATCH', '/regions/' + west + '/status', { status: 'ACTIVE' }))
      .statusCode,
  ).toBe(200);
});
it('serializes competing moves and refuses a move that strands a direct ASSIGN outside USE', async () => {
  const { admin, tenantId, delegate, west, east, create, region, refresh } = await setup();
  const row = await create('/stores', shop(west));
  const path = '/stores/' + row.id + '/region';
  const grantId = delegate.grantId!;
  await raw.grantScope.create({
    data: { tenantId, grantId, storeId: row.id, purpose: 'ASSIGN', kind: 'STORE' },
  });
  const move = (region_id: string) => http.call(admin, 'PATCH', path, { region_id });
  expect((await move(east)).statusCode).toBe(409);
  expect((await raw.store.findUniqueOrThrow({ where: { id: row.id } })).regionId).toBe(west);
  await raw.grantScope.deleteMany({ where: { tenantId, grantId, purpose: 'ASSIGN' } });
  const other = await region('另一地区');
  expect((await Promise.all([move(east), move(other)])).map((r) => r.statusCode).sort()).toEqual([
    200, 409,
  ]);
  await refresh(admin);
  expect((await http.call(admin, 'GET', '/stores')).json().data.items).toHaveLength(1);
});
it('does not infer read authority from write-only status permission', async () => {
  const { admin, delegate, west, create } = await setup(['store.status']);
  const row = await create('/stores', shop(west), admin);
  const path = '/stores/' + row.id;
  expect((await http.call(delegate, 'GET', '/stores')).statusCode).toBe(403);
  expect((await http.call(delegate, 'PATCH', path, { name: '修改' })).statusCode).toBe(403);
  expect(
    (await http.call(delegate, 'PATCH', path + '/status', { status: 'DISABLED' })).json().data,
  ).toEqual({ receipt_only: true, committed: true, ids: [row.id] });
});
