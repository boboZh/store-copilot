import { http } from '@/utils/request';
import { RequestError } from '@/types/api';
import type { Action, Receipt } from './report';

export interface SopFields {
  readonly canPromoteToSop: boolean;
  readonly hitHighFrequency: boolean;
  readonly promotedSopId: string | null;
}
export interface Alert {
  tag_item_id: string;
  tag_name: string;
  hit_count: number;
  store_count: number;
  version: string;
}
export type Promotion = { title: string; description: string } & (
  { biz_type: 'MEMO_CARD' | 'ACTION_ITEM'; biz_id: string } | Pick<Alert, 'tag_item_id' | 'version'>
);
export type ConfirmedPromotion = Promotion & { confirmation_id: string };
type Page<T> = { items: T[]; next_cursor: string | null };
const silent = { silentError: true };
export function fetchAlerts(
  filters: { cursor?: string; limit?: number; category_id?: string; tag_item_id?: string } = {},
) {
  return http.get<Page<Alert>>('/sop/high-frequency-alerts', filters, silent);
}
export async function submitSuggestion(input: ConfirmedPromotion) {
  try {
    return await http.post<Action | Receipt>('/sop/promote', input, silent);
  } catch (e) {
    // The existing detail writer rereads after uncertain results. Conflicts need that same check.
    if (e instanceof RequestError && e.statusCode === 409)
      throw new Error('来源已变化，请重新核对');
    throw e;
  }
}

export type ReviewResult = 'DONE' | 'CLOSED';
export type PoolStatus = 'PENDING' | ReviewResult;
export interface Suggestion {
  id: string;
  title: string;
  description: string;
  status: 'TODO' | 'IN_PROGRESS_OR_VERIFY' | ReviewResult;
  tags: string[];
  creator_name_snapshot: string;
  created_at: string;
  can_review: boolean;
  store_count: number | null;
  hit_count: number | null;
  reviewed_by: string | null;
  review_text: string | null;
  reviewed_at: string | null;
}
export type ExportFormat = 'TEXT' | 'XLSX' | 'PDF';
export function fetchSuggestions(status: PoolStatus, cursor?: string) {
  return http.get<Page<Suggestion>>(
    '/sop/suggestions',
    { status, ...(cursor ? { cursor } : {}) },
    silent,
  );
}
export function submitReview(id: string, status: ReviewResult, content_text: string) {
  return http.post<Suggestion | Receipt>(
    '/sop/' + id + '/review',
    { status, content_text },
    silent,
  );
}
export function exportSuggestions(format: ExportFormat, action_ids: string[]) {
  return http.post<{ text: string } | { download_url: string; expires_at: string }>(
    '/sop/export',
    { format, action_ids },
    silent,
  );
}
