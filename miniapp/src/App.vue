<script setup lang="ts">
import { watch } from 'vue';
import { cleanDraftImages } from '@/features/voice/images';
import { useVoiceQueue } from '@/features/voice/queue';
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
  cleanDraftImages();
  // 只在 /me 已核对当前账号后恢复。重新登录、切换企业和重新联网共用一个串行队列。
  watch(
    () => (appStore.isConnected && userStore.isLoggedIn ? userStore.draftScope : ''),
    (scope) => {
      if (scope) void queue.sync(true);
    },
    { immediate: true },
  );
});

onShow(() => {
  const user = useUserStore();
  if (!user.isLoggedIn || !useAppStore().isConnected) return;
  const scope = user.draftScope;
  user.reloadProfile().catch(() => {
    if (user.draftScope === scope) {
      uni.showToast({ title: '门店权限更新失败，请到“我的”重试', icon: 'none' });
    }
  });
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
