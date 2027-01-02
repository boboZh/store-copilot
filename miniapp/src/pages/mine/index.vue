<template>
  <view class="page">
    <inspection-progress />
    <template v-if="user.isLoggedIn">
      <view class="identity">
        <view class="avatar">{{ user.profile?.name.slice(0, 1) }}</view>
        <text class="title grow">{{ user.profile?.name }}</text>
      </view>
      <view class="panel">
        <button
          v-for="row in rows"
          :key="row.kind"
          class="context"
          :disabled="checking || !row.action"
          :hover-class="row.action ? 'pressed' : 'none'"
          @tap="openSwitcher(row.kind)"
        >
          <text class="label">{{ row.label }}</text>
          <view class="grow">
            <text class="section">{{ row.value }}</text>
            <text v-if="row.detail" class="muted">{{ row.detail }}</text>
          </view>
          <text v-if="row.action" class="action">{{ row.action }} ›</text>
        </button>
      </view>
      <PlatformPicker
        v-if="
          user.profile?.platform &&
          !user.switching &&
          !user.paused &&
          ['SELECT_ROLE', 'SELECT_VIEW', 'READY'].includes(user.profile.access)
        "
        :key="user.viewEpoch"
      />
      <SwitchSheet
        v-if="activeRow"
        :title="'切换' + activeRow.label"
        :current-id="activeRow.currentId"
        :choices="choices"
        @close="sheet = undefined"
        @pick="pick"
      />
      <view v-if="tenantError && !user.switching" class="error">
        <text>{{ tenantError }}</text>
        <button :disabled="checking || loadingTenants" @tap="loadTenants">重试获取企业</button>
      </view>
      <view v-if="user.switching" class="panel queue">
        <text>切换待确认，业务操作已暂停。</text>
        <button @tap="login">继续确认</button>
      </view>
      <template v-else>
        <text v-if="changingTenant" class="muted hint">正在切换企业</text>
        <view v-if="message || user.paused" class="error">
          <text>{{ message || '权限待核对，请重试' }}</text>
          <button :disabled="checking" @tap="refresh">重试</button>
        </view>
        <template v-else>
          <text
            v-if="
              !checking &&
              !user.profile?.roles.length &&
              !user.profile?.platform?.access.startsWith('SELECT_')
            "
            class="muted hint"
            >{{
              user.profile?.access === 'NONE'
                ? '暂无产品访问资格，请联系管理员'
                : '已进入工作台，请联系管理员分配角色'
            }}</text
          >
          <SubscribeHint v-if="user.currentRole && !checking" manual />
          <text v-if="draftRoles" class="muted hint">
            本机有其他角色的草稿，请切回「{{ draftRoles }}」并选择原门店。原授权核验通过后才能继续。
          </text>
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
      <button class="logout" :disabled="changingTenant" @tap="logout">退出登录</button>
    </template>
    <button v-else @tap="login">前往登录</button>
  </view>
</template>

<script setup lang="ts">
import SubscribeHint from '../report/SubscribeHint.vue';
import { computed, ref } from 'vue';
import { onHide, onShow } from '@dcloudio/uni-app';

import PlatformPicker from './PlatformPicker.vue';
import SwitchSheet from './SwitchSheet.vue';
import { loginWithTestPhone, type Tenant } from '@/api/auth';
import { RequestError } from '@/types/api';
import { STORE_LIFECYCLE_LABEL } from '@/types/domain';
import { useUserStore } from '@/stores';
import { useVoiceQueue } from '@/features/voice/queue';

const queue = useVoiceQueue();
const user = useUserStore();

type Kind = 'store' | 'role' | 'tenant';
interface Row {
  kind: Kind;
  label: string;
  value: string;
  currentId: string;
  detail?: string;
  action: string;
}

const checking = ref(false);
const message = ref('');
const sheet = ref<Kind>();
const tenants = ref<Tenant[]>([]);
const loadingTenants = ref(false);
const changingTenant = ref(false);
const tenantError = ref('');
let generation = 0;

const rows = computed<Row[]>(() => {
  const result: Row[] = [];
  result.push({
    kind: 'tenant',
    label: '企业',
    currentId: user.tenantId,
    value: user.tenantName || (loadingTenants.value ? '正在获取企业' : '企业 ID ' + user.tenantId),
    action: !user.switching && tenants.value.length > 1 ? '切换' : '',
  });
  const roles = user.profile?.roles ?? [];
  if (!user.profile?.platform && !user.switching && !user.paused && !message.value) {
    const store = user.currentStore;
    if (user.currentRole) {
      const duplicate =
        store &&
        user.stores.some(
          (other) => other.storeId !== store.storeId && other.storeName === store.storeName,
        );
      result.push({
        kind: 'store',
        label: '门店',
        currentId: user.currentStoreId,
        value: store?.storeName || '当前角色暂无可用门店',
        detail: duplicate ? store.storeCode : undefined,
        action: user.stores.length > 1 ? '切换' : '',
      });
    }
    if (roles.length) {
      // 授权变更后可能只剩一个尚未生效的角色，需要本人明确启用。
      const needsActivation = roles.length === 1 && !user.currentRole;
      result.push({
        kind: 'role',
        label: '角色',
        currentId: user.currentRole || '',
        value: user.roleName || (needsActivation ? roles[0].name : '请选择角色'),
        action: roles.length > 1 ? '切换' : needsActivation ? '启用' : '',
      });
    }
  }
  return result;
});

