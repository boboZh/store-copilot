import { internalFailure } from '../src/infra/base-platform/base-platform.client';
import { randomUUID } from 'node:crypto';
import { managementApp } from './management-fixture';
import { tasks } from './action-fixture';
import { raw } from './rbac-fixture';
import { MemberDirectory, Membership } from '../src/modules/members/member-directory';
import { RedisService } from '../src/infra/redis/redis.service';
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
const rights = [
  'handover.assignee.receive',
  'handover.reviewer.receive',
  'action.rectify.execute',
  'action.rectify.review',
  'action.prep.execute',
  'action.prep.review',
  'action.defer',
  'inspection.create',
  'handover.inspection.receive',
  'inspection.confirm',
  'inspection.received.read',
];
async function setup(extra: string[] = []) {
  const f = await tasks(http, [...rights, 'handover.preview', ...extra]);
  for (const p of [f.actor, f.other])
    people.set(p.membershipId, {
      ...p,
      displayName: '同名',
      accountStatus: 'ACTIVE',
      membershipStatus: 'ACTIVE',
      membershipVersion: 1n,
      adminVersion: 1n,
      productAdmin: false,
    });
  const targetMembershipId = f.other.membershipId;
  const sourceMembershipId = f.actor.membershipId;
  const scope = { storeId: f.shop, sourceMembershipId, kind: 'ASSIGNEE' };
  const preview = (extra = {}, actor = f.admin) =>
    http.call(actor, 'GET', '/work/handover?' + new URLSearchParams({ ...scope, ...extra }));
  const submit = (version: string, extra = {}, actor = f.admin) =>
    http.call(actor, 'POST', '/work/handover', { ...scope, targetMembershipId, version, ...extra });
  const generic = () =>
    http.call(
      f.admin,
      'GET',
      '/transfers?source_membership_id=' +
        sourceMembershipId +
        '&store_id=' +
        f.shop +
        '&kind=ASSIGNEE',
    );
  const commit = (data: object) =>
    http.call(f.admin, 'POST', '/transfers', {
      kind: 'ASSIGNEE',
      target_membership_id: targetMembershipId,
      ...data,
    });
  return { ...f, sourceMembershipId, targetMembershipId, scope, preview, submit, generic, commit };
}
it('both routes bind the full set, session, duty and version; exactly one concurrent consumer wins', async () => {
  const f = await setup();
  const { tenantId, sourceMembershipId, targetMembershipId } = f;
  await f.hold(f.selected, [f.west], targetMembershipId);
  const before = await f.add({ evidenceImageUrls: ['proof'] });
  await f.add({ actionType: 'NEW_STORE_PREP' });
  const roles = await raw.memberGrant.findMany({ where: { tenantId }, orderBy: { id: 'asc' } });
  const list = await http.call(f.admin, 'GET', '/work/members?pendingOnly=true');
  expect(list.json().data.items).toMatchObject([
    { membershipId: sourceMembershipId, assigneeCount: 2, reviewerCount: 2 },
  ]);
  const generic = (await f.generic()).json().data;
  expect(generic.version).toHaveLength(43);
  expect((await f.commit({ ...generic, ids: generic.ids.slice(1) })).statusCode).toBe(409);
  expect((await f.commit({ ...generic, ids: [before.id, before.id] })).statusCode).toBe(400);
  expect((await f.submit(generic.version, { kind: 'REVIEWER' })).statusCode).toBe(409);
  expect((await f.submit(generic.version, {}, f.delegate)).statusCode).toBe(403);
  expect((await f.preview({}, f.actor)).statusCode).toBe(403);
  const submit = () => f.commit({ ...generic, ids: [...generic.ids].reverse() });
  const results = await Promise.all([submit(), submit()]);
  expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  expect((await submit()).statusCode).toBe(409);
  expect(
    await raw.systemAuditLog.findFirst({
      where: {
        tenantId,
        action: 'handover.submit',
        metadata: { path: ['result'], equals: 'SUCCESS' },
      },
    }),
  ).toMatchObject({
    targetMembershipId,
    metadata: {
      iam_versions: {
        operator: { membership_version: '1', admin_version: '1' },
        target: { membership_version: '1', admin_version: '1', source: 'IAM' },
      },
    },
  });
  const row = await raw.actionItem.findUniqueOrThrow({ where: { id: before.id } });
  expect(row).toMatchObject({
    assigneeMembershipId: targetMembershipId,
    reviewerMembershipId: sourceMembershipId,
    status: before.status,
    evidenceImageUrls: ['proof'],
  });
  expect(await raw.actionItemLog.count({ where: { tenantId, logType: 'TRANSFER' } })).toBe(2);
  expect(await raw.memberGrant.findMany({ where: { tenantId }, orderBy: { id: 'asc' } })).toEqual(
    roles,
  );
  expect(await raw.storeDefault.count({ where: { tenantId } })).toBe(0);
  const back = { sourceMembershipId: targetMembershipId };
  const again = (await f.preview(back)).json().data;
  expect(
    (await f.submit(again.version, { ...back, targetMembershipId: sourceMembershipId })).json()
      .data,
  ).toEqual({ transferred: 2 });
  expect((await submit()).statusCode).toBe(409);
});
it('keeps whole mixed batches and all SOP sources in one grant, rejects revoked targets and stale sets', async () => {
  const f = await setup();
  const { targetMembershipId, tenantId } = f;
  await f.add();
  await f.promoted([f.shop, f.second]);
  const codes = [
    'action.read',
    'handover.assignee.receive',
    'sop.read',
    'sop.task.receive',
    'action.rectify.execute',
  ];
  await f.hold(await f.custom('一', codes), [f.west], targetMembershipId);
  await f.hold(await f.custom('二', codes), [f.east], targetMembershipId);
  expect((await f.preview()).json().data).toMatchObject({ count: 2, options: [] });
  const id = await f.hold(await f.custom('三', codes), [f.west, f.east], targetMembershipId);
  const preview = (await f.preview()).json().data;
  expect(preview.options).toEqual([{ membershipId: targetMembershipId, name: '同名' }]);
  await f.add();
  expect((await f.submit(preview.version)).statusCode).toBe(409);
  const fresh = (await f.preview()).json().data;
  people.get(targetMembershipId)!.membershipStatus = 'DISABLED';
  expect((await f.submit(fresh.version)).statusCode).toBe(409);
  people.get(targetMembershipId)!.membershipStatus = 'ACTIVE';
  await raw.grantScope.deleteMany({ where: { grantId: id, tenantId, regionId: f.east } });
  expect((await f.submit(fresh.version)).statusCode).toBe(409);
  expect(await raw.actionItemLog.count({ where: { tenantId } })).toBe(0);
  await f.promoted([f.shop, f.outside]);
  expect((await f.preview({}, f.delegate)).json().code).toBe(20001);
  expect((await f.preview({ storeId: randomUUID() })).statusCode).toBe(404);
});
it('201 tasks: concurrent last revision and a failed Redis consume both roll back the whole batch', async () => {
  const f = await setup();
  await f.hold(f.selected, [f.west], f.targetMembershipId);
  const first = await f.add();
  await raw.actionItem.createMany({
    data: Array.from({ length: 200 }, () => ({
      ...first,
      id: randomUUID(),
      sopSnapshot: undefined,
      freeKeywords: [],
      evidenceImageUrls: [],
    })),
  });
  const data = (await f.generic()).json().data;
  expect(data.ids).toHaveLength(201);
  await raw.actionItem.update({ where: { id: data.ids[200] }, data: { title: '更新' } });
  expect((await f.commit(data)).statusCode).toBe(409);
  const fresh = (await f.generic()).json().data;
  const del = jest
    .spyOn(http.app.get(RedisService), 'del')
    .mockResolvedValueOnce(0)
    .mockRejectedValueOnce(new Error('offline'));
  try {
    expect((await f.commit(fresh)).statusCode).toBe(409);
    expect((await f.commit(fresh)).statusCode).toBe(503);
  } finally {
    del.mockRestore();
  }
  const where = { tenantId: f.tenantId };
  expect(await raw.actionItemLog.count({ where })).toBe(0);
  expect(
    await raw.actionItem.count({ where: { ...where, assigneeMembershipId: f.sourceMembershipId } }),
  ).toBe(201);
  expect((await f.commit(fresh)).json().data).toEqual({ transferred: 201 });
});
it('separates reviewer and inspection receipts and rejects late former owners', async () => {
  const f = await setup();
  await f.hold(f.selected, [f.west], f.targetMembershipId);
  const row = await f.add();
  const kind = 'REVIEWER';
  const p = (await f.preview({ kind })).json().data;
  expect((await f.submit(p.version, { kind })).statusCode).toBe(200);
  expect(
    (
      await f.call('/' + row.id + '/defer', {
        deadline_at: new Date(Date.now() + 86400000).toISOString(),
        reason: '迟到',
      })
    ).statusCode,
  ).toBe(403);
  const res = await http.call(f.actor, 'POST', '/inspections', {
    store_id: f.shop,
    client_msg_id: randomUUID(),
    inspect_mode: null,
    raw_text: '原记录',
  });
  const id = res.json().data.ids[0];
  await raw.inspectionSession.update({ where: { id }, data: { aiStatus: 'PENDING_CONFIRM' } });
  const pending = { kind: 'PENDING_INSPECTION' };
  const a = (await f.preview(pending)).json().data;
  expect((await f.submit(a.version, pending)).statusCode).toBe(200);
  expect(await raw.inspectionSession.findUnique({ where: { id } })).toMatchObject({
    rawText: '原记录',
    submittedByMembershipId: f.sourceMembershipId,
    supervisorMembershipId: f.targetMembershipId,
  });
  expect(
    await raw.systemAuditLog.findFirst({ where: { resourceId: id, action: 'TRANSFER' } }),
  ).toMatchObject({
    metadata: {
      kind: pending.kind,
      to: { membershipId: f.targetMembershipId },
      from: { membershipId: f.sourceMembershipId },
    },
  });
});
it('the receiving session can defer, send back and approve only after an explicit transfer', async () => {
  const f = await setup();
  const grantId = await f.hold(f.selected, [f.west], f.targetMembershipId);
  const next = {
    ...f.actor,
    ...f.other,
    grantId,
    sessionRef: randomUUID().replaceAll('-', '').repeat(2),
  };
  await raw.roleSession.create({
    data: {
      tenantId: f.tenantId,
      membershipId: f.targetMembershipId,
      grantId,
      roleId: f.selected,
      clientId: next.clientId,
      sessionRef: next.sessionRef,
      contextVersion: 1n,
      expiresAt: new Date(Date.now() + 600000),
    },
  });
  const deadlineAt = new Date();
  const row = await f.add({
    actionType: 'NEW_STORE_PREP',
    deadlineAt,
    originalDeadlineAt: deadlineAt,
  });
  const path = '/actions/' + row.id;
  const act = (op: string, payload: object) => http.call(next, 'POST', path + '/' + op, payload);
  const note = { content_text: '核对' };
  expect((await act('submit-prep', note)).statusCode).toBe(403);
  for (const kind of ['ASSIGNEE', 'REVIEWER']) {
    const ready = await f.preview({ kind });
    expect((await f.submit(ready.json().data.version, { kind })).statusCode).toBe(200);
  }
  expect(
    (
      await act('defer', {
        deadline_at: new Date(Date.now() + 86400000).toISOString(),
        reason: '延期',
      })
    ).statusCode,
  ).toBe(200);
  expect((await act('submit-prep', note)).statusCode).toBe(200);
  expect((await act('reject', note)).statusCode).toBe(200);
  expect((await act('submit-prep', note)).statusCode).toBe(200);
  expect((await act('approve', note)).statusCode).toBe(200);
  expect(await raw.actionItem.findUnique({ where: { id: row.id } })).toMatchObject({
    status: 'DONE',
    originalDeadlineAt: row.deadlineAt,
  });
});
it('a concurrent work-store lock invalidates the waiting serializable transfer', async () => {
  const f = await setup();
  await f.hold(f.selected, [f.west], f.targetMembershipId);
  const row = await f.add();
  const data = (await f.generic()).json().data;
  let post: Promise<Awaited<ReturnType<typeof f.commit>>> | undefined;
  await raw.$transaction(async (tx) => {
    await tx.store.update({ where: { id: f.shop }, data: { status: 'ACTIVE' } });
    post = Promise.resolve(f.commit(data));
    for (let i = 0; i < 150; i++) {
      const [blocked] = await tx.$queryRaw<
        { waiting: boolean }[]
      >`SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting`;
      if (blocked.waiting) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('missing store lock wait');
  });
  expect((await post!)?.statusCode).toBe(409);
  expect(await raw.actionItemLog.count({ where: { actionItemId: row.id } })).toBe(0);
});

it('records the requested recipient on denied transfers without recording the preview', async () => {
  const f = await setup();
  const { tenantId, targetMembershipId, delegate } = f;
  const version = 'x'.repeat(43);
  expect((await f.submit(version, {}, delegate)).statusCode).toBe(403);
  const post = (id: string) =>
    http.call(delegate, 'POST', '/transfers', {
      kind: 'ASSIGNEE',
      target_membership_id: id,
      ids: [randomUUID()],
      version,
    });
  expect((await post(targetMembershipId)).statusCode).toBe(403);
  const other = (await setup()).targetMembershipId;
  expect((await post(other)).statusCode).toBe(403);
  const rows = await raw.systemAuditLog.findMany({
    where: { tenantId, action: 'handover.submit' },
  });
  expect(rows).toHaveLength(3);
  const linked = rows.filter((r) => r.targetMembershipId === targetMembershipId);
  expect(linked).toHaveLength(2);
  expect(linked.map((r) => r.resourceId)).toContain(f.shop);
  expect(rows).toContainEqual(
    expect.objectContaining({
      targetMembershipId: null,
      metadata: expect.objectContaining({ requested_membership_id: other }),
    }),
  );
  for (const row of rows) {
    expect(row.metadata).toMatchObject({ result: 'DENIED' });
    expect(JSON.stringify(row.metadata)).not.toContain(version);
  }
});

it('rejects old user query fields before consuming either preview and audits IAM refusal', async () => {
  const f = await setup();
  await f.hold(f.selected, [f.west], f.targetMembershipId);
  await f.add();
  const data = (await f.generic()).json().data;
  const submitted = { kind: 'ASSIGNEE', target_membership_id: f.targetMembershipId, ...data };
  expect(
    (await http.call(f.admin, 'POST', '/transfers?target_user_id=' + randomUUID(), submitted))
      .statusCode,
  ).toBe(400);
  expect(
    (
      await http.call(f.admin, 'POST', '/work/handover?source=' + randomUUID(), {
        ...f.scope,
        targetMembershipId: f.targetMembershipId,
        version: data.version,
      })
    ).statusCode,
  ).toBe(400);
  jest
    .mocked(http.app.get(MemberDirectory).verify)
    .mockRejectedValueOnce(
      internalFailure({ status: 403, data: { code: 'PRODUCT_NOT_SUBSCRIBED' } }),
    );
  expect((await f.commit(data)).statusCode).toBe(403);
  expect(
    await raw.systemAuditLog.findMany({
      where: { tenantId: f.tenantId, action: 'handover.submit' },
    }),
  ).toMatchObject([
    {
      targetMembershipId: f.targetMembershipId,
      resourceId: f.shop,
      metadata: { result: 'DENIED', reason: 'PRODUCT_NOT_SUBSCRIBED' },
    },
  ]);
  expect(await raw.actionItemLog.count({ where: { tenantId: f.tenantId } })).toBe(0);
  expect((await f.commit(data)).statusCode).toBe(200);
});

it('requires editing capability to take over an action plan inspection missing its review date', async () => {
  const f = await setup();
  const { tenantId, targetMembershipId } = f;
  const ops = [
    'action.read',
    'action.plan.review',
    'inspection.received.read',
    'inspection.confirm',
    'handover.inspection.receive',
  ];
  await f.hold(await f.custom('只确认', ops), [f.west], targetMembershipId);
  const res = await http.call(f.actor, 'POST', '/inspections', {
    store_id: f.shop,
    client_msg_id: randomUUID(),
    inspect_mode: null,
    raw_text: '行动计划',
  });
  const id = res.json().data.ids[0];
  await raw.inspectionSession.update({ where: { id }, data: { aiStatus: 'PENDING_CONFIRM' } });
  const card = await raw.inspectionCard.create({
    data: {
      tenantId,
      sessionId: id,
      categoryId: f.category.id,
      riskLevel: 'NORMAL_ISSUE',
      summary: '待补复盘日',
      generateAction: true,
      suggestedActionType: 'ACTION_PLAN',
    },
  });
  const pending = { kind: 'PENDING_INSPECTION' };
  const preview = async () => (await f.preview(pending)).json().data;
  const missing = await preview();
  expect(missing.options).toEqual([]);
  expect((await f.submit(missing.version, pending)).statusCode).toBe(409);
  const ready = [{ membershipId: targetMembershipId, name: '同名' }];
  await raw.inspectionCard.update({
    where: { id: card.id },
    data: { deadlineAt: new Date(Date.now() + 86400000) },
  });
  expect((await preview()).options).toEqual(ready);
  await raw.inspectionCard.update({ where: { id: card.id }, data: { deadlineAt: null } });
  await f.hold(
    await f.custom('可补录', [...ops, 'inspection.card.update']),
    [f.west],
    targetMembershipId,
  );
  const editable = await preview();
  expect(editable.options).toEqual(ready);
  expect((await f.submit(editable.version, pending)).statusCode).toBe(200);
});

it('checks all saved evaluation targets before handing over to a recipient unable to edit cards', async () => {
  const f = await setup();
  const { tenantId, targetMembershipId } = f;
  const ops = [
    'inspection.received.read',
    'inspection.confirm',
    'inspection.evaluate',
    'handover.inspection.receive',
  ];
  await f.hold(await f.custom('确认评价', ops), [f.west], targetMembershipId);
  const res = await http.call(f.actor, 'POST', '/inspections', {
    store_id: f.shop,
    client_msg_id: randomUUID(),
    inspect_mode: null,
    raw_text: '评价',
  });
  const id = res.json().data.ids[0];
  await raw.inspectionSession.update({ where: { id }, data: { aiStatus: 'PENDING_CONFIRM' } });
  const card = await raw.inspectionCard.create({
    data: {
      tenantId,
      sessionId: id,
      categoryId: f.category.id,
      riskLevel: 'NORMAL_ISSUE',
      summary: '待确认评价',
    },
  });
  const tag = f.category.items[0];
  await raw.bizTagRelation.create({
    data: {
      tenantId,
      bizId: card.id,
      bizType: 'INSPECTION_CARD',
      tagItemId: tag.id,
      tagNameSnapshot: tag.name,
    },
  });
  const evaluated = await f.custom('可评价', ['inspection.target.eligible']);
  const targets = [await f.person(), await f.person()];
  for (const t of targets) {
    await f.hold(evaluated, [f.west], t.membershipId);
    people.set(t.membershipId, { ...people.get(targetMembershipId)!, ...t });
    await raw.inspectionCardTarget.create({
      data: { tenantId, cardId: card.id, ...t, nameSnapshot: '被评价人' },
    });
  }
  const pending = { kind: 'PENDING_INSPECTION' };
  const preview = async () => (await f.preview(pending)).json().data;
  const ready = [{ membershipId: targetMembershipId, name: '同名' }];
  const valid = await preview();
  expect(valid.options).toEqual(ready);
  const second = targets[1].membershipId;
  people.get(second)!.accountStatus = 'DISABLED';
  expect((await f.submit(valid.version, pending)).statusCode).toBe(409);
  expect((await preview()).options).toEqual([]);
  people.get(second)!.accountStatus = 'ACTIVE';
  expect((await preview()).options).toEqual(ready);
  await raw.businessProfile.updateMany({
    where: { tenantId, membershipId: second },
    data: { accessStatus: 'LEAVING' },
  });
  const invalid = await preview();
  expect(invalid.options).toEqual([]);
  expect((await f.submit(invalid.version, pending)).statusCode).toBe(409);
  const roleId = await f.custom('可改评价', [...ops, 'inspection.card.update']);
  const grantId = await f.hold(roleId, [f.west], targetMembershipId);
  const editable = await preview();
  expect(editable.options).toEqual(ready);
  expect((await f.submit(editable.version, pending)).statusCode).toBe(200);
  expect(await raw.inspectionCardTarget.count({ where: { tenantId, cardId: card.id } })).toBe(2);
  const next = {
    ...f.actor,
    ...f.other,
    grantId,
    roleId,
    sessionRef: randomUUID().replaceAll('-', '').repeat(2),
  };
  await raw.roleSession.create({
    data: {
      tenantId,
      membershipId: targetMembershipId,
      grantId,
      roleId,
      clientId: next.clientId,
      sessionRef: next.sessionRef,
      contextVersion: 1n,
      expiresAt: new Date(Date.now() + 600000),
    },
  });
  const route = '/inspections/' + id;
  expect(
    (
      await http.call(next, 'PATCH', route + '/cards/' + card.id, {
        target_membership_ids: [targets[0].membershipId],
      })
    ).statusCode,
  ).toBe(200);
  expect(
    (await http.call(next, 'POST', route + '/confirm', { decisions: [] })).json().data,
  ).toEqual({ inspection_id: id, action_ids: [] });
});

it('AC42 single transfer and PC handover compete for the same revision', async () => {
  const f = await setup(['action.transfer']);
  await f.hold(f.selected, [f.west], f.targetMembershipId);
  const row = await f.add();
  const path = '/' + row.id;
  const pc = (await f.preview()).json().data;
  const mini = (await f.call(path + '/transfer-options')).json().data;
  const responses = await Promise.all([
    f.submit(pc.version),
    f.call(path + '/transfer', {
      assignee_membership_id: f.targetMembershipId,
      content_text: '调班',
      version: mini.version,
    }),
  ]);
  expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  expect(
    await raw.actionItemLog.count({ where: { actionItemId: row.id, logType: 'TRANSFER' } }),
  ).toBe(1);
  expect(await raw.actionItem.findUnique({ where: { id: row.id } })).toMatchObject({
    revision: 1n,
    assigneeMembershipId: f.targetMembershipId,
    reviewerMembershipId: f.sourceMembershipId,
  });
});
