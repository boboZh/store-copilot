import { randomUUID } from 'node:crypto';
import { requestContext } from '../src/common/context/request-context';
import { PrismaService } from '../src/infra/prisma/prisma.service';
import { AiAccess } from '../src/modules/ai/ai-access';
import { AiBatchService } from '../src/modules/ai/ai-batch';
import { AiProcessor } from '../src/modules/ai/ai-processor';
import { AiContextService } from '../src/modules/ai/ai-context';
import { AiJob, AiQueue } from '../src/modules/ai/ai-queue';
import { LlmRouterService } from '../src/modules/ai/llm-router.service';
import { AiResultWriter } from '../src/modules/ai/ai-writer';
import { MemoWriter } from '../src/modules/memos/memo-writer';
import { InspectionWriter } from '../src/modules/inspections/inspection-writer';
import { MemberDirectory, Membership } from '../src/modules/members/member-directory';
import { VerifiedPeople } from '../src/modules/permissions/verified-people';
import { TagsService } from '../src/modules/tags/tags.service';
import { managementApp, managementTenant } from './management-fixture';
import { raw } from './rbac-fixture';

let http: Awaited<ReturnType<typeof managementApp>>;
const members = new Map<string, Membership>();
beforeAll(async () => {
  http = await managementApp();
  jest
    .spyOn(http.app.get(MemberDirectory), 'verify')
    .mockImplementation(async (_, ids) => ids.map((id) => members.get(id)!));
});
afterAll(async () => {
  await http?.app.close();
});

async function setup(stream: 'A' | 'B', ops: string[] = [], assigneeRef: string | null = 'U1') {
  const a = stream === 'A';
  const f = await managementTenant(
    a
      ? ['memo.create', 'memo.own.read', 'memo.ai.retry']
      : ['inspection.create', 'inspection.read', 'inspection.ai.retry', ...ops],
  );
  const { tenantId, west, delegate } = f;
  const actor = { ...delegate, clientType: 'WECHAT_MINI' as const };
  const { id: store_id } = await raw.store.create({
    data: { tenantId, regionId: west, name: 'AI店', storeCode: 'AI', lifecycleStage: 'REGULAR' },
  });
  function add(person: { membershipId: string; accountId: string }, displayName: string) {
    members.set(person.membershipId, {
      membershipId: person.membershipId,
      accountId: person.accountId,
      displayName,
      accountStatus: 'ACTIVE',
      membershipStatus: 'ACTIVE',
      membershipVersion: 1n,
      adminVersion: 1n,
      productAdmin: false,
    });
  }
  add(actor, '原提交者');
  const person = await f.person();
  add(person, '小王');
  const grant = await f.hold(
    await f.custom('自定义职责', [
      'action.read',
      'action.rectify.execute',
      'inspection.target.eligible',
    ]),
    [west],
    person.membershipId,
  );
  const path = a ? '/memos' : '/inspections';
  const text = '请小王处理冷柜，表扬小王';
  const input = {
    client_msg_id: randomUUID(),
    store_id,
    ...(a ? { content_text: text } : { raw_text: text, inspect_mode: null }),
  };
  const submit = () => http.call(actor, 'POST', path, input);
  const res = await submit();
  expect(res.statusCode).toBe(200);
  const id: string = res.json().data.id;
  expect(id).toBeDefined();
  const job: AiJob = { tenantId, sourceId: id, stream, retryCount: 0 };
  const db = http.app.get(PrismaService);
  const access = new AiAccess(db, http.app.get(VerifiedPeople));
  const ctx = new AiContextService(db, http.app.get(TagsService), access);
  const writer = new AiResultWriter(http.app.get(MemoWriter), http.app.get(InspectionWriter));
  // The author has memo.own.read only. An arbitrary category could be HANDOVER,
  // whose cards require a separate read permission even for their author.
  const tag = await raw.tagCategory.findFirstOrThrow({
    where: { tenantId, workstream: stream, code: a ? 'EQUIPMENT' : 'SAFETY' },
    include: { items: { where: { name: a ? '制餐/冷链设备故障' : '设备维保' } } },
  });
  const card = {
    category: tag.name,
    tags: [tag.items[0].name],
    summary: '冷柜',
    free_keywords: [],
    risk_level: 'NEUTRAL',
    ...(a
      ? {}
      : {
          generate_action: true,
          suggested_action_type: 'COMPLIANCE_FIX',
          assignee_ref: assigneeRef,
          target_refs: ['S1', 'U1'],
          deadline_at: null,
          execution_due_at: null,
        }),
  };
  let callback: () => Promise<void> = async () => {};
  const generate = jest.fn(async (_req, parse, _deadline, before) => {
    await before();
    await callback();
    return parse(JSON.stringify({ cards: [card], ...(a ? {} : { inspect_mode: null }) }));
  });
  const service = new AiBatchService(
    db,
    new AiProcessor(ctx),
    { generate } as unknown as LlmRouterService,
    access,
  );
  const run = (retryCount = 0) =>
    requestContext.runForTenant(tenantId, () => service.run({ ...job, retryCount }, writer));
  const retry = () => http.call(actor, 'POST', path + '/' + id + '/retry', {});
  const detail = () => http.call(actor, 'GET', path + '/' + id);
  const queue = http.app.get(AiQueue);
  const state = () => requestContext.runForTenant(tenantId, () => queue.state(job));
  const get = () =>
    a
      ? raw.voiceMemo.findFirstOrThrow({ where: { id } })
      : raw.inspectionSession.findFirstOrThrow({ where: { id } });
  const fail = () =>
    a
      ? raw.voiceMemo.updateMany({ where: { id }, data: { aiStatus: 'FAILED' } })
      : raw.inspectionSession.updateMany({ where: { id }, data: { aiStatus: 'FAILED' } });
  return {
    f,
    actor,
    tenantId,
    job,
    service,
    id,
    store_id,
    grant,
    person,
    text,
    generate,
    run,
    retry,
    detail,
    state,
    get,
    fail,
    submit,
    during: (fn: typeof callback) => {
      callback = fn;
    },
  };
}

