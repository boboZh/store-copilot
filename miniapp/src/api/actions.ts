import { http } from '@/utils/request';
import type { ActionItemType } from '@/types/domain';
import type { Action, Photo } from './report';

export type ActionView = 'MINE' | 'ATTENTION' | 'FOLLOWING';
export interface ActionLog {
  id: string;
  created_at: string;
  operator_name_snapshot: string;
  log_type: 'PROGRESS' | 'SUBMIT_VERIFY' | 'APPROVE' | 'REJECT' | 'DEFER' | 'TRANSFER' | 'CLOSE';
  content_text: string;
  images: Photo[];
}
interface Page<T> {
  items: T[];
  next_cursor: string | null;
}
export function fetchActions(view: ActionView, type?: ActionItemType, cursor?: string, limit = 20) {
  return http.get<Page<Action>>(
    '/actions',
    {
      view,
      limit,
      ...(type ? { action_type: type } : {}),
      ...(cursor ? { cursor } : {}),
    },
    { silentError: true },
  );
}
export function fetchLogs(id: string, cursor?: string) {
  return http.get<Page<ActionLog>>('/actions/' + id + '/logs', cursor ? { cursor } : {}, {
    silentError: true,
  });
}
