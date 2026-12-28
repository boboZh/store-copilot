import { DispatchPublisher } from '../src/modules/notifications/notification-queue';
import { PrismaService } from '../src/infra/prisma/prisma.service';
import { AuthorizationService } from '../src/modules/permissions/store-access.service';
import { VerifiedPeople } from '../src/modules/permissions/verified-people';
import { randomUUID } from 'node:crypto';
import { managementApp, managementTenant } from './management-fixture';
import { raw } from './rbac-fixture';
import { Confirmations, digest } from '../src/modules/actions/confirmations';
import { previewInput } from '../src/modules/actions/confirmation-input';
import { MemberDirectory, Membership } from '../src/modules/members/member-directory';
import { requestContext } from '../src/common/context/request-context';
import { RedisService } from '../src/infra/redis/redis.service';

let http: Awaited<ReturnType<typeof managementApp>>, service: Confirmations, redis: RedisService;
const people = new Map<string, Membership>();
let version = 1,
  fail = false;
beforeAll(async () => {
  http = await managementApp();

  redis = http.app.get(RedisService);
  jest
    .spyOn(http.app.get(MemberDirectory), 'verify')
    .mockImplementation(async (_tenant, ids) => ids.map((id) => people.get(id)!));
  // Isolate fault injection from the production plan adapter.
  service = new Confirmations(
    http.app.get(PrismaService),
    redis,
    http.app.get(AuthorizationService),
    http.app.get(VerifiedPeople),
    http.app.get(DispatchPublisher),
  );
  service.register('action.plan.create', (input) => {
    if (input.operation !== 'action.plan.create') throw new Error();
    const p = input.payload;
    return {
      access: async () => [p.store_id],
      draft: async (tx) => ({
        version,
        items: [{ ...p, source_ids: [] }],
        write: async (roles) => {
          const row = await tx.actionItem.create({
            data: {
              tenantId: requestContext.requireTenant(),
              storeId: p.store_id,
              categoryId: p.category_id,
              actionType: p.action_type,
              title: p.title,
              description: p.description,
              sourceType: 'MANUAL',
              riskLevel: p.risk_level,
              deadlineAt: p.deadline_at,
              originalDeadlineAt: p.deadline_at,
              ...roles[0],
            },
          });
          if (fail) throw new Error('模拟关联写失败');
          return [row.id];
        },
      }),
    };
  });
});
afterAll(async () => {
  await http?.app.close();
});
async function setup() {
  version = 1;
  fail = false;
  const { tenantId, delegate, west, refresh } = await managementTenant([
    'action.plan.create',
    'action.plan.review',
    'action.read',
    'action.plan.execute',
    'action.plan.progress',
  ]);
  const actor = { ...delegate, clientType: 'WECHAT_MINI' as const };
  const { id: store_id } = await raw.store.create({
    data: {
      tenantId,
      regionId: west,
      name: '确认测试店',
      storeCode: 'T',
      lifecycleStage: 'REGULAR',
    },
  });
  const { id: category_id } = await raw.tagCategory.findFirstOrThrow({
    where: { tenantId, workstream: 'B' },
  });
  people.set(actor.membershipId, {
    ...actor,
    displayName: '任职甲',
    membershipStatus: 'ACTIVE',
    accountStatus: 'ACTIVE',
  });
  const payload = {
    title: '下一轮',
    description: '陈列检查',
    action_type: 'ACTION_PLAN',
    risk_level: 'NEUTRAL',
    category_id,
    store_id,
    tag_item_ids: [],
    free_keywords: ['先', '后'],
    client_msg_id: randomUUID(),
    deadline_at: '2033-02-01T23:59:00+08:00',
    assignee_membership_id: actor.membershipId,
    reviewer_membership_id: actor.membershipId,
    evidence_image_urls: [],
  };
  const input = { operation: 'action.plan.create', source_id: null, payload };
  const preview = () => run(() => service.preview(previewInput.parse(input)));
  function run<T>(fn: () => Promise<T>) {
    return requestContext.run({ requestId: randomUUID() }, () => {
      requestContext.setVerifiedSubject({ ...actor });
      return fn();
    });
  }
  const commit = (id: string, changes: object = {}) =>
    run(() =>
      service.commit(id, previewInput.parse({ ...input, payload: { ...payload, ...changes } })),
    );
  const counts = () =>
    Promise.all([
      raw.actionItem.count({ where: { tenantId } }),
      raw.systemAuditLog.count({ where: { tenantId, action: 'TASK_CONFIRMED' } }),
    ]);
  return { actor, preview, commit, run, counts, input, refresh, tenantId };
}

