import { randomUUID } from 'node:crypto';
import { raw } from './rbac-fixture';
import { requestContext } from '../src/common/context/request-context';
import { asMember } from '../src/modules/auth/profile.service';
import { fixture } from './profile-fixture';
it('provisions only the verified tenant/account, handles null and never updates an existing receipt', async () => {
  const { id, member, service, one, invitation, tenantId, membershipId } = fixture();
  const read = () => service.load(id);
  const where = { tenantId, membershipId };
  await expect(requestContext.runForTenant(randomUUID(), read)).rejects.toMatchObject({
    status: 403,
  });
  expect(one).not.toHaveBeenCalled();
  await expect(read()).resolves.toMatchObject({ access: 'NONE', choices: [] });
  expect(await raw.invitationReceipt.count({ where })).toBe(0);
  id.sid = randomUUID();
  invitation.mockResolvedValue(randomUUID());
  const rows = await Promise.all([read(), read(), read()]);
  expect(rows.every((row) => row.access === 'BASIC')).toBe(true);
  expect(one).toHaveBeenCalledTimes(4);
  expect(invitation).toHaveBeenCalledTimes(2);
  expect(await raw.businessProfile.count({ where })).toBe(1);
  expect(await raw.invitationReceipt.count({ where })).toBe(1);
  const revokedAt = new Date();
  await raw.invitationReceipt.updateMany({ where, data: { revokedAt } });
  await expect(service.load({ ...id, sid: randomUUID() })).resolves.toMatchObject({
    access: 'NONE',
  });
  expect(await raw.invitationReceipt.findFirst({ where })).toMatchObject({ revokedAt });
  member.adminVersion = 2n;
  member.productAdmin = true;
  await expect(read()).resolves.toMatchObject({
    access: 'AUTHORIZED',
    choices: [{ kind: 'ADMIN', grantId: null }],
  });
  await expect(
    service.load({
      ...id,
      client_type: 'WECHAT_MINI',
      client_id: 'cli_00000000000040008000000000000002',
    }),
  ).resolves.toMatchObject({ access: 'NONE', choices: [] });
  member.productAdmin = false;
  member.adminVersion = 3n;
  await expect(read()).resolves.toMatchObject({ access: 'NONE' });
  member.productAdmin = true;
  member.adminVersion = 2n;
  await expect(read()).rejects.toMatchObject({ status: 409 });
  expect(await raw.memberGrant.count({ where })).toBe(0);
  expect(await raw.store.count({ where: { tenantId } })).toBe(0);
});

it('deduplicates separate first sessions, rolls back an invitation collision and keeps local departure final', async () => {
  const { id, member, service, invitation, tenantId, membershipId } = fixture();
  const where = { tenantId, membershipId };
  invitation.mockResolvedValue(randomUUID());
  await Promise.all([service.load(id), service.load({ ...id, sid: randomUUID() })]);
  expect(await raw.businessProfile.count({ where })).toBe(1);
  expect(await raw.invitationReceipt.count({ where })).toBe(1);
  const other = randomUUID();
  member.membershipId = other;
  await expect(service.load({ ...id, membership_id: other })).rejects.toMatchObject({
    status: 503,
  });
  expect(await raw.businessProfile.count({ where: { tenantId } })).toBe(1);
  member.membershipId = membershipId;
  await raw.businessProfile.updateMany({ where, data: { accessStatus: 'DISABLED' } });
  member.productAdmin = true;
  member.adminVersion = 2n;
  await expect(service.load({ ...id, sid: randomUUID() })).rejects.toMatchObject({ status: 403 });
  expect(invitation).toHaveBeenCalledTimes(3);
});

