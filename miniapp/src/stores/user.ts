import { defineStore } from 'pinia';
import { computed, shallowRef } from 'vue';
import { refreshSession, validId, validTokens, type Tenant, type WechatSession } from '@/api/auth';
import { fetchProfile } from '@/api/profile';
import { appConfig } from '@/config';
import { RequestError } from '@/types/api';
import type { UserRole, UserProfile } from '@/types/domain';
import { readSession, removeSession, saveSession } from '@/utils/storage';

interface Session {
  pair: WechatSession;
  expiresAt: number;
  scopeId: string;
  userId: string;
  tenantId: string;
  tenantName: string;
  test: boolean;
  storeId: string;
  role: UserRole;
}

function selectView(profile: UserProfile, preferred?: Session) {
  const store =
    profile.stores.find((item) => item.storeId === preferred?.storeId) ?? profile.stores[0];
  const role = preferred && store.roles.includes(preferred.role) ? preferred.role : store.roles[0];
  return { storeId: store.storeId, role };
}

export const useUserStore = defineStore('user', () => {
  const session = shallowRef<Session | null>(null);
  const profile = shallowRef<UserProfile | null>(null);
  const token = computed(() => session.value?.pair.access_token ?? '');
  const draftScope = computed(() => session.value?.scopeId ?? '');
  const tenantId = computed(() => session.value?.tenantId ?? '');
  const tenantName = computed(() => session.value?.tenantName ?? '');
  const isTest = computed(() => !!session.value?.test);
  const isLoggedIn = computed(() => !!session.value && !!profile.value);
  const stores = computed(() => profile.value?.stores ?? []);
  const currentStoreId = computed(() => session.value?.storeId ?? '');
  const currentStore = computed(() => stores.value.find((s) => s.storeId === currentStoreId.value));
  const currentRole = computed(() => session.value?.role);
  const isSupervisor = computed(() => currentRole.value === 'SUPERVISOR');
  const isManager = computed(() => currentRole.value === 'MANAGER');
  let refreshing: { scope: string; promise: Promise<string> } | undefined;
  let loading: { scope: string; promise: Promise<void> } | undefined;

  function checkScope(scope: string) {
    if (!scope || scope !== draftScope.value) throw new Error('登录或企业已变更，请重新操作');
  }

  function commit(value: Session) {
    saveSession(value);
    session.value = value;
  }

  function clearSession() {
    session.value = null;
    profile.value = null;
    removeSession();
  }

  function expire() {
    clearSession();
    uni.reLaunch({ url: '/pages/login/index?expired=1' });
  }

  function hydrate() {
    const saved = readSession<Session>();
    if (!saved) return;
    if (
      !validTokens(saved.pair) ||
      !validId(saved.userId) ||
      !validId(saved.tenantId) ||
      !Number.isSafeInteger(saved.expiresAt) ||
      !saved.scopeId ||
      (saved.test && !appConfig.testPhoneEnabled)
    ) {
      clearSession();
      return;
    }
    // 仅暂存待核对的会话，启动时通过 /me 后才显示业务身份。
    session.value = saved;
  }

  async function signIn(pair: WechatSession, target?: Tenant, test = false, active = () => true) {
    if (!validTokens(pair) || (test && !appConfig.testPhoneEnabled)) {
      throw new Error('登录凭证不完整，请重新登录');
    }
    const before = session.value;
    const expiresAt = Date.now() + pair.expires_in * 1000;
    const next = await fetchProfile(pair.access_token);
    if (!active() || before?.scopeId !== session.value?.scopeId) throw new Error('当前登录已变更');
    if (
      (before && before.userId !== next.userId) ||
      (target && target.tenant_id !== next.tenantId)
    ) {
      throw new Error('账号或目标企业不匹配，请重新登录');
    }
    if (expiresAt <= Date.now()) throw new Error('登录凭证已过期，请重试');
    commit({
      pair,
      expiresAt,
      scopeId: 'session-' + Date.now() + '-' + Math.random().toString(36).slice(2),
      userId: next.userId,
      tenantId: next.tenantId,
      tenantName: target?.tenant_name ?? '',
      test,
      ...selectView(next),
    });
    profile.value = next;
  }

  async function rotate(saved: Session) {
    try {
      if (saved.test) throw new Error('测试凭证已过期，请重新登录');
      // 网络中断或进程退出后不能再次使用可能已被 IAM 消费的刷新令牌。
      removeSession();
      const pair = await refreshSession(saved.pair.refresh_token);
      checkScope(saved.scopeId);
      commit({ ...session.value!, pair, expiresAt: Date.now() + pair.expires_in * 1000 });
      return pair.access_token;
    } catch (error) {
      if (draftScope.value === saved.scopeId) expire();
      throw error;
    }
  }

  async function accessToken(): Promise<string> {
    const saved = session.value;
    if (!saved) throw new Error('请先登录');
    if (refreshing?.scope === saved.scopeId) return refreshing.promise;
    if (saved.expiresAt > Date.now()) return saved.pair.access_token;
    const promise = rotate(saved).finally(() => {
      if (refreshing?.scope === saved.scopeId) refreshing = undefined;
    });
    refreshing = { scope: saved.scopeId, promise };
    return promise;
  }

  async function reload(scope: string) {
    const bearer = await accessToken();
    checkScope(scope);
    try {
      const next = await fetchProfile(bearer);
      checkScope(scope);
      if (bearer !== token.value) throw new Error('登录凭证已更新，请重新获取门店');
      const current = session.value!;
      if (next.userId !== current.userId || next.tenantId !== current.tenantId) {
        expire();
        throw new Error('登录身份已变更，请重新登录');
      }
      const view = selectView(next, current);
      const changed = current.role !== view.role || current.storeId !== view.storeId;
      // 已撤销的权限立即失效，不能因保存回退视角失败而保留旧权限。
      if (changed) session.value = { ...current, ...view };
      profile.value = next;
      // 轮换中旧令牌已从本地撤下，由 rotate 连同最新视角一起写回新令牌。
      if (changed && refreshing?.scope !== scope) saveSession(session.value);
    } catch (error) {
      if (
        scope === draftScope.value &&
        bearer === token.value &&
        error instanceof RequestError &&
        [401, 403].includes(error.statusCode)
      ) {
        expire();
      }
      throw error;
    }
  }

  async function reloadProfile() {
    const scope = draftScope.value;
    if (loading?.scope === scope) return loading.promise;
    const promise = reload(scope).finally(() => {
      if (loading?.scope === scope) loading = undefined;
    });
    loading = { scope, promise };
    return promise;
  }

  function setView(storeId: string, role: UserRole) {
    const store = stores.value.find((item) => item.storeId === storeId);
    if (!session.value || !store?.roles.includes(role)) throw new Error('当前门店没有此角色权限');
    if (refreshing?.scope === draftScope.value) throw new Error('正在更新登录信息，请稍后重试');
    commit({ ...session.value, storeId, role });
  }

  return {
    token,
    draftScope,
    tenantId,
    tenantName,
    profile,
    currentStoreId,
    currentRole,
    isLoggedIn,
    isSupervisor,
    isManager,
    isTest,
    stores,
    currentStore,
    hydrate,
    signIn,
    setView,
    reloadProfile,
    accessToken,
    checkScope,
    clearSession,
    expire,
  };
});
