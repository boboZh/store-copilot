import { randomUUID } from 'node:crypto';
import { managementApp, managementTenant } from './management-fixture';
import { raw } from './rbac-fixture';
import { MemberDirectory, Membership } from '../src/modules/members/member-directory';
import { VerifiedPeople } from '../src/modules/permissions/verified-people';

let http: Awaited<ReturnType<typeof managementApp>>;
const members = new Map<string, Membership>();
const verify = jest.fn(async (_tenant: string, ids: string[]) =>
  ids.map((id) => members.get(id)!).reverse(),
);
beforeAll(async () => {
  http = await managementApp();
  jest.spyOn(http.app.get(MemberDirectory), 'verify').mockImplementation(verify);
});
afterAll(async () => {
  await http?.app.close();
});
beforeEach(() => {
  verify.mockClear();
});

async function setup(ops = ['store.default.read', 'store.default.update']) {
  const f = await managementTenant(ops);
  const { tenantId, west, east, delegate, admin } = f;
  const { id } = await raw.store.create({
    data: { tenantId, regionId: west, name: '甲店', storeCode: 'A', lifecycleStage: 'REGULAR' },
  });
  const base = '/stores/' + id;
  const get = (actor = admin) => http.call(actor, 'GET', base + '/defaults');
  const list = (actor = admin) => http.call(actor, 'GET', base + '/candidates?purpose=DEFAULT');
  const save = (a: string | null, r: string | null, v = '0', actor = admin) =>
    http.call(
      actor,
      'PUT',
      base + '/defaults',
      { assignee_membership_id: a, reviewer_membership_id: r },
      { 'if-match': '"' + v + '"' },
    );
  async function person() {
    const p = await f.person();
    const m: Membership = {
      ...p,
      displayName: '同名甲',
      membershipVersion: 1n,
      adminVersion: 1n,
      accountStatus: 'ACTIVE',
      membershipStatus: 'ACTIVE',
      productAdmin: false,
    };
    members.set(m.membershipId, m);
    return m;
  }
  const fix = await f.custom('任意名', [
    'action.read',
    'action.rectify.execute',
    'action.rectify.review',
  ]);
  const m = await person();
  await f.hold(fix, [west], m.membershipId);
  return { ...f, delegate, east, id, base, get, list, save, person, fix, m, mid: m.membershipId };
}

it('AC36 refuses joined roles, deduplicates alternate grants and sorts before and after verification', async () => {
  const f = await setup();
  const { west, east, tenantId, hold, custom, fix, mid, list, save } = f;
  const other = (await f.person()).membershipId;
  await hold(fix, [east], other);
  const roleId = await custom('读', ['action.read']);
  await hold(roleId, [west], other);
  expect(
    (await list()).json().data.assignees.map((p: { membership_id: string }) => p.membership_id),
  ).toEqual([mid]);
  expect(verify.mock.calls[0][1]).toEqual([mid]);
  expect((await save(other, null)).statusCode).toBe(409);
  await hold(roleId, [west], mid);
  await raw.rolePermission.create({
    data: { tenantId, roleId, permissionCode: 'action.rectify.execute' },
  });
  const ids = [mid, other].sort();
  expect((await list()).json().data.assignees).toEqual(
    ids.map((membership_id) => ({ membership_id, name: '同名甲' })),
  );
  expect(verify.mock.calls.at(-1)![1]).toEqual(ids);
  expect((await save(other, null)).statusCode).toBe(200);
});

