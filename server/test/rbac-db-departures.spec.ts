import { internalFailure } from '../src/infra/base-platform/base-platform.client';
import { requestContext } from '../src/common/context/request-context';
import { BusinessException } from '../src/common/exceptions/business.exception';
import { ErrorCode } from '../src/common/exceptions/error-code.enum';
import { randomUUID } from 'node:crypto';
import { managementApp } from './management-fixture';
import { tasks } from './action-fixture';
import { raw } from './rbac-fixture';
import { fixture } from './profile-fixture';
import { MemberDirectory, Membership } from '../src/modules/members/member-directory';
import { PrismaService } from '../src/infra/prisma/prisma.service';
let http: Awaited<ReturnType<typeof managementApp>>;
const people = new Map<string, Membership>();
beforeAll(async () => {
  http = await managementApp();
  jest
    .spyOn(http.app.get(MemberDirectory), 'verify')
    .mockImplementation(async (_, ids) => ids.map((id) => people.get(id)!));
});
afterAll(async () => {
  await http?.app.close();
});
async function setup() {
  const f = await tasks(http, [
    'inspection.create',
    'inspection.read',
    'inspection.confirm',
    'inspection.card.create',
    'action.rectify.execute',
    'action.rectify.review',
    'handover.assignee.receive',
    'handover.reviewer.receive',
    'handover.inspection.receive',
    'departure.preview',
    'departure.start',
    'departure.complete',
  ]);
  const { tenantId, admin, actor } = f;
  const membershipId = actor.membershipId;
  for (const p of [actor, f.other])
    people.set(p.membershipId, {
      accountId: p.accountId,
      membershipId: p.membershipId,
      displayName: '同名',
      accountStatus: 'ACTIVE',
      membershipStatus: 'ACTIVE',
      membershipVersion: 1n,
      adminVersion: 1n,
      productAdmin: false,
    });
  const preview = (id = membershipId, by = admin) =>
    http.call(by, 'GET', '/departures?membership_id=' + id);
  const start = (id = membershipId, by = admin) =>
    http.call(by, 'POST', '/departures', { membership_id: id });
  const complete = (id: string, revision = '1', body?: object) =>
    http.call(
      admin,
      'POST',
      '/departures/' + id + '/complete',
      body,
      revision ? { 'if-match': '"' + revision + '"' } : {},
    );
  const refresh = () => f.refresh(admin);
  const inspect = () =>
    http.call(actor, 'POST', '/inspections', {
      store_id: f.shop,
      client_msg_id: randomUUID(),
      inspect_mode: null,
      raw_text: '在途',
    });
  const defaults = (id: string | null, revision = '0') =>
    http.call(
      admin,
      'PUT',
      '/stores/' + f.shop + '/defaults',
      { assignee_membership_id: id, reviewer_membership_id: id },
      { 'if-match': '"' + revision + '"' },
    );
  return {
    ...f,
    preview,
    start,
    complete,
    defaults,
    inspect,
    refreshAdmin: refresh,
    membershipId,
    where: { tenantId, membershipId },
  };
}
it('checks tenant scope, revision and replay, ends both clients and the invitation while IAM stays active', async () => {
  const f = await setup();
  const { tenantId, membershipId, actor, admin, where } = f;
  const grantId = actor.grantId!;
  const invitationId = randomUUID();
  await raw.invitationReceipt.create({
    data: { ...where, accountId: actor.accountId, invitationId },
  });
  await raw.grantScope.create({
    data: { tenantId, grantId, kind: 'REGION', regionId: f.west, purpose: 'ASSIGN' },
  });
  await raw.roleSession.create({
    data: {
      ...where,
      clientId: 'mini',
      sessionRef: 'a'.repeat(64),
      expiresAt: new Date(Date.now() + 600000),
      grantId,
      roleId: f.selected,
    },
  });
  expect((await f.preview(membershipId, f.delegate)).statusCode).toBe(403);
  expect((await f.start(membershipId, f.delegate)).statusCode).toBe(403);
  expect((await f.start((await setup()).membershipId)).statusCode).toBe(404);
  expect((await f.preview()).json().data).toMatchObject({
    status: 'NONE',
    revision: '0',
    stores: [],
    grants: [{ id: grantId, assign_scopes: [{ region_id: f.west }] }],
  });
  const opened = await f.start();
  expect(opened.statusCode).toBe(200);
  const d = opened.json().data;
  expect(d).toMatchObject({ mode: 'NORMAL', status: 'OPEN', revision: '1' });
  expect((await f.preview()).statusCode).toBe(409);
  await f.refreshAdmin();
  expect((await f.start()).json().data).toEqual(d);
  expect((await f.complete(d.id, '')).statusCode).toBe(400);
  expect((await f.complete(d.id, '2')).statusCode).toBe(409);
  expect((await f.complete(d.id, '1', { reason: '冒用' })).statusCode).toBe(400);
  const done = await f.complete(d.id);
  expect(done.statusCode).toBe(200);
  expect(done.json().data).toEqual({ ...d, status: 'DONE', revision: '2' });
  await f.refreshAdmin();
  expect((await f.complete(d.id, '2')).json().data).toEqual(done.json().data);
  expect((await f.start()).json().data).toEqual(done.json().data);
  expect(await raw.departure.count({ where })).toBe(1);
  expect(await raw.systemAuditLog.count({ where: { tenantId, resourceId: d.id } })).toBe(2);
  expect(await raw.roleSession.count({ where: { ...where, closedAt: null } })).toBe(0);
  expect(
    await raw.roleSession.count({
      where: { tenantId, membershipId: admin.membershipId, closedAt: null },
    }),
  ).toBe(1);
  expect(await raw.memberGrant.count({ where: { ...where, status: 'ACTIVE' } })).toBe(0);
  expect(await raw.grantScope.count({ where: { tenantId, grantId } })).toBe(0);
  expect(await raw.invitationReceipt.count({ where: { ...where, revokedAt: null } })).toBe(0);
  expect(await raw.businessProfile.findFirst({ where })).toMatchObject({
    accessStatus: 'DISABLED',
    removedAt: null,
  });
  const back = fixture();
  Object.assign(back.member, people.get(membershipId), { productAdmin: true, adminVersion: 2n });
  back.invitation.mockResolvedValue(invitationId);
  for (const client_type of ['WEB', 'WECHAT_MINI'] as const) {
    await expect(
      back.service.load({
        ...back.id,
        client_type,
        sub: actor.accountId,
        tenant_id: tenantId,
        membership_id: membershipId,
        sid: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 403 });
  }
  expect(back.invitation).not.toHaveBeenCalled();
});
it('includes disabled stores, processing and pending inspections, both duties and defaults; rejects new assignments', async () => {
  const f = await setup();
  const { tenantId, membershipId } = f;
  expect((await f.defaults(membershipId)).statusCode).toBe(200);
  const pending = (await f.inspect()).json().data.id;
  await raw.inspectionSession.update({
    where: { id: pending },
    data: { aiStatus: 'PENDING_CONFIRM' },
  });
  const inFlight = (await f.inspect()).json().data.id;
  await f.add({ storeId: f.outside });
  await raw.store.update({ where: { id: f.outside }, data: { status: 'DISABLED' } });
  const d = (await f.start()).json().data;
  await f.refreshAdmin();
  await f.refresh(f.actor);
  expect((await f.inspect()).statusCode).toBe(403);
  expect((await f.defaults(membershipId, '1')).statusCode).toBe(409);
  expect(
    (await http.call(f.admin, 'GET', '/stores/' + f.shop + '/defaults')).json().data
      .assignee_reason,
  ).toBe('UNAVAILABLE');
  const stores = (await f.preview()).json().data.stores;
  expect(stores).toHaveLength(2);
  expect(stores).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        store_id: f.outside,
        assignee_count: 1,
        reviewer_count: 1,
        blockers: expect.arrayContaining([expect.stringContaining('停用')]),
      }),
      expect.objectContaining({
        store_id: f.shop,
        pending_inspection_count: 1,
        default_assignee: true,
        default_reviewer: true,
        blockers: expect.arrayContaining([expect.stringContaining('正在处理')]),
      }),
    ]),
  );
  const blocked = await f.complete(d.id);
  expect(blocked.statusCode).toBe(409);
  expect(blocked.json().details).toEqual({ reason: 'DEPARTURE_BLOCKED', stores });
  expect(await raw.memberGrant.count({ where: { ...f.where, status: 'ACTIVE' } })).toBe(1);
  await raw.inspectionSession.update({ where: { id: inFlight }, data: { aiStatus: 'FAILED' } });
  await raw.store.update({ where: { id: f.outside }, data: { status: 'ACTIVE' } });
  await f.hold(f.selected, [f.west], f.other.membershipId);
  await raw.grantScope.createMany({
    data: [
      f.actor.grantId!,
      (
        await raw.memberGrant.findFirstOrThrow({
          where: { tenantId, membershipId: f.other.membershipId },
        })
      ).id,
    ].map((grantId) => ({ tenantId, grantId, kind: 'STORE', storeId: f.outside, purpose: 'USE' })),
  });
  for (const kind of ['ASSIGNEE', 'REVIEWER', 'PENDING_INSPECTION']) {
    const scope = {
      sourceMembershipId: membershipId,
      storeId: kind === 'PENDING_INSPECTION' ? f.shop : f.outside,
      kind,
    };
    const get = await http.call(f.admin, 'GET', '/work/handover?' + new URLSearchParams(scope));
    const submit = await http.call(f.admin, 'POST', '/work/handover', {
      ...scope,
      version: get.json().data.version,
      targetMembershipId: f.other.membershipId,
    });
    expect(submit.statusCode).toBe(200);
  }
  expect((await f.complete(d.id)).json().details.stores).toMatchObject([
    { default_assignee: true, default_reviewer: true },
  ]);
  expect((await f.defaults(null, '1')).statusCode).toBe(200);
  expect((await f.complete(d.id)).statusCode).toBe(200);
  expect(await raw.notificationLog.count({ where: { tenantId } })).toBe(0);
});

