import { randomUUID } from 'node:crypto';
import { db, raw } from './rbac-fixture';
import { requestContext } from '../src/common/context/request-context';
import { Models } from '../src/infra/prisma/prisma.service';
import { storeWhere } from '../src/infra/prisma/store-scope';
import { catalog, builtins } from '../src/modules/permissions/catalog';
import {
  Duty,
  localCandidates,
  taskDuties,
  verifyMembers,
  VerifiedMember,
} from '../src/modules/permissions/eligibility';
import {
  AuthorizationService,
  entryOperation,
  Subject,
} from '../src/modules/permissions/store-access.service';

const auth = new AuthorizationService();
const tenantId = randomUUID(),
  membershipId = randomUUID(),
  accountId = randomUUID();
const [root, child, neighbor, a, b, c, first, second, grantA, grantB] = Array.from(
  { length: 10 },
  () => randomUUID(),
);
const actor: Subject = {
  tenantId,
  membershipId,
  accountId,
  roleId: first,
  grantId: grantA,
  clientType: 'WECHAT_MINI',
  clientId: 'cli_00000000000040008000000000000002',
  sessionRef: '3'.repeat(64),
  contextVersion: 1n,
  productAdmin: false,
  adminVersion: 1n,
  membershipVersion: 1n,
};
const member = { membershipId, accountId };
const verified: VerifiedMember = {
  ...member,
  membershipStatus: 'ACTIVE',
  accountStatus: 'ACTIVE',
  membershipVersion: 1n,
};
const inTenant = <T>(work: () => PromiseLike<T>) =>
  requestContext.runForTenant(tenantId, work, member);
const read = <T>(work: (tx: Models) => Promise<T>) =>
  inTenant(() => db.$transaction(work, { isolationLevel: 'RepeatableRead' }));

beforeAll(() =>
  inTenant(async () => {
    await db.ensureTenant(tenantId);
    await db.$transaction(async (tx) => {
      await tx.businessProfile.create({
        data: { tenantId, ...member, nameSnapshot: '测试', accessStatus: 'ACTIVE' },
      });
      await tx.region.createMany({
        data: [
          { tenantId, id: root, name: '根', path: '/' + root + '/' },
          { tenantId, id: child, parentId: root, name: '子', path: '/' + root + '/' + child + '/' },
          { tenantId, id: neighbor, name: '相邻', path: '/' + root + '1/' },
        ],
      });
      await tx.store.createMany({
        data: [
          [a, child],
          [b, neighbor],
          [c, root],
        ].map(([id, regionId]) => ({
          id,
          regionId,
          tenantId,
          storeCode: id,
          name: '门店',
          lifecycleStage: 'REGULAR' as const,
          status: id === c ? ('DISABLED' as const) : ('ACTIVE' as const),
        })),
      });
      await tx.roleDefinition.createMany({
        data: [first, second].map((id) => ({
          id,
          tenantId,
          name: '店长',
          kind: 'CUSTOM',
          status: 'ACTIVE',
        })),
      });
      await tx.rolePermission.createMany({
        data: [
          ...[
            'inspection.create',
            'sop.read',
            'action.read',
            'action.rectify.execute',
            'store.read',
            'rule.read',
          ].map((permissionCode) => ({ tenantId, permissionCode, roleId: first })),
          { tenantId, permissionCode: 'action.read', roleId: second },
        ],
      });
      await tx.memberGrant.createMany({
        data: [
          [grantA, first],
          [grantB, second],
        ].map(([id, roleId]) => ({ tenantId, id, roleId, membershipId, status: 'ACTIVE' })),
      });
      await tx.grantScope.createMany({
        data: [
          { tenantId, grantId: grantA, purpose: 'USE', kind: 'REGION', regionId: root },
          { tenantId, grantId: grantA, purpose: 'ASSIGN', kind: 'STORE', storeId: b },
          { tenantId, grantId: grantB, purpose: 'USE', kind: 'STORE', storeId: b },
        ],
      });
      await tx.roleSession.create({
        data: {
          tenantId,
          membershipId,
          clientId: actor.clientId,
          sessionRef: actor.sessionRef,
          roleId: first,
          grantId: grantA,
          expiresAt: new Date(Date.now() + 600000),
        },
      });
    });
  }),
);

