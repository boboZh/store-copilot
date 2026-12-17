<template>
  <view class="page">
    <view class="card">
      <text class="title">{{
        userStore.profile?.name || (userStore.isLoggedIn ? '企业成员' : '未登录成员')
      }}</text>
      <text class="desc">
        {{
          userStore.isLoggedIn
            ? userStore.profile
              ? `已关联 ${userStore.stores.length} 家门店`
              : '微信已登录'
            : '请先通过微信授权手机号完成组织花名册绑定登录'
        }}
      </text>
      <view class="actions">
        <button v-if="!userStore.isLoggedIn" class="btn-primary" @tap="goLogin">前往登录</button>
        <button v-else class="btn-secondary" @tap="handleLogout">退出登录</button>
      </view>
    </view>
  </view>
</template>

<script setup lang="ts">
import { useUserStore } from '@/stores';

const userStore = useUserStore();

function goLogin(): void {
  uni.navigateTo({ url: '/pages/login/index' });
}

function handleLogout(): void {
  userStore.clearSession();
  uni.reLaunch({ url: '/pages/login/index?logout=1' });
}
</script>

<style lang="scss" scoped>
.page {
  padding: 28rpx;
}

.card {
  padding: 32rpx;
  border-radius: $sc-radius-md;
  background-color: $sc-bg-card;
  border: 1rpx solid $sc-border-color;
}

.title {
  display: block;
  margin-bottom: 12rpx;
  font-size: 34rpx;
  font-weight: 600;
}

.desc {
  display: block;
  font-size: 26rpx;
  color: $sc-text-secondary;
}

.actions {
  margin-top: 28rpx;
}

.btn-primary {
  background-color: $sc-primary;
  color: #ffffff;
  font-size: 28rpx;
  border-radius: $sc-radius-sm;
}

.btn-secondary {
  background-color: $sc-bg-page;
  color: $sc-text-primary;
  font-size: 28rpx;
  border-radius: $sc-radius-sm;
}
</style>