it.each(['A', 'B'] as const)(
  '%s only one retry wins and an old model result cannot write into its successor',
  async (stream) => {
    const s = await setup(stream);
    expect(await s.state()).toBe('waiting');
    expect((await s.submit()).json().data.id).toBe(s.id);
    let entered!: () => void, release!: () => void;
    const generating = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const response = new Promise<void>((resolve) => {
      release = resolve;
    });
    s.during(async () => {
      entered();
      await response;
    });
    const previous = s.run();
    await generating;
    await s.fail();
    const codes = (await Promise.all([s.retry(), s.retry()])).map((r) => r.statusCode).sort();
    release();
    await previous;
    expect(codes).toEqual([200, 409]);
    expect(await s.get()).toMatchObject({
      aiStatus: stream === 'A' ? 'PENDING' : 'PROCESSING',
      aiRetryCount: 1,
      aiAttemptCount: 0,
      aiGrantId: s.actor.grantId,
      aiOperation: stream === 'A' ? 'memo.ai.retry' : 'inspection.ai.retry',
    });
    expect((await s.detail()).json().data.cards).toHaveLength(0);
    s.during(async () => {});
    await s.run(1);
    expect((await s.get()).aiStatus).toBe(stream === 'A' ? 'SUCCESS' : 'PENDING_CONFIRM');
    const count =
      stream === 'A'
        ? await raw.memoCard.count({ where: { memoId: s.id } })
        : await raw.inspectionCard.count({ where: { sessionId: s.id } });
    expect(count).toBe(1);
    expect((await s.detail()).json().data.cards).toHaveLength(1);
    expect((await s.retry()).statusCode).toBe(409);
  },
);

it.each([['inspection.confirm'], ['inspection.evaluate'], []].map((ops) => ({ ops })))(
  'partitions prompts and writes by $ops',
  async ({ ops }) => {
    const s = await setup('B', ops);
    await s.run();
    expect(s.generate).toHaveBeenCalledTimes(1);
    const body = JSON.stringify(s.generate.mock.calls[0][0]);
    expect(body).not.toContain(s.person.membershipId);
    expect(body.includes('U1')).toBe(!!ops.length);
    const c = await raw.inspectionCard.findFirstOrThrow({
      where: { sessionId: s.id },
      include: { targets: true },
    });
    expect(c.assigneeMembershipId).toBe(
      ops.includes('inspection.confirm') ? s.person.membershipId : null,
    );
    expect(c.assigneeAccountId).toBe(c.assigneeMembershipId ? s.person.accountId : null);
    expect(c.assigneeNameSnapshot).toBe(c.assigneeMembershipId ? '小王' : null);
    expect(c.targets.map((t) => t.membershipId)).toEqual(
      ops.includes('inspection.evaluate') ? [s.person.membershipId] : [],
    );
    expect(c.actionItemId).toBeNull();
  },
);

