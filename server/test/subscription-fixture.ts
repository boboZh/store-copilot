import { randomUUID } from 'node:crypto';
import { PrismaService } from '../src/infra/prisma/prisma.service';
import { requestContext } from '../src/common/context/request-context';
import { checkConsent } from '../src/modules/notifications/consent';
import { db, raw } from './rbac-fixture';
import { ConfigService } from '@nestjs/config';
import { Subject } from '../src/modules/permissions/store-access.service';
import { managementApp } from './management-fixture';

export function subscriptions(http: Awaited<ReturnType<typeof managementApp>>, actor: Subject) {
  const config = http.app.get(ConfigService);
  const scenes = ['FOOD_SAFETY_DISPATCH', 'VERIFY_PENDING', 'OVERDUE_ALERT'];
  const items = scenes.map((scene, i) => ({
    scene,
    template_id: 'test-' + i,
    version: 'v1',
    app_id: 'test-app',
    client_id: actor.clientId,
    environment: 'trial',
    fields: [{ key: 'thing1', source: 'summary' }],
    approved: true,
  }));
  const configure = (templates: object[] = items, enabled = true) => {
    config.set('IAM_MINI_CLIENT_ID', actor.clientId);
    config.set('WECHAT_APP_ID', 'test-app');
    config.set('WECHAT_ENV', 'trial');
    config.set('WECHAT_SEND_ENABLED_AT', '2020-01-01T00:00:00Z');
    config.set('WECHAT_SEND_ENABLED', enabled);
    config.set('WECHAT_SUBSCRIPTION_TEMPLATES', JSON.stringify(templates));
  };
  configure();
  const post = (step: string, body: object, subject = actor) =>
    http.call(subject, 'POST', '/me/wechat-subscriptions/' + step, body);
  const prepare = async () => {
    const res = await post('prepare', {});
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-session-ref']).toBe(actor.sessionRef);
    expect(res.headers['x-context-version']).toBe(actor.contextVersion.toString());
    expect(res.headers['cache-control']).toBe('no-store');
    return res.json().data as {
      request_id: string;
      expires_at: string;
      items: { template_id: string; scene: string }[];
    };
  };
  const receipt = (p: Awaited<ReturnType<typeof prepare>>, choices: string[]) => ({
    request_id: p.request_id,
    items: p.items.map(({ template_id }, i) => ({ template_id, result: choices[i] })),
  });
  return { prepare, post, receipt, items, configure, config };
}

// Let an independent consent connection commit between the business snapshot
// and its ordered profile locks. Keep the original transaction callback intact.
export async function settleDuringWrite(
  http: Awaited<ReturnType<typeof managementApp>>,
  actor: Subject,
  membershipId: string,
  scene: 'VERIFY_PENDING' | 'FOOD_SAFETY_DISPATCH',
  submit: () => Promise<{ statusCode: number }>,
  beforeWrite?: (recipient: Subject) => Promise<void>,
) {
  const { tenantId } = actor;
  const member = await raw.businessProfile.findFirstOrThrow({ where: { tenantId, membershipId } });
  const grant = await raw.memberGrant.findFirstOrThrow({ where: { tenantId, membershipId } });
  const session = await raw.roleSession.findFirstOrThrow({
    where: { tenantId, sessionRef: actor.sessionRef },
  });
  const sessionRef = randomUUID().replaceAll('-', '').repeat(2);
  const context = { membershipId, roleId: grant.roleId, grantId: grant.id, sessionRef };
  await raw.roleSession.create({ data: { ...session, ...context } });
  const recipient = { ...actor, ...context, accountId: member.accountId };
  const wx = subscriptions(http, recipient);
  const offer = await wx.prepare();
  const choices = offer.items.map((item) => (item.scene === scene ? 'accept' : 'unknown'));
  expect((await wx.post('result', wx.receipt(offer, choices))).statusCode).toBe(200);
  const receipt = await raw.wechatSubscriptionReceipt.findFirstOrThrow({
    where: { tenantId, requestId: offer.request_id, scene },
  });
  const binding = {
    status: 'AVAILABLE' as const,
    membership_id: membershipId,
    binding_id: randomUUID(),
  };
  await beforeWrite?.(recipient);
  let release!: () => void;
  const started = new Promise<void>((done) => {
    release = done;
  });
  const settled = started.then(() =>
    requestContext.runForTenant(tenantId, () =>
      checkConsent(
        db,
        wx.config,
        receipt.id,
        { verifyConsent: async () => binding },
        () => new Date(),
      ),
    ),
  );
  const writer = http.app.get(PrismaService);
  const lock = writer.lockProfiles.bind(writer);
  const pause = jest.spyOn(writer, 'lockProfiles').mockImplementationOnce(async (ids) => {
    release();
    await settled;
    await lock(ids);
  });
  try {
    const response = await submit();
    expect(pause).toHaveBeenCalled();
    expect(response.statusCode).toBe(200);
    return { preferenceSequence: receipt.sequence, bindingId: binding.binding_id };
  } finally {
    pause.mockRestore();
  }
}
