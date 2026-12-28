<template>
  <view
    class="bell"
    :aria-label="unread === undefined ? '查看消息' : '查看消息，未读 ' + unread + ' 条'"
    @tap="openInbox"
  >
    <view class="icon"><view class="rim" /></view>
    <text v-if="unread" class="number">{{ unread }}</text>
  </view>
</template>
<script setup lang="ts">
import { ref, watch } from 'vue';
import { useAppStore, useUserStore } from '@/stores';
import { fetchNotices } from '@/api/notifications';
const user = useUserStore();
const app = useAppStore();
function openInbox() {
  if (user.can('notification.read') && app.isConnected)
    uni.navigateTo({ url: '/pages/notifications/index' });
}
const unread = ref<number>();
watch(
  () => [user.viewEpoch, user.can('notification.read'), app.isConnected],
  async (_, __, onCleanup) => {
    let current = true;
    onCleanup(() => {
      current = false;
    });
    unread.value = undefined;
    if (!user.can('notification.read') || !app.isConnected) return;
    try {
      const result = await fetchNotices(undefined, 1);
      if (current) unread.value = result.unread_count;
    } catch {
      // Do not display a stale unread count.
    }
  },
  { immediate: true, flush: 'sync' },
);
</script>
<style scoped lang="scss">
.bell {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 48px;
  min-height: 48px;
  border-radius: 48px;
  background: #ffffffed;
  color: #104d43;
  position: relative;
  box-shadow: 0 4rpx 18rpx #1060520c;
}
.icon {
  position: relative;
  width: 30rpx;
  height: 30rpx;
  border: 4rpx solid currentColor;
  border-bottom: none;
  border-radius: 24rpx 24rpx 0 0;
  margin: 0 28rpx 6rpx;
  box-sizing: border-box;
}
.icon::before,
.icon::after,
.rim {
  content: '';
  position: absolute;
  background: currentColor;
  left: 50%;
  transform: translateX(-50%);
  border-radius: 8rpx;
}
.icon::before {
  top: -9rpx;
  width: 6rpx;
  height: 7rpx;
}
.rim {
  bottom: 0;
  width: 40rpx;
  height: 4rpx;
}
.icon::after {
  bottom: -8rpx;
  width: 12rpx;
  height: 5rpx;
}
.number {
  font-size: 22rpx;
  line-height: 32rpx;
  min-width: 32rpx;
  box-sizing: border-box;
  text-align: center;
  background: #cd3931;
  color: white;
  border-radius: 36rpx;
  border: 3rpx solid white;
  padding: 0 7rpx;
  position: absolute;
  right: -4rpx;
  top: -4rpx;
}
</style>
