import { Prisma } from '@prisma/client';
import type { Models, PrismaService } from '../../infra/prisma/prisma.service';
import type { ConfigService } from '@nestjs/config';
import { parseWire } from '../../infra/base-platform/wire';
import { z } from 'zod';
import { storeAppId, storeTemplates } from '../../config/wechat-templates';

const text = z.string().regex(/^\S+$/);
const template = z
  .object({
    client_id: text,
    app_id: text,
    environment: z.enum(['developer', 'trial', 'formal']),
    scene: z.enum(['FOOD_SAFETY_DISPATCH', 'VERIFY_PENDING', 'OVERDUE_ALERT']),
    template_id: z.string().regex(/^[A-Za-z0-9_-]+$/),
    fields: z
      .array(
        z.union([
          z
            .object({
              key: z.string().regex(/^thing[0-9]+$/),
              source: z.enum(['summary', 'store', 'task', 'notice', 'reason', 'tip']),
            })
            .strict(),
          z
            .object({ key: z.string().regex(/^phrase[0-9]+$/), source: z.literal('status') })
            .strict(),
          z
            .object({
              key: z.string().regex(/^(time|date)[0-9]+$/),
              source: z.enum(['deadline', 'submitted']),
            })
            .strict(),
        ]),
      )
      .min(1),
    version: text,
    approved: z.literal(true),
  })
  .strict()
  .refine(
    ({ fields, scene }) =>
      new Set(fields.map((f) => f.key)).size === fields.length &&
      new Set(fields.map((f) => f.source)).size === fields.length &&
      fields.every((f) => f.source !== 'submitted' || scene === 'VERIFY_PENDING'),
  )
  .refine(({ app_id, scene, template_id, fields }) => {
    const known = storeTemplates.find((item) => item.template_id === template_id);
    if (!known) {
      // Other registrations retain only the original generic sources.
      return fields.every((f) => ['summary', 'status', 'deadline', 'submitted'].includes(f.source));
    }
    return (
      app_id === storeAppId &&
      scene === known.scene &&
      fields.length === known.fields.length &&
      known.fields.every(({ key, source }) =>
        fields.some((f) => f.key === key && f.source === source),
      )
    );
  });
export type Template = z.infer<typeof template>;

export function enabledSince(config: ConfigService, now = new Date()) {
  if (config.get('WECHAT_SEND_ENABLED') !== true) return;
  const stamp = z
    .string()
    .datetime({ offset: true })
    .safeParse(config.get('WECHAT_SEND_ENABLED_AT'));
  if (!stamp.success) return;
  const since = new Date(stamp.data);
  if (since <= now) return since;
}

// A partial or ambiguous configuration must never lead to guessing a template.
export function templates(config: ConfigService, clientId: string): Template[] {
  if (!enabledSince(config) || config.get('IAM_MINI_CLIENT_ID') !== clientId) return [];
  let rows: unknown;
  try {
    rows = parseWire(config.get<string>('WECHAT_SUBSCRIPTION_TEMPLATES', '[]'));
  } catch {
    return [];
  }
  if (!Array.isArray(rows)) return [];
  const valid = rows.flatMap((row) => {
    const parsed = template.safeParse(row);
    if (!parsed.success) return [];
    const item = parsed.data;
    return item.client_id === clientId &&
      item.app_id === config.get('WECHAT_APP_ID') &&
      item.environment === config.get('WECHAT_ENV')
      ? [item]
      : [];
  });
  return valid.filter(
    (item) =>
      valid.filter((other) => item.scene === other.scene || item.template_id === other.template_id)
        .length === 1,
  );
}

export type EventOrigin = Pick<
  Prisma.NotificationLogCreateManyInput,
  | 'deliverySource'
  | 'sendStatus'
  | 'errorMsg'
  | 'clientId'
  | 'appId'
  | 'templateId'
  | 'templateVersion'
  | 'bindingId'
  | 'preferenceSequence'
>;

class ConsentSnapshotChanged extends Error {
  constructor(readonly conflict: Prisma.PrismaClientKnownRequestError) {
    super('订阅核对时意愿已变化');
  }
}

// Only a serialization failure at the preference write qualifies. By the time
// it reaches this boundary Prisma has rolled back the transaction. Start again
// with fresh locks and all original business, identity and revision checks.
// Never replay a commit failure, an ordinary business conflict or external I/O.
export async function withFreshConsent<T>(transaction: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await transaction();
    } catch (error) {
      if (!(error instanceof ConsentSnapshotChanged)) throw error;
      if (attempt > 0) throw error.conflict;
    }
  }
}

export function writeWithConsent<T>(
  db: PrismaService,
  work: (tx: Models) => Promise<T>,
  options: { isolationLevel: 'Serializable'; timeout?: number },
) {
  return withFreshConsent(() => db.$transaction(work, options));
}

// Capture the consent that already exists in the source transaction. A later grant
// cannot revive an event created without a matching preference.
export async function eventOrigins(
  tx: Models,
  config: ConfigService | undefined,
  scene: Template['scene'],
  memberships: string[],
): Promise<(membershipId: string) => EventOrigin> {
  if (!config) return () => ({ deliverySource: 'SIMULATION' });
  const item = templates(config, config.get<string>('IAM_MINI_CLIENT_ID', '')).find(
    (t) => t.scene === scene,
  );
  if (!item || !memberships.length) return () => ({ deliverySource: 'DISABLED' });
  const target = {
    scene,
    clientId: item.client_id,
    appId: item.app_id,
    templateId: item.template_id,
  };
  const rows = await tx.wechatSubscriptionPreference.findMany({
    where: {
      ...target,
      membershipId: { in: [...new Set(memberships)] },
      status: { in: ['ALLOWED', 'PENDING'] },
    },
  });
  const pending = rows.filter((row) => row.status === 'PENDING');
  if (pending.length) {
    // Pin just these versions until the events commit. The consent worker must
    // either see the inserted events or invalidate this transaction's old snapshot.
    try {
      const pinned = await tx.wechatSubscriptionPreference.updateMany({
        where: {
          ...target,
          status: 'PENDING',
          OR: pending.map(({ membershipId, sequence }) => ({
            membershipId,
            sequence,
          })),
        },
        data: { status: 'PENDING' },
      });
      if (pinned.count !== pending.length) throw new Error('订阅意愿已变化，请重新核对');
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034')
        throw new ConsentSnapshotChanged(error);
      throw error;
    }
  }
  const byMember = new Map(rows.map((row) => [row.membershipId, row]));
  return (membershipId: string) => {
    const preference = byMember.get(membershipId);
    if (!preference)
      return {
        deliverySource: 'DISABLED',
        sendStatus: 'SKIPPED' as const,
        errorMsg: 'NOT_SUBSCRIBED',
      };
    return {
      ...target,
      deliverySource: 'REAL',
      templateVersion: item.version,
      preferenceSequence: preference.sequence,
      bindingId: preference.bindingId,
    };
  };
}
