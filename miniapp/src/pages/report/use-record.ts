import type { Receipt } from '@/api/report';
import { computed, ref, shallowRef, watch } from 'vue';
import { onLoad, onShow, onHide, onUnload } from '@dcloudio/uni-app';
import { useUserStore } from '@/stores';
import { validId } from '@/api/auth';
import { RequestError } from '@/types/api';
import { message, denied } from './model';

export type UnloadedResult = 'committed' | 'uncertain' | 'interrupted' | 'forbidden';

export function useRecord<T extends { id: string }>(
  read: (id: string) => Promise<T>,
  receive: (record: T) => void | Promise<void>,
  leave: () => void,
  draft?: {
    active: () => boolean;
    revoke: (id: string, contextChanged: boolean) => void;
    forbidden?: () => void;
  },
) {
  const user = useUserStore();
  // 暂停只允许更新本地视图代次，不能换用另一份会话、授权或门店。
  function contextKey() {
    const p = user.profile;
    return JSON.stringify([
      user.draftScope,
      user.currentStoreId,
      user.partition,
      p?.sessionRef,
      p?.contextVersion,
      p?.tenantId,
      p?.userId,
      p?.membershipId,
      p?.currentRoleId,
      p?.grantId,
      p?.access,
      p?.platform ? p.platform.view : p?.permissions?.slice().sort(),
      p?.stores?.map((s) => s.storeId).sort(),
    ]);
  }
  const context = computed(contextKey);
  let original = context.value;
  let pendingExit: { exit: () => void; onUnloaded?: (result: UnloadedResult) => void } | undefined;
  let pending: { tenant: string; scope: string; context?: string } | undefined;
  let epoch = user.viewEpoch,
    invalid = false,
    operation = 0,
    unloaded = false;
  let cardPending: { onUncertain?: () => void } | undefined;
  const row = shallowRef<T>(),
    writing = ref(false),
    reading = ref(false),
    suspended = ref(!!user.paused),
    stale = ref(false),
    review = ref<'' | 'refresh' | 'check'>(''),
    busy = computed(() => writing.value || reading.value),
    error = ref('');
  let id = '',
    visible = false,
    interruptedRead = false,
    generation = 0;
  function hasMembership(tenant: string) {
    return user.profile?.tenantId === tenant && validId(user.profile.membershipId);
  }
  onLoad((query) => {
    // 微信提醒只定位原企业的记录。链接不能切换身份或替代详情接口的授权。
    if (!query || !validId(query.id)) return;
    if (query.tenant !== undefined) {
      if (!validId(query.tenant)) return;
      if (!user.profile) {
        // 冷启动只有 hydrate 暂存的会话。由 reloadProfile 复核原用户、任职及会话。
        if (!user.draftScope || user.tenantId !== query.tenant || user.switching) return;
        pending = { tenant: query.tenant, scope: user.draftScope };
      } else if (!hasMembership(query.tenant)) return;
    }
    id = query.id;
  });
  function sameContext() {
    return !pending && !invalid && user.isLoggedIn && !user.switching && original === context.value;
  }
  function canReload() {
    if (!pending) return sameContext();
    return (
      !invalid &&
      !user.switching &&
      user.draftScope === pending.scope &&
      user.tenantId === pending.tenant &&
      (!pending.context || pending.context === context.value)
    );
  }
  function current() {
    return visible && sameContext() && !suspended.value && !user.paused && epoch === user.viewEpoch;
  }
  function accept(data: T) {
    if (!current() || id !== data.id) return;
    stale.value = false;
    row.value = data;
    return receive(data);
  }
  function revoke() {
    pendingExit = undefined;
    generation++;
    operation++;
    cardPending = undefined;
    writing.value = false;
    suspended.value = false;
    reading.value = false;
    review.value = '';
    stale.value = false;
    leave();
    draft?.revoke(id, invalid);
    row.value = undefined;
    error.value = '记录不可用或权限已变更，请重新进入';
  }
  function rejectAccess(e: unknown) {
    const shouldExit = current() && e instanceof RequestError && e.statusCode === 403;
    revoke();
    if (shouldExit) draft?.forbidden?.();
  }
  async function run(task: (valid: () => boolean) => Promise<void>) {
    if (!current() || busy.value || stale.value || review.value) return;
    const request = ++operation;
    const valid = () => request === operation && sameContext() && !suspended.value && !user.paused;
    writing.value = true;
    error.value = '';
    try {
      await task(valid);
    } catch (e) {
      if (!valid()) return;
      if (denied(e)) rejectAccess(e);
      error.value = message(e);
    } finally {
      if (request === operation) writing.value = false;
    }
  }
  function retryAnalysis(
    request: (id: string) => Promise<T | Receipt>,
    started: (data: T) => void,
  ) {
    return run(async (valid) => {
      if (!row.value) return;
      let result: T | Receipt;
      try {
        result = await request(id);
      } catch (e) {
        if (denied(e) || (e instanceof RequestError && [400, 422, 429].includes(e.statusCode)))
          throw e;
        if (!valid() || !row.value) return;
        // 请求可能已经受理。回读前不能按旧的失败状态继续手动归类或补卡。
        stale.value = true;
        if (current()) await reload();
        return;
      }
      if (!valid() || !row.value) return;
      if ('receipt_only' in result) {
        leave();
        row.value = undefined;
        error.value = '已提交';
        return;
      }
      started(result);
      await accept(result);
    });
  }
  // 卡片写入结果不明时，先回读并核对，避免重复新增或按旧卡片派单。
  function writeCard<Result>(
    write: () => Promise<Result>,
    saved: () => void,
    outcome?: {
      shouldExit: (result: Result) => boolean;
      exit: () => void;
      onUncertain: () => void;
      onUnloaded?: (result: UnloadedResult) => void;
    },
  ) {
    return run(async (valid) => {
      cardPending = { onUncertain: outcome?.onUncertain };
      function canUseResult() {
        if (!unloaded || !outcome?.onUnloaded) return valid();
        // 卸载后计算属性可能已停止追踪。直接比对当前身份，暂停作废的结果只能提示核对。
        if (!sameContext() || contextKey() !== original) return false;
        if (user.paused || epoch !== user.viewEpoch) {
          outcome.onUnloaded('interrupted');
          return false;
        }
        return valid();
      }
      let result: Result;
      try {
        result = await write();
      } catch (e) {
        if (!canUseResult()) return;
        cardPending = undefined;
        if (unloaded && outcome?.onUnloaded && e instanceof RequestError && e.statusCode === 403) {
          outcome.onUnloaded('forbidden');
          return;
        }
        if (e instanceof RequestError && [400, 401, 403, 404, 409, 422, 429].includes(e.statusCode))
          throw e;
        if (!row.value) return;
        if (unloaded && outcome?.onUnloaded) {
          outcome.onUnloaded('uncertain');
          return;
        }
        outcome?.onUncertain();
        review.value = 'refresh';
        if (current()) await reload();
        return;
      }
      if (!canUseResult()) return;
      cardPending = undefined;
      if (unloaded && outcome?.onUnloaded) {
        outcome.onUnloaded('committed');
        return;
      }
      if (outcome?.shouldExit(result)) {
        // A committed write may have removed the viewer's last duty.
        // Clear the old actions even if the page is currently in the background.
        leave();
        row.value = undefined;
        error.value = '已提交';
        if (current()) outcome.exit();
        else pendingExit = outcome;
        return;
      }
      if (result && typeof result === 'object' && 'receipt_only' in result && result.receipt_only) {
        if (current()) {
          saved();
          leave();
          row.value = undefined;
          error.value = '已提交';
        }
        return;
      }
      saved();
      if (current()) await reload();
    });
  }
  function finishReview() {
    if (!current() || busy.value || review.value !== 'check') return false;
    review.value = '';
    return true;
  }
  function finishPendingExit() {
    if (!pendingExit || !current()) return false;
    const { exit } = pendingExit;
    pendingExit = undefined;
    error.value = '已提交';
    exit();
    return true;
  }
  async function reload() {
    if (!visible || !canReload() || !id) {
      error.value = '记录或身份无效，请重新进入';
      return;
    }
    if ((pending || suspended.value) && reading.value) return;
    const request = ++generation;
    try {
      reading.value = true;
      if (review.value) review.value = 'refresh';
      if (pending || suspended.value) {
        await user.reloadProfile();
        if (request !== generation || !visible || !canReload() || user.paused) return;
        if (pending) {
          if (!user.isLoggedIn || !hasMembership(pending.tenant)) {
            invalid = true;
            revoke();
            return;
          }
          original = context.value;
          pending = undefined;
        }
        epoch = user.viewEpoch;
        // 已确认提交，只需重验原身份。转出后可能已经没有详情读权。
        if (pendingExit) {
          suspended.value = false;
          if (finishPendingExit()) return;
        }
      }
      const data = await read(id);
      if (request !== generation || !visible || !sameContext() || user.paused) return;
      if (data.id !== id) throw new Error('记录不匹配，请重新读取');
      suspended.value = false;
      error.value = '';
      await accept(data);
      if (request === generation && current() && review.value) review.value = 'check';
    } catch (e) {
      if (request === generation && visible && canReload()) {
        if (denied(e)) rejectAccess(e);
        else if (suspended.value || (row.value && (review.value || draft?.active()))) {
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
  function retrySession() {
    if (suspended.value && visible && !busy.value) return reload();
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
    if (finishPendingExit()) return;
    if (!busy.value || interruptedRead || review.value === 'refresh') void reload();
    interruptedRead = false;
  });
  onHide(close);
  onUnload(() => {
    unloaded = true;
    close();
    if (sameContext() && !user.paused && epoch === user.viewEpoch)
      pendingExit?.onUnloaded?.('committed');
    pendingExit = undefined;
  });
  watch(
    () => [
      context.value,
      user.tenantId,
      user.viewEpoch,
      user.paused,
      user.switching,
      user.isLoggedIn,
    ],
    () => {
      if (invalid) return;
      // 首次填充档案允许更新视图，等待复验完成期间再次切换身份则作废。
      if (pending && user.isLoggedIn && !pending.context) pending.context = context.value;
      const changed = !pending && !user.paused && !suspended.value && epoch !== user.viewEpoch;
      if (!canReload() || changed) {
        invalid = true;
        revoke();
        error.value = '登录或权限已变更，请重新进入';
      } else if (user.paused && (!pending || !suspended.value)) {
        // 断网通知可能先于请求失败到达，作废在途回调之前先记下待核对状态。
        cardPending?.onUncertain?.();
        generation++;
        operation++;
        suspended.value = true;
        stale.value = true;
        if (review.value || cardPending) review.value = 'refresh';
        cardPending = undefined;
        reading.value = writing.value = false;
        leave();
        if (!draft) row.value = undefined;
        error.value = '服务暂时不可用，请重新核验后重试';
      }
    },
    { flush: 'sync' },
  );
  return {
    row,
    stale,
    suspended,
    retrySession,
    busy,
    error,
    run,
    reload,
    accept,
    current,
    showing: (recordId: string) => id === recordId && current(),
    revoke,
    retryAnalysis,
    writeCard,
    review,
    finishReview,
  };
}
