import { randomUUID } from 'node:crypto';
import { ActionItemStatus, ActionItemType } from '@prisma/client';
import * as tenantQueries from '../src/infra/prisma/tenant-query';
import { ActionReader } from '../src/modules/actions/action-reader';
import { MemberDirectory, Membership } from '../src/modules/members/member-directory';
import { Evidence } from '../src/modules/memos/report-work';
import { tasks } from './action-fixture';
import { managementApp } from './management-fixture';
import { raw } from './rbac-fixture';

let http: Awaited<ReturnType<typeof managementApp>>;
const people = new Map<string, Membership>();
beforeAll(async () => {
  http = await managementApp();
  jest
    .spyOn(http.app.get(MemberDirectory), 'verify')
    .mockImplementation(async (_, ids) => ids.map((id) => people.get(id)!));
  http.app.get(Evidence).register({
    verify: async () => {},
    reference: async (_, object_key) => ({
      object_key,
      signed_url: '/test',
      expires_at: new Date().toISOString(),
    }),
  });
});
afterAll(async () => {
  await http?.app.close();
});

const execution = [
  'action.rectify.execute',
  'action.prep.execute',
  'action.plan.execute',
  'action.plan.progress',
  'sop.task.receive',
];
const payload = (assignee_membership_id: string, version = '0') => ({
  assignee_membership_id,
  version,
  content_text: ' 调班接手 ',
});
async function setup(ops = ['action.transfer']) {
  const f = await tasks(http, ops);
  for (const p of [f.actor, f.other])
    people.set(p.membershipId, {
      ...p,
      displayName: p === f.actor ? '甲' : '乙',
      accountStatus: 'ACTIVE',
      membershipStatus: 'ACTIVE',
      membershipVersion: 1n,
      adminVersion: 1n,
      productAdmin: false,
    });
  const reviewer = {
    reviewerMembershipId: f.other.membershipId,
    reviewerAccountId: f.other.accountId,
  };
  const onlyReviewer = {
    assigneeMembershipId: f.other.membershipId,
    assigneeAccountId: f.other.accountId,
  };
  const creator = {
    creatorMembershipId: f.actor.membershipId,
    creatorAccountId: f.actor.accountId,
  };
  const options = (id: string) => f.call('/' + id + '/transfer-options');
  const transfer = (id: string, version = '0') =>
    f.call('/' + id + '/transfer', payload(f.other.membershipId, version));
  const logs = (actionItemId: string) =>
    raw.actionItemLog.findMany({ where: { actionItemId }, orderBy: { createdAt: 'asc' } });
  return { ...f, reviewer, onlyReviewer, creator, options, transfer, logs };
}

it.each(Object.values(ActionItemType))(
  'AC40 %s checks list, detail, preview and POST by duty and status',
  async (actionType) => {
    const f = await setup();
    await f.hold(
      await f.custom('接单', ['action.read', ...execution]),
      [f.west],
      f.other.membershipId,
    );
    for (const status of Object.values(ActionItemStatus)) {
      for (const [duty, fields] of Object.entries({
        executor: f.reviewer,
        reviewer: f.onlyReviewer,
        both: {},
        creator: { ...f.neither, ...f.creator },
        outsider: f.neither,
      })) {
        const row = await f.add({
          actionType,
          status,
          ...fields,
          sourceType: actionType === 'SOP_SUGGESTION' ? 'INSPECTION' : 'MANUAL',
          deadlineAt: new Date(0),
        });
        if (actionType === 'ACTION_PLAN') await f.log(row.id, 'PROGRESS');
        const responsible = duty !== 'creator' && duty !== 'outsider';
        const allowed = responsible && status === 'TODO';
        const detail = await f.call('/' + row.id);
        if (duty === 'outsider') expect(detail.statusCode).toBe(403);
        else
          expect(detail.json().data.allowed_operations.includes('action.transfer')).toBe(allowed);
        const list = (await f.call('?limit=50')).json().data.items;
        const item = list.find((r: { id: string }) => r.id === row.id);
        expect(!!item).toBe(responsible && ['TODO', 'IN_PROGRESS_OR_VERIFY'].includes(status));
        if (item) expect(item.allowed_operations.includes('action.transfer')).toBe(allowed);
        const access = !responsible ? 403 : allowed ? 200 : 409;
        expect((await f.options(row.id)).statusCode).toBe(access);
        // Reviewer-only rows have no eligible replacement. Admission succeeds but assigning
        // the same executor must fail without writing a log.
        expect((await f.transfer(row.id)).statusCode).toBe(
          allowed && duty === 'reviewer' ? 409 : access,
        );
      }
    }
  },
  20000,
);

