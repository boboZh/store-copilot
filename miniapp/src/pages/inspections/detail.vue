<template>
  <view v-if="suspended" class="sheet">
    <text class="alert">暂时无法核对登录状态，请重试。</text>
    <button class="btn" :disabled="busy" @tap="retrySession()">重试</button>
  </view>
  <view v-show="!suspended" class="sheet">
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
          ><status-badge
            :label="states[row.ai_status]"
            :tone="aiBadges[row.ai_status].tone"
            :icon="aiBadges[row.ai_status].icon"
        /></view>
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
        <Photos v-if="!suspended" :images="row.images" />
        <text v-if="later" class="alert"
          >仍在处理中，已停止等待。请稍后刷新或到「我的巡查」查看。</text
        >
        <template v-if="failed">
          <button
            v-if="can('ai.retry') && !editing"
            class="btn"
            :disabled="busy || stale || !!review"
            @tap="retry"
          >
            重新解析
          </button>
          <text class="alert">解析失败，已保留原文与图片。手动补卡后进入待确认。</text>
        </template>
      </view>
      <text v-if="optionsError" class="alert">{{ optionsError }}</text>
      <text v-if="stale && !review && !busy" class="alert"
        >请先刷新记录，核对最新内容后再保存。</text
      >
      <view v-for="(card, index) in cards" :key="card.id" class="panel">
        <view class="row">
          <text class="heading">卡片 {{ index + 1 }}</text>
          <status-badge
            v-if="card.risk_level === 'FOOD_SAFETY_REDLINE'"
            tone="danger"
            icon="triangle-alert"
            :label="riskNames[card.risk_level]"
          />
          <text v-else class="pill">{{ riskNames[card.risk_level] }}</text>
        </view>
        <view v-if="editing === card.id && people" v-show="!review">
          <text v-if="editConflict" class="alert"
            >卡片已在其他地方修改。请保留需要的草稿内容，取消后重新编辑。</text
          >
          <CardEditor
            :card="card"
            :tags="tags"
            :people="people"
            :rosters="rosters"
            :can-evaluate="can('evaluate')"
            :images="suspended ? [] : row.images"
            :busy="busy || loadingOptions"
            :save-disabled="!ready"
            :error="rosterError || error"
            @roster="loadRoster"
            @save="save"
            @cancel="cancel"
          />
        </view>
        <template v-if="editing !== card.id || !people || review">
          <text class="copy">{{ card.summary }}</text>
          <text class="note">{{ tagLine(tags, card) }}</text>
          <text v-if="card.target_membership_ids.length" class="note"
            >评价对象 · {{ targets(card) }}</text
          >
          <view v-if="card.generate_action">
            <text class="label"
              >{{
                card.suggested_action_type
                  ? actionNames[card.suggested_action_type]
                  : '需选择待办类型'
              }}
              · {{ assigneeLabel(card) }}</text
            >
            <view v-if="choices[card.id] && !editing && !review && !preview">
              <template v-for="field in fields" :key="field.id">
                <text class="label">{{ field.title }}</text>
                <text class="note">{{ choices[card.id][field.id].hint }}</text>
                <view class="choices">
                  <button
                    v-for="p in choices[card.id][field.id].people"
                    :key="p.membership_id"
                    class="chip"
                    :disabled="busy || !ready"
                    :class="{ selected: choices[card.id][field.id].id === p.membership_id }"
                    @tap="choose(card.id, field.id, p.membership_id)"
                  >
                    {{ p.name }}
                  </button>
                </view>
              </template>
            </view>
            <text v-if="needsDate(card)" class="alert">缺少复盘日，请编辑卡片补选。</text>
            <text v-else class="note"
              >{{ card.suggested_action_type === 'ACTION_PLAN' ? '复盘' : '截止' }} ·
              {{ beijing(card.deadline_at) || '未设置' }}</text
            >
          </view>
          <text v-else class="pill">仅归档</text>
          <navigator
            v-if="card.action_item_id"
            :url="'/pages/todo/detail?id=' + card.action_item_id"
            class="link"
            >查看关联待办 ›</navigator
          >
          <Photos v-if="!suspended && card.evidence_image_urls.length" :images="evidence(card)" />
          <text v-else-if="row.images.length" class="note">未关联图片</text>
          <view v-if="pending && !editing && !review && !preview" class="row">
            <button
              v-if="can('card.update') && (!card.target_membership_ids.length || can('evaluate'))"
              class="btn"
              :disabled="busy || !ready"
              @tap="edit(card.id)"
            >
              编辑卡片
            </button>
            <button
              v-if="can('card.discard')"
              class="btn"
              :disabled="busy || stale"
              @tap="discard(card.id)"
            >
              剔除
            </button>
          </view>
        </template>
      </view>
      <view v-if="editing === 'new' && people" v-show="!review" class="panel">
        <text class="heading">手动补卡</text>
        <CardEditor
          :tags="tags"
          :people="people"
          :rosters="rosters"
          :can-evaluate="can('evaluate')"
          :images="suspended ? [] : row.images"
          :first="!cards.length"
          :busy="busy || loadingOptions"
          :save-disabled="!ready"
          :error="rosterError || error"
          @roster="loadRoster"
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
        v-if="can('card.create') && (pending || failed) && !editing && !review && !preview"
        class="btn"
        :disabled="busy || !ready"
        @tap="edit('new')"
      >
        ＋ 手动新增卡片
      </button>
      <template v-if="can('confirm') && pending && !editing && !review">
        <text class="note"
          >共 {{ cards.length }} 张有效卡，{{
            dispatchCount
          }}
          张生成待办，其余归档。确认后不可再编辑。</text
        >
        <text v-if="blocked" class="alert">{{ blocked }}</text>
        <view v-if="preview" class="panel">
          <text class="heading">请核对派单</text>
          <view v-for="(item, i) in preview.summary.items" :key="i">
            <text class="copy">{{ actionNames[item.action_type] }} · {{ item.title }}</text>
            <text class="note"
              >{{ item.description }} · 执行 {{ item.assignee.name }} · 复核
              {{ item.reviewer.name }} · {{ beijing(item.deadline_at) || '无期限' }}</text
            >
          </view>
          <SubscribeHint ref="subscription" operation="inspection.confirm" />
          <button class="btn" :disabled="busy" @tap="preview = undefined">取消确认</button>
        </view>
        <button
          class="btn primary"
          :disabled="busy || !ready || !!blocked"
          :loading="busy"
          @tap="confirm"
        >
          {{ preview ? '确认并提交' : dispatchCount ? '预览派单' : '确认归档' }}
        </button>
      </template>
      <text v-if="row.ai_status === 'CONFIRMED'" class="note"
        >已确认 · 可查看 {{ createdCount }} 条关联待办</text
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
import SubscribeHint from '../report/SubscribeHint.vue';
import { computed, ref } from 'vue';
import { useUserStore } from '@/stores';
import {
  report,
  type CardInput,
  type Inspection,
  type InspectionCard,
  type People,
  type Person,
  type TaskPreview,
  type Dispatch,
  type Category,
} from '@/api/report';
import { RequestError } from '@/types/api';
import {
  actionNames,
  assigneePrompt,
  initialChoice,
  beijing,
  denied,
  message,
  needsDate,
  person,
  riskNames,
  aiBadges,
  states,
  tagLine,
  defaultReason,
} from '../report/model';
import { useRecord } from '../report/use-record';
import { batchStart } from '../report/model';
import { useProgress } from '../report/progress';
import CardEditor from '../report/CardEditor.vue';
import Photos from '../report/Photos.vue';
import type { ActionItemType } from '@/types/domain';
const subscription = ref<InstanceType<typeof SubscribeHint>>();
const rosters = ref<Partial<Record<ActionItemType, People>>>({});
const preview = ref<TaskPreview>();
const fields = [
  { id: 'assignee', title: '执行人' },
  { id: 'reviewer', title: '复核人' },
] as const;
type Field = (typeof fields)[number]['id'];
interface Selection {
  people: Person[];
  id: string;
  hint: string;
  type: InspectionCard['suggested_action_type'];
  saved?: string | null;
  manual?: boolean;
  invalid?: boolean;
}
const choices = ref<Record<string, Record<Field, Selection>>>({});
const user = useUserStore(),
  progress = useProgress();
