<template>
  <view class="sheet">
    <inspection-progress />
    <template v-if="row">
      <view class="panel">
        <view class="row"
          ><text class="heading">{{ row.creator_name_snapshot }}</text
          ><text class="pill">{{ states[row.ai_status] }}</text></view
        >
        <text class="note">{{ beijing(row.created_at) }}</text>
        <text v-if="row.content_text" class="copy">{{ row.content_text }}</text>
        <Photos v-if="row.images?.length" :images="row.images" />
        <text v-if="row.ai_status === 'PENDING'" class="note">{{
          later ? '仍在归类，请稍后查看' : '已保存，AI 正在归类，可继续录入。'
        }}</text>
        <template v-if="row.ai_status === 'FAILED' && row.content_text">
          <text class="alert">原始记录已保留，可重试或手动归类。</text>
          <template v-if="!manual">
            <button class="btn primary" :disabled="busy || stale" @tap="retry">重试解析</button>
            <button class="btn" :disabled="busy || !ready" @tap="manual = true">手动归类</button>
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
            : '提报结果待核对，请查看客诉卡及 SOP 建议池，避免重复提交。'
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
          <text class="pill" :class="{ danger: card.risk_level === 'FOOD_SAFETY_REDLINE' }">{{
            card.is_pinned ? '置顶 · 食安红线客诉' : riskNames[card.risk_level]
          }}</text>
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
          :disabled="busy || stale || !!converting"
          @tap="ack(card.id)"
        >
          标记已阅
        </button>
        <navigator
          v-if="card.action_item_id"
          class="link"
          :url="'/pages/memos/action?id=' + card.action_item_id"
          >查看待办 ›</navigator
        >
        <template v-else-if="card.canConvertToAction">
          <ConvertForm
            v-if="converting === card.id"
            :card="card"
            :disabled="busy || stale"
            :images="row.images"
            @cancel="converting = ''"
            @created="created"
          />
          <button
            v-else
            class="btn"
            :disabled="busy || stale || !!converting"
            @tap="converting = card.id"
          >
            转为待办
          </button>
        </template>
        <SopPromote
          v-if="user.isSupervisor && (card.canPromoteToSop || card.promotedSopId)"
          :source="card"
          kind="MEMO_CARD"
          :disabled="busy || stale || !!review || !!converting"
          @save="propose"
        />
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
import type { Promotion } from '@/api/sop';
import { computed, ref } from 'vue';
import { useUserStore } from '@/stores';
import { report, type Memo, type Category, type CardInput } from '@/api/report';
import {
  batchStart,
  beijing,
  classification,
  denied,
  message,
  riskNames,
  states,
  tagLine,
} from '../report/model';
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
  accept,
  reload,
  run,
  current,
  revoke,
  retryAnalysis,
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
  const floor = store?.roles.some((r) => r === 'MANAGER' || r === 'STAFF' || r === 'PART_TIME');
  return floor ? tags.value : tags.value.filter((c) => c.code !== 'HANDOVER');
});
const ready = computed(() => !stale.value && !tagError.value && !!choices.value.length);
function leave() {
  tagsRequest++;
  detach?.();
}
async function receive(data: Memo) {
  leave();
  later.value = false;
  if (!data.cards.some((c) => c.id === converting.value && c.canConvertToAction))
    converting.value = '';
  if (data.ai_status !== 'FAILED') manual.value = false;
  detach = progress.observe(data, (next) => {
    if (next === 'denied') {
      revoke();
      return;
    }
    if (next && 'creator_name_snapshot' in next) accept(next);
    else later.value = true;
  });
  if (data.ai_status !== 'PENDING') {
    tagError.value = '';
    const request = tagsRequest;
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
function retry() {
  return retryAnalysis(report.retryMemo, (result) => {
    if (result.ai_status === 'PENDING')
      progress.begin(result.id, 'A', batchStart(result, Date.now()));
  });
}
function ack(id: string) {
  return run(async () => {
    await report.ack(id);
    await reload();
  });
}
function classify(data: CardInput) {
  if (!manual.value || row.value?.ai_status !== 'FAILED' || !ready.value) return;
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
function created(id: string) {
  converting.value = '';
  if (current()) {
    void reload();
    uni.navigateTo({ url: '/pages/memos/action?id=' + id });
  }
}
function propose(input: Promotion) {
  return writeCard(
    () => report.submitSuggestion(input),
    () => uni.showToast({ title: '已提报 SOP', icon: 'none' }),
  );
}
</script>
<style lang="scss" scoped>
@use '../report/report.scss';
</style>
