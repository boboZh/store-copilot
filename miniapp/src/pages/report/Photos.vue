<template>
  <view v-if="images.length">
    <text v-if="selected" class="note"
      >勾选关联图片 · 已选 {{ selected.length }} / {{ images.length }}</text
    >
    <view class="photo-grid">
      <view
        v-for="(photo, i) in images"
        :key="photo.object_key"
        class="thumbnail"
        :class="{ overlay: overlayCheckbox }"
      >
        <image v-if="paths[i]" :src="paths[i]" mode="aspectFill" @tap="preview(paths[i])" />
        <text v-else class="note">{{ failed[i] ? '图片失效，请刷新' : '读取中…' }}</text>
        <button
          v-if="selected && overlayCheckbox"
          class="check-button"
          aria-role="checkbox"
          :aria-checked="selected.includes(photo.object_key)"
          :aria-label="'关联第' + (i + 1) + '张图片'"
          :disabled="disabled"
          @tap.stop="emit('change', toggle(selected, photo.object_key))"
        >
          <view class="check-box" :class="{ checked: selected.includes(photo.object_key) }">
            <text v-if="selected.includes(photo.object_key)">✓</text>
          </view>
        </button>
        <button
          v-else-if="selected"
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
import { onBeforeUnmount, ref, watch } from 'vue';
import { downloadPrivate, releasePrivate } from '@/api/files';
import { useUserStore } from '@/stores';
import type { Photo } from '@/api/report';
import { toggle } from './model';
const props = defineProps<{
  images: Photo[];
  selected?: string[];
  disabled?: boolean;
  overlayCheckbox?: boolean;
}>();
const emit = defineEmits<{ change: [keys: string[]] }>();
const paths = ref<string[]>([]);
const failed = ref<boolean[]>([]);
const user = useUserStore();
const epoch = user.viewEpoch;
let generation = 0;
function reset() {
  generation++;
  paths.value.forEach(releasePrivate);
  paths.value = [];
  failed.value = [];
}
onBeforeUnmount(reset);
watch(
  () => [user.viewEpoch, props.images] as const,
  () => {
    reset();
    if (user.viewEpoch !== epoch) return;
    const turn = generation;
    props.images.forEach(async (photo, index) => {
      try {
        const path = await downloadPrivate(photo.signed_url, () => turn === generation);
        if (turn === generation) paths.value[index] = path;
        else releasePrivate(path);
      } catch {
        if (turn === generation) failed.value[index] = true;
      }
    });
  },
  { immediate: true, flush: 'sync' },
);
function preview(current: string) {
  if (!paths.value.includes(current) || user.viewEpoch !== epoch) return;
  uni.previewImage({ current, urls: paths.value.filter(Boolean) });
}
</script>
<style lang="scss" scoped>
@use './report.scss';
@use './photo-grid.scss';
button {
  border-radius: 0;
  min-height: 48px;
  box-sizing: border-box;
  font-size: 24rpx;
  line-height: 48px;
  width: 100%;
  padding: 0;
}
button:not(.selected) {
  color: $sc-text-primary;
  background: $sc-subtle;
}
button[disabled] {
  background: $sc-disabled;
  color: $sc-disabled-ink;
}
button::after {
  border: 0;
}
.overlay {
  position: relative;
  min-height: 168rpx;
}
.overlay .check-button {
  position: absolute;
  bottom: 0;
  right: 0;
  display: flex;
  align-items: flex-end;
  justify-content: flex-end;
  padding: 10rpx;
  width: 84rpx;
  height: 84rpx;
  min-height: 0;
  background: transparent;
}
.check-box {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 42rpx;
  height: 42rpx;
  border-radius: 10rpx;
  border: 2px solid white;
  box-shadow: 0 0 4rpx rgba(0, 0, 0, 0.5);
  background: rgba(0, 0, 0, 0.32);
  color: white;
  font-size: 30rpx;
  font-weight: bold;
  line-height: 1;
}
.check-box.checked {
  background: $sc-primary;
}
.check-button[disabled] {
  opacity: 0.6;
}
</style>
