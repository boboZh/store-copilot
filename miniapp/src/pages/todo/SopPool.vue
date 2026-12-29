<template>
  <view class="pool">
    <view v-if="notice && !busy" class="alert">
      <text>{{ notice }}</text>
      <button v-if="checking && !error" class="btn" :disabled="busy" @tap="checked">
        已核对结果
      </button>
    </view>
    <button v-if="!user.can('sop.read')" class="btn" :disabled="busy" @tap="refresh">
      刷新高频问题
    </button>
    <text v-if="!user.can('sop.read') && !busy && !alerts.length && !error" class="note"
      >暂无高频问题</text
    >
    <text v-if="error" class="alert">{{ error }}</text>
    <button v-if="error" class="btn" :disabled="busy" @tap="refresh">重新读取</button>
    <view v-for="item in alerts" :key="item.tag_item_id" class="panel frequency">
      <view class="row">
        <text class="pill">高频问题</text>
        <text class="note">{{ item.store_count }} 家门店 · {{ item.hit_count }} 次</text>
      </view>
      <text class="heading">{{ item.tag_name }}</text>
      <SopPromote :alert="item" :disabled="blocked" @save="propose" />
    </view>
    <button v-if="nextAlert" class="btn" :disabled="busy" @tap="more(true)">更多高频问题</button>
    <view v-if="user.can('sop.read')" class="panel">
      <view class="row">
        <text class="heading">SOP 建议池</text>
        <button class="chip" :disabled="busy" :loading="busy" @tap="refresh">刷新</button>
      </view>
      <view class="choices segment">
        <button
          v-for="filter in filters"
          :key="filter.value"
          class="chip"
          :class="{ selected: status === filter.value }"
          :disabled="busy"
          @tap="switchTo(filter.value)"
        >
          {{ filter.label }}
        </button>
      </view>
      <template v-if="rows.length && user.can('sop.export')">
        <view class="row">
          <text class="note">已选 {{ selected.length }} 条</text>
          <button class="chip" :disabled="blocked" @tap="toggleAll">
            {{ selected.length === rows.length ? '取消全选' : '全选已加载' }}
          </button>
        </view>
        <view class="choices">
          <button
            v-for="format in formats"
            :key="format.value"
            class="chip"
            :disabled="blocked || !selected.length"
            @tap="share(format.value)"
          >
            {{ format.label }}
          </button>
        </view>
      </template>
      <text v-else-if="!error && !rows.length" class="note">{{
        busy ? '正在读取建议…' : '该分类暂无建议'
      }}</text>
    </view>
    <view v-for="item in rows" :key="item.id" class="panel">
      <view class="row">
        <status-badge
          v-if="item.status === 'DONE'"
          label="已采纳"
          tone="success"
          icon="circle-check"
        />
        <status-badge
          v-else-if="item.status === 'CLOSED'"
          label="暂不采纳"
          tone="neutral"
          icon="x"
        />
        <status-badge v-else label="待评审" tone="warning" icon="clipboard-list" />
        <button
          v-if="user.can('sop.export')"
          class="chip"
          :class="{ selected: selected.includes(item.id) }"
          :disabled="blocked"
          @tap="toggle(item.id)"
        >
          {{ selected.includes(item.id) ? '已选中' : '选择' }}
        </button>
      </view>
      <text class="heading">{{ item.title }}</text>
      <text class="copy">{{ item.description }}</text>
      <view class="choices"
        ><text v-for="(tag, i) in item.tags" :key="i" class="pill">{{ tag }}</text></view
      >
      <text v-if="item.store_count && item.hit_count" class="note"
        >{{ item.store_count }} 家门店 · {{ item.hit_count }} 次</text
      >
      <text class="note"
        >{{ item.creator_name_snapshot }} 提报 · {{ beijing(item.created_at) }}</text
      >
      <template v-if="item.review_text">
        <text class="label">评审意见</text>
        <text class="copy">{{ item.review_text }}</text>
        <text class="note">{{ item.reviewed_by }} · {{ beijing(item.reviewed_at) }}</text>
      </template>
      <template v-if="item.can_review">
        <button v-if="editing !== item.id" class="btn" :disabled="blocked" @tap="edit(item.id)">
          回填线下评审结果
        </button>
        <template v-else>
          <text class="label">评审意见（必填）</text>
          <textarea
            v-model="opinion"
            class="field"
            :disabled="blocked"
            :maxlength="-1"
            placeholder="填写采纳意见或暂不采纳的原因"
          />
          <text class="note">回填后不可重复评审</text>
          <view class="choices">
            <button class="btn" :disabled="blocked" @tap="edit('')">取消</button>
            <button
              class="btn"
              :disabled="blocked || !opinion.trim()"
              @tap="review(item, 'CLOSED')"
            >
              暂不采纳
            </button>
            <button
              class="btn primary"
              :disabled="blocked || !opinion.trim()"
              @tap="review(item, 'DONE')"
            >
              已采纳
            </button>
          </view>
        </template>
      </template>
    </view>
    <button v-if="next" class="btn" :disabled="busy" @tap="more(false)">更多建议</button>
  </view>
