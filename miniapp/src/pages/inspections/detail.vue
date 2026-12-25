<template>
  <view class="sheet">
    <inspection-progress :exclude="row?.id" />
    <view
      v-if="!error && (!row || (row.ai_status === 'PROCESSING' && !later))"
      class="panel strips"
    >
      <text class="note">{{ row ? 'AI 正在拆解巡查，可切页继续录入…' : '正在读取巡查…' }}</text>
      <view class="strip" /><view class="strip" />
    </view>
    <template v-if="row">
      <view class="panel">
        <view class="row"
          ><text class="heading">{{ store?.storeName }}</text
          ><text class="pill">{{ states[row.ai_status] }}</text></view
        >
        <text class="note"
          >{{ beijing(row.created_at) }} · {{ row.supervisor_name_snapshot }} ·
          {{
            row.inspect_mode === 'ONSITE'
              ? '现场巡查'
              : row.inspect_mode === 'REMOTE'
                ? '远程巡查'
                : '识别中'
          }}</text
        >
        <text class="copy">{{ row.raw_text }}</text>
        <Photos :images="row.images" />
        <text v-if="later" class="alert"
          >仍在处理中，已停止等待。请稍后刷新或到「我的巡查」查看。</text
        >
        <template v-if="failed">
          <text class="alert">解析失败，已保留原文与图片。手动补卡后进入待确认。</text>
          <button
            v-if="store?.roles.includes('SUPERVISOR') && !editing"
            class="btn"
            :disabled="busy || stale"
            @tap="retry"
          >
            重试解析
          </button>
        </template>
      </view>
      <text v-if="optionsError" class="alert">{{ optionsError }}</text>
      <text v-if="stale && !review && !busy" class="alert">记录刷新失败，请刷新后再保存。</text>
      <view v-for="(card, index) in cards" :key="card.id" class="panel">
        <view class="row">
          <text class="heading">卡片 {{ index + 1 }}</text>
          <text class="pill" :class="{ danger: card.risk_level === 'FOOD_SAFETY_REDLINE' }">{{
            riskNames[card.risk_level]
          }}</text>
        </view>
        <view v-if="editing === card.id && people" v-show="!review">
          <CardEditor
            :card="card"
            :tags="tags"
            :people="people"
            :images="row.images"
            :busy="busy"
            :save-disabled="!ready"
            :error="error"
            @save="save"
            @cancel="cancel"
          />
        </view>
        <template v-if="editing !== card.id || !people || review">
          <text class="copy">{{ card.summary }}</text>
          <text class="note">{{ tagLine(tags, card) }}</text>
          <text v-if="card.target_user_ids.length" class="note"
            >评价对象 · {{ targets(card) }}</text
          >
          <view v-if="card.generate_action">
            <text class="label"
              >{{
                card.suggested_action_type
                  ? actionNames[card.suggested_action_type]
                  : '需选择待办类型'
              }}
              · {{ owner(card) }}</text
            >
            <text v-if="needsDate(card)" class="alert">缺少复盘日，请编辑卡片补选。</text>
            <text v-else class="note"
              >{{ card.suggested_action_type === 'ACTION_PLAN' ? '复盘' : '截止' }} ·
              {{ beijing(card.deadline_at) || '未设置' }}</text
            >
          </view>
          <text v-else class="pill">仅归档</text>
          <Photos v-if="card.evidence_image_urls.length" :images="evidence(card)" />
          <text v-else-if="row.images.length" class="note">未关联图片</text>
          <view v-if="pending && !editing && !review" class="row">
            <button class="btn" :disabled="busy || !ready" @tap="edit(card.id)">编辑卡片</button>
            <button class="btn" :disabled="busy || stale" @tap="discard(card.id)">剔除</button>
          </view>
        </template>
      </view>
      <view v-if="editing === 'new' && people" v-show="!review" class="panel">
        <text class="heading">手动补卡</text>
        <CardEditor
          :tags="tags"
          :people="people"
          :images="row.images"
          :first="!cards.length"
          :busy="busy"
          :save-disabled="!ready"
          :error="error"
          @save="save"
          @cancel="cancel"
        />
      </view>
      <view v-if="review" class="panel">
        <text class="alert">{{
          editing === 'new'
            ? '补卡结果待核对，请先查看巡查卡片，避免重复新增。'
            : '卡片变更结果待核对，请刷新后确认实际卡片和派单信息。'
        }}</text>
        <text v-if="error" class="alert">{{ error }}</text>
        <button class="btn" :disabled="busy" @tap="reload()">刷新核对</button>
        <template v-if="review === 'check'">
          <button class="btn primary" :disabled="busy" @tap="closeReview">已核对，返回巡查</button>
          <button v-if="editing" class="btn" :disabled="busy || !ready" @tap="finishReview()">
            未看到本次保存，继续编辑
          </button>
        </template>
      </view>
      <button
        v-if="(pending || failed) && !editing && !review"
        class="btn"
        :disabled="busy || !ready"
        @tap="edit('new')"
      >
        ＋ 手动新增卡片
      </button>
      <template v-if="pending && !editing && !review">
        <text class="note"
          >共 {{ cards.length }} 张有效卡，{{
            dispatchCount
          }}
          张生成待办，其余归档。确认后不可再编辑。</text
        >
        <text v-if="blocked" class="alert">{{ blocked }}</text>
        <SubscribeHint v-else ref="subscription" />
        <button
          class="btn primary"
          :disabled="busy || !ready || !!blocked"
          :loading="busy"
          @tap="confirm"
        >
          确认并提交
        </button>
      </template>
      <text v-if="row.ai_status === 'CONFIRMED'" class="note"
        >已确认 · 生成 {{ createdCount }} 条待办</text
      >
    </template>
    <text v-if="!review && error && (!editing || !row)" class="alert">{{ error }}</text>
    <button
      v-if="!review && (!editing || !row || optionsError || stale)"
      class="btn"
      :disabled="busy || loadingOptions"
      @tap="reload()"
    >
      {{ optionsError ? '重新加载记录和候选' : '刷新记录' }}
    </button>
  </view>
