<template>
  <view class="overlay" @touchmove.stop.prevent @tap="emit('close')">
    <view class="sheet" @tap.stop>
      <view class="header">
        <text class="title">{{ title }}</text>
        <button class="cancel" @tap="emit('close')">取消</button>
      </view>
      <scroll-view scroll-y class="choices">
        <button
          v-for="choice in choices"
          :key="choice.id"
          class="row"
          :class="{ selected: currentId === choice.id }"
          :disabled="currentId === choice.id"
          @tap="emit('pick', choice.id)"
        >
          <view class="name">
            <text>{{ choice.name }}</text>
            <text v-if="choice.detail" class="detail">{{ choice.detail }}</text>
            <text v-if="choice.alert" class="alert">报损频次偏高</text>
          </view>
          <text class="action">{{ currentId === choice.id ? '✓ 当前' : '切换 ›' }}</text>
        </button>
      </scroll-view>
    </view>
  </view>
</template>

<script setup lang="ts">
defineProps<{
  title: string;
  currentId: string;
  choices: { id: string; name: string; detail?: string; alert?: boolean }[];
}>();
const emit = defineEmits<{
  close: [];
  pick: [id: string];
}>();
</script>

<style scoped lang="scss">
.overlay {
  position: fixed;
  inset: 0;
  z-index: 20;
  display: flex;
  align-items: flex-end;
  background: rgba(20, 46, 43, 0.4);
}
.sheet {
  width: 100%;
  padding-bottom: calc(24rpx + env(safe-area-inset-bottom));
  border-radius: $sc-radius-lg $sc-radius-lg 0 0;
  background: $sc-bg-card;
  word-break: break-all;
}
.header,
.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20rpx;
}
.header {
  padding: 12rpx 0 12rpx 32rpx;
  border-bottom: 1rpx solid $sc-border-color;
}
.title {
  font-size: 36rpx;
  font-weight: 600;
}
.choices {
  max-height: 60vh;
}
button {
  margin: 0;
  min-height: 48px;
  padding: 20rpx 32rpx;
  background: $sc-bg-card;
  color: $sc-text-primary;
  font-size: 30rpx;
  line-height: 1.5;
  text-align: left;
  border-radius: 0;
}
button::after {
  border: none;
}
.row {
  width: 100%;
}
.cancel {
  display: flex;
  align-items: center;
  justify-content: center;
}
.name {
  flex: 1;
  min-width: 0;
  font-weight: 600;
}
.cancel,
.action {
  color: $sc-primary;
  font-size: 28rpx;
}
.detail,
.alert {
  display: block;
  color: $sc-text-secondary;
  font-size: 26rpx;
  font-weight: 400;
}
button.selected[disabled] {
  color: $sc-primary;
  background: $sc-primary-soft;
  border-color: $sc-primary;
  font-weight: 600;
}
.row + .row {
  border-top: 1rpx solid $sc-border-color;
}
.alert {
  color: $sc-danger;
}
</style>
