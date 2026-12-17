<template>
  <view class="page">
    <text class="title">语音流 POC</text>
    <text class="info">{{ phase }} · {{ frames }} 帧 · {{ bytes }} 字节</text>
    <button :disabled="busy" @tap="start">开始 / 继续录音</button>
    <button :disabled="phase !== 'recording'" @tap="stop">停止并等待最终文字</button>
    <textarea
      v-model="text"
      :disabled="busy"
      placeholder="实时转写，可在停止后编辑"
      @blur="saveDraft"
    />
    <button :disabled="busy" @tap="restoreDraft">恢复上次文字草稿</button>
    <text class="info">{{ message }}</text>
    <text class="info"
      >中断前尚未转写的语音需要重说。本页只验证采集、转写和草稿，不提交业务记录。</text
    >
  </view>
</template>

<script setup lang="ts">
import { onUnmounted } from 'vue';
import { onHide, onUnload } from '@dcloudio/uni-app';
import { setRecordingInterruptListener } from '@/features/voice/pcm-recorder';
import { useVoicePoc } from '@/features/voice/use-voice-poc';

const {
  text,
  message,
  phase,
  busy,
  frames,
  bytes,
  start,
  stop,
  interrupt,
  saveDraft,
  restoreDraft,
} = useVoicePoc();
setRecordingInterruptListener(() => {
  if (busy.value) interrupt();
});
onHide(interrupt);
onUnload(interrupt);
onUnmounted(() => {
  setRecordingInterruptListener(undefined);
});
</script>

<style scoped>
.page {
  padding: 32rpx;
}
.title {
  display: block;
  font-size: 36rpx;
  margin-bottom: 24rpx;
}
.info {
  display: block;
  margin: 24rpx 0;
  color: #64748b;
}
button {
  margin-bottom: 20rpx;
}
textarea {
  box-sizing: border-box;
  width: 100%;
  height: 460rpx;
  padding: 24rpx;
  background: white;
}
</style>
