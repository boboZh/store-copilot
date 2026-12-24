<template>
  <view v-if="images.length">
    <text v-if="selected" class="note"
      >勾选关联图片 · 已选 {{ selected.length }} / {{ images.length }}</text
    >
    <view class="grid">
      <view v-for="(photo, i) in images" :key="photo.object_key" class="tile">
        <image :src="photo.signed_url" mode="aspectFill" @tap="preview(photo.signed_url)" />
        <button
          v-if="selected"
          :class="{ selected: selected.includes(photo.object_key) }"
          :disabled="disabled"
          @tap="emit('change', toggle(selected, photo.object_key))"
        >
          {{ selected.includes(photo.object_key) ? '✓ 已选' : '选择' }} {{ i + 1 }}
        </button>
      </view>
    </view>
  </view>
</template>
<script setup lang="ts">
import type { Photo } from '@/api/report';
import { toggle } from './model';
const props = defineProps<{ images: Photo[]; selected?: string[]; disabled?: boolean }>();
const emit = defineEmits<{ change: [keys: string[]] }>();
function preview(current: string) {
  uni.previewImage({ current, urls: props.images.map((p) => p.signed_url) });
}
</script>
<style lang="scss" scoped>
@use './report.scss';
.grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 14rpx;
  margin: 20rpx 0;
}
.tile {
  border-radius: 18rpx;
  overflow: hidden;
}
image {
  display: block;
  width: 100%;
  height: 168rpx;
  background: #e9f2ef;
}
button {
  border-radius: 0;
  font-size: 24rpx;
  line-height: 48px;
  width: 100%;
  padding: 0;
}
button::after {
  border: 0;
}
</style>