it('projects one selected grant into equivalent Prisma and fixed SQL filters before and after a rename', async () => {
  for (const name of ['督导', '无关名称']) {
    await raw.roleDefinition.updateMany({ where: { tenantId, id: first }, data: { name } });
    await read(async (tx) => {
      const plan = await auth.scope(tx, actor, 'inspection.create');
      const stores = await tx.store.findMany({ where: storeWhere(plan) });
      expect(stores.map((x) => x.id)).toEqual([a]);
      expect(await db.scopedStoreIds(plan)).toEqual([a]);
      await auth.require(tx, actor, 'inspection.create', { kind: 'store', id: a });
      await expect(
        auth.require(tx, actor, 'inspection.create', { kind: 'store', id: b }),
      ).rejects.toMatchObject({ code: 20001 });
      await expect(
        auth.require(tx, { ...actor, grantId: grantB, roleId: second }, 'inspection.create', {
          kind: 'store',
          id: b,
        }),
      ).rejects.toMatchObject({ code: 10005 });
      await expect(
        auth.scope(tx, { ...actor, clientType: 'WEB' }, 'rule.read'),
      ).rejects.toMatchObject({ code: 10003 });
      const structural = await auth.scope(tx, { ...actor, clientType: 'WEB' }, 'store.read');
      expect(await db.scopedStoreIds(structural)).toEqual([a, c].sort());
    });
  }
});

it('requires complete and nonempty resource evidence, workflow conditions and every source', () =>
  read(async (tx) => {
    const target = { kind: 'resource' as const, id: randomUUID() };
    const check = (storeIds: string[], permitted = true) =>
      auth.require(tx, actor, 'sop.read', target, async () => ({
        tenantId,
        id: target.id,
        storeIds,
        permitted,
        revision: 4n,
      }));
    await expect(check([a, a])).resolves.toMatchObject({ revision: 4n });
    await expect(check([a, b])).rejects.toMatchObject({ code: 20001 });
    await expect(check([])).rejects.toMatchObject({ code: 10003 });
    await expect(check([a], false)).rejects.toMatchObject({ code: 10003 });
    await expect(check([randomUUID()])).rejects.toMatchObject({ status: 404 });
    await expect(auth.require(tx, actor, 'sop.read', target)).rejects.toMatchObject({
      code: 10003,
    });
  }));

it('never combines two grants for candidate duties, even for an offline member', async () => {
  const people = await inTenant(() => verifyMembers([member], async () => [verified]));
  const eligible = (stores: string[]) =>
    read((tx) => auth.eligible(tx, people, taskDuties.COMPLIANCE_FIX.execute, stores));
  expect(await eligible([a])).toEqual([member]);
  expect(await eligible([b])).toEqual([]);
  expect(await eligible([c])).toEqual([]);
  await raw.rolePermission.create({
    data: { tenantId, roleId: second, permissionCode: 'action.rectify.execute' },
  });
  expect(await eligible([b])).toEqual([member]);
  expect(await eligible([a, b])).toEqual([]);
  const scope = await raw.grantScope.create({
    data: { tenantId, grantId: grantA, kind: 'STORE', purpose: 'USE', storeId: b },
  });
  expect(await eligible([a, b])).toEqual([member]);
  await raw.grantScope.delete({ where: { tenantId_id: { tenantId, id: scope.id } } });
  expect(await eligible([a, b])).toEqual([]);
});

