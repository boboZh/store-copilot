<template>
  <view class="picker">
    <button v-if="!opened" class="line" @tap="open">
      <view>
        <text class="name">{{
          user.roleName || (profile.selection ? '当前角色' : '选择工作角色')
        }}</text>
        <text class="note">{{
          profile.view_name || (profile.view?.kind === 'TENANT' ? '全部获准范围' : '选择工作视角')
        }}</text>
      </view>
      <text class="link">切换 ›</text>
    </button>
    <template v-else>
      <view class="line"
        ><text class="name">工作角色</text><button class="link" @tap="close">收起</button></view
      >
      <view class="options">
        <button
          v-for="c in roles"
          :key="c.grant_id"
          :class="{ chosen: c.grant_id === role?.grant_id }"
          @tap="setRole(c)"
        >
          {{ c.name }}
        </button>
        <button v-if="nextRole" :disabled="loading" @tap="loadRoles">更多角色</button>
      </view>
      <template v-if="role">
        <button v-if="role.grant_id !== profile.selection?.grant_id" class="link" @tap="choose()">
          只切换到该角色
        </button>
        <view class="options">
          <button
            v-for="option in purposes"
            :key="option.code"
            :class="{ chosen: option.code === purpose }"
            @tap="setPurpose(option.code)"
          >
            {{ option.name }}
          </button>
        </view>
        <view class="line">
          <input
            v-model="query"
            placeholder="名称或门店编码"
            :maxlength="100"
            confirm-type="search"
            @confirm="search"
          />
          <button class="link" @tap="search">搜索</button>
        </view>
        <button v-if="role.can_use_tenant_view" class="all" @tap="choose({ kind: 'TENANT' })">
          全部获准范围
        </button>
        <button v-if="trail.length" class="link" @tap="up">‹ 返回上级</button>
        <view v-for="item in items" :key="item.id" class="line">
          <view class="main" @tap="pick(item)">
            <text class="name">{{ item.name }}</text>
            <text v-if="item.kind === 'STORE'" class="note"
              >{{ item.store_code }} · {{ STORE_LIFECYCLE_LABEL[item.lifecycle_stage] }}</text
            >
            <text v-if="item.effective_status !== 'ACTIVE'" class="note">{{
              item.effective_status === 'DISABLED' ? '已停用' : '已归档'
            }}</text>
            <text v-if="alerts.includes(item.id)" class="alert">报损频次偏高</text>
          </view>
          <button v-if="item.kind !== 'STORE'" class="link" @tap="down(item)">下级</button>
          <button class="link" @tap="pick(item)">选择</button>
        </view>
        <text v-if="!loading && !items.length && !error" class="note">没有符合条件的节点</text>
        <view class="line">
          <button class="link" :disabled="!history.length || loading" @tap="prev">上一页</button>
          <button class="link" :disabled="!next || loading" @tap="more">下一页</button>
        </view>
      </template>
      <text v-if="loading" class="note">正在核对权限…</text>
      <text v-if="error" class="alert">{{ error }}</text>
    </template>
  </view>
</template>
<script setup lang="ts">
import { computed, ref } from 'vue';
import { onHide } from '@dcloudio/uni-app';
import { useUserStore } from '@/stores';
import { request } from '@/utils/request';
import { STORE_LIFECYCLE_LABEL } from '@/types/domain';
import {
  binding,
  choices,
  nodes,
  lossAlerts,
  type Choice,
  type DirectoryNode,
  type StoreNode,
  type Purpose,
  type View,
} from '../../../../shared/platform-v2';
const user = useUserStore();
const profile = computed(() => user.profile!.platform!);
const opened = ref(false),
  loading = ref(false),
  error = ref('');
const roles = ref<Choice[]>([]),
  role = ref<Choice>(),
  nextRole = ref<string>();
const items = ref<DirectoryNode[]>([]),
  trail = ref<DirectoryNode[]>([]),
  alerts = ref<string[]>([]);
const query = ref(''),
  keyword = ref(''),
  purpose = ref<Purpose>('NEW');
const purposes: { name: string; code: Purpose }[] = [
  { name: '新建', code: 'NEW' },
  { name: '未结', code: 'OPEN' },
  { name: '历史', code: 'HISTORY' },
];
const next = ref<string>(),
  after = ref<string>(),
  history = ref<(string | undefined)[]>([]);
