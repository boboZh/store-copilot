<template>
  <view class="sheet">
    <view class="row">
      <text class="heading">工作提醒</text>
      <button class="chip" :disabled="busy || !!opening" @tap="refresh">刷新</button>
    </view>
    <text v-if="error || problem" class="alert">{{ error || problem }}</text>
    <view v-if="rows.length" class="panel notices">
      <button
        v-for="row in rows"
        :key="row.id"
        class="entry"
        :class="{ read: row.is_read }"
        :disabled="!!opening || busy"
        @tap="open(row)"
      >
        <view class="body">
          <view class="meta">
            <text v-if="!row.is_read" class="dot" aria-label="未读"></text>
            <text class="kind">{{ labels[row.scene] || '工作提醒' }}</text>
            <text class="time">{{ beijing(row.created_at) }}</text>
          </view>
          <text class="title">{{ row.title }}</text>
        </view>
        <text class="arrow">{{ opening === row.id ? '…' : '›' }}</text>
      </button>
    </view>
    <text v-if="busy" class="note">正在加载消息…</text>
    <text v-else-if="!error && !rows.length" class="note">暂无工作提醒</text>
    <button v-else-if="next" class="btn" :disabled="!!opening" @tap="load(true)">加载更多</button>
  </view>
</template>
<script setup lang="ts">
import { ref, watch } from 'vue';
import { onHide, onUnload } from '@dcloudio/uni-app';
import { fetchNotices, markRead, destination, type Notice } from '@/api/notifications';
import { useList } from '../report/use-list';
import { beijing, denied } from '../report/model';

const labels: Record<string, string> = {
  FOOD_SAFETY_DISPATCH: '食安红线派单',
  VERIFY_PENDING: '整改待验收',
  OVERDUE_ALERT: '超期提醒',
  DUE_SOON: '明日截止',
  REVIEW_DAY: '今日复盘或截止',
  VERIFY_REJECTED: '整改已打回',
  FOOD_SAFETY_COMPLAINT: '食安客诉',
  LOSS_FREQ_ALERT: '报损预警',
  HANDOVER_ASSIGNED: '班次交接',
};
const { user, rows, next, busy, error, load } = useList<Notice>(async (cursor) => {
  if (!user.can('notification.read')) throw new Error('当前角色无法查看提醒');
  return fetchNotices(cursor);
});
const opening = ref(''),
  problem = ref('');
let visit = 0;
function reset() {
  visit++;
  opening.value = '';
  problem.value = '';
}
onHide(reset);
onUnload(reset);
watch(() => user.viewEpoch, reset, { flush: 'sync' });
function refresh() {
  if (busy.value || opening.value) return;
  problem.value = '';
  void load();
}
async function open(row: Notice) {
  if (!user.can('notification.read') || opening.value || busy.value || !rows.value.includes(row))
    return;
  const current = visit;
  const scope = user.draftScope;
  opening.value = row.id;
  problem.value = '';
  try {
    const url = destination(row);
    const mark = !row.is_read && user.can('notification.mark');
    if (mark) await markRead(row.id);
    if (current !== visit) return;
    user.checkScope(scope);
    if (mark)
      rows.value = rows.value.map((item) =>
        item.id === row.id ? { ...item, is_read: true } : item,
      );
    await uni.navigateTo({ url });
  } catch (e) {
    if (current !== visit) return;
    problem.value = denied(e)
      ? '权限或内容已变化，请核对最新消息'
      : '未能打开详情，请核对消息状态后重试';
    await load();
  } finally {
    if (current === visit) opening.value = '';
  }
}
</script>
<style scoped lang="scss">
@use '../report/report.scss';
.notices {
  margin-top: 26rpx;
  padding: 0 28rpx;
}
.entry {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 20rpx;
  text-align: left;
  margin: 0;
  padding: 30rpx 0;
  background: white;
  border-radius: 0;
  line-height: 1.5;
  color: $sc-text-primary;
}
.entry + .entry {
  border-top: 1px solid $sc-border-color;
}
.entry::after {
  border: 0;
}
.body {
  flex: 1;
  min-width: 0;
}
.meta {
  display: flex;
  align-items: center;
  gap: 10rpx;
  flex-wrap: wrap;
  font-size: 24rpx;
}
.dot {
  background: $sc-danger;
  width: 14rpx;
  height: 14rpx;
  border-radius: 50%;
}
.kind {
  color: #006e61;
  font-weight: 600;
}
.time {
  color: $sc-text-muted;
  margin-left: auto;
}
.title {
  display: block;
  font-size: 30rpx;
  margin-top: 10rpx;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.read .title,
.read .kind {
  color: $sc-text-secondary;
  font-weight: 400;
}
.arrow {
  color: $sc-text-secondary;
  font-size: 38rpx;
}
</style>