it('binds the payload, UTC timestamp and current role, rolls back failures and replays the unique concurrent winner', async () => {
  const { preview, commit, counts, actor, refresh, tenantId } = await setup();
  const result = await preview(),
    id = result.confirmation_id;
  expect(result.expires_at - Math.floor(Date.now() / 1000)).toBeGreaterThan(296);
  expect(result.summary.items[0]).toMatchObject({
    deadline_at: '2033-02-01T15:59:00.000Z',
    reviewer: { name: '任职甲' },
  });
  expect(await counts()).toEqual([0, 0]);
  for (const changes of [
    { title: '修改' },
    { free_keywords: ['后', '先'] },
    { assignee_membership_id: randomUUID() },
  ])
    await expect(commit(id, changes)).rejects.toMatchObject({
      details: { reason: 'CONFIRMATION_STALE' },
    });
  fail = true;
  await expect(commit(id)).rejects.toThrow('模拟关联写失败');
  expect(await counts()).toEqual([0, 0]);
  fail = false;
  const [a, b] = await Promise.all([
    commit(id),
    commit(id, { deadline_at: '2033-02-01T15:59:00Z' }),
  ]);
  expect(a).toEqual(b);
  expect(await counts()).toEqual([1, 1]);
  const task = await raw.actionItem.findFirstOrThrow({ where: { tenantId } });
  expect(task).toMatchObject({
    id: a[0],
    assigneeMembershipId: actor.membershipId,
    reviewerNameSnapshot: '任职甲',
  });
  const log = await raw.systemAuditLog.findFirstOrThrow({
    where: { tenantId, action: 'TASK_CONFIRMED' },
  });
  expect(log.metadata).toMatchObject({
    action_ids: a,
    source_id: null,
    operation: 'action.plan.create',
    role_id: actor.roleId,
    responsibilities: [{ assigneeMembershipId: actor.membershipId }],
  });
  people.get(actor.membershipId)!.accountStatus = 'DISABLED';
  expect(await commit(id)).toEqual(a);
  await expect(commit(id, { description: '异内容' })).rejects.toMatchObject({ status: 409 });
  await refresh(actor);
  await expect(commit(id)).rejects.toMatchObject({ status: 409 });
  await raw.rolePermission.deleteMany({
    where: { tenantId, roleId: actor.roleId, permissionCode: 'action.plan.create' },
  });
  await expect(commit(id)).rejects.toMatchObject({ status: 403 });
  expect(await counts()).toEqual([1, 1]);
});
it('rejects missing, expired, modified and unavailable previews before any write', async () => {
  const { preview, run, commit, counts } = await setup();
  const id = (await preview()).confirmation_id,
    key = 'confirmation:' + id;
  const data = await run(() => redis.getJson<object>(key));
  for (const change of [{ expires: 1 }, { summaryHash: 'x' }]) {
    await run(() => redis.setJson(key, { ...data, ...change }, 300));
    await expect(commit(id)).rejects.toMatchObject({ status: 409 });
  }
  await run(() => redis.del(key));
  await expect(commit(id)).rejects.toMatchObject({ status: 409 });
  const spy = jest.spyOn(redis, 'getJson').mockRejectedValueOnce(new Error('timeout'));
  try {
    await expect(commit(id)).rejects.toMatchObject({ status: 503 });
  } finally {
    spy.mockRestore();
  }
  expect(await counts()).toEqual([0, 0]);
});
it('rechecks source, actual assignee and context at submission', async () => {
  const { actor, preview, commit, counts, refresh } = await setup();
  const id = (await preview()).confirmation_id;
  version++;
  await expect(commit(id)).rejects.toMatchObject({ status: 409 });
  version--;
  people.get(actor.membershipId)!.accountStatus = 'DISABLED';
  await expect(commit(id)).rejects.toMatchObject({ details: { reason: 'CANDIDATE_CHANGED' } });
  people.get(actor.membershipId)!.accountStatus = 'ACTIVE';
  await refresh(actor);
  await expect(commit(id)).rejects.toMatchObject({ status: 409 });
  expect(await counts()).toEqual([0, 0]);
});
it('validates all four operation envelopes, rejects legacy identity fields and fails closed without a provider', async () => {
  const { actor, input } = await setup();
  const id = randomUUID(),
    pair = { assignee_membership_id: id, reviewer_membership_id: id },
    decision = { ...pair, card_id: id };
  const inspection = {
    operation: 'inspection.confirm',
    source_id: id,
    payload: { decisions: [decision] },
  };
  const sop = {
    operation: 'sop.promote',
    source_id: id,
    payload: { biz_id: id, biz_type: 'MEMO_CARD', title: '题', description: '建议' },
  };
  const memo = {
    operation: 'memo.convert',
    source_id: id,
    payload: { ...pair, deadline_at: input.payload.deadline_at, evidence_image_urls: [] },
  };
  for (const valid of [
    memo,
    inspection,
    sop,
    input,
    {
      ...sop,
      source_id: null,
      payload: { tag_item_id: id, version: 'a'.repeat(64), title: '题', description: '建议' },
    },
  ])
    expect(previewInput.safeParse(valid).success).toBe(true);
  for (const invalid of [
    { ...sop, source_id: null },
    { ...input, source_id: id },
    { ...input, payload: { ...input.payload, assignee_user_id: id } },
    { ...inspection, payload: { decisions: [] } },
    { ...inspection, payload: { decisions: [decision, decision] } },
    { ...memo, confirmation_id: id },
  ])
    expect((await http.call(actor, 'POST', '/confirmations', invalid)).statusCode).toBe(400);
  expect((await http.call(actor, 'POST', '/confirmations', memo)).statusCode).toBe(403);
  expect(digest({ b: 1, a: 2 })).toBe(digest({ a: 2, b: 1 }));
});
