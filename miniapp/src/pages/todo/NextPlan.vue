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
        :key="p.membership_id"
        class="chip"
        :disabled="locked"
        :class="{ selected: assignee === p.membership_id }"
        @tap="assignee = p.membership_id"
      >
        {{ p.name }}{{ p.membership_id === reviewer ? '（本人）' : '' }}
      </button>
    </view>
    <text class="note">复核人 · {{ item.reviewer_name_snapshot }}（本人）</text>
    <Deadline :value="date" review :disabled="locked" @change="date = $event" />
    <view v-if="confirmed" class="panel">
      <text class="heading">核对下一轮</text
      ><text class="copy">{{ confirmed.title }} · {{ confirmed.description }}</text>
      <text class="note"
        >{{ confirmed.assignee.name }} 执行 · {{ confirmed.reviewer.name }} 复盘 ·
        {{ beijing(confirmed.deadline_at) }}</text
      >
      <button
        v-if="!uncertain"
        class="btn"
        :disabled="saving || disabled"
        @tap="pending = undefined"
      >
        返回修改
      </button>
    </view>
    <text v-if="error" class="alert">{{ error }}</text>
    <button v-if="!pending" class="btn" :disabled="locked" @tap="load(false)">
      刷新人选及标签
    </button>
    <view class="choices">
      <button class="btn" :disabled="saving || disabled" @tap="emit('cancel')">
        {{ uncertain ? '退出并核对待办' : '取消新建' }}
      </button>
      <button class="btn primary" :loading="saving" :disabled="!ready" @tap="save">
        {{ uncertain ? '已核对，按原提交重试' : pending ? '确认新建' : '预览下一轮' }}
      </button>
    </view>
  </view>
</template>
<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import {
  report,
  type Action,
  type TaskPreview,
  type Receipt,
  type Category,
  type Person,
} from '@/api/report';
import type { RiskLevel } from '@/types/domain';
import { http } from '@/utils/request';
import { RequestError } from '@/types/api';
import { useUserStore } from '@/stores';
import { beijing, message, toggle, riskNames } from '../report/model';
import Deadline from '../report/Deadline.vue';
import { submissionId } from './submission-id';

interface Options {
  assignees: Person[];
}
const props = defineProps<{
  item: Action & { category_id: string };
  store: string;
  disabled: boolean;
  suspended?: boolean;
}>();
const emit = defineEmits<{ cancel: []; created: [action: Action | Receipt] }>();
const user = useUserStore(),
  scope = user.draftScope;
const reviewer = props.item.reviewer_membership_id;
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
const pending = shallowRef<{ body: ReturnType<typeof payload>; preview: TaskPreview }>();
const uncertain = ref(false);
const confirmed = computed(() => pending.value?.preview.summary.items[0]);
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
        people.value.some((p) => p.membership_id === assignee.value))),
);
let mounted = true,
  generation = 0,
  epoch = user.viewEpoch,
  creating = false,
  interruptedId = '';
const unknownResult = '新单回执不明，请先到待办核对。重试会使用同一提交标识。';
onBeforeUnmount(() => {
  mounted = false;
});
function current(request: number) {
  return (
    mounted &&
    request === generation &&
    !props.suspended &&
    !user.paused &&
    epoch === user.viewEpoch &&
    user.draftScope === scope &&
    props.item.reviewer_membership_id === reviewer &&
    user.profile?.membershipId === reviewer
  );
}
watch(
  () => props.suspended,
  (paused) => {
    if (paused) {
      generation++;
      if (creating) uncertain.value = true;
      creating = loading.value = saving.value = false;
      // 已发出的创建只能核对后按原参数重放。未提交的预览则一律作废。
      if (uncertain.value) return;
      if (pending.value) interruptedId = pending.value.body.client_msg_id;
      pending.value = undefined;
      people.value = [];
      groups.value = [];
    } else {
      epoch = user.viewEpoch;
      error.value = uncertain.value ? unknownResult : '请重新预览并核对下一轮';
      if (!uncertain.value) void load(true);
    }
  },
);
function selectGroup(id: string) {
  if (category.value !== id) {
    category.value = id;
    selected.value = [];
  }
}
async function load(initial: boolean) {
  const request = generation;
  if (loading.value || !current(request) || pending.value) return;
  loading.value = true;
  people.value = [];
  if (!initial) error.value = uncertain.value ? unknownResult : '';
  try {
    const [roster, tags] = await Promise.all([
      http.get<Options>(
        '/stores/' + props.item.store_id + '/action-plan-options',
        {},
        { silentError: true },
      ),
      report.tags('B'),
    ]);
    if (!current(request)) return;
    people.value = roster.assignees;
    groups.value = tags;
    if (assignee.value && !people.value.some((p) => p.membership_id === assignee.value)) {
      assignee.value = '';
      error.value = '执行人已失效，请重新选择';
    }
  } catch (e) {
    if (current(request)) error.value = message(e);
  } finally {
    if (current(request)) loading.value = false;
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
    assignee_membership_id: assignee.value,
    reviewer_membership_id: reviewer,
    action_type: 'ACTION_PLAN',
    deadline_at: date.value,
    evidence_image_urls: [],
  };
}
async function save() {
  const request = generation;
  if (!current(request) || !ready.value) return;
  saving.value = true;
  error.value = '';
  try {
    if (!pending.value) {
      const id = interruptedId || (await submissionId());
      if (!current(request) || props.disabled) return;
      interruptedId = id;
      const body = payload(id);
      const preview = await report.preview('action.plan.create', null, body);
      if (!current(request) || props.disabled) return;
      if (body.tag_item_ids.length) {
        const previous = currentGroup.value;
        const latest = await report.tags('B');
        if (!current(request) || props.disabled) return;
        groups.value = latest;
        const group = latest.find((g) => g.id === body.category_id);
        const changed = body.tag_item_ids.some((tag) => {
          const name = group?.items.find((t) => t.id === tag)?.name;
          return !name || previous?.items.find((t) => t.id === tag)?.name !== name;
        });
        if (changed) {
          error.value = '所选标签已失效或改名，请重新核对后预览';
          return;
        }
      }
      interruptedId = '';
      uncertain.value = false;
      pending.value = { body, preview };
      return;
    }
    const { body, preview } = pending.value;
    creating = true;
    const action = await http.post<Action | Receipt>(
      '/actions',
      { ...body, confirmation_id: preview.confirmation_id },
      { silentError: true },
    );
    if (current(request)) emit('created', action);
  } catch (e) {
    if (!current(request)) return;
    creating = false;
    // 重试在鉴权阶段被拦截，服务端还没查到原回执。续期后仍须手动按原确认重试。
    if (uncertain.value && e instanceof RequestError && e.statusCode === 401) {
      error.value = message(e) + '。' + unknownResult;
      return;
    }
    if (e instanceof RequestError && [400, 401, 403, 404, 409, 422].includes(e.statusCode)) {
      pending.value = undefined;
      uncertain.value = false;
      if (e.statusCode === 409 || e.statusCode === 400) await load(false);
      if (current(request)) error.value = message(e);
    } else if (pending.value) {
      uncertain.value = true;
      error.value = unknownResult;
    } else error.value = message(e);
  } finally {
    if (current(request)) {
      creating = false;
      saving.value = false;
    }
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
