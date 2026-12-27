<template>
  <view v-if="source?.promotedSopId" class="pill">已提报 SOP</view>
  <view v-else-if="alert || source?.canPromoteToSop">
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
        高频问题一键提报 SOP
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
        <button class="btn" :disabled="disabled" @tap="editing = false">取消</button>
        <button
          class="btn primary"
          :disabled="disabled || !title.trim() || !description.trim()"
          @tap="save"
        >
          确认提报
        </button>
      </view>
    </template>
    <text v-if="error" class="alert">{{ error }}</text>
  </view>
</template>
<script setup lang="ts">
import { ref, watch, onUnmounted } from 'vue';
import { fetchAlerts, type Alert, type Promotion, type SopFields } from '@/api/sop';
import { message } from '../report/model';

const props = defineProps<{
  source?: SopFields & { id: string; category_id?: string; tag_items: { id: string }[] };
  kind?: 'MEMO_CARD' | 'ACTION_ITEM';
  alert?: Alert;
  disabled: boolean;
}>();
const emit = defineEmits<{ save: [input: Promotion] }>();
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
  loading.value = false;
  editing.value = false;
  options.value = [];
  selected.value = undefined;
  title.value = '';
  description.value = '';
  error.value = '';
}
watch(() => [props.source, props.kind, props.alert], reset);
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
        ...(source.category_id ? { category_id: source.category_id } : {}),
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
function save() {
  if (props.disabled || !editing.value) return;
  const data = { title: title.value.trim(), description: description.value.trim() };
  if (!data.title || !data.description) return;
  if (selected.value) {
    const { tag_item_id, version } = selected.value;
    emit('save', { ...data, tag_item_id, version });
  } else if (props.source?.canPromoteToSop && props.kind)
    emit('save', { ...data, biz_type: props.kind, biz_id: props.source.id });
}
</script>
<style lang="scss" scoped>
@use '../report/report.scss';
.field {
  box-sizing: border-box;
}
</style>
