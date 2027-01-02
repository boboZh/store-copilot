import { randomUUID } from 'node:crypto';
import { requestContext } from '../src/common/context/request-context';
import { storeAppId, storeTemplateConfig } from '../src/config/wechat-templates';
import { sweepReceipts } from '../src/modules/notifications/consent';
import { managementApp, managementTenant } from './management-fixture';
import { subscriptions } from './subscription-fixture';
import { db, raw } from './rbac-fixture';

let http: Awaited<ReturnType<typeof managementApp>>;
beforeAll(async () => {
  http = await managementApp();
});
afterAll(async () => {
  await http?.app.close();
});
async function setup(accountId?: string) {
  const f = await managementTenant(['memo.create'], accountId);
  const actor = { ...f.delegate, clientType: 'WECHAT_MINI' as const };
  const wx = subscriptions(http, actor);
  return { ...f, ...wx, actor };
}
it('offers the three Store templates and records choices by ID even in reverse order', async () => {
  const f = await setup();
  f.config.set('WECHAT_APP_ID', storeAppId);
  f.config.set('WECHAT_SUBSCRIPTION_TEMPLATES', storeTemplateConfig(f.actor.clientId, 'trial'));
  const offer = await f.prepare();
  expect(offer.items).toEqual([
    { scene: 'FOOD_SAFETY_DISPATCH', template_id: 'rkzdHDwybFSezUKh_SPIvXJy-MYqtVPK4cza4eHNpUU' },
    { scene: 'VERIFY_PENDING', template_id: '8ujIV2RRVchaAuKnXEGPSf9lYCVMSJJ8fJrw0zkhQwQ' },
    { scene: 'OVERDUE_ALERT', template_id: 'GDC2Wdc6xn62ZqoMmtJxqkJZwaGyBtVpEWyKQ5BDtjA' },
  ]);
  const body = f.receipt(offer, ['reject', 'accept', 'unknown']);
  body.items.reverse();
  expect((await f.post('result', body)).statusCode).toBe(200);
  const choices = await raw.wechatSubscriptionPreference.findMany({
    where: { tenantId: f.tenantId, membershipId: f.actor.membershipId, appId: storeAppId },
  });
  expect(Object.fromEntries(choices.map((row) => [row.scene, row.status]))).toEqual({
    FOOD_SAFETY_DISPATCH: 'DENIED',
    VERIFY_PENDING: 'PENDING',
    OVERDUE_ALERT: 'UNKNOWN',
  });
});
it('offers three approved personal templates to each business role without a store or task', async () => {
  const f = await setup();
  const { tenantId } = f;
  const roles = await raw.roleDefinition.findMany({ where: { tenantId, kind: 'PRESET' } });
  expect(roles).toHaveLength(5);
  for (const role of roles) {
    const grantId = await f.hold(role.id, [f.west], f.actor.membershipId);
    const next = { roleId: role.id, grantId };
    Object.assign(f.actor, next);
    await raw.roleSession.updateMany({
      where: { tenantId, sessionRef: f.actor.sessionRef },
      data: next,
    });
    await f.refresh(f.actor);
    const p = await f.prepare();
    expect(p.items).toEqual(f.items.map(({ scene, template_id }) => ({ scene, template_id })));
  }
  expect(await raw.store.count({ where: { tenantId } })).toBe(0);
  expect(await raw.actionItem.count({ where: { tenantId } })).toBe(0);
  expect(await raw.notificationLog.count({ where: { tenantId } })).toBe(0);
  expect(await raw.wechatSubscriptionPreference.count({ where: { tenantId } })).toBe(0);
});
it('skips disabled, incomplete, unapproved, foreign and ambiguous mappings and rejects caller inputs', async () => {
  const f = await setup();
  const [a, b, c] = f.items;
  f.configure(f.items, false);
  expect((await f.prepare()).items).toEqual([]);
  f.configure([
    a,
    { ...b, approved: false },
    { ...c, environment: 'formal' },
    { ...c, app_id: 'other' },
    { ...b, client_id: 'other' },
  ]);
  expect((await f.prepare()).items).toEqual([{ scene: a.scene, template_id: a.template_id }]);
  f.configure([a, { ...b, template_id: a.template_id }, c, { ...c, template_id: 'other' }]);
  expect((await f.prepare()).items).toEqual([]);
  for (const key of [
    'store_id',
    'resource_id',
    'template_id',
    'app_id',
    'openid',
    'binding_id',
    'entry',
  ])
    expect((await f.post('prepare', { [key]: 'x' })).statusCode).toBe(400);
  expect((await f.post('prepare?scene=x', {})).statusCode).toBe(400);
  expect((await f.post('prepare', {}, f.delegate)).statusCode).toBe(403);
});
it('canonicalizes concurrent receipts and fences older choices across all templates', async () => {
  const f = await setup();
  const where = { tenantId: f.tenantId };
  const old = await f.prepare(),
    current = await f.prepare();
  expect(old.request_id).not.toBe(current.request_id);
  const data = f.receipt(current, ['accept', 'reject', 'unknown']);
  for (const items of [
    data.items.slice(1),
    [...data.items.slice(1), data.items[1]],
    [...data.items.slice(1), { template_id: 'extra', result: 'ban' }],
  ])
    expect((await f.post('result', { ...data, items })).statusCode).toBe(400);
  const results = await Promise.all([
    f.post('result', data),
    f.post('result', { ...data, items: [...data.items].reverse() }),
  ]);
  for (const res of results) expect(res.json().data).toEqual({ recorded: true });
  const conflict = await f.post('result', f.receipt(current, ['reject', 'accept', 'ban']));
  expect(conflict.statusCode).toBe(409);
  expect(conflict.json()).toMatchObject({ code: 10005, details: { reason: 'CONFIRMATION_STALE' } });
  expect((await f.post('result', f.receipt(old, ['ban', 'accept', 'accept']))).statusCode).toBe(
    200,
  );
  const rows = await raw.wechatSubscriptionPreference.findMany({
    where,
    orderBy: { templateId: 'asc' },
  });
  expect(rows.map((row) => row.status)).toEqual(['PENDING', 'DENIED', 'UNKNOWN']);
  expect(new Set(rows.map((row) => row.sequence)).size).toBe(1);
  expect(
    await raw.wechatSubscriptionReceipt.count({ where: { ...where, sessionRef: { not: null } } }),
  ).toBe(1);
  const later = await f.prepare();
  f.configure([], false);
  expect((await f.post('result', f.receipt(later, ['ban', 'reject', 'reject']))).statusCode).toBe(
    200,
  );
  expect(
    await raw.wechatSubscriptionPreference.count({ where: { ...where, status: 'DENIED' } }),
  ).toBe(3);
});
it('isolates opposite choices for the same account and template in two tenants', async () => {
  const a = await setup();
  const b = await setup(a.actor.accountId);
  expect(b.actor.accountId).toBe(a.actor.accountId);
  expect(b.actor.membershipId).not.toBe(a.actor.membershipId);
  const yes = a.receipt(await a.prepare(), ['accept', 'accept', 'accept']);
  const no = b.receipt(await b.prepare(), ['reject', 'reject', 'reject']);
  expect((await b.post('result', yes)).statusCode).toBe(404);
  expect((await a.post('result', yes)).statusCode).toBe(200);
  expect((await b.post('result', no)).statusCode).toBe(200);
  for (const [f, status] of [
    [a, 'PENDING'],
    [b, 'DENIED'],
  ] as const) {
    const where = { tenantId: f.tenantId, membershipId: f.actor.membershipId, status };
    expect(await raw.wechatSubscriptionPreference.count({ where })).toBe(3);
  }
});
it('returns stale only to the original subject after expired receipts are swept', async () => {
  const f = await setup();
  const other = await setup(f.actor.accountId);
  const p = await f.prepare();
  const receipt = f.receipt(p, ['accept', 'reject', 'unknown']);
  const where = { tenantId: f.tenantId, requestId: p.request_id };
  expect(await raw.wechatSubscriptionReceipt.count({ where })).toBe(3);
  await requestContext.runForTenant(f.tenantId, () =>
    sweepReceipts(db, f.config, new Date(p.expires_at)),
  );
  expect(await raw.wechatSubscriptionReceipt.count({ where })).toBe(0);

  const stale = await f.post('result', receipt);
  expect(stale.statusCode).toBe(409);
  expect(stale.json()).toMatchObject({ code: 10005, details: { reason: 'CONFIRMATION_STALE' } });
  const foreign = await other.post('result', receipt);
  expect(foreign.statusCode).toBe(404);
  expect(foreign.json().code).toBe(10004);
  f.configure([], false);
  const empty = await f.prepare();
  const changedPrefix = (p.request_id[0] === '0' ? '1' : '0') + p.request_id.slice(1);
  for (const request_id of [randomUUID(), changedPrefix, empty.request_id]) {
    const missing = await f.post('result', { ...receipt, request_id });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().code).toBe(10004);
  }
  await f.refresh(f.actor);
  expect((await f.post('result', receipt)).statusCode).toBe(404);
  const tenants = { tenantId: { in: [f.tenantId, other.tenantId] } };
  expect(await raw.wechatSubscriptionReceipt.count({ where: tenants })).toBe(0);
  expect(await raw.wechatSubscriptionPreference.count({ where: tenants })).toBe(0);
});
it('rejects expired requests, foreign tenant, session replacement, context changes and lost roles', async () => {
  const f = await setup();
  const p = await f.prepare();
  const receipt = f.receipt(p, ['accept', 'accept', 'accept']);
  const other = await setup();
  expect((await other.post('result', receipt)).statusCode).toBe(404);
  const peer = { ...f.actor, sessionRef: randomUUID().replaceAll('-', '').repeat(2) };
  const session = await raw.roleSession.findFirstOrThrow({
    where: { tenantId: f.tenantId, sessionRef: f.actor.sessionRef },
  });
  await raw.roleSession.create({ data: { ...session, sessionRef: peer.sessionRef } });
  expect((await f.post('result', receipt, peer)).json().details.reason).toBe('SESSION_CHANGED');
  await raw.wechatSubscriptionReceipt.updateMany({
    where: { requestId: p.request_id },
    data: { expiresAt: new Date(0) },
  });
  expect((await f.post('result', receipt)).json().details.reason).toBe('CONFIRMATION_STALE');
  const data = f.receipt(await f.prepare(), ['reject', 'reject', 'ban']);
  await f.refresh(f.actor);
  expect((await f.post('result', data)).json().details.reason).toBe('ROLE_CONTEXT_CHANGED');
  await raw.memberGrant.updateMany({
    where: { id: f.actor.grantId! },
    data: { status: 'REVOKED', revokedAt: new Date() },
  });
  expect((await f.post('prepare', {})).statusCode).toBe(403);
  expect(await raw.wechatSubscriptionPreference.count({ where: { tenantId: f.tenantId } })).toBe(0);
});