it('distinguishes direct inspection SOP duties from single-store and multi-store promotions', async () => {
  const tenantId = randomUUID();
  const person = { membershipId: randomUUID(), accountId: randomUUID() };
  const { INSPECTION: direct, PROMOTED: promoted } = taskDuties.SOP_SUGGESTION;
  await requestContext.runForTenant(tenantId, async () => {
    await db.ensureTenant(tenantId);
    const people = await verifyMembers([person], async () => [{ ...verified, ...person }]);
    await db.$transaction(async (tx) => {
      const region = await tx.region.create({
        data: { tenantId, name: '根', path: '/' + randomUUID() + '/' },
      });
      const main = randomUUID(),
        other = randomUUID();
      await tx.store.createMany({
        data: [main, other].map((id) => ({
          tenantId,
          id,
          regionId: region.id,
          storeCode: id,
          name: '门店',
          lifecycleStage: 'REGULAR' as const,
        })),
      });
      await tx.businessProfile.create({
        data: { tenantId, ...person, nameSnapshot: '测试', accessStatus: 'ACTIVE' },
      });
      const eligible = (duty: Duty, stores: string[] = [main]) =>
        auth.eligible(tx, people, duty, stores);
      const cover = (grantId: string, storeId: string) =>
        tx.grantScope.create({
          data: { tenantId, grantId, purpose: 'USE', kind: 'STORE', storeId },
        });
      async function grant(roleId: string, storeId: string) {
        const { id } = await tx.memberGrant.create({
          data: { tenantId, membershipId: person.membershipId, roleId, status: 'ACTIVE' },
        });
        await cover(id, storeId);
        return id;
      }
      const preset = (builtinCode: keyof typeof builtins) =>
        tx.roleDefinition.findFirstOrThrow({ where: { builtinCode } });

      await grant((await preset('STAFF')).id, main);
      expect(await localCandidates(tx, direct.execute, [main])).toEqual([person]);
      expect(await eligible(direct.execute)).toEqual([person]);
      expect(await eligible(direct.executeHandover)).toEqual([]);
      expect(await eligible(direct.reviewHandover)).toEqual([]);
      expect(await eligible(promoted.execute)).toEqual([]);

      await grant((await preset('DIRECTOR')).id, main);
      expect(await eligible(direct.reviewHandover)).toEqual([person]);
      expect(await eligible(direct.poolReview)).toEqual([]);
      expect(await eligible(promoted.reviewHandover)).toEqual([]);
      expect(await eligible(promoted.poolReview)).toEqual([]);

      const supervisor = await grant((await preset('SUPERVISOR')).id, main);
      expect(await eligible(direct.poolReview)).toEqual([person]);
      expect(await eligible(promoted.execute)).toEqual([person]);
      expect(await eligible(promoted.poolReview)).toEqual([person]);

      const copy = await tx.roleDefinition.create({
        data: { tenantId, kind: 'CUSTOM', name: '提报接任', status: 'ACTIVE' },
      });
      await tx.rolePermission.createMany({
        data: [
          'action.read',
          'sop.read',
          'sop.task.receive',
          'handover.assignee.receive',
          'handover.reviewer.receive',
        ].map((permissionCode) => ({ tenantId, roleId: copy.id, permissionCode })),
      });
      await grant(copy.id, other);
      expect(await eligible(promoted.execute, [other])).toEqual([person]);
      expect(await eligible(promoted.poolReview, [other])).toEqual([]);
      expect(await eligible(promoted.reviewHandover, [other])).toEqual([]);
      await tx.rolePermission.create({
        data: { tenantId, roleId: copy.id, permissionCode: 'sop.review' },
      });

      // Each source independently qualifies, but the two grants cannot be combined.
      const duties = Object.values(promoted);
      for (const duty of duties) {
        expect(await eligible(duty, [other])).toEqual([person]);
        expect(await eligible(duty, [main, other])).toEqual([]);
      }
      await cover(supervisor, other);
      for (const duty of duties) {
        expect(await eligible(duty, [main, other])).toEqual([person]);
      }
      expect(await eligible(direct.execute, [main, other])).toEqual([]);
    });
  });
});