let generation = 0;
function close() {
  generation++;
  opened.value = false;
  loading.value = false;
  error.value = '';
}
onHide(close);
async function open() {
  opened.value = true;
  roles.value = [];
  role.value = undefined;
  nextRole.value = undefined;
  await loadRoles();
}
function read(url: string, data: object, method: 'GET' | 'POST' = 'GET') {
  return request({ service: 'platform', url, data, method, silentError: true });
}
async function loadRoles() {
  const seq = ++generation;
  error.value = '';
  loading.value = true;
  try {
    const page = choices(await read('/me/roles', nextRole.value ? { cursor: nextRole.value } : {}));
    if (seq !== generation) return;
    roles.value.push(...page.items);
    nextRole.value = page.next_cursor;
    const current = roles.value.find((r) => r.grant_id === profile.value.selection?.grant_id);
    if (current && !role.value) setRole(current);
  } catch (e) {
    if (seq === generation) error.value = e instanceof Error ? e.message : '无法读取角色';
  } finally {
    if (seq === generation) loading.value = false;
  }
}
function setRole(c: Choice) {
  role.value = c;
  query.value = '';
  search();
}
function setPurpose(p: Purpose) {
  purpose.value = p;
  search();
}
function search() {
  trail.value = [];
  keyword.value = query.value.trim();
  void load();
}
function down(n: DirectoryNode) {
  trail.value.push(n);
  query.value = keyword.value = '';
  void load();
}
function up() {
  trail.value.pop();
  void load();
}
function more() {
  if (next.value) void load(next.value, [...history.value, after.value]);
}
function prev() {
  if (history.value.length)
    void load(history.value[history.value.length - 1], history.value.slice(0, -1));
}
async function load(cursor?: string, previous: (string | undefined)[] = []) {
  if (!role.value) return;
  const seq = ++generation;
  error.value = '';
  loading.value = true;
  items.value = [];
  alerts.value = [];
  next.value = undefined;
  error.value = '';
  const filter = {
    ...binding(role.value),
    purpose: purpose.value,
    ...(cursor && { cursor }),
    ...(keyword.value && { query: keyword.value }),
    ...(trail.value.length && { parent_id: trail.value[trail.value.length - 1].id }),
  };
  try {
    const page = nodes(await read('/me/nodes', filter), filter);
    if (seq !== generation) return;
    items.value = page.items;
    next.value = page.next_cursor;
    after.value = cursor;
    history.value = previous;
    const v = profile.value.view;
    if (
      !v ||
      profile.value.selection?.grant_id !== role.value.grant_id ||
      !user.can('memo.managed.read')
    )
      return;
    const store_ids = page.items
      .filter((n) => n.kind === 'STORE' && (v.kind !== 'STORE' || n.id === v.id))
      .map((n) => n.id);
    if (!store_ids.length) return;
    // 角色可选门店可能大于当前视角。单店视角不能借用同角色其他店的权限。
    if (v.kind === 'STORE' && !user.can('loss.alert.read')) return;
    const result = await read(
      '/stores/loss-alerts/batch',
      { store_ids, purpose: filter.purpose },
      'POST',
    );
    if (seq === generation) alerts.value = lossAlerts(result, store_ids);
  } catch (e) {
    if (seq === generation) error.value = e instanceof Error ? e.message : '权限核对失败，请重试';
  } finally {
    if (seq === generation) loading.value = false;
  }
}
function pick(item: DirectoryNode) {
  if (item.kind === 'STORE') void choose({ kind: 'STORE', id: item.id }, item);
  else void choose({ kind: 'ORG', id: item.id });
}
async function choose(view?: View, node?: StoreNode) {
  if (!role.value || loading.value) return;
  loading.value = true;
  try {
    await user.selectPlatform(role.value, view, node);
    close();
    if (user.profile?.access === 'READY') uni.switchTab({ url: '/pages/home/index' });
  } catch (e) {
    error.value = e instanceof Error ? e.message : '切换失败，请重新核对';
  } finally {
    loading.value = false;
  }
}
</script>
<style scoped lang="scss">
.picker {
  background: white;
  border-radius: 32rpx;
  margin-top: 24rpx;
  padding: 16rpx 28rpx;
  color: #142e2b;
}
.line,
.options {
  display: flex;
  align-items: center;
  gap: 16rpx;
  padding: 20rpx 0;
  justify-content: space-between;
}
.line + .line {
  border-top: 1px solid #edf2f1;
}
.main,
input {
  flex: 1;
  min-width: 0;
}
.name,
.note,
.alert {
  display: block;
  overflow-wrap: anywhere;
}
.name {
  font-size: 31rpx;
  font-weight: 600;
}
.note,
.alert {
  font-size: 26rpx;
  color: #55706a;
}
.alert {
  color: #9a5306;
}
button {
  padding: 0;
  margin: 0;
  color: inherit;
  font-size: 28rpx;
  background: none;
  text-align: left;
  line-height: 1.65;
}
button::after {
  border: 0;
}
button[disabled] {
  opacity: 0.42;
}
.options {
  flex-wrap: wrap;
  justify-content: flex-start;
}
.options button,
.all {
  padding: 14rpx 22rpx;
  border-radius: 40rpx;
  background: #eef6f4;
}
.options .chosen {
  background: #08695a;
  color: white;
}
.link,
.all {
  color: #08695a;
  font-weight: 600;
}
</style>