it('removes a revoked evaluation target without losing the original explicit draft or assigning a task', async () => {
  const s = await setup('B', ['inspection.confirm', 'inspection.evaluate']);
  s.during(async () => {
    await raw.memberGrant.updateMany({
      where: { id: s.grant },
      data: { status: 'REVOKED', revokedAt: new Date() },
    });
  });
  await s.run();
  const c = await raw.inspectionCard.findFirstOrThrow({
    where: { sessionId: s.id },
    include: { targets: true },
  });
  expect(c.targets).toHaveLength(0);
  expect(c.extractedEntities).toMatchObject({
    assignee: { membershipId: s.person.membershipId },
    targets: [{ membershipId: s.person.membershipId }],
  });
  expect(c.assigneeMembershipId).toBe(s.person.membershipId);
  expect(c.actionItemId).toBeNull();
  expect((await s.detail()).json().data.cards[0].assignee_membership_id).toBe(
    s.person.membershipId,
  );
});

it.each(['store', 'grant'])('rejects changed %s at commit and retains input', async (change) => {
  const s = await setup('B');
  s.during(async () => {
    if (change === 'store')
      await raw.store.updateMany({ where: { id: s.store_id }, data: { status: 'DISABLED' } });
    else {
      await raw.memberGrant.updateMany({
        where: { id: s.actor.grantId! },
        data: { status: 'REVOKED', revokedAt: new Date() },
      });
      await s.f.hold(s.f.selected, [s.f.west], s.actor.membershipId);
    }
  });
  await s.run();
  expect(await s.get()).toMatchObject({ aiStatus: 'FAILED', rawText: s.text });
  expect(await raw.inspectionCard.count({ where: { sessionId: s.id } })).toBe(0);
});

it('watchdog checks the original grant before recovery', async () => {
  const s = await setup('A');
  const row = await s.get();
  await raw.memberGrant.updateMany({
    where: { id: s.actor.grantId! },
    data: { status: 'REVOKED', revokedAt: new Date() },
  });
  expect(
    await requestContext.runForTenant(s.tenantId, () => s.service.canRecover(s.job, row)),
  ).toBe(false);
  expect(await s.get()).toMatchObject({ aiStatus: 'FAILED', contentText: s.text });
});

it.each([null, 'S1', 'U1'])(
  'round-trips model choice %s independently of a later manual selection',
  async (ref) => {
    const s = await setup('B', ['inspection.confirm', 'inspection.card.update'], ref);
    await raw.storeDefault.create({
      data: {
        tenantId: s.tenantId,
        storeId: s.store_id,
        assigneeMembershipId: s.person.membershipId,
        assigneeNameSnapshot: '小王',
      },
    });
    await s.run();
    const read = async () => (await s.detail()).json().data.cards[0];
    const card = await read();
    if (ref === 'S1') expect(card.extracted_entities.assigneeUnavailable).toBe(true);
    else expect(card.extracted_entities).not.toHaveProperty('assigneeUnavailable');
    expect(card.assignee_membership_id).toBe(ref === 'U1' ? s.person.membershipId : null);
    const edit = (patch: object) =>
      http.call(s.actor, 'POST', '/inspections/' + s.id + '/cards/' + card.id, patch);
    expect((await edit({ summary: '修改摘要' })).statusCode).toBe(200);
    expect(await read()).toMatchObject({
      assignee_membership_id: card.assignee_membership_id,
      extracted_entities: card.extracted_entities,
    });
    expect((await edit({ assignee_membership_id: s.person.membershipId })).statusCode).toBe(200);
    expect(await read()).toMatchObject({
      assignee_membership_id: s.person.membershipId,
      extracted_entities: card.extracted_entities,
    });
    const saved = await raw.inspectionCard.findFirstOrThrow({ where: { id: card.id } });
    expect(saved.assigneeAccountId).toBe(s.person.accountId);
    expect(saved.assigneeNameSnapshot).toBe('小王');
    expect(saved.actionItemId).toBeNull();
  },
);
