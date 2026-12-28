import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { requestContext } from '@/common/context/request-context';
import { Confirmations, CreationAdapter, digest } from '@/modules/actions/confirmations';
import { PreviewInput } from '@/modules/actions/confirmation-input';
import { Subject } from '@/modules/permissions/store-access.service';
import { randomUUID } from 'node:crypto';

function fixture() {
  const payload = {
    assignee_membership_id: randomUUID(),
    reviewer_membership_id: randomUUID(),
    deadline_at: new Date(),
    evidence_image_urls: [],
  };
  const input: PreviewInput = { operation: 'memo.convert', source_id: randomUUID(), payload };
  const actor = {
    membershipId: randomUUID(),
    tenantId: randomUUID(),
    accountId: randomUUID(),
    contextVersion: 1n,
  } as Subject;
  const preview = { requestHash: digest({ input, ...actor }), expires: Date.now() };
  const error = (code: string) =>
    new Prisma.PrismaClientKnownRequestError('conflict', { code, clientVersion: 'test' });
  const tx = { store: { count: async () => 1 }, systemAuditLog: { findFirst: async () => null } };
  const db = { $transaction: jest.fn(async (fn: (arg: typeof tx) => Promise<unknown>) => fn(tx)) };
  const access = jest.fn(async () => ['store']);
  const replay = jest
    .fn<Promise<string[] | null>, []>()
    .mockResolvedValueOnce(null)
    .mockResolvedValue(['winner']);
  const draft = jest.fn().mockRejectedValue(error('P2034'));
  const prepare = jest.fn();
  const adapter: CreationAdapter = { access, draft, replay, prepare };
  const confirm = new Confirmations(
    ...([
      db,
      { getJson: async () => preview },
      { scope: async () => ({ tenantWide: true }) },
      {},
    ] as unknown as ConstructorParameters<typeof Confirmations>),
  );
  confirm.register('memo.convert', () => adapter);
  const submit = () =>
    requestContext.run({ requestId: 'request' }, () => {
      requestContext.setVerifiedSubject(actor);
      return confirm.commit(randomUUID(), input);
    });
  return { submit, access, replay, prepare, draft, error };
}
describe('concurrent memo conversion', () => {
  it('reads the winning link without another store write or upload check', async () => {
    const f = fixture();
    await expect(f.submit()).resolves.toEqual(['winner']);
    expect(f.draft).toHaveBeenCalledTimes(1);
    expect(f.prepare).not.toHaveBeenCalled();
  });
  it('rechecks current store access before reading the winning action', async () => {
    const f = fixture();
    f.access
      .mockResolvedValueOnce(['store'])
      .mockResolvedValueOnce(['store'])
      .mockResolvedValueOnce(['store'])
      .mockRejectedValueOnce(new ForbiddenException());
    await expect(f.submit()).rejects.toMatchObject({ status: 403 });
    expect(f.replay).toHaveBeenCalledTimes(1);
  });
  it('denies a nonparticipant even when the card is visible', async () => {
    const f = fixture();
    f.replay.mockRejectedValueOnce(new ForbiddenException());
    await expect(f.submit()).rejects.toMatchObject({ status: 403 });
  });
  it('rejects a different confirmation after the retry', async () => {
    const f = fixture();
    f.replay.mockRejectedValueOnce({ status: 409 });
    await expect(f.submit()).rejects.toMatchObject({ status: 409 });
  });
  it('stops after the second serialization failure', async () => {
    const f = fixture();
    f.replay.mockRejectedValueOnce(f.error('P2034'));
    await expect(f.submit()).rejects.toMatchObject({ status: 409 });
    expect(f.draft).toHaveBeenCalledTimes(1);
  });
  it('keeps retries disabled by default and preserves relation conflicts', async () => {
    const f = fixture();
    f.draft.mockRejectedValueOnce(f.error('P2003'));
    f.replay.mockResolvedValueOnce(null);
    await expect(f.submit()).rejects.toMatchObject({ status: 409 });
    expect(f.draft).toHaveBeenCalledTimes(1);
  });
});
