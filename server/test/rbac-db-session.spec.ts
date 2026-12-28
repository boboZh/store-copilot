import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { ConfigService } from '@nestjs/config';
import { AppModule } from '../src/app.module';
import { requestContext } from '../src/common/context/request-context';
import { PrismaService } from '../src/infra/prisma/prisma.service';
import { MemberDirectory } from '../src/modules/members/member-directory';
import { BffClient } from '../src/modules/auth/bff-client';
import { BffSession } from '../src/modules/auth/bff-session';
import { IamService } from '../src/modules/auth/iam.service';
import { RoleSessions, profileSchema } from '../src/modules/auth/role-session';
import { fixture } from './profile-fixture';
import { db, raw, redis } from './rbac-fixture';

async function setup() {
  const data = fixture();
  const { service, id, tenantId, membershipId } = data;
  id.client_type = 'WECHAT_MINI';
  id.client_id = 'cli_00000000000040008000000000000002';
  const sessions = new RoleSessions(db, service);
  await requestContext.runForTenant(tenantId, () => service.precreate(membershipId));
  const roles = await raw.roleDefinition.findMany({
    where: { tenantId, builtinCode: { in: ['MANAGER', 'STAFF'] } },
    orderBy: { id: 'asc' },
  });
  for (const role of roles) {
    const grant = await raw.memberGrant.create({
      data: { tenantId, membershipId, roleId: role.id, status: 'ACTIVE' },
    });
    await raw.grantScope.create({
      data: { tenantId, grantId: grant.id, kind: 'TENANT', purpose: 'USE' },
    });
  }
  return { ...data, sessions, roles };
}
const expected = (p: { session_ref: string; context_version: string }) => ({
  ref: p.session_ref,
  version: p.context_version,
});

