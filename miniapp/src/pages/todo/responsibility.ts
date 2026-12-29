import { http } from '@/utils/request';
import { RequestError } from '@/types/api';
import type { Action, Receipt } from '@/api/report';
import { reactive, ref } from 'vue';
import { useUserStore } from '@/stores';

// 系统返回可能早于转派响应。只通知当前列表重新读取，不缓存任务或人员信息。
export const transferRevision = ref(0);
const pending = reactive(new Set<string>());

function transferKey(id: string) {
  const user = useUserStore();
  return JSON.stringify([
    user.draftScope,
    user.partition,
    user.profile?.membershipId,
    user.profile?.contextVersion,
    user.viewEpoch,
    id,
  ]);
}
export function isTransferring(id: string) {
  return pending.has(transferKey(id));
}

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
  const key = change.operation === 'transfer' ? transferKey(id) : undefined;
  if (key) pending.add(key);
  try {
    const result = await http.post<Action | Receipt>(
      '/actions/' + id + '/' + change.operation,
      change.body,
      { silentError: true },
    );
    if (change.operation === 'transfer') {
      // Only a matching detail or a committed receipt confirms this write.
      const confirmed =
        'receipt_only' in result
          ? result.receipt_only === true &&
            result.committed === true &&
            Array.isArray(result.ids) &&
            result.ids.length === 1 &&
            result.ids[0] === id
          : result.id === id && !!result.reviewer_membership_id;
      if (!confirmed) throw new Error('转派结果待核对');
    }
    if (key && key === transferKey(id)) {
      const user = useUserStore();
      if (user.isLoggedIn && !user.paused && !user.switching) {
        transferRevision.value++;
        uni.$emit('task:transferred', id);
      }
    }
    return result;
  } catch (e) {
    if (e instanceof RequestError && e.statusCode === 409) {
      conflict();
      // Reuse the detail page's mandatory reread before a new confirmation.
      throw new Error('待办已变化');
    }
    throw e;
  } finally {
    if (key) pending.delete(key);
  }
}
