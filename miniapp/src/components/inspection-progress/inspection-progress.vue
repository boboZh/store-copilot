<template>
  <view v-if="notice" class="space">
    <navigator
      class="bar"
      :class="{ ready: notice.state === 'PENDING_CONFIRM', failed: notice.state === 'FAILED' }"
      :url="detailUrl('B', notice.id)"
    >
      <text>{{ labels[notice.state] }}</text><text>查看 ›</text>
    </navigator>
  </view>
</template>
<script setup lang="ts">
import { computed } from 'vue';
import { useProgress } from '@/pages/report/progress';
import { detailUrl } from '@/pages/report/model';
const props = defineProps<{ exclude?: string }>();
const progress = useProgress();
const notice = computed(
  () => progress.canInspect && progress.notices.find((n) => n.id !== props.exclude),
);
const labels = {
  PROCESSING: 'AI 正在拆解巡查，可继续录入',
  PENDING_CONFIRM: '巡查已拆好，点击确认',
  FAILED: '巡查解析失败，可手动补卡',
  LATER: '巡查仍在处理，请稍后查看',
};
</script>
<style scoped lang="scss">
.space {
  height: 48px;
}
.bar {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  z-index: 10;
  display: flex;
  align-items: center;
  justify-content: space-between;
  background: $sc-info-soft;
  color: $sc-info;
  min-height: 48px;
  padding: 14rpx 30rpx;
  font-size: 26rpx;
}
.failed {
  background: $sc-danger-soft;
  color: $sc-danger;
}
.ready {
  background: $sc-warning-soft;
  color: $sc-warning;
}
</style>
