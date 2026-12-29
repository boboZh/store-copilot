<template>
  <view class="sheet record-list">
    <inspection-progress />
    <view class="panel">
      <text class="heading">{{ user.currentStore?.storeName }}</text>
      <text class="note">只展示你有权查看的记事与卡片</text>
      <view class="choices">
        <button class="chip" :class="{ selected: !handover }" @tap="filter(false)">全部记事</button>
        <button v-if="floor" class="chip" :class="{ selected: handover }" @tap="filter(true)">
          班次交接
        </button>
      </view>
    </view>
    <navigator
      v-for="row in rows"
      :key="row.id"
      :url="detailUrl('A', row.id)"
      class="panel"
      :class="{ pinned: row.cards[0]?.is_pinned }"
    >
      <view class="row"
        ><text>{{ row.creator_name_snapshot }}</text
        ><text class="note">{{ beijing(row.created_at) }} ›</text></view
      >
      <status-badge
        v-if="row.cards[0]?.is_pinned"
        tone="danger"
        icon="triangle-alert"
        label="置顶 · 食安红线客诉"
      />
      <text v-if="!row.cards.length" class="copy">{{ row.content_text }}</text>
      <view v-for="c in row.cards" :key="c.id">
        <text class="copy">{{ c.summary }}</text>
        <status-badge
          v-if="c.canAck"
          tone="warning"
          icon="clipboard-list"
          label="交接给我 · 待已阅"
        />
        <text v-else-if="c.handover_acked_at" class="note">已阅</text>
      </view>
      <view class="row"
        ><status-badge
          :label="states[row.ai_status]"
          :tone="aiBadges[row.ai_status].tone"
          :icon="aiBadges[row.ai_status].icon"
        /><text class="note">{{ row.cards.length }} 张卡片</text></view
      >
    </navigator>
    <text v-if="error" class="alert">{{ error }}</text>
    <text v-else-if="!rows.length && !busy" class="note">{{
      handover ? '暂无可见交接' : '本店暂无可见记事'
    }}</text>
    <button class="btn" :disabled="busy" :loading="busy" @tap="load(!!next)">
      {{ next ? '加载更多' : '刷新' }}
    </button>
  </view>
</template>
<script setup lang="ts">
import { ref, computed } from 'vue';
import { onLoad } from '@dcloudio/uni-app';
import { useUserStore } from '@/stores';
import { report } from '@/api/report';
import { useList } from '../report/use-list';
import { detailUrl, beijing, aiBadges, states } from '../report/model';
const handover = ref(false);
onLoad((q) => {
  handover.value = q?.handover === '1';
});
const user = useUserStore();
const { rows, load, next, busy, error } = useList(async (cursor) => {
  const store = user.currentStoreId;
  if (!handover.value) return report.memos(store, undefined, cursor);
  const category = (await report.tags('A')).find((c) => c.code === 'HANDOVER');
  if (!category) throw new Error('未找到交接分类，请稍后重试');
  return report.memos(store, category.id, cursor);
});
const floor = computed(() => user.can('memo.handover.read'));
function filter(value: boolean) {
  handover.value = value;
  void load();
}
</script>
<style lang="scss" scoped>
@use '../report/report.scss';
</style>
