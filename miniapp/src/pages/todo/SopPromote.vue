<template>
  <status-badge
    v-if="source?.promotedSopId"
    label="已提报 SOP"
    tone="info"
    icon="clipboard-check"
  />
  <view v-else-if="canPropose && (alert || source?.canPromoteToSop)">
    <template v-if="!editing">
      <button v-if="source" class="btn" :disabled="disabled || loading" @tap="open()">
        提报 SOP 建议
      </button>
      <button
        v-if="alert || source?.hitHighFrequency"
        class="btn primary"
        :loading="loading"
        :disabled="disabled || loading"
        @tap="choose"
      >
        提报高频问题
      </button>
      <button
        v-for="item in options"
        :key="item.tag_item_id"
        class="btn"
        :disabled="disabled"
        @tap="open(item)"
      >
        {{ item.tag_name }} · {{ item.store_count }} 店 {{ item.hit_count }} 次
      </button>
    </template>
    <template v-else-if="preview">
      <text class="heading">请核对 SOP 建议</text>
      <text v-if="selected" class="note"
        >{{ selected.tag_name }} · {{ selected.store_count }} 家门店 ·
        {{ selected.hit_count }} 次</text
      >
      <text v-else class="note">单条{{ kind === 'MEMO_CARD' ? '客诉' : '整改' }} · 1 家门店</text>
      <text class="label">{{ preview.item.title }}</text>
      <text class="copy">{{ preview.item.description }}</text>
      <text class="note"
        >执行人 · {{ preview.item.assignee.name }} · 复核人 · {{ preview.item.reviewer.name }}</text
      >
      <text class="note">无截止时间，确认后生成一条待办</text>
      <view class="choices">
        <button class="btn" :disabled="disabled" @tap="preview = undefined">返回修改</button>
        <button class="btn primary" :disabled="disabled" @tap="confirm">确认提报</button>
      </view>
    </template>
    <template v-else>
      <text class="label">{{ selected ? selected.tag_name : '单条提报' }}</text>
      <text v-if="selected" class="note"
        >合并管辖内 {{ selected.store_count }} 家门店的 {{ selected.hit_count }} 次事件</text
      >
      <text class="label">建议标题（必填）</text>
      <input
        v-model="title"
        class="field"
        :maxlength="-1"
        :disabled="disabled"
        placeholder="需要改进哪项标准？"
      />
      <text class="label">优化建议（必填）</text>
      <textarea
        v-model="description"
        class="field"
        :maxlength="-1"
        :disabled="disabled"
        placeholder="说明问题和建议做法，避免包含个人信息"
      />
      <view class="choices">
        <button class="btn" :disabled="disabled" @tap="reset">取消</button>
        <button
          class="btn primary"
          :disabled="disabled || loading || !title.trim() || !description.trim()"
          @tap="save"
        >
          核对提报内容
        </button>
      </view>
    </template>
    <text v-if="error" class="alert">{{ error }}</text>
  </view>
</template>
<script setup lang="ts">
import { computed, ref, watch, onUnmounted } from 'vue';
import { report, type TaskPreview } from '@/api/report';
import { useUserStore } from '@/stores';
import {
  fetchAlerts,
  type ConfirmedPromotion,
  type Alert,
  type Promotion,
  type SopFields,
} from '@/api/sop';
import { message } from '../report/model';

const props = defineProps<{
  source?: SopFields & { id: string; category_id?: string; tag_items: { id: string }[] };
  kind?: 'MEMO_CARD' | 'ACTION_ITEM';
  alert?: Alert;
  disabled: boolean;
}>();
const emit = defineEmits<{ save: [input: ConfirmedPromotion] }>();
const user = useUserStore();
// /me lists operations. The server verifies the actor's receiving qualification at preview and commit.
const canPropose = computed(() =>
  ['sop.promote', 'sop.read', 'sop.review', 'action.read'].every((code) => user.can(code)),
);
const preview = ref<{
  item: TaskPreview['summary']['items'][number];
  expires: number;
  input: ConfirmedPromotion;
}>();
const selected = ref<Alert>(),
  options = ref<Alert[]>([]),
  loading = ref(false),
  editing = ref(false);
