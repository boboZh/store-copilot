import { ref, shallowRef, watch } from 'vue';
import { onShow, onHide, onUnload, onReachBottom } from '@dcloudio/uni-app';
import { useUserStore } from '@/stores';
import { message, denied } from './model';
export function useList<T extends { id: string }>(
  fetch: (cursor?: string) => Promise<{ items: T[]; next_cursor: string | null }>,
) {
  const user = useUserStore(),
    scope = user.draftScope;
  const rows = shallowRef<T[]>([]),
    busy = ref(false),
    error = ref(''),
    next = ref<string | null>(null);
  const pauseMessage = '服务暂时不可用，请重新核验后重试';
  let revision = 0;
  let shown = false;
  function reset() {
    revision++;
    rows.value = [];
    next.value = null;
    busy.value = false;
  }
  async function load(more = false) {
    if (!shown) return;
    if (more && (!next.value || busy.value)) return;
    if (user.paused && busy.value) return;
    if (!more) reset();
    if (!user.isLoggedIn || user.draftScope !== scope) {
      error.value = '请重新进入';
      return;
    }
    const current = ++revision;
    busy.value = true;
    error.value = '';
    try {
      if (user.paused) {
        await user.reloadProfile();
        if (revision !== current || user.draftScope !== scope || !user.isLoggedIn) return;
        if (user.paused) {
          error.value = pauseMessage;
          return;
        }
      }
      const result = await fetch(next.value ?? undefined);
      if (revision !== current) return;
      rows.value = [...new Map([...rows.value, ...result.items].map((r) => [r.id, r])).values()];
      next.value = result.next_cursor;
    } catch (e) {
      if (revision === current) {
        if (denied(e)) reset();
        error.value = user.paused ? pauseMessage : message(e);
      }
    } finally {
      if (revision === current) busy.value = false;
    }
  }
  onShow(() => {
    shown = true;
    void load();
  });
  // 转场中原页面仍可见，只作废请求。返回从第一页重读，身份变化仍同步清空。
  onHide(() => {
    shown = false;
    revision++;
  });
  onUnload(() => {
    shown = false;
    reset();
  });
  onReachBottom(() => {
    void load(true);
  });
  watch(
    () => [user.draftScope, user.currentStoreId, user.viewEpoch],
    () => {
      // 限流和服务不可用也会使在途请求作废，旧请求的 catch 无法再展示原因。
      reset();
      error.value = user.paused ? pauseMessage : '登录或门店已变更，请刷新';
    },
    { flush: 'sync' },
  );
  return { user, rows, load, busy, error, next };
}
