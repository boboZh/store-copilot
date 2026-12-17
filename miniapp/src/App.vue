<script setup lang="ts">
import { onHide, onLaunch, onShow } from '@dcloudio/uni-app';
import { useAppStore, useUserStore } from '@/stores';

onLaunch(() => {
  const appStore = useAppStore();
  const userStore = useUserStore();

  userStore.hydrate();
  appStore.initNetworkMonitor();
});

onShow(() => {
  // 后续用于恢复草稿检查与刷新督导待确认巡查角标
});

onHide(() => {
  // 后续用于切后台自动落盘草稿
});
</script>

<style lang="scss">
page {
  background-color: $sc-bg-page;
  color: $sc-text-primary;
  font-family:
    -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Helvetica Neue', Arial, sans-serif;
  font-size: 28rpx;
  line-height: 1.5;
  box-sizing: border-box;
}

view,
text,
button,
input,
textarea {
  box-sizing: border-box;
}
</style>
