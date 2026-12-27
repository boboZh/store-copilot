import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Controller, Get, Post } from '@nestjs/common';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { db, raw, redis } from './rbac-fixture';
import { AppModule } from '../src/app.module';
import { requestContext } from '../src/common/context/request-context';
import { PrismaService, Models } from '../src/infra/prisma/prisma.service';
import { RedisService } from '../src/infra/redis/redis.service';
import { ProtectedTransactions, WriteCommand } from '../src/modules/organization/write-transaction';
import { denied } from '../src/modules/permissions/authorization-errors';
import { Operation } from '../src/modules/permissions/catalog';
import { RequireOperation } from '../src/modules/permissions/operation.guard';
import { AuthorizationService, Subject } from '../src/modules/permissions/store-access.service';

const transactions = new ProtectedTransactions(db, new AuthorizationService());
const version = 9007199254740993n;
async function fixture(admin = false) {
  const tenantId = randomUUID(),
    membershipId = randomUUID(),
    accountId = randomUUID();
  await requestContext.runForTenant(tenantId, () => db.ensureTenant(tenantId));
  await raw.businessProfile.create({
    data: { tenantId, membershipId, accountId, accessStatus: 'ACTIVE', nameSnapshot: '测试甲' },
  });
  const role = admin
    ? await raw.roleDefinition.findFirstOrThrow({ where: { tenantId, kind: 'ADMIN' } })
    : await raw.roleDefinition.create({
        data: { tenantId, name: '自定义', kind: 'CUSTOM', status: 'ACTIVE' },
      });
  const roleId = role.id;
  const grantId = admin ? null : randomUUID();
  if (grantId) {
    await raw.rolePermission.createMany({
      data: ['region.update', 'region.read', 'region.status', 'role.create', 'role.update'].map(
        (permissionCode) => ({ tenantId, roleId, permissionCode }),
      ),
    });
    await raw.memberGrant.create({
      data: { tenantId, membershipId, id: grantId, roleId, status: 'ACTIVE' },
    });
    await raw.grantScope.create({ data: { tenantId, grantId, purpose: 'USE', kind: 'TENANT' } });
  }
  const actor: Subject = {
    tenantId,
    membershipId,
    accountId,
    roleId,
    grantId,
    contextVersion: version,
    clientId: 'cli_00000000000040008000000000000001',
    clientType: 'WEB',
    sessionRef: 'a'.repeat(64),
    adminVersion: 1n,
    membershipVersion: 1n,
    productAdmin: admin,
  };
  await raw.roleSession.create({
    data: {
      tenantId,
      membershipId,
      roleId,
      grantId,
      clientId: actor.clientId,
      sessionRef: actor.sessionRef,
      contextVersion: version,
      expiresAt: new Date(Date.now() + 600000),
    },
  });
  const id = randomUUID();
  if (!admin)
    await raw.region.create({ data: { tenantId, id, name: '原值', path: '/' + id + '/' } });
  const target = { kind: 'region', id } as const;
  const requestId = randomUUID();
  const run = <T>(work: () => Promise<T>) =>
    requestContext.run({ requestId }, () => {
      requestContext.setVerifiedSubject(actor);
      return work();
    });
  const mutate = async (tx: Models) => ({
    id,
    ...(await tx.region.updateMany({ where: { id }, data: { name: '新值' } })),
  });
  const logs = () => raw.systemAuditLog.findMany({ where: { tenantId } });
  const current = () => raw.region.findUniqueOrThrow({ where: { id } });
  return { actor, tenantId, requestId, run, target, mutate, logs, current };
}
afterEach(() => jest.restoreAllMocks());

@Controller('entry')
class EntryFixture {
  @Get('missing') missing() {
    return true;
  }
  @Get('unknown') @RequireOperation('unregistered' as Operation) unknown() {
    return true;
  }
  @Get('qualification') @RequireOperation('inspection.target.eligible') qualification() {
    return true;
  }
  @Get('wrong') @RequireOperation('inspection.create') wrong() {
    return true;
  }
  @Get('read') @RequireOperation('region.read') read() {
    return true;
  }
  @Post('deny/:id') @RequireOperation('grant.revoke') deny() {
    return true;
  }
}

