<template>
  <view class="badge" :class="tone">
    <image aria-hidden="true" class="icon" :src="'/static/icons/' + icon + '.png'" />
    <text>{{ label }}</text>
  </view>
</template>

<script setup lang="ts">
defineProps<{
  label: string;
  tone: 'neutral' | 'info' | 'warning' | 'success' | 'danger';
  icon: string;
}>();
</script>

<style scoped lang="scss">
.badge {
  display: inline-flex;
  align-items: center;
  gap: 8rpx;
  max-width: 100%;
  padding: 6rpx 12rpx;
  border-radius: $sc-radius-sm;
  font-size: 26rpx;
  font-weight: 600;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.icon {
  width: 30rpx;
  height: 30rpx;
  flex-shrink: 0;
}
.neutral {
  color: $sc-neutral;
  background: $sc-neutral-soft;
}
.info {
  color: $sc-info;
  background: $sc-info-soft;
}
.warning {
  color: $sc-warning;
  background: $sc-warning-soft;
}
.success {
  color: $sc-success;
  background: $sc-success-soft;
}
.danger {
  color: $sc-danger;
  background: $sc-danger-soft;
}
</style>