async function prepareDispatch(f: Awaited<ReturnType<typeof setup>>) {
  const id = (await f.inspect()).json().data.id;
  await raw.inspectionSession.update({ where: { id }, data: { aiStatus: 'FAILED' } });
  const path = '/inspections/' + id;
  const add = await http.call(f.actor, 'POST', path + '/cards', {
    category_id: f.category.id,
    tag_item_ids: [f.category.items[0].id],
    free_keywords: [],
    risk_level: 'NORMAL_ISSUE',
    summary: '整改',
    generate_action: true,
    suggested_action_type: 'COMPLIANCE_FIX',
    deadline_at: null,
    target_membership_ids: [],
    evidence_image_urls: [],
  });
  expect(add.statusCode).toBe(200);
  const decisions = [
    {
      card_id: add.json().data.id,
      assignee_membership_id: f.membershipId,
      reviewer_membership_id: f.membershipId,
    },
  ];
  const ready = await http.call(f.actor, 'POST', '/confirmations', {
    operation: 'inspection.confirm',
    source_id: id,
    payload: { decisions },
  });
  expect(ready.statusCode).toBe(200);
  const commit = () =>
    http.call(f.actor, 'POST', path + '/confirm', {
      decisions,
      confirmation_id: ready.json().data.confirmation_id,
    });
  return commit;
}
it.each(['share', 'update'] as const)(
  'serializes inspection dispatch with normal start, %s lock first',
  async (first) => {
    const f = await setup();
    const commit = await prepareDispatch(f);
    const db = http.app.get(PrismaService);
    const lock = db.lockTenantAuthz.bind(db);
    let signal!: () => void, release!: () => void;
    const locked = new Promise<void>((r) => (signal = r));
    const barrier = new Promise<void>((r) => (release = r));
    const spy = jest.spyOn(db, 'lockTenantAuthz').mockImplementation(async (mode) => {
      const result = await lock(mode);
      if (mode === first) {
        signal();
        await barrier;
      }
      return result;
    });
    const leading = first === 'share' ? commit : f.start;
    const waiting = first === 'share' ? f.start : commit;
    try {
      const a = Promise.resolve(leading());
      await Promise.race([
        locked,
        a.then(() => {
          throw new Error('first lock missing');
        }),
      ]);
      const b = Promise.resolve(waiting());
      let blocked = false;
      for (let n = 0; n < 100 && !blocked; n++) {
        const [row] = await raw.$queryRaw<
          { waiting: boolean }[]
        >`SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database() AND query LIKE '%tenant_authz%' AND cardinality(pg_blocking_pids(pid))>0) AS waiting`;
        blocked = row.waiting;
        if (!blocked) await new Promise((r) => setTimeout(r, 10));
      }
      release();
      const [one, two] = await Promise.all([a, b]);
      expect(blocked).toBe(true);
      expect(one.statusCode).toBe(200);
      expect(two.statusCode).toBe(first === 'share' ? 200 : 409);
    } finally {
      release();
      spy.mockRestore();
    }
    await f.refreshAdmin();
    const assigned = first === 'share' ? 1 : 0;
    expect((await f.preview()).json().data.stores).toMatchObject([
      {
        assignee_count: assigned,
        reviewer_count: assigned,
        pending_inspection_count: 1 - assigned,
      },
    ]);
    expect(await raw.actionItem.count({ where: { tenantId: f.tenantId } })).toBe(assigned);
    expect(
      await raw.systemAuditLog.count({ where: { tenantId: f.tenantId, action: 'TASK_CONFIRMED' } }),
    ).toBe(assigned);
  },
);

