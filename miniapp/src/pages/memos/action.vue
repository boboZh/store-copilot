<template>
  <view class="sheet">
    <inspection-progress />
    <view v-if="row" class="panel">
      <view class="row"
        ><text class="heading">{{ row.title }}</text
        ><text class="pill">{{
          row.status === 'IN_PROGRESS_OR_VERIFY' ? statusText(row) : labels[row.status]
        }}</text></view
      >
      <text class="copy">{{ row.description }}</text>
      <text class="label">执行人 · {{ row.assignee_name_snapshot }}</text>
      <text class="note">复核人 · {{ row.reviewer_name_snapshot }}</text>
      <text class="note">截止 · {{ beijing(row.deadline_at) || '未指定' }}</text>
      <Photos :images="row.images" />
    </view>
    <text v-else class="note">{{ error || '正在读取待办…' }}</text>
    <button v-if="error" class="btn" @tap="reload()">重试</button>
  </view>
</template>
<script setup lang="ts">
import { statusText } from '../todo/presentation';
import { report } from '@/api/report';
import { useRecord } from '../report/use-record';
import { beijing } from '../report/model';
import Photos from '../report/Photos.vue';
const labels = {
  TODO: '待执行',
  IN_PROGRESS_OR_VERIFY: '处理中',
  DONE: '已完成',
  CLOSED: '已关闭',
};
const { row, error, reload } = useRecord(
  report.action,
  () => {},
  () => {},
);
</script>
<style lang="scss" scoped>
@use '../report/report.scss';
</style>
