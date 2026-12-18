<template>
  <view class="page">
    <view v-if="!appStore.isConnected" class="offline-banner">
      <text>当前处于离线状态，待网络恢复后可同步数据</text>
    </view>

    <view v-if="appConfig.voicePocUrl && appConfig.voicePocToken" class="card">
      <navigator url="/pages/voice-poc/index">语音录入</navigator>
    </view>

    <view class="card">
      <view class="card-header">
        <text class="title">门店智能协同工作台</text>
        <text class="badge">{{ currentStoreLabel }}</text>
      </view>
      <text class="desc">
        小程序基础骨架已就绪。后续将在此接入工作流 A（全员记事本）与工作流 B（督导多维巡查）。
      </text>
    </view>

    <view class="card">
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
import { computed, ref } from 'vue';
import { fetchHealthLive } from '@/api/health';
import { appConfig } from '@/config';
import { useAppStore, useUserStore } from '@/stores';
import { STORE_LIFECYCLE_LABEL } from '@/types/domain';

const appStore = useAppStore();
const userStore = useUserStore();

const checking = ref(false);
const healthStatus = ref('');

const currentStoreLabel = computed(() => {
  const store = userStore.currentStore;
  if (!store) return '未绑定门店';
  return `${store.storeName} · ${STORE_LIFECYCLE_LABEL[store.lifecycleStage]}`;
});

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
  padding: 28rpx;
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

.card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 16rpx;
}

.title {
  font-size: 34rpx;
  font-weight: 600;
  color: $sc-text-primary;
}

.badge {
  padding: 6rpx 16rpx;
  border-radius: 999rpx;
  background-color: $sc-primary-soft;
  color: $sc-primary;
  font-size: 22rpx;
}

.desc,
.meta {
  display: block;
  color: $sc-text-secondary;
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
  color: $sc-text-secondary;
  word-break: break-all;
}
</style>
