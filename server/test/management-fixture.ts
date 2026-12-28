import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from '../src/app.module';
import { requestContext } from '../src/common/context/request-context';
import type { Subject } from '../src/modules/permissions/store-access.service';
import { db, raw } from './rbac-fixture';

export async function managementApp() {
  const ref = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = ref.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  const identities = new Map<string, Subject>();
  app
    .getHttpAdapter()
    .getInstance()
    .addHook('onRequest', (request, _reply, done) => {
      const requestId = request.id;
      requestContext.run({ requestId }, () => {
        requestContext.setVerifiedSubject(
          identities.get(String(request.headers['x-session-ref']))!,
        );
        done();
      });
    });
  await app.init();
  function call(
    actor: Subject,
    method: 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    payload?: object,
    headers: Record<string, string> = {},
  ) {
    identities.set(actor.sessionRef, actor);
    return app.inject({
      method,
      url,
      payload,
      headers: {
        'x-session-ref': actor.sessionRef,
        'x-context-version': actor.contextVersion.toString(),
        ...headers,
      },
    });
  }
  return { app, call };
}

export async function managementTenant(permissions: string[], delegateAccountId?: string) {
  const tenantId = randomUUID();
  await requestContext.runForTenant(tenantId, () => db.ensureTenant(tenantId));
  async function person(accountId: string = randomUUID()) {
    const membershipId = randomUUID();
    await raw.businessProfile.create({
      data: { tenantId, membershipId, accountId, accessStatus: 'ACTIVE', nameSnapshot: '测试甲' },
    });
    return { membershipId, accountId };
  }
  async function custom(name: string, codes: string[] = []) {
    const { id } = await raw.roleDefinition.create({
      data: { tenantId, name, status: 'ACTIVE', kind: 'CUSTOM' },
    });
    if (codes.length)
      await raw.rolePermission.createMany({
        data: codes.map((permissionCode) => ({ tenantId, roleId: id, permissionCode })),
      });
    return id;
  }
  async function region(name: string) {
    const id = randomUUID();
    await raw.region.create({ data: { tenantId, id, path: '/' + id + '/', name } });
    return id;
  }
  const west = await region('西区'),
    east = await region('东区');
  async function hold(roleId: string, regionIds: string[], membershipId?: string) {
    const { id } = await raw.memberGrant.create({
      data: {
        tenantId,
        roleId,
        membershipId: membershipId ?? (await person()).membershipId,
        status: 'ACTIVE',
      },
    });
    await raw.grantScope.createMany({
      data: regionIds.map((regionId) => ({
        tenantId,
        grantId: id,
        regionId,
        kind: 'REGION',
        purpose: 'USE',
      })),
    });
    return id;
  }
  const selected = await custom('委派管理', permissions);
  async function session(admin: boolean) {
    const member = await person(admin ? undefined : delegateAccountId);
    const roleId = admin
      ? (await raw.roleDefinition.findFirstOrThrow({ where: { tenantId, kind: 'ADMIN' } })).id
      : selected;
    const grantId = admin ? null : await hold(roleId, [west, east], member.membershipId);
    const row = {
      tenantId,
      membershipId: member.membershipId,
      clientId: 'cli_00000000000040008000000000000001',
      sessionRef: randomUUID().replaceAll('-', '').repeat(2),
      roleId,
      grantId,
      contextVersion: 1n,
    };
    await raw.roleSession.create({ data: { ...row, expiresAt: new Date(Date.now() + 600000) } });
    const actor: Subject = {
      ...member,
      ...row,
      clientType: 'WEB',
      productAdmin: admin,
      adminVersion: 1n,
      membershipVersion: 1n,
    };
    return actor;
  }
  async function refresh(actor: Subject) {
    const { version } = await raw.tenantAuthz.findUniqueOrThrow({ where: { tenantId } });
    actor.contextVersion++;
    await raw.roleSession.updateMany({
      where: { tenantId, sessionRef: actor.sessionRef },
      data: { authzVersion: version, contextVersion: actor.contextVersion },
    });
  }
  const admin = await session(true),
    delegate = await session(false);
  return { tenantId, admin, delegate, selected, person, region, custom, hold, west, east, refresh };
}