it('retains temporary disablement and interrupted subscriptions, reuses the open case after removal', async () => {
  const f = await setup();
  const { where, membershipId, tenantId } = f;
  const member = people.get(membershipId)!;
  const verify = jest.mocked(http.app.get(MemberDirectory).verify);
  verify.mockResolvedValueOnce([]);
  expect((await f.start()).statusCode).toBe(503);
  member.membershipStatus = 'DISABLED';
  expect((await f.preview()).json().data).toMatchObject({
    status: 'NONE',
    grants: [{ id: f.actor.grantId }],
  });
  member.membershipStatus = 'ACTIVE';
  const opened = (await f.start()).json().data;
  await f.refreshAdmin();
  member.membershipStatus = 'REMOVED';
  verify.mockRejectedValueOnce(
    new BusinessException(ErrorCode.FORBIDDEN, '停订', 403, { reason: 'PRODUCT_NOT_SUBSCRIBED' }),
  );
  expect((await f.preview()).statusCode).toBe(403);
  expect(await raw.businessProfile.findFirst({ where })).toMatchObject({
    accessStatus: 'LEAVING',
    removedAt: null,
  });
  expect(await raw.memberGrant.count({ where: { ...where, status: 'ACTIVE' } })).toBe(1);
  expect((await f.preview()).statusCode).toBe(409);
  await f.refreshAdmin();
  verify.mockClear();
  expect((await f.preview()).json().data).toMatchObject({ departure_id: opened.id, grants: [] });
  expect((await f.start()).json().data).toEqual(opened);
  expect((await f.complete(opened.id)).json().data).toMatchObject({
    mode: 'NORMAL',
    status: 'DONE',
  });
  expect(verify).not.toHaveBeenCalled();
  expect(
    await raw.systemAuditLog.count({ where: { tenantId, action: 'MEMBERSHIP_REMOVED' } }),
  ).toBe(1);
});

