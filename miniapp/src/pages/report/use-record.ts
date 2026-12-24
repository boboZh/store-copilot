import { computed, ref, shallowRef, watch } from 'vue';
import { onLoad, onShow, onHide, onUnload } from '@dcloudio/uni-app';
import { useUserStore } from '@/stores';
import { validId } from '@/api/auth';
import { RequestError } from '@/types/api';
import { message, denied } from './model';

export function useRecord<T extends { id: string }>(
  read: (id: string) => Promise<T>,
  receive: (record: T) => void | Promise<void>,
  leave: () => void,
  draft?: { active: () => boolean; revoke: (id: string) => void },
) {
  const user = useUserStore(),
    scope = user.draftScope;
  const row = shallowRef<T>(),
    writing = ref(false),
    reading = ref(false),
    stale = ref(false),
    review = ref<'' | 'refresh' | 'check'>(''),
    busy = computed(() => writing.value || reading.value),
    error = ref('');
  let id = '',
    visible = false,
    interruptedRead = false,
    generation = 0;
  onLoad((query) => {
    if (validId(query?.id)) id = query.id;
  });
  function current() {
    return visible && user.isLoggedIn && scope === user.draftScope;
  }
  function accept(data: T) {
    if (!current() || id !== data.id) return;
    stale.value = false;
    row.value = data;
    return receive(data);
  }
  function revoke() {
    generation++;
    reading.value = false;
    review.value = '';
    stale.value = false;
    leave();
    draft?.revoke(id);
    row.value = undefined;
    error.value = '记录不可用或权限已变更，请重新进入';
  }
  async function run(task: () => Promise<void>) {
    if (!current() || busy.value || stale.value || review.value) return;
    writing.value = true;
    error.value = '';
    try {
      await task();
    } catch (e) {
      if (scope !== user.draftScope) return;
      if (denied(e)) revoke();
      error.value = message(e);
    } finally {
      writing.value = false;
    }
  }
  function retryAnalysis(request: (id: string) => Promise<T>, started: (data: T) => void) {
    return run(async () => {
      if (!row.value) return;
      let result: T;
      try {
        result = await request(id);
      } catch (e) {
        if (denied(e) || (e instanceof RequestError && [400, 422, 429].includes(e.statusCode)))
          throw e;
        if (scope !== user.draftScope || !row.value) return;
        // 请求可能已经受理。回读前不能按旧的失败状态继续手动归类或补卡。
        stale.value = true;
        if (current()) await reload();
        return;
      }
      if (scope !== user.draftScope || !row.value) return;
      started(result);
      await accept(result);
    });
  }
  // 卡片写入结果不明时，先回读并核对，避免重复新增或按旧卡片派单。
  function writeCard(write: () => Promise<unknown>, saved: () => void) {
    return run(async () => {
      try {
        await write();
      } catch (e) {
        if (e instanceof RequestError && [400, 401, 403, 404, 409, 422, 429].includes(e.statusCode))
          throw e;
        if (scope !== user.draftScope || !row.value) return;
        review.value = 'refresh';
        if (current()) await reload();
        return;
      }
      if (scope !== user.draftScope) return;
      saved();
      if (current()) await reload();
    });
  }
  function finishReview() {
    if (!current() || busy.value || review.value !== 'check') return false;
    review.value = '';
    return true;
  }
  async function reload() {
    const request = ++generation;
    if (!current() || !id) {
      error.value = '记录或身份无效，请重新进入';
      return;
    }
    try {
      reading.value = true;
      if (review.value) review.value = 'refresh';
      const data = await read(id);
      if (request === generation && current() && data.id === id) {
        error.value = '';
        await accept(data);
        if (request === generation && current() && review.value) review.value = 'check';
      }
    } catch (e) {
      if (request === generation && current()) {
        if (denied(e)) revoke();
        else if (row.value && (review.value || draft?.active())) {
          // 回到前台读取失败时保留表单实例。回读成功前，旧卡片只能查看。
          stale.value = true;
        } else {
          row.value = undefined;
          leave();
        }
        error.value = message(e);
      }
    } finally {
      if (request === generation) reading.value = false;
    }
  }
  function close() {
    visible = false;
    if (draft?.active()) stale.value = true;
    if (review.value) review.value = 'refresh';
    if (reading.value) interruptedRead = true;
    reading.value = false;
    generation++;
    leave();
  }
  onShow(() => {
    visible = true;
    if (!busy.value || interruptedRead || review.value === 'refresh') void reload();
    interruptedRead = false;
  });
  onHide(close);
  onUnload(close);
  watch(
    () => user.draftScope,
    () => {
      close();
      review.value = '';
      stale.value = false;
      draft?.revoke(id);
      row.value = undefined;
      error.value = '登录已变更，请重新进入';
    },
  );
  return {
    row,
    stale,
    busy,
    error,
    run,
    reload,
    accept,
    current,
    revoke,
    retryAnalysis,
    writeCard,
    review,
    finishReview,
  };
}
