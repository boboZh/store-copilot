import { defineStore } from 'pinia';
import { computed, shallowRef } from 'vue';
import {
  fetchTenants,
  logoutIam,
  switchTenant,
  refreshSession,
  validId,
  validTokens,
  type Tenant,
  type WechatSession,
} from '@/api/auth';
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
  role?: UserRole;
  sessionRef: string;
  clientId: string;
}

interface Rotation {
  scope: string;
  pair: WechatSession;
  expiresAt: number;
}

interface RefreshTask {
  scope: string;
  exchange: Promise<Rotation>;
  promise: Promise<string>;
}

class StaleProfileError extends Error {}

function selectView(profile: UserProfile, preferred?: Session) {
  const store =
    profile.stores.find((item) => item.storeId === preferred?.storeId) ?? profile.stores[0];
  if (!store) return { storeId: '', role: undefined };
  const role =
    preferred?.role && store.roles.includes(preferred.role) ? preferred.role : store.roles[0];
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
  // Keep a rotated pair only in memory until /me has verified the original session.
  let pending: Rotation | undefined;
  let refreshing: RefreshTask | undefined;
  let revoking: { scope: string; promise: Promise<void> } | undefined;
  let loading: { scope: string; promise: Promise<void> } | undefined;
  let viewEpoch = 0;

  function checkScope(scope: string) {
    if (!scope || scope !== draftScope.value) throw new Error('登录或企业已变更，请重新操作');
    if (revoking?.scope === scope) throw new Error('正在退出登录');
  }

  function commit(value: Session) {
    saveSession(value);
    pending = undefined;
    session.value = value;
  }

  function clearSession() {
    pending = undefined;
    session.value = null;
    profile.value = null;
    removeSession();
  }

  function clearStoreView() {
    viewEpoch++;
    if (profile.value) profile.value = { ...profile.value, stores: [], supervisedStoreIds: [] };
    if (session.value) session.value = { ...session.value, storeId: '', role: undefined };
  }

  // 只拦截失效前发出的成功响应。同一会话和令牌的明确撤销仍由失败分支处理。
  function checkProfileEpoch(epoch: number) {
    if (epoch !== viewEpoch) throw new StaleProfileError('门店权限已变更，请重新获取门店');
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
      saved.tenantId !== saved.pair.tenant_id ||
      !saved.sessionRef ||
      (!saved.test && saved.clientId !== appConfig.clientId) ||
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
      pair.tenant_id !== next.tenantId ||
      (!test && next.clientId !== appConfig.clientId) ||
      (before &&
        (before.userId !== next.userId ||
          before.sessionRef === next.sessionRef ||
          pair.tenant_fallback)) ||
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
      sessionRef: next.sessionRef,
      clientId: next.clientId,
      tenantId: next.tenantId,
      tenantName: target?.tenant_name ?? '',
      test,
      ...selectView(next),
    });
    profile.value = next;
    if (pair.tenant_fallback)
      uni.showToast({
        title: '上次企业已不可用，已进入其他可用企业',
        icon: 'none',
        duration: 3500,
      });
  }

  // 只用原会话的 RT 换发。退出可直接用于撤销，业务请求仍须经 /me 校验后才能使用。
  async function exchangePair(saved: Session, source = saved.pair): Promise<Rotation> {
    if (saved.test) throw new Error('测试凭证已过期，请重新登录');
    // 网络中断或进程退出后不能再次使用可能已被 IAM 消费的刷新令牌。
    removeSession();
    const started = Date.now();
    const pair = await refreshSession(source.refresh_token);
    if (pair.tenant_id !== saved.tenantId || pair.tenant_fallback)
      throw new Error('刷新企业异常，请重新登录');
    return { scope: saved.scopeId, pair, expiresAt: started + pair.expires_in * 1000 };
  }

  async function rotate(saved: Session, exchange: Promise<Rotation>) {
    try {
      const rotated = await exchange;
      checkScope(saved.scopeId);
      pending = rotated;
      const { pair, expiresAt } = pending;
      const epoch = viewEpoch;
      const next = await fetchProfile(pair.access_token);
      checkScope(saved.scopeId);
      checkProfileEpoch(epoch);
      if (
        next.userId !== saved.userId ||
        next.tenantId !== saved.tenantId ||
        next.sessionRef !== saved.sessionRef ||
        next.clientId !== saved.clientId ||
        expiresAt <= Date.now()
      )
        throw new Error('刷新身份异常，请重新登录');
      commit({ ...session.value!, pair, expiresAt, ...selectView(next, session.value!) });
      profile.value = next;
      return pair.access_token;
    } catch (error) {
      if (draftScope.value === saved.scopeId && revoking?.scope !== saved.scopeId) {
        const received = pending?.scope === saved.scopeId;
        if (
          received &&
          (error instanceof StaleProfileError ||
            (error instanceof RequestError && [0, 429, 503].includes(error.statusCode)))
        ) {
          // Retry only /me on recovery. A restart requires a fresh login.
          throw error;
        }
        // 刷新端点的 503 不能证明 RT 未消费。只有明确拒绝时才能恢复旧凭证。
        if (
          !received &&
          error instanceof RequestError &&
          (error.statusCode === 403 || error.statusCode === 429)
        ) {
          if (error.statusCode === 403) {
            // 旧 RT 仍可重试，已被拒绝的业务视角不能随它恢复。
            clearStoreView();
            saved.storeId = '';
            saved.role = undefined;
          }
          saveSession(saved);
        } else expire();
      }
      throw error;
    }
  }

  async function accessToken(rejectedToken?: string): Promise<string> {
    const saved = session.value;
    if (!saved) throw new Error('请先登录');
    checkScope(saved.scopeId);
    if (refreshing?.scope === saved.scopeId) return refreshing.promise;
    if (
      pending?.scope !== saved.scopeId &&
      saved.pair.access_token !== rejectedToken &&
      saved.expiresAt > Date.now()
    )
      return saved.pair.access_token;
    const exchange =
      pending?.scope === saved.scopeId ? Promise.resolve(pending) : exchangePair(saved);
    const promise = rotate(saved, exchange).finally(() => {
      if (refreshing?.scope === saved.scopeId) refreshing = undefined;
    });
    refreshing = { scope: saved.scopeId, exchange, promise };
    return promise;
  }

  async function reload(scope: string) {
    const previous = token.value;
    const bearer = await accessToken();
    checkScope(scope);
    if (previous !== bearer && profile.value) return;
    try {
      const epoch = viewEpoch;
      const next = await fetchProfile(bearer);
      checkScope(scope);
      if (bearer !== token.value) throw new Error('登录凭证已更新，请重新获取门店');
      checkProfileEpoch(epoch);
      const current = session.value!;
      if (
        next.userId !== current.userId ||
        next.tenantId !== current.tenantId ||
        next.clientId !== current.clientId ||
        next.sessionRef !== current.sessionRef
      ) {
        expire();
        throw new Error('登录身份已变更，请重新登录');
      }
      const view = selectView(next, current);
      const changed = current.role !== view.role || current.storeId !== view.storeId;
      // 已撤销的权限立即失效，不能因保存回退视角失败而保留旧权限。
      if (changed) session.value = { ...current, ...view };
      profile.value = next;
      // 轮换中旧令牌已从本地撤下，由 rotate 连同最新视角一起写回新令牌。
      if (changed && refreshing?.scope !== scope && pending?.scope !== scope)
        saveSession(session.value);
    } catch (error) {
      if (revoking?.scope === scope) throw error;
      if (
        scope === draftScope.value &&
        bearer === token.value &&
        error instanceof RequestError &&
        error.statusCode === 401
      ) {
        if (isExpired(error)) {
          await accessToken(bearer);
          return;
        }
        expire();
      } else if (
        scope === draftScope.value &&
        bearer === token.value &&
        error instanceof RequestError &&
        error.statusCode === 403
      ) {
        clearStoreView();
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

  function isExpired(error: RequestError) {
    return (
      error.code === 'TOKEN_EXPIRED' ||
      (error.details as { reason?: string })?.reason === 'TOKEN_EXPIRED'
    );
  }

  async function withIam<T>(operation: (token: string) => Promise<T>, retry: boolean) {
    const scope = draftScope.value;
    let bearer = await accessToken();
    checkScope(scope);
    try {
      try {
        return await operation(bearer);
      } catch (error) {
        checkScope(scope);
        if (
          !retry ||
          !(error instanceof RequestError) ||
          error.statusCode !== 401 ||
          !isExpired(error)
        )
          throw error;
        bearer = await accessToken(bearer);
        checkScope(scope);
        return await operation(bearer);
      }
    } catch (error) {
      if (
        scope === draftScope.value &&
        bearer === token.value &&
        revoking?.scope !== scope &&
        error instanceof RequestError &&
        error.statusCode === 401 &&
        !isExpired(error)
      )
        expire();
      throw error;
    }
  }

  async function candidates() {
    const source = session.value!;
    const tenants = await withIam((t) => fetchTenants(t, source.userId, source.tenantId), true);
    checkScope(source.scopeId);
    const current = tenants.find((t) => t.tenant_id === source.tenantId);
    if (current) session.value = { ...session.value!, tenantName: current.tenant_name };
    return tenants;
  }

  function changeTenant(target: string, beforeSend?: () => void) {
    return withIam((t) => {
      beforeSend?.();
      return switchTenant(t, target);
    }, false);
  }

  async function revoke(saved: Session) {
    // 业务轮换可能仍在等 IAM 或 /me。只合并 IAM 请求，不等档案或存储恢复。
    const exchange = refreshing?.scope === saved.scopeId ? refreshing.exchange : undefined;
    const source = pending?.scope === saved.scopeId ? pending : saved;
    if (!exchange && source.expiresAt > Date.now()) {
      try {
        await logoutIam(source.pair.access_token);
        return;
      } catch (error) {
        if (!(error instanceof RequestError) || error.statusCode !== 401 || !isExpired(error))
          throw error;
        if (draftScope.value !== saved.scopeId) return;
      }
    }
    const rotated = await (exchange ?? exchangePair(saved, source.pair));
    if (draftScope.value !== saved.scopeId) return;
    if (rotated.expiresAt <= Date.now()) throw new Error('退出凭证已过期');
    await logoutIam(rotated.pair.access_token);
  }

  async function finishLogout(saved: Session) {
    let confirmed = false;
    // 先撤下可供冷启动恢复的凭证，网络请求只使用当前内存快照。
    try {
      removeSession();
    } catch {
      // 存储故障时仍尝试远端撤销，结束时由 clearSession 再次清理。
    }
    try {
      if (!saved.test) await revoke(saved);
      confirmed = true;
    } catch {
      /* An uncertain revoke must still clear only the original login. */
    }
    if (draftScope.value !== saved.scopeId) return;
    clearSession();
    uni.reLaunch({ url: '/pages/login/index?logout=1' + (confirmed ? '' : '&local=1') });
  }

  async function logout() {
    const saved = session.value;
    if (!saved) return;
    if (revoking?.scope === saved.scopeId) return revoking.promise;
    const promise = finishLogout(saved).finally(() => {
      if (revoking?.scope === saved.scopeId) revoking = undefined;
    });
    revoking = { scope: saved.scopeId, promise };
    return promise;
  }

  function setView(storeId: string, role: UserRole) {
    checkScope(draftScope.value);
    const store = stores.value.find((item) => item.storeId === storeId);
    if (!session.value || !store?.roles.includes(role)) throw new Error('当前门店没有此角色权限');
    if (refreshing?.scope === draftScope.value || pending?.scope === draftScope.value)
      throw new Error('正在更新登录信息，请稍后重试');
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
    candidates,
    changeTenant,
    logout,
    isExpired,
    accessToken,
    checkScope,
    clearSession,
    expire,
  };
});
