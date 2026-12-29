<template>
  <view>
    <view
      v-for="entry in cards"
      :key="entry.item.id"
      class="task"
      :hover-class="user.can('action.read') ? 'navigator-hover' : 'none'"
      @tap="openTask(entry.item.id)"
    >
      <view class="row">
        <text class="kind">{{ actionNames[entry.item.action_type] }}</text>
        <status-badge
          :label="entry.badge.label"
          :tone="entry.badge.tone"
          :icon="entry.badge.icon"
        />
      </view>
      <text class="title">{{ entry.item.title }}</text>
      <text class="note">{{ entry.store }} · {{ entry.item.assignee_name_snapshot }} 执行</text>
      <view class="choices">
        <status-badge
          v-if="entry.item.risk_level === 'FOOD_SAFETY_REDLINE'"
          tone="danger"
          label="食安红线"
          icon="triangle-alert"
        />
        <status-badge
          v-if="entry.item.is_rejected"
          tone="danger"
          label="已打回"
          icon="clipboard-x"
        />
        <status-badge
          v-if="entry.due.overdue"
          tone="danger"
          icon="calendar-clock"
          :label="entry.due.text"
        />
        <text v-else class="time">{{ entry.due.text }}</text>
      </view>
    </view>
    <text v-if="error" class="alert">{{ error }}</text>
    <text v-else-if="!rows.length" class="note">{{ busy ? '正在读取待办…' : empty }}</text>
    <button
      v-if="next || error"
      class="btn"
      :disabled="busy"
      :loading="busy"
      @tap="emit('load', !!next)"
    >
      {{ error ? '重试' : '加载更多' }}
    </button>
  </view>
</template>
<script setup lang="ts">
import { computed } from 'vue';
import { useUserStore } from '@/stores';
import type { Action } from '@/api/report';
import { actionNames } from '../report/model';
import { due, taskBadge } from './presentation';
const props = defineProps<{
  rows: Action[];
  busy: boolean;
  error: string;
  next: string | null;
  now: number;
  empty: string;
}>();
const emit = defineEmits<{ load: [more: boolean] }>();
const user = useUserStore();
function openTask(id: string) {
  if (user.can('action.read')) uni.navigateTo({ url: '/pages/todo/detail?id=' + id });
}
const cards = computed(() =>
  props.rows.map((item) => ({
    item,
    store: user.stores.find((s) => s.storeId === item.store_id)?.storeName || '门店信息待刷新',
    due: due(item, props.now),
    badge: taskBadge(item),
  })),
);
</script>
<style lang="scss" scoped>
@use '../report/report.scss';
.task {
  background: #fff;
  padding: 28rpx 32rpx;
  margin: 20rpx 0;
  border-radius: 32rpx;
  border: 1rpx solid $sc-border-color;
  box-shadow: 0 6rpx 24rpx rgba(20, 46, 43, 0.04);
  overflow-wrap: anywhere;
}
.kind,
.time {
  font-size: 26rpx;
  color: $sc-text-secondary;
}
.kind {
  font-weight: 600;
  color: #006e61;
}
.title {
  display: block;
  margin-top: 12rpx;
  font-size: 34rpx;
  font-weight: 600;
  color: #142e2b;
}
</style>
