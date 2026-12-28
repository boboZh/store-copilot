<template>
  <view class="record">
    <text class="title">{{ item.storeName }} · {{ item.imageCount }} 张图片</text>
    <text class="content">{{ item.text }}</text>
    <view class="actions">
      <picker
        v-if="people.length"
        :disabled="disabled || !app.isConnected"
        :range="names"
        :value="0"
        @change="choose"
      >
        <view class="choice">选择新接收人 ›</view>
      </picker>
      <button v-else :disabled="disabled || !app.isConnected" :loading="loading" @tap="load">
        {{ app.isConnected ? '改选接收人' : '联网后改选' }}
      </button>
      <button class="discard" :disabled="disabled" @tap="confirm()">舍弃</button>
    </view>
    <text v-if="error" class="error">{{ error }}</text>
  </view>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';
import { report, type Person } from '@/api/report';
import { useVoiceQueue } from '@/features/voice/queue';
import { useAppStore } from '@/stores';

type Correction = ReturnType<typeof useVoiceQueue>['corrections'][number];
const props = defineProps<{ item: Correction }>();
const queue = useVoiceQueue();
const app = useAppStore();
const people = ref<Person[]>([]);
const names = computed(() => ['请选择接收人', ...people.value.map((person) => person.name)]);
const loading = ref(false);
const disabled = computed(() => loading.value || queue.syncing || !!queue.storageError);
const error = ref('');
let disposed = false;
onUnmounted(() => {
  disposed = true;
});

function current(item: Correction) {
  return (
    !disposed && queue.corrections.some((row) => row.id === item.id && row.scope === item.scope)
  );
}

async function load() {
  const item = props.item;
  if (disabled.value || !app.isConnected || !current(item)) return;
  loading.value = true;
  error.value = '';
  try {
    // 同一企业可有多家门店的待处理记录，候选人必须来自录入时的门店。
    const list = await report.receivers(item.store);
    if (!current(item)) return;
    if (!list.length) error.value = '本店暂无可选接收人，请稍后重试';
    people.value = list;
  } catch {
    if (current(item)) error.value = '接收人加载失败，请重试';
  } finally {
    loading.value = false;
  }
}

function choose(event: { detail: { value: string | number } }) {
  const person = people.value[Number(event.detail.value) - 1];
  if (person && app.isConnected) confirm(person);
}

function confirm(person?: Person) {
  const item = props.item;
  if (disabled.value || !current(item)) return;
  uni.showModal({
    title: person ? '改选接收人并重发？' : '舍弃这条记事？',
    content: person
      ? '将原文和图片重新发送到' + item.storeName + '，指定接收人为' + person.name + '。'
      : '将删除保存在本机的文字和图片，舍弃后无法恢复。',
    confirmText: person ? '重发' : '舍弃',
    success: async (result) => {
      if (!result.confirm || !current(item)) return;
      try {
        if (person) await queue.resend(item.id, item.scope, person.membership_id);
        else queue.discard(item.id, item.scope);
      } catch (reason) {
        if (current(item)) error.value = reason instanceof Error ? reason.message : '请重试';
      }
    },
  });
}
</script>

<style scoped lang="scss">
.record {
  margin-top: 24rpx;
  padding-top: 24rpx;
  border-top: 1rpx solid #d6e2df;
}
.title,
.content,
.error {
  display: block;
  font-size: 28rpx;
  margin-bottom: 12rpx;
}
.title {
  font-weight: 600;
}
.content {
  white-space: pre-wrap;
  color: #526b67;
}
.actions {
  display: flex;
  gap: 16rpx;
  align-items: center;
}
.choice,
button {
  margin: 0;
  min-height: 48px;
  padding: 20rpx 28rpx;
  font-size: 28rpx;
  line-height: 1.5;
  border-radius: 20rpx;
  background: #e0f6ef;
  color: #006e61;
}
button::after {
  border: none;
}
.error,
.discard {
  color: #b12c36;
  background: white;
}
</style>
