<template>
  <view v-if="suspended" class="sheet">
    <text class="alert">{{ error || '请重新核验身份及门店权限' }}</text>
    <text v-if="unknownTransfer" class="alert">
      转派结果待核对。恢复后请查看个人待办或联系复核人确认，避免重复提交。
    </text>
    <button class="btn" :disabled="busy" @tap="retrySession()">重新核验</button>
  </view>
  <view v-show="!suspended" class="sheet">
    <inspection-progress />
    <view v-if="transferring" class="transfer-mask" @touchmove.stop.prevent @tap.stop>
      <view class="transfer-loading" role="alert">正在转派，请稍候…</view>
    </view>
    <view v-if="unknownTransfer && !row" class="panel">
      <text class="alert">转派结果待核对。请查看个人待办或联系复核人确认，避免重复提交。</text>
      <navigator class="link" open-type="switchTab" url="/pages/todo/index"
        >查看个人待办 ›</navigator
      >
    </view>
    <text v-else-if="error" class="alert">{{ error }}</text>
    <button v-if="error" :disabled="busy" class="btn" @tap="reload()">重新读取</button>
    <text v-if="!row && !error" class="note">正在读取待办…</text>
    <template v-if="row && timing && (!transferring || submittingTransfer)">
      <view class="panel">
        <view class="row">
          <text class="note">{{ store }} · {{ actionNames[row.action_type] }}</text>
          <status-badge v-if="badge" :label="badge.label" :tone="badge.tone" :icon="badge.icon" />
        </view>
        <text class="heading">{{ row.title }}</text>
        <text class="copy">{{ row.description }}</text>
        <view class="choices">
          <status-badge
            v-if="row.risk_level === 'FOOD_SAFETY_REDLINE'"
            tone="danger"
            label="食安红线"
            icon="triangle-alert"
          />
          <status-badge v-if="row.is_rejected" tone="danger" label="已打回" icon="clipboard-x" />
          <text v-for="tag in row.tag_items" :key="tag.id" class="pill">{{ tag.name }}</text>
          <text v-for="word in row.free_keywords" :key="word" class="pill">{{ word }}</text>
        </view>
        <text class="label"
          >{{ row.assignee_name_snapshot }} 执行 · {{ row.reviewer_name_snapshot }} 复核</text
        >
        <status-badge
          v-if="timing.overdue"
          tone="danger"
          icon="calendar-clock"
          :label="timing.text"
        />
        <text v-else class="note">{{ timing.text }}</text>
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
        <Photos v-if="!suspended" :images="row.images" />
        <template v-if="(isFix || isPrep) && latestSubmission">
          <text class="label">{{ isPrep ? '筹备说明' : '整改后' }} · 最新提交</text>
          <text class="note"
            >{{ latestSubmission.operator_name_snapshot }} ·
            {{ beijing(latestSubmission.created_at) }}</text
          >
          <text class="copy">{{ latestSubmission.content_text }}</text>
          <Photos v-if="!suspended" :images="latestSubmission.images" />
        </template>
      </view>
      <text v-if="review" class="alert">{{
        changed
          ? '任务或人选已变化，本次未生效。请核对最新记录后重新选择。'
          : '操作结果待核对，请先查看最新状态和流转记录，避免重复提交。'
      }}</text>
      <button v-if="review === 'refresh'" class="btn" :disabled="busy" @tap="reload()">
        刷新核对
      </button>
      <button v-if="review === 'check'" class="btn" :disabled="busy" @tap="confirmReview">
        已核对记录
      </button>
      <SopPromote
        v-if="isFix && active"
        :source="row"
        kind="ACTION_ITEM"
        :disabled="blocked"
        @save="propose"
      />
      <ResponsibilityEditor
        v-if="active && (row.status === 'TODO' || row.status === 'IN_PROGRESS_OR_VERIFY')"
        ref="responsibility"
        :item="row.task"
        :reviewing="dueForReview"
        :defer-error="error"
        :needs-refresh="stale || !!review"
        :disabled="busy || stale || !!review"
        @save="change"
        @refresh="reload()"
      />
      <VerificationEditor
        v-if="canVerify"
        ref="verification"
        :key="row.id + row.status + (latestReview?.id || '')"
        :prep="isPrep"
        :store-id="row.store_id"
        :task-id="row.id"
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
            v-if="allowed('action.prep.close')"
            class="btn danger"
            :disabled="blocked || !resolution.trim()"
            @tap="resolvePrep(false)"
          >
            关闭任务
          </button>
          <button
            v-if="allowed('action.prep.complete')"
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
        :suspended="suspended"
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
          <view class="event-header">
            <text class="label">{{ log.operator_name_snapshot }} · {{ logTitle(log) }}</text>
            <text class="note">{{ beijing(log.created_at) }}</text>
          </view>
          <text v-if="changeSummary(log)" class="note">{{ changeSummary(log) }}</text>
          <text v-if="logContent(log)" class="copy">{{ logContent(log) }}</text>
          <Photos v-if="!suspended" :images="log.images" />
        </view>
        <button v-if="row.next" class="btn" :disabled="busy" @tap="more">查看更早记录</button>
      </view>
      <view v-if="showDefer || showSubmit" class="action-space" :class="{ extended: showReminder }">
        <view class="action-bar">
          <text v-if="showReminder" class="reminder">提交验收时可选微信提醒，跳过也能提交。</text>
          <button v-if="showDefer" class="btn" :disabled="blocked" @tap="openDefer">延期</button>
          <button
            v-if="showSubmit"
            class="btn primary"
            :disabled="blocked || !verification?.ready"
            @tap="submitVerification"
          >
            提交验收
          </button>
        </view>
      </view>
    </template>
  </view>
