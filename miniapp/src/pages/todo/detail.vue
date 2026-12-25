<template>
  <view class="sheet">
    <inspection-progress />
    <text v-if="error" class="alert">{{ error }}</text>
    <button v-if="error" :disabled="busy" class="btn" @tap="reload()">重新读取</button>
    <text v-if="!row && !error" class="note">正在读取待办…</text>
    <template v-if="row && timing">
      <view class="panel">
        <view class="row">
          <text class="note">{{ store }} · {{ actionNames[row.action_type] }}</text>
          <text class="pill">{{ statusText(row) }}</text>
        </view>
        <text class="heading">{{ row.title }}</text>
        <text class="copy">{{ row.description }}</text>
        <view class="choices">
          <text v-if="row.risk_level === 'FOOD_SAFETY_REDLINE'" class="pill danger">食安红线</text>
          <text v-if="row.is_rejected" class="pill danger">已打回</text>
          <text v-for="tag in row.tag_items" :key="tag.id" class="pill">{{ tag.name }}</text>
          <text v-for="word in row.free_keywords" :key="word" class="pill">{{ word }}</text>
        </view>
        <text class="label"
          >{{ row.assignee_name_snapshot }} 执行 · {{ row.reviewer_name_snapshot }} 复核</text
        >
        <text class="note" :class="{ late: timing.overdue }">{{ timing.text }}</text>
        <text v-if="row.defer_count" class="note"
          >已延期 {{ row.defer_count }} 次 · 原期限 {{ beijing(row.original_deadline_at) }}</text
        >
        <text class="note"
          >{{ row.creator_name_snapshot }} 创建于 {{ beijing(row.created_at) }}</text
        >
        <text
          v-if="
            (row.is_rejected ||
              (isPrep && row.status === 'TODO' && latestReview?.log_type === 'REJECT')) &&
            latestReview
          "
          class="alert"
          >打回原因 · {{ latestReview.content_text }}</text
        >
        <text v-if="row.images.length" class="label">{{ isFix ? '整改前' : '现场证据' }}</text>
        <Photos :images="row.images" />
        <template v-if="(isFix || isPrep) && latestSubmission">
          <text class="label">{{ isPrep ? '筹备说明' : '整改后' }} · 最新提交</text>
          <text class="note"
            >{{ latestSubmission.operator_name_snapshot }} ·
            {{ beijing(latestSubmission.created_at) }}</text
          >
          <text class="copy">{{ latestSubmission.content_text }}</text>
          <Photos :images="latestSubmission.images" />
        </template>
      </view>
      <text v-if="review" class="alert">{{
        changed
          ? '任务或人选已变化，本次未生效。请核对最新记录后重新选择。'
          : '操作结果待核对，请先查看最新状态和流转记录，避免重复提交。'
      }}</text>
      <button v-if="review === 'check'" class="btn" :disabled="busy" @tap="confirmReview">
        已核对记录
      </button>
      <view
        v-if="isFix && user.isSupervisor && (row.canPromoteToSop || row.promotedSopId)"
        class="panel"
      >
        <SopPromote :source="row.task" kind="ACTION_ITEM" :disabled="blocked" @save="propose" />
      </view>
      <ResponsibilityEditor
        v-if="active && (row.status === 'TODO' || row.status === 'IN_PROGRESS_OR_VERIFY')"
        :item="row.task"
        :reviewing="canReview"
        :disabled="busy || stale || !!review"
        @save="change"
        @refresh="reload()"
      />
      <VerificationEditor
        v-if="canVerify"
        :key="row.id + row.status + (latestReview?.id || '')"
        :prep="isPrep"
        :submitting="row.status === 'TODO'"
        :disabled="busy || stale || !!review || !active"
        @save="verify"
      />
      <view v-if="isPrep && canResolve" class="panel">
        <text class="heading">直接销项</text>
        <text class="note">可直接完成或关闭筹备任务，操作后将结束跟进。</text>
        <textarea
          v-model="resolution"
          class="field"
          :disabled="blocked"
          :maxlength="-1"
          placeholder="填写完成说明或关闭原因"
        />
        <view class="choices">
          <button
            class="btn danger"
            :disabled="blocked || !resolution.trim()"
            @tap="resolvePrep(false)"
          >
            关闭任务
          </button>
          <button
            class="btn primary"
            :disabled="blocked || !resolution.trim()"
            @tap="resolvePrep(true)"
          >
            直接完成
          </button>
        </view>
      </view>
      <NextPlan
        v-if="showNext"
        :item="row"
        :store="store"
        :disabled="blocked"
        @cancel="nextIntent = ''"
        @created="created"
      />
      <navigator v-if="createdId" class="link" :url="'/pages/todo/detail?id=' + createdId"
        >查看新建的行动计划 ›</navigator
      >
      <ProgressEditor
        v-if="canWrite && active"
        ref="editor"
        :key="row.id + (reviewing ? 'review' + row.deadline_at : 'progress')"
        :reviewing="reviewing"
        :can-review="canReview"
        :item="row"
        :disabled="busy || stale || !!review"
        @toggle="progressMode = !progressMode"
        @finish="finishPlan"
        @defer="change"
        @save="save"
      />
      <view class="panel">
        <text class="heading">流转记录</text>
        <text v-if="!row.logs.length" class="note">暂无记录</text>
        <view v-for="log in row.logs" :key="log.id" class="event">
          <text class="label">{{ log.operator_name_snapshot }} · {{ logTitle(log) }}</text>
          <text class="note">{{ beijing(log.created_at) }}</text>
          <text v-if="changeSummary(log)" class="note">{{ changeSummary(log) }}</text>
          <text class="copy">{{ log.content_text }}</text>
          <Photos :images="log.images" />
        </view>
        <button v-if="row.next" class="btn" :disabled="busy" @tap="more">查看更早记录</button>
      </view>
    </template>
  </view>
