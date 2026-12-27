<template>
  <view>
    <template v-if="options">
      <text class="label">待办标题</text>
      <input v-model="title" class="field" :disabled="busy" :maxlength="-1" />
      <text class="label">说明</text>
      <textarea v-model="description" class="field" :disabled="busy" :maxlength="-1" />
      <text class="label">责任人</text>
      <view class="choices">
        <button
          v-for="p in options.assignees"
          :key="p.user_id"
          class="chip"
          :disabled="busy"
          :class="{ selected: owner === p.user_id }"
          @tap="owner = p.user_id"
        >
          {{ p.name }}
        </button>
      </view>
      <Deadline :value="deadline" :disabled="busy" @change="deadline = $event" />
      <text class="label">待办证据 · 可不附图</text>
      <Photos
        v-if="images?.length"
        :images="images"
        :selected="selected"
        :disabled="busy"
        @change="selected = $event"
      />
      <view class="choices">
        <view v-for="(file, i) in extra" :key="file.path">
          <image :src="file.path" mode="aspectFill" />
          <button class="chip" :disabled="busy" @tap="extra.splice(i, 1)">移除</button>
        </view>
      </view>
      <button v-if="extra.length < MAX_IMAGES" class="btn" :disabled="busy" @tap="choose">
        ＋ 另传图片
      </button>
    </template>
    <text v-if="error" class="alert">{{ error }}</text>
    <button v-if="!options" class="btn" :loading="busy" :disabled="busy" @tap="load">
      重新查询候选
    </button>
    <button
      v-else
      class="btn primary"
      :loading="busy"
      :disabled="busy || disabled || !title.trim() || !description.trim() || !owner || !deadline"
      @tap="confirm"
    >
      确认创建
    </button>
    <button class="btn" :disabled="busy" @tap="emit('cancel')">取消</button>
  </view>
</template>
<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { report, type MemoCard, type Photo } from '@/api/report';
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
import Deadline from '../report/Deadline.vue';
import Photos from '../report/Photos.vue';
const props = defineProps<{ card: MemoCard; images?: Photo[]; disabled: boolean }>();
const emit = defineEmits<{ cancel: []; created: [id: string] }>();
const user = useUserStore(),
  scope = user.draftScope;
const title = ref(props.card.summary),
  description = ref(props.card.summary);
const busy = ref(false),
  error = ref(''),
  owner = ref(''),
  deadline = ref('');
const options = ref<Awaited<ReturnType<typeof report.options>>>();
const selected = ref(props.images?.map((p) => p.object_key) ?? []);
const extra = ref<{ path: string; key?: string }[]>([]);
let active = true;
onUnmounted(() => {
  active = false;
});
function check(submitting = false) {
  user.checkScope(scope);
  if (!active || !props.card.canConvertToAction || (submitting && props.disabled))
    throw new Error('请重新核对卡片');
}
async function run(fn: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    check();
    await fn();
  } catch (e) {
    error.value = message(e);
  } finally {
    busy.value = false;
  }
}
function load() {
  return run(async () => {
    const data = await report.options(props.card.id);
    options.value = data;
    owner.value = data.default_assignee_user_id;
    deadline.value = data.default_deadline_at;
  });
}
onMounted(load);
function choose() {
  return run(async () => {
    for (const path of await chooseImages(extra.value.length)) {
      check();
      extra.value.push({ path: await compressTemporaryImage(path) });
    }
  });
}
function confirm() {
  if (props.disabled) return;
  return run(async () => {
    if (!title.value.trim() || !description.value.trim() || !owner.value || !deadline.value) return;
    // 直到确认才上传新图。重试保留已核验的对象键，确保请求内容一致。
    const keys = selected.value.filter((key) =>
      props.images?.some((photo) => photo.object_key === key),
    );
    for (const file of extra.value) {
      if (!file.key) {
        const { bytes, contentType } = await readImage(file.path, await imageSize(file.path));
        check(true);
        file.key = await uploadPrivateImage('ACTION', contentType, bytes);
      }
      keys.push(file.key);
    }
    check(true);
    const result = await report.convert(props.card.id, {
      title: title.value,
      description: description.value,
      assignee_user_id: owner.value,
      deadline_at: deadline.value,
      evidence_image_urls: keys,
    });
    emit('created', result.id);
  });
}
</script>
<style scoped lang="scss">
@use '../report/report.scss';
image {
  width: 166rpx;
  height: 166rpx;
  border-radius: 20rpx;
}
</style>
