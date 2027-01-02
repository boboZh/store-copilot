<template>
  <view class="page">
    <view class="intro">
      <image class="logo" src="/static/brand/qingchu.png" mode="aspectFit" />
      <text class="brand">{{ appConfig.appName }}</text>
      <text class="subtitle">记录门店日常，跟进巡查待办</text>
    </view>
    <view class="panel">
      <template v-if="user.switching">
        <text class="title">切换待确认</text>
        <text class="hint">原企业会话和新企业身份确认前，业务操作已暂停。</text>
        <button class="primary" :disabled="busy" @tap="resume">继续确认</button>
        <button class="cancel" :disabled="busy" @tap="reset">清除本机登录并重新登录</button>
      </template>
      <template v-else-if="step?.status === 'TENANT_SELECTION_REQUIRED'">
        <text class="title">{{ switching ? '切换企业' : '选择要进入的企业' }}</text>
        <button
          v-for="tenant in step.tenants"
          :key="tenant.tenant_id"
          class="tenant"
          :disabled="busy || tenant.tenant_id === user.tenantId"
          @tap="choose(tenant)"
        >
          <text>{{ tenant.tenant_name }}</text>
          <text>{{ tenant.tenant_id === user.tenantId ? '当前企业' : '›' }}</text>
        </button>
      </template>
      <template v-else>
        <text class="title">{{ switching ? '切换企业' : binding ? '首次登录' : '微信登录' }}</text>
        <text class="hint">{{
          binding
            ? '授权微信手机号，用于匹配企业花名册并绑定当前微信。'
            : switching
              ? '切换成功后，将加载新企业的门店和角色。'
              : '已绑定的微信可直接进入工作台。'
        }}</text>
        <button
          v-if="binding && !busy"
          class="primary"
          open-type="getPhoneNumber"
          @getphonenumber="authorize"
        >
          手机号快速登录
        </button>
        <button
          v-else-if="!switching || !user.isTest"
          class="primary"
          :loading="busy"
          :disabled="busy"
          @tap="start"
        >
          {{
            busy
              ? '正在核对身份'
              : switching
                ? '获取企业列表'
                : message
                  ? '重试登录'
                  : '微信快捷登录'
          }}
        </button>
        <view
          v-if="appConfig.testPhoneEnabled && (!user.token || (switching && user.isTest))"
          class="test-panel"
        >
          <text>开发调试 · 测试手机号</text>
          <input
            v-model="phone"
            type="number"
            maxlength="11"
            :disabled="busy"
            placeholder="请输入测试手机号"
          />
          <button :disabled="busy" @tap="testLogin">使用测试账号</button>
        </view>
      </template>
      <text v-if="message" class="error">{{ message }}</text>
      <button v-if="switching && !user.switching" class="cancel" :disabled="busy" @tap="cancel">
        返回原企业
      </button>
      <button
        v-else-if="
          !user.switching &&
          (step?.status === 'TENANT_SELECTION_REQUIRED' || (message && user.token))
        "
        class="cancel"
        :disabled="busy"
        @tap="reset"
      >
        重新登录
      </button>
    </view>
    <navigator
      v-if="appConfig.voicePocUrl && appConfig.voicePocToken && !busy && !switching"
      class="footnote"
      url="/pages/voice-poc/index"
      >开发调试 · 语音录入</navigator
    >
    <text class="footnote">请使用个人账号，未加入企业请联系管理员邀请</text>
  </view>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { onLoad, onUnload } from '@dcloudio/uni-app';
import {
  bindPhone,
  cancelBinding,
  loginWithTestPhone,
  loginWithWechat,
  type LoginStep,
  type Tenant,
} from '@/api/auth';
import { appConfig } from '@/config';
import { useUserStore } from '@/stores';
import { RequestError } from '@/types/api';

const user = useUserStore();
const step = ref<Exclude<LoginStep, { status: 'SUCCESS' }>>();
const busy = ref(false);
const message = ref('');
const phone = ref('');
const switching = ref(false);
const binding = computed(() => step.value?.status === 'BINDING_REQUIRED');
let active = true;
let test = false;
let originalScope = '';
let retryOnReconnect = false;
let reconnectedWhileBusy = false;

