<template>
  <view class="page" :class="{ checking: hasStore && !ready }">
    <inspection-progress />
    <view v-if="!appStore.isConnected" class="offline-banner">
      <text>当前离线，联网后将重新核对权限</text>
    </view>

    <view v-if="hasStore && userStore.currentStore">
      <view class="context">
        <text class="badge"
          >{{ userStore.roleName }} ·
          {{
            userStore.currentStore.lifecycleStage
              ? STORE_LIFECYCLE_LABEL[userStore.currentStore.lifecycleStage]
              : '门店'
          }}</text
        >
        <NoticeBell
          v-if="userStore.can('notification.read')"
          :key="userStore.viewEpoch"
          :active="ready"
        />
      </view>
      <view class="welcome">
        <view class="content">
          <text class="title">{{ userStore.currentStore.storeName }}</text>
          <text class="desc">{{ userStore.currentStore.storeCode }}</text>
          <text v-if="userStore.currentStore.lossFrequencyAlert" class="alert">报损频次偏高</text>
          <navigator v-if="switchLabel" class="switch" url="/pages/mine/index" open-type="switchTab"
            >{{ switchLabel }} ›</navigator
          >
        </view>
        <image src="/static/brand/xiaoqing.png" mode="aspectFit" class="guide" aria-hidden="true" />
      </view>
    </view>
    <view
      v-else-if="visible && !userStore.paused && userStore.profile?.platform?.access === 'READY'"
      class="welcome"
    >
      <view class="content">
        <text class="badge">{{ userStore.roleName || '当前角色' }}</text>
        <text class="title">{{ userStore.profile.platform.view_name || '全部获准范围' }}</text>
        <navigator class="switch" url="/pages/mine/index" open-type="switchTab"
          >切换角色与视角 ›</navigator
        >
        <NoticeBell v-if="userStore.can('notification.read')" />
      </view>
    </view>
    <navigator
      v-else-if="userStore.isLoggedIn"
      class="card"
      url="/pages/mine/index"
      open-type="switchTab"
    >
      {{ emptyMessage }} ›
    </navigator>
    <navigator v-else class="card" url="/pages/login/index" open-type="reLaunch"
      >登录后查看门店</navigator
    >
    <button
      v-if="
        !appStore.isConnected &&
        userStore.currentStore &&
        (userStore.canDraft('memo.create') || userStore.canDraft('inspection.create'))
      "
      class="card"
      @tap="record"
    >
      离线录入文字和图片
    </button>
    <template
      v-if="
        visible &&
        !userStore.paused &&
        (userStore.currentStore || userStore.profile?.platform?.access === 'READY')
      "
    >
      <view
        v-if="
          userStore.currentStore &&
          (userStore.can('memo.create') || userStore.can('inspection.create'))
        "
        class="record"
        role="button"
        hover-class="pressed"
        @tap="record"
      >
        <view class="wave" aria-hidden="true"><view /><view /><view /><view /><view /></view>
        <text>语音录入</text>
      </view>
      <HomeTasks
        v-if="userStore.can('action.read') || userStore.can('action.attention.read')"
        :key="userStore.viewEpoch"
        :active="ready"
      />
      <view v-if="progress.canInspect || memos || userStore.can('memo.handover.read')" class="card">
        <navigator
          v-if="progress.canInspect"
          class="entry"
          url="/pages/inspections/index?pending=1"
        >
          <image class="entry-icon" aria-hidden="true" src="/static/icons/clipboard-check.png" />
          <text>待确认巡查</text
          ><text v-if="progress.count" class="count">{{ progress.count }}</text>
          <text v-else>{{ progress.count === 0 ? '暂无' : '查看' }} ›</text>
        </navigator>
        <navigator v-if="progress.canInspect" class="entry" url="/pages/inspections/index"
          ><image
            class="entry-icon"
            aria-hidden="true"
            src="/static/icons/clipboard-pen.png"
          /><text>我的巡查</text><text>全部记录 ›</text></navigator
        >
        <navigator v-if="memos" class="entry" url="/pages/memos/index"
          ><image class="entry-icon" aria-hidden="true" src="/static/icons/file-text.png" /><text
            >随手记事</text
          ><text>查看本店 ›</text></navigator
        >
        <navigator
          v-if="userStore.can('memo.handover.read')"
          class="entry"
          url="/pages/memos/index?handover=1"
          ><image
            class="entry-icon"
            aria-hidden="true"
            src="/static/icons/arrow-right-left.png"
          /><text>门店班次交接板</text><text>查看交接 ›</text></navigator
        >
      </view>
    </template>
  </view>
</template>

<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { onHide, onShow, onUnload } from '@dcloudio/uni-app';
import HomeTasks from './HomeTasks.vue';
import NoticeBell from './NoticeBell.vue';
import { useProgress } from '@/pages/report/progress';
import { useAppStore, useUserStore } from '@/stores';
import { STORE_LIFECYCLE_LABEL } from '@/types/domain';

const appStore = useAppStore();
const userStore = useUserStore();

