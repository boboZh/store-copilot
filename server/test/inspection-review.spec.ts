import { randomUUID } from 'node:crypto';
import { ActionItem, Prisma } from '@prisma/client';
import { requestContext } from '../src/common/context/request-context';
import { Models } from '../src/infra/prisma/prisma.service';
import { dispatchEvent, dispatchEvents } from '../src/modules/inspections/dispatch';
import { cardInput, cardPatch, confirmation } from '../src/modules/inspections/inputs';
import { isTransactionConflict } from '../src/common/exceptions/transaction-conflict';
import { operations } from '../src/modules/inspections/inspection-reader';

const a = randomUUID();
const card = {
  category_id: randomUUID(),
  tag_item_ids: [randomUUID()],
  risk_level: 'NEUTRAL',
  summary: '巡查',
  generate_action: true,
  suggested_action_type: 'COMPLIANCE_FIX',
  free_keywords: [],
  deadline_at: null,
  target_membership_ids: [],
  evidence_image_urls: [],
};
it('distinguishes an omitted assignment from an explicit choice or a clear, never accepts origin', () => {
  expect(cardInput.parse(card)).not.toHaveProperty('assignee_membership_id');
  for (const id of [a, null])
    expect(cardPatch.parse({ assignee_membership_id: id }).assignee_membership_id).toBe(id);
  for (const field of [
    { assignee_origin: 'AI' },
    { assignee_user_id: a },
    { target_user_ids: [a] },
    { target_membership_ids: [a, a] },
  ])
    expect(cardInput.safeParse({ ...card, ...field }).success).toBe(false);
});
it('archive is the sole no-preview path and decisions may not duplicate cards', () => {
  const d = { card_id: a, assignee_membership_id: a, reviewer_membership_id: a };
  expect(confirmation.parse({ decisions: [] })).toEqual({ decisions: [] });
  for (const bad of [
    { decisions: [d] },
    { decisions: [], confirmation_id: a },
    { decisions: [d, d], confirmation_id: a },
  ])
    expect(confirmation.safeParse(bad).success).toBe(false);
});
it('derives operations from session state and current role only', () => {
  const allowed = (aiStatus: string) =>
    operations(
      { aiStatus } as Parameters<typeof operations>[0],
      (op) => op !== 'inspection.confirm',
    );
  expect(allowed('FAILED')).toEqual([
    'inspection.ai.retry',
    'inspection.card.create',
    'inspection.evaluate',
  ]);
  for (const missing of ['inspection.create', 'inspection.read', 'inspection.ai.retry'])
    expect(
      operations(
        { aiStatus: 'FAILED' } as Parameters<typeof operations>[0],
        (op) => op !== missing,
      ),
    ).not.toContain('inspection.ai.retry');
  expect(allowed('PENDING_CONFIRM')).not.toContain('inspection.ai.retry');
  expect(allowed('PENDING_CONFIRM')).not.toContain('inspection.confirm');
  expect(allowed('CONFIRMED')).toEqual([]);
});
it.each(['40001', '40P01'])('recognizes raw SQL serialization conflicts %s', (code) => {
  expect(
    isTransactionConflict(
      new Prisma.PrismaClientKnownRequestError('conflict', {
        code: 'P2010',
        clientVersion: 'test',
        meta: { code },
      }),
    ),
  ).toBe(true);
});

