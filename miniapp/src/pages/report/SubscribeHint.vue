<template>
  <text v-if="app.isConnected && canSubscribe(scenes)" class="hint"
    >本次模拟订阅待办提醒，拒绝不影响提交。</text
  >
</template>
<script setup lang="ts">
import { useUserStore, useAppStore } from '@/stores';
import { canSubscribe, requestReminders } from '@/api/subscription';
const props = defineProps<{ scenes: string[]; operation: string }>();
const user = useUserStore(),
  app = useAppStore();
const epoch = user.viewEpoch,
  scope = user.draftScope;
function request() {
  if (
    app.isConnected &&
    user.isLoggedIn &&
    user.profile &&
    user.viewEpoch === epoch &&
    user.draftScope === scope &&
    user.can(props.operation)
  )
    requestReminders(props.scenes, user.tenantId, user.profile.membershipId);
}
defineExpose({ request });
</script>
<style scoped>
.hint {
  display: block;
  font-size: 25rpx;
  line-height: 1.55;
  color: #486760;
  margin: 14rpx 0;
}
</style>
