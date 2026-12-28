<template>
  <view class="panel">
    <text class="heading">{{ reviewing ? '复盘结论 · 必填' : '追加进展' }}</text>
    <button
      v-if="canReview && item.allowed_operations.includes('action.plan.progress')"
      class="chip"
      :disabled="disabled || voice.busy"
      @tap="toggle"
    >
      {{ reviewing ? '追加进展' : '返回复盘' }}
    </button>
    <text v-if="voice.draftError" class="alert">{{ voice.draftError }}</text>
    <button v-if="voice.draftError" class="btn" @tap="voice.checkDraft()">重试读取草稿</button>
    <template v-else-if="voice.hasPendingDraft">
      <text class="copy">{{ voice.pendingDraft }}</text>
      <button class="btn" @tap="voice.restoreDraft()">
        {{ reviewing ? '恢复复盘草稿' : '恢复进展草稿' }}
      </button>
    </template>
    <template v-else>
      <textarea
        v-model="voice.text"
        class="field"
        :placeholder="reviewing ? '填写复盘结论' : '写下最新进展'"
        :maxlength="-1"
        :disabled="disabled || voice.busy"
        @blur="voice.saveDraft()"
      />
      <view class="choices">
        <button v-if="voice.phase === 'recording'" class="btn" @tap="voice.stop()">停止录音</button>
        <button v-else-if="voice.phase === 'connecting'" class="btn" @tap="voice.interrupt()">
          取消连接
        </button>
        <button
          v-else
          class="btn"
          :disabled="disabled || voice.busy || !app.isConnected"
          @tap="voice.start()"
        >
          {{ voice.busy ? '转写中…' : '语音转文字' }}
        </button>
        <button
          v-if="!reviewing"
          class="btn primary"
          :disabled="disabled || voice.busy || !voice.text.trim() || !app.isConnected"
          @tap="submit"
        >
          提交进展
        </button>
      </view>
      <template v-if="reviewing">
        <view v-if="!deferring" class="choices">
          <button class="btn" :disabled="!ready" @tap="finish(false)">完成</button>
          <button v-if="canDefer" class="btn" :disabled="!ready" @tap="deferring = true">
            延期
          </button>
          <button
            v-if="item.allowed_operations.includes('action.plan.create')"
            class="btn"
            :disabled="!ready"
            @tap="finish(true)"
          >
            完成并新建下一轮
          </button>
        </view>
        <template v-else-if="canDefer">
          <Deadline :value="date" :disabled="disabled" review @change="date = $event" />
          <text v-if="date && !later" class="alert">新复盘时间须晚于原期限</text>
          <text class="label">延期原因 · 必填</text>
          <textarea
            v-model="reason"
            class="field"
            :disabled="disabled"
            :maxlength="-1"
            placeholder="说明为何需要延期"
          />
          <view class="choices">
            <button class="btn" :disabled="disabled" @tap="deferring = false">取消</button>
            <button class="btn primary" :disabled="!ready || !later || !reason.trim()" @tap="defer">
              确认延期
            </button>
          </view>
        </template>
      </template>
    </template>
    <text v-if="!app.isConnected" class="note">联网后可提交进展</text>
    <text v-if="voice.message" class="note">{{ voice.message }}</text>
    <text v-if="voice.warning" class="alert">{{ voice.warning }}</text>
  </view>
</template>
<script setup lang="ts">
import Deadline from '../report/Deadline.vue';
import type { Change } from './responsibility';
import { onBeforeUnmount, reactive, computed, ref } from 'vue';
import { useUserStore, useAppStore } from '@/stores';
import { appConfig } from '@/config';
import type { Action } from '@/api/report';
import { useVoiceInput } from '@/features/voice/use-voice-input';
import { setRecordingInterruptListener } from '@/features/voice/pcm-recorder';

const props = defineProps<{
  item: Action;
  disabled: boolean;
  canReview: boolean;
  reviewing: boolean;
}>();
const emit = defineEmits<{
  save: [text: string];
  toggle: [];
  finish: [text: string, next: boolean];
  defer: [input: Change];
}>();
const user = useUserStore();
const app = useAppStore();
const session = user.draftScope;
const epoch = user.viewEpoch;
const draftKey = [
  props.reviewing ? 'sc_review' : 'sc_progress',
  user.partition,
  props.item.store_id,
  'A',
  props.reviewing ? 'action.plan.review' : 'action.plan.progress',
  props.item.id,
  ...(props.reviewing ? [props.item.deadline_at] : []),
].join(':');
let mounted = true;
const voice = reactive(
  useVoiceInput({
    url: appConfig.voiceUrl,
    draftKey,
    headers: {
      'X-Store-Id': props.item.store_id,
      'X-Workstream': 'A',
      'X-Operation': props.reviewing ? 'action.plan.review' : 'action.plan.progress',
      'X-Resource-Id': props.item.id,
      'X-Session-Ref': user.profile!.sessionRef,
      'X-Context-Version': user.profile!.contextVersion,
    },
    async authorization() {
      user.checkScope(session);
      user.checkView(epoch);
      const token = await user.accessToken();
      user.checkScope(session);
      user.checkView(epoch);
      if (!mounted) throw new Error('请重新进入待办');
      return 'Bearer ' + token;
    },
  }),
);
voice.checkDraft();
wx.onAppHide(voice.pauseDraft);
const detach = setRecordingInterruptListener(voice.pauseDraft);
onBeforeUnmount(() => {
  mounted = false;
  wx.offAppHide(voice.pauseDraft);
  detach();
  voice.release();
});
const reason = ref(''),
  date = ref(''),
  deferring = ref(false);
const canDefer = computed(() => 'canDefer' in props.item && props.item.canDefer === true);
const ready = computed(
  () =>
    props.reviewing &&
    props.canReview &&
    !props.disabled &&
    !voice.busy &&
    !!voice.text.trim() &&
    app.isConnected,
);
const later = computed(
  () =>
    !!date.value &&
    !!props.item.deadline_at &&
    Date.parse(date.value) > Date.parse(props.item.deadline_at),
);
function toggle() {
  if (!voice.busy && !props.disabled) {
    if (!voice.hasPendingDraft) voice.saveDraft();
    emit('toggle');
  }
}
function finish(next: boolean) {
  if (!ready.value) return;
  voice.saveDraft();
  emit('finish', voice.text.trim(), next);
}
function defer() {
  if (!ready.value || !later.value || !reason.value.trim() || !canDefer.value) return;
  emit('defer', {
    operation: 'defer',
    body: {
      deadline_at: date.value,
      review_conclusion: voice.text.trim(),
      reason: reason.value.trim(),
    },
  });
}
function submit() {
  if (props.disabled || voice.busy || !voice.text.trim()) return;
  voice.saveDraft();
  emit('save', voice.text);
}
defineExpose({ draftKey, clear: voice.discardDraft });
</script>
<style lang="scss" scoped>
@use '../report/report.scss';
.field {
  margin-top: 24rpx;
  box-sizing: border-box;
  border-color: #7a928d;
}
</style>
