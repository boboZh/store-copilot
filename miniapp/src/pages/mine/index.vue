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
        <text v-if="user.currentRole" class="badge">{{ user.roleName }}</text>
      </view>
      <view class="panel">
        <button class="row" :disabled="checking || user.switching" @tap="switchTenant">
          <view class="grow">
            <text class="muted">{{ user.tenantName ? '当前企业' : '企业 ID' }}</text>
            <text>{{ user.tenantName || user.tenantId }}</text>
          </view>
          <text class="action">查看企业 ›</text>
        </button>
      </view>
      <view v-if="user.switching" class="panel queue">
        <text>切换待确认，业务操作已暂停。</text>
        <button @tap="login">继续确认</button>
      </view>
      <template v-else>
        <view class="heading">
          <text class="section">当前角色</text>
          <text v-if="checking" class="muted">正在核对权限</text>
        </view>
        <view v-if="message || user.paused" class="error">
          <text>{{ message || '权限待核对，请重试' }}</text>
          <button :disabled="checking" @tap="refresh">重试</button>
        </view>
        <template v-else>
          <view v-if="user.profile?.roles.length" class="roles">
            <button
              v-for="role in user.profile.roles"
              :key="role.id"
              class="role"
              :disabled="checking"
              :class="{ selected: user.currentRole === role.id }"
              @tap="select(role.id)"
            >
              {{ user.currentRole === role.id ? '✓ ' : '' }}{{ role.name }}
            </button>
          </view>
          <text v-else class="muted">{{
            user.profile?.access === 'NONE'
              ? '暂无产品访问资格，请联系管理员'
              : '已进入工作台，请联系管理员分配角色'
          }}</text>
          <SubscribeHint v-if="user.currentRole && !checking" manual />
          <text v-if="draftRoles" class="muted">
            本机有其他角色的草稿，请切回「{{ draftRoles }}」并选择原门店。原授权核验通过后才能继续。
          </text>
          <view v-if="user.currentRole" class="heading"><text class="section">可用门店</text></view>
          <view v-if="user.stores.length" class="panel">
            <button
              v-for="store in user.stores"
              :key="store.storeId"
              class="row"
              :disabled="checking"
              @tap="selectStore(store.storeId)"
            >
              <view class="grow">
                <text class="section">{{ store.storeName }}</text>
                <text class="muted"
                  >{{ store.storeCode }} · {{ STORE_LIFECYCLE_LABEL[store.lifecycleStage] }}</text
                >
                <text v-if="store.lossFrequencyAlert" class="error">报损频次偏高</text>
              </view>
              <text class="action">{{
                user.currentStoreId === store.storeId ? '当前门店' : '切换 ›'
              }}</text>
            </button>
          </view>
          <text v-else-if="user.currentRole" class="muted">当前角色暂无可用门店</text>
          <view v-if="user.currentStore" class="panel queue">
            <text class="section">离线待同步</text>
            <text v-if="queue.otherView" class="muted"
              >其他角色或门店的记录需切回原授权后同步。</text
            >
            <button
              v-if="queue.pending || queue.cleaning"
              :disabled="queue.syncing"
              @tap="queue.sync()"
            >
              重试同步
            </button>
            <text v-if="!queue.storageError" class="muted">
              当前角色 · 本店 · {{ queue.pending }} 条待同步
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
              <queue-correction
                v-for="item in queue.corrections"
                :key="item.scope + item.id"
                :item="item"
              />
            </template>
          </view>
        </template>
      </template>
      <button class="logout" @tap="logout">退出登录</button>
    </template>
    <button v-else @tap="login">前往登录</button>
  </view>
</template>

<script setup lang="ts">
import SubscribeHint from '../report/SubscribeHint.vue';
import { computed, ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';

import { useUserStore } from '@/stores';
import { STORE_LIFECYCLE_LABEL } from '@/types/domain';

import { useVoiceQueue } from '@/features/voice/queue';
const queue = useVoiceQueue();
const user = useUserStore();

const checking = ref(false);
const message = ref('');
const draftRoles = computed(() => (checking.value ? '' : queue.otherDraftRoles().join('、')));

async function run(operation: () => Promise<void>, navigate = false) {
  if (checking.value || !user.isLoggedIn || user.switching) return;
  const scope = user.draftScope;
  checking.value = true;
  message.value = '';
  try {
    await operation();
    if (navigate && scope === user.draftScope) uni.switchTab({ url: '/pages/home/index' });
  } catch (error) {
    if (scope === user.draftScope)
      message.value = error instanceof Error ? error.message : '权限待核对，请重试';
  } finally {
    checking.value = false;
  }
}
function refresh() {
  return run(() => user.reloadProfile());
}
onShow(refresh);
function select(id: string) {
  return run(() => user.selectRole(id), true);
}
function selectStore(id: string) {
  return run(() => user.selectStore(id), true);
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
