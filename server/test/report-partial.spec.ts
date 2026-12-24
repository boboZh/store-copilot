import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { MemoActions } from '@/modules/memos/memo-actions';
import { InspectionEditor } from '@/modules/inspections/inspection-editor';

const date = new Date('2026-12-28T15:59:59Z');

function pendingEditor(type: string) {
  const original = {
    id: 'card',
    card_status: 'PENDING_CONFIRM',
    category_id: 'category',
    tag_item_ids: ['tag'],
    free_keywords: [],
    evidence_image_urls: [],
    generate_action: true,
    suggested_action_type: type,
    deadline_at: date,
    target_user_ids: [],
  };
  const row = { storeId: 'store', aiStatus: 'PENDING_CONFIRM', imageUrls: [] };
  const update = jest.fn();
  const db = {
    inTransaction: true,
    $transaction: (work: () => Promise<unknown>) => work(),
    store: { updateMany: async () => ({ count: 1 }) },
    inspectionSession: { updateMany: async () => ({ count: 1 }) },
    inspectionCard: { update },
  };
  const access = {
    owned: async () => row,
    roster: async () => ({ assignees: [], targets: [] }),
  };
  const reader = { card: async () => original };
  const requireEnabled = jest.fn();
  const editor = new InspectionEditor(
    ...([db, access, reader, { requireEnabled }] as unknown as ConstructorParameters<
      typeof InspectionEditor
    >),
  );
  return { editor, update, requireEnabled };
}

it('clears a correction deadline on a partial switch to an action plan', async () => {
  const { editor, update } = pendingEditor('COMPLIANCE_FIX');
  await editor.update('record', 'card', { suggested_action_type: 'ACTION_PLAN' });
  expect(update.mock.calls[0][0].data.deadlineAt).toBeNull();
});

it('preserves a chosen review date and retains it across unrelated edits', async () => {
  const change = pendingEditor('COMPLIANCE_FIX');
  const selected = new Date('2027-01-11T15:59:59Z');
  await change.editor.update('record', 'card', {
    suggested_action_type: 'ACTION_PLAN',
    deadline_at: selected,
  });
  expect(change.update.mock.calls[0][0].data.deadlineAt).toEqual(selected);
  const existing = pendingEditor('ACTION_PLAN');
  await existing.editor.update('record', 'card', { summary: '修改摘要' });
  expect(existing.update.mock.calls[0][0].data.deadlineAt).toEqual(date);
});

it('rejects a partial edit if the original tag is now disabled', async () => {
  const { editor, update, requireEnabled } = pendingEditor('COMPLIANCE_FIX');
  const disabled = new BadRequestException('标签已停用或与业务分类不符');
  requireEnabled.mockRejectedValueOnce(disabled);
  await expect(editor.update('record', 'card', { summary: '修改摘要' })).rejects.toBe(disabled);
  expect(requireEnabled).toHaveBeenCalledWith('category', ['tag']);
  expect(update).not.toHaveBeenCalled();
});

it('checks memo conversion permissions and reviewer in one serializable transaction', async () => {
  const conflict = new Prisma.PrismaClientKnownRequestError('write conflict', {
    code: 'P2034',
    clientVersion: 'test',
  });
  const db = {
    memoCard: {
      findFirstOrThrow: async () => ({ memo: { storeId: 'store' } }),
      findFirst: async () => ({ category: { code: 'EQUIPMENT' }, actionItemId: 'existing' }),
    },
    $transaction: jest.fn().mockRejectedValue(conflict),
  };
  const access = { memoCardWhere: async () => ({}) };
  const reader = { detail: jest.fn() };
  const actions = new MemoActions(
    ...([db, access, {}, reader] as unknown as ConstructorParameters<typeof MemoActions>),
  );
  await expect(
    actions.create('card', {
      assignee_user_id: 'owner',
      deadline_at: date,
      evidence_image_urls: [],
    }),
  ).rejects.toBeInstanceOf(ConflictException);
  expect(db.$transaction).toHaveBeenCalledWith(
    expect.any(Function),
    expect.objectContaining({ isolationLevel: 'Serializable' }),
  );
  expect(reader.detail).not.toHaveBeenCalled();
});