const title = ref(''),
  description = ref(''),
  error = ref('');
let generation = 0;
function reset() {
  generation++;
  preview.value = undefined;
  loading.value = false;
  editing.value = false;
  options.value = [];
  selected.value = undefined;
  title.value = '';
  description.value = '';
  error.value = '';
}
watch(
  () => [
    props.source,
    props.kind,
    props.alert,
    user.viewEpoch,
    user.draftScope,
    user.currentStoreId,
  ],
  reset,
);
watch(
  () => props.disabled,
  (disabled) => {
    if (disabled && loading.value) reset();
  },
);
onUnmounted(reset);
function open(item?: Alert) {
  if (props.disabled) return;
  selected.value = item;
  title.value = item ? item.tag_name + '优化建议' : '';
  description.value = '';
  editing.value = true;
  options.value = [];
  error.value = '';
}
async function choose() {
  if (props.disabled || loading.value) return;
  if (props.alert) return open(props.alert);
  const source = props.source;
  if (!source?.hitHighFrequency) return;
  const request = ++generation;
  const current = () => request === generation && !props.disabled && props.source === source;
  loading.value = true;
  error.value = '';
  options.value = [];
  try {
    const tagIds = new Set(source.tag_items.map((tag) => tag.id));
    const matches = new Map<string, Alert>();
    let cursor: string | undefined;
    while (matches.size < tagIds.size) {
      const page = await fetchAlerts({
        limit: 100,

        ...(cursor ? { cursor } : {}),
      });
      if (!current()) return;
      for (const item of page.items) {
        if (tagIds.has(item.tag_item_id)) matches.set(item.tag_item_id, item);
      }
      if (!page.next_cursor) break;
      cursor = page.next_cursor;
    }
    options.value = [...tagIds].flatMap((id) => matches.get(id) ?? []);
    if (!options.value.length) error.value = '高频来源已变化，请刷新详情后核对';
    if (options.value.length === 1) open(options.value[0]);
  } catch (e) {
    if (current()) error.value = message(e);
  } finally {
    if (request === generation) loading.value = false;
  }
}
async function save() {
  if (props.disabled || loading.value || !editing.value || !canPropose.value || preview.value)
    return;
  const titleText = title.value.trim(),
    descriptionText = description.value.trim();
  if (!titleText || !descriptionText) return;
  const content = { title: titleText, description: descriptionText };
  let data: Promotion;
  if (selected.value) {
    const { tag_item_id, version } = selected.value;
    data = { ...content, tag_item_id, version };
  } else if (props.source?.canPromoteToSop && props.kind)
    data = { ...content, biz_type: props.kind, biz_id: props.source.id };
  else return;
  const token = ++generation;
  loading.value = true;
  error.value = '';
  try {
    const result = await report.preview('sop.promote', 'biz_id' in data ? data.biz_id : null, data);
    if (
      token !== generation ||
      props.disabled ||
      titleText !== title.value.trim() ||
      descriptionText !== description.value.trim()
    )
      return;
    const [item] = result.summary.items;
    if (
      result.summary.items.length !== 1 ||
      item.action_type !== 'SOP_SUGGESTION' ||
      item.assignee.membership_id !== user.profile?.membershipId ||
      item.reviewer.membership_id !== user.profile?.membershipId ||
      item.title !== data.title ||
      item.description !== data.description ||
      item.deadline_at !== null
    )
      throw new Error('提报内容已变化，请重新核对');
    preview.value = {
      item,
      expires: result.expires_at,
      input: { ...data, confirmation_id: result.confirmation_id },
    };
  } catch (e) {
    if (token === generation) error.value = message(e);
  } finally {
    if (token === generation) loading.value = false;
  }
}
function confirm() {
  if (!preview.value || props.disabled || !canPropose.value) return;
  const { input, expires } = preview.value;
  preview.value = undefined;
  if (!(expires * 1000 > Date.now())) {
    error.value = '确认已过期，请重新核对';
    return;
  }
  emit('save', input);
}
</script>
<style lang="scss" scoped>
@use '../report/report.scss';
.field {
  box-sizing: border-box;
}
</style>
