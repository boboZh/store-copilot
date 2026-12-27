import { randomUUID } from 'node:crypto';
import { db } from './rbac-fixture';

import { Authenticated } from '../src/modules/auth/iam.service';
import { ProfileService } from '../src/modules/auth/profile.service';
import { MemberDirectory, Membership } from '../src/modules/members/member-directory';

export function fixture() {
  const now = Math.floor(Date.now() / 1000);
  const id: Authenticated = {
    sub: randomUUID(),
    tenant_id: randomUUID(),
    membership_id: randomUUID(),
    client_type: 'WEB',
    client_id: 'cli_00000000000040008000000000000001',
    sid: randomUUID(),
    iat: now,
    exp: now + 600,
    aud: ['FORM'],
    jti: randomUUID(),
    account_token_version: 1,
    tenant_version: 1,
    membership_version: 1,
    entitlement_version: 1,
    absoluteExpiresAt: now + 3600,
  };
  const member: Membership = {
    membershipId: id.membership_id,
    accountId: id.sub,
    accountStatus: 'ACTIVE',
    membershipStatus: 'ACTIVE',
    membershipVersion: 1n,
    adminVersion: 1n,
    productAdmin: false,
    displayName: '本次任职',
  };
  const one = jest.fn(async () => ({ ...member }));
  const invitation = jest.fn<Promise<string | null>, []>(async () => null);
  const service = new ProfileService(db, { one, invitation } as unknown as MemberDirectory);
  return {
    id,
    member,
    one,
    invitation,
    service,
    tenantId: id.tenant_id,
    membershipId: id.membership_id,
  };
}