it('finds historical snapshots without a grant and binds pagination to the search', async () => {
  const f = await setup();
  const list = (query: string) => http.call(f.admin, 'GET', '/departures?' + query);
  expect((await http.call(f.delegate, 'GET', '/departures')).statusCode).toBe(403);
  await f.add({ ...f.neither, assigneeNameSnapshot: '旧名甲' });
  const keyword = 'keyword=' + encodeURIComponent('旧名');
  const old = await list(keyword);
  expect(old.json().data.items).toEqual([
    {
      membership_id: f.other.membershipId,
      name: '测试甲',
      access_status: 'ACTIVE',
      removed_at: null,
    },
  ]);
  const first = (await list('limit=1')).json().data;
  const second = (await list('limit=1&cursor=' + first.next_cursor)).json().data;
  expect(second.items[0].membership_id).not.toBe(first.items[0].membership_id);
  expect((await list(keyword + '&limit=1&cursor=' + first.next_cursor)).statusCode).toBe(400);
  expect((await list(keyword + '&membership_id=' + f.membershipId)).statusCode).toBe(400);
});

it('recovers dispatch committed after IAM removal and explicitly transfers to a rejoined membership on the same account', async () => {
  const f = await setup();
  const { tenantId, membershipId, where, actor, admin } = f;
  const accountId = actor.accountId;
  expect((await f.defaults(membershipId)).statusCode).toBe(200);
  const commit = await prepareDispatch(f);
  const former = people.get(membershipId)!;
  jest.mocked(http.app.get(MemberDirectory).verify).mockImplementationOnce(async (_, ids) => {
    const verified = ids.map((id) => ({ ...people.get(id)! }));
    former.membershipStatus = 'REMOVED';
    return verified;
  });
  expect((await commit()).statusCode).toBe(200);
  expect(former.membershipStatus).toBe('REMOVED');
  const next = fixture();
  Object.assign(next.member, { accountId, displayName: '测试甲' });
  people.set(next.membershipId, next.member);
  next.invitation.mockResolvedValue(randomUUID());
  await expect(
    next.service.load({ ...next.id, sub: accountId, tenant_id: tenantId }),
  ).resolves.toMatchObject({ access: 'BASIC', choices: [] });
  const fresh = { tenantId, membershipId: next.membershipId };
  expect((await f.preview()).statusCode).toBe(409);
  await f.refreshAdmin();
  const list = (
    await http.call(admin, 'GET', '/departures?keyword=' + encodeURIComponent('测试甲'))
  ).json().data.items;
  expect(list).toEqual(
    expect.arrayContaining([
      {
        membership_id: membershipId,
        name: '测试甲',
        access_status: 'DISABLED',
        removed_at: expect.any(String),
      },
      {
        membership_id: next.membershipId,
        name: '测试甲',
        access_status: 'ACTIVE',
        removed_at: null,
      },
    ]),
  );
  expect((await f.preview(next.membershipId)).json().data).toMatchObject({
    grants: [],
    stores: [],
  });
  const old = (await f.preview()).json().data;
  expect(old).toMatchObject({
    status: 'NONE',
    grants: [],
    stores: [
      { assignee_count: 1, reviewer_count: 1, default_assignee: true, default_reviewer: true },
    ],
  });
  const defaults = await http.call(admin, 'GET', '/stores/' + f.shop + '/defaults');
  expect(defaults.json().data).toMatchObject({
    assignee_reason: 'INVALID',
    reviewer_reason: 'INVALID',
    assignee: { membership_id: membershipId },
  });
  const receipt = (await f.start()).json().data;
  expect(receipt).toMatchObject({ mode: 'EMERGENCY', status: 'OPEN' });
  expect(
    await raw.systemAuditLog.findFirst({ where: { tenantId, resourceId: receipt.id } }),
  ).toMatchObject({ metadata: { iam_versions: { target: { source: 'LOCAL_REMOVED' } } } });
  await f.refreshAdmin();
  expect((await f.complete(receipt.id)).json().details.stores).toEqual(old.stores);
  const scope = { sourceMembershipId: membershipId, storeId: f.shop, kind: 'ASSIGNEE' };
  const preview = async () =>
    (await http.call(admin, 'GET', '/work/handover?' + new URLSearchParams(scope))).json().data;
  expect((await preview()).options).toEqual([]);
  const grantId = await f.hold(f.selected, [f.west], next.membershipId);
  const sessionRef = randomUUID().replaceAll('-', '').repeat(2);
  const receiver = { ...actor, ...fresh, grantId, sessionRef };
  await raw.roleSession.create({
    data: {
      ...fresh,
      grantId,
      roleId: f.selected,
      clientId: receiver.clientId,
      sessionRef,
      contextVersion: receiver.contextVersion,
      expiresAt: new Date(Date.now() + 600000),
    },
  });
  await f.refresh(receiver);
  const task = await raw.actionItem.findFirstOrThrow({ where: { tenantId } });
  const path = '/actions/' + task.id;
  const detail = () => http.call(receiver, 'GET', path);
  const submit = () =>
    http.call(receiver, 'POST', path + '/submit-verify', {
      content_text: '整改完成',
      image_urls: [tenantId + '/ACTION/20261228/' + randomUUID()],
    });
  expect((await detail()).statusCode).toBe(403);
  expect((await submit()).statusCode).toBe(403);
  await requestContext.runForTenant(tenantId, () =>
    next.service.observe({ ...former, membershipVersion: 2n }),
  );
  for (const kind of ['ASSIGNEE', 'REVIEWER']) {
    scope.kind = kind;
    const work = await preview();
    expect(work.options).toEqual([{ membershipId: next.membershipId, name: '测试甲' }]);
    expect(
      (
        await http.call(admin, 'POST', '/work/handover', {
          ...scope,
          version: work.version,
          targetMembershipId: next.membershipId,
        })
      ).statusCode,
    ).toBe(200);
  }
  expect((await detail()).json().data.allowed_operations).toContain('action.rectify.execute');
  expect((await f.defaults(null, '1')).statusCode).toBe(200);
  expect((await f.complete(receipt.id)).json().data).toMatchObject({
    status: 'DONE',
    mode: 'EMERGENCY',
  });
  expect(await raw.businessProfile.findFirst({ where })).toMatchObject({
    lastMembershipVersion: 2n,
    removedAt: expect.any(Date),
  });
  expect(await raw.businessProfile.findFirst({ where: fresh })).toMatchObject({
    lastMembershipVersion: 1n,
    removedAt: null,
    accessStatus: 'ACTIVE',
  });
  expect(await raw.memberGrant.count({ where: { ...fresh, id: grantId, status: 'ACTIVE' } })).toBe(
    1,
  );
  expect(await raw.invitationReceipt.count({ where: { ...fresh, revokedAt: null } })).toBe(1);
  const logs = await raw.actionItemLog.findMany({ where: { tenantId, logType: 'TRANSFER' } });
  expect(logs).toHaveLength(2);
  for (const log of logs)
    expect(log.meta).toMatchObject({
      from: { accountId, membershipId },
      to: { accountId, membershipId: next.membershipId },
    });
  expect(await raw.notificationLog.count({ where: { tenantId } })).toBe(0);
});

