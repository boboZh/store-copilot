import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { NotFoundException } from '@nestjs/common';
import { tasks } from './action-fixture';
import { managementApp } from './management-fixture';
import { raw } from './rbac-fixture';
import { OssService } from '../src/modules/files/oss.service';
import { SopFiles } from '../src/modules/sop/export';
import { VoiceAccess } from '../src/modules/voice/voice-gateway';
import { IamService } from '../src/modules/auth/iam.service';
import { RoleSessions } from '../src/modules/auth/role-session';
import { requestContext } from '../src/common/context/request-context';

let http: Awaited<ReturnType<typeof managementApp>>;
const streams = jest.fn((_key: string, _thumbnail: boolean) =>
  Promise.resolve(Readable.from([Buffer.from('private')])),
);
const inspect = jest.fn().mockResolvedValue(undefined);
beforeAll(async () => {
  http = await managementApp();
  const oss = http.app.get(OssService);
  jest
    .spyOn(oss, 'upload')
    .mockImplementation(async (key) => ({
      object_key: key,
      upload_url: 'https://oss.test',
      expires_at: new Date().toISOString(),
    }));
  jest.spyOn(oss, 'inspect').mockImplementation(inspect);
  jest.spyOn(oss, 'stream').mockImplementation(streams);
});
afterAll(async () => {
  await http?.app.close();
});
async function setup(ops: string[]) {
  const f = await tasks(http, ops);
  const issue = (
    operation: string,
    biz_type: string,
    resource_id: string | null = null,
    store_id = f.shop,
  ) =>
    http.call(f.actor, 'POST', '/files/presign', {
      operation,
      store_id,
      resource_id,
      biz_type,
      content_type: 'image/jpeg',
      size_bytes: 98,
    });
  const get = (url: string) =>
    http.call(f.actor, 'GET', new URL(url).pathname.replace(/^\/api\/v1/, ''));
  async function revoke() {
    await raw.memberGrant.updateMany({
      where: { id: f.actor.grantId! },
      data: { status: 'REVOKED', revokedAt: new Date() },
    });
  }
  return { ...f, issue, get, revoke };
}
it('scopes presign, receipt and inspection to grant and store; rechecks original and thumbnail', async () => {
  const f = await setup(['memo.create', 'memo.own.read']);
  expect((await f.issue('memo.create', 'INSPECTION')).statusCode).toBe(400);
  expect((await f.issue('memo.create', 'MEMO', null, f.outside)).statusCode).toBe(403);
  const res = await f.issue('memo.create', 'MEMO');
  expect(res.statusCode).toBe(200);
  const key = res.json().data.object_key;
  const input = { content_text: '图', image_urls: [key], client_msg_id: randomUUID() };
  const submit = (store_id: string) => http.call(f.actor, 'POST', '/memos', { ...input, store_id });
  const before = inspect.mock.calls.length;
  expect((await submit(f.second)).statusCode).toBe(403);
  expect(inspect.mock.calls.length).toBe(before);
  const memo = (await submit(f.shop)).json().data;
  expect(inspect).toHaveBeenCalledWith(
    key,
    expect.objectContaining({ size_bytes: 98, store_id: f.shop }),
  );
  const original = memo.images[0].signed_url;
  const thumb = (await http.call(f.actor, 'GET', '/memos')).json().data.items[0].images[0]
    .signed_url;
  expect(original).not.toContain(key);
  expect((await f.get(original)).body).toBe('private');
  expect(streams).toHaveBeenLastCalledWith(key, false);
  expect((await f.get(thumb)).statusCode).toBe(200);
  expect(streams).toHaveBeenLastCalledWith(key, true);
  const count = streams.mock.calls.length;
  await f.revoke();
  for (const url of [original, thumb]) expect([403, 409]).toContain((await f.get(url)).statusCode);
  expect(streams.mock.calls.length).toBe(count);
});
it('retains original keys only on the authorized task and binds log evidence to the exact task', async () => {
  const f = await setup(['action.rectify.execute']);
  const key = f.tenantId + '/INSPECTION/20261228/' + randomUUID();
  const one = await f.add({ sourceType: 'INSPECTION', evidenceImageUrls: [key] });
  const two = await f.add();
  const issued = await f.issue('action.rectify.execute', 'ACTION', one.id);
  expect(issued.statusCode).toBe(200);
  const after = issued.json().data.object_key;
  const submit = (id: string) =>
    f.call('/' + id + '/submit-verify', { content_text: '整改', image_urls: [after] });
  expect((await submit(two.id)).statusCode).toBe(403);
  expect((await submit(one.id)).statusCode).toBe(200);
  const detail = (await f.call('/' + one.id)).json().data;
  const log = (await f.call('/' + one.id + '/logs')).json().data.items[0];
  expect(detail.images[0].object_key).toBe(key);
  expect(log.images[0].object_key).toBe(after);
  const urls = [detail.images[0].signed_url, log.images[0].signed_url];
  for (const url of urls) expect((await f.get(url)).statusCode).toBe(200);
  await f.revoke();
  for (const url of urls) expect([403, 409]).toContain((await f.get(url)).statusCode);
});
it('validates inspection receipt on every GET, rejects changed context and unrelated references', async () => {
  const f = await setup(['inspection.create', 'inspection.read', 'inspection.received.read']);
  const key = (await f.issue('inspection.create', 'INSPECTION')).json().data.object_key;
  const row = (
    await http.call(f.actor, 'POST', '/inspections', {
      client_msg_id: randomUUID(),
      store_id: f.shop,
      raw_text: '巡查',
      image_urls: [key],
      inspect_mode: null,
    })
  ).json().data;
  const url = row.images[0].signed_url;
  expect((await f.get(url)).statusCode).toBe(200);
  await raw.rolePermission.deleteMany({
    where: { tenantId: f.tenantId, roleId: f.selected, permissionCode: 'inspection.read' },
  });
  expect((await f.get(url)).statusCode).toBe(403);
  await raw.systemAuditLog.create({
    data: {
      tenantId: f.tenantId,
      action: 'TRANSFER',
      resourceType: 'INSPECTION_SESSION',
      resourceId: row.id,
      metadata: {
        kind: 'PENDING_INSPECTION',
        storeId: f.shop,
        to: { membershipId: f.actor.membershipId },
      },
    },
  });
  expect((await f.get(url)).statusCode).toBe(200);
  expect((await f.get(url.replace(/[^/]+$/, randomUUID()))).statusCode).toBe(404);
  await raw.roleSession.updateMany({
    where: { tenantId: f.tenantId, sessionRef: f.actor.sessionRef },
    data: { contextVersion: { increment: 1 } },
  });
  f.actor.contextVersion++;
  expect((await f.get(url)).statusCode).toBe(409);
});
it('streams a private SOP export only while all source stores are authorized', async () => {
  const f = await setup(['sop.read', 'sop.export']);
  const row = await f.promoted([f.shop, f.second]);
  const key = f.tenantId + '/sop-exports/' + randomUUID() + '.pdf';
  let pdf: Buffer | undefined;
  jest.spyOn(http.app.get(SopFiles), 'upload').mockImplementationOnce(async (data) => {
    pdf = data;
    return key;
  });
  const response = await http.call(f.actor, 'POST', '/sop/export', {
    format: 'PDF',
    action_ids: [row.id],
  });
  expect(response.statusCode).toBe(200);
  const url = response.json().data.download_url;
  expect(pdf?.subarray(0, 4).toString()).toBe('%PDF');
  streams.mockResolvedValueOnce(Readable.from([pdf!]));
  const result = await f.get(url);
  expect(result.rawPayload.equals(pdf!)).toBe(true);
  expect(result.statusCode).toBe(200);
  expect(result.headers['content-type']).toContain('application/pdf');
  await raw.grantScope.deleteMany({
    where: { tenantId: f.tenantId, grantId: f.actor.grantId!, regionId: f.east },
  });
  expect((await f.get(url)).statusCode).toBe(403);
}, 20000);
it('validates actual plan role, task type, store and expiry on voice checks', async () => {
  const f = await setup([
    'memo.create',
    'action.plan.progress',
    'action.plan.execute',
    'action.plan.review',
  ]);
  const own = await f.add({ actionType: 'ACTION_PLAN', deadlineAt: new Date(0) });
  const other = await f.add({ actionType: 'ACTION_PLAN', ...f.neither });
  const fix = await f.add();
  const gateway = http.app.get(VoiceAccess);
  const iam = jest
    .spyOn(http.app.get(IamService), 'authenticate')
    .mockResolvedValue({
      tenant_id: f.tenantId,
      client_type: 'WECHAT_MINI',
      exp: Date.now() / 1000 + 200,
    } as never);
  const sessions = jest.spyOn(http.app.get(RoleSessions), 'subject').mockResolvedValue(f.actor);
  const check = (
    resource: string,
    store = f.shop,
    operation: 'action.plan.progress' | 'action.plan.review' = 'action.plan.progress',
  ) =>
    requestContext.run({ requestId: randomUUID() }, () =>
      gateway.authorize(
        'fake',
        {
          headers: {
            'x-session-ref': f.actor.sessionRef,
            'x-context-version': String(f.actor.contextVersion),
          },
        } as never,
        { stream: 'A', operation, resource, store },
      ),
    );
  try {
    await expect(check(own.id)).resolves.toBeDefined();
    await expect(check(own.id, f.shop, 'action.plan.review')).resolves.toBeDefined();
    await expect(check(own.id)).resolves.toMatchObject({
      context: { ref: f.actor.sessionRef, version: f.actor.contextVersion.toString() },
    });
    await expect(check(randomUUID())).rejects.toBeInstanceOf(NotFoundException);
    await expect(check(own.id, randomUUID())).rejects.toBeInstanceOf(NotFoundException);
    await expect(check(other.id)).rejects.toThrow();
    await expect(check(own.id, f.second)).rejects.toThrow();
    await expect(check(fix.id)).rejects.toThrow();
    await f.revoke();
    await expect(check(own.id)).rejects.toThrow();
  } finally {
    iam.mockRestore();
    sessions.mockRestore();
  }
});
