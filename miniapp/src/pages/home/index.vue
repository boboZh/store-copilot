<template>
  <view class="page">
    <inspection-progress />
    <view v-if="!appStore.isConnected" class="offline-banner">
      <text>当前处于离线状态，待网络恢复后可同步数据</text>
    </view>

    <view v-if="userStore.currentStore && userStore.currentRole" class="welcome">
      <view v-if="visible" class="inbox">
        <NoticeBell />
      </view>
      <view class="content">
        <text class="badge"
          >{{ ROLE_LABEL[userStore.currentRole] }} ·
          {{ STORE_LIFECYCLE_LABEL[userStore.currentStore.lifecycleStage] }}</text
        >
        <text class="title">{{ userStore.currentStore.storeName }}</text>
        <text class="desc">{{ userStore.currentStore.storeCode }}</text>
        <text v-if="userStore.currentStore.lossFrequencyAlert" class="alert">报损频次偏高</text>
        <navigator class="switch" url="/pages/mine/index" open-type="switchTab"
          >切换门店与角色 ›</navigator
        >
      </view>
      <image src="/static/brand/xiaoqing.png" mode="aspectFit" class="guide" />
    </view>
    <navigator v-else class="card" url="/pages/login/index" open-type="reLaunch"
      >登录后查看门店</navigator
    >
    <navigator
      v-if="userStore.currentStore && userStore.currentRole"
      class="record"
      url="/pages/voice/index"
    >
      <view class="wave" aria-hidden="true"><view /><view /><view /><view /><view /></view>
      <text>语音录入</text>
    </navigator>
    <HomeTasks
      v-if="visible && userStore.currentStore"
      :key="userStore.draftScope + userStore.currentRole + userStore.currentStoreId"
    />
    <view v-if="userStore.currentStore" class="card">
      <navigator
        v-if="progress.canInspect && !userStore.isSupervisor"
        class="entry"
        url="/pages/inspections/index?pending=1"
      >
        <text>待确认巡查</text>
        <text v-if="progress.count" class="count">{{ progress.count }}</text>
        <text v-else>{{ progress.count === 0 ? '暂无' : '查看' }} ›</text>
      </navigator>
      <navigator v-if="progress.canInspect" class="entry" url="/pages/inspections/index"
        ><text>我的巡查</text><text>全部记录 ›</text></navigator
      >
      <navigator class="entry" url="/pages/memos/index"
        ><text>随手记事</text><text>查看本店 ›</text></navigator
      >
      <navigator v-if="floor" class="entry" url="/pages/memos/index?handover=1"
        ><text>门店班次交接板</text><text>查看交接 ›</text></navigator
      >
    </view>
    <view v-if="appConfig.voicePocUrl && appConfig.voicePocToken" class="card">
      <navigator url="/pages/voice-poc/index">开发调试 · 语音录入</navigator>
    </view>

    <view v-if="development" class="card">
      <text class="section-title">服务端连通性检查</text>
      <text class="meta">API 基地址：{{ appConfig.apiBaseUrl }}</text>
      <view class="actions">
        <button class="btn-primary" :loading="checking" @tap="handleCheckServer">
          检查 /health/live
        </button>
      </view>
      <text v-if="healthStatus" class="status-text">{{ healthStatus }}</text>
    </view>
  </view>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue';
import { onHide, onShow } from '@dcloudio/uni-app';
import HomeTasks from './HomeTasks.vue';
import NoticeBell from './NoticeBell.vue';
import { useProgress } from '@/pages/report/progress';
import { fetchHealthLive } from '@/api/health';
import { appConfig } from '@/config';
import { useAppStore, useUserStore } from '@/stores';
import { ROLE_LABEL, STORE_LIFECYCLE_LABEL } from '@/types/domain';

const appStore = useAppStore();
const userStore = useUserStore();

const progress = useProgress();
const floor = computed(() =>
  userStore.currentStore?.roles.some((r) => r === 'MANAGER' || r === 'STAFF' || r === 'PART_TIME'),
);
const visible = ref(false);
let visit = 0;
onHide(() => {
  visible.value = false;
  visit++;
});
onShow(async () => {
  visible.value = true;
  const request = ++visit;
  void progress.refresh();
  if (
    !appStore.isConnected ||
    !userStore.isLoggedIn ||
    !userStore.currentStore?.roles.includes('SUPERVISOR')
  )
    return;
  const { draftScope, currentStoreId } = userStore;
  try {
    await userStore.reloadProfile();
  } catch {
    if (
      request === visit &&
      userStore.isLoggedIn &&
      draftScope === userStore.draftScope &&
      currentStoreId === userStore.currentStoreId
    )
      uni.showToast({ title: '报损提示更新失败，请到“我的”重试', icon: 'none' });
  }
});
const checking = ref(false);
const healthStatus = ref('');

const development = import.meta.env.DEV;

async function handleCheckServer(): Promise<void> {
  checking.value = true;
  healthStatus.value = '';
  try {
    const res = await fetchHealthLive();
    healthStatus.value = `连接正常：status=${res.status}，uptime=${res.uptimeSeconds}s`;
  } catch (error) {
    healthStatus.value =
      error instanceof Error ? `连接失败：${error.message}` : '连接失败，请检查后端服务状态';
  } finally {
    checking.value = false;
  }
}
</script>

<style lang="scss" scoped>
.page {
  min-height: 100vh;
  padding: 32rpx;
  background: linear-gradient(#e0f6ef, #f2f6f5 480rpx);
  color: #142e2b;
}
.welcome {
  position: relative;
  overflow: hidden;
  background: linear-gradient(120deg, #c4f4e8, #abe9d9);
  border-radius: 36rpx;
  margin-bottom: 24rpx;
}
.inbox {
  position: absolute;
  top: 18rpx;
  right: 20rpx;
  z-index: 2;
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
  height: 310rpx;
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
  padding: 32rpx;
  border-radius: $sc-radius-md;
  background-color: $sc-bg-card;
  border: 1rpx solid $sc-border-color;
}

.title {
  display: block;
  font-size: 44rpx;
  font-weight: 600;
  margin: 16rpx 0 4rpx;
}
.badge {
  font-size: 28rpx;
  color: #103d37;
}

.desc,
.meta {
  display: block;
  color: #365651;
  font-size: 26rpx;
}

.section-title {
  display: block;
  margin-bottom: 12rpx;
  font-size: 30rpx;
  font-weight: 600;
}

.actions {
  margin-top: 24rpx;
}

.btn-primary {
  background-color: $sc-primary;
  color: #ffffff;
  font-size: 28rpx;
  border-radius: $sc-radius-sm;
}

.status-text {
  display: block;
  margin-top: 20rpx;
  font-size: 24rpx;
  color: #365651;
  word-break: break-all;
}
.entry {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 48px;
  font-weight: 600;
  color: #103d37;
}
.entry + .entry {
  border-top: 1rpx solid #e7efec;
}
.entry text + text {
  font-size: 26rpx;
  color: #006e61;
}
.entry text.count {
  background: #c73534;
  color: white;
  border-radius: 40rpx;
  padding: 2rpx 16rpx;
}
.alert {
  color: #a12e18;
  font-weight: 600;
}
</style>
