import { report } from '@/api/report';
import { fetchLogs } from '@/api/actions';
import { RequestError } from '@/types/api';
import { http } from '@/utils/request';

export type Decision =
  | {
      operation: 'submit-verify' | 'submit-prep' | 'complete';
      body: { content_text: string; image_urls: string[] };
    }
  | { operation: 'approve' | 'reject' | 'close'; body: { content_text: string } };

export async function readAction(id: string) {
  const [item, page] = await Promise.all([report.action(id), fetchLogs(id)]);
  const logs = [...page.items];
  let next = page.next_cursor;
  const fix = item.action_type === 'COMPLIANCE_FIX';
  if (fix || item.action_type === 'NEW_STORE_PREP') {
    // A long sequence of transfers or deferrals may put the latest evidence on a later page.
    while (next && !logs.some((log) => log.log_type === 'SUBMIT_VERIFY')) {
      const older = await fetchLogs(id, next);
      logs.push(...older.items);
      next = older.next_cursor;
    }
    const decision = logs.find((log) =>
      ['SUBMIT_VERIFY', 'APPROVE', 'REJECT'].includes(log.log_type),
    );
    if (
      (item.status === 'IN_PROGRESS_OR_VERIFY' && decision?.log_type !== 'SUBMIT_VERIFY') ||
      (item.status === 'TODO' && decision?.log_type === 'SUBMIT_VERIFY') ||
      item.is_rejected !== (fix && item.status === 'TODO' && decision?.log_type === 'REJECT')
    )
      throw new Error('待办状态与记录已变化，请重新读取');
  }
  // Loading older logs replaces the page object. Keep the task snapshot stable
  // so the transfer form resets only on a fresh detail read.
  const categoryId =
    'category_id' in item && typeof item.category_id === 'string' ? item.category_id : '';
  return { ...item, category_id: categoryId, task: item, logs, next };
}

export async function sendDecision(id: string, decision: Decision) {
  try {
    await http.post('/actions/' + id + '/' + decision.operation, decision.body, {
      silentError: true,
    });
  } catch (e) {
    // Use the same mandatory reread as a lost receipt before allowing another decision.
    if (e instanceof RequestError && e.statusCode === 409)
      throw new Error('待办状态已变化，请核对记录');
    throw e;
  }
}
