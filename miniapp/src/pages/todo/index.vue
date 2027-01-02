<template>
  <view v-if="user.paused" class="sheet">
    <text class="alert">{{ error || '服务暂时不可用，请重新核验后重试' }}</text>
    <button class="btn" :disabled="busy" :loading="busy" @tap="load()">重新核验</button>
  </view>
  <view
    v-else-if="user.isLoggedIn && !user.currentStore && user.profile?.access !== 'READY'"
    class="sheet"
  >
    <navigator class="note" open-type="switchTab" url="/pages/mine/index"
      >暂无可用门店，请联系管理员或查看当前企业 ›</navigator
    >
  </view>
  <view v-else-if="!user.can('action.read') && canPool" class="sheet"
    ><SopPool :active="visible"
  /></view>
  <view v-else-if="!user.can('action.read')" class="sheet"
    ><text class="note">当前角色未开放我的待办</text></view
  ><view v-else class="sheet">
    <inspection-progress />
    <view class="row">
      <text class="heading">我的待办</text>
      <button v-if="!pool" class="chip" :disabled="busy" :loading="busy" @tap="load()">刷新</button>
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
import { onShow, onHide } from '@dcloudio/uni-app';
import SopPool from './SopPool.vue';
import { ref, computed, watch } from 'vue';
import { fetchActions } from '@/api/actions';
import { useUserStore } from '@/stores';
import type { ActionItemType } from '@/types/domain';
import { useList } from '../report/use-list';
import { transferRevision } from './responsibility';

import TaskList from './TaskList.vue';
import { useClock } from './presentation';
const category = ref<ActionItemType>();
const user = useUserStore();
const visible = ref(false);
onShow(() => (visible.value = true));
onHide(() => (visible.value = false));
const canPool = computed(() => user.can('sop.read') || user.can('sop.frequency.read'));
const pool = computed(() => category.value === 'SOP_SUGGESTION' && canPool.value);
const { rows, busy, error, next, load } = useList((cursor) =>
  pool.value || (!user.currentStore && user.profile?.access !== 'READY') || !user.can('action.read')
    ? Promise.resolve({ items: [], next_cursor: null })
    : fetchActions('MINE', category.value, cursor),
);
const now = useClock(() => rows.value);
watch(transferRevision, () => {
  if (visible.value && !pool.value) void load();
});
const filters = computed(() => {
  const options: { label: string; type?: ActionItemType }[] = [
    { label: '全部' },
    { label: '整改', type: 'COMPLIANCE_FIX' },
    { label: '行动计划', type: 'ACTION_PLAN' },
    { label: '筹备', type: 'NEW_STORE_PREP' },
  ];
  if (canPool.value)
    options.push({
      label: user.can('sop.read') ? 'SOP 建议池' : '高频问题',
      type: 'SOP_SUGGESTION',
    });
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
  gap: 16rpx;
  margin: 24rpx 0;
}
.chip {
  min-height: 32px;
  padding: 8rpx 26rpx;
  border-color: $sc-border-color;
}
.row .chip {
  color: $sc-primary;
}
.chip.selected {
  background: $sc-primary;
  border-color: $sc-primary;
  color: $sc-bg-card;
}
</style>
