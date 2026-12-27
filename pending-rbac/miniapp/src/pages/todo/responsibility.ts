import { http } from '@/utils/request';
import { RequestError } from '@/types/api';
import { beijing } from '../report/model';
import type { ActionLog } from '@/api/actions';

export type Change =
  | {
      operation: 'transfer';
      body: { version: string; content_text: string; assignee_user_id: string };
    }
  | {
      operation: 'defer';
      body: { deadline_at: string; reason?: string; review_conclusion?: string };
    };

export async function changeTask(id: string, change: Change, conflict: () => void) {
  try {
    await http.post('/actions/' + id + '/' + change.operation, change.body, { silentError: true });
  } catch (e) {
    if (e instanceof RequestError && e.statusCode === 409) {
      conflict();
      // Reuse the detail page's mandatory reread before a new confirmation.
      throw new Error('待办已变化');
    }
    throw e;
  }
}

type ChangeLog = ActionLog & {
  meta?: {
    review_conclusion?: string;
    kind?: string;
    from?: { name: string };
    to?: { name: string };
    previousDeadlineAt?: string;
    deadlineAt?: string;
  };
};
export function changeSummary(log: ChangeLog) {
  const meta = log.meta;
  if (log.log_type === 'TRANSFER' && meta?.from?.name && meta.to?.name)
    return (
      (meta.kind === 'REVIEWER' ? '复核人' : '执行人') +
      ' · ' +
      meta.from.name +
      ' → ' +
      meta.to.name
    );
  if (log.log_type === 'DEFER' && meta?.deadlineAt)
    return (
      (beijing(meta.previousDeadlineAt) || '未设置') +
      ' → ' +
      beijing(meta.deadlineAt) +
      (meta.review_conclusion ? ' · 复盘结论：' + meta.review_conclusion : '')
    );
  return '';
}