</template>
<script setup lang="ts">
import { ref, computed, watch, onUnmounted } from 'vue';
import { useUserStore } from '@/stores';
import { RequestError } from '@/types/api';
import {
  fetchAlerts,
  fetchSuggestions,
  submitReview,
  submitSuggestion,
  type Alert,
  type Suggestion,
  type PoolStatus,
  type ExportFormat,
  type ConfirmedPromotion,
  type ReviewResult,
} from '@/api/sop';
import { message, denied, beijing } from '../report/model';
import { downloadPrivate, releasePrivate } from '@/api/files';
import { shareSuggestions } from './sop-export';
import SopPromote from './SopPromote.vue';

const props = defineProps<{ active: boolean }>();
const filters = [
  { value: 'PENDING', label: '待评审' },
  { value: 'DONE', label: '已采纳' },
  { value: 'CLOSED', label: '暂不采纳' },
] as const;
const formats = [
  { value: 'TEXT', label: '复制摘要' },
  { value: 'XLSX', label: '导出 Excel' },
  { value: 'PDF', label: '导出 PDF' },
] as const;
const user = useUserStore(),
  scope = user.draftScope;
const alerts = ref<Alert[]>([]),
  rows = ref<Suggestion[]>([]),
  status = ref<PoolStatus>('PENDING');
const next = ref<string | null>(null),
  nextAlert = ref<string | null>(null),
  selected = ref<string[]>([]);
const editing = ref(''),
  opinion = ref(''),
  busy = ref(false),
  checking = ref(false),
  error = ref(''),
  notice = ref('');
