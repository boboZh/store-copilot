<template>
  <view v-if="deferring" class="defer-mask" @touchmove.stop.prevent @tap.stop />
  <view v-if="mode || mayTransfer || warning" class="panel" :class="{ 'defer-dialog': deferring }">
    <text v-if="warning" class="alert">{{ warning }}</text>
    <button v-if="warning" class="btn" :disabled="disabled" @tap="emit('refresh')">刷新待办</button>
    <view v-if="!mode" class="choices">
      <button
        v-if="mayTransfer"
        class="btn"
        :loading="loading"
        :disabled="disabled || loading"
        @tap="open('transfer')"
      >
        转派任务
      </button>
    </view>
    <template v-else>
      <text class="heading">{{ transferring ? '转派任务' : '延期' }}</text>
      <template v-if="transferring && options">
        <text class="note">当前执行人 · {{ options.current_assignee.name }}</text>
        <text v-if="!options.assignees.length" class="note">暂无符合条件的接收人</text>
        <picker v-else :range="names" :disabled="disabled" @change="pick">
          <view class="field">{{ target ? label(target) : '请选择接收人' }} ›</view>
        </picker>
      </template>
      <template v-else>
        <text class="note">当前期限 · {{ beijing(item.deadline_at) || '未设置' }}</text>
        <Deadline
          :value="date"
          :disabled="disabled"
          :review="item.action_type === 'ACTION_PLAN'"
          @change="date = $event"
        />
        <text v-if="date && !later" class="alert">请选择晚于当前期限的时间</text>
        <template v-if="reviewing">
          <text class="label">复盘结论 · 必填</text>
          <textarea
            v-model="conclusion"
            class="field"
            :disabled="disabled"
            :maxlength="-1"
            placeholder="填写本轮复盘结论"
          />
        </template>
      </template>
      <template v-if="!transferring || options?.assignees.length">
        <text class="label"
          >{{ transferring ? '转派原因' : '延期原因' }} · {{ required ? '必填' : '选填' }}</text
        >
        <textarea
          v-model="reason"
          class="field"
          :disabled="disabled"
          :maxlength="-1"
          :placeholder="transferring ? '请说明调整执行人的原因' : '请说明调整期限的原因'"
        />
        <text v-if="transferring && target" class="note"
          >将由{{ label(target) }}执行，复核人不变。</text
        >
      </template>
      <text v-if="deferring && deferError" class="alert">{{ deferError }}</text>
      <view class="choices">
        <button class="btn" :disabled="disabled" @tap="mode = ''">取消</button>
        <button
          v-if="!transferring || options?.assignees.length"
          class="btn primary"
          :disabled="!ready"
          @tap="confirm"
        >
          {{ transferring ? '确认转派' : '确认延期' }}
        </button>
      </view>
    </template>
  </view>
</template>
<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useUserStore } from '@/stores';
import { http } from '@/utils/request';
import { RequestError } from '@/types/api';
import type { Action, Person } from '@/api/report';
import { beijing } from '../report/model';
import Deadline from '../report/Deadline.vue';
import type { Change } from './responsibility';

interface TransferOptions {
  current_assignee: Person;
  assignees: Person[];
  version: string;
}
const props = defineProps<{
  item: Action;
  disabled: boolean;
  reviewing: boolean;
  deferError?: string;
  needsRefresh?: boolean;
}>();
const emit = defineEmits<{ save: [change: Change]; refresh: [] }>();
const user = useUserStore();
const options = ref<TransferOptions>();
const mode = ref<'' | 'defer' | 'transfer'>('');
const date = ref(''),
  reason = ref(''),
  conclusion = ref(''),
  warning = ref('');