const progress = useProgress();
// 门店和角色来自当前会话已核验的档案。返回时保留布局，复验通过再开放操作和请求。
const ready = ref(false);
const failed = ref(false);
const hasStore = computed(() =>
  Boolean(
    userStore.isLoggedIn &&
    !userStore.paused &&
    !userStore.switching &&
    !failed.value &&
    userStore.currentStore &&
    userStore.currentRole,
  ),
);
const switchLabel = computed(() => {
  if (userStore.profile?.platform) return '切换角色与视角';
  const stores = userStore.stores.length > 1;
  const roles = (userStore.profile?.roles.length ?? 0) > 1;
  if (stores && roles) return '切换门店与角色';
  if (stores) return '切换门店';
  return roles ? '切换角色' : '';
});
const memos = computed(() => userStore.can('memo.own.read') || userStore.can('memo.managed.read'));
const emptyMessage = computed(() => {
  if (userStore.switching) return '切换待确认，请继续核对企业';
  if (userStore.paused || failed.value) return '权限待核对，请前往我的重试';
  if (userStore.profile?.access === 'NONE') return '暂无产品访问资格，请联系管理员';
  if (userStore.profile?.access === 'BASIC') return '暂无角色，请联系管理员分配';
  if (userStore.profile?.access === 'SELECT_VIEW') return '请选择工作视角';
  return userStore.currentRole ? '当前角色暂无可用门店' : '请选择一个角色进入工作台';
});
function record() {
  if (appStore.isConnected && !ready.value) return;
  if (userStore.canDraft('memo.create') || userStore.canDraft('inspection.create'))
    uni.navigateTo({ url: '/pages/voice/index' });
}
let visit = 0;
let shown = false;
function leave() {
  shown = false;
  ready.value = false;
  visit++;
}
onHide(leave);
onUnload(leave);
async function refresh() {
  ready.value = false;
  failed.value = false;
  const request = ++visit;
  if (!appStore.isConnected || !userStore.isLoggedIn || userStore.switching) return;
  const scope = userStore.draftScope;
  try {
    await userStore.reloadProfile();
    if (request !== visit || scope !== userStore.draftScope) return;
    ready.value = true;
    if (progress.canInspect) void progress.refresh();
  } catch {
    if (request !== visit || scope !== userStore.draftScope) return;
    failed.value = true;
    uni.showToast({ title: '权限更新失败，请到“我的”重试', icon: 'none' });
  }
}
onShow(() => {
  shown = true;
  return refresh();
});
watch(
  () => appStore.isConnected,
  (online) => {
    if (shown && online) void refresh();
  },
);
</script>

<style lang="scss" scoped>
.page {
  min-height: 100vh;
  padding: 20rpx 32rpx calc(32rpx + env(safe-area-inset-bottom));
  background: linear-gradient(#e0f6ef, #f2f6f5 480rpx);
  color: #142e2b;
}
.checking {
  pointer-events: none;
}
.welcome {
  position: relative;
  overflow: hidden;
  background: linear-gradient(120deg, #c4f4e8, #abe9d9);
  border-radius: 36rpx;
  margin-bottom: 24rpx;
}
.context {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16rpx;
  margin-bottom: 20rpx;
  overflow-wrap: anywhere;
}
.record.pressed {
  background: $sc-pressed;
}
.content {
  position: relative;
  z-index: 1;
  width: 66%;
  padding: 36rpx 0 32rpx 32rpx;
  word-break: break-all;
}
.guide {
  position: absolute;
  right: 0;
  bottom: 0;
  width: 36%;
  height: 100%;
  max-height: 310rpx;
  object-position: bottom;
}
.switch {
  display: inline-flex;
  align-items: center;
  min-height: 48px;
  background: #103d37;
  color: white;
  padding: 12rpx 24rpx;
  border-radius: 99rpx;
  margin-top: 24rpx;
  font-size: 26rpx;
}

.record {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 20rpx;
  min-height: 56px;
  padding: 28rpx;
  margin-bottom: 32rpx;
  font-size: 36rpx;
  font-weight: 600;
  border-radius: 28rpx;
  color: #fff;
  background: #006e61;
}
.wave {
  display: flex;
  align-items: center;
  gap: 6rpx;
}
.wave view {
  width: 5rpx;
  height: 16rpx;
  border-radius: 6rpx;
  background: #d5f6f0;
}
.wave view:nth-child(even) {
  height: 32rpx;
}
.wave view:nth-child(3) {
  height: 48rpx;
}

.offline-banner {
  margin-bottom: 24rpx;
  padding: 18rpx 24rpx;
  border-radius: $sc-radius-sm;
  background-color: $sc-danger-soft;
  color: $sc-danger;
  font-size: 24rpx;
}

.card {
  margin-bottom: 24rpx;
  padding: 20rpx 28rpx;
  border-radius: $sc-radius-lg;
  background-color: $sc-bg-card;
  border: 1rpx solid $sc-border-color;
}

.title {
  display: block;
  font-size: 44rpx;
  font-weight: 600;
  margin: 0 0 4rpx;
}
.badge {
  font-size: 28rpx;
  color: #103d37;
}

.desc {
  display: block;
  color: #365651;
  font-size: 26rpx;
}

.entry {
  display: flex;
  align-items: center;
  gap: 16rpx;
  min-height: 48px;
  font-weight: 600;
  color: #103d37;
}
.entry + .entry {
  border-top: 1rpx solid $sc-border-color;
}
.entry-icon {
  flex-shrink: 0;
  width: 40rpx;
  height: 40rpx;
}
.entry text + text {
  flex-shrink: 0;
  margin-left: auto;
  text-align: right;
  font-size: 26rpx;
  color: #006e61;
}
.entry text.count {
  background: $sc-danger;
  color: white;
  border-radius: 40rpx;
  padding: 2rpx 16rpx;
}
.alert {
  display: block;
  color: $sc-danger;
  font-weight: 600;
}
</style>
