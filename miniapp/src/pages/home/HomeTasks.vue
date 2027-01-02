<template>
  <view class="tasks">
    <view class="row">
      <view v-if="attention" class="choices">
        <button class="chip" :class="{ selected: !following }" @tap="select(false)">
          需我处理
        </button>
        <button class="chip" :class="{ selected: following }" @tap="select(true)">跟进中</button>
      </view>
      <text v-else class="heading">我的待办</text>
      <navigator
        v-if="user.can('action.read')"
        class="link"
        open-type="switchTab"
        url="/pages/todo/index"
        >查看待办 ›</navigator
      >
    </view>
    <TaskList
      :rows="rows"
      :busy="busy || !active"
      :error="error"
      :next="next"
      :now="now"
      :empty="following ? '暂无跟进中的任务' : '暂无待处理任务'"
      @load="load"
    />
  </view>
</template>
<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from 'vue';
import { useUserStore } from '@/stores';
import { fetchActions } from '@/api/actions';
import type { Action } from '@/api/report';

import { denied, message } from '../report/model';
import { useClock } from '../todo/presentation';
import { transferRevision } from '../todo/responsibility';
import TaskList from '../todo/TaskList.vue';
const props = defineProps<{ active: boolean }>();
const user = useUserStore();
const attention = computed(() => user.can('action.attention.read'));
const following = ref(false);
const rows = shallowRef<Action[]>([]);
const next = ref<string | null>(null);
const busy = ref(false);
const error = ref('');
let revision = 0;
const now = useClock(() => rows.value, { active: () => props.active, refresh: () => void load() });
function select(value: boolean) {
  following.value = value;
  void load();
}
async function load(more = false) {
  if (!props.active) return;
  if (!attention.value && !user.can('action.read')) return;
  if (more && (!next.value || busy.value)) return;
  const request = ++revision;
  if (!more) {
    rows.value = [];
    next.value = null;
  }
  busy.value = true;
  error.value = '';
  const view = attention.value ? (following.value ? 'FOLLOWING' : 'ATTENTION') : 'MINE';
  try {
    const result = await fetchActions(
      view,
      undefined,
      next.value ?? undefined,
      attention.value ? 10 : 3,
    );
    if (request !== revision) return;
    rows.value = [
      ...new Map([...rows.value, ...result.items].map((row) => [row.id, row])).values(),
    ];
    next.value = attention.value ? result.next_cursor : null;
  } catch (e) {
    if (request !== revision) return;
    if (denied(e)) {
      rows.value = [];
      next.value = null;
    }
    error.value = message(e);
  } finally {
    if (request === revision) busy.value = false;
  }
}
watch(
  () => props.active,
  (active) => {
    if (active) void load();
    else revision++;
  },
  { immediate: true },
);
watch(
  () => user.viewEpoch,
  () => {
    revision++;
    rows.value = [];
    next.value = null;
    following.value = false;
    busy.value = false;
    error.value = '';
  },
  { flush: 'sync' },
);
watch(transferRevision, () => void load());
onUnmounted(() => {
  revision++;
});
</script>
<style scoped lang="scss">
@use '../report/report.scss';
.tasks {
  margin: 24rpx 0 32rpx;
}
.link {
  font-size: 26rpx;
  margin-left: auto;
}
</style>
