<template>
  <view>
    <template v-if="options && !preview && !refreshOptions">
      <text class="label">待办标题</text>
      <input v-model="title" class="field" :disabled="busy" :maxlength="-1" />
      <text class="label">说明</text>
      <textarea v-model="description" class="field" :disabled="busy" :maxlength="-1" />
      <text class="label">执行人</text>
      <view class="choices">
        <button
          v-for="p in options.assignees"
          :key="p.membership_id"
          class="chip"
          :disabled="busy"
          :class="{ selected: owner === p.membership_id }"
          @tap="selectPerson('assignee', p.membership_id)"
        >
          {{ p.name }}
        </button>
      </view>
      <text class="note">{{
        reason('assignee', options.assignee_reason, options.assignees.length)
      }}</text>
      <text class="label">复核人</text>
      <view class="choices">
        <button
          v-for="p in options.reviewers"
          :key="p.membership_id"
          class="chip"
          :disabled="busy"
          :class="{ selected: reviewer === p.membership_id }"
          @tap="selectPerson('reviewer', p.membership_id)"
        >
          {{ p.name }}
        </button>
      </view>
      <text class="note">{{
        reason('reviewer', options.reviewer_reason, options.reviewers.length)
      }}</text>
      <button class="btn" :disabled="busy" @tap="load">刷新候选</button>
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
    <view v-if="preview" class="panel">
      <text class="heading">核对待办</text>
      <view v-for="item in preview.summary.items" :key="item.source_ids[0]">
        <text class="label">{{ actionNames[item.action_type] }} · {{ item.title }}</text>
        <text class="copy">{{ item.description }}</text>
        <text class="label">执行人 · {{ item.assignee.name }}</text>
        <text class="label">复核人 · {{ item.reviewer.name }}</text>
        <text class="note">截止 · {{ beijing(item.deadline_at) }}</text>
      </view>
      <text class="note">{{ tagNames }} · {{ card.free_keywords.join(' · ') }}</text>
      <Photos :images="confirmedImages" />
      <image v-for="f in extra" :key="f.path" :src="f.path" mode="aspectFill" />
      <text v-if="!extra.length && !confirmedImages.length" class="note">不附图</text>
      <button class="btn primary" :disabled="disabled || busy" @tap="submit">确认创建</button>
      <button class="btn" :disabled="busy" @tap="preview = undefined">返回修改</button>
    </view>
    <text v-if="error" class="alert">{{ error }}</text>
    <button
      v-if="!options || refreshOptions"
      class="btn"
      :loading="busy"
      :disabled="busy || disabled"
      @tap="load"
    >
      重新查询候选
    </button>
    <button
      v-else-if="!preview"
      class="btn primary"
      :loading="busy"
      :disabled="
        busy ||
        disabled ||
        reselect ||
        !title.trim() ||
        !description.trim() ||
        !reviewer ||
        !owner ||
        !deadline
      "
      @tap="confirm"
    >
      预览待办
    </button>
    <button class="btn" :disabled="busy" @tap="emit('cancel')">取消</button>
  </view>
</template>
<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  report,
  type MemoCard,
  type Photo,
  type MemoConversion,
  type TaskPreview,
} from '@/api/report';
import { useUserStore } from '@/stores';
import { uploadPrivateImage } from '@/api/files';
import {
  chooseImages,
  compressTemporaryImage,
  imageSize,
  MAX_IMAGES,
  readImage,
} from '@/features/voice/images';
import { RequestError } from '@/types/api';
import { initialChoice, defaultReason, actionNames, beijing, message } from '../report/model';
import Deadline from '../report/Deadline.vue';
import Photos from '../report/Photos.vue';
const props = defineProps<{
  card: MemoCard;
  categoryCode?: string;
  store: string;
  images?: Photo[];
  disabled: boolean;
  suspended?: boolean;
}>();
const emit = defineEmits<{ cancel: []; created: [id?: string]; uncertain: [] }>();
const user = useUserStore(),
  scope = user.draftScope;
const title = ref(props.card.summary),
  description = ref(props.card.summary);
const busy = ref(false),
  error = ref(''),
  reviewer = ref(''),
  owner = ref(''),
  deadline = ref('');
const options = ref<Awaited<ReturnType<typeof report.options>>>();
const refreshOptions = ref(false);
const reselect = ref(false);
function selectPerson(field: 'assignee' | 'reviewer', id: string) {
  if (field === 'assignee') owner.value = id;
  else reviewer.value = id;
  if (owner.value && reviewer.value) {
    reselect.value = false;
    error.value = '';
  }
}
const selected = ref(props.images?.map((p) => p.object_key) ?? []);
const extra = ref<{ path: string; key?: string }[]>([]);
const preview = ref<TaskPreview>();
let payload: MemoConversion;
const confirmedImages = computed(
  () => props.images?.filter((i) => selected.value.includes(i.object_key)) ?? [],
);
const tagNames = computed(() => props.card.tag_items.map((t) => t.name).join(' · '));
function reason(field: 'assignee' | 'reviewer', code: string | undefined, count: number) {
  // 分类字典可能暂时不可用，卡片路由由服务端保存时按同一分类确定。
  let task: '整改' | '筹备' | '' = '';
  if (props.categoryCode === 'PREP') task = '筹备';
  else if (props.categoryCode === 'EQUIPMENT' || props.categoryCode === 'COMPLAINT') task = '整改';
  else if (props.card.routing_target === 'PREP_ACTION') task = '筹备';
  else if (props.card.routing_target === 'STORE_ACTION') task = '整改';
  const hint = defaultReason(field, code, task);
  if (!count) return (hint ? hint + '，' : '') + '暂无合格人选，无法创建';
  if (code === 'OK') return '门店已设置默认人，可改选';
  return hint ? hint + '，请核对人选' : '请手动选择';
}
let active = true,
  creating = false,
  generation = 0,
  epoch = user.viewEpoch;