const people = ref<People>(),
  tags = ref<Category[]>([]),
  loadingOptions = ref(false),
  loadingRoster = ref(false),
  rosterError = ref(''),
  optionsError = ref(''),
  later = ref(false),
  editing = ref('');
let detach: (() => void) | undefined;
let optionsRequest = 0;
let openingEditor: Promise<void> | undefined;
let rosterRequest = 0;
let editorType: ActionItemType | null = null;
let pendingAssignment: { cardId: string; value: string | null } | undefined;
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
  suspended,
  retrySession,
  retryAnalysis,
  writeCard,
  review,
  finishReview,
} = useRecord(report.inspection, receive, leave, {
  active: () => !!editing.value,
  revoke(id) {
    pendingAssignment = undefined;
    editing.value = '';
    editBase.value = '';
    editorType = null;
    people.value = undefined;
    choices.value = {};
    rosters.value = {};
    preview.value = undefined;
    tags.value = [];
    progress.dismiss(id);
  },
});
const store = computed(() => user.stores.find((s) => s.storeId === row.value?.store_id));
const pending = computed(() => row.value?.ai_status === 'PENDING_CONFIRM');
const failed = computed(() => row.value?.ai_status === 'FAILED');
const cards = computed(() => row.value?.cards.filter((c) => c.card_status !== 'DISCARDED') ?? []);
const dispatchCount = computed(() => cards.value.filter((c) => c.generate_action).length);
const archiveOnly = computed(() => pending.value && !dispatchCount.value && can('confirm'));
const createdCount = computed(() => cards.value.filter((c) => c.action_item_id).length);
function retry() {
  if (stale.value || review.value || !(failed.value && can('ai.retry') && !editing.value)) return;
  return retryAnalysis(report.retryInspection, (data) => {
    if (data.ai_status === 'PROCESSING') progress.begin(data.id, 'B', batchStart(data, Date.now()));
  });
}
// 回到前台会复用同 ID 的编辑器。只比较表单依据的字段，避免用旧表单覆盖新内容。
function editableFields(card: InspectionCard) {
  return JSON.stringify([
    card.category_id,
    card.tag_item_ids,
    card.free_keywords,
    card.risk_level,
    card.summary,
    card.generate_action,
    card.suggested_action_type,
    card.assignee_membership_id,
    card.target_membership_ids,
    card.deadline_at,
    card.evidence_image_urls,
  ]);
}
const editBase = ref('');
const editConflict = computed(() => {
  if (!editing.value || editing.value === 'new') return false;
  const currentCard = cards.value.find((c) => c.id === editing.value);
  return !currentCard || editBase.value !== editableFields(currentCard);
});
const ready = computed(
  () =>
    !stale.value &&
    !editConflict.value &&
    !loadingOptions.value &&
    !loadingRoster.value &&
    !rosterError.value &&
    !!people.value &&
    (!editing.value || !!tags.value.length) &&
    !optionsError.value,
);
const blocked = computed(() => {
  if (cards.value.some(needsDate)) return '请先补选行动计划复盘日';
  if (
    cards.value.some(
      (c) =>
        c.generate_action &&
        (!choices.value[c.id]?.assignee.id || !choices.value[c.id]?.reviewer.id),
    )
  )
    return '请逐卡核对执行人和复核人，暂无合格人选时保留草稿';
  return '';
});
function can(op: string) {
  return !!row.value?.allowed_operations.includes('inspection.' + op);
}
function assigneeLabel(card: InspectionCard) {
  const selected = choices.value[card.id]?.assignee;
  if (selected?.manual && selected.id) return person(selected.people, selected.id);
  return card.assignee_name_snapshot || (assigneePrompt(card) ? '待选择执行人' : '未指定');
}
function select(card: InspectionCard, field: Field, roster: People): Selection {
  const list = field === 'assignee' ? roster.assignees : roster.reviewers;
  const saved = field === 'assignee' ? (card.assignee_membership_id ?? null) : null;
  const type = card.suggested_action_type;
  const previous = choices.value[card.id]?.[field];
  const retained = previous?.type === type && previous.saved === saved ? previous : undefined;
  // 解析快照只约束空白执行人。手选和已保存的任职仍须按最新名单校验。
  const prompt = field === 'assignee' && !saved ? assigneePrompt(card) : '';
  if (prompt && !retained?.manual) {
    const hint = prompt + (list.length ? '' : '，暂无合格人选，无法派单');
    return { people: list, id: '', hint, type, saved };
  }
  // 预选也是用户已看到的选择。失效后即使再次刷新，也要等用户主动改选。
  const specified = retained?.invalid ? '' : retained?.id || saved || undefined;
  const fix = type === 'COMPLIANCE_FIX';
  const configured =
    field === 'assignee'
      ? roster.default_assignee_membership_id
      : roster.default_reviewer_membership_id;
  const reason = field === 'assignee' ? roster.assignee_reason : roster.reviewer_reason;
  const id = initialChoice(
    list,
    configured,
    specified ?? (!fix && field === 'assignee' ? '' : undefined),
  );
  const invalid = specified !== undefined && !id;
  const manual = retained?.manual;
  const reasonText = fix && !saved && !prompt ? defaultReason(field, reason, '整改') : '';
  let hint: string;
  if (invalid) hint = '已选人员失效，请重新选择';
  else if (!list.length) hint = '';
  else if (manual || saved) hint = '已指定';
  else if (!fix) hint = field === 'assignee' ? '请指定执行人' : '由当前巡查负责人复核';
  else if (id === configured) hint = '已预选门店默认人，可改选';
  else if (retained?.id) hint = '已保留原选择，请核对';
  else hint = '已预选首位，请核对';
  if (!list.length) hint += (hint ? '，' : '') + '暂无合格人选，无法派单';
  if (reasonText && (!manual || invalid)) hint = reasonText + '，' + hint;
  return { people: list, id, hint, type, saved, manual, invalid };
}
function choose(card: string, field: Field, id: string) {
  const selected = choices.value[card][field];
  selected.id = id;
  selected.manual = true;
  selected.invalid = false;
  selected.hint = '已指定';
  preview.value = undefined;
}
function targets(card: InspectionCard) {
  if (card.target_people) return card.target_people.map((p) => p.name).join('、');
  if (!people.value) return card.target_membership_ids.length + ' 人';
  return card.target_membership_ids
    .map((id) => person(people.value!.targets, id) || '已失效')
    .join('、');
}
function evidence(card: InspectionCard) {
  return row.value?.images.filter((i) => card.evidence_image_urls.includes(i.object_key)) ?? [];
}
function stopRoster() {
  rosterRequest++;
  loadingRoster.value = false;
  rosterError.value = '';
}
async function loadRoster(type: ActionItemType | null) {
  stopRoster();
  editorType = type;
  const record = row.value;
  if (!type || !record || !editing.value || !current() || !can('confirm') || rosters.value[type])
    return;
  const request = rosterRequest;
  loadingRoster.value = true;
  try {
    const roster = await report.people(record.id, type);
    if (request === rosterRequest && current() && row.value === record)
      rosters.value[type] = roster;
  } catch (e) {
    if (request === rosterRequest && current() && row.value === record) {
      if (denied(e)) revoke();
      else rosterError.value = message(e) + '，请重新点选待办类型重试';
    }
  } finally {
    if (request === rosterRequest) loadingRoster.value = false;
  }
}
function leave() {
  detach?.();
  preview.value = undefined;
  stopRoster();
  optionsRequest++;
  openingEditor = undefined;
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
  // 回执不明时，以核对页回读的结果为准。明确选回原人或清空也算一次改选。
  if (review.value && pendingAssignment) {
    const { cardId, value } = pendingAssignment;
    const saved = cards.value.find((card) => card.id === cardId);
    if (saved && (saved.assignee_membership_id ?? null) === value) resetAssignee(cardId);
    pendingAssignment = undefined;
  }
  if (data.ai_status === 'PROCESSING') {
    editing.value = '';
    optionsError.value = '';
    return;
  }
  if (data.ai_status === 'CONFIRMED') {
    editing.value = '';
    // 其他页面也可能已完成派单。先清除临时人选，避免标签请求失败时遮盖确认快照。
    choices.value = {};
  }
  if (editing.value && editing.value !== 'new' && !cards.value.some((c) => c.id === editing.value))
    editing.value = '';
  optionsError.value = '';
  loadingOptions.value = true;
  const request = optionsRequest;
  // 仅归档时卡片已带标签与评价人快照。等到开始编辑再查询字典及可评价人员。
  if (archiveOnly.value && !editing.value) {
    tags.value = [];
    people.value = { targets: [], assignees: [], reviewers: [] };
    rosters.value = {};
    choices.value = {};
    loadingOptions.value = false;
    return;
  }
  await loadOptions(data, request);
}
async function loadOptions(data: Inspection, request: number) {
  try {
    const required = new Set<ActionItemType>();
    if (can('confirm') && pending.value) {
      for (const card of cards.value) {
        if (card.generate_action && card.suggested_action_type)
          required.add(card.suggested_action_type);
      }
    }
    const types = [...required];
    const evaluate = can('evaluate') && (can('card.create') || can('card.update'));
    const [dict, roster, lists] = await Promise.all([
      report.tags('B'),
      evaluate && !types.length ? report.people(data.id) : undefined,
      Promise.all(types.map((type) => report.people(data.id, type))),
    ]);

    if (request === optionsRequest && current() && row.value === data) {
      tags.value = dict;
      people.value = roster ?? lists[0] ?? { targets: [], assignees: [], reviewers: [] };
      rosters.value = Object.fromEntries(types.map((type, i) => [type, lists[i]]));
      const next: typeof choices.value = {};
      for (const card of cards.value) {
        const list = card.suggested_action_type && rosters.value[card.suggested_action_type];
        if (card.generate_action && list)
          next[card.id] = {
            assignee: select(card, 'assignee', list),
            reviewer: select(card, 'reviewer', list),
          };
      }
      choices.value = next;
      if (!dict.length) optionsError.value = '暂无可用分类，请刷新重试';
      if (editing.value && editorType) await loadRoster(editorType);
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
  if (
    !preview.value &&
    can(id === 'new' ? 'card.create' : 'card.update') &&
    !busy.value &&
    (ready.value || openingEditor) &&
    !review.value
  ) {
    stopRoster();
    const card = cards.value.find((c) => c.id === id);
    editBase.value = card ? editableFields(card) : '';
    editorType = card?.suggested_action_type ?? null;
    editing.value = id;
    error.value = '';
    if (!tags.value.length && !openingEditor) {
      loadingOptions.value = true;
      const request = ++optionsRequest;
      openingEditor = loadOptions(row.value!, request).finally(() => {
        if (request === optionsRequest) openingEditor = undefined;
      });
    }
  }
}
function cancel() {
  pendingAssignment = undefined;
  if (archiveOnly.value) {
    if (optionsError.value) tags.value = [];
    optionsRequest++;
    openingEditor = undefined;
    loadingOptions.value = false;
    optionsError.value = '';
  }
  stopRoster();
  editorType = null;
  editBase.value = '';
  editing.value = '';
  error.value = '';
}
function closeReview() {
  if (finishReview()) cancel();
}
function resetAssignee(cardId: string) {
  const selected = choices.value[cardId]?.assignee;
  if (selected) selected.saved = undefined;
}
async function save(data: CardInput) {
  if (openingEditor) {
    const request = optionsRequest;
    const editor = editing.value;
    await openingEditor;
    if (request !== optionsRequest || editor !== editing.value) return;
  }
  if (
    !can(editing.value === 'new' ? 'card.create' : 'card.update') ||
    !editing.value ||
    !ready.value ||
    !row.value
  )
    return;
  const id = row.value.id,
    cardId = editing.value;
  if (cardId === 'new') return writeCard(() => report.add(id, data), cancel);
  const request = optionsRequest;
  return writeCard(
    async () => {
      pendingAssignment =
        data.assignee_membership_id === undefined
          ? undefined
          : { cardId, value: data.assignee_membership_id };
      try {
        return await report.edit(id, cardId, data);
      } catch (e) {
        if (
          current() &&
          request === optionsRequest &&
          editing.value === cardId &&
          e instanceof RequestError &&
          e.statusCode === 409 &&
          (e.details as { reason?: string })?.reason === 'REVISION_CONFLICT'
        ) {
          pendingAssignment = undefined;
          stale.value = true;
        }
        throw e;
      }
    },
    () => {
      if (data.assignee_membership_id !== undefined) resetAssignee(cardId);
      cancel();
    },
  );
}
function discard(cardId: string) {
  if (!can('card.discard') || preview.value || !pending.value || editing.value) return;
  return writeCard(() => report.edit(row.value!.id, cardId, { card_status: 'DISCARDED' }), cancel);
}
function confirmationContent(record: Inspection) {
  // 图片签名会轮换。只比对原图键和完整的有效卡片（含关联证据与历史标签）。
  return JSON.stringify({
    status: record.ai_status,
    operations: record.allowed_operations,
    images: record.images?.map((image) => image.object_key),
    cards: record.cards.filter((card) => card.card_status !== 'DISCARDED'),
  });
}
function confirm() {
  if (
    !can('confirm') ||
    !pending.value ||
    editing.value ||
    !ready.value ||
    blocked.value ||
    review.value
  )
    return;
  const id = row.value!.id;
  const decisions: Dispatch[] = cards.value
    .filter((c) => c.generate_action)
    .map((c) => ({
      card_id: c.id,
      assignee_membership_id: choices.value[c.id].assignee.id,
      reviewer_membership_id: choices.value[c.id].reviewer.id,
    }));
  const request = optionsRequest;
  if (
    decisions.length &&
    current() &&
    preview.value &&
    !busy.value &&
    preview.value.expires_at * 1000 > Date.now()
  )
    subscription.value?.request();
  return run(async () => {
    try {
      if (decisions.length && !preview.value) {
        const content = confirmationContent(row.value!);
        const result = await report.preview('inspection.confirm', id, { decisions });
        if (!current() || request !== optionsRequest) return;
        const latest = await report.inspection(id);
        if (!current() || request !== optionsRequest) return;
        if (latest.id !== id) return revoke();
        if (content !== confirmationContent(latest)) {
          error.value = '巡查内容已变化，请重新核对卡片后再确认';
          await accept(latest);
          return;
        }
        preview.value = result;
        return;
      }
      await report.confirm(id, decisions, preview.value?.confirmation_id);
      if (!current() || request !== optionsRequest) return;
      void progress.refresh();
      await reload();
    } catch (e) {
      if (!current() || request !== optionsRequest) return;
      preview.value = undefined;
      if (
        current() &&
        !denied(e) &&
        (!(e instanceof RequestError) || ![400, 422, 429].includes(e.statusCode))
      )
        await reload();
      throw e;
    }
  });
}
</script>
<style scoped lang="scss">
@use '../report/report.scss';
</style>
