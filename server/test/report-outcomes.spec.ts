import { Prisma } from '@prisma/client';
import { ReportWork } from '@/modules/memos/report-work';
import { Subject } from '../src/modules/permissions/store-access.service';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { requestContext } from '@/common/context/request-context';
import { InspectionsService } from '@/modules/inspections/inspections.service';
import { MemosService } from '@/modules/memos/memos.service';

const common = { store_id: 'store', client_msg_id: 'key', image_urls: ['photo'] };
const input = { ...common, raw_text: '原文', inspect_mode: null };
const inspection = {
  id: 'record',
  storeId: 'store',
  imageUrls: ['photo'],
  rawText: '原文',
  submittedInspectMode: null,
  submittedByMembershipId: '00000000-0000-4000-8000-000000000002',
  supervisorMembershipId: 'new-owner',
};

function fixture() {
  const db = {
    inspectionSession: { findFirst: jest.fn().mockResolvedValue(inspection) },
    voiceMemo: {
      findFirst: jest.fn(),
      create: jest.fn().mockResolvedValue({ id: 'memo', aiRetryCount: 0 }),
    },
    $transaction: (work: (tx: unknown) => Promise<unknown>) => work(db),
  };
  const reader = { detail: jest.fn().mockResolvedValue({ id: 'record' }) };
  const access = {
    store: jest.fn().mockResolvedValue({ id: 'store' }),
    write: (_: string, _s: string, _m: string[], fn: (tx: unknown, store: object) => unknown) =>
      fn(db, {}),
  };
  const files = { verify: jest.fn() };

  const writer = {
    access: jest.fn(),
    prepare: jest.fn().mockResolvedValue({ members: new Map() }),
    eligible: jest.fn().mockResolvedValue([]),
  };
  const inspections = new InspectionsService(
    ...([db, access, reader, files, { publish: jest.fn() }] as unknown as ConstructorParameters<
      typeof InspectionsService
    >),
  );
  const memos = new MemosService(
    ...([
      db,
      access,
      writer,
      {},
      reader,
      files,
      { publish: jest.fn() },
    ] as unknown as ConstructorParameters<typeof MemosService>),
  );
  return { inspections, memos, reader, access, writer, db };
}
const asAuthor = (work: () => Promise<void>) =>
  requestContext.run({ requestId: 'test' }, () => {
    requestContext.setVerifiedSubject({
      accountId: '00000000-0000-4000-8000-000000000003',
      tenantId: '00000000-0000-4000-8000-000000000001',
      membershipId: '00000000-0000-4000-8000-000000000002',
    } as Subject);
    return work();
  });

it('acknowledges an identical transferred submission without reading its current contents', () =>
  asAuthor(async () => {
    const { inspections, reader, db } = fixture();
    await expect(inspections.submit(input)).rejects.toMatchObject({
      status: 409,
      code: 30004,
      message: '巡查已移交',
      details: undefined,
    });
    expect(reader.detail).not.toHaveBeenCalled();

    db.inspectionSession.findFirst.mockResolvedValue({
      ...inspection,
      supervisorMembershipId: '00000000-0000-4000-8000-000000000002',
    });
    await expect(inspections.submit(input)).resolves.toEqual({ id: 'record' });
  }));

it('checks permission, author and original payload before reporting a transfer', () =>
  asAuthor(async () => {
    const { inspections, reader, access, db } = fixture();
    access.store.mockRejectedValueOnce(new ForbiddenException());
    await expect(inspections.submit(input)).rejects.toBeInstanceOf(ForbiddenException);
    expect(db.inspectionSession.findFirst).not.toHaveBeenCalled();
    db.inspectionSession.findFirst.mockResolvedValueOnce({
      ...inspection,
      submittedByMembershipId: 'other',
    });
    await expect(inspections.submit(input)).rejects.toMatchObject({ status: 403 });
    for (const change of [
      { raw_text: 'new' },
      { image_urls: [] },
      { store_id: 'other' },
      { inspect_mode: 'REMOTE' as const },
    ])
      await expect(inspections.submit({ ...input, ...change })).rejects.toBeInstanceOf(
        ConflictException,
      );
    expect(reader.detail).not.toHaveBeenCalled();
  }));

it('only rejects an unavailable receiver on a new memo, never on an identical replay', () =>
  asAuthor(async () => {
    const { memos, writer, db, reader } = fixture();
    const memo = { ...common, handover_target_membership_id: 'former', content_text: '交接' };
    await expect(memos.submit(memo)).rejects.toMatchObject({ status: 400, code: 30003 });

    expect(reader.detail).not.toHaveBeenCalled();
    db.voiceMemo.findFirst.mockResolvedValue({
      id: 'memo',
      storeId: 'store',
      imageUrls: ['photo'],
      contentText: '交接',
      handoverTargetMembershipId: 'former',
      creatorMembershipId: '00000000-0000-4000-8000-000000000002',
    });
    await memos.submit(memo);
    expect(reader.detail).toHaveBeenCalledWith('memo');
    await expect(
      memos.submit({ ...memo, handover_target_membership_id: 'another' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(writer.eligible).toHaveBeenCalledTimes(1);
  }));

it('reports a transaction revision conflict without retrying the write', () =>
  asAuthor(async () => {
    const conflict = new Prisma.PrismaClientKnownRequestError('serialization', {
      code: 'P2034',
      clientVersion: Prisma.prismaVersion.client,
    });
    const db = { $transaction: jest.fn().mockRejectedValue(conflict) };
    const work = new ReportWork(db as never, {} as never);
    await expect(work.write('action.transfer', 'store', [], async () => {})).rejects.toMatchObject({
      status: 409,
      code: 10005,
      details: { reason: 'REVISION_CONFLICT' },
    });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  }));

it('checks all source stores against one role snapshot and rejects partial coverage', () =>
  asAuthor(async () => {
    const auth = { scope: jest.fn().mockResolvedValue({ tenantWide: true }) };
    const rows = [{ id: 'first' }, { id: 'second' }];
    const store = {
      findMany: jest.fn().mockResolvedValue(rows),
      count: jest.fn().mockResolvedValue(2),
    };
    const tx = { store } as never;
    const work = new ReportWork(tx, auth as never);
    const ids = ['first', 'second', 'first'];
    await expect(work.stores(tx, 'action.transfer', ids)).resolves.toEqual(rows);
    expect(auth.scope).toHaveBeenCalledTimes(1);
    expect(store.findMany).toHaveBeenCalledTimes(1);
    expect(store.count).not.toHaveBeenCalled();
    store.findMany.mockResolvedValue([rows[0]]);
    await expect(work.stores(tx, 'action.transfer', ids)).rejects.toMatchObject({
      status: 403,
      code: 20001,
    });
  }));
