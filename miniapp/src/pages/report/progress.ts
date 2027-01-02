import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import { useAppStore, useUserStore } from '@/stores';

import { report, type Inspection, type Memo } from '@/api/report';
import { batchStart, denied } from './model';

type Result = Inspection | Memo;
type Listener = (row: Result | null | 'denied') => void;
type Track = {
  stream: 'A' | 'B';
  acceptedAt: number;
  until: number;
  delay: number;
  timer?: ReturnType<typeof setTimeout>;
  deadline?: ReturnType<typeof setTimeout>;
};
type Notice = { id: string; state: 'PROCESSING' | 'PENDING_CONFIRM' | 'FAILED' | 'LATER' };
export const useProgress = defineStore('reportProgress', () => {
  const app = useAppStore(),
    user = useUserStore();
  const tracks = new Map<string, Track>();
  const listeners = new Map<string, Listener>();
  const notices = ref<Notice[]>([]);
  const count = ref<number>();
  const canInspect = computed(
    () =>
      user.isLoggedIn &&
      (!!user.currentStoreId || user.profile?.access === 'READY') &&
      (user.can('inspection.read') || user.can('inspection.received.read')),
  );
  const foreground = ref(true);
  const online = computed(() => foreground.value && app.isConnected && user.isLoggedIn);
  let summaryRequest = 0;
  async function refresh() {
    const request = ++summaryRequest;
    if (!canInspect.value || !online.value) {
      count.value = undefined;
      return;
    }
    try {
      const result = await report.summary();
      if (request === summaryRequest) count.value = result.count;
    } catch {
      if (request === summaryRequest) count.value = undefined;
    }
  }
  function forget(id: string) {
    notices.value = notices.value.filter((n) => n.id !== id);
  }
  function stop(id: string) {
    const track = tracks.get(id);
    if (track) {
      clearTimeout(track.timer);
      clearTimeout(track.deadline);
      tracks.delete(id);
    }
  }
  function finish(id: string, state?: Notice['state']) {
    stop(id);
    const notice = notices.value.find((n) => n.id === id);
    if (!state) forget(id);
    else if (notice) notice.state = state;
    if (notice) void refresh();
  }
  function expire(id: string) {
    finish(id, 'LATER');
    const notice = notices.value.find((n) => n.id === id);
    // 等待已结束。短暂提示后撤下横条，不影响同一条记录后续的手动重试。
    if (notice)
      setTimeout(() => {
        if (notices.value.includes(notice) && notice.state === 'LATER') forget(id);
      }, 6000);
    listeners.get(id)?.(null);
  }
  function readable(stream: Track['stream']) {
    return stream === 'B' ? canInspect.value : user.can('memo.own.read');
  }
  function schedule(id: string, track: Track) {
    if (!readable(track.stream)) {
      finish(id);
      return;
    }
    if (Date.now() >= track.until) {
      expire(id);
      return;
    }
    if (!online.value || track.timer || (track.stream === 'A' && !listeners.has(id))) return;
    // 请求串行，切页复用同一个计时器，前后台切换不延长本批截止时间。
    track.timer = setTimeout(async () => {
      if (tracks.get(id) !== track) return;
      if (Date.now() >= track.until) {
        expire(id);
        return;
      }
      try {
        if (!readable(track.stream)) {
          finish(id);
          return;
        }
        if (!online.value || (track.stream === 'A' && !listeners.has(id))) return;
        const row = track.stream === 'A' ? await report.memo(id) : await report.inspection(id);
        if (tracks.get(id) !== track) return;
        if (row.ai_status === 'PENDING' || row.ai_status === 'PROCESSING') {
          // 其他设备可能已经重试。批次变化时替换旧定时器，原批响应不再生效。
          const started = batchStart(row, track.acceptedAt);
          if (started !== track.acceptedAt) begin(id, track.stream, started);
        } else {
          finish(
            id,
            row.ai_status === 'PENDING_CONFIRM' || row.ai_status === 'FAILED'
              ? row.ai_status
              : undefined,
          );
          listeners.get(id)?.(row);
        }
      } catch (error) {
        if (tracks.get(id) === track && denied(error)) {
          finish(id);
          listeners.get(id)?.('denied');
        }
      } finally {
        track.timer = undefined;
        track.delay = Math.min(3000, track.delay + 500);
        if (tracks.get(id) === track) schedule(id, track);
      }
    }, track.delay);
  }
  function begin(id: string, stream: Track['stream'], acceptedAt: number) {
    stop(id);
    forget(id);
    if (!readable(stream)) return;
    if (stream === 'B') notices.value.unshift({ id, state: 'PROCESSING' });
    const track: Track = {
      stream,
      acceptedAt,
      until: Math.min(acceptedAt, Date.now()) + 60000,
      delay: 1500,
    };
    tracks.set(id, track);
    track.deadline = setTimeout(
      () => {
        if (tracks.get(id) === track) expire(id);
      },
      Math.max(0, track.until - Date.now()),
    );
    schedule(id, track);
  }
  function observe(row: Result, listener: Listener) {
    const id = row.id;
    listeners.set(id, listener);
    if (row.ai_status === 'PENDING' || row.ai_status === 'PROCESSING') {
      const track = tracks.get(id);
      const started = batchStart(row, track?.acceptedAt ?? Date.parse(row.created_at));
      if (!track || started !== track.acceptedAt) begin(id, 'raw_text' in row ? 'B' : 'A', started);
      else schedule(id, track);
    } else finish(id);
    return () => {
      if (listeners.get(id) === listener) listeners.delete(id);
    };
  }
  watch(
    () => user.viewEpoch,
    () => {
      for (const id of tracks.keys()) stop(id);
      notices.value = [];
      listeners.clear();
      count.value = undefined;
      summaryRequest++;
    },
    { flush: 'sync' },
  );
  function acceptReceipt(r: {
    id: string;
    stream: Track['stream'];
    acceptedAt: number;
    aiStatus?: string;
    scope: string;
  }) {
    if (r.scope !== user.partition || !readable(r.stream)) return;
    const track = tracks.get(r.id);
    const finished = r.aiStatus && r.aiStatus !== 'PENDING' && r.aiStatus !== 'PROCESSING';
    if (track && track.acceptedAt > r.acceptedAt) return;
    // A receipt has no cards. Keep the open detail's full read and its deadline
    // alive until the listener receives a result, loses access or times out.
    if (track && listeners.has(r.id) && (finished || track.acceptedAt === r.acceptedAt)) return;
    if (finished) {
      stop(r.id);
      forget(r.id);
      if (r.stream === 'B') {
        if (r.aiStatus === 'PENDING_CONFIRM' || r.aiStatus === 'FAILED')
          notices.value.unshift({ id: r.id, state: r.aiStatus });
        void refresh();
      }
      return;
    }
    begin(r.id, r.stream, r.acceptedAt);
  }
  let visit = 0;
  wx.onAppHide(() => {
    visit++;
    foreground.value = false;
  });
  wx.onAppShow(() => {
    if (!app.isConnected || !user.isLoggedIn || user.switching) {
      foreground.value = true;
      return;
    }
    const current = ++visit;
    void user
      .reloadProfile()
      .catch(() => undefined)
      .finally(() => {
        if (current === visit) foreground.value = true;
      });
  });
  watch([online, canInspect], () => {
    if (!canInspect.value) {
      for (const n of notices.value) stop(n.id);
      notices.value = [];
    }
    if (online.value) for (const [id, t] of tracks) schedule(id, t);
    void refresh();
  });
  function dismiss(id: string) {
    finish(id);
  }
  return { acceptReceipt, count, canInspect, notices, refresh, begin, observe, dismiss };
});