const target = ref<Person>();
const mayDefer = computed(
  () =>
    // Reviewers with completion rights already have the combined review form.
    !(props.reviewing && props.item.allowed_operations.includes('action.plan.review')) &&
    props.item.allowed_operations.includes('action.defer') &&
    'canDefer' in props.item &&
    props.item.canDefer === true,
);
const deferring = computed(() => mode.value === 'defer');
const transferring = computed(() => mode.value === 'transfer');
const required = computed(
  () => transferring.value || props.reviewing || props.item.risk_level === 'FOOD_SAFETY_REDLINE',
);
const later = computed(
  () =>
    !!date.value &&
    (!props.item.deadline_at || Date.parse(date.value) > Date.parse(props.item.deadline_at)),
);
const ready = computed(
  () =>
    !props.disabled &&
    (!required.value || !!reason.value.trim()) &&
    (transferring.value
      ? mayTransfer.value && !!options.value && !!target.value
      : mode.value === 'defer' &&
        mayDefer.value &&
        later.value &&
        (!props.reviewing || !!conclusion.value.trim())),
);
function label(person: Person) {
  return person.name + (person.membership_id === user.profile?.membershipId ? '（本人）' : '');
}
const names = computed(() => options.value?.assignees.map(label) ?? []);
const mayTransfer = computed(() => props.item.allowed_operations.includes('action.transfer'));
const loading = ref(false);
let request = 0;
watch(
  () => props.item,
  (_, __, onCleanup) => {
    onCleanup(() => {
      request++;
    });
    loading.value = false;
    mode.value = '';
    options.value = undefined;
    warning.value = '';
  },
  { immediate: true, flush: 'sync' },
);
function closeDefer() {
  if (deferring.value) mode.value = '';
}
watch(() => props.reviewing, closeDefer);
watch(
  () => props.needsRefresh,
  (refresh) => {
    if (refresh) closeDefer();
  },
);
async function open(kind: 'defer' | 'transfer') {
  if (props.disabled || mode.value) return;
  if (kind === 'transfer' ? !mayTransfer.value || loading.value : !mayDefer.value) return;
  const current = ++request;
  warning.value = '';
  options.value = undefined;
  loading.value = kind === 'transfer';
  if (kind === 'transfer') {
    const item = props.item;
    try {
      const preview = await http.get<TransferOptions>(
        '/actions/' + item.id + '/transfer-options',
        {},
        { silentError: true },
      );
      if (request !== current || props.disabled || !mayTransfer.value) return;
      if (preview.current_assignee.membership_id !== item.assignee_membership_id) {
        warning.value = '执行人已变化，请刷新后确认';
        return;
      }
      options.value = preview;
    } catch (e) {
      if (request !== current) return;
      if (e instanceof RequestError && [403, 409].includes(e.statusCode)) {
        emit('refresh');
        uni.showToast({ title: '待办或权限已变化，请重新核对', icon: 'none' });
      } else {
        warning.value = '暂时无法核对转派人选，请重试';
      }
      return;
    } finally {
      if (request === current) loading.value = false;
    }
  }
  mode.value = kind;
  target.value = undefined;
  reason.value = '';
  conclusion.value = '';
  date.value = kind === 'defer' ? (props.item.deadline_at ?? '') : '';
}
function pick(event: { detail: { value: number | string } }) {
  if (!props.disabled) target.value = options.value?.assignees[Number(event.detail.value)];
}
function confirm() {
  if (!ready.value) return;
  const text = reason.value.trim();
  if (transferring.value) {
    if (!target.value || !options.value) return;
    emit('save', {
      operation: 'transfer',
      body: {
        content_text: text,
        assignee_membership_id: target.value.membership_id,
        version: options.value.version,
      },
    });
  } else {
    emit('save', {
      operation: 'defer',
      body: {
        deadline_at: date.value,
        ...(text ? { reason: text } : {}),
        ...(props.reviewing ? { review_conclusion: conclusion.value.trim() } : {}),
      },
    });
  }
}
const showDefer = computed(() => mayDefer.value && !mode.value);
defineExpose({ showDefer, open, closeDefer });
</script>
<style scoped lang="scss">
@use '../report/report.scss';
.defer-mask {
  position: fixed;
  inset: 0;
  z-index: 100;
  background: rgba(0, 0, 0, 0.4);
}
.defer-dialog {
  position: fixed;
  z-index: 101;
  left: 32rpx;
  right: 32rpx;
  top: 50%;
  transform: translateY(-50%);
  box-sizing: border-box;
  max-height: 86vh;
  overflow-y: auto;
  overscroll-behavior: contain;
  margin: 0;
}
.field {
  box-sizing: border-box;
}
.btn {
  flex: 1;
}
</style>
