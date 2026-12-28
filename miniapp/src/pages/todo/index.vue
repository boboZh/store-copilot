<template>
  <view v-if="user.paused" class="sheet">
    <text class="alert">{{ error || '服务暂时不可用，请重新核验后重试' }}</text>
    <button class="btn" :disabled="busy" :loading="busy" @tap="load()">重新核验</button>
  </view>
  <view v-else-if="user.isLoggedIn && !user.currentStore" class="sheet">
    <navigator class="note" open-type="switchTab" url="/pages/mine/index"
      >暂无可用门店，请联系管理员或查看当前企业 ›</navigator
    >
  </view>
  <view v-else-if="!user.can('action.read')" class="sheet"
    ><text class="note">当前角色未开放我的待办</text></view
  ><view v-else class="sheet">
    <inspection-progress />
    <view class="row">
      <text class="heading">我的待办</text>
      <button class="chip" :disabled="busy" :loading="busy" @tap="load()">刷新</button>
    </view>
    <text class="note">我执行或复核的未闭环任务</text>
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

    <TaskList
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

import TaskList from './TaskList.vue';
import { useClock } from './presentation';
const category = ref<ActionItemType>();
const user = useUserStore();
const { rows, busy, error, next, load } = useList((cursor) =>
  !user.currentStore || !user.can('action.read')
    ? Promise.resolve({ items: [], next_cursor: null })
    : fetchActions('MINE', category.value, cursor),
);
const now = useClock(() => rows.value);
const filters = computed(() => {
  const options: { label: string; type?: ActionItemType }[] = [
    { label: '全部' },
    { label: '整改', type: 'COMPLIANCE_FIX' },
    { label: '行动计划', type: 'ACTION_PLAN' },
    { label: '筹备', type: 'NEW_STORE_PREP' },
  ];
  if (user.can('sop.read')) options.push({ label: 'SOP 建议', type: 'SOP_SUGGESTION' });
  return options;
});
watch(
  () => [user.viewEpoch, user.draftScope],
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
