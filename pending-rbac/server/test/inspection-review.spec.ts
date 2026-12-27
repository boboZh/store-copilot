import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { requestContext } from '../src/common/context/request-context';
import { PrismaService } from '../src/infra/prisma/prisma.service';
import { InspectionAccess } from '../src/modules/inspections/inspection-access';
import { InspectionConfirmation } from '../src/modules/inspections/inspection-confirmation';
import { InspectionReader } from '../src/modules/inspections/inspection-reader';
import { InspectionWriter } from '../src/modules/inspections/inspection-writer';
import { StoreAccessService } from '../src/modules/permissions/store-access.service';
import { TagRelationsService } from '../src/modules/tags/tag-relations.service';

const id = '10000000-0000-4000-8000-000000000001';
const storeId = '20000000-0000-4000-8000-000000000002';
const createdAt = new Date('2026-01-01T16:00:00Z');

function fixture() {
  const row = { id, storeId, supervisorUserId: 'owner', submittedByUserId: 'owner', imageUrls: [] };
  const permissions = {
    supervised: new Set<string>(),
    bindings: [{ roleCode: 'DIRECTOR', storeId }],
  };
  const db = {
    inTransaction: true,
    $transaction: (work: () => Promise<unknown>) => work(),
    claimInspection: jest.fn().mockResolvedValue(true),
    reportPageIds: jest.fn(),
    systemAuditLog: { findFirst: jest.fn().mockResolvedValue(null) },
    inspectionSession: {
      findFirstOrThrow: async () => row,
      findMany: jest.fn(),
      updateMany: async () => ({ count: 1 }),
    },
    inspectionCard: {
      findMany: jest.fn(),
      create: jest.fn().mockResolvedValue({ id: 'card' }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    inspectionCardTarget: { createMany: jest.fn() },
    store: { updateMany: async () => ({ count: 1 }) },
    userStoreRole: { findMany: jest.fn() },
    actionItem: {
      create: jest.fn(async ({ data }: { data: object }) => ({ ...data, id: 'action', createdAt })),
    },
    bizTagRelation: { findMany: async () => [] },
    notificationLog: { create: jest.fn() },
  };
  const prisma = db as unknown as PrismaService;
  const current = async () => permissions;
  const access = new InspectionAccess(prisma, { current } as unknown as StoreAccessService);
  return { db, prisma, permissions, access, row };
}

describe('director access after transfer', () => {
  const asOwner = (work: () => Promise<void>) =>
    requestContext.runForTenant('tenant', work, 'owner');

  it('limits both list and pending summary to the returned receipts in a directed store', () =>
    asOwner(async () => {
      const { db, access, row } = fixture();
      const redis = { get: async () => null, setJson: async () => true, set: async () => true };
      const reader = new InspectionReader(
        ...([db, redis, access, {}, {}] as unknown as ConstructorParameters<
          typeof InspectionReader
        >),
      );
      db.inspectionSession.findMany.mockResolvedValue([{ ...row, cards: [] }]);
      db.reportPageIds.mockResolvedValue([]);
      await expect(reader.list({ limit: 2 })).resolves.toEqual({ items: [], next_cursor: null });
      await expect(reader.summary()).resolves.toEqual({ count: 0, latest_id: null });
      expect(db.inspectionSession.findMany).not.toHaveBeenCalled();

      db.reportPageIds.mockResolvedValue([{ id, total: 1 }]);
      await expect(reader.list({ limit: 2 })).resolves.toMatchObject({ items: [{ id }] });
      await expect(reader.summary()).resolves.toEqual({ count: 1, latest_id: id });
      expect(db.inspectionSession.findMany.mock.calls[0][0].where).toMatchObject({
        supervisorUserId: 'owner',
        id: { in: [id] },
      });
      const scope = { type: 'INSPECTION_CARD', stores: [storeId], supervised: [] };
      expect(db.reportPageIds.mock.calls[2][0]).toMatchObject(scope);
      expect(db.reportPageIds.mock.calls[3][0]).toMatchObject({
        ...scope,
        status: 'PENDING_CONFIRM',
        count: true,
      });
    }));

  it('allows a director who received their own submission back until the next handoff', () =>
    asOwner(async () => {
      const { db, access, row } = fixture();
      db.systemAuditLog.findFirst.mockResolvedValue({ id: 'transfer' });
      await expect(access.owned(id)).resolves.toEqual(row);
      expect(db.systemAuditLog.findFirst.mock.calls[0][0].where).toEqual({
        action: 'TRANSFER',
        resourceType: 'INSPECTION_SESSION',
        resourceId: id,
        AND: [
          { metadata: { path: ['kind'], equals: 'PENDING_INSPECTION' } },
          { metadata: { path: ['storeId'], equals: storeId } },
          { metadata: { path: ['to', 'userId'], equals: 'owner' } },
        ],
      });
      row.supervisorUserId = 'next';
      await expect(access.owned(id)).rejects.toThrow(ForbiddenException);
      expect(db.systemAuditLog.findFirst).toHaveBeenCalledTimes(1);
    }));

  it('rejects an original submitter without a matching transfer until supervision resumes', () =>
    asOwner(async () => {
      const { db, access, row, permissions } = fixture();
      await expect(access.owned(id)).rejects.toThrow(ForbiddenException);
      permissions.supervised.add(storeId);
      await expect(access.owned(id)).resolves.toEqual(row);
      expect(db.systemAuditLog.findFirst).toHaveBeenCalledTimes(1);
    }));

  it('requires current director authority in the transferred store', () =>
    asOwner(async () => {
      const { db, access, permissions } = fixture();
      permissions.bindings[0].storeId = 'different-store';
      db.systemAuditLog.findFirst.mockResolvedValue({ id: 'transfer' });
      await expect(access.owned(id)).rejects.toThrow(ForbiddenException);
      expect(db.systemAuditLog.findFirst).not.toHaveBeenCalled();
    }));
});

it('retains the AI snapshot but excludes a supervisor and departed staff from live targets', () =>
  requestContext.runForTenant('tenant', async () => {
    const { db, prisma } = fixture();
    db.userStoreRole.findMany.mockResolvedValue([{ userId: 'staff', userNameSnapshot: '新姓名' }]);
    const tags = { attach: jest.fn(), countNewCardWords: jest.fn() };
    const writer = new InspectionWriter(prisma, tags as unknown as TagRelationsService);
    const targets = [
      { userId: 'owner', name: '督导' },
      { userId: 'departed', name: '调离员工' },
      { userId: 'staff', name: '旧姓名' },
    ];
    const card = {
      targets,
      categoryId: 'category',
      category: '服务',
      summary: '服务好',
      riskLevel: 'POSITIVE' as const,
      freeKeywords: [],
      tags: [],
      tagItemIds: [],
      generateAction: false,
      suggestedActionType: null,
      assignee: null,
      deadlineAt: null,
      executionDueAt: null,
    };
    await writer.accept(
      { tenantId: 'tenant', stream: 'B', sourceId: id, retryCount: 0 },
      { stream: 'B', cards: [card], inspectMode: 'ONSITE' },
      prisma as unknown as Parameters<InspectionWriter['accept']>[2],
    );
    expect(db.userStoreRole.findMany.mock.calls[0][0].where).toMatchObject({
      storeId,
      status: 'ACTIVE',
      roleCode: { in: ['MANAGER', 'STAFF', 'PART_TIME'] },
    });
    expect(db.inspectionCard.create.mock.calls[0][0].data.extractedEntities.targets).toEqual([
      { userId: 'owner', name: '督导' },
      { userId: 'departed', name: '调离员工' },
      { userId: 'staff', name: '旧姓名' },
    ]);
    expect(db.inspectionCardTarget.createMany).toHaveBeenCalledWith({
      data: [{ tenantId: 'tenant', cardId: 'card', userId: 'staff', userNameSnapshot: '新姓名' }],
    });
    expect(tags.countNewCardWords).toHaveBeenCalledWith([card]);
  }));

function confirmation() {
  const { db, prisma, access, permissions } = fixture();
  permissions.supervised.add(storeId);
  const targets = ['staff', 'part-time', 'manager'].map((user_id) => ({ user_id, name: user_id }));
  const assignees = [
    ...targets,
    { user_id: 'owner', name: '甲' },
    { user_id: 'other', name: '乙' },
  ];
  jest.spyOn(access, 'roster').mockResolvedValue({
    targets,
    assignees,
    managerUserId: 'manager',
    default_assignee_user_id: 'manager',
  });
  const card = {
    id: 'card',
    generateAction: true,
    suggestedActionType: 'COMPLIANCE_FIX',
    riskLevel: 'FOOD_SAFETY_REDLINE',
    targets: [{ userId: 'staff' }],
    freeKeywords: [],
    evidenceImageUrls: [],
  };
  const service = new InspectionConfirmation(prisma, access);
  const confirm = () => requestContext.runForTenant('tenant', () => service.confirm(id), 'owner');
  return { db, card, confirm, access, targets, assignees };
}

describe('whole-session confirmation', () => {
  it.each([false, true])(
    'rejects a stale target before dispatch (generate=%s)',
    async (generate) => {
      const { db, card, confirm } = confirmation();
      db.inspectionCard.findMany.mockResolvedValue([
        card,
        { ...card, id: 'stale', generateAction: generate, targets: [{ userId: 'other' }] },
      ]);
      await expect(confirm()).rejects.toThrow(ConflictException);
      expect(db.claimInspection).toHaveBeenCalledWith(id);
      expect(db.inspectionCard.updateMany).not.toHaveBeenCalled();
      expect(db.actionItem.create).not.toHaveBeenCalled();
      expect(db.notificationLog.create).not.toHaveBeenCalled();
    },
  );

  it('excludes discarded cards and dispatches a default manager redline by WeChat', async () => {
    const { db, card, confirm } = confirmation();
    const cards = [
      { ...card, cardStatus: 'PENDING_CONFIRM' },
      { ...card, cardStatus: 'DISCARDED', id: 'discarded', targets: [{ userId: 'departed' }] },
    ];
    db.inspectionCard.findMany.mockImplementation(({ where }) =>
      cards.filter((item) => !where.cardStatus || where.cardStatus === item.cardStatus),
    );
    await expect(confirm()).resolves.toEqual({ inspection_id: id, action_ids: ['action'] });
    expect(db.inspectionCard.findMany.mock.calls[0][0]).toMatchObject({
      where: { sessionId: id, cardStatus: 'PENDING_CONFIRM' },
      include: { targets: { select: { userId: true } } },
    });
    expect(db.notificationLog.create.mock.calls[0][0].data).toMatchObject({
      userId: 'manager',
      channel: 'WECHAT_SUBSCRIBE',
      sendStatus: 'PENDING',
      sentAt: null,
    });
  });

  it.each(['staff', 'part-time', 'other'])('keeps %s redlines in app', async (assigneeUserId) => {
    const { db, card, confirm } = confirmation();
    db.inspectionCard.findMany.mockResolvedValue([{ ...card, assigneeUserId }]);
    await confirm();
    expect(db.notificationLog.create).toHaveBeenCalledTimes(1);
    expect(db.notificationLog.create.mock.calls[0][0].data).toMatchObject({
      userId: assigneeUserId,
      channel: 'IN_APP',
      sendStatus: 'SENT',
      sentAt: createdAt,
    });
  });

  it('skips self assignments and normal risks and keeps manager identity internal', async () => {
    const { db, card, confirm, access, targets, assignees } = confirmation();
    db.inspectionCard.findMany.mockResolvedValue([
      { ...card, assigneeUserId: 'owner' },
      { ...card, id: 'normal', riskLevel: 'NORMAL_ISSUE' },
    ]);
    await confirm();
    expect(db.notificationLog.create).not.toHaveBeenCalled();
    const people = await requestContext.runForTenant('tenant', () => access.people(id), 'owner');
    expect(people).toEqual({ assignees, targets, default_assignee_user_id: 'manager' });
  });
});

describe('confirmation uses a single snapshot of store roles', () => {
  it('reads explicit and default assignees at the same transaction version', async () => {
    const { db, prisma, access } = fixture();
    const start = jest.spyOn(db, '$transaction');
    db.claimInspection.mockRejectedValueOnce(new ConflictException());
    await expect(new InspectionConfirmation(prisma, access).confirm(id)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(start).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'RepeatableRead' });
  });

  it.each(['40001', '55P03'])('maps a raw SQL concurrency failure %s to 409', async (code) => {
    const { db, prisma, access } = fixture();
    db.claimInspection.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('claim conflict', {
        clientVersion: 'test',
        code: 'P2010',
        meta: { code },
      }),
    );
    await expect(new InspectionConfirmation(prisma, access).confirm(id)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(db.actionItem.create).not.toHaveBeenCalled();
  });
});
