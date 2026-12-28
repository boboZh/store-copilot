import { randomUUID } from 'node:crypto';
import { requestContext } from '../src/common/context/request-context';
import {
  decodeCursor,
  encodeCursor,
  grantCreate,
  grantUpdate,
} from '../src/modules/organization/inputs';
import { entryOperation, Subject } from '../src/modules/permissions/store-access.service';
import { storeWhere } from '../src/infra/prisma/store-scope';

describe('independent web administration permissions', () => {
  it.each(['member.read', 'grant.read', 'handover.preview', 'role.read'])(
    'keeps %s restricted to web with no implied store access',
    (op) => {
      expect(entryOperation(op, 'WEB').clients).toEqual(['WEB']);
      expect(() => entryOperation(op, 'WECHAT_MINI')).toThrow();
    },
  );
  it('rejects old accounts, role changes, inconsistent and duplicate scopes', () => {
    const store = { kind: 'STORE', store_id: randomUUID() };
    const payload = { role_id: randomUUID(), membership_id: randomUUID(), use_scopes: [store] };
    expect(grantCreate.parse(payload)).toEqual(payload);
    for (const use_scopes of [
      [],
      [store, store],
      [{ ...store, region_id: randomUUID() }],
      [{ kind: 'TENANT', store_id: null }],
    ]) {
      expect(grantCreate.safeParse({ ...payload, use_scopes }).success).toBe(false);
    }
    expect(grantCreate.safeParse({ ...payload, user_id: randomUUID() }).success).toBe(false);
    expect(grantUpdate.safeParse(payload).success).toBe(false);
  });
});
describe('store access snapshot', () => {
  const actor: Subject = {
    tenantId: randomUUID(),
    membershipId: randomUUID(),
    accountId: randomUUID(),
    clientId: 'web',
    clientType: 'WEB',
    roleId: randomUUID(),
    grantId: randomUUID(),
    productAdmin: false,
    contextVersion: 1n,
    sessionRef: 'a'.repeat(64),
    membershipVersion: 1n,
    adminVersion: 1n,
  };
  function run<T>(change: Partial<Subject>, work: () => T) {
    return requestContext.run({ requestId: randomUUID() }, () => {
      requestContext.setVerifiedSubject({ ...actor, ...change });
      return work();
    });
  }
  it.each([
    { tenantId: randomUUID() },
    { membershipId: randomUUID() },
    { sessionRef: 'b'.repeat(64) },
    { contextVersion: 2n },
  ])('discards old cursors after changes to %s', (change) => {
    const cursor = run({}, () => encodeCursor('grants:20', 1));
    expect(run({}, () => decodeCursor('grants:20', cursor))).toBe(1);
    expect(() => run(change, () => decodeCursor('grants:20', cursor))).toThrow();
    expect(() => run({}, () => decodeCursor('grants:50', cursor))).toThrow();
  });
  it('uses direct and regional branches in one current snapshot without a cache', () => {
    const store = randomUUID(),
      path = '/' + randomUUID() + '/';
    const plan = {
      ...actor,
      storeIds: [store],
      regionRoots: [path],
      tenantWide: false,
      structural: false,
    };
    expect(storeWhere(plan)).toMatchObject({
      status: 'ACTIVE',
      region: { status: 'ACTIVE' },
      OR: [{ id: { in: [store] } }, { region: { OR: [{ path }, { path: { startsWith: path } }] } }],
    });
    expect(storeWhere({ ...plan, storeIds: [], regionRoots: [] })).toMatchObject({
      OR: [{ id: { in: [] } }],
    });
  });
});