</template>
<script setup lang="ts">
import { canSubscribe } from '@/api/subscription';
import SopPromote from '../todo/SopPromote.vue';
import type { ConfirmedPromotion } from '@/api/sop';

import VerificationEditor from './VerificationEditor.vue';
import { sendDecision, type Decision } from './verification';
import { report, type Action, type Receipt } from '@/api/report';
import { http } from '@/utils/request';
import { reviewDue } from './presentation';
import NextPlan from './NextPlan.vue';
import ProgressEditor from './ProgressEditor.vue';
import ResponsibilityEditor from './ResponsibilityEditor.vue';
import { onUnload } from '@dcloudio/uni-app';
import { changeTask, isTransferring, transferRevision, type Change } from './responsibility';
import { computed, ref, watch } from 'vue';
import { useUserStore } from '@/stores';
import { fetchLogs, type ActionLog } from '@/api/actions';
import { beijing, actionNames } from '../report/model';
import { useRecord, type UnloadedResult } from '../report/use-record';
import Photos from '../report/Photos.vue';
import { changeSummary, logContent, readAction } from './read';
import { taskBadge, due, useClock } from './presentation';
const user = useUserStore();
const progressMode = ref(false);
const editor = ref<InstanceType<typeof ProgressEditor>>();
const nextIntent = ref(''),
  createdId = ref('');