it.each(['action.read', 'action.transfer', 'scope'])(
  'AC39-40 cannot borrow %s from another role',
  async (missing) => {
    const f = await setup(['action.transfer', 'action.attention.read']);
    await f.hold(
      await f.custom('另一角色', ['action.read', 'action.transfer']),
      [f.west],
      f.actor.membershipId,
    );
    if (missing === 'scope')
      await raw.grantScope.deleteMany({ where: { grantId: f.actor.grantId!, regionId: f.west } });
    else
      await raw.rolePermission.deleteMany({
        where: { roleId: f.selected, permissionCode: missing },
      });
    for (const actionType of Object.values(ActionItemType)) {
      const row = await f.add({
        actionType,
        deadlineAt: new Date(0),
        sourceType: actionType === 'SOP_SUGGESTION' ? 'INSPECTION' : 'MANUAL',
      });
      const detail = await f.call('/' + row.id);
      if (missing === 'action.transfer')
        expect(detail.json().data.allowed_operations).not.toContain('action.transfer');
      else expect(detail.statusCode).toBe(403);
      expect((await f.options(row.id)).statusCode).toBe(403);
      expect((await f.transfer(row.id)).statusCode).toBe(403);
    }
    if (missing !== 'scope') {
      const items = (await f.call('?view=ATTENTION')).json().data.items;
      expect(items).toHaveLength(3);
      for (const item of items) expect(item.allowed_operations).not.toContain('action.transfer');
    }
  },
);

it('AC39 director needs no receipt and cannot receive or access promoted SOP by default', async () => {
  const f = await setup();
  const director = await raw.roleDefinition.findFirstOrThrow({
    where: { tenantId: f.tenantId, builtinCode: 'DIRECTOR' },
  });
  const grantId = await f.hold(director.id, [f.west], f.actor.membershipId);
  Object.assign(f.actor, { roleId: director.id, grantId });
  await raw.roleSession.updateMany({
    where: { sessionRef: f.actor.sessionRef },
    data: { roleId: director.id, grantId },
  });
  const row = await f.add(f.onlyReviewer);
  expect((await f.options(row.id)).json().data.assignees).toEqual([]);
  expect((await f.options((await f.promoted([f.shop])).id)).statusCode).toBe(403);
});

it('AC41 single-store promotion requires pool read in the same role on both sides', async () => {
  const f = await setup();
  const id = f.other.membershipId;
  await f.hold(await f.custom('巡查接单', ['action.read', 'sop.task.receive']), [f.west], id);
  const pool = await f.custom('池', ['sop.read']);
  for (const member of [id, f.actor.membershipId]) await f.hold(pool, [f.west], member);
  const direct = await f.add({ actionType: 'SOP_SUGGESTION', sourceType: 'INSPECTION' });
  expect((await f.transfer(direct.id)).statusCode).toBe(200);
  const row = await f.promoted([f.shop]);
  expect((await f.options(row.id)).statusCode).toBe(403);
  expect((await f.transfer(row.id)).statusCode).toBe(403);
  await raw.rolePermission.create({
    data: { tenantId: f.tenantId, roleId: f.selected, permissionCode: 'sop.read' },
  });
  expect((await f.options(row.id)).json().data.assignees).toEqual([]);
  expect((await f.transfer(row.id)).statusCode).toBe(409);
  await f.hold(
    await f.custom('提报接单', ['action.read', 'sop.read', 'sop.task.receive']),
    [f.west],
    id,
  );
  expect((await f.transfer(row.id)).statusCode).toBe(200);
});

it.each(['leaving', 'qualification', 'scope', 'revoke', 'switch'])(
  'AC41-42 rechecks %s after preview',
  async (reason) => {
    const f = await setup();
    const roleId = await f.custom('接手', ['action.read', 'action.rectify.execute']);
    const grantId = await f.hold(roleId, [f.west], f.other.membershipId);
    const row = await f.add();
    expect((await f.options(row.id)).json().data.assignees).toHaveLength(1);
    if (reason === 'leaving')
      await raw.businessProfile.updateMany({
        where: { membershipId: f.other.membershipId },
        data: { accessStatus: 'LEAVING' },
      });
    if (reason === 'qualification')
      await raw.rolePermission.deleteMany({
        where: { roleId, permissionCode: 'action.rectify.execute' },
      });
    if (reason === 'scope') await raw.grantScope.deleteMany({ where: { grantId } });
    if (reason === 'switch') {
      const grantId = await f.hold(roleId, [f.west], f.actor.membershipId);
      await raw.roleSession.updateMany({
        where: { sessionRef: f.actor.sessionRef },
        data: { roleId, grantId, contextVersion: { increment: 1 } },
      });
    }
    if (reason === 'revoke') {
      await raw.rolePermission.deleteMany({
        where: { roleId: f.selected, permissionCode: 'action.transfer' },
      });
      await raw.tenantAuthz.updateMany({
        where: { tenantId: f.tenantId },
        data: { version: { increment: 1 } },
      });
    }
    expect((await f.transfer(row.id)).statusCode).toBe(409);
    if (reason === 'revoke') {
      await f.refresh(f.actor);
      expect((await f.transfer(row.id)).statusCode).toBe(403);
    }
    expect(await f.logs(row.id)).toEqual([]);
    expect(await raw.actionItem.findUnique({ where: { id: row.id } })).toEqual(row);
  },
);