it('checks every preset vector and its renamed copy against all 83 definitions', async () => {
  const roles = await raw.roleDefinition.findMany({
    where: { tenantId, kind: 'PRESET' },
    include: { rolePermissions: true },
  });
  expect(roles).toHaveLength(5);
  for (const role of roles) {
    const copy = await raw.roleDefinition.create({
      data: { tenantId, kind: 'CUSTOM', name: '副本' + role.id, status: 'ACTIVE' },
    });
    await raw.rolePermission.createMany({
      data: role.rolePermissions.map(({ permissionCode }) => ({
        tenantId,
        roleId: copy.id,
        permissionCode,
      })),
    });
    const edges = await raw.rolePermission.findMany({ where: { tenantId, roleId: copy.id } });
    expect(builtins).toHaveProperty(role.builtinCode!);
    for (const row of catalog) {
      expect(edges.some((edge) => edge.permissionCode === row.code)).toBe(
        row.roles.some((r) => r === role.builtinCode),
      );
      if (row.qualification) expect(() => entryOperation(row.code, 'WECHAT_MINI')).toThrow();
      else
        expect(() =>
          entryOperation(row.code, row.clients[0] === 'WEB' ? 'WECHAT_MINI' : 'WEB'),
        ).toThrow();
    }
  }
});

it('rejects missing permission, disabled roots and revoked grants without stale positive results', async () => {
  const check = () =>
    read((tx) => auth.require(tx, actor, 'inspection.create', { kind: 'store', id: a }));
  await raw.region.update({ where: { id: root }, data: { status: 'DISABLED' } });
  await expect(check()).rejects.toMatchObject({ code: 20001 });
  await raw.region.update({ where: { id: root }, data: { status: 'ACTIVE' } });
  await raw.rolePermission.deleteMany({
    where: { tenantId, roleId: first, permissionCode: 'inspection.create' },
  });
  await expect(check()).rejects.toMatchObject({ code: 10003 });
  await raw.rolePermission.create({
    data: { tenantId, roleId: first, permissionCode: 'inspection.create' },
  });
  await check();
  await raw.memberGrant.updateMany({
    where: { tenantId, id: grantA },
    data: { status: 'REVOKED', revokedAt: new Date() },
  });
  await expect(check()).rejects.toMatchObject({ code: 10003 });
});

it('narrows local eligibility before 401 and 201 member verification, including unordered responses', async () => {
  const t = randomUUID();
  await requestContext.runForTenant(t, async () => {
    await db.ensureTenant(t);
    const role = await db.roleDefinition.findFirstOrThrow({ where: { builtinCode: 'MANAGER' } });
    const region = await db.region.create({
      data: { tenantId: t, name: '根', path: '/' + randomUUID() + '/' },
    });
    const store = await db.store.create({
      data: {
        tenantId: t,
        storeCode: 'x',
        name: '门店',
        regionId: region.id,
        lifecycleStage: 'REGULAR',
      },
    });
    const profiles = Array.from({ length: 401 }, () => ({
      tenantId: t,
      membershipId: randomUUID(),
      accountId: randomUUID(),
      nameSnapshot: '甲',
      accessStatus: 'ACTIVE',
    }));
    const grants = profiles.map((p) => ({
      tenantId: t,
      membershipId: p.membershipId,
      id: randomUUID(),
      roleId: role.id,
      status: 'ACTIVE',
    }));
    await db.$transaction(async (tx) => {
      await tx.businessProfile.createMany({ data: profiles });
      await tx.memberGrant.createMany({ data: grants });
      await tx.grantScope.createMany({
        data: grants.map((g) => ({
          grantId: g.id,
          tenantId: t,
          purpose: 'USE',
          kind: 'STORE',
          storeId: store.id,
        })),
      });
    });
    const duty = taskDuties.COMPLIANCE_FIX.execute;
    const local = await db.$transaction((tx) => localCandidates(tx, duty, [store.id]), {
      isolationLevel: 'RepeatableRead',
    });
    expect(local).toHaveLength(401);
    const byId = new Map(local.map((p) => [p.membershipId, p]));
    for (const size of [201, 401]) {
      const selected = local.slice(0, size);
      const batches: number[] = [];
      const people = await verifyMembers([...selected, selected[0]], async (tenant, ids) => {
        expect(tenant).toBe(t);
        batches.push(ids.length);
        return ids.reverse().map((id) => ({ ...verified, ...byId.get(id)! }));
      });
      expect(batches).toEqual(size === 201 ? [200, 1] : [200, 200, 1]);
      expect(await db.$transaction((tx) => auth.eligible(tx, people, duty, [store.id]))).toEqual(
        selected,
      );
    }
    await expect(
      verifyMembers(local, async (_, ids) =>
        ids.slice(0, 199).map((id) => ({ ...verified, ...byId.get(id)! })),
      ),
    ).rejects.toMatchObject({ code: 50003, details: { reason: 'MEMBERSHIP_UNCONFIRMED' } });
  });
});

