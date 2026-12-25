<template>
  <text v-if="canSubscribe(user.currentRole)" class="hint"
    >提交时可订阅微信待办提醒，拒绝不影响提交。</text
  >
</template>
<script setup lang="ts">
import { useUserStore } from '@/stores';
import { canSubscribe, requestReminders } from '@/api/subscription';
const user = useUserStore();
function request() {
  if (user.currentRole) requestReminders(user.currentRole);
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
