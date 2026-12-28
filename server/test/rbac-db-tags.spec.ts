import { randomUUID } from 'node:crypto';
import { managementApp, managementTenant } from './management-fixture';
import { raw } from './rbac-fixture';
import { historicalTagName } from '../src/modules/tags/tag-history';

let http: Awaited<ReturnType<typeof managementApp>>;
beforeAll(async () => {
  http = await managementApp();
});
afterAll(async () => {
  await http?.app.close();
});
const input = { name: '新品破损', sort_order: 5, prompt_hint: null, status: 'ENABLED' };
const rules = {
  loss_days: 3,
  loss_count: 1,
  sop_days: 12,
  sop_count: 4,
  sop_stores: 2,
  tag_limit: 20,
};
async function fixture(ops: string[], tenant = true) {
  const f = await managementTenant(ops);
  const { tenantId, delegate } = f;
  const grantId = delegate.grantId!;
  await raw.grantScope.deleteMany({ where: { tenantId, grantId } });
  if (tenant)
    await raw.grantScope.create({ data: { tenantId, grantId, purpose: 'USE', kind: 'TENANT' } });
  else {
    const storeId = randomUUID();
    await raw.store.create({
      data: {
        tenantId,
        id: storeId,
        regionId: f.west,
        name: '西',
        storeCode: '001',
        lifecycleStage: 'REGULAR',
      },
    });
    await raw.grantScope.create({
      data: { tenantId, grantId, purpose: 'USE', kind: 'STORE', storeId },
    });
  }
  const category = await raw.tagCategory.findFirstOrThrow({
    where: { tenantId, workstream: 'A', code: 'LOSS' },
    include: { items: true },
  });
  const word = await raw.tagFreeKeyword.create({
    data: { tenantId, categoryId: category.id, keyword: '待处理', hitCount: 7 },
  });
  return {
    ...f,
    category,
    word,
    promote: '/free-keywords/' + word.id + '/promote',
    create: { ...input, category_id: category.id },
  };
}
it('store-only scope cannot administer tenant settings even with every operation', async () => {
  const { delegate, create, promote, category } = await fixture(
    [
      'tag.read',
      'tag.create',
      'tag.status',
      'tag.update',
      'keyword.read',
      'keyword.promote',
      'rule.read',
      'rule.update',
    ],
    false,
  );
  for (const url of ['/tags', '/rules', '/free-keywords'])
    expect((await http.call(delegate, 'GET', url)).statusCode).toBe(403);
  for (const [method, url, body] of [
    ['POST', '/tag-items', create],
    ['PATCH', '/tag-items/' + category.items[0].id, { status: 'DISABLED' }],
    ['POST', promote, input],
    ['PUT', '/rules', rules],
  ] as const)
    expect((await http.call(delegate, method, url, body)).statusCode).toBe(403);
});
it('no stores required, reads and compound field actions are independent', async () => {
  const { admin, delegate, tenantId, category, create, promote } = await fixture([
    'tag.read',
    'tag.update',
    'keyword.promote',
    'rule.read',
  ]);
  expect(await raw.store.count({ where: { tenantId } })).toBe(0);
  expect((await http.call(delegate, 'GET', '/tags')).json().data).toHaveLength(13);
  expect((await http.call(delegate, 'GET', '/free-keywords')).statusCode).toBe(403);
  expect((await http.call(delegate, 'POST', promote, input)).statusCode).toBe(403);
  expect((await http.call(delegate, 'PUT', '/rules', rules)).statusCode).toBe(403);
  expect((await http.call(delegate, 'POST', '/tag-items', create)).statusCode).toBe(403);
  const created = (
    await http.call(admin, 'POST', '/tag-items', { ...create, counts_as_loss: true })
  ).json().data;
  expect(created).toMatchObject({ ...create, counts_as_loss: true });
  const url = '/tag-items/' + created.id;
  expect(
    (await http.call(delegate, 'PATCH', url, { name: '不能提交', status: 'DISABLED' })).statusCode,
  ).toBe(403);
  expect(await raw.tagItem.findFirst({ where: { tenantId, id: created.id } })).toMatchObject({
    name: input.name,
    status: 'ENABLED',
  });
  const changed = (await http.call(delegate, 'PATCH', url, { name: '新名称' })).json().data;
  expect(changed.name).toBe('新名称');
  const audit = await raw.systemAuditLog.findFirstOrThrow({
    where: { tenantId, resourceId: created.id, action: 'tag.update' },
  });
  expect(audit.metadata).toMatchObject({
    before: { name: input.name },
    after: { name: '新名称' },
    affected_members: 0,
  });

  expect(historicalTagName({ tagNameSnapshot: input.name, tagItem: changed })).toBe(input.name);
  const other = category.items.find((i) => i.isDefaultOther)!;
  for (const body of [{ name: '改系统名' }, { status: 'DISABLED' }])
    expect((await http.call(admin, 'PATCH', '/tag-items/' + other.id, body)).statusCode).toBe(409);
  expect(
    (await http.call(admin, 'PATCH', '/tag-items/' + other.id, { counts_as_loss: true }))
      .statusCode,
  ).toBe(400);
  expect((await http.call(admin, 'PUT', '/rules', { ...rules, tag_limit: 1 })).statusCode).toBe(
    409,
  );
  expect((await http.call(delegate, 'GET', '/rules')).json().data.tag_limit).toBe(20);
  expect((await http.call(admin, 'PUT', '/rules', rules)).json().data).toEqual(rules);
  expect((await http.call(delegate, 'GET', '/rules')).json().data).toEqual(rules);
  expect(
    (
      await raw.systemAuditLog.findFirstOrThrow({
        where: { tenantId, action: 'rule.update', operatorMembershipId: admin.membershipId },
      })
    ).metadata,
  ).toMatchObject({ before: { lossDays: 7 }, after: { lossDays: 3 } });
});
it('only returns receipts for write-only actions and never implies update from status', async () => {
  const { delegate, tenantId, create } = await fixture(['tag.status', 'tag.create', 'rule.update']);
  const result = (await http.call(delegate, 'POST', '/tag-items', create)).json().data;
  const receipt = (id: string) => ({ ids: [id], committed: true, receipt_only: true });
  expect(result).toEqual(receipt(result.ids[0]));
  const url = '/tag-items/' + result.ids[0];
  expect(
    (await http.call(delegate, 'PATCH', url, { name: '改名', status: 'DISABLED' })).statusCode,
  ).toBe(403);
  expect((await http.call(delegate, 'PATCH', url, { status: 'DISABLED' })).json().data).toEqual(
    result,
  );
  expect((await http.call(delegate, 'PUT', '/rules', rules)).json().data).toEqual(
    receipt((await raw.tenantRule.findUniqueOrThrow({ where: { tenantId } })).id),
  );
  expect((await http.call(delegate, 'GET', '/rules')).statusCode).toBe(403);
});
it('promotes a pending keyword once under concurrent writers with both permissions', async () => {
  const { tenantId, delegate, admin, promote, word } = await fixture([
    'keyword.read',
    'keyword.promote',
    'tag.create',
  ]);
  const list = () => http.call(delegate, 'GET', '/free-keywords');
  expect((await list()).json().data.items).toMatchObject([{ id: word.id, hit_count: 7 }]);
  const results = await Promise.all([
    http.call(admin, 'POST', promote, input),
    http.call(delegate, 'POST', promote, { ...input, name: '并发转正' }),
  ]);
  expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  const tags = await raw.tagItem.findMany({
    where: { tenantId, name: { in: [input.name, '并发转正'] } },
  });
  expect(tags).toHaveLength(1);
  expect(await raw.tagFreeKeyword.findFirst({ where: { tenantId, id: word.id } })).toMatchObject({
    status: 'PROMOTED',
    promotedTagId: tags[0].id,
  });
  expect((await list()).json().data.items).toEqual([]);
  expect(await raw.systemAuditLog.count({ where: { tenantId, action: 'keyword.promote' } })).toBe(
    1,
  );
  const audit = await raw.systemAuditLog.findFirstOrThrow({
    where: { tenantId, action: 'keyword.promote' },
  });
  expect(audit.metadata).toMatchObject({
    before: { id: word.id, status: 'PENDING', promotedTagId: null },
    after: {
      id: word.id,
      status: 'PROMOTED',
      promotedTagId: tags[0].id,
      createdTag: {
        name: tags[0].name,
        categoryId: word.categoryId,
        sortOrder: input.sort_order,
        status: input.status,
        countsAsLoss: false,
        promptDigest: null,
      },
    },
  });
});