const activeRow = computed(() =>
  rows.value.find((row) => row.kind === sheet.value && row.action === '切换'),
);
const choices = computed(() => {
  switch (activeRow.value?.kind) {
    case 'store':
      return user.stores.map((store) => ({
        id: store.storeId,
        name: store.storeName,
        detail:
          store.storeCode +
          ' · ' +
          (store.lifecycleStage ? STORE_LIFECYCLE_LABEL[store.lifecycleStage] : ''),
        alert: store.lossFrequencyAlert,
      }));
    case 'role':
      return user.profile?.roles ?? [];
    case 'tenant':
      return tenants.value.map((tenant) => ({ id: tenant.tenant_id, name: tenant.tenant_name }));
    default:
      return [];
  }
});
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
async function loadTenants() {
  if (!user.isLoggedIn || user.switching || loadingTenants.value) return;
  const request = generation;
  const scope = user.draftScope;
  loadingTenants.value = true;
  tenantError.value = '';
  tenants.value = [];
  try {
    const list = await user.candidates();
    if (request === generation && scope === user.draftScope) tenants.value = list;
  } catch {
    if (request === generation && scope === user.draftScope)
      tenantError.value = '暂时无法获取企业列表';
  } finally {
    if (request === generation) loadingTenants.value = false;
  }
}

async function refresh() {
  if (changingTenant.value) return;
  const request = ++generation;
  sheet.value = undefined;
  tenants.value = [];
  loadingTenants.value = false;
  tenantError.value = '';
  await run(() => user.reloadProfile());
  // 企业查询失败或较慢时，门店和角色仍可独立使用。
  if (request === generation) await loadTenants();
}
onShow(refresh);
onHide(() => {
  generation++;
  sheet.value = undefined;
  tenants.value = [];
});

function openSwitcher(kind: Kind) {
  if (checking.value || user.switching || !user.isLoggedIn) return;
  const row = rows.value.find((item) => item.kind === kind);
  if (!row?.action) return;
  if (kind === 'role' && !user.currentRole && user.profile?.roles.length === 1) {
    const id = user.profile.roles[0].id;
    return run(() => user.selectRole(id), true);
  }
  sheet.value = kind;
}

function pick(id: string) {
  const row = activeRow.value;
  if (
    checking.value ||
    !row ||
    row.currentId === id ||
    !choices.value.some((option) => option.id === id)
  )
    return;
  sheet.value = undefined;
  if (row.kind === 'store') return run(() => user.selectStore(id), true);
  if (row.kind === 'role') return run(() => user.selectRole(id), true);
  const target = tenants.value.find((tenant) => tenant.tenant_id === id);
  if (target) confirmTenant(target);
}

function confirmTenant(target: Tenant) {
  const request = generation;
  const scope = user.draftScope;
  const current = () => request === generation && user.draftScope === scope;
  uni.showModal({
    title: '切换至' + target.tenant_name,
    content: '切换后未保存的内容将丢失，是否继续？',
    ...(user.isTest && { editable: true, placeholderText: '请重新输入测试手机号' }),
    async success(res) {
      if (!res.confirm || !current() || checking.value || user.switching) return;
      checking.value = true;
      changingTenant.value = true;
      let sent = false;
      try {
        await user.changeTenant(
          target,
          () => {
            if (!current()) throw new Error('已取消切换');
            sent = true;
          },
          user.isTest ? () => loginWithTestPhone(res.content ?? '', target.tenant_id) : undefined,
          current,
        );
        uni.reLaunch({ url: '/pages/home/index' });
      } catch (error) {
        if (!current() || user.switching) return;
        if (
          sent &&
          !user.isTest &&
          (!(error instanceof RequestError) || !error.statusCode || error.statusCode >= 500)
        )
          tenantError.value = '切换结果未确认，请重新核对企业偏好';
        else tenantError.value = error instanceof Error ? error.message : '切换企业失败';
      } finally {
        changingTenant.value = false;
        checking.value = false;
      }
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
.context {
  display: flex;
  align-items: center;
  gap: 20rpx;
}
.identity {
  padding: 24rpx 0 40rpx;
}
.avatar {
  flex-shrink: 0;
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
.section + .muted {
  margin-top: 6rpx;
}
.hint {
  margin-top: 24rpx;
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
button[disabled] {
  background: $sc-disabled;
  color: $sc-disabled-ink;
}
.context,
.context[disabled] {
  width: 100%;
  margin: 0;
  padding: 24rpx 32rpx;
  background: $sc-bg-card;
  color: $sc-text-primary;
  text-align: left;
  border-radius: 0;
}
.context + .context {
  border-top: 1rpx solid $sc-border-color;
}
.context.pressed {
  background: $sc-subtle;
}
.label,
.action {
  font-size: 28rpx;
  color: $sc-text-secondary;
  flex-shrink: 0;
}
.label {
  width: 80rpx;
}
.action {
  color: $sc-primary;
  font-weight: 600;
}
.logout,
.error {
  color: #b12c36;
  margin-top: 40rpx;
}
</style>