it('AC37 narrows both defaults to the actual memo type, requires visible matching source and retains configuration', async () => {
  const f = await setup(['memo.convert', 'memo.own.read']);
  const { tenantId, id, mid, delegate, save, get, base, west } = f;
  const other = await f.person();
  await f.hold(
    await f.custom('筹备', ['action.read', 'action.prep.execute', 'action.prep.review']),
    [west],
    other.membershipId,
  );
  expect((await save(mid, mid)).json().data).toMatchObject({
    revision: '1',
    assignee_reason: 'OK',
    reviewer_reason: 'OK',
  });
  const actor = { ...delegate, clientType: 'WECHAT_MINI' as const };
  const memo = await raw.voiceMemo.create({
    data: {
      tenantId,
      storeId: id,
      clientMsgId: randomUUID(),
      storeLifecycleSnapshot: 'REGULAR',
      contentText: '测试',
      creatorMembershipId: actor.membershipId,
      creatorAccountId: actor.accountId,
      creatorNameSnapshot: '甲',
      aiRoleId: actor.roleId,
      aiGrantId: actor.grantId!,
      aiOperation: 'memo.create',
      aiActorMembershipId: actor.membershipId,
      aiActorAccountId: actor.accountId,
      aiActorNameSnapshot: '甲',
    },
  });
  for (const [code, type] of [
    ['PREP', 'NEW_STORE_PREP'],
    ['EQUIPMENT', 'COMPLIANCE_FIX'],
  ]) {
    const category = await raw.tagCategory.findFirstOrThrow({
      where: { tenantId, workstream: 'A', code },
    });
    const card = await raw.memoCard.create({
      data: {
        tenantId,
        memoId: memo.id,
        categoryId: category.id,
        summary: '测试',
        riskLevel: 'NEUTRAL',
        routingTarget: code === 'PREP' ? 'PREP_ACTION' : 'STORE_ACTION',
      },
    });
    const query = base + '/candidates?purpose=MEMO&source_id=' + card.id + '&action_type=';
    const result = await http.call(actor, 'GET', query + type);
    const expected = code === 'PREP' ? other.membershipId : mid;
    const reason = code === 'PREP' ? 'TYPE_MISMATCH' : 'OK';
    expect(result.json().data).toMatchObject({
      assignees: [{ membership_id: expected }],
      reviewers: [{ membership_id: expected }],
      assignee_reason: reason,
      reviewer_reason: reason,
      default_assignee_membership_id: code === 'PREP' ? null : mid,
    });
    expect((await http.call(actor, 'GET', query + 'ACTION_PLAN')).statusCode).toBe(403);
    expect((await http.call(f.admin, 'GET', query + type)).statusCode).toBe(403);
  }
  expect((await get()).json().data).toMatchObject({
    revision: '1',
    assignee: { membership_id: mid },
    reviewer: { membership_id: mid },
  });
  expect(await raw.actionItem.count({ where: { tenantId } })).toBe(0);
});

it('first insert and replacements use store CAS, support clearing and preserve audit snapshots', async () => {
  const { mid, save, get, tenantId, id } = await setup();
  expect((await get()).json().data).toMatchObject({
    revision: '0',
    assignee_reason: 'UNSET',
    reviewer: null,
  });
  for (const v of ['0', '1']) {
    const responses = await Promise.all([save(mid, mid, v), save(mid, mid, v)]);
    expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  }
  expect((await save(null, null, '2')).json().data).toMatchObject({
    revision: '3',
    assignee: null,
    reviewer: null,
  });
  const logs = await raw.systemAuditLog.findMany({
    where: { tenantId, resourceId: id, action: 'store.default.update' },
  });
  expect(logs).toHaveLength(3);
  expect(logs.map((l) => l.metadata)).toContainEqual(
    expect.objectContaining({
      affected_members: 1,
      before: expect.objectContaining({
        assigneeMembershipId: mid,
        reviewerNameSnapshot: '同名甲',
      }),
      after: expect.objectContaining({ assigneeMembershipId: null, revision: '3' }),
    }),
  );
});

it('keeps configured snapshots on a check expiring inside the read transaction only', async () => {
  const { get, list, save, mid } = await setup();
  expect((await save(mid, null)).statusCode).toBe(200);
  const people = http.app.get(VerifiedPeople);
  const check = people.check.bind(people);
  const delayed = jest.spyOn(people, 'check').mockImplementation(async (rows) => ({
    ...(await check(rows)),
    started: 0,
  }));
  try {
    expect((await get()).json().data).toMatchObject({
      revision: '1',
      assignee: { membership_id: mid, name: '同名甲' },
      assignee_reason: 'UNKNOWN',
      reviewer_reason: 'UNSET',
    });
    expect((await list()).statusCode).toBe(503);
    expect((await save(mid, mid, '1')).statusCode).toBe(503);
  } finally {
    delayed.mockRestore();
  }
  expect((await get()).json().data).toMatchObject({ revision: '1', assignee_reason: 'OK' });
});

it('does not treat missing or timed-out verification as absence or clear a stored assignment', async () => {
  const { get, list, save, mid, m, tenantId, refresh, admin } = await setup();
  expect((await save(mid, null)).statusCode).toBe(200);
  verify.mockResolvedValueOnce([]);
  expect((await get()).json().data).toMatchObject({
    assignee: { membership_id: mid },
    assignee_reason: 'UNKNOWN',
    reviewer_reason: 'UNSET',
  });
  verify.mockRejectedValueOnce(new Error('timeout'));
  expect((await list()).statusCode).toBe(503);
  verify.mockResolvedValueOnce([]);
  expect((await save(null, mid, '1')).statusCode).toBe(503);
  m.accountStatus = 'DISABLED';
  expect((await get()).json().data.assignee_reason).toBe('UNAVAILABLE');
  expect((await save(mid, null, '1')).statusCode).toBe(409);
  m.accountStatus = 'ACTIVE';
  m.membershipStatus = 'REMOVED';
  m.membershipVersion++;
  expect((await get()).statusCode).toBe(409);
  await refresh(admin);
  expect((await get()).json().data).toMatchObject({
    revision: '1',
    assignee_reason: 'INVALID',
    assignee: { membership_id: mid },
  });
  expect(
    await raw.memberGrant.count({ where: { tenantId, membershipId: mid, status: 'ACTIVE' } }),
  ).toBe(0);
});