it('isolates devices and locks CAS through A → B → A, including equal-role stale retries', async () => {
  const { id, sessions, roles, tenantId } = await setup();
  const peer = { ...id, sid: randomUUID() };
  const [first, again, second] = await Promise.all([
    sessions.load(id),
    sessions.load(id),
    sessions.load(peer),
  ]);
  expect(again).toEqual(first);
  expect(first).toMatchObject({
    access: 'AUTHORIZED',
    current_role_id: null,
    permissions: [],
    stores: [],
    roles: [{ id: roles[0].id }, { id: roles[1].id }],
  });
  profileSchema.parse(first);
  const race = await Promise.allSettled(
    roles.map((r) => sessions.select(id, expected(first), r.id)),
  );
  expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(race.find((r) => r.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
  const a = await sessions.load(id);
  const b = roles.find((r) => r.id !== a.current_role_id)!;
  expect(a.context_version).toBe('2');
  expect(await sessions.select(id, expected(a), a.current_role_id!)).toEqual(a);
  const other = await sessions.select(peer, expected(second), b.id);
  const switched = await sessions.select(id, expected(a), b.id);
  const back = await sessions.select(id, expected(switched), a.current_role_id!);
  expect(back.context_version).toBe('4');
  await expect(sessions.subject(id, expected(a))).rejects.toMatchObject({ status: 409 });
  await expect(sessions.select(id, expected(a), a.current_role_id!)).rejects.toMatchObject({
    status: 409,
  });
  expect(await sessions.load(peer)).toEqual(other);
  await raw.tenantAuthz.updateMany({ where: { tenantId }, data: { version: { increment: 1 } } });
  await expect(sessions.subject(id, expected(back))).rejects.toMatchObject({ status: 409 });
  const next = await sessions.load(id);
  expect(next.context_version).toBe('5');
  expect(await sessions.load(id)).toEqual(next);
  await raw.memberGrant.updateMany({
    where: { tenantId, id: next.grant_id! },
    data: { status: 'REVOKED', revokedAt: new Date() },
  });
  await raw.tenantAuthz.updateMany({ where: { tenantId }, data: { version: { increment: 1 } } });
  expect(await sessions.load(id)).toMatchObject({
    current_role_id: null,
    context_version: '6',
    roles: [{ id: b.id }],
  });
});

it('only queries loss alerts with both permissions on the selected role and omits misses', async () => {
  const { id, sessions, roles, tenantId, membershipId } = await setup();
  const manager = roles.find((role) => role.builtinCode === 'MANAGER')!;
  const regionId = randomUUID();
  await raw.region.create({
    data: { tenantId, id: regionId, name: '区域', path: '/' + regionId + '/' },
  });
  const [hit, miss, outside] = [randomUUID(), randomUUID(), randomUUID()].sort();
  await raw.store.createMany({
    data: [hit, miss, outside].map((storeCode) => ({
      tenantId,
      regionId,
      id: storeCode,
      storeCode,
      name: '门店',
      lifecycleStage: 'REGULAR' as const,
    })),
  });
  const { id: roleId } = await raw.roleDefinition.create({
    data: { tenantId, kind: 'CUSTOM', name: '报损预警', status: 'ACTIVE' },
  });
  await raw.rolePermission.create({
    data: { tenantId, roleId, permissionCode: 'loss.alert.read' },
  });
  const { id: grantId } = await raw.memberGrant.create({
    data: { tenantId, membershipId, roleId, status: 'ACTIVE' },
  });
  await raw.grantScope.createMany({
    data: [hit, miss].map((storeId) => ({
      tenantId,
      grantId,
      storeId,
      kind: 'STORE',
      purpose: 'USE',
    })),
  });
  const alerts = jest.spyOn(db, 'lossAlerts').mockResolvedValue(new Set([hit]));
  try {
    const initial = await sessions.load(id);
    const managedOnly = await sessions.select(id, expected(initial), manager.id);
    const alertOnly = await sessions.select(id, expected(managedOnly), roleId);
    expect(managedOnly.permissions).toContain('memo.managed.read');
    expect(managedOnly.permissions).not.toContain('loss.alert.read');
    expect(alertOnly.permissions).toEqual(['loss.alert.read']);
    expect(alertOnly.stores.map((store) => store.id)).toEqual([hit, miss]);
    expect(alerts).not.toHaveBeenCalled();
    for (const store of [...managedOnly.stores, ...alertOnly.stores])
      expect(store).not.toHaveProperty('loss_frequency_alert');

    await raw.rolePermission.create({
      data: { tenantId, roleId, permissionCode: 'memo.managed.read' },
    });
    await raw.tenantAuthz.updateMany({ where: { tenantId }, data: { version: { increment: 1 } } });
    const both = await sessions.load(id);
    expect(alerts).toHaveBeenCalledTimes(1);
    expect(alerts).toHaveBeenCalledWith([hit, miss], expect.any(Date));
    expect(both.stores).toMatchObject([{ id: hit, loss_frequency_alert: true }, { id: miss }]);
    expect(both.stores[1]).not.toHaveProperty('loss_frequency_alert');
  } finally {
    alerts.mockRestore();
  }
});

it('invalidates the selected administrator after revocation and regrant without touching another device', async () => {
  const { member, id, service } = fixture();
  const sessions = new RoleSessions(db, service);
  member.productAdmin = true;
  member.adminVersion = 2n;
  const profile = await sessions.load(id);
  expect(profile.current_role_id).toBeTruthy();
  expect(profile.permissions).toContain('region.create');
  expect(profile.stores).toEqual([]);
  member.adminVersion = 4n;
  await expect(sessions.subject(id, expected(profile))).rejects.toMatchObject({ status: 409 });
  const renewed = await sessions.load(id);
  expect(renewed).toMatchObject({ context_version: '2', current_role_id: null, permissions: [] });
  const selected = await sessions.select(id, expected(renewed), profile.current_role_id!);
  member.adminVersion = 5n;
  member.productAdmin = false;
  await expect(sessions.subject(id, expected(selected))).rejects.toMatchObject({ status: 409 });
  expect(await sessions.load(id)).toMatchObject({
    context_version: '4',
    roles: [],
    access: 'NONE',
  });
});

it('coalesces miniapp provisioning per session, retries failures and always rechecks permissions', async () => {
  const { id, invitation, one, service } = fixture();
  id.client_type = 'WECHAT_MINI';
  const sessions = new RoleSessions(db, service);
  invitation.mockRejectedValueOnce(new Error('offline'));
  await expect(sessions.load(id)).rejects.toThrow('offline');
  await Promise.all([sessions.load(id), sessions.load(id)]);
  for (let n = 0; n < 120; n++) await sessions.load(id);
  expect(invitation).toHaveBeenCalledTimes(2);
  expect(one).toHaveBeenCalledTimes(123);
  await sessions.load({ ...id, sid: randomUUID() });
  expect(invitation).toHaveBeenCalledTimes(3);
}, 20000);

it('provisions on Web entry and checks the complete remote profile binding', async () => {
  const { id, service, invitation } = fixture();
  const sessions = new RoleSessions(db, service);
  const iam = { authenticate: async () => id } as unknown as IamService;
  const client = new BffClient(
    new ConfigService({ BFF_ME_URL: 'https://local.test/me', BFF_CLIENT_ID: id.client_id }),
    iam,
    sessions,
  );
  const data = await sessions.load(id);
  const send = jest.spyOn(globalThis, 'fetch');
  try {
    send.mockResolvedValueOnce(Response.json({ code: 0, data }));
    expect(await client.me('access')).toEqual(data);
    expect(invitation).toHaveBeenCalledTimes(1);
    for (const field of ['client_id', 'account_id', 'membership_id', 'tenant_id', 'session_ref']) {
      send.mockResolvedValueOnce(
        Response.json({
          code: 0,
          data: { ...data, [field]: field === 'session_ref' ? 'a'.repeat(64) : randomUUID() },
        }),
      );
      await expect(client.me('access')).rejects.toMatchObject({ status: 502 });
    }
  } finally {
    send.mockRestore();
  }
});

it('validates the HTTP client, expected headers and idempotent close, rejecting the old bearer', async () => {
  const { id, roles, one, invitation } = await setup();
  const web = {
    ...id,
    client_type: 'WEB',
    client_id: 'cli_00000000000040008000000000000001',
    sid: randomUUID(),
  };
  const ref = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue(db)
    .overrideProvider(MemberDirectory)
    .useValue({ one, invitation })
    .overrideProvider(IamService)
    .useValue({ authenticate: async (token: string) => (token === 'web' ? web : id) })
    .overrideProvider(BffSession)
    .useValue({ identity: async () => web, profile: async () => ({}) })
    .compile();
  const app = ref.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  app
    .getHttpAdapter()
    .getInstance()
    .addHook('onRequest', (_, __, done) => requestContext.run({ requestId: randomUUID() }, done));
  await app.init();
  try {
    const url = '/me';
    const headers = { authorization: 'Bearer mini' };
    const me = await app.inject({ url, headers });
    expect(me.statusCode).toBe(200);
    const profile = me.json().data;
    const first = { ...headers, 'x-session-ref': profile.session_ref, 'x-context-version': '1' };
    const dictionary = () => app.inject({ url: '/report/tags?workstream=A', headers: first });
    expect(profile.current_role_id).toBeNull();
    const tags = await dictionary();
    expect(tags.statusCode).toBe(200);
    expect(tags.headers['x-context-version']).toBe('1');
    expect(tags.json().data.length).toBeGreaterThan(0);
    expect(tags.payload).not.toContain('prompt_hint');
    expect((await app.inject({ url: '/memos', headers: first })).statusCode).toBe(403);
    const put = (h: Record<string, string>, payload: object = { role_id: roles[0].id }) =>
      app.inject({ method: 'PUT', url: '/me/role', headers: h, payload });
    expect((await put(headers)).statusCode).toBe(409);
    expect((await put(first, { role_id: roles[0].id, user_id: id.sub })).statusCode).toBe(400);
    const chosen = await put(first);
    expect(chosen.headers['x-context-version']).toBe('2');
    expect((await dictionary()).statusCode).toBe(409);
    expect((await put(first)).statusCode).toBe(409);
    const cookie = '__Host-store-session=' + 'a'.repeat(43);
    const csrf = (await app.inject({ url: '/bff/session', headers: { cookie } })).headers[
      'x-csrf-token'
    ] as string;
    const origin = app.get(BffClient).origin;
    expect((await put({ cookie, origin })).statusCode).toBe(403);
    expect((await put({ cookie, origin, 'x-csrf-token': csrf })).statusCode).toBe(409);
    const close = (h: Record<string, string>) =>
      app.inject({ method: 'POST', url: '/me/close-context', headers: h });
    expect((await close({ ...first, authorization: 'Bearer web' })).statusCode).toBe(403);
    expect((await close(first)).statusCode).toBe(409);
    const current = { ...first, 'x-context-version': '2' };
    const prepare = (h: Record<string, string>) =>
      app.inject({
        method: 'POST',
        url: '/me/wechat-subscriptions/prepare',
        headers: h,
        payload: {},
      });
    expect((await prepare({ cookie })).statusCode).toBe(401);
    expect((await prepare(headers)).statusCode).toBe(409);
    expect((await prepare(first)).statusCode).toBe(409);
    const offer = await prepare(current);
    expect(offer.statusCode).toBe(200);
    expect(offer.json().data.items).toEqual([]);
    expect(offer.headers['x-session-ref']).toBe(profile.session_ref);
    expect(offer.headers['x-context-version']).toBe('2');
    for (let n = 0; n < 2; n++)
      expect((await close(current)).json().data).toEqual({ closed: true });
    expect((await prepare(current)).statusCode).toBe(409);
    expect((await put(current)).statusCode).toBe(409);
    expect((await app.inject({ url, headers })).statusCode).toBe(409);
  } finally {
    await app.close();
  }
});

it('serializes concurrent first inserts without losing the selected role', async () => {
  const { id, service, member } = fixture();
  member.productAdmin = true;
  member.adminVersion = 2n;
  const sessions = new RoleSessions(db, service);
  for (let i = 0; i < 5; i++) {
    const peers = Array.from({ length: 5 }, () => ({ ...id, sid: randomUUID() }));
    const profiles = await Promise.all([...peers, peers[0]].map((device) => sessions.load(device)));
    expect(profiles[5]).toEqual(profiles[0]);
    expect(
      profiles.every((profile) => profile.context_version === '1' && profile.current_role_id),
    ).toBe(true);
  }
}, 20000);

it('moves the BFF cookie after closing the source and ignores late failures for a rotated credential', async () => {
  const { id, service, member } = fixture();
  const target = fixture();
  target.id.sub = id.sub;
  target.member.accountId = id.sub;
  member.productAdmin = true;
  member.adminVersion = 2n;
  const sessions = new RoleSessions(db, service);
  const other = new RoleSessions(db, target.service);
  const { TenantSwitchService } = await import('../src/modules/auth/tenant-switch.service');
  const { nonce } = await import('../src/modules/auth/bff-session');
  const session = nonce();
  const pair = {
    ...id,
    access_token: 'old',
    refresh_token: 'opaque',
    tenant_fallback: false,
    expiresAt: Date.now() + 600000,
    expires_in: 600,
    token_type: 'Bearer',
  };
  const next = { ...pair, ...target.id, access_token: 'next' };
  const client = new BffClient(
    new ConfigService({ BFF_CLIENT_ID: id.client_id }),
    {} as never,
    sessions,
  );
  jest.spyOn(client, 'switchTenant').mockResolvedValue(next as never);
  jest
    .spyOn(client, 'me')
    .mockImplementation((token) => (token === 'old' ? sessions.load(id) : other.load(target.id)));
  const bff = new BffSession(redis, client, new TenantSwitchService(client));
  const key = 'bff:session:' + session;
  await redis.bff.set(key, JSON.stringify(pair), 120);
  const old = await bff.profile(session);
  expect(old.current_role_id).toBeTruthy();
  const handle = await bff.switchTenant(session, target.id.tenant_id);
  expect(handle).not.toBe(session);
  expect(await redis.bff.get(key)).toBeNull();
  expect(await bff.profile(handle)).toMatchObject({
    membership_id: target.id.membership_id,
    current_role_id: null,
    context_version: '1',
  });
  await expect(sessions.subject(id, expected(old))).rejects.toMatchObject({ status: 409 });
  await expect(sessions.load(id)).rejects.toMatchObject({ status: 409 });
  const newKey = 'bff:session:' + handle;
  expect(await redis.bff.del(newKey, JSON.stringify(pair))).toBe(0);
  expect(await redis.bff.del(newKey, JSON.stringify(next))).toBe(1);
});

it('keeps the same membership’s Web selection when the miniapp switches and closes', async () => {
  const { sessions, member, id, roles } = await setup();
  member.productAdmin = true;
  member.adminVersion = 2n;
  const web = {
    ...id,
    client_type: 'WEB' as const,
    client_id: 'cli_00000000000040008000000000000001',
    sid: randomUUID(),
  };
  const admin = await sessions.load(web);
  expect(admin.current_role_id).toBeTruthy();
  expect(admin.permissions).toContain('region.create');
  const initial = await sessions.load(id);
  expect(initial.roles.map((role) => role.id).sort()).toEqual(roles.map((role) => role.id).sort());
  const first = await sessions.select(id, expected(initial), roles[0].id);
  const second = await sessions.select(id, expected(first), roles[1].id);
  expect(second.permissions).not.toContain('region.create');
  expect(await sessions.load(web)).toEqual(admin);
  await sessions.close(id, expected(second));
  await expect(sessions.subject(id, expected(second))).rejects.toMatchObject({ status: 409 });
  expect(await sessions.load(web)).toEqual(admin);
});