function current() {
  return active && originalScope === user.draftScope;
}

function networkChanged({ isConnected }: { isConnected: boolean }) {
  if (!current() || !user.token || user.isLoggedIn || switching.value) return;
  // 可能先收到联网事件，后收到上次 /me 的失败回调。
  if (busy.value) reconnectedWhileBusy = isConnected;
  else if (isConnected && retryOnReconnect) void start();
}

function warnSwitch(issued: boolean) {
  if (originalScope !== user.draftScope) return;
  const title = issued
    ? '已签发新企业凭证，本机未确认切换，请重新同步企业偏好'
    : '切换结果未确认，请重新核对企业偏好';
  if (active) message.value = title;
  else uni.showToast({ title, icon: 'none', duration: 4000 });
}

async function run(action: () => Promise<LoginStep>, tenant?: Tenant) {
  if (busy.value || !current() || user.switching) return;
  busy.value = true;
  retryOnReconnect = false;
  reconnectedWhileBusy = false;
  message.value = '';
  try {
    if (!switching.value && user.token) {
      await user.reloadProfile();
      if (!current()) return;
    } else {
      const next = await action();
      if (!current()) return;
      if (next.status !== 'SUCCESS') {
        step.value = next;
        return;
      }
      if (switching.value) throw new Error('请从列表选择目标企业');
      if (binding.value) step.value = undefined;
      const testTenants =
        test && step.value?.status === 'TENANT_SELECTION_REQUIRED' ? step.value.tenants : undefined;
      await user.signIn(next, tenant, test, current, testTenants);
    }
    if (active) uni.reLaunch({ url: '/pages/home/index' });
  } catch (error) {
    // 会话已从内存清空时，本地清理失败也应允许原页重新登录。
    if (active && !switching.value && !user.draftScope) originalScope = '';
    if (current() && error instanceof RequestError && error.statusCode === 0) {
      // 绑定结果可能已生效，用新的微信登录凭证重新确认。
      if (binding.value) step.value = undefined;
      retryOnReconnect = !!user.token && !user.isLoggedIn && !switching.value;
    }
    if (active) message.value = error instanceof Error ? error.message : '登录失败，请重试';
  } finally {
    busy.value = false;
    if (retryOnReconnect && reconnectedWhileBusy) void start();
  }
}

function start() {
  if (busy.value) return;
  test = false;
  if (switching.value)
    return run(async () => {
      const tenants = await user.candidates();
      if (!tenants.length) throw new Error('暂无可用企业，请联系管理员');
      if (tenants.length === 1) throw new Error('当前仅有一家可用企业 · ' + tenants[0].tenant_name);
      return { status: 'TENANT_SELECTION_REQUIRED', tenants };
    });
  return run(loginWithWechat);
}

function testLogin() {
  if (busy.value) return;
  test = true;
  return run(() => loginWithTestPhone(phone.value));
}

function authorize(event: { detail: { code?: string; errMsg?: string } }) {
  if (busy.value || !binding.value) return;
  const { code, errMsg } = event.detail;
  step.value = undefined;
  if (!code) {
    cancelBinding();
    message.value = /deny|cancel/i.test(errMsg ?? '')
      ? '已取消授权，可再次点击登录'
      : '获取手机号失败，请重试';
    return;
  }
  test = false;
  run(() => bindPhone(code));
}