it('audits denied departures once, including IAM subscription denial before the transaction', async () => {
  const f = await setup();
  const { tenantId, membershipId } = f;
  const verify = jest.mocked(http.app.get(MemberDirectory).verify);
  const stop = () =>
    verify.mockRejectedValueOnce(
      internalFailure({ status: 403, data: { code: 'PRODUCT_NOT_SUBSCRIBED' } }),
    );
  const denied = () =>
    raw.systemAuditLog.findMany({
      where: { tenantId, metadata: { path: ['result'], equals: 'DENIED' } },
    });
  expect((await f.start(membershipId, f.delegate)).statusCode).toBe(403);
  expect(await denied()).toMatchObject([
    {
      action: 'departure.start',
      targetMembershipId: membershipId,
      metadata: { requested_membership_id: membershipId },
    },
  ]);
  stop();
  expect((await f.start()).statusCode).toBe(403);
  expect(await raw.departure.count({ where: f.where })).toBe(0);
  const d = (await f.start()).json().data;
  await f.refreshAdmin();
  stop();
  expect((await f.complete(d.id)).statusCode).toBe(403);
  const entries = await denied();
  expect(entries).toHaveLength(3);
  for (const action of ['departure.start', 'departure.complete']) {
    expect(entries).toContainEqual(
      expect.objectContaining({
        action,
        operatorMembershipId: f.admin.membershipId,
        targetMembershipId: membershipId,
        metadata: expect.objectContaining({ reason: 'PRODUCT_NOT_SUBSCRIBED' }),
      }),
    );
  }
  expect(await raw.departure.findFirst({ where: f.where })).toMatchObject({ status: 'OPEN' });
  expect(await raw.businessProfile.findFirst({ where: f.where })).toMatchObject({
    accessStatus: 'LEAVING',
  });
});

