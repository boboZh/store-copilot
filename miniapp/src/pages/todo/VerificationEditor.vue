<template>
  <view class="panel">
    <text class="heading">{{ heading }}</text>
    <template v-if="submitting">
      <text class="note">{{
        prep ? '请填写筹备完成说明，可附照片。' : '至少上传一张整改后照片，并填写整改说明。'
      }}</text>
      <view class="photo-grid">
        <view v-for="(file, index) in photos" :key="file.path" class="thumbnail">
          <image :src="file.path" mode="aspectFill" @tap="preview(file.path)" />
          <button
            class="remove-photo"
            hover-class="remove-photo-pressed"
            :aria-label="'移除第' + (index + 1) + '张图片'"
            :disabled="locked"
            @tap.stop="photos.splice(index, 1)"
          >
            <view class="close-icon" />
          </button>
        </view>
        <button
          v-if="photos.length < MAX_IMAGES"
          class="add-photo"
          :disabled="locked"
          @tap="choose"
        >
          <text class="add-icon">＋</text>
          添加照片
        </button>
      </view>
    </template>
    <text class="label">{{
      submitting ? (prep ? '完成说明' : '整改说明') : prep ? '复核意见' : '验收意见'
    }}</text>
    <textarea
      v-model="text"
      class="field"
      :maxlength="-1"
      :disabled="locked"
      :placeholder="
        submitting
          ? prep
            ? '说明已完成的筹备工作'
            : '说明已完成的整改内容'
          : '填写通过意见或需要重改的原因'
      "
    />
    <text v-if="error" class="alert">{{ error }}</text>
    <SubscribeHint
      v-if="submitting && !prep"
      ref="subscription"
      hide-hint
      operation="action.rectify.execute"
    />
    <button v-if="submitting && prep" class="btn primary" :disabled="!ready" @tap="submit">
      提交复核
    </button>
    <view v-else-if="!submitting" class="choices">
      <button class="btn danger" :disabled="!ready" @tap="decide('reject')">打回重改</button>
      <button class="btn primary" :disabled="!ready" @tap="decide('approve')">
        {{ prep ? '复核通过' : '验收通过' }}
      </button>
    </view>
  </view>
</template>
<script setup lang="ts">
import SubscribeHint from '../report/SubscribeHint.vue';
import { computed, onBeforeUnmount, ref } from 'vue';
import { useUserStore } from '@/stores';
import { uploadPrivateImage } from '@/api/files';
import {
  chooseImages,
  compressTemporaryImage,
  imageSize,
  MAX_IMAGES,
  readImage,
} from '@/features/voice/images';
import { message } from '../report/model';
import type { Decision } from './verification';

const subscription = ref<InstanceType<typeof SubscribeHint>>();
const props = defineProps<{
  taskId: string;
  storeId: string;
  submitting: boolean;
  disabled: boolean;
  prep: boolean;
}>();
const emit = defineEmits<{ save: [decision: Decision] }>();
const heading = computed(() =>
  props.prep
    ? props.submitting
      ? '提交筹备说明'
      : '复核筹备结果'
    : props.submitting
      ? '提交整改'
      : '验收最新结果',
);
const user = useUserStore(),
  scope = user.draftScope;
const photos = ref<{ path: string; key?: string }[]>([]);
const text = ref(''),
  error = ref(''),
  preparing = ref(false);
const locked = computed(() => props.disabled || preparing.value);
const ready = computed(
  () =>
    !locked.value &&
    !!text.value.trim() &&
    (!props.submitting || props.prep || photos.value.length > 0),
);
let mounted = true;
onBeforeUnmount(() => {
  mounted = false;
});
function check() {
  user.checkScope(scope);
  if (!mounted || props.disabled) throw new Error('待办已刷新，请重新核对');
}
function preview(current: string) {
  uni.previewImage({ current, urls: photos.value.map((file) => file.path) });
}
async function choose() {
  if (locked.value) return;
  preparing.value = true;
  error.value = '';
  try {
    // 系统相册可能触发页面隐藏与刷新，保留同一任务、同一轮次的输入。
    for (const path of await chooseImages(photos.value.length)) {
      const compressed = await compressTemporaryImage(path);
      user.checkScope(scope);
      if (!mounted) return;
      photos.value.push({ path: compressed });
    }
  } catch (e) {
    error.value = message(e);
  } finally {
    preparing.value = false;
  }
}
async function submit() {
  if (!ready.value || !props.submitting) return;
  preparing.value = true;
  error.value = '';
  try {
    check();
    if (!props.prep) subscription.value?.request();
    const keys: string[] = [];
    for (const file of photos.value) {
      if (!file.key) {
        const { bytes, contentType } = await readImage(file.path, await imageSize(file.path));
        check();
        file.key = await uploadPrivateImage('ACTION', contentType, bytes, {
          store_id: props.storeId,
          resource_id: props.taskId,
          operation: props.prep ? 'action.prep.execute' : 'action.rectify.execute',
        });
      }
      keys.push(file.key);
    }
    check();
    emit('save', {
      operation: props.prep ? 'submit-prep' : 'submit-verify',
      body: { content_text: text.value.trim(), image_urls: keys },
    });
  } catch (e) {
    error.value = message(e);
  } finally {
    preparing.value = false;
  }
}
function decide(operation: 'approve' | 'reject') {
  if (ready.value && !props.submitting)
    emit('save', { operation, body: { content_text: text.value.trim() } });
}
defineExpose({ ready, submit });
</script>
<style scoped lang="scss">
@use '../report/report.scss';
@use '../report/photo-grid.scss';
.field {
  box-sizing: border-box;
}
.btn {
  flex: 1;
}
</style>
