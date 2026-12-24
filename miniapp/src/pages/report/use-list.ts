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
  let revision = 0;
  function reset() {
    revision++;
    rows.value = [];
    next.value = null;
    busy.value = false;
  }
  async function load(more = false) {
    if (more && (!next.value || busy.value)) return;
    if (!more) reset();
    if (!user.isLoggedIn || user.draftScope !== scope) {
      error.value = '请重新进入';
      return;
    }
    const current = ++revision;
    busy.value = true;
    error.value = '';
    try {
      const result = await fetch(next.value ?? undefined);
      if (revision !== current) return;
      rows.value = [...new Map([...rows.value, ...result.items].map((r) => [r.id, r])).values()];
      next.value = result.next_cursor;
    } catch (e) {
      if (revision === current) {
        if (denied(e)) reset();
        error.value = message(e);
      }
    } finally {
      if (revision === current) busy.value = false;
    }
  }
  onShow(() => {
    void load();
  });
  onHide(reset);
  onUnload(reset);
  onReachBottom(() => {
    void load(true);
  });
  watch(() => [user.draftScope, user.currentStoreId], reset);
  return { user, rows, load, busy, error, next };
}