it('precreates without login, suspends temporarily, and terminates only the removed employment independently', async () => {
  const { id, member, service, invitation, tenantId, membershipId } = fixture();
  const where = { tenantId, membershipId };
  await requestContext.runForTenant(tenantId, () => service.precreate(membershipId));
  expect(invitation).not.toHaveBeenCalled();
  const { id: roleId } = await raw.roleDefinition.findFirstOrThrow({
    where: { tenantId, builtinCode: 'STAFF' },
  });
  const { id: grantId } = await raw.memberGrant.create({
    data: { ...where, roleId, status: 'ACTIVE' },
  });
  await raw.grantScope.create({ data: { tenantId, grantId, purpose: 'USE', kind: 'TENANT' } });
  await raw.roleSession.create({
    data: {
      ...where,
      roleId,
      grantId,
      clientId: id.client_id,
      sessionRef: 'd'.repeat(64),
      expiresAt: new Date(Date.now() + 50000),
    },
  });
  member.membershipStatus = 'DISABLED';
  member.membershipVersion = 2n;
  await expect(service.load(id)).rejects.toMatchObject({
    status: 401,
    response: { details: { reason: 'MEMBERSHIP_DISABLED' } },
  });
  expect(await raw.memberGrant.findFirst({ where })).toMatchObject({ status: 'ACTIVE' });
  member.membershipStatus = 'ACTIVE';
  member.membershipVersion = 3n;
  await expect(service.load(id)).rejects.toMatchObject({ status: 401 });
  id.membership_version = 3;
  id.client_type = 'WECHAT_MINI';
  await expect(service.load(id)).resolves.toMatchObject({
    access: 'AUTHORIZED',
    choices: [{ grantId }],
  });
  const old = { ...member, membershipStatus: 'REMOVED' as const, membershipVersion: 4n };
  await expect(
    asMember(id, () => service.observe({ ...old, membershipVersion: 2n })),
  ).rejects.toMatchObject({ status: 409 });
  expect(await raw.memberGrant.findFirst({ where })).toMatchObject({ status: 'ACTIVE' });
  member.membershipId = randomUUID();
  member.membershipVersion = 1n;
  const next = {
    ...id,
    membership_id: member.membershipId,
    membership_version: 1,
    sid: randomUUID(),
  };
  await expect(service.load(next)).resolves.toMatchObject({ access: 'NONE' });
  await Promise.all([
    asMember(id, () => service.observe(old)),
    asMember(id, () => service.observe(old)),
  ]);
  expect(await raw.businessProfile.findFirst({ where })).toMatchObject({
    accessStatus: 'DISABLED',
    removedAt: expect.any(Date),
    lastMembershipVersion: 4n,
  });
  expect(await raw.memberGrant.findFirst({ where })).toMatchObject({
    status: 'REVOKED',
    revision: 2n,
  });
  expect(await raw.grantScope.count({ where: { tenantId, grantId } })).toBe(0);
  expect(
    await raw.systemAuditLog.findMany({ where: { tenantId, targetMembershipId: membershipId } }),
  ).toMatchObject([
    {
      action: 'MEMBERSHIP_REMOVED',
      metadata: { before: { grants: [{ id: grantId, grantScopes: [{ purpose: 'USE' }] }] } },
    },
  ]);
  expect(await raw.roleSession.findFirst({ where })).toMatchObject({
    closedAt: expect.any(Date),
    roleId: null,
    contextVersion: 2n,
  });
  expect(await raw.businessProfile.count({ where: { tenantId, accountId: id.sub } })).toBe(2);
  await expect(service.load(next)).resolves.toMatchObject({ access: 'NONE' });
  Object.assign(member, old);
  await expect(service.load(id)).rejects.toMatchObject({
    status: 401,
    response: { details: { reason: 'MEMBERSHIP_REMOVED' } },
  });
});

it('records the newer admin version when another login inserts between the first reads', async () => {
  const { service, id, one, member, tenantId, membershipId } = fixture();
  const before = { ...member, productAdmin: true, adminVersion: 2n };
  member.adminVersion = 3n;
  const observe = service.observe.bind(service);
  // Commit the older first login immediately after the newer one saw no profile.
  jest.spyOn(service, 'observe').mockImplementationOnce(async (snapshot) => {
    const result = await observe(snapshot);
    one.mockResolvedValueOnce(before);
    await service.load({ ...id, sid: randomUUID() });
    return result;
  });
  await expect(service.load(id)).resolves.toMatchObject({ access: 'NONE' });
  const where = { tenantId, membershipId };
  expect(await raw.businessProfile.findFirst({ where })).toMatchObject({ lastAdminVersion: 3n });
  one.mockResolvedValueOnce(before);
  await expect(service.load(id)).rejects.toMatchObject({ status: 409 });
});

it('retains a confirmed removal when a first login is still waiting for its invitation', async () => {
  const { service, id, member, invitation, tenantId, membershipId } = fixture();
  const where = { tenantId, membershipId };
  const removed = { ...member, membershipStatus: 'REMOVED' as const, membershipVersion: 2n };
  invitation.mockImplementationOnce(async () => {
    await service.observe(removed);
    return randomUUID();
  });
  await expect(service.load(id)).rejects.toMatchObject({ status: 409 });
  await asMember(id, () => service.observe(removed));
  expect(await raw.businessProfile.findFirst({ where })).toMatchObject({
    accessStatus: 'DISABLED',
    removedAt: expect.any(Date),
    lastMembershipVersion: 2n,
  });
  expect(await raw.invitationReceipt.count({ where })).toBe(0);
  expect(await raw.roleSession.count({ where })).toBe(0);
  expect(
    await raw.systemAuditLog.count({
      where: { tenantId, targetMembershipId: membershipId, action: 'MEMBERSHIP_REMOVED' },
    }),
  ).toBe(1);
});
