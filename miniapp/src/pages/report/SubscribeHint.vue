<template>
  <button v-if="manual" class="subscribe-row" :disabled="disabled" @tap="request">
    <view class="intro">
      <text class="heading">订阅微信提醒</text>
      <text class="summary">食安派单、整改待验收、任务超期</text>
    </view>
    <text class="action">申请 ›</text>
  </button>
  <text v-else-if="!hideHint && canSubscribe()" class="hint"
    >可逐项订阅微信提醒，拒绝不影响提交。</text
  >
</template>
<script setup lang="ts">
import { watch } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import { useUserStore } from '@/stores';
import {
  canSubscribe,
  requestReminders,
  prefetchReminders,
  subscriptionContext,
} from '@/api/subscription';
const props = defineProps<{
  hideHint?: boolean;
  operation?: string;
  manual?: boolean;
  disabled?: boolean;
}>();
const user = useUserStore();
function prepare() {
  if (!props.disabled) void prefetchReminders();
}
watch([subscriptionContext, () => props.disabled], prepare, { immediate: true });
onShow(prepare);
function request() {
  if (props.disabled) return;
  if (props.manual || (props.operation && user.can(props.operation)))
    requestReminders(!!props.manual);
}
defineExpose({ request });
</script>
<style scoped>
.hint,
.summary {
  display: block;
  font-size: 25rpx;
  line-height: 1.55;
  color: #486760;
}
.hint {
  margin: 14rpx 0;
}
.subscribe-row {
  display: flex;
  align-items: center;
  gap: 16rpx;
  text-align: left;
  line-height: 1.5;
  margin: 32rpx 0 0;
  padding: 26rpx 32rpx;
  background: white;
  border: 1rpx solid #d6e2df;
  border-radius: 32rpx;
}
.subscribe-row::after {
  border: none;
}
.intro {
  flex: 1;
  min-width: 0;
}
.heading {
  font-weight: 600;
  font-size: 32rpx;
  color: #142e2b;
}
.action {
  color: #006e61;
  font-size: 28rpx;
}
</style>