it('enforces declarations, trusted subject, client and opaque session headers at the HTTP boundary', async () => {
  const { actor, logs, target } = await fixture();
  const ref = await Test.createTestingModule({ imports: [AppModule], controllers: [EntryFixture] })
    .overrideProvider(PrismaService)
    .useValue({ $transaction: db.$transaction.bind(db) })
    .overrideProvider(RedisService)
    .useValue({})
    .compile();
  const app = ref.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  let identity: Subject | undefined;
  app
    .getHttpAdapter()
    .getInstance()
    .addHook('onRequest', (_, reply, done) => {
      requestContext.run({ requestId: 'req-boundary' }, () => {
        if (identity) requestContext.setVerifiedSubject(identity);
        done();
      });
    });
  await app.init();
  try {
    const valid = { 'x-session-ref': actor.sessionRef, 'x-context-version': version.toString() };
    const get = (route: string, headers: Record<string, string> = valid) =>
      app.inject({ method: 'GET', url: '/entry/' + route, headers });
    for (const route of ['missing', 'unknown'])
      expect((await get(route)).json()).toMatchObject({
        code: 10003,
        details: { reason: 'PERMISSION_DENIED' },
      });
    expect((await get('read')).json()).toMatchObject({ code: 10002 });
    identity = actor;
    for (const route of ['wrong', 'qualification']) expect((await get(route)).statusCode).toBe(403);
    for (const headers of [
      {},
      { ...valid, 'x-session-ref': 'A'.repeat(64) },
      { ...valid, 'x-session-ref': 'b'.repeat(64) },
    ]) {
      const res = await get('read', headers);
      expect(res.json()).toMatchObject({
        code: 10005,
        requestId: 'req-boundary',
        details: { reason: 'SESSION_CHANGED' },
      });
      expect(res.headers['x-session-ref']).toBeUndefined();
      expect(res.headers['cache-control']).toBe('no-store');
    }
    for (const header of ['9007199254740992', '1e3', '-1', '']) {
      expect((await get('read', { ...valid, 'x-context-version': header })).json()).toMatchObject({
        code: 10005,
        details: { reason: 'ROLE_CONTEXT_CHANGED' },
      });
    }
    const ok = await get('read');
    expect(ok.statusCode).toBe(200);
    expect(ok.headers).toMatchObject({ ...valid, 'cache-control': 'no-store' });
    const deniedResponse = await app.inject({
      method: 'POST',
      url: '/entry/deny/' + target.id,
      headers: valid,
    });
    expect(deniedResponse.statusCode).toBe(403);
    expect(await logs()).toMatchObject([
      {
        requestId: 'req-boundary',
        action: 'grant.revoke',
        resourceId: target.id,
        metadata: { result: 'DENIED' },
      },
    ]);
  } finally {
    await app.close();
  }
});

it('lets a freshly verified ADMIN cover the first region and store without membership grants', async () => {
  const { actor, run, tenantId, logs } = await fixture(true);
  const root = randomUUID();
  await run(() =>
    transactions.write(
      { op: 'region.create', target: { kind: 'tenant', id: tenantId } },
      async (tx) => {
        await tx.region.create({
          data: { id: root, tenantId, name: '新根', path: '/' + root + '/' },
        });
        return { id: root, count: 1, affectedMembers: 0 };
      },
    ),
  );
  const createStore = () =>
    run(() =>
      transactions.write(
        { op: 'store.create', target: { kind: 'region', id: root } },
        async (tx) => {
          const store = await tx.store.create({
            data: {
              tenantId,
              regionId: root,
              name: '首店',
              storeCode: '001',
              lifecycleStage: 'REGULAR',
            },
          });
          return { id: store.id, count: 1, affectedMembers: 0 };
        },
      ),
    );
  await expect(createStore()).rejects.toMatchObject({
    details: { reason: 'ROLE_CONTEXT_CHANGED' },
  });
  // Simulate the subsequent /me refresh, which belongs to M4.
  actor.contextVersion++;
  await raw.roleSession.updateMany({
    where: { tenantId },
    data: { authzVersion: 2n, contextVersion: actor.contextVersion },
  });
  await expect(createStore()).resolves.toMatchObject({ replayed: false });
  expect(await raw.memberGrant.count({ where: { tenantId } })).toBe(0);
  expect(await raw.store.count({ where: { tenantId } })).toBe(1);
  expect(await logs()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        metadata: expect.objectContaining({
          before: null,
          affected_members: 0,
          after: expect.objectContaining({ name: '新根', status: 'ACTIVE' }),
        }),
      }),
      expect.objectContaining({
        metadata: expect.objectContaining({
          before: null,
          affected_members: 0,
          after: expect.objectContaining({ name: '首店', regionId: root }),
        }),
      }),
    ]),
  );
});

