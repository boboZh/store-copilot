import { ForbiddenException } from '@nestjs/common';
import { ActionItem } from '@prisma/client';
import { z } from 'zod';
import { StoreAccessService } from '../permissions/store-access.service';

export async function supervisor(access: StoreAccessService) {
  const { bindings, supervised } = await access.current();
  const operator = bindings.find((b) => b.roleCode === 'SUPERVISOR');
  if (!operator || !supervised.size) throw new ForbiddenException('仅管辖督导可访问建议池');
  return { supervised, operator };
}

const sources = z.object({
  sources: z.array(z.object({ store_id: z.string().uuid() })).nonempty(),
});
type Suggestion = Pick<ActionItem, 'storeId' | 'sopSnapshot'>;

// A malformed snapshot must never fall back to the legacy single-store rule.
export function sourceStores(row: Suggestion) {
  if (row.sopSnapshot === null) return new Set([row.storeId]);
  const data = sources.safeParse(row.sopSnapshot);
  if (!data.success) throw new ForbiddenException('无法核对建议来源门店');
  return new Set([row.storeId, ...data.data.sources.map((source) => source.store_id)]);
}

export function covered(row: Suggestion, supervised: Set<string>) {
  return [...sourceStores(row)].every((id) => supervised.has(id));
}

export function requireCoverage(action: Suggestion, supervised: Set<string>) {
  if (action.sopSnapshot != null && !covered(action, supervised))
    throw new ForbiddenException('无建议全部来源门店的管辖权');
}
