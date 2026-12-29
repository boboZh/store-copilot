<template>
  <view v-if="suspended" class="sheet">
    <text class="alert">{{ error || '请重新核验身份及门店权限' }}</text>
    <button class="btn" :disabled="busy" @tap="retrySession()">重新核验</button>
  </view>
  <view v-show="!suspended" class="sheet">
    <inspection-progress />
    <template v-if="row">
      <view class="panel">
        <view class="row"
          ><text class="heading">{{ row.creator_name_snapshot }}</text
          ><status-badge
            :label="states[row.ai_status]"
            :tone="aiBadges[row.ai_status].tone"
            :icon="aiBadges[row.ai_status].icon"
        /></view>
        <text class="note">{{ beijing(row.created_at) }}</text>
        <text v-if="row.content_text" class="copy">{{ row.content_text }}</text>
        <Photos v-if="!suspended && row.images?.length" :images="row.images" />
        <text v-if="row.ai_status === 'PENDING'" class="note">{{
          later ? '仍在归类，请稍后查看' : '已保存，AI 正在归类，可继续录入。'
        }}</text>
        <template v-if="row.ai_status === 'FAILED' && row.content_text">
          <text class="alert">原始记录已保留。</text>
          <template v-if="!manual">
            <button v-if="canRetry" class="btn" :disabled="busy || stale || !!review" @tap="retry">
              重新解析
            </button>
            <button
              v-if="user.can('memo.card.create')"
              class="btn"
              :disabled="busy || !ready || !!review"
              @tap="manual = true"
            >
              手动归类
            </button>
          </template>
          <view v-else v-show="!review">
            <CardEditor
              :tags="choices"
              :save-disabled="!ready"
              :busy="busy"
              :error="error"
              @save="classify"
              @cancel="manual = false"
            />
          </view>
        </template>
      </view>
      <text v-if="tagError" class="alert">{{ tagError }}</text>
      <text v-if="stale && !review && !busy" class="alert">记录刷新失败，请刷新后再提交。</text>
      <view v-if="review" class="panel">
        <text class="alert">{{
          manual
            ? '归类结果待核对，请先查看记事状态和卡片，避免重复归类。'
            : '提交结果待核对，请查看最新卡片与关联待办，避免重复提交。'
        }}</text>
        <text v-if="error" class="alert">{{ error }}</text>
        <button class="btn" :disabled="busy" @tap="reload()">刷新核对</button>
        <button
          v-if="review === 'check'"
          class="btn primary"
          :disabled="busy"
          @tap="finishReview()"
        >
          {{ manual ? '尚未归类，继续编辑' : '已核对' }}
        </button>
      </view>
      <view
        v-for="card in row.cards"
        :key="card.id"
        class="panel"
        :class="{ pinned: card.is_pinned }"
      >
        <view class="row">
          <status-badge
            v-if="card.is_pinned || card.risk_level === 'FOOD_SAFETY_REDLINE'"
            tone="danger"
            icon="triangle-alert"
            :label="card.is_pinned ? '置顶 · 食安红线客诉' : riskNames[card.risk_level]"
          />
          <text v-else class="pill">{{ riskNames[card.risk_level] }}</text>
          <text v-if="card.routing_target === 'HANDOVER'" class="note">班次交接</text>
        </view>
        <text class="copy">{{ card.summary }}</text>
        <text class="note">{{ tagLine(tags, card) }}</text>
        <text v-if="card.handover_acked_at" class="pill"
          >已阅 · {{ beijing(card.handover_acked_at) }}</text
        >
        <button
          v-else-if="card.canAck"
          class="btn"
          :disabled="busy || stale || !!converting || !!review"
          @tap="ack(card.id)"
        >
          标记已阅
        </button>
        <SopPromote
          :source="card"
          kind="MEMO_CARD"
          :disabled="busy || stale || !!converting || !!review || suspended"
          @save="propose"
        />
        <navigator
          v-if="card.action_item_id"
          class="link"
          :url="'/pages/memos/action?id=' + card.action_item_id"
          >查看待办 ›</navigator
        >
        <template v-else-if="card.canConvertToAction">
          <view v-if="converting === card.id" v-show="!review">
            <ConvertForm
              :card="card"
              :category-code="categoryCode(card.category_id)"
              :store="row.store_id"
              :disabled="busy || stale || !!review"
              :suspended="suspended"
              :images="suspended ? [] : row.images"
              @uncertain="uncertain"
              @cancel="converting = ''"
              @created="created"
            />
          </view>
          <button
            v-else
            class="btn"
            :disabled="busy || stale || !!converting || !!review"
            @tap="converting = card.id"
          >
            转为待办
          </button>
        </template>
      </view>
    </template>
    <text v-else-if="!error" class="note">正在读取记事…</text>
    <text v-if="!review && error && (!manual || !row)" class="alert">{{ error }}</text>
    <button
      v-if="!review && (!row || stale || (manual && tagError) || (!converting && !manual))"
      class="btn"
      :disabled="busy"
      @tap="reload()"
    >
      刷新记录
    </button>
  </view>