it('preserves 404, blocks context rebinding, and rechecks current grants on reads', async () => {
  const { actor, run, target, tenantId } = await fixture();
  const read = (id: string) =>
    run(() =>
      transactions.read({ op: 'region.read', target: { ...target, id } }, async (tx, checked) => {
        expect(() => requestContext.setVerifiedSubject({ ...actor, productAdmin: true })).toThrow();
        return tx.region.findUnique({ where: { id: checked.id } });
      }),
    );
  expect(await read(target.id)).toMatchObject({ name: '原值' });
  await expect(read((await fixture()).target.id)).rejects.toMatchObject({ status: 404 });
  await raw.rolePermission.deleteMany({
    where: { tenantId, roleId: actor.roleId, permissionCode: 'region.read' },
  });
  await expect(read(target.id)).rejects.toMatchObject({ code: 10003 });
});

it('writes one restricted denial after rollback without the submitted data or a success receipt', async () => {
  const { actor, run, requestId, target, mutate, logs, current } = await fixture();
  const invalidate = jest.spyOn(redis, 'invalidateScopes');
  await expect(
    run(() =>
      transactions.write(
        {
          op: 'region.update',
          target,
          payload: { phone: '13300000000', token: 'secret', url: 'https://invalid.test' },
        },
        async (tx) => {
          await mutate(tx);
          denied('BUSINESS_CONDITION_DENIED');
        },
      ),
    ),
  ).rejects.toMatchObject({ code: 10003 });
  expect((await current()).name).toBe('原值');
  expect(invalidate).not.toHaveBeenCalled();
  const entries = await logs();
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({
    operatorMembershipId: actor.membershipId,
    operatorAccountId: actor.accountId,
    operatorNameSnapshot: '测试甲',
    requestId,
    resourceId: target.id,
    action: 'region.update',
    idempotencyKey: null,
  });
  expect(entries[0].metadata).toEqual({ result: 'DENIED', reason: 'BUSINESS_CONDITION_DENIED' });
});

it('does not retry P2034 or publish partial writes and rolls back zero-row CAS', async () => {
  const { run, target, mutate, logs, current } = await fixture();
  const write = jest.fn(async (tx: Models) => {
    await mutate(tx);
    throw new Prisma.PrismaClientKnownRequestError('conflict', {
      code: 'P2034',
      clientVersion: Prisma.prismaVersion.client,
    });
  });
  const command = { op: 'region.update', target } as const;
  const conflict = { code: 10005, details: { reason: 'REVISION_CONFLICT' } };
  await expect(run(() => transactions.write(command, write))).rejects.toMatchObject(conflict);
  expect(write).toHaveBeenCalledTimes(1);
  await expect(
    run(() => transactions.write(command, async (tx) => ({ ...(await mutate(tx)), count: 0 }))),
  ).rejects.toMatchObject(conflict);
  expect((await current()).name).toBe('原值');
  expect(await logs()).toEqual([]);
});

it('commits scope and audit together before cache failure and rejects the stale context', async () => {
  const { run, tenantId, target, logs, current } = await fixture();
  let committed = false;
  const invalidate = jest.spyOn(redis, 'invalidateScopes').mockImplementationOnce(async () => {
    committed = (await current()).status === 'DISABLED' && (await logs()).length === 1;
    throw new Error('Redis unavailable');
  });
  const update = () =>
    run(() =>
      transactions.write({ op: 'region.status', target }, async (tx) => ({
        id: target.id,
        ...(await tx.region.updateMany({
          where: { id: target.id, status: 'ACTIVE' },
          data: { status: 'DISABLED' },
        })),
        affectedMembers: 1,
        before: { status: 'ACTIVE' },
        after: { status: 'DISABLED' },
      })),
    );
  await expect(update()).resolves.toEqual({ id: target.id, replayed: false });
  expect(committed).toBe(true);
  expect(invalidate).toHaveBeenCalledTimes(1);
  expect(await logs()).toMatchObject([
    {
      metadata: { before: { status: 'ACTIVE' }, after: { status: 'DISABLED' }, authz_version: '2' },
    },
  ]);
  expect(await raw.tenantAuthz.findUnique({ where: { tenantId } })).toMatchObject({ version: 2n });
  await expect(update()).rejects.toMatchObject({
    code: 10005,
    details: { reason: 'ROLE_CONTEXT_CHANGED' },
  });
  expect(await logs()).toHaveLength(1);
});

