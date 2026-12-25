<template>
  <view class="panel">
    <text class="heading">新建下一轮行动计划</text>
    <text class="note">{{ store }} · 上一轮已完成。取消新建不会撤回完成记录。</text>
    <text class="label">计划标题</text>
    <textarea v-model="title" class="field title" :maxlength="-1" :disabled="locked" />
    <text class="label">具体计划</text>
    <textarea v-model="description" class="field" :maxlength="-1" :disabled="locked" />
    <text class="label">一级分类</text>
    <view class="choices">
      <button
        v-for="group in groups"
        :key="group.id"
        class="chip"
        :disabled="locked"
        :class="{ selected: category === group.id }"
        @tap="selectGroup(group.id)"
      >
        {{ group.name }}
      </button>
    </view>
    <text class="label">二级标签</text>
    <view v-if="currentGroup" class="choices">
      <button
        v-for="tag in currentGroup.items"
        :key="tag.id"
        class="chip"
        :disabled="locked"
        :class="{ selected: selected.includes(tag.id) }"
        @tap="selected = toggle(selected, tag.id)"
      >
        {{ tag.name }}
      </button>
    </view>
    <button v-if="staleTags" class="btn" :disabled="locked" @tap="selected = validTags">
      移除已失效标签
    </button>
    <text class="label">自由关键词</text>
    <textarea
      v-model="words"
      class="field"
      placeholder="每行一个关键词"
      :maxlength="-1"
      :disabled="locked"
    />
    <text class="label">风险等级</text>
    <view class="choices">
      <button
        v-for="risk in risks"
        :key="risk"
        class="chip"
        :class="{ selected: level === risk }"
        :disabled="locked"
        @tap="level = risk"
      >
        {{ riskNames[risk] }}
      </button>
    </view>
    <text class="label">执行人</text>
    <text v-if="!people.length && !loading" class="note">暂无可用人选</text>
    <view class="choices">
      <button
        v-for="p in people"
        :key="p.user_id"
        class="chip"
        :disabled="locked"
        :class="{ selected: assignee === p.user_id }"
        @tap="assignee = p.user_id"
      >
        {{ p.name }}{{ p.user_id === reviewer ? '（本人）' : '' }}
      </button>
    </view>
    <text class="note">复核人 · {{ item.reviewer_name_snapshot }}（本人）</text>
    <Deadline :value="date" review :disabled="locked" @change="date = $event" />
    <text v-if="error" class="alert">{{ error }}</text>
    <button v-if="!pending" class="btn" :disabled="locked" @tap="load(false)">
      刷新人选及标签
    </button>
    <view class="choices">
      <button class="btn" :disabled="saving || disabled" @tap="emit('cancel')">
        {{ pending ? '退出并核对待办' : '取消新建' }}
      </button>
      <button class="btn primary" :loading="saving" :disabled="!ready" @tap="save">
        {{ pending ? '按原提交重试' : '确认新建' }}
      </button>
    </view>
  </view>
</template>
<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef } from 'vue';
import { report, type Action, type Category, type Person } from '@/api/report';
import type { RiskLevel } from '@/types/domain';
import { http } from '@/utils/request';
import { RequestError } from '@/types/api';
import { useUserStore } from '@/stores';
import { message, toggle, riskNames } from '../report/model';
import Deadline from '../report/Deadline.vue';
import { submissionId } from './submission-id';

interface Options {
  assignees: Person[];
  default_assignee_user_id: string | null;
}
const props = defineProps<{
  item: Action & { category_id: string };
  store: string;
  disabled: boolean;
}>();
const emit = defineEmits<{ cancel: []; created: [action: Action] }>();
const user = useUserStore(),
  scope = user.draftScope;
const reviewer = props.item.reviewer_user_id;
const title = ref(props.item.title),
  description = ref(props.item.description);
const words = ref(props.item.free_keywords.join('\n')),
  level = ref(props.item.risk_level);
const risks = Object.keys(riskNames) as RiskLevel[];
const category = ref(props.item.category_id),
  selected = ref(props.item.tag_items.map((t) => t.id));
const groups = ref<Category[]>([]),
  people = ref<Person[]>([]);
const assignee = ref(''),
  date = ref(''),
  loading = ref(false),
  saving = ref(false),
  error = ref('');
const pending = shallowRef<ReturnType<typeof payload>>();
const currentGroup = computed(() => groups.value.find((g) => g.id === category.value));
const validTags = computed(() =>
  selected.value.filter((id) => currentGroup.value?.items.some((t) => t.id === id)),
);
const staleTags = computed(() => validTags.value.length !== selected.value.length);
const locked = computed(() => props.disabled || loading.value || saving.value || !!pending.value);
const ready = computed(
  () =>
    !props.disabled &&
    !saving.value &&
    !loading.value &&
    (!!pending.value ||
      (!!title.value.trim() &&
        !!description.value.trim() &&
        currentGroup.value &&
        !staleTags.value &&
        !!date.value &&
        people.value.some((p) => p.user_id === assignee.value))),
);
let mounted = true;
onBeforeUnmount(() => {
  mounted = false;
});
function current() {
  return mounted && user.draftScope === scope && user.profile?.userId === reviewer;
}
function selectGroup(id: string) {
  if (category.value !== id) {
    category.value = id;
    selected.value = [];
  }
}
async function load(initial: boolean) {
  if (loading.value || !current() || pending.value) return;
  loading.value = true;
  assignee.value = '';
  people.value = [];
  if (!initial) error.value = '请重新选择执行人';
  try {
    const [roster, tags] = await Promise.all([
      http.get<Options>(
        '/stores/' + props.item.store_id + '/action-plan-options',
        {},
        { silentError: true },
      ),
      report.tags('B'),
    ]);
    if (!current()) return;
    people.value = roster.assignees;
    groups.value = tags;
    if (initial) assignee.value = roster.default_assignee_user_id ?? '';
  } catch (e) {
    error.value = message(e);
  } finally {
    loading.value = false;
  }
}
function payload(client_msg_id: string) {
  return {
    client_msg_id,
    store_id: props.item.store_id,
    title: title.value.trim(),
    description: description.value.trim(),
    category_id: category.value,
    tag_item_ids: [...selected.value],
    free_keywords: words.value
      .split('\n')
      .map((w) => w.trim())
      .filter(Boolean),
    risk_level: level.value,
    assignee_user_id: assignee.value,
    reviewer_user_id: reviewer,
    action_type: 'ACTION_PLAN',
    deadline_at: date.value,
    evidence_image_urls: [],
  };
}
async function save() {
  if (!current() || !ready.value) return;
  saving.value = true;
  error.value = '';
  try {
    const body = pending.value ?? payload(await submissionId());
    if (!current() || props.disabled) return;
    pending.value = body;
    const action = await http.post<Action>('/actions', body, { silentError: true });
    if (current()) emit('created', action);
  } catch (e) {
    if (!current()) return;
    if (e instanceof RequestError && [400, 401, 403, 404, 409, 422].includes(e.statusCode)) {
      pending.value = undefined;
      if (e.statusCode === 409 || e.statusCode === 400) await load(false);
      error.value = message(e);
    } else
      error.value = pending.value ? '新单回执不明。请按原提交重试，或退出后核对待办。' : message(e);
  } finally {
    saving.value = false;
  }
}
void load(true);
</script>
<style scoped lang="scss">
@use '../report/report.scss';
.field {
  box-sizing: border-box;
}
textarea.title {
  height: 120rpx;
}
</style>
