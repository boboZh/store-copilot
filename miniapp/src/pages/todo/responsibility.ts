import { http } from '@/utils/request';
import { RequestError } from '@/types/api';
import type { Action, Receipt } from '@/api/report';

export type Change =
  | {
      operation: 'transfer';
      body: { version: string; content_text: string; assignee_membership_id: string };
    }
  | {
      operation: 'defer';
      body: { deadline_at: string; reason?: string; review_conclusion?: string };
    };

export async function changeTask(id: string, change: Change, conflict: () => void) {
  try {
    return await http.post<Action | Receipt>(
      '/actions/' + id + '/' + change.operation,
      change.body,
      { silentError: true },
    );
  } catch (e) {
    if (e instanceof RequestError && e.statusCode === 409) {
      conflict();
      // Reuse the detail page's mandatory reread before a new confirmation.
      throw new Error('待办已变化');
    }
    throw e;
  }
}
