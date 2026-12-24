import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

type Row = Record<string, unknown>;
const relations = new Map(
  Prisma.dmmf.datamodel.models.map((model) => [
    model.name,
    new Set(model.fields.filter((field) => field.kind === 'object').map((field) => field.name)),
  ]),
);
// These references cannot use a composite foreign key because their target table varies.
const referenceFields = new Map([
  ['SupervisorScope', ['scopeType', 'scopeId']],
  ['BizTagRelation', ['bizType', 'bizId']],
  ['NotificationLog', ['bizType', 'bizId']],
  ['ActionItem', ['sourceType', 'sourceId']],
]);
const reads = new Set([
  'findMany',
  'findFirst',
  'findFirstOrThrow',
  'findUnique',
  'findUniqueOrThrow',
  'count',
  'aggregate',
  'groupBy',
]);
const creates = new Set(['create', 'createMany', 'createManyAndReturn']);
const updates = new Set(['update', 'updateMany', 'updateManyAndReturn']);
const deletes = new Set(['delete', 'deleteMany']);

function deny(): never {
  throw new ForbiddenException('禁止跨租户或未受保护的数据库操作');
}

function row(input: unknown): Row {
  if (!input || typeof input !== 'object' || Array.isArray(input)) deny();
  return input as Row;
}

function checkTenant(input: Row, tenantId: string) {
  if (input.tenantId !== undefined && input.tenantId !== tenantId) deny();
  for (const [field, value] of Object.entries(input)) {
    if (field.startsWith('tenantId_') && row(value).tenantId !== tenantId) deny();
  }
}

// All declared relations have composite tenant foreign keys. Relation mutations
// are not separate extension calls, so require explicit scalar FK writes instead.
function writeData(model: string, input: unknown, tenantId: string, create: boolean): Row {
  const data = row(input);
  checkTenant(data, tenantId);
  for (const field of relations.get(model) ?? []) {
    if (data[field] !== undefined) deny();
  }
  return create ? { ...data, tenantId } : { ...data };
}

export function tenantQuery(model: string, operation: string, input: unknown, tenantId: string) {
  const args = { ...row(input ?? {}) };
  const inserts: Row[] = [];
  if (creates.has(operation)) {
    const many = Array.isArray(args.data);
    const entries = Array.isArray(args.data) ? args.data : [args.data];
    for (const item of entries) inserts.push(writeData(model, item, tenantId, true));
    args.data = many ? inserts : inserts[0];
  } else {
    const where = row(args.where ?? {});
    checkTenant(where, tenantId);
    args.where = { ...where, tenantId };
    // Prisma resolves cursors in a separate subquery. Require a tenant-qualified cursor.
    if (args.cursor !== undefined) {
      const cursor = row(args.cursor);
      checkTenant(cursor, tenantId);
      args.cursor = { ...cursor, tenantId };
    }
    if (operation === 'upsert') {
      args.create = writeData(model, args.create, tenantId, true);
      inserts.push(row(args.create));
      args.update = writeData(model, args.update, tenantId, false);
    } else if (updates.has(operation)) {
      args.data = writeData(model, args.data, tenantId, false);
    } else if (!reads.has(operation) && !deletes.has(operation)) deny();
  }
  const fields = referenceFields.get(model);
  const targets: { type: string; id: string }[] = [];
  if (fields) {
    const [kind, key] = fields;
    if (operation === 'upsert' || updates.has(operation)) {
      const change = row(args.update ?? args.data);
      if (kind in change || key in change) inserts.push(change);
    }
    for (const data of inserts) {
      const type = data[kind];
      const id = data[key];
      if (kind === 'sourceType' && type === 'MANUAL' && id == null) continue;
      if (typeof type !== 'string' || typeof id !== 'string') deny();
      targets.push({ type, id });
    }
  }
  return { args, targets, write: !reads.has(operation) };
}