it('reports inactive secondary SOP sources on the primary store without duplicating responsibilities', async () => {
  const f = await setup();
  await f.promoted([f.shop, f.second]);
  const d = (await f.start()).json().data;
  await f.refreshAdmin();
  const where = { id: f.second };
  await raw.store.update({ where, data: { status: 'DISABLED' } });
  const stores = (await f.preview()).json().data.stores;
  expect(stores).toMatchObject([
    {
      store_id: f.shop,
      assignee_count: 1,
      reviewer_count: 1,
      blockers: expect.arrayContaining([expect.stringContaining(f.second)]),
    },
  ]);
  expect((await f.complete(d.id)).json().details.stores).toEqual(stores);
  await raw.store.update({ where, data: { status: 'ACTIVE' } });
  await raw.region.update({ where: { id: f.east }, data: { status: 'DISABLED' } });
  expect((await f.preview()).json().data.stores[0].blockers).toContainEqual(
    expect.stringMatching(new RegExp(f.second + '.*区域')),
  );
  await raw.region.update({ where: { id: f.east }, data: { status: 'ACTIVE' } });
  expect((await f.preview()).json().data.stores[0].blockers.join()).not.toContain(f.second);
  const role = await f.custom('跨店执行', [
    'action.read',
    'handover.assignee.receive',
    'sop.read',
    'sop.task.receive',
  ]);
  await f.hold(role, [f.west, f.east], f.other.membershipId);
  const scope = { storeId: f.shop, sourceMembershipId: f.membershipId, kind: 'ASSIGNEE' };
  const { version } = (
    await http.call(f.admin, 'GET', '/work/handover?' + new URLSearchParams(scope))
  ).json().data;
  expect(
    (
      await http.call(f.admin, 'POST', '/work/handover', {
        ...scope,
        targetMembershipId: f.other.membershipId,
        version,
      })
    ).statusCode,
  ).toBe(200);
  expect((await f.preview()).json().data.stores).toMatchObject([
    { assignee_count: 0, reviewer_count: 1 },
  ]);
});