</template>
<script setup lang="ts">
import SopPromote from '../todo/SopPromote.vue';
import type { ConfirmedPromotion } from '@/api/sop';

import { computed, ref } from 'vue';
import { useUserStore } from '@/stores';
import { report, type Memo, type Category, type CardInput } from '@/api/report';
import {
  beijing,
  classification,
  denied,
  message,
  riskNames,
  aiBadges,
  states,
  tagLine,
} from '../report/model';
import { batchStart } from '../report/model';
import { useProgress } from '../report/progress';
import { useRecord } from '../report/use-record';
import CardEditor from '../report/CardEditor.vue';
import Photos from '../report/Photos.vue';
import ConvertForm from './ConvertForm.vue';
const user = useUserStore(),
  progress = useProgress(),
  tags = ref<Category[]>([]);
const later = ref(false),
  manual = ref(false),
  tagError = ref(''),
  converting = ref('');
let detach: (() => void) | undefined;
let tagsRequest = 0;
const {
  row,
  error,
  busy,
  stale,
  suspended,
  retrySession,
  retryAnalysis,
  accept,
  reload,
  run,
  current,
  revoke,

  writeCard,
  review,
  finishReview,
} = useRecord(report.memo, receive, leave, {
  active: () => manual.value || !!converting.value,
  revoke() {
    manual.value = false;
    converting.value = '';
    tags.value = [];
  },
});
const choices = computed(() => {
  const store = user.stores.find((s) => s.storeId === row.value?.store_id);
  const floor = !!store && user.can('memo.handover.read');
  return floor ? tags.value : tags.value.filter((c) => c.code !== 'HANDOVER');
});
const ready = computed(() => !stale.value && !tagError.value && !!choices.value.length);
const canRetry = computed(() => user.can('memo.create') && user.can('memo.ai.retry'));
function retry() {
  if (
    stale.value ||
    review.value ||
    !(
      row.value?.ai_status === 'FAILED' &&
      row.value.content_text &&
      !manual.value &&
      canRetry.value
    )
  )
    return;
  return retryAnalysis(report.retryMemo, (data) => {
    if (data.ai_status === 'PENDING') progress.begin(data.id, 'A', batchStart(data, Date.now()));
  });
}
function leave() {
  tagsRequest++;
  detach?.();
}
async function receive(data: Memo) {
  leave();
  later.value = false;
  if (
    !data.cards.some((c) => c.id === converting.value && !c.action_item_id && c.canConvertToAction)
  )
    converting.value = '';
  if (data.ai_status !== 'FAILED') manual.value = false;
  const request = tagsRequest;
  detach = progress.observe(data, (next) => {
    if (request !== tagsRequest || !current()) return;
    if (next === 'denied') {
      revoke();
      return;
    }
    if (next && 'creator_name_snapshot' in next) accept(next);
    else later.value = true;
  });
  if (data.ai_status !== 'PENDING') {
    tagError.value = '';
    try {
      const list = await report.tags('A');
      if (request === tagsRequest && current() && row.value === data) {
        tags.value = list;
        if (data.ai_status === 'FAILED' && !choices.value.length)
          tagError.value = '暂无可用分类，请刷新重试';
      }
    } catch (e) {
      if (request === tagsRequest && current() && row.value === data) {
        if (denied(e)) revoke();
        else tagError.value = message(e);
      }
    }
  }
}
function categoryCode(id: string) {
  return tags.value.find((category) => category.id === id)?.code;
}
function ack(id: string) {
  return run(async (valid) => {
    await report.ack(id);
    if (valid() && current()) await reload();
  });
}
function classify(data: CardInput) {
  if (
    !user.can('memo.card.create') ||
    !manual.value ||
    row.value?.ai_status !== 'FAILED' ||
    !ready.value
  )
    return;
  if (data.category_id && !choices.value.some((c) => c.id === data.category_id)) {
    error.value = '当前门店不可使用该分类，请重新选择';
    return;
  }
  const id = row.value.id;
  return writeCard(
    () => report.classify(id, classification(data)),
    () => {
      manual.value = false;
    },
  );
}
function uncertain() {
  if (!converting.value) return;
  review.value = 'refresh';
  if (current()) return reload();
}
function created(id?: string) {
  if (!current()) return;
  converting.value = '';
  if (!id) {
    row.value = undefined;
    error.value = '待办已创建';
    return;
  }
  uni.navigateTo({ url: '/pages/memos/action?id=' + id });
}
function propose(input: ConfirmedPromotion) {
  return writeCard(
    () => report.submitSuggestion(input),
    () => uni.showToast({ title: '已提报 SOP', icon: 'none' }),
  );
}
</script>
<style lang="scss" scoped>
@use '../report/report.scss';
</style>
