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
  submittedByUserId: 'supervisor',
  supervisorUserId: 'new-owner',
};

function fixture() {
  const db = {
    inspectionSession: { findFirst: jest.fn().mockResolvedValue(inspection) },
    voiceMemo: {
      findFirst: jest.fn(),
      create: jest.fn().mockResolvedValue({ id: 'memo', aiRetryCount: 0 }),
    },
    $transaction: (work: () => Promise<unknown>) => work(),
  };
  const reader = { detail: jest.fn().mockResolvedValue({ id: 'record' }) };
  const access = {
    requireStore: jest.fn().mockResolvedValue({ id: 'store' }),
    current: async () => ({ bindings: [{ roleCode: 'SUPERVISOR' }] }),
  };
  const files = { verifyUploads: jest.fn() };
  const queue = { enqueue: jest.fn().mockResolvedValue(undefined) };
  const writer = { eligible: jest.fn().mockResolvedValue(false) };
  const inspections = new InspectionsService(
    ...([db, access, {}, reader, files, queue] as unknown as ConstructorParameters<
      typeof InspectionsService
    >),
  );
  const memos = new MemosService(
    ...([db, access, files, queue, writer, reader] as unknown as ConstructorParameters<
      typeof MemosService
    >),
  );
  return { inspections, memos, reader, queue, access, writer, db };
}
const asAuthor = (work: () => Promise<void>) =>
  requestContext.runForTenant('tenant', work, 'supervisor');

it('acknowledges an identical transferred submission without reading its current contents', () =>
  asAuthor(async () => {
    const { inspections, reader, queue, db } = fixture();
    await expect(inspections.submit(input)).rejects.toMatchObject({
      status: 409,
      code: 30004,
      message: '巡查已移交',
      details: undefined,
    });
    expect(reader.detail).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();
    db.inspectionSession.findFirst.mockResolvedValue({
      ...inspection,
      supervisorUserId: 'supervisor',
    });
    await expect(inspections.submit(input)).resolves.toEqual({ id: 'record' });
  }));

it('checks permission, author and original payload before reporting a transfer', () =>
  asAuthor(async () => {
    const { inspections, reader, access, db } = fixture();
    access.requireStore.mockRejectedValueOnce(new ForbiddenException());
    await expect(inspections.submit(input)).rejects.toBeInstanceOf(ForbiddenException);
    expect(db.inspectionSession.findFirst).not.toHaveBeenCalled();
    db.inspectionSession.findFirst.mockResolvedValueOnce({
      ...inspection,
      submittedByUserId: 'other',
    });
    await expect(inspections.submit(input)).rejects.toBeInstanceOf(ForbiddenException);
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
    const { memos, writer, db, queue, reader } = fixture();
    const memo = { ...common, handover_target_user_id: 'former', content_text: '交接' };
    await expect(memos.submit(memo)).rejects.toMatchObject({ status: 400, code: 30003 });
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(reader.detail).not.toHaveBeenCalled();
    db.voiceMemo.findFirst.mockResolvedValue({
      id: 'memo',
      storeId: 'store',
      imageUrls: ['photo'],
      contentText: '交接',
      handoverTargetUserId: 'former',
      creatorUserId: 'supervisor',
    });
    await memos.submit(memo);
    expect(reader.detail).toHaveBeenCalledWith('memo');
    await expect(
      memos.submit({ ...memo, handover_target_user_id: 'another' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(writer.eligible).toHaveBeenCalledTimes(1);
  }));