async function pair() {
  const f = await setup(['action.transfer', 'action.rectify.execute', 'action.rectify.review']);
  const grantId = await f.hold(f.selected, [f.west], f.other.membershipId);
  const second = {
    ...f.actor,
    ...f.other,
    grantId,
    sessionRef: randomUUID().replaceAll('-', '').repeat(2),
  };
  const { tenantId, clientId, sessionRef, membershipId, roleId } = second;
  await raw.roleSession.create({
    data: {
      tenantId,
      clientId,
      sessionRef,
      membershipId,
      roleId,
      grantId,
      expiresAt: new Date(Date.now() + 600000),
    },
  });
  const otherCall = (path: string, body?: object) =>
    http.call(second, body ? 'POST' : 'GET', '/actions' + path, body);
  return { ...f, otherCall };
}

it('AC41-43 transfer to reviewer, return to original assignee and keep history after rejection', async () => {
  const f = await pair();
  const row = await f.add({
    ...f.reviewer,
    deadlineAt: new Date(5000),
    originalDeadlineAt: new Date(2000),
    deferCount: 2,
    evidenceImageUrls: ['before'],
  });
  const path = '/' + row.id;
  const proof = {
    content_text: '已整改',
    image_urls: [f.tenantId + '/ACTION/20261228/' + randomUUID()],
  };
  expect((await f.call(path + '/submit-verify', proof)).statusCode).toBe(200);
  expect((await f.options(row.id)).statusCode).toBe(409);
  expect((await f.otherCall(path + '/reject', { content_text: '需重做' })).statusCode).toBe(200);
  const version = (await f.options(row.id)).json().data.version;
  expect((await f.transfer(row.id, version)).json().data).toEqual({
    receipt_only: true,
    committed: true,
    ids: [row.id],
  });
  expect((await f.call(path)).statusCode).toBe(403);
  // An old page can still submit the previous form. Do not disclose the new assignee.
  for (const [suffix, body] of [
    ['/submit-verify', proof],
    ['/transfer', payload(f.other.membershipId, version)],
  ] as const) {
    const refused = await f.call(path + suffix, body);
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({
      code: 10003,
      details: { reason: 'PERMISSION_DENIED' },
    });
  }
  expect((await f.call('')).json().data.items).toEqual([]);
  expect((await f.otherCall('')).json().data.items[0]).toMatchObject({
    assignee_membership_id: f.other.membershipId,
    reviewer_membership_id: f.other.membershipId,
    is_rejected: true,
    is_overdue: true,
    defer_count: 2,
  });
  const current = await raw.actionItem.findUniqueOrThrow({ where: { id: row.id } });
  expect(current).toMatchObject({
    ...row,
    assigneeMembershipId: f.other.membershipId,
    assigneeAccountId: f.other.accountId,
    assigneeNameSnapshot: '乙',
    revision: BigInt(version) + 1n,
  });
  const preview = (await f.otherCall(path + '/transfer-options')).json().data;
  expect(preview.assignees).toEqual([{ membership_id: f.actor.membershipId, name: '甲' }]);
  expect(
    (await f.otherCall(path + '/transfer', payload(f.actor.membershipId, preview.version)))
      .statusCode,
  ).toBe(200);
  expect(await f.logs(row.id)).toMatchObject([
    { logType: 'SUBMIT_VERIFY', imageUrls: proof.image_urls },
    { logType: 'REJECT' },
    {
      logType: 'TRANSFER',
      contentText: '调班接手',
      operatorMembershipId: f.actor.membershipId,
      meta: {
        kind: 'ASSIGNEE',
        previousRevision: version,
        from: { membershipId: f.actor.membershipId, accountId: f.actor.accountId },
        to: { membershipId: f.other.membershipId, accountId: f.other.accountId, name: '乙' },
      },
    },
    {
      logType: 'TRANSFER',
      operatorMembershipId: f.other.membershipId,
      meta: { previousRevision: preview.version },
    },
  ]);
});