it('requires independent read and update rights, explicit nulls, store scope and context', async () => {
  const { delegate, mid, get, list, base, save, tenantId, west } = await setup([
    'store.default.update',
  ]);
  expect((await get(delegate)).statusCode).toBe(403);
  expect(Object.keys((await list(delegate)).json().data).sort()).toEqual([
    'assignees',
    'reviewers',
  ]);
  expect(
    (
      await http.call(delegate, 'PUT', base + '/defaults', {
        assignee_membership_id: null,
        reviewer_membership_id: null,
      })
    ).statusCode,
  ).toBe(400);
  expect(
    (
      await http.call(
        delegate,
        'PUT',
        base + '/defaults',
        { assignee_membership_id: null },
        { 'if-match': '"0"' },
      )
    ).statusCode,
  ).toBe(400);
  expect((await save(mid, null, '0', delegate)).json().data.receipt_only).toBe(true);
  await raw.grantScope.deleteMany({
    where: { tenantId, grantId: delegate.grantId!, regionId: west },
  });
  expect((await list(delegate)).statusCode).toBe(403);
  expect((await save(null, null, '1', delegate)).statusCode).toBe(403);
  const f = await setup(['store.default.read']);
  expect((await f.get(f.delegate)).statusCode).toBe(200);
  expect((await f.list(f.delegate)).statusCode).toBe(403);
  expect((await f.save(null, null, '0', f.delegate)).statusCode).toBe(403);
  expect((await http.call(f.admin, 'GET', base + '/defaults')).statusCode).toBe(404);
  expect((await http.call(f.admin, 'GET', f.base + '/candidates?purpose=MEMO')).statusCode).toBe(
    400,
  );
  await raw.store.update({ where: { id: f.id }, data: { status: 'DISABLED' } });
  expect((await f.list()).statusCode).toBe(403);
});
it('checks inspection ownership, receipt and state, and omits defaults outside rectification', async () => {
  const { delegate, tenantId, id, mid, base, save } = await setup([
    'inspection.confirm',
    'inspection.received.read',
    'action.read',
    'action.plan.review',
  ]);
  await save(mid, mid);
  const actor = { ...delegate, clientType: 'WECHAT_MINI' as const };
  const m = actor.membershipId,
    a = actor.accountId;
  const row = await raw.inspectionSession.create({
    data: {
      tenantId,
      storeId: id,
      clientMsgId: randomUUID(),
      storeLifecycleSnapshot: 'REGULAR',
      rawText: '现场',
      aiStatus: 'PENDING_CONFIRM',
      supervisorMembershipId: m,
      supervisorAccountId: a,
      supervisorNameSnapshot: '甲',
      submittedByMembershipId: m,
      submittedByAccountId: a,
      submittedByNameSnapshot: '甲',
      aiRoleId: actor.roleId,
      aiGrantId: actor.grantId!,
      aiOperation: 'inspection.create',
      aiActorMembershipId: m,
      aiActorAccountId: a,
      aiActorNameSnapshot: '甲',
    },
  });
  members.set(m, {
    ...actor,
    displayName: '甲',
    accountStatus: 'ACTIVE',
    membershipStatus: 'ACTIVE',
  });
  const list = (type = 'COMPLIANCE_FIX') =>
    http.call(
      actor,
      'GET',
      base + '/candidates?purpose=INSPECTION&source_id=' + row.id + '&action_type=' + type,
    );
  expect((await list()).statusCode).toBe(403);
  await raw.systemAuditLog.create({
    data: {
      tenantId,
      action: 'TRANSFER',
      resourceType: 'INSPECTION_SESSION',
      resourceId: row.id,
      metadata: { kind: 'PENDING_INSPECTION', storeId: id, to: { membershipId: m } },
    },
  });
  expect((await list()).json().data.default_reviewer_membership_id).toBe(mid);
  expect((await list('ACTION_PLAN')).json().data).toEqual({
    assignees: [],
    reviewers: [{ membership_id: m, name: '甲' }],
  });
  await raw.inspectionSession.update({
    where: { id: row.id },
    data: { aiStatus: 'CONFIRMED', confirmedAt: new Date() },
  });
  expect((await list()).statusCode).toBe(403);
});