it('validates If-Match after locking and enforces key, digest, visibility and reauthorization on replay', async () => {
  const { actor, run, tenantId, logs } = await fixture();
  const target = { kind: 'resource', id: tenantId } as const;
  const resolve = async () => ({
    tenantId,
    id: target.id,
    revision: version,
    permitted: true,
    storeIds: [],
  });
  const id = randomUUID();
  const work = jest.fn(async (tx: Models) => {
    await tx.roleDefinition.create({
      data: { tenantId, id, kind: 'CUSTOM', status: 'ACTIVE', name: '测试' },
    });
    return { id, count: 1 };
  });
  const update: WriteCommand = { op: 'role.update', target, resolve };
  await expect(run(() => transactions.write(update, work))).rejects.toMatchObject({ status: 400 });
  await expect(
    run(() => transactions.write({ ...update, ifMatch: '"1"' }, work)),
  ).rejects.toMatchObject({ code: 10005 });
  const create: WriteCommand = {
    op: 'role.create',
    target,
    resolve,
    payload: { permissions: [], name: '测试' },
    canReplay: async (_, resource) => resource === id,
  };
  await expect(run(() => transactions.write(create, work))).rejects.toMatchObject({ status: 400 });
  const idempotencyKey = randomUUID();
  const keyed = { ...create, idempotencyKey };
  await expect(run(() => transactions.write(keyed, work))).resolves.toEqual({
    id,
    replayed: false,
  });
  actor.contextVersion++;
  await raw.roleSession.updateMany({
    where: { tenantId },
    data: { authzVersion: 2n, contextVersion: actor.contextVersion },
  });
  await expect(
    run(() => transactions.write({ ...keyed, payload: { name: '测试', permissions: [] } }, work)),
  ).resolves.toEqual({ id, replayed: true });
  await expect(
    run(() => transactions.write({ ...keyed, payload: { name: '另一个' } }, work)),
  ).rejects.toMatchObject({ code: 10005 });
  await expect(
    run(() => transactions.write({ ...keyed, canReplay: async () => false }, work)),
  ).rejects.toMatchObject({ status: 404 });
  await raw.rolePermission.deleteMany({
    where: { tenantId, roleId: actor.roleId, permissionCode: 'role.create' },
  });
  await expect(run(() => transactions.write(keyed, work))).rejects.toMatchObject({ code: 10003 });
  expect(work).toHaveBeenCalledTimes(1);
  expect(await logs()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        idempotencyKey,
        resourceId: id,
        metadata: expect.objectContaining({
          request_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
        }),
      }),
      expect.objectContaining({
        idempotencyKey: null,
        metadata: { result: 'DENIED', reason: 'PERMISSION_DENIED' },
      }),
    ]),
  );
});

it('waits behind a real revocation and never executes the stale write', async () => {
  const { run, tenantId, target, mutate, logs, current } = await fixture();
  const work = jest.fn(mutate);
  let pending: Promise<unknown> | undefined;
  await raw.$transaction(async (tx) => {
    await tx.tenantAuthz.update({ where: { tenantId }, data: { version: { increment: 1 } } });
    await tx.memberGrant.updateMany({
      where: { tenantId },
      data: { status: 'REVOKED', revokedAt: new Date() },
    });
    pending = run(() => transactions.write({ op: 'region.update', target }, work)).catch(
      (error: unknown) => error,
    );
    // Confirm the second connection reached the tenant lock before releasing the first.
    for (let attempt = 0; attempt < 100; attempt++) {
      const [row] = await tx.$queryRaw<{ blocked: boolean }[]>`SELECT EXISTS (
        SELECT FROM pg_locks WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))
      ) AS blocked`;
      if (row.blocked) return;
      await delay(15);
    }
    throw new Error('未观察到等待租户锁的并发事务');
  });
  expect(await pending).toMatchObject({ code: 10005, details: { reason: 'REVISION_CONFLICT' } });
  expect(work).not.toHaveBeenCalled();
  expect((await current()).name).toBe('原值');
  expect(await logs()).toEqual([]);
});

