<template>
  <view>
    <text class="label">摘要</text>
    <textarea
      v-model="form.summary"
      class="field"
      :maxlength="-1"
      :disabled="busy"
      placeholder="写下这张卡的内容"
    />
    <text class="label">一级分类</text>
    <view class="choices">
      <button
        v-for="c in tags"
        :key="c.id"
        class="chip"
        :class="{ selected: c.id === form.category_id }"
        :disabled="busy"
        @tap="category(c.id)"
      >
        {{ c.name }}
      </button>
    </view>
    <view v-if="group">
      <text class="label">二级标签 · 可多选</text>
      <view class="choices">
        <button
          v-for="t in group.items"
          :key="t.id"
          class="chip"
          :class="{ selected: form.tag_item_ids.includes(t.id) }"
          :disabled="busy"
          @tap="form.tag_item_ids = toggle(form.tag_item_ids, t.id)"
        >
          {{ form.tag_item_ids.includes(t.id) ? '✓ ' : '' }}{{ t.name }}
        </button>
      </view>
    </view>
    <text v-if="staleTags" class="alert">部分标签已停用，请重新选择。</text>
    <text class="label">自由关键词</text>
    <textarea
      v-model="words"
      class="field"
      :disabled="busy"
      :maxlength="-1"
      placeholder="每行一个关键词"
    />
    <text class="label">风险等级</text>
    <view class="choices">
      <button
        v-for="risk in risks"
        :key="risk"
        class="chip"
        :class="{ selected: form.risk_level === risk }"
        :disabled="busy"
        @tap="form.risk_level = risk"
      >
        {{ riskNames[risk] }}
      </button>
    </view>
    <template v-if="people">
      <text class="label">评价对象 · 可多选</text>
      <text v-if="!people.targets.length" class="note">本店暂无可选人员</text>
      <view class="choices">
        <button
          v-for="p in people.targets"
          :key="p.user_id"
          class="chip"
          :disabled="busy"
          :class="{ selected: form.target_user_ids.includes(p.user_id) }"
          @tap="form.target_user_ids = toggle(form.target_user_ids, p.user_id)"
        >
          {{ form.target_user_ids.includes(p.user_id) ? '✓ ' : '' }}{{ p.name }}
        </button>
      </view>
      <button v-if="invalidTargets" class="btn" :disabled="busy" @tap="removeInvalid">
        移除已失效的评价对象
      </button>
      <label class="row dispatch">
        <text class="label">确认后生成待办</text>
        <switch
          color="#006e61"
          :checked="form.generate_action"
          :disabled="busy"
          @change="changeAction"
        />
      </label>
      <template v-if="form.generate_action">
        <text class="label">待办类型</text>
        <view class="choices">
          <button
            v-for="kind in types"
            :key="kind"
            class="chip"
            :class="{ selected: form.suggested_action_type === kind }"
            :disabled="busy"
            @tap="selectActionType(kind)"
          >
            {{ actionNames[kind] }}
          </button>
        </view>
        <text class="label">责任人</text>
        <view class="choices">
          <button
            class="chip"
            :disabled="busy"
            :class="{ selected: !form.assignee_user_id }"
            @tap="form.assignee_user_id = null"
          >
            默认 · {{ person(people.assignees, people.default_assignee_user_id) || '需指定' }}
          </button>
          <button
            v-for="p in people.assignees"
            :key="p.user_id"
            class="chip"
            :disabled="busy"
            :class="{ selected: form.assignee_user_id === p.user_id }"
            @tap="form.assignee_user_id = p.user_id"
          >
            {{ p.name }}
          </button>
        </view>
        <Deadline
          :value="form.deadline_at"
          :disabled="busy"
          clearable
          :review="form.suggested_action_type === 'ACTION_PLAN'"
          @change="form.deadline_at = $event || null"
        />
      </template>
      <text v-else class="note">仅归档，不派单。</text>
      <Photos
        v-if="images?.length"
        :images="images"
        :disabled="busy"
        :selected="form.evidence_image_urls"
        @change="form.evidence_image_urls = $event"
      />
    </template>
    <text v-if="problem" class="alert">{{ problem }}</text>
    <text v-if="error" class="alert">{{ error }}</text>
    <button
      class="btn primary"
      :disabled="busy || saveDisabled || !!problem"
      :loading="busy"
      @tap="save"
    >
      {{ people ? '保存卡片' : '确认归类' }}
    </button>
    <button class="btn" :disabled="busy" @tap="emit('cancel')">取消</button>
  </view>
</template>
<script setup lang="ts">
import { ref, computed } from 'vue';
import type { RiskLevel, ActionItemType } from '@/types/domain';
import type { CardInput, Category, InspectionCard, People, Photo } from '@/api/report';
import { draft, riskNames, actionNames, toggle, person } from './model';
import Deadline from './Deadline.vue';
import Photos from './Photos.vue';
const props = defineProps<{
  tags: Category[];
  people?: People;
  card?: InspectionCard;
  images?: Photo[];
  first?: boolean;
  saveDisabled?: boolean;
  busy: boolean;
  error: string;
}>();
const emit = defineEmits<{ save: [data: CardInput]; cancel: [] }>();
const risks = Object.keys(riskNames) as RiskLevel[];
const types = Object.keys(actionNames) as ActionItemType[];
const form = ref(draft(props.card, props.first ? props.images?.map((p) => p.object_key) : []));
const words = ref(form.value.free_keywords.join('\n'));
const group = computed(() => props.tags.find((t) => t.id === form.value.category_id));
const staleTags = computed(() =>
  form.value.tag_item_ids.some((id) => !group.value?.items.some((t) => t.id === id)),
);
const invalidTargets = computed(() =>
  form.value.target_user_ids.some((id) => !person(props.people?.targets ?? [], id)),
);
const problem = computed(() => {
  const f = form.value;
  if (!f.summary.trim()) return '请填写摘要';
  if (!group.value || !f.tag_item_ids.length || staleTags.value)
    return '请选择分类和至少一个有效标签';
  if (invalidTargets.value) return '请核对评价对象';
  if (f.generate_action && !f.suggested_action_type) return '请选择待办类型';
  if (
    f.generate_action &&
    f.assignee_user_id &&
    !person(props.people?.assignees ?? [], f.assignee_user_id)
  )
    return '原责任人已失效，请重新选择';
  return '';
});
function category(id: string) {
  if (id !== form.value.category_id || staleTags.value) form.value.tag_item_ids = [];
  form.value.category_id = id;
}
function removeInvalid() {
  form.value.target_user_ids = form.value.target_user_ids.filter((id) =>
    person(props.people?.targets ?? [], id),
  );
}
function changeAction(e: Event) {
  form.value.generate_action = (e as CustomEvent<{ value: boolean }>).detail.value;
}
function selectActionType(kind: ActionItemType) {
  const card = form.value;
  if (kind === 'ACTION_PLAN' && card.suggested_action_type !== kind) card.deadline_at = null;
  card.suggested_action_type = kind;
}
function save() {
  if (props.busy || props.saveDisabled || problem.value) return;
  const data = {
    ...form.value,
    free_keywords: [
      ...new Set(
        words.value
          .split('\n')
          .map((w) => w.trim())
          .filter(Boolean),
      ),
    ],
  };
  if (!data.generate_action) {
    data.assignee_user_id = null;
    data.deadline_at = null;
    data.suggested_action_type = null;
  }
  emit('save', data);
}
</script>
<style lang="scss" scoped>
@use './report.scss';
.dispatch {
  min-height: 48px;
}
</style>