async function events(
  recipient: string,
  eligible: boolean,
  reviewer = 'review',
  risk = 'FOOD_SAFETY_REDLINE',
) {
  const create = jest.fn();
  const tx = {
    notificationLog: { create },
    store: { findMany: async () => [{ region: { path: '/west/' } }] },
    memberGrant: {
      findMany: async (q: { where: { role: { AND: unknown[] } } }) =>
        eligible || JSON.stringify(q.where.role.AND).includes('notification.read')
          ? [
              {
                membershipId: recipient,
                profile: { accountId: a },
                grantScopes: [{ kind: 'TENANT' }],
              },
            ]
          : [],
    },
  } as unknown as Models;
  await requestContext.runForTenant(a, () =>
    dispatchEvent(tx, {
      actionType: 'COMPLIANCE_FIX',
      createdAt: new Date(),
      storeId: a,
      creatorMembershipId: 'owner',
      assigneeMembershipId: recipient,
      reviewerMembershipId: reviewer,
      riskLevel: risk,
    } as ActionItem),
  );
  return create.mock.calls.map(([arg]) => arg.data);
}
it.each(['staff', 'part-time', 'other'])(
  'keeps %s redlines in app without receive qualification',
  async (id) => {
    expect(await events(id, false)).toEqual([
      expect.objectContaining({ membershipId: id, channel: 'IN_APP', sendStatus: 'SENT' }),
    ]);
  },
);
it('uses receive qualification instead of a manager label for redline events', async () => {
  expect(await events(a, true)).toEqual([
    expect.objectContaining({ channel: 'IN_APP' }),
    expect.objectContaining({ channel: 'WECHAT_SUBSCRIBE', sendStatus: 'PENDING' }),
  ]);
});
it('skips self assignments, reviewer and normal risk', async () => {
  expect(await events('owner', true)).toEqual([]);
  expect(await events('review', true)).toEqual([]);
  expect(await events(a, true, 'other', 'NORMAL_ISSUE')).toEqual([]);
});

it('checks assignees once per store, duty and channel but dispatches per action', async () => {
  const create = jest.fn();
  const stores = jest.fn(async (query: { where: { id: { in: string[] } } }) =>
    query.where.id.in.map((id) => ({ id, region: { path: `/${id}/` } })),
  );
  const group = (...ids: string[]) =>
    ids.map((membershipId) => ({
      membershipId,
      profile: { accountId: a },
      grantScopes: [{ kind: 'TENANT' }],
    }));
  const grants = jest
    .fn()
    .mockResolvedValueOnce(group(a, 'other'))
    .mockResolvedValueOnce([
      {
        membershipId: a,
        profile: { accountId: a },
        grantScopes: [{ kind: 'TENANT' }],
      },
    ])
    .mockResolvedValueOnce(group(a))
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce(group(a))
    .mockResolvedValue([]);
  const tx = {
    notificationLog: { create },
    store: { findMany: stores },
    memberGrant: { findMany: grants },
  } as unknown as Models;
  const base = {
    actionType: 'COMPLIANCE_FIX',
    createdAt: new Date(),
    storeId: 'west',
    creatorMembershipId: 'owner',
    reviewerMembershipId: 'review',
    assigneeMembershipId: a,
    riskLevel: 'FOOD_SAFETY_REDLINE',
  } as ActionItem;
  await requestContext.runForTenant(a, () =>
    dispatchEvents(tx, [
      { ...base, id: 'first' },
      { ...base, id: 'other-person', assigneeMembershipId: 'other' },
      { ...base, id: 'suggestion', actionType: 'SOP_SUGGESTION' },
      { ...base, id: 'repeat' },
      { ...base, id: 'other-store', storeId: 'east' },
      { ...base, id: 'self', assigneeMembershipId: 'owner' },
    ]),
  );
  expect(stores.mock.calls.map(([query]) => query.where.id.in)).toEqual([
    ['west'],
    ['west'],
    ['west'],
    ['west'],
    ['east'],
    ['east'],
  ]);
  expect(grants.mock.calls.map(([query]) => query.where.membershipId.in)).toEqual([
    [a, 'other'],
    [a, 'other'],
    [a],
    [a],
    [a],
    [a],
  ]);
  const rectify = ['action.read', 'action.rectify.execute', 'wechat.dispatch.receive'];
  const suggestion = ['action.read', 'sop.task.receive', 'wechat.dispatch.receive'];
  expect(grants.mock.calls.map(([query]) => query.where.role.AND)).toEqual(
    [rectify, suggestion, rectify]
      .flatMap((ops) => [['notification.read', ...ops.slice(0, -1)], ops])
      .map((ops) =>
        ops.map((permissionCode) => ({ rolePermissions: { some: { permissionCode } } })),
      ),
  );
  const sent = create.mock.calls.map(([{ data }]) => [data.bizId, data.membershipId, data.channel]);
  expect(sent).toEqual([
    ['first', a, 'IN_APP'],
    ['first', a, 'WECHAT_SUBSCRIBE'],
    ['other-person', 'other', 'IN_APP'],
    ['suggestion', a, 'IN_APP'],
    ['repeat', a, 'IN_APP'],
    ['repeat', a, 'WECHAT_SUBSCRIBE'],
    ['other-store', a, 'IN_APP'],
  ]);
});
