import { ref, watch, onUnmounted } from 'vue';
import { onHide, onShow, onUnload } from '@dcloudio/uni-app';
import type { Action } from '@/api/report';
import { beijing } from '../report/model';

const badges = {
  TODO: { label: '待处理', tone: 'neutral', icon: 'clipboard-list' },
  DONE: { label: '已完成', tone: 'success', icon: 'circle-check' },
  CLOSED: { label: '已关闭', tone: 'neutral', icon: 'x' },
} as const;

export function taskBadge(row: Action) {
  if (row.status === 'IN_PROGRESS_OR_VERIFY') {
    if (row.action_type === 'NEW_STORE_PREP')
      return { label: '待复核', tone: 'warning', icon: 'clipboard-check' } as const;
    if (row.action_type === 'COMPLIANCE_FIX')
      return { label: '待验收', tone: 'warning', icon: 'clipboard-check' } as const;
    return { label: '处理中', tone: 'info', icon: 'info' } as const;
  }
  return badges[row.status];
}

export function statusText(row: Action) {
  return taskBadge(row).label;
}

function shanghaiDay(time: number) {
  return Math.floor((time + 8 * 3600000) / 86400000);
}

export function reviewDue(row: Action, now: number) {
  return (
    row.action_type === 'ACTION_PLAN' &&
    !!row.deadline_at &&
    shanghaiDay(now) >= shanghaiDay(Date.parse(row.deadline_at))
  );
}

export function due(row: Action, now: number) {
  if (!row.deadline_at) return { text: '无截止时间', overdue: false };
  const date = beijing(row.deadline_at);
  const label = row.action_type === 'ACTION_PLAN' ? '复盘' : '截止';
  const stamp = date + ' ' + label;
  if (row.status === 'DONE' || row.status === 'CLOSED') return { text: stamp, overdue: false };
  const deadline = Date.parse(row.deadline_at);
  if (row.is_overdue || now > deadline) return { text: '已超期 · ' + stamp, overdue: true };
  const days = shanghaiDay(deadline) - shanghaiDay(now);
  return {
    text: days === 0 ? '今天 ' + date.slice(11) + ' ' + label : '剩 ' + days + ' 天 · ' + stamp,
    overdue: false,
  };
}

// Only re-render when a visible deadline passes or the business day changes.
export function useClock(
  rows: () => Action[],
  home?: { active: () => boolean; refresh: () => void },
) {
  const now = ref(Date.now());
  let timer: ReturnType<typeof setInterval> | undefined;
  function stop() {
    clearInterval(timer);
  }
  function start() {
    stop();
    now.value = Date.now();
    timer = setInterval(() => {
      const current = Date.now();
      if (shanghaiDay(now.value) !== shanghaiDay(current)) {
        now.value = current;
        home?.refresh();
      } else if (
        rows().some((item) => {
          if (!item.deadline_at || item.is_overdue) return false;
          const deadline = Date.parse(item.deadline_at);
          return deadline >= now.value && deadline < current;
        })
      )
        now.value = current;
    }, 1000);
  }
  if (home) {
    watch(home.active, (active) => (active ? start() : stop()), { immediate: true });
    onUnmounted(stop);
  } else {
    onShow(start);
    onHide(stop);
    onUnload(stop);
  }
  return now;
}