const resolution = ref('');
const changed = ref(false);
const unknownTransfer = ref(false);
const active = ref(false);
const {
  row,
  error,
  busy: recordBusy,
  showing,
  run,
  accept,
  reload,
  stale,
  review,
  finishReview,
  writeCard,
  suspended,
  retrySession,
} = useRecord(
  readAction,
  () => {
    active.value = true;
  },
  () => {
    active.value = false;
  },
  {
    active: (): boolean => !!row.value,
    forbidden() {
      // 丢失回执后的 403 不能用于推断转派成功。
      if (!unknownTransfer.value)
        exitTransferredTask(refreshingTransfer ? '' : '任务已转派或无权操作');
    },
    revoke(_, contextChanged) {
      if (contextChanged) {
        unknownTransfer.value = false;
        changed.value = false;
      }
      nextIntent.value = '';
      createdId.value = '';
      resolution.value = '';
    },
  },
);
const submittingTransfer = ref(false);
const transferring = computed(() => !!row.value && isTransferring(row.value.id));
const busy = computed(() => recordBusy.value || transferring.value);
let refreshingTransfer = false;
async function refreshTransfer(id: string, committed: boolean) {
  // 提交页按自身回执决定是否留页。重开的详情须作废已读或仍在途的旧快照。
  if (submittingTransfer.value || !showing(id)) return;
  active.value = false;
  row.value = undefined;
  refreshingTransfer = true;
  try {
    await reload();
    const latest = row.value as Awaited<ReturnType<typeof readAction>> | undefined;
    if (
      committed &&
      showing(id) &&
      latest &&
      latest.reviewer_membership_id !== user.profile?.membershipId
    ) {
      row.value = undefined;
      active.value = false;
      exitTransferredTask('');
    }
  } finally {
    refreshingTransfer = false;
  }
}
function transferred(id: string) {
  void refreshTransfer(id, true);
}
function checkTransfer({
  id,
  reason,
}: {
  id: string;
  reason: 'conflict' | 'unknown' | 'forbidden';
}) {
  if (!showing(id)) return;
  changed.value = reason === 'conflict';
  unknownTransfer.value = reason === 'unknown';
  if (reason !== 'forbidden') review.value = 'refresh';
  void refreshTransfer(id, false);
}
uni.$on('task:transferred', transferred);
uni.$on('task:transfer-check', checkTransfer);
onUnload(() => {
  uni.$off('task:transferred', transferred);
  uni.$off('task:transfer-check', checkTransfer);
});
const logNames: Record<ActionLog['log_type'], string> = {
  PROGRESS: '进展',
  SUBMIT_VERIFY: '提交验收',
  APPROVE: '验收通过',
  REJECT: '打回重改',
  DEFER: '延期',
  TRANSFER: '转派或交接',
  CLOSE: '关闭',
};
const now = useClock(() => (row.value ? [row.value] : []));
const store = computed(
  () => user.stores.find((s) => s.storeId === row.value?.store_id)?.storeName || '门店信息待刷新',
);
const badge = computed(() => row.value && taskBadge(row.value));
const timing = computed(() => row.value && due(row.value, now.value));
const isPrep = computed(() => row.value?.action_type === 'NEW_STORE_PREP');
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
const isFix = computed(() => row.value?.action_type === 'COMPLIANCE_FIX');
const latestReview = computed(() =>
  row.value?.logs.find((log) => ['SUBMIT_VERIFY', 'APPROVE', 'REJECT'].includes(log.log_type)),
);
const latestSubmission = computed(() =>
  row.value?.logs.find((log) => log.log_type === 'SUBMIT_VERIFY'),
);
function more() {
  return run(async (valid) => {
    const item = row.value;
    if (!item?.next) return;
    const page = await fetchLogs(item.id, item.next);
    if (valid() && item === row.value)
      await accept({ ...item, logs: [...item.logs, ...page.items], next: page.next_cursor });
  });
}
function allowed(op: string) {
  return !!row.value?.allowed_operations.includes(op);
}
const blocked = computed(() => busy.value || stale.value || !!review.value || !active.value);
const canResolve = computed(() => allowed('action.prep.close') || allowed('action.prep.complete'));
const canVerify = computed(() => {
  const item = row.value;
  if (!item || (!isFix.value && !isPrep.value)) return false;
  const type = isFix.value ? 'action.rectify.' : 'action.prep.';
  if (item.status === 'TODO') return allowed(type + 'execute');
  return (
    item.status === 'IN_PROGRESS_OR_VERIFY' &&
    latestReview.value?.log_type === 'SUBMIT_VERIFY' &&
    allowed(type + 'review')
  );
});
const responsibility = ref<InstanceType<typeof ResponsibilityEditor>>();
const verification = ref<InstanceType<typeof VerificationEditor>>();
const showDefer = computed(() => active.value && responsibility.value?.showDefer);
const showSubmit = computed(() => isFix.value && canVerify.value && row.value?.status === 'TODO');
const showReminder = computed(
  () => showSubmit.value && !blocked.value && verification.value?.ready && canSubscribe(),
);
function openDefer() {
  if (blocked.value || !showDefer.value) return;
  return responsibility.value?.open('defer');
}
function submitVerification() {
  if (!blocked.value && showSubmit.value) return verification.value?.submit();
}
function resolvePrep(complete: boolean) {
  const item = row.value,
    content_text = resolution.value.trim();
  if (
    !item ||
    !isPrep.value ||
    !allowed(complete ? 'action.prep.complete' : 'action.prep.close') ||
    blocked.value ||
    !content_text
  )
    return;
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
  if (finishReview()) {
    changed.value = false;
    unknownTransfer.value = false;
  }
}
function verify(decision: Decision) {
  const item = row.value;
  if (
    !item ||
    !canVerify.value ||
    blocked.value ||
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
const dueForReview = computed(() => !!row.value && reviewDue(row.value, now.value));
const canReview = computed(() => dueForReview.value && allowed('action.plan.review'));
const reviewing = computed(() => canReview.value && !progressMode.value);
const canWrite = computed(() => canReview.value || allowed('action.plan.progress'));
watch(canReview, () => {
  progressMode.value = false;
});
watch(
  () => row.value?.status,
  () => {
    resolution.value = '';
  },
);
const showNext = computed(() => {
  const item = row.value;
  return (
    !!nextIntent.value &&
    item?.status === 'DONE' &&
    allowed('action.plan.create') &&
    !review.value &&
    item.logs.some(
      (log) => operation(log) === 'REVIEW_COMPLETE' && log.content_text === nextIntent.value,
    )
  );
});
function created(item: Action | Receipt) {
  nextIntent.value = '';
  createdId.value = 'receipt_only' in item ? '' : item.id;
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
function exitTransferredTask(title = '已转派') {
  const notify = () => {
    if (title) uni.showToast({ title, icon: 'none' });
  };
  const toList = () => uni.switchTab({ url: '/pages/todo/index', complete: notify });
  if (getCurrentPages().length > 1) uni.navigateBack({ success: notify, fail: toList });
  else toList();
}
function transferAfterUnload(id: string, result: UnloadedResult) {
  if (result === 'uncertain' || result === 'forbidden') {
    const reason = result === 'forbidden' ? 'forbidden' : changed.value ? 'conflict' : 'unknown';
    uni.$emit('task:transfer-check', { id, reason });
  }
  if (!user.paused && result !== 'committed') transferRevision.value++;
  let title = '转派结果待核对';
  if (result === 'committed') title = '已转派';
  if (result === 'forbidden') title = '任务已转派或无权操作';
  if (result === 'uncertain' && changed.value) title = '待办已变化，请重新核对';
  uni.showToast({ title, icon: 'none' });
}
function change(input: Change) {
  const item = row.value;
  if (!item || busy.value || review.value || stale.value || !active.value) return;
  if (input.operation === 'transfer' && !allowed('action.transfer')) return;
  // 只有从复盘编辑器提交的延期才消耗该草稿。独立延期表单与进展编辑器可同时存在。
  const submittedReview =
    reviewing.value && input.operation === 'defer' && input.body.review_conclusion
      ? editor.value
      : undefined;
  return writeCard(
    async () => {
      submittingTransfer.value = input.operation === 'transfer';
      try {
        return await changeTask(item.id, input, () => {
          changed.value = true;
        });
      } finally {
        submittingTransfer.value = false;
      }
    },
    () => {
      if (input.operation === 'defer') responsibility.value?.closeDefer();
      if (submittedReview && editor.value === submittedReview) submittedReview.clear();
      uni.showToast({ title: input.operation === 'transfer' ? '已转派' : '已延期', icon: 'none' });
    },
    {
      onUncertain() {
        unknownTransfer.value = input.operation === 'transfer' && !changed.value;
      },
      shouldExit(result) {
        return (
          input.operation === 'transfer' &&
          ('receipt_only' in result || result.reviewer_membership_id !== user.profile?.membershipId)
        );
      },
      exit: exitTransferredTask,
      onUnloaded:
        input.operation === 'transfer'
          ? (result) => transferAfterUnload(item.id, result)
          : undefined,
    },
  );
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
function propose(input: ConfirmedPromotion) {
  return writeCard(
    () => report.submitSuggestion(input),
    () => uni.showToast({ title: '已提报 SOP', icon: 'none' }),
  );
}
</script>
<style scoped lang="scss">
@use '../report/report.scss';
.action-space {
  height: calc(48px + 40rpx);
}
.action-space.extended {
  padding-bottom: 56rpx;
}
.reminder {
  flex-basis: 100%;
  text-align: center;
  font-size: 24rpx;
  line-height: 36rpx;
  color: #486760;
}
.action-bar {
  flex-wrap: wrap;
  position: fixed;
  z-index: 10;
  left: 0;
  right: 0;
  bottom: 0;
  display: flex;
  gap: 20rpx;
  padding: 20rpx 32rpx calc(20rpx + env(safe-area-inset-bottom));
  background: white;
  box-shadow: 0 -4rpx 24rpx rgba(19, 70, 60, 0.08);
}
.action-bar .btn {
  flex: 1;
  margin: 0;
}
.transfer-mask {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.24);
}
.transfer-loading {
  padding: 32rpx 44rpx;
  color: #fff;
  background: rgba(0, 0, 0, 0.8);
  border-radius: 16rpx;
}
.field {
  box-sizing: border-box;
}
.event {
  border-top: 1px solid #d6e2df;
  margin-top: 24rpx;
}
.event-header {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16rpx;
  margin-top: 26rpx;
}
.event-header .label {
  min-width: 0;
  margin: 0;
}
.event-header .note {
  flex-shrink: 0;
  white-space: nowrap;
  margin: 0;
}
</style>