it('AC43 creator retains read access only and readback failure still commits', async () => {
  const f = await pair();
  const row = await f.add({ ...f.creator, ...f.reviewer });
  expect((await f.transfer(row.id)).json().data).toMatchObject({
    id: row.id,
    allowed_operations: [],
  });
  expect((await f.call('/' + row.id)).statusCode).toBe(200);
  expect((await f.call('')).json().data.items).toEqual([]);
  const both = await f.add();
  const reader = jest
    .spyOn(http.app.get(ActionReader), 'detail')
    .mockRejectedValueOnce(new Error('read failed'));
  try {
    expect((await f.transfer(both.id)).json().data).toEqual({
      receipt_only: true,
      committed: true,
      ids: [both.id],
    });
    expect(await f.logs(both.id)).toHaveLength(1);
  } finally {
    reader.mockRestore();
  }
});

it.each(['reviewer', 'verification'])(
  'AC42 assignee competes with %s for one revision',
  async (race) => {
    const f = await pair();
    const row = await f.add(f.reviewer);
    const path = '/' + row.id;
    const [executor, reviewer] = await Promise.all([
      f.options(row.id),
      f.otherCall(path + '/transfer-options'),
    ]);
    expect(executor.json().data.version).toBe(reviewer.json().data.version);
    const results = await Promise.all([
      f.transfer(row.id),
      race === 'reviewer'
        ? f.otherCall(path + '/transfer', payload(f.other.membershipId))
        : f.call(path + '/submit-verify', {
            content_text: '完成',
            image_urls: [f.tenantId + '/ACTION/20261228/' + randomUUID()],
          }),
    ]);
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(results.every((r) => [200, 403, 409].includes(r.statusCode))).toBe(true);
    const logs = await f.logs(row.id);
    expect(logs).toHaveLength(1);
    expect(await raw.actionItem.findUnique({ where: { id: row.id } })).toMatchObject({
      revision: 1n,
      assigneeMembershipId:
        logs[0].logType === 'TRANSFER' ? f.other.membershipId : f.actor.membershipId,
      status: logs[0].logType === 'TRANSFER' ? 'TODO' : 'IN_PROGRESS_OR_VERIFY',
    });
  },
);

it('AC40/44 custom manager can transfer to a new participant and retains independent review', async () => {
  const f = await pair();
  await raw.roleDefinition.update({
    where: { tenantId_id: { tenantId: f.tenantId, id: f.selected } },
    data: { name: '分工店长' },
  });
  const row = await f.add(f.creator);
  expect((await f.otherCall('')).json().data.items).toEqual([]);
  expect((await f.otherCall('/' + row.id)).statusCode).toBe(403);
  const result = (await f.transfer(row.id)).json().data;
  expect(result.allowed_operations).toEqual(['action.transfer']);
  expect(result.canDefer).toBe(false);
  expect((await f.otherCall('')).json().data.items).toEqual([
    expect.objectContaining({ id: row.id, assignee_membership_id: f.other.membershipId }),
  ]);
  const proof = {
    content_text: '完成',
    image_urls: [f.tenantId + '/ACTION/20261228/' + randomUUID()],
  };
  expect((await f.otherCall('/' + row.id + '/submit-verify', proof)).statusCode).toBe(200);
  expect((await f.call('/' + row.id)).json().data.allowed_operations).toEqual([
    'action.rectify.review',
  ]);
});

it('AC42 failing the log insert rolls back the responsibility and revision', async () => {
  const f = await pair();
  const row = await f.add();
  const original = tenantQueries.tenantQuery;
  const intercept = jest
    .spyOn(tenantQueries, 'tenantQuery')
    .mockImplementation((model, op, input, tenant) => {
      if (tenant === f.tenantId && model === 'ActionItemLog' && op === 'create')
        throw new Error('transfer log unavailable');
      return original(model, op, input, tenant);
    });
  try {
    expect((await f.transfer(row.id)).statusCode).toBe(500);
    expect(intercept).toHaveBeenCalledWith(
      'ActionItemLog',
      'create',
      expect.anything(),
      f.tenantId,
    );
  } finally {
    intercept.mockRestore();
  }
  expect(await raw.actionItem.findUnique({ where: { id: row.id } })).toEqual(row);
  expect(await f.logs(row.id)).toEqual([]);
});
