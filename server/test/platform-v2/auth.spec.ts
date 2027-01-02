import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { IamCache } from '../../src/infra/base-platform/iam-cache';
import { RuntimeV2 } from '../../src/infra/base-platform/runtime-v2';
import { IamService } from '../../src/modules/auth/iam.service';

const now = Math.floor(Date.now() / 1000);
const mockIdentity = {
  sub: randomUUID(),
  client_id: 'cli_00000000000040008000000000000001',
  client_type: 'WEB',
  tenant_id: randomUUID(),
  membership_id: randomUUID(),
  sid: randomUUID(),
  iat: now,
  exp: now + 500,
  jti: 'token',
  aud: ['FORM'],
  account_token_version: 1,
  tenant_version: 1,
  membership_version: 1,
  entitlement_version: 1,
  authz_version: 2 as number | undefined,
};
jest.mock('jose', () => ({
  createRemoteJWKSet: () => jest.fn(),
  jwtVerify: async () => ({ protectedHeader: { kid: 'test' }, payload: mockIdentity }),
}));
const product = randomUUID(),
  token = 'e30.e30.test';
const recovered = {
  account_token_version: 1,
  tenant_version: 1,
  membership_version: 1,
  entitlement_version: 1,
  authz_version: 2,
  session_authz_version: 2,
  org_authz_version: 3,
  org_directory_version: 5,
  subscription_starts_at: now - 10,
  subscription_expires_at: null,
  session_expires_at: now + 200,
};
const active = { status: 'ACTIVE', version: 1 };
const cached = [
  active,
  active,
  { ...active, membershipId: mockIdentity.membership_id },
  { ...active, startsAt: now - 10, expiresAt: null },
  {
    status: 'ACTIVE',
    membershipId: mockIdentity.membership_id,
    idleExpiresAt: now + 200,
    absoluteExpiresAt: now + 300,
  },
  3,
  2,
];
function replacement(index: number, value: unknown) {
  return cached.map((item, i) => (i === index ? value : item));
}
function fixture(values: unknown[]) {
  const cfg = new ConfigService({
    IAM_PRODUCT_ID: product,
    IAM_PRODUCT_CODE: 'FORM',
    IAM_REDIS_URL: '',
    IAM_JWKS_URL: 'https://iam.test/jwks',
    IAM_ISSUER: 'https://iam.test',
    BFF_CLIENT_ID: mockIdentity.client_id,
    IAM_TIMEOUT_MS: 3000,
  });
  const cache = new IamCache(cfg);
  const read = jest.spyOn(cache, 'read').mockResolvedValue(values);
  const runtime = new RuntimeV2(cfg);
  const call = jest.spyOn(runtime, 'call').mockResolvedValue(recovered);
  const iam = new IamService(cfg, cache, undefined, runtime);
  return { go: () => iam.authenticate(token), call, read };
}
it('checks the signed version and seven states without full recovery', async () => {
  const f = fixture(cached);
  await expect(f.go()).resolves.toMatchObject({
    authz_version: 2,
    org_authz_version: 3,
    deadline: now + 200,
  });
  expect(f.call).not.toHaveBeenCalled();
  expect(f.read).toHaveBeenCalledWith(expect.objectContaining({ productCode: 'FORM' }), product);
  try {
    mockIdentity.authz_version = undefined;
    await expect(f.go()).rejects.toMatchObject({ status: 401 });
  } finally {
    mockIdentity.authz_version = 2;
  }
});
it.each([0, 1, 2, 3, 4, 5, 6])('recovers missing key %i once and stops on BLOCKED', async (i) => {
  const f = fixture(replacement(i, null));
  await f.go();
  expect(f.call).toHaveBeenCalledTimes(1);
  expect(f.call).toHaveBeenCalledWith(mockIdentity.tenant_id, 'readAuthState', {
    account_id: mockIdentity.sub,
    membership_id: mockIdentity.membership_id,
    client_id: mockIdentity.client_id,
    sid: mockIdentity.sid,
  });
  const blocked = fixture(replacement(i, { status: 'BLOCKED' }));
  await expect(blocked.go()).rejects.toMatchObject({ status: 503 });
  expect(blocked.call).not.toHaveBeenCalled();
});
it('rejects old grants, revoked sessions and expired subscriptions', async () => {
  const f = fixture(replacement(6, 3));
  await expect(f.go()).rejects.toMatchObject({ reason: 'REAUTH_REQUIRED' });
  expect(f.call).not.toHaveBeenCalled();
  for (const [patch, status] of [
    [{ session_authz_version: 1 }, 401],
    [{ authz_version: 3 }, 401],
    [{ session_expires_at: now }, 401],
    [{ subscription_expires_at: now }, 403],
    [{ org_authz_version: 0 }, 503],
  ] as const) {
    const miss = fixture([]);
    miss.call.mockResolvedValue({ ...recovered, ...patch });
    await expect(miss.go()).rejects.toMatchObject({ status });
    expect(miss.call).toHaveBeenCalledTimes(1);
  }
  const down = fixture([]);
  down.read.mockRejectedValue(new Error('Redis down'));
  await down.go();
  expect(down.call).toHaveBeenCalledTimes(1);
});

import { MemberDirectory } from '../../src/modules/members/member-directory';
import { requestContext } from '../../src/common/context/request-context';
import { V2Request } from '../../src/infra/base-platform/platform-v2';
it('requires one complete qualification result per requested membership', async () => {
  const cfg = new ConfigService({ BASE_PLATFORM_MODE: 'http' });
  const runtime = new RuntimeV2(cfg);
  const directory = new MemberDirectory(cfg, runtime);
  const a = randomUUID(),
    b = randomUUID();
  const body: V2Request<'checkEligibility'> = {
    candidate_scope: 'ALLOW_SELF',
    required_operations: ['action.read'],
    purpose: 'OPEN',
    store_ids: [randomUUID()],
    membership_ids: [a, b],
    job_purpose: 'NOTIFY',
  };
  const item = { membership_id: a, eligible: true };
  const call = jest
    .spyOn(runtime, 'call')
    .mockResolvedValue({ org_authz_version: 1, items: [item] });
  await requestContext.runForTenant(mockIdentity.tenant_id, async () => {
    await expect(directory.eligibility(body, 1)).rejects.toMatchObject({ status: 503 });
    call.mockResolvedValue({
      org_authz_version: 1,
      items: [item, { membership_id: b, eligible: false }],
    });
    expect(await directory.eligibility(body, 1)).toEqual(
      new Map([
        [a, true],
        [b, false],
      ]),
    );
    await expect(directory.eligibility(body, 2)).rejects.toMatchObject({ status: 409 });
    call.mockResolvedValue({
      org_authz_version: 1,
      items: [{ membership_id: a, display_name: '甲' }],
    });
    const query = { ...body, candidate_scope: 'EXCLUDE_SELF' as const };
    await directory.candidates(query, 1);
    expect(call).toHaveBeenLastCalledWith(mockIdentity.tenant_id, 'listCandidates', query);
  });
});
