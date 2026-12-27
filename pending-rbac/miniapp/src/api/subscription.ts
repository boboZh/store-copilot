import type { UserRole } from '@/types/domain';

function templates(role?: UserRole) {
  if (role !== 'SUPERVISOR' && role !== 'MANAGER') return [];
  const task =
    role === 'MANAGER'
      ? import.meta.env.VITE_WECHAT_FOOD_TEMPLATE
      : import.meta.env.VITE_WECHAT_VERIFY_TEMPLATE;
  const ids = [task, import.meta.env.VITE_WECHAT_OVERDUE_TEMPLATE]
    .map((id) => id?.trim())
    .filter(Boolean);
  return [...new Set<string>(ids)];
}
export function canSubscribe(role?: UserRole) {
  return typeof uni.requestSubscribeMessage === 'function' && templates(role).length > 0;
}

let asking = false;
// Invoke synchronously in the original tap. Submission never waits for consent.
export function requestReminders(role: UserRole) {
  if (asking || !canSubscribe(role)) return;
  asking = true;
  try {
    uni.requestSubscribeMessage({
      tmplIds: templates(role),
      complete: () => {
        asking = false;
      },
    });
  } catch {
    asking = false;
  }
}