</template>
<script setup lang="ts">
import SopPromote from '../todo/SopPromote.vue';
import { submitSuggestion, type Promotion } from '@/api/sop';
import NextPlan from './NextPlan.vue';
import type { Action } from '@/api/report';
import { computed, ref, watch } from 'vue';
import { useUserStore } from '@/stores';
import { http } from '@/utils/request';
import { fetchLogs, type ActionLog } from '@/api/actions';
import { beijing, actionNames } from '../report/model';
import { useRecord } from '../report/use-record';
import Photos from '../report/Photos.vue';
import ProgressEditor from './ProgressEditor.vue';
import VerificationEditor from './VerificationEditor.vue';
import ResponsibilityEditor from './ResponsibilityEditor.vue';
import { changeSummary, changeTask, type Change } from './responsibility';
import { readAction, sendDecision, type Decision } from './verification';
import { statusText, due, useClock, reviewDue } from './presentation';
const user = useUserStore();
const active = ref(false);
const nextIntent = ref(''),
  createdId = ref(''),
  resolution = ref(''),
  progressMode = ref(false);
const editor = ref<InstanceType<typeof ProgressEditor>>();
const logNames: Record<ActionLog['log_type'], string> = {
  PROGRESS: '进展',
  SUBMIT_VERIFY: '提交验收',
  APPROVE: '验收通过',
  REJECT: '打回重改',
  DEFER: '延期',
  TRANSFER: '转派或交接',
  CLOSE: '关闭',
};
const { row, error, busy, stale, run, accept, reload, review, finishReview, writeCard } = useRecord(
  readAction,
  () => {
    active.value = true;
  },
  () => {
    active.value = false;
  },
  {
    active: () => !!nextIntent.value,
    revoke: () => {
      nextIntent.value = '';
    },
  },
);
const now = useClock(() => (row.value ? [row.value] : []));
const store = computed(
  () => user.stores.find((s) => s.storeId === row.value?.store_id)?.storeName || '门店信息待刷新',
);
const timing = computed(() => row.value && due(row.value, now.value));
const changed = ref(false);
const blocked = computed(() => busy.value || stale.value || !!review.value || !active.value);
const isPrep = computed(() => row.value?.action_type === 'NEW_STORE_PREP');
const canResolve = computed(
  () =>
    !!row.value &&
    row.value.reviewer_user_id === user.profile?.userId &&
    (row.value.status === 'TODO' || row.value.status === 'IN_PROGRESS_OR_VERIFY'),
);
const canReview = computed(
  () => !!row.value && canResolve.value && reviewDue(row.value, now.value),
);
const reviewing = computed(() => canReview.value && !progressMode.value);
watch(canReview, () => {
  progressMode.value = false;
});
watch(
  () => row.value?.status,
  () => {
    resolution.value = '';
  },
);
watch(
  () => user.draftScope,
  () => {
    nextIntent.value = '';
    createdId.value = '';
    resolution.value = '';
  },
);
function operation(log: ActionLog) {
  return (log as ActionLog & { meta?: { operation?: string } }).meta?.operation;
}
function logTitle(log: ActionLog) {
  if (row.value?.action_type === 'SOP_SUGGESTION') {
    if (log.log_type === 'APPROVE') return '已采纳';
    if (log.log_type === 'CLOSE') return '暂不采纳';
  }
  if (operation(log) === 'REVIEW_COMPLETE') return '复盘完成';
  if (operation(log) === 'DIRECT_COMPLETE') return '直接完成';
  if (isPrep.value && log.log_type === 'SUBMIT_VERIFY') return '提交筹备说明';
  if (isPrep.value && log.log_type === 'APPROVE') return '复核通过';
  return logNames[log.log_type];
}
const showNext = computed(() => {
  const item = row.value;
  return (
    !!nextIntent.value &&
    item?.status === 'DONE' &&
    item.reviewer_user_id === user.profile?.userId &&
    !review.value &&
    item.logs.some(
      (log) => operation(log) === 'REVIEW_COMPLETE' && log.content_text === nextIntent.value,
    )
  );
});
function created(item: Action) {
  nextIntent.value = '';
  createdId.value = item.id;
  uni.showToast({ title: '已新建下一轮', icon: 'none' });
}
function finishPlan(text: string, next: boolean) {
  const item = row.value;
  if (!item || blocked.value || !reviewing.value || !text.trim()) return;
  nextIntent.value = next ? text.trim() : '';
  return writeCard(
    () =>
      sendDecision(item.id, {
        operation: 'complete',
        body: { content_text: text.trim(), image_urls: [] },
      }),
    () => {
      editor.value?.clear();
      uni.showToast({ title: '本轮已完成', icon: 'none' });
    },
  );
}
function resolvePrep(complete: boolean) {
  const item = row.value,
    content_text = resolution.value.trim();
  if (!item || !isPrep.value || !canResolve.value || blocked.value || !content_text) return;
  const decision: Decision = complete
    ? { operation: 'complete', body: { content_text, image_urls: [] } }
    : { operation: 'close', body: { content_text } };
  return writeCard(
    () => sendDecision(item.id, decision),
    () => {
      resolution.value = '';
      uni.showToast({ title: complete ? '已完成' : '已关闭', icon: 'none' });
    },
  );
}
function confirmReview() {
  if (finishReview()) changed.value = false;
}
function change(input: Change) {
  const item = row.value;
  if (!item || busy.value || review.value || stale.value || !active.value) return;
  return writeCard(
    () =>
      changeTask(item.id, input, () => {
        changed.value = true;
      }),
    () => {
      if (input.operation === 'defer' && input.body.review_conclusion) editor.value?.clear();
      uni.showToast({ title: input.operation === 'transfer' ? '已转派' : '已延期', icon: 'none' });
    },
  );
}
const isFix = computed(() => row.value?.action_type === 'COMPLIANCE_FIX');
const latestReview = computed(() =>
  row.value?.logs.find((log) => ['SUBMIT_VERIFY', 'APPROVE', 'REJECT'].includes(log.log_type)),
);
const latestSubmission = computed(() =>
  row.value?.logs.find((log) => log.log_type === 'SUBMIT_VERIFY'),
);
const canVerify = computed(() => {
  const item = row.value;
  if ((!isFix.value && !isPrep.value) || !item) return false;
  if (item.status === 'TODO') return item.assignee_user_id === user.profile?.userId;
  return (
    item.status === 'IN_PROGRESS_OR_VERIFY' &&
    item.reviewer_user_id === user.profile?.userId &&
    latestReview.value?.log_type === 'SUBMIT_VERIFY'
  );
});
function verify(decision: Decision) {
  const item = row.value;
  if (
    !item ||
    !canVerify.value ||
    (item.status === 'TODO') !==
      (decision.operation === 'submit-verify' || decision.operation === 'submit-prep')
  )
    return;
  return writeCard(
    () => sendDecision(item.id, decision),
    () => {
      uni.showToast({
        title:
          decision.operation === 'submit-prep'
            ? '已提交，待复核'
            : decision.operation === 'submit-verify'
              ? '已提交，待验收'
              : decision.operation === 'approve'
                ? isPrep.value
                  ? '已复核通过'
                  : '已验收通过'
                : '已打回',
        icon: 'none',
      });
    },
  );
}
const canWrite = computed(() => {
  const item = row.value;
  return (
    item &&
    item.action_type === 'ACTION_PLAN' &&
    (item.status === 'TODO' || item.status === 'IN_PROGRESS_OR_VERIFY') &&
    [item.assignee_user_id, item.reviewer_user_id].includes(user.profile?.userId ?? '')
  );
});
function more() {
  return run(async () => {
    const item = row.value;
    if (!item?.next) return;
    const page = await fetchLogs(item.id, item.next);
    if (item === row.value)
      await accept({ ...item, logs: [...item.logs, ...page.items], next: page.next_cursor });
  });
}
function save(text: string) {
  const item = row.value;
  if (!item || !canWrite.value || !text.trim()) return;
  const original = editor.value;
  const key = original?.draftKey;
  return writeCard(
    () =>
      http.post(
        '/actions/' + item.id + '/progress',
        { content_text: text.trim() },
        { silentError: true },
      ),
    () => {
      if (original && editor.value === original) original.clear();
      else if (key) {
        try {
          if (uni.getStorageSync(key)?.text === text) uni.removeStorageSync(key);
        } catch {
          uni.showToast({ title: '进展已提交，请核对本机草稿', icon: 'none' });
        }
      }
    },
  );
}
function propose(input: Promotion) {
  return writeCard(
    () => submitSuggestion(input),
    () => uni.showToast({ title: '已提报 SOP', icon: 'none' }),
  );
}
</script>
<style scoped lang="scss">
@use '../report/report.scss';
.field {
  box-sizing: border-box;
}
.event {
  border-top: 1px solid #d6e2df;
  margin-top: 24rpx;
}
.late {
  color: #ad2c27;
  font-weight: 600;
}
</style>
