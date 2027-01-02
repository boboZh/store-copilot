import { report } from '@/api/report';
import { useUserStore } from '@/stores';
import { fetchLogs, type ActionLog } from '@/api/actions';
import { beijing } from '../report/model';
export async function readAction(id: string) {
  if (!useUserStore().can('action.read')) throw new Error('当前角色无权查看待办详情');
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

type ChangeLog = ActionLog & {
  meta?: {
    review_conclusion?: string;
    reason?: string | null;
    kind?: string;
    from?: { name: string };
    to?: { name: string };
    previousDeadlineAt?: string;
    deadlineAt?: string;
  };
};
export function logContent(log: ChangeLog) {
  if (log.log_type !== 'DEFER') return log.content_text;
  // 未填原因时服务端也会写入“延期”，优先使用独立的原因字段。
  const content = log.content_text.trim();
  const reason =
    log.meta?.reason === undefined ? (content === '延期' ? '' : content) : log.meta.reason?.trim();
  return reason ? '延期原因：' + reason : '';
}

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