</template>
<script setup lang="ts">
import { computed, ref } from 'vue';
import { useUserStore } from '@/stores';
import {
  report,
  type CardInput,
  type Inspection,
  type InspectionCard,
  type People,
  type Category,
} from '@/api/report';
import { RequestError } from '@/types/api';
import {
  actionNames,
  batchStart,
  beijing,
  denied,
  message,
  needsDate,
  person,
  riskNames,
  states,
  tagLine,
} from '../report/model';
import { useRecord } from '../report/use-record';
import { useProgress } from '../report/progress';
import CardEditor from '../report/CardEditor.vue';
import Photos from '../report/Photos.vue';
import SubscribeHint from '../report/SubscribeHint.vue';
const subscription = ref<InstanceType<typeof SubscribeHint>>();
const user = useUserStore(),
  progress = useProgress();
const people = ref<People>(),
  tags = ref<Category[]>([]),
  loadingOptions = ref(false),
  optionsError = ref(''),
  later = ref(false),
  editing = ref('');
let detach: (() => void) | undefined;
let optionsRequest = 0;
const {
  row,
  error,
  busy,
  stale,
  reload,
  run,
  accept,
  current,
  revoke,
  retryAnalysis,
  writeCard,
  review,
  finishReview,
} = useRecord(report.inspection, receive, leave, {
  active: () => !!editing.value,
  revoke(id) {
    editing.value = '';
    people.value = undefined;
    tags.value = [];
    progress.dismiss(id);
  },
});
const store = computed(() => user.stores.find((s) => s.storeId === row.value?.store_id));
const pending = computed(() => row.value?.ai_status === 'PENDING_CONFIRM');
const failed = computed(() => row.value?.ai_status === 'FAILED');
const cards = computed(() => row.value?.cards.filter((c) => c.card_status !== 'DISCARDED') ?? []);
const dispatchCount = computed(() => cards.value.filter((c) => c.generate_action).length);
const createdCount = computed(() => cards.value.filter((c) => c.action_item_id).length);
const ready = computed(
  () =>
    !stale.value &&
    !loadingOptions.value &&
    !!people.value &&
    !!tags.value.length &&
    !optionsError.value,
);
const blocked = computed(() => {
  if (cards.value.some(needsDate)) return '请先补选行动计划复盘日';
  if (people.value && cards.value.some((c) => c.generate_action && !assignee(c)))
    return '存在无效责任人，请先编辑卡片';
  return '';
});
function assignee(card: InspectionCard) {
  return person(
    people.value?.assignees ?? [],
    card.assignee_user_id ?? people.value?.default_assignee_user_id ?? null,
  );
}
function owner(card: InspectionCard) {
  if (!pending.value) return card.assignee_name_snapshot || '已派单';
  return (card.assignee_user_id ? '' : '默认 · ') + (assignee(card) || '需指定');
}
function targets(card: InspectionCard) {
  if (card.target_people) return card.target_people.map((p) => p.name).join('、');
  if (!people.value) return card.target_user_ids.length + ' 人';
  return card.target_user_ids.map((id) => person(people.value!.targets, id) || '已失效').join('、');
}
function evidence(card: InspectionCard) {
  return row.value?.images.filter((i) => card.evidence_image_urls.includes(i.object_key)) ?? [];
}
function leave() {
  detach?.();
  optionsRequest++;
  loadingOptions.value = false;
}
async function receive(data: Inspection) {
  leave();
  later.value = false;
  detach = progress.observe(data, (next) => {
    if (next === 'denied') {
      revoke();
      return;
    }
    if (next && 'raw_text' in next) accept(next);
    else later.value = true;
  });
  if (data.ai_status === 'PROCESSING') {
    editing.value = '';
    optionsError.value = '';
    return;
  }
  if (!pending.value && !failed.value) editing.value = '';
  if (editing.value && editing.value !== 'new' && !cards.value.some((c) => c.id === editing.value))
    editing.value = '';
  optionsError.value = '';
  loadingOptions.value = true;
  const request = optionsRequest;
  try {
    const [dict, roster] = await Promise.all([report.tags('B'), report.people(data.id)]);
    if (request === optionsRequest && current() && row.value === data) {
      tags.value = dict;
      people.value = roster;
      if (!dict.length) optionsError.value = '暂无可用分类，请刷新重试';
    }
  } catch (e) {
    if (request === optionsRequest && current() && row.value === data) {
      if (denied(e)) revoke();
      else optionsError.value = message(e);
    }
  } finally {
    if (request === optionsRequest) loadingOptions.value = false;
  }
}
function edit(id: string) {
  if (!busy.value && ready.value && !review.value) {
    editing.value = id;
    error.value = '';
  }
}
function cancel() {
  editing.value = '';
  error.value = '';
}
function closeReview() {
  if (finishReview()) cancel();
}
function retry() {
  return retryAnalysis(report.retryInspection, (result) => {
    if (result.ai_status === 'PROCESSING')
      progress.begin(result.id, 'B', batchStart(result, Date.now()));
  });
}
function save(data: CardInput) {
  if (!editing.value || !ready.value || !row.value) return;
  const id = row.value.id,
    cardId = editing.value;
  if (cardId === 'new') return writeCard(() => report.add(id, data), cancel);
  return writeCard(() => report.edit(id, cardId, data), cancel);
}
function discard(cardId: string) {
  if (!pending.value || editing.value) return;
  return writeCard(() => report.edit(row.value!.id, cardId, { card_status: 'DISCARDED' }), cancel);
}
function confirm() {
  if (!pending.value || editing.value || !ready.value || blocked.value) return;
  return run(async () => {
    try {
      if (user.currentRole) subscription.value?.request();
      await report.confirm(row.value!.id);
      void progress.refresh();
      await reload();
    } catch (e) {
      if (e instanceof RequestError && e.statusCode === 409) await reload();
      throw e;
    }
  });
}
</script>
<style scoped lang="scss">
@use '../report/report.scss';
</style>
