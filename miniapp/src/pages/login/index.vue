<template>
  <view class="page">
    <view class="intro">
      <view class="logo">
        <view class="shop"><view class="door" /></view>
        <view class="awning" />
      </view>
      <text class="brand">{{ appConfig.appName }}</text>
      <text class="subtitle">记录门店日常，跟进巡查待办</text>
    </view>
    <view class="panel">
      <template v-if="step?.status === 'TENANT_SELECTION_REQUIRED'">
        <text class="title">选择要进入的企业</text>
        <button
          v-for="tenant in step.tenants"
          :key="tenant.tenant_id"
          class="tenant"
          :disabled="busy"
          @tap="choose(tenant.tenant_id)"
        >
          {{ tenant.tenant_name }} <text>›</text>
        </button>
      </template>
      <template v-else>
        <text class="title">{{
          step?.status === 'BINDING_REQUIRED' ? '首次登录' : '微信登录'
        }}</text>
        <text class="hint">{{
          step?.status === 'BINDING_REQUIRED'
            ? '授权微信手机号，用于匹配企业花名册并绑定当前微信。'
            : '已绑定的微信可直接进入工作台。'
        }}</text>
        <button
          v-if="step?.status === 'BINDING_REQUIRED' && !busy"
          class="primary"
          open-type="getPhoneNumber"
          @getphonenumber="authorize"
        >
          手机号快速登录
        </button>
        <button v-else class="primary" :loading="busy" :disabled="busy" @tap="start">
          {{ busy ? '正在登录' : message ? '重新登录' : '微信快捷登录' }}
        </button>
      </template>
      <text v-if="message" class="error">{{ message }}</text>
    </view>
    <navigator
      v-if="appConfig.voicePocUrl && appConfig.voicePocToken && !busy"
      class="footnote"
      url="/pages/voice-poc/index"
      >开发调试 · 语音录入</navigator
    >
    <text class="footnote">如未加入企业，请联系管理员添加成员</text>
  </view>
</template>

<script setup lang="ts">
import { ref } from 'vue';
import { onLoad } from '@dcloudio/uni-app';
import { bindPhone, loginWithWechat, type LoginStep } from '@/api/auth';
import { appConfig } from '@/config';
import { useUserStore } from '@/stores';

const user = useUserStore();
const step = ref<LoginStep>();
const busy = ref(false);
const message = ref('');

async function enterHome() {
  await uni.switchTab({ url: '/pages/home/index' });
}

async function run(action: () => Promise<LoginStep>, tenantId?: string) {
  if (busy.value) return;
  busy.value = true;
  message.value = '';
  try {
    const next = await action();
    if (next.status === 'SUCCESS') {
      user.setSession(next, tenantId);
      await enterHome();
    } else {
      step.value = next;
    }
  } catch (error) {
    step.value = undefined;
    message.value = error instanceof Error ? error.message : '微信登录失败，请重试';
  } finally {
    busy.value = false;
  }
}

function start() {
  return run(loginWithWechat);
}

function authorize(event: { detail: { code?: string; errMsg?: string } }) {
  if (busy.value || step.value?.status !== 'BINDING_REQUIRED') return;
  const { code, errMsg } = event.detail;
  if (!code) {
    message.value = /deny|cancel/i.test(errMsg ?? '')
      ? '已取消授权，可再次点击登录'
      : '获取手机号失败，请重试';
    return;
  }
  run(() => bindPhone(code));
}

function choose(id: string) {
  if (step.value?.status !== 'TENANT_SELECTION_REQUIRED') return;
  run(() => loginWithWechat(id), id);
}

onLoad((query) => {
  if (user.isLoggedIn) return enterHome();
  if (!query?.logout) return start();
});
</script>

<style lang="scss" scoped>
.page {
  min-height: 100vh;
  padding: 21vh 40rpx 64rpx;
  background: linear-gradient(165deg, #dbeafe, #f5f9ff 55%, #fff);
}
.intro,
.footnote {
  text-align: center;
}
.logo {
  position: relative;
  margin: 0 auto 32rpx;
  width: 128rpx;
  height: 128rpx;
  border-radius: 36rpx;
  background: linear-gradient(140deg, #539aff, $sc-primary);
  box-shadow: 0 16rpx 36rpx rgba(37, 99, 235, 0.2);
}
.shop,
.awning,
.door {
  position: absolute;
}
.shop {
  inset: 50rpx 32rpx 28rpx;
  background: white;
  border-radius: 6rpx;
}
.door {
  width: 20rpx;
  height: 24rpx;
  bottom: 0;
  left: 22rpx;
  background: $sc-primary;
}
.awning {
  top: 32rpx;
  left: 24rpx;
  width: 80rpx;
  height: 26rpx;
  background: repeating-linear-gradient(90deg, #fff 0 16rpx, #bedaff 16rpx 32rpx);
  border-radius: 10rpx 10rpx 6rpx 6rpx;
  box-shadow: 0 4rpx 0 #94bfff;
}
.brand,
.title {
  display: block;
  font-weight: 700;
}
.brand {
  font-size: 48rpx;
  letter-spacing: 3rpx;
}
.subtitle,
.hint,
.footnote,
.error {
  display: block;
  font-size: 26rpx;
  color: $sc-text-secondary;
  margin-top: 12rpx;
}
.panel {
  margin: 80rpx 0 36rpx;
  padding: 44rpx 36rpx;
  background: #fff;
  border-radius: $sc-radius-lg;
  box-shadow: 0 16rpx 60rpx rgba(30, 64, 128, 0.08);
}
.title {
  font-size: 34rpx;
}
button {
  font-size: 30rpx;
  border-radius: $sc-radius-md;
}
button::after {
  border: none;
}
.primary,
.primary[disabled] {
  margin-top: 40rpx;
  line-height: 96rpx;
  background: $sc-primary;
  color: white;
}
.tenant {
  display: flex;
  justify-content: space-between;
  margin-top: 20rpx;
  padding: 24rpx;
  text-align: left;
  line-height: 1.5;
  background: $sc-primary-soft;
  color: $sc-primary;
}
.error {
  margin-top: 24rpx;
  color: $sc-danger;
}
.footnote {
  font-size: 24rpx;
}
</style>
