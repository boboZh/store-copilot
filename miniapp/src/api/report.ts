import { submitSuggestion, type SopFields } from './sop';
import { http } from '@/utils/request';
import type { ActionItemType, ActionItemStatus, InspectMode, RiskLevel } from '@/types/domain';

export interface Person {
  user_id: string;
  name: string;
}
export interface People {
  assignees: Person[];
  targets: Person[];
  default_assignee_user_id: string | null;
}
export interface Category {
  id: string;
  code: string;
  name: string;
  items: { id: string; name: string }[];
}
export interface Photo {
  object_key: string;
  signed_url: string;
  expires_at: string;
}
export interface Classification {
  category_id: string;
  tag_item_ids: string[];
  free_keywords: string[];
  risk_level: RiskLevel;
  summary: string;
}
export interface CardInput extends Classification {
  generate_action: boolean;
  suggested_action_type: ActionItemType | null;
  assignee_user_id: string | null;
  target_user_ids: string[];
  deadline_at: string | null;
  evidence_image_urls: string[];
}
export interface InspectionCard extends CardInput {
  tag_items: { id: string; name: string }[];
  target_people: Person[];
  id: string;
  card_status: 'PENDING_CONFIRM' | 'DISCARDED' | 'CONFIRMED';
  action_item_id: string | null;
  assignee_name_snapshot: string | null;
}
export interface MemoCard extends Classification, SopFields {
  tag_items: { id: string; name: string }[];
  id: string;
  routing_target: string;
  action_item_id: string | null;
  is_pinned: boolean;
  canAck: boolean;
  canConvertToAction: boolean;
  handover_acked_at: string | null;
}
interface RecordBase {
  id: string;
  store_id: string;
  created_at: string;
}
export interface Memo extends RecordBase {
  ai_batch_started_at: string;
  ai_status: 'PENDING' | 'SUCCESS' | 'MANUAL' | 'FAILED';
  creator_name_snapshot: string;
  content_text?: string;
  images?: Photo[];
  cards: MemoCard[];
}
export interface Inspection extends RecordBase {
  ai_batch_started_at: string;
  ai_status: 'PROCESSING' | 'FAILED' | 'PENDING_CONFIRM' | 'CONFIRMED';
  supervisor_name_snapshot: string;
  raw_text: string;
  images: Photo[];
  inspect_mode: InspectMode | null;
  cards: InspectionCard[];
}
interface ActionOptions {
  assignees: Person[];
  default_assignee_user_id: string;
  default_deadline_at: string;
}
interface ActionInput {
  title: string;
  description: string;
  assignee_user_id: string;
  deadline_at: string;
  evidence_image_urls: string[];
}
export interface Action extends RecordBase, SopFields {
  assignee_user_id: string;
  reviewer_user_id: string;
  action_type: ActionItemType;
  risk_level: RiskLevel;
  is_overdue: boolean;
  readonly is_rejected: boolean;
  free_keywords: string[];
  creator_name_snapshot: string;
  original_deadline_at: string | null;
  defer_count: number;
  tag_items: { id: string; name: string }[];
  title: string;
  description: string;
  assignee_name_snapshot: string;
  reviewer_name_snapshot: string;
  deadline_at: string | null;
  status: ActionItemStatus;
  images: Photo[];
}
interface Page<T> {
  items: T[];
  next_cursor: string | null;
}
export interface Summary {
  count: number;
  latest_id: string | null;
}

function get<T>(url: string, query?: Record<string, unknown>) {
  return http.get<T>(url, query, { silentError: true });
}
function post<T>(url: string, data: unknown = {}) {
  return http.post<T>(url, data, { silentError: true });
}

export const report = {
  submitSuggestion,
  tags: (workstream: 'A' | 'B') => get<Category[]>('/report/tags', { workstream }),
  receivers: (store: string) => get<Person[]>('/stores/' + store + '/handover-options'),
  memos: (store_id: string, category_id?: string, cursor?: string) =>
    get<Page<Memo>>('/memos', {
      store_id,
      ...(category_id ? { category_id } : {}),
      ...(cursor ? { cursor } : {}),
    }),
  memo: (id: string) => get<Memo>('/memos/' + id),
  retryMemo: (id: string) => post<Memo>('/memos/' + id + '/retry'),
  classify: (id: string, data: Classification) => post<MemoCard>('/memos/' + id + '/cards', data),
  ack: (id: string) => post('/memo-cards/' + id + '/ack'),
  options: (id: string) => get<ActionOptions>('/memo-cards/' + id + '/action-options'),
  convert: (id: string, data: ActionInput) => post<Action>('/memo-cards/' + id + '/actions', data),
  action: (id: string) => get<Action>('/actions/' + id),
  inspections: (ai_status?: Inspection['ai_status'], cursor?: string) =>
    get<Page<Inspection>>('/inspections', {
      ...(ai_status ? { ai_status } : {}),
      ...(cursor ? { cursor } : {}),
    }),
  summary: () => get<Summary>('/inspections/pending-confirm-summary'),
  inspection: (id: string) => get<Inspection>('/inspections/' + id),
  people: (id: string) => get<People>('/inspections/' + id + '/people'),
  retryInspection: (id: string) => post<Inspection>('/inspections/' + id + '/retry'),
  add: (id: string, data: CardInput) => post<InspectionCard>('/inspections/' + id + '/cards', data),
  // 微信 request 不支持 PATCH，使用契约 0.1.13 的同路径兼容方法。
  edit: (id: string, cardId: string, data: CardInput | { card_status: 'DISCARDED' }) =>
    post<InspectionCard>('/inspections/' + id + '/cards/' + cardId, data),
  confirm: (id: string) =>
    post<{ inspection_id: string; action_ids: string[] }>('/inspections/' + id + '/confirm'),
};
