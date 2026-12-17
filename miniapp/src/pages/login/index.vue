<template>
  <view class="page">
    <view class="hero">
      <text class="brand">门店智能协同</text>
      <text class="subtitle">使用微信授权手机号匹配企业花名册完成登录</text>
    </view>

    <view class="card">
      <text class="hint">
        登录接口接入占位：后续对接微信一键授权手机号（open-type="getPhoneNumber"）与公共底座统一认证。
      </text>
      <button class="btn-primary" @tap="handlePlaceholderLogin">微信一键授权登录（待接入）</button>
    </view>
  </view>
</template>

<script setup lang="ts">
function handlePlaceholderLogin(): void {
  uni.showToast({
    title: '登录接口待对接后端 auth 模块',
    icon: 'none',
  });
}
</script>

<style lang="scss" scoped>
.page {
  padding: 80rpx 36rpx 36rpx;
}

.hero {
  margin-bottom: 48rpx;
}

.brand {
  display: block;
  margin-bottom: 12rpx;
  font-size: 44rpx;
  font-weight: 700;
  color: $sc-text-primary;
}

.subtitle {
  display: block;
  font-size: 26rpx;
  color: $sc-text-secondary;
}

.card {
  padding: 36rpx;
  border-radius: $sc-radius-md;
  background-color: $sc-bg-card;
  border: 1rpx solid $sc-border-color;
}

.hint {
  display: block;
  margin-bottom: 32rpx;
  font-size: 26rpx;
  color: $sc-text-secondary;
}

.btn-primary {
  background-color: $sc-primary;
  color: #ffffff;
  font-size: 30rpx;
  border-radius: $sc-radius-sm;
}
</style>