async function choose(tenant: Tenant) {
  if (
    !current() ||
    busy.value ||
    step.value?.status !== 'TENANT_SELECTION_REQUIRED' ||
    tenant.tenant_id === user.tenantId
  )
    return;
  if (!switching.value) return run(() => loginWithTestPhone(phone.value, tenant.tenant_id), tenant);
  busy.value = true;
  let sent = false;
  try {
    await user.changeTenant(
      tenant,
      () => {
        if (!current()) throw new Error('已取消切换');
        sent = true;
      },
      test ? () => loginWithTestPhone(phone.value, tenant.tenant_id) : undefined,
      current,
    );
    if (active) uni.reLaunch({ url: '/pages/home/index' });
  } catch (error) {
    if (
      user.switching ||
      (sent && (!(error instanceof RequestError) || !error.statusCode || error.statusCode >= 500))
    )
      warnSwitch(user.switching);
    else if (current()) message.value = error instanceof Error ? error.message : '切换失败';
  } finally {
    busy.value = false;
  }
}
async function resume() {
  if (!current() || busy.value || !user.switching) return;
  busy.value = true;
  try {
    await user.confirmTenant(current);
    if (active) uni.reLaunch({ url: '/pages/home/index' });
  } catch (error) {
    if (current()) message.value = error instanceof Error ? error.message : '请重试关闭确认';
  } finally {
    busy.value = false;
  }
}

function reset() {
  if (!current()) return;
  retryOnReconnect = false;
  switching.value = false;
  originalScope = '';
  try {
    user.clearSession();
  } catch (error) {
    message.value = error instanceof Error ? error.message : '无法清除登录信息，请重试';
    return;
  }
  message.value = '';
  step.value = undefined;
  phone.value = '';
}

function cancel() {
  if (user.switching) return;
  active = false;
  uni.navigateBack();
}

onUnload(() => {
  active = false;
  cancelBinding();
  uni.offNetworkStatusChange(networkChanged);
});
onLoad((query) => {
  originalScope = user.draftScope;
  switching.value = query?.switch === '1' && user.isLoggedIn;
  if (user.switching || (switching.value && user.isTest)) return;
  if (query?.expired) {
    message.value = '登录或门店权限已失效，请重新登录或联系管理员添加账号';
    return;
  }
  if (query?.logout) {
    if (query.local) message.value = '已在本机退出，远端会话撤销未确认';
    return;
  }
  if (appConfig.platformV2 && !user.token && !switching.value) return;
  if (user.token && !user.isLoggedIn && !switching.value) uni.onNetworkStatusChange(networkChanged);
  return start();
});
</script>

<style lang="scss" scoped>
.page {
  min-height: 100vh;
  padding: 16vh 40rpx calc(64rpx + env(safe-area-inset-bottom));
  background: linear-gradient(165deg, #d5f6f0, #f2f6f5 58%, #fff);
  color: #142e2b;
}
.intro,
.footnote {
  text-align: center;
}
.logo {
  display: block;
  margin: 0 auto 32rpx;
  width: 128rpx;
  height: 128rpx;
  border-radius: 32rpx;
}
.brand,
.title {
  display: block;
  font-weight: 600;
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
  font-size: 28rpx;
  color: #526b67;
  margin-top: 12rpx;
}
.panel {
  margin: 72rpx 0 36rpx;
  padding: 44rpx 36rpx;
  background: white;
  border-radius: 32rpx;
  box-shadow: 0 12rpx 44rpx rgba(16, 61, 55, 0.06);
}
.title {
  font-size: 36rpx;
}
button {
  min-height: 48px;
  font-size: 30rpx;
  border-radius: 20rpx;
  line-height: 1.5;
  padding: 24rpx;
  color: #006e61;
  background: #d5f6f0;
  margin-top: 24rpx;
}
button::after {
  border: none;
}
.primary {
  margin-top: 40rpx;
  background: #006e61;
  color: white;
}
.cancel {
  background: white;
}
.tenant {
  display: flex;
  justify-content: space-between;
  text-align: left;
  word-break: break-all;
}
.tenant text:last-child {
  flex-shrink: 0;
  margin-left: 12rpx;
}
button[disabled] {
  background: #e5ebe9;
  color: #5c6d68;
}
.error {
  margin-top: 24rpx;
  color: #b12c36;
}
.footnote {
  font-size: 24rpx;
}
.test-panel {
  margin-top: 32rpx;
  color: #526b67;
}
input {
  margin-top: 12rpx;
  padding: 0 16rpx;
  min-height: 48px;
  border: 1px solid #7a928d;
  border-radius: 12rpx;
}
</style>
