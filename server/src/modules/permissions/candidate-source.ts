import { businessAccess } from './business-v2';
import { NotFoundException } from '@nestjs/common';
import { ActionItemType } from '@prisma/client';
import { z } from 'zod';
import { requestContext } from '../../common/context/request-context';
import { iamId } from '../../infra/base-platform/wire';
import { Models } from '../../infra/prisma/prisma.service';
import { denied } from './authorization-errors';
import { Operation } from './catalog';

const source = { source_id: iamId, action_type: z.nativeEnum(ActionItemType) };
export const candidateQuery = z.discriminatedUnion('purpose', [
  z.object({ purpose: z.literal('DEFAULT') }).strict(),
  z.object({ purpose: z.literal('MEMO'), ...source }).strict(),
  z.object({ purpose: z.literal('INSPECTION'), ...source }).strict(),
]);
export type CandidateQuery = z.infer<typeof candidateQuery>;
export const candidateOperations = {
  DEFAULT: 'store.default.update',
  MEMO: 'memo.convert',
  INSPECTION: 'inspection.confirm',
} as const;

export function memoTaskType(code: string) {
  if (code === 'PREP') return 'NEW_STORE_PREP';
  if (code === 'EQUIPMENT' || code === 'COMPLAINT') return 'COMPLIANCE_FIX';
  return null;
}

export async function currentPermissions(tx: Models, operation?: Operation) {
  const platform = businessAccess();
  if (platform) return platform.current(operation);
  const { roleId } = requestContext.requireSubject();
  const rows = await tx.rolePermission.findMany({
    where: { roleId },
    select: { permissionCode: true },
  });
  const codes = new Set(rows.map((row) => row.permissionCode));
  return (op: Operation) => codes.has(op);
}

export async function inspectionReadable(
  tx: Models,
  row: { id: string; storeId: string; supervisorMembershipId: string },
  has: (op: Operation) => boolean,
) {
  const { membershipId } = requestContext.requireSubject();
  if (row.supervisorMembershipId !== membershipId) return false;
  if (has('inspection.read')) return true;
  if (!has('inspection.received.read')) return false;
  return !!(await tx.systemAuditLog.findFirst({
    where: {
      resourceType: 'INSPECTION_SESSION',
      resourceId: row.id,
      action: 'TRANSFER',
      AND: [
        { metadata: { path: ['kind'], equals: 'PENDING_INSPECTION' } },
        { metadata: { path: ['storeId'], equals: row.storeId } },
        { metadata: { path: ['to', 'membershipId'], equals: membershipId } },
      ],
    },
    select: { id: true },
  }));
}

// Called in the same snapshot as the purpose-specific operation and scope check.
export async function candidateSource(tx: Models, storeId: string, input: CandidateQuery) {
  const has = await currentPermissions(tx);
  if (input.purpose === 'DEFAULT') return { defaults: has('store.default.read'), version: '' };
  const { membershipId } = requestContext.requireSubject();
  const id = input.source_id;
  if (input.purpose === 'MEMO') {
    const card = await tx.memoCard.findFirst({
      where: { id },
      select: {
        actionItemId: true,
        category: { select: { workstream: true, code: true } },
        memo: { select: { storeId: true, creatorMembershipId: true } },
      },
    });
    if (!card) throw new NotFoundException();
    const visible =
      (has('memo.managed.read') &&
        (!businessAccess()?.self || card.memo.creatorMembershipId === membershipId)) ||
      (card.memo.creatorMembershipId === membershipId && has('memo.own.read'));
    if (
      !visible ||
      card.memo.storeId !== storeId ||
      card.category.workstream !== 'A' ||
      card.actionItemId ||
      memoTaskType(card.category.code) !== input.action_type
    )
      denied('BUSINESS_CONDITION_DENIED');
    return { defaults: true, version: card.category.code };
  }
  const session = await tx.inspectionSession.findFirst({
    where: { id },
    select: {
      id: true,
      storeId: true,
      aiStatus: true,
      supervisorMembershipId: true,
      revision: true,
    },
  });
  if (!session) throw new NotFoundException();
  if (
    session.storeId !== storeId ||
    session.aiStatus !== 'PENDING_CONFIRM' ||
    !(await inspectionReadable(tx, session, has))
  )
    denied('BUSINESS_CONDITION_DENIED');
  return { defaults: input.action_type === 'COMPLIANCE_FIX', version: session.revision.toString() };
}
