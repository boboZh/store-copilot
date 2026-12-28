import * as tenantQueries from '../src/infra/prisma/tenant-query';
import { randomUUID } from 'node:crypto';
import { managementApp, managementTenant } from './management-fixture';
import { raw, db } from './rbac-fixture';
import { MemberDirectory, Membership } from '../src/modules/members/member-directory';
import { requestContext } from '../src/common/context/request-context';
import { InspectionWriter } from '../src/modules/inspections/inspection-writer';
import { TagRelationsService } from '../src/modules/tags/tag-relations.service';
import { TagsService } from '../src/modules/tags/tags.service';

let http: Awaited<ReturnType<typeof managementApp>>;
const members = new Map<string, Membership>();
beforeAll(async () => {
  http = await managementApp();
  jest
    .spyOn(http.app.get(MemberDirectory), 'verify')
    .mockImplementation(async (_tenant, ids) => ids.map((id) => members.get(id)!));
});
afterAll(async () => {
  await http?.app.close();
});
const rights = [
  'inspection.read',
  'inspection.evaluate',
  'inspection.confirm',
  'inspection.card.create',
  'inspection.card.update',
  'inspection.card.discard',
  'action.read',
  'action.rectify.execute',
  'action.rectify.review',
  'action.plan.review',
  'action.plan.execute',
  'action.plan.progress',
];
async function setup(ops = rights) {
  const f = await managementTenant(['inspection.create', ...ops]);
  const actor = { ...f.delegate, clientType: 'WECHAT_MINI' as const };
  const { tenantId, west } = f;
  const { id: store_id } = await raw.store.create({
    data: { tenantId, regionId: west, name: '西店', storeCode: 'I', lifecycleStage: 'REGULAR' },
  });
  const owner = actor.membershipId;
  async function addPerson(
    p: { membershipId: string; accountId: string },
    name: string,
    ops: string[],
  ) {
    members.set(p.membershipId, {
      ...p,
      displayName: name,
      accountStatus: 'ACTIVE',
      membershipStatus: 'ACTIVE',
      membershipVersion: 1n,
      adminVersion: 1n,
      productAdmin: false,
    });
    if (ops.length) await f.hold(await f.custom(name, ops), [west], p.membershipId);
    return p.membershipId;
  }
  await addPerson(actor, '负责人', []);
  const target = await addPerson(await f.person(), '被评价人', ['inspection.target.eligible']);
  const worker = await addPerson(await f.person(), '执行人', [
    'action.read',
    'action.rectify.execute',
    'wechat.dispatch.receive',
  ]);
  const call = (url: string, body?: object) => http.call(actor, body ? 'POST' : 'GET', url, body);
  const submission = {
    store_id,
    client_msg_id: randomUUID(),
    inspect_mode: null,
    raw_text: '请执行人处理',
  };
  const submitted = await call('/inspections', submission);
  expect(submitted.statusCode).toBe(200);
  const id = submitted.json().data.id ?? submitted.json().data.ids[0];
  const base = '/inspections/' + id;
  // The snapshot test renames this tag. The reserved “其他” tag cannot be renamed.
  const category = await raw.tagCategory.findFirstOrThrow({
    where: { tenantId, workstream: 'B', items: { some: { isDefaultOther: false } } },
    include: { items: { where: { isDefaultOther: false } } },
  });
  const tag = category.items[0].id;
  const card = {
    category_id: category.id,
    tag_item_ids: [tag],
    free_keywords: [],
    risk_level: 'FOOD_SAFETY_REDLINE' as const,
    summary: '清洁',
    generate_action: true,
    suggested_action_type: 'COMPLIANCE_FIX' as const,
    deadline_at: null,
    target_membership_ids: [] as string[],
    evidence_image_urls: [] as string[],
  };
  async function failed() {
    await raw.inspectionSession.updateMany({ where: { id }, data: { aiStatus: 'FAILED' } });
  }
  const add = async (extra: object = {}) => {
    const response = await call(base + '/cards', { ...card, ...extra });
    expect(response.statusCode).toBe(200);
    return response.json().data.id as string;
  };
  const decision = (
    card_id: string,
    assignee_membership_id = worker,
    reviewer_membership_id = owner,
  ) => ({ card_id, assignee_membership_id, reviewer_membership_id });
  const preview = (decisions: object[]) =>
    call('/confirmations', {
      operation: 'inspection.confirm',
      source_id: id,
      payload: { decisions },
    });
  const commit = (decisions: object[], confirmation_id?: string) =>
    call(base + '/confirm', { decisions, confirmation_id });
  return {
    ...f,
    card,
    call,
    owner,
    target,
    worker,
    base,
    submission,
    store_id,
    actor,
    id,
    failed,
    add,
    tag,
    decision,
    preview,
    commit,
  };
}
it('separates evaluation and execution, checks deletion, immutable submission, pure archive and discard', async () => {
  const f = await setup();
  const { call, base, target, worker } = f;
  await f.failed();
  const cards = base + '/cards';
  expect((await call(cards, { ...f.card, target_membership_ids: [worker] })).statusCode).toBe(409);
  const id = await f.add({ generate_action: false, target_membership_ids: [target] });
  const discard = await f.add();
  const targets = (await call(base + '/people')).json().data;
  expect(targets).toEqual({
    assignees: [],
    reviewers: [],
    targets: [{ membership_id: target, name: '被评价人' }],
  });
  const options = (await call(base + '/people?action_type=COMPLIANCE_FIX')).json().data;
  expect(options.assignees.map((m: { membership_id: string }) => m.membership_id)).toEqual(
    [worker, f.owner].sort(),
  );
  expect(options.reviewers).toEqual([{ membership_id: f.owner, name: '负责人' }]);
  expect((await call(cards + '/' + discard, { card_status: 'DISCARDED' })).statusCode).toBe(200);
  const staleCard = await call(cards + '/' + discard, { summary: '改' });
  expect(staleCard.statusCode).toBe(409);
  expect(staleCard.json()).toMatchObject({ code: 10005, details: { reason: 'REVISION_CONFLICT' } });
  await raw.rolePermission.deleteMany({
    where: { tenantId: f.tenantId, roleId: f.selected, permissionCode: 'inspection.evaluate' },
  });
  expect((await call(base + '/people')).statusCode).toBe(403);
  expect((await call(base + '/people?action_type=COMPLIANCE_FIX')).json().data.targets).toEqual([]);
  expect((await call(cards + '/' + id, { target_membership_ids: [] })).statusCode).toBe(403);
  expect((await f.commit([])).statusCode).toBe(403);
  await raw.rolePermission.create({
    data: { tenantId: f.tenantId, roleId: f.selected, permissionCode: 'inspection.evaluate' },
  });
  expect(
    (await http.call(f.actor, 'PATCH', cards + '/' + id, { target_membership_ids: [] })).statusCode,
  ).toBe(200);
  expect((await f.commit([])).json().data).toEqual({ inspection_id: f.id, action_ids: [] });
  expect((await f.commit([])).statusCode).toBe(409);
  expect(await raw.actionItem.count({ where: { tenantId: f.tenantId } })).toBe(0);
  expect((await call('/inspections', f.submission)).json().data.inspect_mode).toBe('REMOTE');
  expect((await call('/inspections', { ...f.submission, inspect_mode: 'REMOTE' })).statusCode).toBe(
    409,
  );
});
it('computes confirmation rights from the whole inspection even for filtered card lists', async () => {
  const f = await setup();
  await f.failed();
  const visible = await f.add({ generate_action: false });
  const other = await raw.tagCategory.findFirstOrThrow({
    where: { tenantId: f.tenantId, workstream: 'B', id: { not: f.card.category_id } },
    include: { items: true },
  });
  const evaluated = await f.add({
    generate_action: false,
    category_id: other.id,
    tag_item_ids: [other.items[0].id],
    target_membership_ids: [f.target],
  });
  await raw.rolePermission.deleteMany({
    where: { tenantId: f.tenantId, roleId: f.selected, permissionCode: 'inspection.evaluate' },
  });
  expect((await f.call(f.base)).json().data.allowed_operations).not.toContain('inspection.confirm');
  for (const filter of ['category_id=' + f.card.category_id, 'tag_item_id=' + f.tag]) {
    const row = (await f.call('/inspections?' + filter)).json().data.items[0];
    expect(row.cards).toEqual([expect.objectContaining({ id: visible })]);
    expect(row.allowed_operations).not.toContain('inspection.confirm');
  }
  expect(
    (await f.call(f.base + '/cards/' + evaluated, { card_status: 'DISCARDED' })).statusCode,
  ).toBe(200);
  const list = await f.call('/inspections?tag_item_id=' + f.tag);
  expect(list.json().data.items[0].allowed_operations).toContain('inspection.confirm');
});

