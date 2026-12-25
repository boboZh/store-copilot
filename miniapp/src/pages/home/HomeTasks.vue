<template>
  <view class="tasks">
    <view class="row">
      <view v-if="user.isSupervisor" class="choices">
        <button class="chip" :class="{ selected: !following }" @tap="select(false)">
          需我处理
        </button>
        <button class="chip" :class="{ selected: following }" @tap="select(true)">跟进中</button>
      </view>
      <text v-else class="heading">我的待办</text>
      <navigator class="link" open-type="switchTab" url="/pages/todo/index">查看待办 ›</navigator>
    </view>
    <navigator
      v-if="user.isSupervisor && !following"
      class="pending row"
      url="/pages/inspections/index?pending=1"
    >
      <text>待确认巡查</text>
      <text v-if="progress.count" class="count">{{ progress.count }}</text>
      <text v-else>{{ progress.count === 0 ? '暂无' : '查看' }} ›</text>
    </navigator>
    <TaskList
      :rows="rows"
      :busy="busy"
      :error="error"
      :next="next"
      :now="now"
      :empty="following ? '暂无跟进中的任务' : '暂无待处理任务'"
      @load="load"
    />
  </view>
</template>
<script setup lang="ts">
import { onMounted, onUnmounted, ref, shallowRef } from 'vue';
import { useUserStore } from '@/stores';
import { fetchActions } from '@/api/actions';
import type { Action } from '@/api/report';
import { useProgress } from '../report/progress';
import { denied, message } from '../report/model';
import { useClock } from '../todo/presentation';
import TaskList from '../todo/TaskList.vue';
const user = useUserStore();
const progress = useProgress();
const following = ref(false);
const rows = shallowRef<Action[]>([]);
const next = ref<string | null>(null);
const busy = ref(false);
const error = ref('');
let revision = 0;
const now = useClock(
  () => rows.value,
  () => void load(),
);
function select(value: boolean) {
  following.value = value;
  void load();
}
async function load(more = false) {
  if (more && (!next.value || busy.value)) return;
  const request = ++revision;
  if (!more) {
    rows.value = [];
    next.value = null;
  }
  busy.value = true;
  error.value = '';
  const view = user.isSupervisor ? (following.value ? 'FOLLOWING' : 'ATTENTION') : 'MINE';
  try {
    const result = await fetchActions(
      view,
      undefined,
      next.value ?? undefined,
      user.isSupervisor ? 10 : 3,
    );
    if (request !== revision) return;
    rows.value = [
      ...new Map([...rows.value, ...result.items].map((row) => [row.id, row])).values(),
    ];
    next.value = user.isSupervisor ? result.next_cursor : null;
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
onMounted(() => void load());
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
}
.pending {
  min-height: 48px;
  padding: 0 28rpx;
  background: white;
  border-radius: 24rpx;
  font-size: 28rpx;
  font-weight: 600;
}
.count {
  padding: 4rpx 16rpx;
  border-radius: 32rpx;
  color: white;
  background: #ad2c27;
}
</style>
