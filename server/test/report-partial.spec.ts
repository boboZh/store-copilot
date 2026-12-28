import { BadRequestException } from '@nestjs/common';
import { requestContext } from '../src/common/context/request-context';
import { Subject } from '../src/modules/permissions/store-access.service';
beforeEach(() => {
  jest.spyOn(requestContext, 'requireSubject').mockReturnValue({ roleId: 'role' } as Subject);
});
afterEach(() => jest.restoreAllMocks());
import { InspectionEditor } from '@/modules/inspections/inspection-editor';

const date = new Date('2026-12-28T15:59:59Z');

function pendingEditor(type: string) {
  const original = {
    id: 'card',
    card_status: 'PENDING_CONFIRM',
    category_id: '00000000-0000-4000-8000-000000000001',
    summary: '原文',
    risk_level: 'NEUTRAL',
    tag_item_ids: ['00000000-0000-4000-8000-000000000002'],
    free_keywords: [],
    evidence_image_urls: [],
    generate_action: true,
    suggested_action_type: type,
    deadline_at: date,
    target_membership_ids: [],
  };
  const row = { storeId: 'store', aiStatus: 'PENDING_CONFIRM', imageUrls: [] };
  const update = jest.fn().mockResolvedValue({ count: 1 });
  const db = {
    inTransaction: true,
    $transaction: (work: (tx: unknown) => Promise<unknown>) => work(db),
    store: { updateMany: async () => ({ count: 1 }) },
    inspectionSession: { updateMany: async () => ({ count: 1 }) },
    inspectionCard: { updateMany: update },
    rolePermission: { findMany: async () => [] },
    businessProfile: { findMany: async () => [] },
  };
  const access = {
    owned: async () => row,
    roster: async () => ({ assignees: [], targets: [] }),
  };
  const reader = { card: async () => original };
  const requireEnabled = jest.fn();
  const editor = new InspectionEditor(
    ...([
      db,
      access,
      reader,
      { requireEnabled },
      { check: async () => ({ members: new Map() }), current: async () => {} },
      { write: (_: string, _s: string, _m: string[], fn: (tx: unknown) => unknown) => fn(db) },
    ] as unknown as ConstructorParameters<typeof InspectionEditor>),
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
  const { editor, requireEnabled } = pendingEditor('COMPLIANCE_FIX');
  const disabled = new BadRequestException('标签已停用或与业务分类不符');
  requireEnabled.mockRejectedValueOnce(disabled);
  await expect(editor.update('record', 'card', { summary: '修改摘要' })).rejects.toBe(disabled);
  expect(requireEnabled).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001', [
    '00000000-0000-4000-8000-000000000002',
  ]);
});
