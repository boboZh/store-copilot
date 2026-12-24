import type {
  CardInput,
  Category,
  Classification,
  Inspection,
  InspectionCard,
  Memo,
  Person,
} from '@/api/report';
import type { ActionItemType, RiskLevel } from '@/types/domain';
import { RequestError } from '@/types/api';

export const riskNames: Record<RiskLevel, string> = {
  FOOD_SAFETY_REDLINE: '食安红线',
  NORMAL_ISSUE: '一般问题',
  NEUTRAL: '中性记录',
  POSITIVE: '正向表扬',
};
export const actionNames: Record<ActionItemType, string> = {
  COMPLIANCE_FIX: '合规整改',
  ACTION_PLAN: '经营行动计划',
  SOP_SUGGESTION: 'SOP 建议',
  NEW_STORE_PREP: '新店筹备',
};
export const states: Record<Inspection['ai_status'] | Memo['ai_status'], string> = {
  PENDING: '归类中',
  SUCCESS: '已归类',
  MANUAL: '手动归类',
  PROCESSING: '拆卡中',
  PENDING_CONFIRM: '待确认',
  FAILED: '解析失败',
  CONFIRMED: '已确认',
};
export function message(error: unknown) {
  return error instanceof Error ? error.message : '请求失败，请重试';
}
export function denied(error: unknown) {
  return error instanceof RequestError && [401, 403, 404].includes(error.statusCode);
}
export function beijing(iso?: string | null) {
  if (!iso) return '';
  return new Date(Date.parse(iso) + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' ');
}
export function afterDays(days: number) {
  return (
    beijing(new Date(Date.now() + days * 86400000).toISOString()).slice(0, 10) + 'T23:59:59+08:00'
  );
}
export function toggle(selected: string[], key: string) {
  return selected.includes(key) ? selected.filter((id) => id !== key) : [...selected, key];
}
export function person(list: Person[], id: string | null) {
  return list.find((p) => p.user_id === id)?.name;
}
export function classification(card: Classification): Classification {
  return {
    category_id: card.category_id,
    tag_item_ids: [...card.tag_item_ids],
    risk_level: card.risk_level,
    summary: card.summary,
    free_keywords: [...card.free_keywords],
  };
}
export function draft(card?: InspectionCard, originals: string[] = []): CardInput {
  const basic = card
    ? classification(card)
    : {
        category_id: '',
        tag_item_ids: [],
        risk_level: 'NEUTRAL' as const,
        summary: '',
        free_keywords: [],
      };
  // 服务端已对 AI 单卡预选。空数组也可能是用户主动取消，编辑时保留原值。
  return {
    ...basic,
    generate_action: card?.generate_action ?? false,
    suggested_action_type: card?.suggested_action_type ?? null,
    assignee_user_id: card?.assignee_user_id ?? null,
    deadline_at: card?.deadline_at ?? null,
    target_user_ids: [...(card?.target_user_ids ?? [])],
    evidence_image_urls: [...(card?.evidence_image_urls ?? originals)],
  };
}
export function needsDate(card: CardInput) {
  return card.generate_action && card.suggested_action_type === 'ACTION_PLAN' && !card.deadline_at;
}
export function tagLine(
  tags: Category[],
  card: Classification & { tag_items?: Category['items'] },
) {
  const group = tags.find((c) => c.id === card.category_id);
  return [
    group?.name ?? '分类暂不可用',
    ...card.tag_item_ids.map(
      (id) =>
        card.tag_items?.find((t) => t.id === id)?.name ??
        group?.items.find((t) => t.id === id)?.name ??
        id,
    ),
    ...card.free_keywords,
  ].join(' · ');
}
export function batchStart(record: Inspection | Memo, fallback: number) {
  const started = Date.parse(record.ai_batch_started_at ?? '');
  return Number.isFinite(started) ? started : fallback;
}
export function detailUrl(stream: 'A' | 'B', id: string) {
  return (stream === 'A' ? '/pages/memos/detail' : '/pages/inspections/detail') + '?id=' + id;
}