const blocked = computed(() => busy.value || checking.value || !props.active || !!error.value);
let generation = 0;
let documentPath = '';
const documents = {
  retain(path: string) {
    releaseDocument();
    documentPath = path;
  },
  release(path: string) {
    if (path === documentPath) documentPath = '';
    releasePrivate(path);
  },
};
function releaseDocument() {
  if (documentPath) documents.release(documentPath);
}
function current(token: number) {
  return (
    token === generation &&
    props.active &&
    user.isLoggedIn &&
    !user.paused &&
    (user.can('sop.read') || user.can('sop.frequency.read')) &&
    scope === user.draftScope
  );
}
function clear() {
  rows.value = [];
  alerts.value = [];
  next.value = null;
  nextAlert.value = null;
  selected.value = [];
  edit('');
}
function leave() {
  generation++;
  busy.value = false;
  clear();
  error.value = '';
}
watch(
  () => [props.active, user.draftScope, user.currentRole, user.currentStoreId, user.viewEpoch],
  () => {
    leave();
    if (props.active) releaseDocument();
    if (current(generation)) void refresh();
  },
  { immediate: true },
);
onUnmounted(() => {
  leave();
  releaseDocument();
});
function failed(e: unknown) {
  if (denied(e)) clear();
  error.value = message(e);
}
async function refresh() {
  if (busy.value || !current(generation)) return;
  const token = ++generation;
  clear();
  busy.value = true;
  error.value = '';
  if (!checking.value) notice.value = '';
  try {
    const [high, page] = await Promise.all([
      user.can('sop.frequency.read') ? fetchAlerts() : { items: [], next_cursor: null },
      user.can('sop.read') ? fetchSuggestions(status.value) : { items: [], next_cursor: null },
    ]);
    if (!current(token)) return;
    alerts.value = high.items;
    nextAlert.value = high.next_cursor;
    rows.value = page.items;
    next.value = page.next_cursor;
  } catch (e) {
    if (current(token)) failed(e);
  } finally {
    if (current(token)) busy.value = false;
  }
}
function switchTo(value: PoolStatus) {
  if (busy.value) return;
  status.value = value;
  void refresh();
}
async function more(high: boolean) {
  const cursor = high ? nextAlert.value : next.value;
  if (!cursor || busy.value || !current(generation)) return;
  const token = generation;
  busy.value = true;
  try {
    if (high) {
      const page = await fetchAlerts({ cursor });
      if (!current(token)) return;
      alerts.value = [
        ...new Map([...alerts.value, ...page.items].map((i) => [i.tag_item_id, i])).values(),
      ];
      nextAlert.value = page.next_cursor;
    } else {
      const page = await fetchSuggestions(status.value, cursor);
      if (!current(token)) return;
      rows.value = [...new Map([...rows.value, ...page.items].map((i) => [i.id, i])).values()];
      next.value = page.next_cursor;
    }
  } catch (e) {
    if (current(token)) failed(e);
  } finally {
    if (current(token)) busy.value = false;
  }
}
function toggle(id: string) {
  if (blocked.value) return;
  selected.value = selected.value.includes(id)
    ? selected.value.filter((x) => x !== id)
    : [...selected.value, id];
}
function toggleAll() {
  if (!blocked.value)
    selected.value = selected.value.length === rows.value.length ? [] : rows.value.map((i) => i.id);
}
function edit(id: string) {
  editing.value = id;
  opinion.value = '';
}
function checked() {
  if (!busy.value && !error.value) {
    checking.value = false;
    notice.value = '';
  }
}
async function write(task: () => Promise<unknown>, target: PoolStatus, success: string) {
  if (blocked.value || !current(generation)) return;
  const token = generation;
  busy.value = true;
  checking.value = true;
  notice.value = '请核对最新高频问题和评审记录，确认结果后再操作。';
  let reload = true;
  try {
    const result = await task();
    if (!current(token)) return;
    checking.value = false;
    if (result && typeof result === 'object' && 'receipt_only' in result && result.receipt_only) {
      reload = false;
      clear();
      notice.value = '已提交，请刷新后查看';
      return;
    }
    status.value = target;
    uni.showToast({ title: success, icon: 'none' });
  } catch (e) {
    if (!current(token)) return;
    if (denied(e) || (e instanceof RequestError && [400, 422, 429].includes(e.statusCode))) {
      checking.value = false;
      notice.value = '';
      reload = false;
      failed(e);
    }
  } finally {
    if (current(token)) {
      busy.value = false;
      if (reload) await refresh();
    }
  }
}
function propose(input: ConfirmedPromotion) {
  if (
    !('tag_item_id' in input) ||
    !alerts.value.some((a) => a.tag_item_id === input.tag_item_id && a.version === input.version)
  )
    return;
  return write(() => submitSuggestion(input), 'PENDING', '已提报 SOP');
}
function review(item: Suggestion, result: ReviewResult) {
  const text = opinion.value.trim();
  if (!item.can_review || editing.value !== item.id || !text) return;
  return write(() => submitReview(item.id, result, text), result, '已回填评审结果');
}
async function share(format: ExportFormat) {
  if (!user.can('sop.export') || blocked.value || !selected.value.length || !current(generation))
    return;
  const token = generation;
  notice.value = '';
  busy.value = true;
  try {
    await shareSuggestions(
      format,
      [...selected.value],
      () => current(token),
      downloadPrivate,
      documents,
    );
  } catch (e) {
    if (current(token)) {
      if (denied(e)) failed(e);
      else notice.value = e instanceof Error ? message(e) : '无法打开文件，请重新导出';
    }
  } finally {
    if (current(token)) busy.value = false;
  }
}
</script>
<style lang="scss" scoped>
@use '../report/report.scss';
.pool {
  margin-top: 28rpx;
}
.frequency {
  background: #f4fffb;
  border: 2rpx solid #a4dfcc;
}
.segment {
  margin: 24rpx 0;
}
.heading {
  display: block;
  margin: 16rpx 0;
}
.field {
  box-sizing: border-box;
}
</style>
