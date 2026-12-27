<template>
  <view v-if="user.isLoggedIn && !user.currentStore" class="sheet">
    <navigator class="note" open-type="switchTab" url="/pages/mine/index"
      >暂无可用门店，请联系管理员或查看当前企业 ›</navigator
    >
  </view>
  <view v-else class="sheet">
    <inspection-progress />
    <view v-if="!pool" class="row">
      <text class="heading">我的待办</text>
      <button class="chip" :disabled="busy" :loading="busy" @tap="load()">刷新</button>
    </view>
    <text v-if="!pool" class="note">我执行或复核的未闭环任务</text>
    <view class="choices">
      <button
        v-for="filter in filters"
        :key="filter.label"
        class="chip"
        :class="{ selected: filter.type === category }"
        @tap="select(filter.type)"
      >
        {{ filter.label }}
      </button>
    </view>
    <SopPool v-if="pool" :active="visible" />
    <TaskList
      v-else
      :rows="rows"
      :busy="busy"
      :now="now"
      :next="next"
      :error="error"
      :empty="category ? '该分类暂无待办' : '暂无待办'"
      @load="load"
    />
  </view>
</template>
<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { fetchActions } from '@/api/actions';
import { useUserStore } from '@/stores';
import type { ActionItemType } from '@/types/domain';
import { useList } from '../report/use-list';
import SopPool from './SopPool.vue';
import { onShow, onHide } from '@dcloudio/uni-app';
import TaskList from './TaskList.vue';
import { useClock } from './presentation';
const visible = ref(true);
onShow(() => {
  visible.value = true;
});
onHide(() => {
  visible.value = false;
});
const category = ref<ActionItemType>();
const user = useUserStore();
const { rows, busy, error, next, load } = useList((cursor) =>
  !user.currentStore || category.value === 'SOP_SUGGESTION'
    ? Promise.resolve({ items: [], next_cursor: null })
    : fetchActions('MINE', category.value, cursor),
);
const pool = computed(() => category.value === 'SOP_SUGGESTION' && user.isSupervisor);
const now = useClock(() => rows.value);
const filters = computed(() => {
  const options: { label: string; type?: ActionItemType }[] = [
    { label: '全部' },
    { label: '整改', type: 'COMPLIANCE_FIX' },
    { label: '行动计划', type: 'ACTION_PLAN' },
    { label: '筹备', type: 'NEW_STORE_PREP' },
  ];
  if (user.isSupervisor) options.push({ label: 'SOP 建议池', type: 'SOP_SUGGESTION' });
  return options;
});
watch(
  () => [user.currentRole, user.draftScope],
  () => {
    category.value = undefined;
  },
);
function select(type?: ActionItemType) {
  category.value = type;
  void load();
}
</script>
<style lang="scss" scoped>
@use '../report/report.scss';
.choices {
  gap: 10rpx;
}
.chip {
  padding: 12rpx 18rpx;
}
</style>
