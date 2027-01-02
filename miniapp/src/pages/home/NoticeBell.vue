<template>
  <view
    class="bell"
    :aria-label="unread === undefined ? '查看消息' : '查看消息，未读 ' + unread + ' 条'"
    @tap="openInbox"
  >
    <image aria-hidden="true" class="icon" src="/static/icons/bell.png" />
    <text v-if="unread" class="number">{{ unread }}</text>
  </view>
</template>
<script setup lang="ts">
import { ref, watch } from 'vue';
import { useAppStore, useUserStore } from '@/stores';
import { fetchNotices } from '@/api/notifications';
const props = defineProps<{ active: boolean }>();
const user = useUserStore();
const app = useAppStore();
function openInbox() {
  if (props.active && user.can('notification.read') && app.isConnected)
    uni.navigateTo({ url: '/pages/notifications/index' });
}
const unread = ref<number>();
watch(
  [
    () => props.active,
    () => user.viewEpoch,
    () => user.can('notification.read'),
    () => app.isConnected,
  ],
  async ([active, epoch, allowed, online], previous, onCleanup) => {
    let current = true;
    onCleanup(() => {
      current = false;
    });
    if (!allowed || !online || epoch !== previous?.[1]) unread.value = undefined;
    if (!active || !allowed || !online) return;
    try {
      const result = await fetchNotices(undefined, 1);
      if (current) unread.value = result.unread_count;
    } catch {
      if (current) unread.value = undefined;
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
  width: 44rpx;
  height: 44rpx;
}
.number {
  font-size: 22rpx;
  line-height: 32rpx;
  min-width: 32rpx;
  box-sizing: border-box;
  text-align: center;
  background: $sc-danger;
  color: white;
  border-radius: 36rpx;
  border: 3rpx solid white;
  padding: 0 7rpx;
  position: absolute;
  right: -4rpx;
  top: -4rpx;
}
</style>