it('replays an authorized copy after a source rename but checks revision on a new key', async () => {
  const { actor, run, tenantId, logs } = await fixture(true);
  const source = await raw.roleDefinition.create({
    data: { tenantId, kind: 'CUSTOM', name: '来源', status: 'ACTIVE' },
  });
  const target = { kind: 'resource', id: source.id } as const;
  const command: WriteCommand = {
    op: 'role.copy',
    target,
    ifMatch: '"1"',
    payload: { name: '副本', permissions: [] },
    idempotencyKey: randomUUID(),
    resolve: async (tx) => {
      const { id, revision } = await tx.roleDefinition.findFirstOrThrow({
        where: { id: source.id },
      });
      return { tenantId, id, revision, permitted: true, storeIds: [] };
    },
    canReplay: async (tx, id) => !!(await tx.roleDefinition.findFirst({ where: { id } })),
  };
  const copy = jest.fn(async (tx: Models) => {
    const { id } = await tx.roleDefinition.create({
      data: { tenantId, name: '副本', kind: 'CUSTOM', status: 'ACTIVE' },
    });
    return { id, count: 1 };
  });
  const submit = (changes: Partial<WriteCommand> = {}) =>
    run(() => transactions.write({ ...command, ...changes }, copy));
  const { id } = await submit();
  await raw.roleDefinition.updateMany({
    where: { tenantId, id: source.id },
    data: { name: '改名', revision: { increment: 1 } },
  });
  await raw.tenantAuthz.update({ where: { tenantId }, data: { version: { increment: 1 } } });
  await expect(submit()).rejects.toMatchObject({ details: { reason: 'ROLE_CONTEXT_CHANGED' } });
  actor.contextVersion++;
  await raw.roleSession.updateMany({
    where: { tenantId },
    data: { authzVersion: 3n, contextVersion: actor.contextVersion },
  });
  await expect(submit()).resolves.toEqual({ id, replayed: true });
  await expect(submit({ ifMatch: '"2"' })).rejects.toMatchObject({ code: 10005 });
  await expect(submit({ idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: 10005 });
  await expect(submit({ canReplay: async () => false })).rejects.toMatchObject({ status: 404 });
  expect(copy).toHaveBeenCalledTimes(1);
  expect(await logs()).toHaveLength(1);
});

it('audits the persisted scopes before and after swapping USE and ASSIGN', async () => {
  const { run, tenantId, actor, logs } = await fixture(true);
  const role = await raw.roleDefinition.findFirstOrThrow({ where: { tenantId, kind: 'PRESET' } });
  const region = await raw.region.create({
    data: { tenantId, name: '区域', path: '/' + randomUUID() + '/' },
  });
  const { id } = await raw.memberGrant.create({
    data: { tenantId, roleId: role.id, membershipId: actor.membershipId, status: 'ACTIVE' },
  });
  const scopes = [
    { purpose: 'USE', kind: 'REGION', regionId: region.id, storeId: null },
    { purpose: 'ASSIGN', kind: 'TENANT', regionId: null, storeId: null },
  ];
  await raw.grantScope.createMany({
    data: scopes.map((scope) => ({ ...scope, tenantId, grantId: id })),
  });
  const swapped = scopes.map((scope) => ({
    ...scope,
    purpose: scope.purpose === 'USE' ? 'ASSIGN' : 'USE',
  }));
  await run(() =>
    transactions.write(
      {
        op: 'grant.update',
        target: { kind: 'resource', id },
        ifMatch: '"1"',
        resolve: async () => ({ tenantId, id, revision: 1n, permitted: true, storeIds: [] }),
        relatedMembershipIds: [actor.membershipId],
      },
      async (tx) => {
        await tx.grantScope.deleteMany({ where: { grantId: id } });
        await tx.grantScope.createMany({
          data: swapped.map((scope) => ({ ...scope, tenantId, grantId: id })),
        });
        const { count } = await tx.memberGrant.updateMany({
          where: { id, revision: 1n },
          data: { revision: { increment: 1 } },
        });
        return { id, count };
      },
    ),
  );
  expect(await logs()).toMatchObject([
    {
      targetMembershipId: actor.membershipId,
      metadata: {
        before: { roleId: role.id, revision: '1', scopes: expect.arrayContaining(scopes) },
        after: { roleId: role.id, revision: '2', scopes: expect.arrayContaining(swapped) },
        affected_members: 1,
      },
    },
  ]);
});

it('rolls back a missing audit target instead of committing an empty success', async () => {
  const { run, tenantId, logs } = await fixture(true);
  await expect(
    run(() =>
      transactions.write(
        { op: 'region.create', target: { kind: 'tenant', id: tenantId } },
        async (tx) => {
          await tx.region.create({
            data: { tenantId, name: '未提交', path: '/' + randomUUID() + '/' },
          });
          return { id: randomUUID(), count: 1, affectedMembers: 0 };
        },
      ),
    ),
  ).rejects.toThrow();
  expect(await raw.region.count({ where: { tenantId } })).toBe(0);
  expect(await logs()).toEqual([]);
});

it('records the role name and distinct delegation edges without copying request data', async () => {
  const { run, tenantId, logs } = await fixture(true);
  const create = (name: string) =>
    raw.roleDefinition.create({
      data: { tenantId, name, kind: 'CUSTOM', status: 'ACTIVE' },
    });
  const { id } = await create('原名');
  const { id: targetRoleId } = await create('其他');
  await raw.delegatedRole.create({
    data: { tenantId, sourceRoleId: id, targetRoleId, kind: 'ASSIGN' },
  });
  await run(() =>
    transactions.write(
      {
        op: 'role.update',
        target: { kind: 'resource', id },
        ifMatch: '"1"',
        resolve: async () => ({ tenantId, id, permitted: true, revision: 1n, storeIds: [] }),
        payload: { name: '新名', token: 'not-for-audit' },
      },
      async (tx) => ({
        id,
        ...(await tx.roleDefinition.updateMany({
          where: { id, revision: 1n },
          data: { name: '新名', revision: { increment: 1 } },
        })),
      }),
    ),
  );
  const entries = await logs();
  expect(entries).toMatchObject([
    {
      metadata: {
        before: { name: '原名', revision: '1', delegatedRoles: [{ kind: 'ASSIGN', targetRoleId }] },
        after: { name: '新名', revision: '2', delegatedRoles: [{ kind: 'ASSIGN', targetRoleId }] },
      },
    },
  ]);
  expect(JSON.stringify(entries[0].metadata)).not.toContain('not-for-audit');
});

it.each(['delegation.update', 'departure.complete'] as const)(
  'binds the tenant-scoped %s to the actual versioned resource and rolls back mismatched IDs',
  async (op) => {
    const { run, actor, tenantId, logs } = await fixture(true);
    const id = randomUUID();
    const membershipId = randomUUID();
    await raw.businessProfile.create({
      data: {
        tenantId,
        membershipId,
        accountId: randomUUID(),
        nameSnapshot: '成员',
        accessStatus: 'LEAVING',
      },
    });
    if (op === 'delegation.update') {
      await raw.roleDefinition.create({
        data: { tenantId, id, name: '受托角色', kind: 'CUSTOM', status: 'ACTIVE' },
      });
    } else {
      await raw.departure.create({
        data: {
          tenantId,
          id,
          membershipId,
          mode: 'NORMAL',
          status: 'OPEN',
          startedAt: new Date(),
          startedBy: actor.membershipId,
        },
      });
    }
    const command: WriteCommand = {
      op,
      target: { kind: 'tenant', id: tenantId },
      tenantResourceId: id,
      ifMatch: '"1"',
      relatedMembershipIds: [membershipId],
    };
    const submit = (resultId: string, changes: Partial<WriteCommand> = {}) =>
      run(() =>
        transactions.write({ ...command, ...changes }, async (tx, checked) => {
          expect(checked.id).toBe(id);
          const where = { id: checked.id, revision: 1n };
          const revision = { increment: 1 };
          if (op === 'delegation.update') {
            await tx.delegatedPermission.create({
              data: { tenantId, sourceRoleId: id, permissionCode: 'store.read' },
            });
            return {
              id: resultId,
              ...(await tx.roleDefinition.updateMany({ where, data: { revision } })),
            };
          }
          return {
            id: resultId,
            ...(await tx.departure.updateMany({
              where,
              data: {
                revision,
                status: 'DONE',
                completedAt: new Date(),
                completedBy: actor.membershipId,
                result: { done: true },
              },
            })),
          };
        }),
      );
    await expect(submit(id, { tenantResourceId: undefined })).rejects.toMatchObject({
      status: 400,
    });
    const other = await fixture(true);
    const otherId =
      op === 'delegation.update'
        ? other.actor.roleId
        : (
            await raw.departure.create({
              data: {
                tenantId: other.tenantId,
                membershipId: other.actor.membershipId,
                mode: 'NORMAL',
                status: 'OPEN',
                startedBy: other.actor.membershipId,
                startedAt: new Date(),
              },
            })
          ).id;
    await expect(submit(id, { tenantResourceId: otherId })).rejects.toMatchObject({
      code: 'P2025',
    });
    await expect(submit(id, { ifMatch: '"2"' })).rejects.toMatchObject({ code: 10005 });
    await expect(submit(randomUUID())).rejects.toThrow('管理审计目标不一致');
    expect(await logs()).toEqual([]);
    await expect(submit(id)).resolves.toEqual({ id, replayed: false });
    expect(await logs()).toMatchObject([
      {
        resourceId: id,
        metadata: {
          before: { revision: '1' },
          after: {
            revision: '2',
            ...(op === 'delegation.update'
              ? { grantablePermissions: ['store.read'] }
              : { status: 'DONE' }),
          },
        },
      },
    ]);
  },
);

it('requires an explicit impact count for organization changes with no derived count', async () => {
  const { run, target, current, mutate, logs } = await fixture();
  const submit = (affectedMembers?: number) =>
    run(() =>
      transactions.write({ op: 'region.update', target }, async (tx) => ({
        ...(await mutate(tx)),
        affectedMembers,
      })),
    );
  await expect(submit()).rejects.toThrow('缺少有效的审计影响人数');
  await expect(submit(-1)).rejects.toThrow('缺少有效的审计影响人数');
  expect((await current()).name).toBe('原值');
  expect(await logs()).toEqual([]);
  await submit(0);
  expect(await logs()).toMatchObject([{ metadata: { affected_members: 0 } }]);
});

it('records the impact of replacing default duties from the domain update', async () => {
  const { actor, run, tenantId, logs } = await fixture(true);
  const previous = randomUUID();
  await raw.businessProfile.create({
    data: {
      tenantId,
      membershipId: previous,
      accountId: randomUUID(),
      nameSnapshot: '原成员',
      accessStatus: 'ACTIVE',
    },
  });
  const region = await raw.region.create({
    data: { tenantId, name: '根', path: '/' + randomUUID() + '/' },
  });
  const { id } = await raw.store.create({
    data: {
      tenantId,
      name: '门店',
      storeCode: '001',
      status: 'ACTIVE',
      regionId: region.id,
      lifecycleStage: 'REGULAR',
    },
  });
  await raw.storeDefault.create({
    data: {
      tenantId,
      storeId: id,
      assigneeMembershipId: previous,
      assigneeNameSnapshot: '原执行人',
      reviewerMembershipId: previous,
      reviewerNameSnapshot: '原复核人',
    },
  });
  await run(() =>
    transactions.write(
      {
        op: 'store.default.update',
        target: { kind: 'store', id },
        relatedMembershipIds: [previous],
        ifMatch: '"1"',
        loadRevision: async (tx) =>
          (await tx.storeDefault.findFirstOrThrow({ where: { storeId: id } })).revision,
      },
      async (tx) => {
        const { count } = await tx.storeDefault.updateMany({
          where: { storeId: id, revision: 1n },
          data: {
            assigneeMembershipId: actor.membershipId,
            assigneeNameSnapshot: '测试甲',
            reviewerMembershipId: null,
            reviewerNameSnapshot: null,
            revision: { increment: 1 },
          },
        });
        return { id, count, affectedMembers: 2 };
      },
    ),
  );
  expect(await logs()).toMatchObject([
    {
      metadata: {
        affected_members: 2,
        before: {
          assigneeMembershipId: previous,
          assigneeNameSnapshot: '原执行人',
          reviewerMembershipId: previous,
          reviewerNameSnapshot: '原复核人',
        },
        after: {
          assigneeMembershipId: actor.membershipId,
          assigneeNameSnapshot: '测试甲',
          reviewerMembershipId: null,
          reviewerNameSnapshot: null,
        },
      },
    },
  ]);
});
