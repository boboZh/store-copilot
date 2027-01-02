<template>
  <view>
    <template v-if="options && !refreshOptions">
      <text class="label">待办标题</text>
      <view class="field title-field" :class="{ inactive: busy }">
        <input v-model="title" class="title-input" :disabled="busy" :maxlength="-1" />
      </view>
      <text class="label">说明</text>
      <textarea v-model="description" class="field" :disabled="busy" :maxlength="-1" />
      <view v-for="role in roles" :key="role.field">
        <text class="label">{{ role.label }}</text>
        <button
          class="field person-field"
          :disabled="busy || !role.people.length"
          @tap="picking = role.field"
        >
          <text class="person-name">{{ role.name || '请选择' + role.label }}</text>
          <text>›</text>
        </button>
        <text class="note">{{ reason(role.field, role.code, role.people.length) }}</text>
      </view>
      <view v-if="activeRole" class="backdrop" @tap="picking = undefined" @touchmove.stop.prevent>
        <view class="people-panel" @tap.stop>
          <text class="heading">选择{{ activeRole.label }}</text>
          <scroll-view
            scroll-y
            class="people-list"
            :style="{ height: activeRole.people.length * 48 + 'px' }"
            :scroll-into-view="'person-' + activeRole.index"
          >
            <button
              v-for="(person, index) in activeRole.people"
              :id="'person-' + index"
              :key="person.membership_id"
              class="btn person-row"
              :class="{ selected: index === activeRole.index }"
              :disabled="busy"
              @tap="pick(person.membership_id)"
            >
              <text>{{ person.name }}</text>
              <text v-if="index === activeRole.index">✓</text>
            </button>
          </scroll-view>
          <button class="btn" @tap="picking = undefined">取消</button>
        </view>
      </view>
      <button class="btn" :loading="pending === 'options'" :disabled="busy" @tap="load">
        刷新候选
      </button>
      <Deadline :value="deadline" :disabled="busy" @change="deadline = $event" />
      <text class="label">待办证据 · 可不附图</text>
      <Photos
        v-if="images?.length"
        :images="images"
        overlay-checkbox
        :selected="selected"
        :disabled="busy"
        @change="selected = $event"
      />
      <view class="photo-grid">
        <view v-for="(file, i) in extra" :key="file.path" class="thumbnail">
          <image :src="file.path" mode="aspectFill" />
          <button
            class="remove-photo"
            hover-class="remove-photo-pressed"
            :aria-label="'移除第' + (i + 1) + '张另传图片'"
            :disabled="busy"
            @tap.stop="extra.splice(i, 1)"
          >
            <view class="close-icon" />
          </button>
        </view>
        <button
          v-if="extra.length < MAX_IMAGES"
          class="add-photo"
          :loading="pending === 'images'"
          :disabled="busy"
          @tap="choose"
        >
          <text v-if="pending !== 'images'" class="add-icon">＋</text>
          另传图片
        </button>
      </view>
    </template>
    <text v-if="error" class="alert">{{ error }}</text>
    <button
      v-if="!options || refreshOptions"
      class="btn"
      :loading="pending === 'options'"
      :disabled="busy || disabled"
      @tap="load"
    >
      重新查询候选
    </button>
    <button
      v-else
      class="btn primary"
      :loading="pending === 'create'"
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
      确认创建
    </button>
    <button class="btn" :disabled="busy" @tap="emit('cancel')">取消</button>
  </view>
</template>
<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { report, type MemoCard, type Photo, type MemoConversion } from '@/api/report';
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
import { initialChoice, defaultReason, message } from '../report/model';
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
type Operation = 'options' | 'images' | 'create';
const pending = ref<Operation>();
const busy = computed(() => pending.value !== undefined);
const error = ref(''),
  reviewer = ref(''),
  owner = ref(''),
  deadline = ref('');
