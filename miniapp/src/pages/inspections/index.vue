<template>
  <view class="sheet record-list">
    <inspection-progress />
    <view class="panel">
      <text class="heading">我负责的巡查</text>
      <text class="note">含接任的巡查，确认前不会派单</text>
      <view class="choices">
        <button class="chip" :class="{ selected: !pending }" @tap="filter(false)">全部记录</button>
        <button class="chip" :class="{ selected: pending }" @tap="filter(true)">待确认</button>
      </view>
    </view>
    <navigator v-for="item in rows" :key="item.id" class="panel" :url="detailUrl('B', item.id)">
      <view class="row"
        ><text class="heading">{{ storeName(item.store_id) }}</text
        ><status-badge
          :label="states[item.ai_status]"
          :tone="aiBadges[item.ai_status].tone"
          :icon="aiBadges[item.ai_status].icon"
      /></view>
      <text class="copy">{{ item.raw_text.slice(0, 100) }}</text>
      <text class="note"
        >{{ beijing(item.created_at) }} · {{ item.supervisor_name_snapshot }} ›</text
      >
    </navigator>
    <text v-if="error" class="alert">{{ error }}</text>
    <text v-else-if="!rows.length && !busy" class="note">{{
      pending ? '暂无待确认巡查' : '暂无巡查记录'
    }}</text>
    <button class="btn" :disabled="busy" :loading="busy" @tap="load(!!next)">
      {{ next ? '加载更多' : '刷新' }}
    </button>
  </view>
</template>
<script setup lang="ts">
import { ref } from 'vue';
import { onLoad } from '@dcloudio/uni-app';
import { report } from '@/api/report';
import { useList } from '../report/use-list';
import { detailUrl, beijing, aiBadges, states } from '../report/model';
const pending = ref(false);
onLoad((q) => {
  pending.value = q?.pending === '1';
});
const { user, rows, load, next, busy, error } = useList((cursor) =>
  report.inspections(pending.value ? 'PENDING_CONFIRM' : undefined, cursor),
);
function storeName(id: string) {
  return user.stores.find((s) => s.storeId === id)?.storeName;
}
function filter(value: boolean) {
  pending.value = value;
  void load();
}
</script>
<style lang="scss" scoped>
@use '../report/report.scss';
</style>