onUnmounted(() => {
  active = false;
});
watch(
  () => props.suspended,
  (paused) => {
    if (paused) {
      generation++;
      busy.value = false;
      preview.value = undefined;
      refreshOptions.value = true;
      if (creating) emit('uncertain');
      creating = false;
    } else epoch = user.viewEpoch;
  },
);
watch(
  () => props.disabled || props.suspended,
  (blocked) => {
    if (!blocked && refreshOptions.value) void load();
  },
);
async function run(fn: (check: (submitting?: boolean) => void) => Promise<void>) {
  if (busy.value || props.suspended || user.paused) return;
  const request = ++generation;
  function check(submitting = false) {
    user.checkScope(scope);
    if (
      request !== generation ||
      epoch !== user.viewEpoch ||
      user.paused ||
      !active ||
      !props.card.canConvertToAction ||
      (submitting && props.disabled)
    )
      throw new Error('请重新核对卡片');
  }
  busy.value = true;
  error.value = '';
  try {
    check();
    await fn(check);
  } catch (e) {
    if (active && request === generation && epoch === user.viewEpoch) error.value = message(e);
  } finally {
    if (request === generation && !user.paused && !props.suspended) {
      creating = false;
      busy.value = false;
    }
  }
}
function load() {
  return run(readOptions);
}
async function readOptions(check: () => void) {
  const data = await report.options(props.card.id);
  check();
  const previous = options.value;
  const original = owner.value,
    review = reviewer.value;
  options.value = data;
  refreshOptions.value = false;
  owner.value = initialChoice(
    data.assignees,
    data.default_assignee_membership_id,
    previous ? original : undefined,
  );
  reviewer.value = initialChoice(
    data.reviewers,
    data.default_reviewer_membership_id,
    previous ? review : undefined,
  );
  if (!previous) deadline.value = data.default_deadline_at;
  else if (!owner.value || !reviewer.value) {
    reselect.value = false;
    error.value =
      [!owner.value ? '执行人' : '', !reviewer.value ? '复核人' : ''].filter(Boolean).join('、') +
      '需重新选择';
  } else if (reselect.value) error.value = '人选曾失效，请重新点选并核对执行人和复核人';
}
function runWithCandidates(fn: Parameters<typeof run>[0]) {
  return run(async (check) => {
    try {
      await fn(check);
    } catch (e) {
      if (
        !(e instanceof RequestError) ||
        e.statusCode !== 409 ||
        (e.details as { reason?: string })?.reason !== 'CANDIDATE_CHANGED'
      )
        throw e;
      check();
      creating = false;
      preview.value = undefined;
      refreshOptions.value = true;
      reselect.value = true;
      await readOptions(check);
    }
  });
}
onMounted(load);
function choose() {
  return run(async (check) => {
    for (const path of await chooseImages(extra.value.length)) {
      check();
      const compressed = await compressTemporaryImage(path);
      check();
      extra.value.push({ path: compressed });
    }
  });
}
function confirm() {
  if (props.disabled || preview.value || refreshOptions.value || reselect.value) return;
  return runWithCandidates(async (check) => {
    if (
      !title.value.trim() ||
      !description.value.trim() ||
      !reviewer.value ||
      !owner.value ||
      !deadline.value
    )
      return;
    // 直到确认才上传新图。重试保留已核验的对象键，确保请求内容一致。
    const keys = selected.value.filter((key) =>
      props.images?.some((photo) => photo.object_key === key),
    );
    for (const file of extra.value) {
      if (!file.key) {
        const { bytes, contentType } = await readImage(file.path, await imageSize(file.path));
        check(true);
        const key = await uploadPrivateImage('ACTION', contentType, bytes, {
          store_id: props.store,
          operation: 'memo.convert',
          resource_id: props.card.id,
        });
        check(true);
        file.key = key;
      }
      keys.push(file.key);
    }
    check(true);
    payload = {
      title: title.value,
      description: description.value,
      assignee_membership_id: owner.value,
      reviewer_membership_id: reviewer.value,
      deadline_at: deadline.value,
      evidence_image_urls: keys,
    };
    const result = await report.preview('memo.convert', props.card.id, payload);
    check(true);
    preview.value = result;
  });
}
function submit() {
  return runWithCandidates(async (check) => {
    check(true);
    if (!preview.value) return;
    const { confirmation_id, expires_at } = preview.value;
    preview.value = undefined;
    if (expires_at * 1000 <= Date.now()) throw new Error('预览过期，请重新核对');
    creating = true;
    try {
      const result = await report.convert(props.card.id, { ...payload, confirmation_id });
      check(true);
      emit('created', 'receipt_only' in result ? undefined : result.id);
    } catch (e) {
      if (e instanceof RequestError && [400, 409, 422, 429].includes(e.statusCode)) throw e;
      check();
      refreshOptions.value = true;
      emit('uncertain');
      throw e;
    }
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
