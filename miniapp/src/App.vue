<script setup lang="ts">
import { useVoiceQueue } from '@/features/voice/queue';
import { useProgress } from '@/pages/report/progress';
import { watch } from 'vue';
import { cleanDraftImages } from '@/features/voice/images';

import { onLaunch, onShow } from '@dcloudio/uni-app';
import { useAppStore, useUserStore } from '@/stores';

onLaunch(() => {
  const appStore = useAppStore();
  const userStore = useUserStore();

  try {
    userStore.hydrate();
  } catch {
    // 读取失败或无法清除无效会话时，保留未登录状态，继续注册重连同步。
    uni.showToast({ title: '无法恢复登录信息，请重新登录', icon: 'none' });
  }
  appStore.initNetworkMonitor();

  const queue = useVoiceQueue();
  const progress = useProgress();
  cleanDraftImages();
  watch(
    () => queue.receipt,
    (r) => {
      if (r) progress.acceptReceipt(r);
    },
    { flush: 'sync' },
  );
  watch(
    () =>
      appStore.isConnected &&
      userStore.isLoggedIn &&
      !userStore.switching &&
      !userStore.paused &&
      userStore.partition &&
      [userStore.draftScope, userStore.partition, userStore.viewEpoch].join('|'),
    (ready) => {
      if (ready) void queue.sync(true);
    },
    { immediate: true },
  );
  watch(
    () => appStore.isConnected,
    (connected) => {
      if (connected) revalidate();
      else if (userStore.isLoggedIn) userStore.disconnect();
    },
    { flush: 'sync' },
  );
});

function revalidate() {
  const user = useUserStore();
  if (!user.isLoggedIn || user.switching || !useAppStore().isConnected) return;
  const scope = user.draftScope;
  user.reloadProfile().catch(() => {
    if (scope === user.draftScope)
      uni.showToast({ title: '权限更新失败，请到“我的”重试', icon: 'none' });
  });
}
onShow(revalidate);
</script>

<style lang="scss">
page {
  background-color: $sc-bg-page;
  color: $sc-text-primary;
  font-family:
    -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Helvetica Neue', Arial, sans-serif;
  font-size: 32rpx;
  line-height: 1.5;
  box-sizing: border-box;
}

view,
text,
button,
input,
navigator,
textarea {
  box-sizing: border-box;
}
</style>