it('counts system tags and serializes threshold reduction against enabling a tag', async () => {
  const { tenantId, admin, delegate } = await fixture(['rule.update']);
  const categories = await raw.tagCategory.findMany({
    where: { tenantId },
    include: { items: { where: { status: 'ENABLED' } } },
  });
  const largest = categories.sort((a, b) => b.items.length - a.items.length)[0];
  const tag_limit = largest.items.length;
  const created = await http.call(admin, 'POST', '/tag-items', {
    ...input,
    category_id: largest.id,
    status: 'DISABLED',
  });
  const url = '/tag-items/' + created.json().data.id;
  const results = await Promise.all([
    http.call(delegate, 'PUT', '/rules', { ...rules, tag_limit }),
    http.call(admin, 'PATCH', url, { status: 'ENABLED' }),
  ]);
  expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  const threshold = await raw.tenantRule.findUniqueOrThrow({ where: { tenantId } });
  expect(
    await raw.tagItem.count({ where: { tenantId, categoryId: largest.id, status: 'ENABLED' } }),
  ).toBeLessThanOrEqual(threshold.tagLimit);
});

it('isolates pending keyword pages and promotion targets across tenants', async () => {
  const { tenantId, admin, category, word } = await fixture([]);
  const { admin: other } = await fixture([]);
  const next = await raw.tagFreeKeyword.create({
    data: { tenantId, keyword: '低频', categoryId: category.id, hitCount: 3 },
  });
  const url = '/free-keywords?limit=1';
  const first = (await http.call(admin, 'GET', url)).json().data;
  expect(first.items.map((w: { id: string }) => w.id)).toEqual([word.id]);
  const page = url + '&cursor=' + first.next_cursor;
  expect((await http.call(admin, 'GET', page)).json().data.items).toMatchObject([{ id: next.id }]);
  expect((await http.call(other, 'GET', page)).statusCode).toBe(400);
  expect(
    (await http.call(other, 'POST', '/free-keywords/' + next.id + '/promote', input)).statusCode,
  ).toBe(404);
});
