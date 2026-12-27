<template>
  <view class="page">
    <inspection-progress />
    <template v-if="user.isLoggedIn">
      <view class="identity">
        <view class="avatar">{{ user.profile?.name.slice(0, 1) }}</view>
        <view class="grow">
          <text class="title">{{ user.profile?.name }}</text>
          <text class="muted">{{ user.stores.length }} 家可用门店</text>
        </view>
        <text v-if="user.currentRole" class="badge">{{ ROLE_LABEL[user.currentRole] }}</text>
      </view>
      <view class="panel">
        <button class="row" :disabled="checking" @tap="switchTenant">
          <view class="grow">
            <text class="muted">{{ user.tenantName ? '当前企业' : '企业 ID' }}</text>
            <text>{{ user.tenantName || user.tenantId }}</text>
          </view>
          <text class="action">查看企业 ›</text>
        </button>
      </view>
      <view class="heading">
        <text class="section">门店与角色</text>
        <text v-if="checking" class="muted">正在核对权限</text>
      </view>
      <view v-if="message" class="error">
        <text>{{ message }}</text>
        <button :disabled="checking" @tap="refresh">重试</button>
      </view>
      <view v-else class="panel">
        <view v-for="store in user.stores" :key="store.storeId" class="store">
          <text class="section">{{ store.storeName }}</text>
          <text v-if="store.lossFrequencyAlert" class="error">报损频次偏高</text>
          <text class="muted"
            >{{ store.storeCode }} · {{ STORE_LIFECYCLE_LABEL[store.lifecycleStage] }}</text
          >
          <view class="roles">
            <button
              v-for="role in store.roles"
              :key="role"
              class="role"
              :disabled="checking"
              :class="{ selected: selected(store.storeId, role) }"
              @tap="select(store.storeId, role)"
            >
              {{ selected(store.storeId, role) ? '✓ ' : '' }}{{ ROLE_LABEL[role] }}
            </button>
          </view>
        </view>
      </view>
      <navigator v-if="user.currentStore" class="panel row" url="/pages/memos/index"
        >本店记事与交接 ›</navigator
      >
      <view v-if="user.currentStore" class="panel queue">
        <text class="section">离线待同步</text>
        <text v-if="!queue.storageError" class="muted">
          当前企业 · {{ queue.pending }} 条待同步
        </text>
        <text v-if="queue.warning" class="error">{{ queue.warning }}</text>
        <text v-else-if="queue.syncing" class="muted">正在按录入顺序同步…</text>
        <text v-else-if="queue.pending > queue.waitingCount" class="muted">
          联网或重启后自动同步到原门店
        </text>
        <text v-if="queue.cleaning" class="muted">已提交的图片正在等待本机清理</text>
        <text v-if="queue.waitingCount" class="error">
          其中 {{ queue.waitingCount }} 条记事的指定接收人已不可选，请改选后重发或舍弃。
        </text>
        <template v-if="!checking && !message">
          <text v-if="queue.waitingCount > queue.corrections.length" class="muted">
            部分记事需恢复原门店权限后处理
          </text>
          <queue-correction v-for="item in queue.corrections" :key="item.id" :item="item" />
        </template>
      </view>
      <button class="logout" @tap="logout">退出登录</button>
    </template>
    <button v-else @tap="login">前往登录</button>
  </view>
</template>

<script setup lang="ts">
import { ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import { useVoiceQueue } from '@/features/voice/queue';
import { useUserStore } from '@/stores';
import { ROLE_LABEL, STORE_LIFECYCLE_LABEL, type UserRole } from '@/types/domain';

const user = useUserStore();
const queue = useVoiceQueue();
const checking = ref(false);
const message = ref('');

async function refresh() {
  if (!user.isLoggedIn || checking.value) return;
  checking.value = true;
  message.value = '';
  try {
    await user.reloadProfile();
  } catch (error) {
    message.value = error instanceof Error ? error.message : '获取门店失败，请重试';
  } finally {
    checking.value = false;
  }
}
onShow(refresh);

function selected(id: string, role: UserRole) {
  return id === user.currentStoreId && role === user.currentRole;
}

function select(id: string, role: UserRole) {
  if (checking.value || selected(id, role)) return;
  try {
    user.setView(id, role);
    uni.showToast({ title: '已切换到' + ROLE_LABEL[role] + '视角', icon: 'none' });
  } catch (error) {
    message.value = error instanceof Error ? error.message : '切换失败，请重试';
  }
}

function switchTenant() {
  uni.showModal({
    title: '切换企业',
    content: '切换后未保存的内容将丢失，是否继续？',
    success(res) {
      if (res.confirm) uni.navigateTo({ url: '/pages/login/index?switch=1' });
    },
  });
}

function login() {
  uni.reLaunch({ url: '/pages/login/index' });
}

function logout() {
  return user.logout();
}
</script>

<style lang="scss" scoped>
.page {
  min-height: 100vh;
  padding: 32rpx 32rpx calc(56rpx + env(safe-area-inset-bottom));
  background: linear-gradient(#e0f6ef, #f2f6f5 360rpx);
  color: #142e2b;
  word-break: break-all;
}
.identity,
.row,
.heading,
.roles {
  display: flex;
  align-items: center;
  gap: 20rpx;
}
.identity {
  padding: 24rpx 0 40rpx;
}
.avatar {
  width: 104rpx;
  line-height: 104rpx;
  text-align: center;
  border-radius: 50%;
  background: #103d37;
  color: white;
  font-size: 44rpx;
}
.grow {
  flex: 1;
  min-width: 0;
}
.title,
.section {
  display: block;
  font-size: 40rpx;
  font-weight: 600;
}
.section {
  font-size: 32rpx;
}
.muted {
  display: block;
  color: #526b67;
  font-size: 26rpx;
}
.badge {
  color: #006e61;
  background: white;
  padding: 8rpx 20rpx;
  border-radius: 99rpx;
}
.panel {
  background: white;
  border: 1rpx solid #d6e2df;
  border-radius: 32rpx;
  overflow: hidden;
}
.queue {
  margin-top: 32rpx;
  padding: 28rpx 32rpx;
}
.queue text + text {
  display: block;
  margin-top: 8rpx;
}
.heading {
  justify-content: space-between;
  margin: 40rpx 0 20rpx;
}
button {
  min-height: 48px;
  font-size: 30rpx;
  background: white;
  border-radius: 20rpx;
  color: #142e2b;
  line-height: 1.5;
  padding: 24rpx 32rpx;
}
button::after {
  border: none;
}
.row {
  text-align: left;
}
.action {
  color: #006e61;
  font-size: 28rpx;
}
.store {
  margin: 0 32rpx;
  padding: 28rpx 0;
}
.store + .store {
  border-top: 1rpx solid #d6e2df;
}
.roles {
  flex-wrap: wrap;
  gap: 16rpx;
  margin-top: 20rpx;
}
.role {
  margin: 0;
  padding: 20rpx 28rpx;
  background: #f5f8f7;
  border: 1px solid #7a928d;
  font-size: 28rpx;
}
.selected {
  background: #d5f6f0;
  color: #006e61;
  border-color: #006e61;
  font-weight: 600;
}
.logout,
.error {
  color: #b12c36;
  margin-top: 40rpx;
}
</style>