const options = ref<Awaited<ReturnType<typeof report.options>>>();
const refreshOptions = ref(false);
const reselect = ref(false);
type Role = 'assignee' | 'reviewer';
const picking = ref<Role>();
const roles = computed(() => {
  const data = options.value;
  if (!data) return [];
  return [
    {
      field: 'assignee' as const,
      label: '执行人',
      people: data.assignees,
      code: data.assignee_reason,
      id: owner.value,
    },
    {
      field: 'reviewer' as const,
      label: '复核人',
      people: data.reviewers,
      code: data.reviewer_reason,
      id: reviewer.value,
    },
  ].map((role) => {
    const index = role.people.findIndex((person) => person.membership_id === role.id);
    return { ...role, index, name: role.people[index]?.name };
  });
});
const activeRole = computed(() => roles.value.find((role) => role.field === picking.value));
function pick(id: string) {
  if (!picking.value || busy.value) return;
  selectPerson(picking.value, id);
  picking.value = undefined;
}
function selectPerson(field: Role, id: string) {
  if (field === 'assignee') owner.value = id;
  else reviewer.value = id;
  if (owner.value && reviewer.value) {
    reselect.value = false;
    error.value = '';
  }
}
const selected = ref(props.images?.map((p) => p.object_key) ?? []);
const extra = ref<{ path: string; key?: string }[]>([]);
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
      picking.value = undefined;
      generation++;
      pending.value = undefined;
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
type OperationHandler = (check: (submitting?: boolean) => void) => Promise<void>;
async function run(operation: Operation, fn: OperationHandler) {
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
  pending.value = operation;
  error.value = '';
  try {
    check();
    await fn(check);
  } catch (e) {
    if (active && request === generation && epoch === user.viewEpoch) error.value = message(e);
  } finally {
    if (request === generation && !user.paused && !props.suspended) {
      creating = false;
      pending.value = undefined;
    }
  }
}
function load() {
  return run('options', readOptions);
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
function runWithCandidates(fn: OperationHandler) {
  return run('create', async (check) => {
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
      refreshOptions.value = true;
      reselect.value = true;
      await readOptions(check);
    }
  });
}
onMounted(load);
function choose() {
  return run('images', async (check) => {
    for (const path of await chooseImages(extra.value.length)) {
      check();
      const compressed = await compressTemporaryImage(path);
      check();
      extra.value.push({ path: compressed });
    }
  });
}
function confirm() {
  if (props.disabled || refreshOptions.value || reselect.value) return;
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
    const payload: MemoConversion = {
      title: title.value,
      description: description.value,
      assignee_membership_id: owner.value,
      reviewer_membership_id: reviewer.value,
      deadline_at: deadline.value,
      evidence_image_urls: keys,
    };
    // 同一次点击内获取服务端确认凭据，使用同一份表单数据创建。
    const { confirmation_id, expires_at } = await report.preview(
      'memo.convert',
      props.card.id,
      payload,
    );
    check(true);
    if (expires_at * 1000 <= Date.now()) throw new Error('确认已过期，请重新点击确认创建');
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
@use '../report/photo-grid.scss';
.title-field {
  padding: 0 22rpx;
}
.title-field.inactive {
  background: $sc-disabled;
  border-color: $sc-disabled;
}
.title-input {
  display: block;
  width: 100%;
  min-width: 0;
  height: 1.5em;
  line-height: 1.5;
  padding: 0;
  font-size: 32rpx;
}
.person-field,
.person-row {
  justify-content: space-between;
  gap: 16rpx;
  text-align: left;
}
.person-name {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.backdrop {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  z-index: 100;
  display: flex;
  align-items: flex-end;
  background: rgba(10, 32, 30, 0.4);
}
.people-panel {
  width: 100%;
  padding: 32rpx 32rpx calc(24rpx + env(safe-area-inset-bottom));
  background: white;
  border-radius: 32rpx 32rpx 0 0;
}
.people-list {
  display: block;
  max-height: 50vh;
  margin-top: 20rpx;
}
.person-row {
  margin: 0;
  border: none;
  font-weight: normal;
  font-size: 32rpx;
}
</style>