it('only evaluation permission allows targets without dispatch candidates', async () => {
  const f = await setup(['inspection.read', 'inspection.evaluate']);
  expect((await f.call(f.base + '/people')).json().data.assignees).toEqual([]);
  expect((await f.call(f.base + '/people?action_type=COMPLIANCE_FIX')).statusCode).toBe(403);
});
it('narrow receipt requires current ownership, exact resource and store in detail, SQL, tag and summary', async () => {
  const f = await setup();
  await f.failed();
  await f.add();
  await f.add();
  const { tenantId, owner, id, store_id, call, base } = f;
  await raw.rolePermission.deleteMany({
    where: { tenantId, roleId: f.selected, permissionCode: 'inspection.read' },
  });
  await raw.rolePermission.create({
    data: { tenantId, roleId: f.selected, permissionCode: 'inspection.received.read' },
  });
  const receipt = (storeId: string) =>
    raw.systemAuditLog.create({
      data: {
        tenantId,
        action: 'TRANSFER',
        resourceType: 'INSPECTION_SESSION',
        resourceId: id,
        metadata: { kind: 'PENDING_INSPECTION', storeId, to: { membershipId: owner } },
      },
    });
  const verify = async (allowed: boolean) => {
    for (const path of ['/inspections', '/inspections?limit=1&tag_item_id=' + f.tag]) {
      const list = (await call(path)).json().data;
      expect(list.items).toHaveLength(allowed ? 1 : 0);
      expect(list.next_cursor).toBeNull();
    }
    expect((await call(base)).statusCode).toBe(allowed ? 200 : 403);
    expect((await call('/inspections/pending-confirm-summary')).json().data).toEqual({
      count: allowed ? 1 : 0,
      latest_id: allowed ? id : null,
    });
  };
  await receipt(randomUUID());
  await verify(false);
  await receipt(store_id);
  await verify(true);
  const p = await f.person();
  await raw.inspectionSession.updateMany({
    where: { id },
    data: {
      supervisorMembershipId: p.membershipId,
      supervisorAccountId: p.accountId,
      supervisorNameSnapshot: '接任',
    },
  });
  await verify(false);
  expect((await call('/inspections', f.submission)).json().code).toBe(30004);
});
it('AC30 retains explicit speech selection and immutable snapshot, latest edit wins, omitted or cleared remain distinct', async () => {
  const f = await setup();
  const { worker, target, owner, id, tenantId, base, call } = f;
  const writer = new InspectionWriter(db, new TagRelationsService(db, http.app.get(TagsService)));
  const original = { assignee: { membershipId: worker }, targets: [target, owner] };
  function snap(id: string) {
    const m = members.get(id)!;
    return { membershipId: id, accountId: m.accountId, nameSnapshot: m.displayName };
  }
  await requestContext.runForTenant(tenantId, () =>
    db.$transaction((tx) =>
      writer.accept(
        { tenantId, sourceId: id, retryCount: 0 },
        {
          cards: [
            {
              fields: { ...f.card, assignee_membership_id: worker },
              specified: snap(worker),
              targets: [snap(target)],
              original,
            },
          ],
          inspectMode: null,
        },
        tx,
      ),
    ),
  );
  const read = async () => (await call(base)).json().data.cards[0];
  const initial = await read();
  expect(initial).toMatchObject({
    assignee_membership_id: worker,
    target_membership_ids: [target],
    extracted_entities: original,
  });
  expect(initial).not.toHaveProperty('assignee_origin');
  const url = base + '/cards/' + initial.id;
  const state = () => raw.inspectionCard.findFirstOrThrow({ where: { id: initial.id } });
  expect((await call(url, { summary: '仅改内容' })).statusCode).toBe(200);
  expect((await state()).assigneeOrigin).toBe('AI');
  const specified = {
    assigneeMembershipId: worker,
    assigneeAccountId: snap(worker).accountId,
    assigneeNameSnapshot: snap(worker).nameSnapshot,
    assigneeOrigin: 'AI',
  };
  const off = { generate_action: false, suggested_action_type: null, deadline_at: null };
  expect((await call(url, off)).statusCode).toBe(200);
  expect(await state()).toMatchObject({ ...specified, generateAction: false });
  expect((await read()).assignee_membership_id).toBe(worker);
  const on = { generate_action: true, suggested_action_type: 'COMPLIANCE_FIX' };
  expect((await call(url, on)).statusCode).toBe(200);
  expect(await state()).toMatchObject({ ...specified, generateAction: true });
  expect((await call(url, { assignee_origin: 'MANUAL' })).statusCode).toBe(400);
  expect((await call(url, { assignee_membership_id: owner })).statusCode).toBe(200);
  expect(await state()).toMatchObject({ assigneeOrigin: 'MANUAL', extractedEntities: original });
  expect((await read()).assignee_membership_id).toBe(owner);
  expect((await call(url, { assignee_membership_id: null })).statusCode).toBe(200);
  expect(await state()).toMatchObject({
    assigneeOrigin: null,
    assigneeMembershipId: null,
    extractedEntities: original,
  });
});
it('rechecks a retained manual assignee on reactivation and allows explicit clearing while off', async () => {
  const f = await setup();
  await f.failed();
  const id = await f.add({ assignee_membership_id: f.worker });
  const url = f.base + '/cards/' + id;
  const state = () => raw.inspectionCard.findFirstOrThrow({ where: { id } });
  const worker = members.get(f.worker)!;
  worker.accountStatus = 'DISABLED';
  expect((await f.call(url, { generate_action: false })).statusCode).toBe(200);
  const on = { generate_action: true, suggested_action_type: 'COMPLIANCE_FIX' };
  expect((await f.call(url, on)).statusCode).toBe(409);
  expect(await state()).toMatchObject({
    generateAction: false,
    assigneeMembershipId: f.worker,
    assigneeAccountId: worker.accountId,
    assigneeNameSnapshot: worker.displayName,
    assigneeOrigin: 'MANUAL',
  });
  expect((await f.call(url, { assignee_membership_id: null })).statusCode).toBe(200);
  expect(await state()).toMatchObject({
    assigneeMembershipId: null,
    assigneeAccountId: null,
    assigneeNameSnapshot: null,
    assigneeOrigin: null,
  });
  expect((await f.call(url, on)).json().data.assignee_membership_id).toBeNull();
});
it('archives without dispatch when a retained assignee is no longer eligible', async () => {
  const f = await setup();
  await f.failed();
  const id = await f.add({ assignee_membership_id: f.worker });
  members.get(f.worker)!.accountStatus = 'DISABLED';
  const result = await http.call(f.actor, 'PATCH', f.base + '/cards/' + id, {
    generate_action: false,
  });
  expect(result.json().data).toMatchObject({
    generate_action: false,
    assignee_membership_id: f.worker,
  });
  expect((await f.commit([])).json().data).toEqual({ inspection_id: f.id, action_ids: [] });
  expect(await raw.actionItem.count({ where: { tenantId: f.tenantId } })).toBe(0);
});
it.each([false, true])(
  'rolls back the entire session on stale evaluation (generate=%s)',
  async (generate) => {
    const f = await setup();
    await f.failed();
    const one = await f.add(),
      two = await f.add({ target_membership_ids: [f.target], generate_action: generate });
    const choices = [f.decision(one), ...(generate ? [f.decision(two)] : [])];
    const result = await f.preview(choices);
    expect(result.statusCode).toBe(200);
    members.get(f.target)!.accountStatus = 'DISABLED';
    expect((await f.commit(choices, result.json().data.confirmation_id)).statusCode).toBe(409);
    expect(
      await raw.inspectionCard.count({ where: { sessionId: f.id, cardStatus: 'PENDING_CONFIRM' } }),
    ).toBe(2);
    expect(await raw.actionItem.count({ where: { tenantId: f.tenantId } })).toBe(0);
    expect(await raw.notificationLog.count({ where: { tenantId: f.tenantId } })).toBe(0);
  },
);
it('requires complete decisions, first claim revision and NOWAIT, one winner persists all cards, tag snapshots and events', async () => {
  const f = await setup();
  await f.failed();
  const first = await f.add(),
    second = await f.add();
  const choices = [f.decision(first), f.decision(second, f.owner)];
  expect((await f.preview(choices.slice(1))).statusCode).toBe(409);
  const preview = async () => {
    const r = await f.preview(choices);
    expect(r.statusCode).toBe(200);
    return r.json().data.confirmation_id;
  };
  const old = await preview();
  expect((await f.call(f.base + '/cards/' + first, { summary: '新内容' })).statusCode).toBe(200);
  expect((await f.commit(choices, old)).statusCode).toBe(409);
  const key = await preview();
  await raw.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM stores WHERE id=${f.store_id}::uuid FOR UPDATE`;
    expect((await f.commit(choices, key)).statusCode).toBe(409);
  });
  expect((await f.call(f.base)).json().data.ai_status).toBe('PENDING_CONFIRM');
  const response = await f.commit(choices, key);
  expect(response.statusCode).toBe(200);
  const ids = response.json().data.action_ids;
  expect(ids).toHaveLength(2);
  expect(
    (await f.call(f.base))
      .json()
      .data.cards.map((c: { action_item_id: string }) => c.action_item_id)
      .sort(),
  ).toEqual([...ids].sort());
  expect((await f.commit(choices, key)).json().data.action_ids).toEqual(ids);
  expect(await raw.actionItem.count({ where: { tenantId: f.tenantId, status: 'TODO' } })).toBe(2);
  expect(await raw.bizTagRelation.count({ where: { bizId: { in: ids }, tagItemId: f.tag } })).toBe(
    2,
  );
  expect(await raw.notificationLog.count({ where: { tenantId: f.tenantId } })).toBe(2);
});
it('non-rectification requires current reviewer and explicit review date, no defaults', async () => {
  const f = await setup();
  await f.failed();
  const id = await f.add({ deadline_at: '2027-01-01T12:00:00Z' });
  const url = f.base + '/cards/' + id;
  expect(
    (await f.call(url, { suggested_action_type: 'ACTION_PLAN' })).json().data.deadline_at,
  ).toBeNull();
  const choices = [f.decision(id, f.owner)];
  expect((await f.preview(choices)).statusCode).toBe(409);
  await f.call(url, { deadline_at: '2027-01-02T12:00:00Z' });
  const people = (await f.call(f.base + '/people?action_type=ACTION_PLAN')).json().data;
  expect(people).not.toHaveProperty('assignee_reason');
  expect(people.reviewers).toEqual([{ membership_id: f.owner, name: '负责人' }]);
  expect((await f.preview([f.decision(id, f.owner, f.worker)])).statusCode).toBe(409);
  const result = await f.preview(choices);
  expect(result.statusCode).toBe(200);
  expect((await f.commit(choices, result.json().data.confirmation_id)).statusCode).toBe(200);
});

it('reports store scope denial for an explicit out-of-scope inspection filter', async () => {
  const f = await setup();
  const outside = await raw.store.create({
    data: {
      tenantId: f.tenantId,
      regionId: await f.region('其他区域'),
      name: '范围外',
      storeCode: 'OTHER',
      lifecycleStage: 'REGULAR',
    },
  });
  const response = await f.call('/inspections?store_id=' + outside.id);
  expect(response.statusCode).toBe(403);
  expect(response.json().code).toBe(20001);
  expect((await f.call('/inspections?store_id=' + f.store_id)).statusCode).toBe(200);
});

it('requires one role covering execution and receipt for the dispatch event', async () => {
  const f = await setup();
  await f.failed();
  const id = await f.add();
  const grant = await raw.memberGrant.findFirstOrThrow({
    where: { tenantId: f.tenantId, membershipId: f.worker },
  });
  await raw.rolePermission.deleteMany({
    where: {
      tenantId: f.tenantId,
      roleId: grant.roleId,
      permissionCode: 'wechat.dispatch.receive',
    },
  });
  const receiver = await f.custom('仅接收', ['action.read', 'wechat.dispatch.receive']);
  await f.hold(receiver, [f.west], f.worker);
  const choices = [f.decision(id)];
  const preview = await f.preview(choices);
  expect(preview.statusCode).toBe(200);
  const result = await f.commit(choices, preview.json().data.confirmation_id);
  expect(result.statusCode).toBe(200);
  const rows = await raw.notificationLog.findMany({
    where: { tenantId: f.tenantId, scene: 'FOOD_SAFETY_DISPATCH', membershipId: f.worker },
    select: { channel: true },
  });
  expect(rows).toEqual([{ channel: 'IN_APP' }]);
});

it('classifies explicit inspection stores on both list and submission', async () => {
  const f = await setup();
  const { store_id } = await setup();
  const list = await f.call('/inspections?store_id=' + store_id);
  const create = await f.call('/inspections', {
    ...f.submission,
    store_id,
    client_msg_id: randomUUID(),
  });
  for (const res of [list, create]) {
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe(10004);
  }
});

it('batches inspection tag copies using only the verified snapshots of dispatched cards', async () => {
  const f = await setup();
  await f.failed();
  const first = await f.add();
  await f.add({ generate_action: false });
  const before = await raw.tagItem.findFirstOrThrow({ where: { id: f.tag } });
  const renamed = '新标签名称';
  await raw.tagItem.updateMany({ where: { id: f.tag }, data: { name: renamed } });
  const second = await f.add();
  const choices = [f.decision(second), f.decision(first)];
  const preview = await f.preview(choices);
  expect(preview.statusCode).toBe(200);
  const queries = jest.spyOn(tenantQueries, 'tenantQuery');
  try {
    const response = await f.commit(choices, preview.json().data.confirmation_id);
    expect(response.statusCode).toBe(200);
    // One read before locking, one inside the transaction. No per-card tag lookup.
    const calls = queries.mock.calls.filter(([model]) => model === 'BizTagRelation');
    expect(calls.map(([, operation]) => operation)).toEqual(['findMany', 'findMany', 'createMany']);
    const [secondTask, firstTask] = response.json().data.action_ids;
    const rows = await raw.bizTagRelation.findMany({
      where: { tenantId: f.tenantId, bizType: 'ACTION_ITEM' },
      select: { bizId: true, tagNameSnapshot: true },
    });
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        { bizId: firstTask, tagNameSnapshot: before.name },
        { bizId: secondTask, tagNameSnapshot: renamed },
      ]),
    );
  } finally {
    queries.mockRestore();
  }
});