it('requires both the permission and USE coverage for every configurable code', async () => {
  const roleId = randomUUID(),
    grantId = randomUUID();
  const rows = catalog.filter((row) => row.configurable);
  const permissions = rows.map((row) => ({ tenantId, roleId, permissionCode: row.code }));
  const chosen = { ...actor, roleId, grantId, sessionRef: 'b'.repeat(64) };
  await raw.roleDefinition.create({
    data: { tenantId, id: roleId, name: '改名后', kind: 'CUSTOM', status: 'ACTIVE' },
  });
  await raw.memberGrant.create({
    data: { tenantId, id: grantId, roleId, membershipId, status: 'ACTIVE' },
  });
  await raw.roleSession.create({
    data: {
      tenantId,
      clientId: chosen.clientId,
      sessionRef: chosen.sessionRef,
      roleId,
      grantId,
      membershipId,
      expiresAt: new Date(Date.now() + 600000),
    },
  });
  await raw.grantScope.create({ data: { tenantId, grantId, purpose: 'USE', kind: 'TENANT' } });
  const people = await inTenant(() => verifyMembers([member], async () => [verified]));
  // The first two grants in this fixture do not carry any qualification codes.
  async function checkAll(allowed: boolean) {
    for (const row of rows) {
      if (row.qualification) {
        const result = await read((tx) => auth.eligible(tx, people, [row.code], [a]));
        expect(result).toEqual(allowed ? [member] : []);
        continue;
      }
      const target = {
        REGION: { kind: 'region', id: root },
        TENANT: { kind: 'tenant', id: tenantId },
        STORE: { kind: 'store', id: a },
        RESOURCE: { kind: 'resource', id: a },
        DELEGATED: { kind: 'resource', id: a },
      } as const;
      const result = read((tx) =>
        auth.require(
          tx,
          { ...chosen, clientType: row.clients[0] },
          row.code,
          target[row.scopeKind],
          async () => ({
            tenantId,
            id: a,
            revision: 1n,
            storeIds: [a],
            permitted: true,
            destinationRegionId: root,
          }),
        ),
      );
      if (allowed) await expect(result).resolves.toHaveProperty('id', target[row.scopeKind].id);
      else await expect(result).rejects.toMatchObject({ status: 403 });
    }
  }
  await raw.rolePermission.createMany({ data: permissions });
  await checkAll(true);
  await raw.rolePermission.deleteMany({ where: { tenantId, roleId } });
  await checkAll(false);
  await raw.rolePermission.createMany({ data: permissions });
  await raw.grantScope.deleteMany({ where: { tenantId, grantId } });
  await checkAll(false);
}, 30000);
