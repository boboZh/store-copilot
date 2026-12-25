import { http } from '@/utils/request';
import { validId } from './auth';

export interface Notice {
  id: string;
  created_at: string;
  title: string;
  scene: string;
  is_read: boolean;
  biz_type: 'ACTION_ITEM' | 'MEMO_CARD' | 'INSPECTION_CARD';
  biz_id: string;
  memo_id: string | null;
}
interface Inbox {
  items: Notice[];
  next_cursor: string | null;
  unread_count: number;
}

export function fetchNotices(cursor?: string, limit = 20) {
  return http.get<Inbox>(
    '/notifications',
    { limit, ...(cursor ? { cursor } : {}) },
    { silentError: true },
  );
}
export async function markRead(id: string) {
  const receipt = await http.post<{ id: string }>(
    '/notifications/' + id + '/read',
    {},
    { silentError: true },
  );
  if (receipt.id !== id) throw new Error('已读状态待核对');
}
export function destination(row: Notice) {
  if (row.biz_type === 'ACTION_ITEM' && validId(row.biz_id))
    return '/pages/todo/detail?id=' + row.biz_id;
  if (row.biz_type === 'MEMO_CARD' && validId(row.memo_id))
    return '/pages/memos/detail?id=' + row.memo_id;
  throw new Error('消息关联内容不可用');
}
