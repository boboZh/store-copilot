<template>
  <view class="page">
    <view v-if="draftError" class="card">
      <text class="hint">{{ draftError }}</text>
      <button class="primary" @tap="checkDraft">重新读取草稿</button>
    </view>
    <view v-else-if="pendingDraft" class="card">
      <text class="title">上次的录音草稿</text>
      <text class="preview">{{ pendingDraft.slice(0, 80) }}</text>
      <button class="primary" @tap="restoreDraft">恢复文字</button>
      <button class="secondary" @tap="confirmDiscard">丢弃草稿</button>
    </view>
    <view v-else class="card">
      <view class="row">
        <text class="title">{{ labels[phase] }}</text>
        <text class="duration">{{ elapsed }}</text>
      </view>
      <text v-if="switchingBackup" class="hint">正在连接备用模型</text>
      <text v-else-if="busy && usingBackup" class="hint">正在使用备用模型</text>
      <textarea
        v-model="text"
        :disabled="busy"
        :maxlength="-1"
        placeholder="录音时会实时显示文字，停止后可修改"
        @blur="saveDraft"
      />
      <button v-if="phase === 'recording'" class="stop" @tap="stop">停止录音</button>
      <button v-else-if="phase === 'connecting'" @tap="interrupt">取消连接</button>
      <button v-else class="primary" :loading="busy" :disabled="busy" @tap="start">
        {{ busy ? '等待最终文字' : text ? '继续录音' : '开始录音' }}
      </button>
      <text class="meta">{{ frames }} 帧 · {{ bytes }} 字节 · {{ text.length }} 字</text>
      <text class="meta">
        首字 {{ firstTextMs ?? '—' }} ms · 预览间隔 {{ previewIntervalMs ?? '—' }} ms
      </text>
      <text class="meta">
        待发送 {{ queuedMs }} ms · 峰值 {{ peakQueuedMs }} ms · 收尾 {{ finishMs ?? '—' }} ms
      </text>
    </view>
    <text v-if="message" class="hint">{{ message }}</text>
    <text v-if="warning" class="warning">{{ warning }}</text>
    <text class="meta">草稿只在本机保存文字。来电或切到后台会停止录音，尚未转写的内容需补录。</text>
  </view>
</template>

<script setup lang="ts">
import { computed, onUnmounted } from 'vue';
import { onHide, onShow, onUnload } from '@dcloudio/uni-app';
import { setRecordingInterruptListener } from '@/features/voice/pcm-recorder';
import { useVoicePoc } from '@/features/voice/use-voice-poc';

const {
  text,
  message,
  warning,
  phase,
  busy,
  frames,
  bytes,
  queuedMs,
  peakQueuedMs,
  firstTextMs,
  previewIntervalMs,
  finishMs,
  switchingBackup,
  usingBackup,
  start,
  stop,
  interrupt,
  saveDraft,
  checkDraft,
  draftError,
  pendingDraft,
  restoreDraft,
  discardDraft,
} = useVoicePoc();

const labels = {
  idle: '语音录入',
  connecting: '正在连接和授权',
  recording: '正在录音',
  finishing: '正在整理文字',
};
const elapsed = computed(() => {
  const seconds = Math.floor(bytes.value / 32000);
  return [Math.floor(seconds / 60), seconds % 60].map((n) => String(n).padStart(2, '0')).join(':');
});

function confirmDiscard() {
  uni.showModal({
    title: '丢弃上次草稿？',
    content: '删除后无法恢复。',
    confirmText: '丢弃',
    success: ({ confirm }) => {
      if (confirm) discardDraft();
    },
  });
}

const removeListener = setRecordingInterruptListener(() => {
  if (busy.value) interrupt();
});
wx.onAppHide(interrupt);
onShow(checkDraft);
onHide(interrupt);
onUnload(interrupt);
onUnmounted(() => {
  wx.offAppHide(interrupt);
  removeListener();
});
</script>

<style scoped lang="scss">
.page {
  padding: 32rpx 32rpx calc(48rpx + env(safe-area-inset-bottom));
}
.card {
  padding: 32rpx;
  background: $sc-bg-card;
  border-radius: $sc-radius-lg;
}
.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.title {
  font-size: 34rpx;
  font-weight: 600;
}
.duration {
  color: $sc-primary;
  font-variant-numeric: tabular-nums;
}
.hint,
.warning,
.meta,
.preview {
  display: block;
  margin-top: 24rpx;
  word-break: break-all;
}
.meta {
  color: $sc-text-secondary;
  font-size: 24rpx;
}
.warning {
  color: $sc-danger;
}
button {
  margin-top: 24rpx;
  border-radius: $sc-radius-md;
  font-size: 30rpx;
  min-height: 48px;
  color: $sc-text-primary;
  background: $sc-bg-card;
  border: 1px solid $sc-control-border;
}
button::after {
  border: none;
}
.stop {
  color: white;
  background: $sc-danger;
  border-color: $sc-danger;
}
button[disabled] {
  color: $sc-disabled-ink;
  background: $sc-disabled;
  border-color: $sc-disabled;
}
.primary {
  color: white;
  border-color: $sc-primary;
  background: $sc-primary;
}
textarea {
  width: 100%;
  height: 480rpx;
  margin-top: 24rpx;
  padding: 24rpx;
  font-size: 32rpx;
  line-height: 1.7;
  background: $sc-subtle;
  border: 1px solid $sc-control-border;
  border-radius: $sc-radius-md;
}
</style>
