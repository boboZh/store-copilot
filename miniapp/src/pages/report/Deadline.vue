<template>
  <view>
    <text class="label">{{ review ? '复盘日' : '截止时间' }} · 北京时间</text>
    <text v-if="review && !value" class="alert">请补选复盘日，未选择前不能确认派单。</text>
    <view class="choices">
      <picker mode="date" :disabled="disabled" :value="date" @change="setDate"
        ><view class="field">{{ date || '选择日期' }} ›</view></picker
      >
      <picker v-if="date" mode="time" :disabled="disabled" :value="time" @change="setTime"
        ><view class="field">{{ time }} ›</view></picker
      >
      <button v-if="value && clearable" class="chip" :disabled="disabled" @tap="emit('change', '')">
        清空
      </button>
    </view>
    <view v-if="review" class="choices shortcuts">
      <button
        v-for="n in offsets"
        :key="n"
        class="chip"
        :disabled="disabled"
        @tap="emit('change', afterDays(n))"
      >
        +{{ n }} 天
      </button>
    </view>
  </view>
</template>
<script setup lang="ts">
import { computed } from 'vue';
import { beijing, afterDays } from './model';
const props = defineProps<{
  value: string | null;
  review?: boolean;
  disabled?: boolean;
  clearable?: boolean;
}>();
const emit = defineEmits<{ change: [value: string] }>();
const date = computed(() => beijing(props.value).slice(0, 10));
const time = computed(() => beijing(props.value).slice(11));
const offsets = [3, 7, 14];
function setDate(e: { detail: { value: string } }) {
  const clock = props.value
    ? time.value + ':' + new Date(props.value).toISOString().slice(17, 19)
    : '23:59:59';
  emit('change', e.detail.value + 'T' + clock + '+08:00');
}
function setTime(e: { detail: { value: string } }) {
  emit('change', date.value + 'T' + e.detail.value + ':00+08:00');
}
</script>
<style lang="scss" scoped>
@use './report.scss';
.shortcuts {
  margin-top: 18rpx;
}
</style>