it('locks outstanding sessions in one batch including expired sessions, and retains verification versions', async () => {
  const f = await setup();
  await raw.roleSession.createMany({
    data: Array.from({ length: 8 }, () => ({
      ...f.where,
      clientId: 'mini',
      sessionRef: randomUUID().replaceAll('-', '').repeat(2),
      expiresAt: new Date(Date.now() - 10000),
      roleId: f.selected,
      grantId: f.actor.grantId,
    })),
  });
  const d = (await f.start()).json().data;
  await f.refreshAdmin();
  const lock = jest.spyOn(http.app.get(PrismaService), 'lockRoleSession');
  const batchLock = jest.spyOn(http.app.get(PrismaService), 'lockOpenRoleSessions');
  try {
    expect((await f.complete(d.id)).statusCode).toBe(200);
    expect(lock).toHaveBeenCalledTimes(1);
    expect(batchLock.mock.calls).toEqual([[[f.membershipId]]]);
  } finally {
    lock.mockRestore();
    batchLock.mockRestore();
  }
  expect(await raw.roleSession.count({ where: { ...f.where, closedAt: null } })).toBe(0);
  const rows = await raw.systemAuditLog.findMany({
    where: { tenantId: f.tenantId, resourceId: d.id },
  });
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(row.requestId).toBeTruthy();
    expect(row.metadata).toMatchObject({
      iam_versions: {
        operator: { membership_version: '1', admin_version: '1' },
        target: { membership_version: '1', admin_version: '1', source: 'IAM' },
      },
    });
  }
});
