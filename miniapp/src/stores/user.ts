import { platformApi, platformProfile, currentPage } from '@/api/platform';
import type { Choice, View, StoreNode } from '../../../shared/platform-v2';
import { defineStore } from 'pinia';
import { computed, shallowRef } from 'vue';
import {
  fetchTenants,
  logoutIam,
  switchTenant,
  refreshSession,
  validId,
  validTokens,
  tokenIdentity,
  type LoginStep,
  type Tenant,
  type WechatSession,
} from '@/api/auth';
import { fetchProfile, chooseRole, closeContext } from '@/api/profile';
import { appConfig } from '@/config';
import { RequestError } from '@/types/api';
import type { UserProfile } from '@/types/domain';
import { readSession, removeSession, saveSession } from '@/utils/storage';

interface Session {
  pair: WechatSession;
  expiresAt: number;
  scopeId: string;
  userId: string;
  tenantId: string;
  tenantName: string;
  test: boolean;
  testTenants?: Tenant[];
  storeId: string;
  role?: string;
  grantId?: string;
  contextVersion: string;
  membershipId: string;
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
  const store = profile.platform
    ? profile.stores[0]
    : (profile.stores.find((s) => s.storeId === preferred?.storeId) ?? profile.stores[0]);
  return {
    storeId: store?.storeId ?? '',
    role: profile.currentRoleId ?? undefined,
    grantId: profile.grantId ?? undefined,
    contextVersion: profile.contextVersion,
    membershipId: profile.membershipId,
  };
}

function older(version: string, previous: string) {
  return version.length !== previous.length ? version.length < previous.length : version < previous;
}
function matches(next: UserProfile, current: Session) {
  return (
    next.userId === current.userId &&
    next.tenantId === current.tenantId &&
    next.membershipId === current.membershipId &&
    next.clientId === current.clientId &&
    next.sessionRef === current.sessionRef
  );
}

interface Transfer {
  source: Session;
  pair: WechatSession;
  target: Tenant;
  expiresAt: number;
  closed: boolean;
  recheck: boolean;
}

interface Issuance {
  scope: string;
  sentEpoch?: number;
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
  const currentStoreId = computed(() => (profile.value ? (session.value?.storeId ?? '') : ''));
  const currentStore = computed(() => stores.value.find((s) => s.storeId === currentStoreId.value));
  const currentRole = computed(() => profile.value?.currentRoleId ?? undefined);
  const roleName = computed(
    () => profile.value?.roles.find((r) => r.id === currentRole.value)?.name,
  );
  const paused = shallowRef(false);
  const transfer = shallowRef<Transfer>();
  const switching = computed(() => !!transfer.value);
  const viewEpoch = shallowRef(0);
  const credentialGeneration = shallowRef(0);
  const partition = computed(() => {
    const s = session.value;
    return s &&
      profile.value &&
      s.grantId &&
      (!profile.value.platform || (s.storeId && profile.value.access === 'READY'))
      ? [s.tenantId, s.userId, s.membershipId, s.role, s.grantId, s.storeId].join(':')
      : '';
  });
  function can(code: string) {
    return (
      !paused.value &&
      !switching.value &&
      !!currentRole.value &&
      !!profile.value?.permissions.includes(code)
    );
  }
  function invalidate() {
    viewEpoch.value++;
  }
  // Offline editing is confined to a profile verified in this running session.
  const disconnected = shallowRef('');
  function disconnect() {
    const verified = !paused.value && !switching.value ? partition.value : '';
    pause();
    disconnected.value = verified;
  }
  function canDraft(code: string) {
    return (
      can(code) ||
      (!!disconnected.value &&
        paused.value &&
        !switching.value &&
        partition.value === disconnected.value &&
        !!profile.value?.permissions.includes(code))
    );
  }
  function pause() {
    disconnected.value = '';
    paused.value = true;
    invalidate();
  }
  // Keep a rotated pair only in memory until /me has verified the original session.
  let pending: Rotation | undefined;
  let refreshing: RefreshTask | undefined;
  let revoking: { scope: string; promise: Promise<void> } | undefined;
  let loading:
    { scope: string; epoch: number; generation: number; promise: Promise<void> } | undefined;
  let selecting = false;
  let issuing: Issuance | undefined;
  let confirmation: Promise<void> | undefined;

  function checkScope(scope: string) {
    if (!scope || scope !== draftScope.value) throw new Error('登录或企业已变更，请重新操作');
    if (switching.value) throw new Error('原企业会话关闭待确认');
    if (revoking?.scope === scope) throw new Error('正在退出登录');
  }

  // Never restore the selected store across a removed and reissued grant.
  function preferredView(next: UserProfile, current: Session) {
    return selectView(next, current.grantId === next.grantId ? current : undefined);
  }

  function commit(value: Session) {
    saveSession(value);
    if (value.pair !== session.value?.pair) credentialGeneration.value++;
    if (
      value.scopeId !== session.value?.scopeId ||
      value.contextVersion !== session.value?.contextVersion ||
      value.storeId !== session.value.storeId ||
      value.role !== session.value.role ||
      value.grantId !== session.value.grantId
    )
      invalidate();
    pending = undefined;
    session.value = value;
  }

  function clearSession() {
    invalidate();
    credentialGeneration.value++;
    paused.value = false;
    transfer.value = undefined;
    confirmation = undefined;
    pending = undefined;
    session.value = null;
    profile.value = null;
    removeSession();
  }

  function clearStoreView() {
    pause();
    if (profile.value)
      profile.value = {
        ...profile.value,
        access: 'NONE',
        platform: undefined,
        choices: undefined,
        roles: [],
        currentRoleId: null,
        grantId: null,
        permissions: [],
        stores: [],
        regionIds: [],
        tenantScope: false,
      };
    if (session.value)
      session.value = { ...session.value, storeId: '', role: undefined, grantId: undefined };
  }

  function applyProfile(next: UserProfile, current: Session, switchingRole = false) {
    if (older(next.contextVersion, current.contextVersion))
      throw new StaleProfileError('角色版本已变化，请重新获取门店');
    // 主动换角色时只在新角色的授权列表内保留原店，普通复核仍隔离重新签发的授权。
    const view = switchingRole ? selectView(next, current) : preferredView(next, current);
    const changed =
      current.contextVersion !== view.contextVersion ||
      current.role !== view.role ||
      current.grantId !== view.grantId ||
      current.storeId !== view.storeId;
    if (changed) {
      invalidate();
      session.value = { ...current, ...view };
    }
    profile.value = next;
    paused.value = false;
    if (changed && refreshing?.scope !== current.scopeId && pending?.scope !== current.scopeId)
      saveSession(session.value);
  }

  // 只拦截失效前发出的成功响应。同一会话和令牌的明确撤销仍由失败分支处理。
  function checkProfileEpoch(epoch: number) {
    if (epoch !== viewEpoch.value) throw new StaleProfileError('门店权限已变更，请重新获取门店');
  }

  function expire() {
    clearSession();
    if (appConfig.platformV2) {
      uni.showModal({
        title: '请重新登录',
        content: '登录已失效或门店、角色权限已变更。原有草稿已保留，登录后将重新核对权限。',
        confirmText: '前往登录',
        showCancel: false,
        success: (result) => {
          if (result.confirm && !session.value)
            uni.reLaunch({ url: '/pages/login/index?expired=1' });
        },
      });
      return;
    }
    uni.reLaunch({ url: '/pages/login/index?expired=1' });
  }

  function hydrate() {
    const saved = readSession<Session>();
    if (!saved) return;
    if (
      !validTokens(saved.pair) ||
      saved.tenantId !== saved.pair.tenant_id ||
      saved.membershipId !== saved.pair.membership_id ||
      !/^[a-f0-9]{64}$/.test(saved.sessionRef) ||
      typeof saved.contextVersion !== 'string' ||
      !/^[1-9]\d*$/.test(saved.contextVersion) ||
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
    try {
      const identity = tokenIdentity(saved.pair);
      if (identity.account !== saved.userId || identity.client !== saved.clientId)
        throw new Error();
    } catch {
      clearSession();
      return;
    }
    session.value = saved;
  }

  async function signIn(
    pair: WechatSession,
    target?: Tenant,
    test = false,
    active = () => true,
    testTenants?: Tenant[],
  ) {
    if (!validTokens(pair) || (test && !appConfig.testPhoneEnabled)) {
      throw new Error('登录凭证不完整，请重新登录');
    }
    if (session.value) throw new Error('请先确认原企业会话关闭');
    const generation = credentialGeneration.value;
    const expiresAt = Date.now() + pair.expires_in * 1000;
    const next = await fetchProfile(pair.access_token);
    if (!active() || generation !== credentialGeneration.value || session.value)
      throw new Error('当前登录已变更');
    activate(pair, next, expiresAt, target, test, testTenants);
  }

  function activate(
    pair: WechatSession,
    next: UserProfile,
    expiresAt: number,
    target?: Tenant,
    test = false,
    testTenants?: Tenant[],
  ) {
    const identity = tokenIdentity(pair);
    if (
      identity.account !== next.userId ||
      identity.client !== next.clientId ||
      next.membershipId !== pair.membership_id ||
      pair.tenant_id !== next.tenantId ||
      (!test && next.clientId !== appConfig.clientId) ||
      (target && target.tenant_id !== next.tenantId)
    )
      throw new Error('账号或目标企业不匹配，请重新登录');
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
      ...(test &&
        testTenants && {
          testTenants: testTenants.map(({ tenant_id, tenant_name }) => ({
            tenant_id,
            tenant_name,
          })),
        }),
      ...selectView(next),
    });
    transfer.value = undefined;
    paused.value = false;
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
    const old = tokenIdentity(source),
      fresh = tokenIdentity(pair);
    if (
      pair.tenant_id !== saved.tenantId ||
      pair.tenant_fallback ||
      pair.membership_id !== saved.membershipId ||
      old.account !== fresh.account ||
      old.client !== fresh.client ||
      old.sid !== fresh.sid ||
      old.versions !== fresh.versions
    )
      throw new Error('刷新企业异常，请重新登录');
    return { scope: saved.scopeId, pair, expiresAt: started + pair.expires_in * 1000 };
  }

  async function rotate(saved: Session, exchange: Promise<Rotation>) {
    try {
      const rotated = await exchange;
      checkScope(saved.scopeId);
      pending = rotated;
      const { pair, expiresAt } = pending;
      const epoch = viewEpoch.value;
      const next = await fetchProfile(pair.access_token);
      checkScope(saved.scopeId);
      checkProfileEpoch(epoch);
      if (!matches(next, saved) || expiresAt <= Date.now())
        throw new Error('刷新身份异常，请重新登录');
      if (older(next.contextVersion, session.value!.contextVersion))
        throw new StaleProfileError('角色版本已变化，请重新获取门店');
      commit({ ...session.value!, pair, expiresAt, ...preferredView(next, session.value!) });
      profile.value = next;
      paused.value = false;
      return pair.access_token;
    } catch (error) {
      if (
        !switching.value &&
        draftScope.value === saved.scopeId &&
        revoking?.scope !== saved.scopeId
      ) {
        const received = pending?.scope === saved.scopeId;
        if (received && error instanceof RequestError && error.statusCode === 403) {
          clearStoreView();
          throw error;
        }
        if (
          received &&
          (error instanceof StaleProfileError ||
            (error instanceof RequestError && [0, 429, 503].includes(error.statusCode)))
        ) {
          if (!(error instanceof StaleProfileError)) pause();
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
            saved.grantId = undefined;
          } else paused.value = true;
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
    // 切企已发出，保留发送时的原凭据用于关闭。退出仍可独立撤销。
    if (issuing?.scope === saved.scopeId && issuing.sentEpoch !== undefined)
      throw new Error('企业切换待确认');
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
    const epoch = viewEpoch.value;
    const generation = credentialGeneration.value;
    try {
      const next = await fetchProfile(bearer);
      checkScope(scope);
      if (bearer !== token.value || generation !== credentialGeneration.value)
        throw new Error('登录凭证已更新，请重新获取门店');
      checkProfileEpoch(epoch);
      const current = session.value!;
      if (!matches(next, current)) {
        expire();
        throw new Error('登录身份已变更，请重新登录');
      }
      applyProfile(next, current);
    } catch (error) {
      if (revoking?.scope === scope || switching.value || generation !== credentialGeneration.value)
        throw error;
      if (
        epoch !== viewEpoch.value &&
        !(error instanceof RequestError && error.statusCode === 401 && !isExpired(error))
      )
        throw error;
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
      } else if (
        scope === draftScope.value &&
        bearer === token.value &&
        !(error instanceof StaleProfileError)
      )
        pause();
      throw error;
    }
  }

  let lastPage = '';
  async function reloadProfile() {
    if (appConfig.platformV2 && lastPage !== currentPage()) {
      lastPage = currentPage();
      if (loading) invalidate();
    }
    const scope = draftScope.value;
    const epoch = viewEpoch.value;
    const generation = credentialGeneration.value;
    if (loading?.scope === scope && loading.epoch === epoch && loading.generation === generation)
      return loading.promise;
    const promise = reload(scope).finally(() => {
      if (loading?.promise === promise) loading = undefined;
    });
    loading = { scope, epoch, generation, promise };
    return promise;
  }

  function isExpired(error: RequestError) {
    return (
      error.code === 'TOKEN_EXPIRED' ||
      (error.details as { reason?: string })?.reason === 'TOKEN_EXPIRED'
    );
  }

  async function withIam<T>(operation: (token: string) => Promise<T>, issue?: Issuance) {
    const scope = draftScope.value;
    let bearer = await accessToken();
    const epoch = viewEpoch.value;
    for (let attempt = 0; ; attempt++) {
      checkScope(scope);
      if (issue) {
        // 等待 accessToken 期间可能另有轮换开始，此时不能用旧凭据发起切企。
        if (refreshing?.scope === scope || pending?.scope === scope || bearer !== token.value)
          throw new Error('正在更新登录信息，请稍后重试');
        issue.sentEpoch = epoch;
      }
      const generation = credentialGeneration.value;
      try {
        const result = await operation(bearer);
        checkScope(scope);
        if (
          generation !== credentialGeneration.value ||
          bearer !== token.value ||
          (!issue && viewEpoch.value !== epoch)
        )
          throw new Error('登录视角已变更');
        return result;
      } catch (error) {
        checkScope(scope);
        if (
          generation !== credentialGeneration.value ||
          bearer !== token.value ||
          !(error instanceof RequestError) ||
          error.statusCode !== 401
        )
          throw error;
        if (!isExpired(error)) {
          expire();
          throw error;
        }
        if (issue || attempt || epoch !== viewEpoch.value) throw error;
        bearer = await accessToken(bearer);
        if (epoch !== viewEpoch.value) throw new Error('登录视角已变更');
      }
    }
  }

  async function candidates() {
    const source = session.value!;
    // 测试手机号登录不走 IAM，只有登录时返回的多企业候选可供选择。
    if (source.test) return source.testTenants ?? [];
    const tenants = await withIam((t) => fetchTenants(t, source.userId, source.tenantId));
    checkScope(source.scopeId);
    const current = tenants.find((t) => t.tenant_id === source.tenantId);
    if (current) session.value = { ...session.value!, tenantName: current.tenant_name };
    return tenants;
  }

  async function changeTenant(
    target: Tenant,
    beforeSend?: () => void,
    testLogin?: () => Promise<LoginStep>,
    active: () => boolean = () => true,
  ) {
    if (issuing || transfer.value || selecting) throw new Error('企业切换待确认');
    if (target.tenant_id === tenantId.value) {
      await reloadProfile();
      return;
    }
    const source = session.value;
    if (!source || !profile.value || source.test !== !!testLogin) throw new Error('请先登录');
    const issue: Issuance = { scope: source.scopeId };
    issuing = issue;
    try {
      const expiresFrom = Date.now();
      const pair = await withIam((t) => {
        beforeSend?.();
        return testLogin ? testLogin() : switchTenant(t, target.tenant_id);
      }, issue);
      checkScope(source.scopeId);
      if (
        pair.status !== 'SUCCESS' ||
        pair.tenant_fallback ||
        pair.tenant_id !== target.tenant_id ||
        pair.membership_id === source.membershipId
      )
        throw new Error('切换结果异常，请重新同步企业');
      const identity = tokenIdentity(pair);
      if (
        identity.account !== source.userId ||
        identity.client !== source.clientId ||
        identity.sid === tokenIdentity(source.pair).sid
      )
        throw new Error('切换身份不匹配');
      transfer.value = {
        source: session.value!,
        pair,
        target,
        expiresAt: expiresFrom + pair.expires_in * 1000,
        closed: false,
        // 同一凭据的切企已签发，视角作废时只暂存目标，按最新来源复核后关闭。
        recheck: issue.sentEpoch !== viewEpoch.value,
      };
      clearStoreView();
      if (!active()) {
        removeSession();
        throw new Error('切换待确认');
      }
      await confirmTenant(active);
    } finally {
      issuing = undefined;
    }
  }

  async function finishTransfer(task: Transfer, active: () => boolean) {
    const current = () => {
      if (transfer.value !== task || revoking?.scope === task.source.scopeId)
        throw new Error('当前登录已变更');
    };
    current();
    // Never cold-start a source session after sending a possibly successful close.
    removeSession();
    if (!task.closed) {
      const s = task.source;
      try {
        if (task.recheck) {
          const p = await fetchProfile(s.pair.access_token);
          current();
          if (!matches(p, s) || older(p.contextVersion, s.contextVersion))
            throw new Error('原会话不匹配');
          task.source = { ...s, contextVersion: p.contextVersion };
          task.recheck = false;
        }
        await closeContext(s.pair.access_token, task.source);
      } catch (error) {
        current();
        if (!(error instanceof RequestError)) throw error;
        const reason = (error.details as { reason?: string })?.reason;
        if (error.statusCode === 409 && reason === 'ROLE_CONTEXT_CHANGED') task.recheck = true;
        if (error.statusCode === 401 && isExpired(error)) {
          expire();
          throw new Error('原企业凭证已到期，无法确认关闭，请重新登录');
        }
        if (
          error.statusCode !== 401 ||
          !['SESSION_REVOKED', 'MEMBERSHIP_REVOKED'].includes(reason ?? '')
        )
          throw error;
      }
      current();
      task.closed = true;
    }
    if (!active()) throw new Error('切换待确认');
    if (task.expiresAt <= Date.now()) {
      expire();
      throw new Error('目标凭证已到期，请重新登录');
    }
    const next = await fetchProfile(task.pair.access_token);
    current();
    if (!active()) throw new Error('切换待确认');
    if (
      next.sessionRef === task.source.sessionRef ||
      next.userId !== task.source.userId ||
      next.clientId !== task.source.clientId
    )
      throw new Error('目标企业会话不匹配');
    activate(
      task.pair,
      next,
      task.expiresAt,
      task.target,
      task.source.test,
      task.source.testTenants,
    );
  }
  function confirmTenant(active: () => boolean = () => true) {
    if (!transfer.value) throw new Error('没有待确认的企业切换');
    if (!confirmation) {
      const attempt = finishTransfer(transfer.value, active).finally(() => {
        if (confirmation === attempt) confirmation = undefined;
      });
      confirmation = attempt;
    }
    return confirmation;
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

  function checkView(epoch: number) {
    if (paused.value || switching.value || epoch !== viewEpoch.value)
      throw new Error('视角已变更，请刷新后重新操作');
  }
  async function selectPlatform(choice: Choice, view?: View, node?: StoreNode) {
    const s = session.value;
    const p = profile.value?.platform;
    if (!s || !p || selecting || issuing || paused.value || switching.value)
      throw new Error('当前无法切换，请先刷新');
    if (view?.kind === 'TENANT' && !choice.can_use_tenant_view)
      throw new Error('当前授权不支持全部范围');
    selecting = true;
    const epoch = viewEpoch.value;
    let applied = false;
    try {
      const bearer = await accessToken();
      checkScope(s.scopeId);
      checkView(epoch);
      const generation = credentialGeneration.value;
      try {
        const next = await platformApi(bearer, p).change(choice, view);
        applied = true;
        checkScope(s.scopeId);
        checkView(epoch);
        if (generation !== credentialGeneration.value) throw new Error('登录凭证已更新');
        pause();
        const loadingEpoch = viewEpoch.value;
        const loaded = await platformProfile(bearer, next, choice, node);
        checkScope(s.scopeId);
        checkProfileEpoch(loadingEpoch);
        if (generation !== credentialGeneration.value) throw new Error('登录凭证已更新');
        applyProfile(loaded, session.value!, true);
      } catch (error) {
        if (
          s.scopeId === draftScope.value &&
          generation === credentialGeneration.value &&
          !switching.value
        ) {
          if (error instanceof RequestError && error.statusCode === 401) expire();
          else if (
            applied ||
            !(error instanceof RequestError) ||
            ![400, 403, 404].includes(error.statusCode)
          )
            pause();
        }
        throw error;
      }
    } finally {
      selecting = false;
    }
  }
  async function selectRole(id: string) {
    if (appConfig.platformV2) throw new Error('请重新核对授权和视角');
    const s = session.value;
    if (!s || selecting || issuing || !profile.value?.roles.some((r) => r.id === id))
      throw new Error('请重新核对角色');
    const epoch = viewEpoch.value;
    selecting = true;
    try {
      const bearer = await accessToken();
      checkScope(s.scopeId);
      checkView(epoch);
      const generation = credentialGeneration.value;
      try {
        const next = await chooseRole(bearer, s, id);
        checkScope(s.scopeId);
        checkView(epoch);
        if (
          credentialGeneration.value !== generation ||
          !matches(next, s) ||
          next.currentRoleId !== id ||
          (s.role === id
            ? next.contextVersion !== s.contextVersion
            : !older(s.contextVersion, next.contextVersion))
        )
          throw new Error('角色切换未确认，请刷新');
        applyProfile(next, session.value!, s.role !== id);
      } catch (error) {
        if (
          s.scopeId === draftScope.value &&
          generation === credentialGeneration.value &&
          !switching.value
        ) {
          if (error instanceof RequestError && error.statusCode === 401 && !isExpired(error))
            expire();
          else if (epoch === viewEpoch.value) {
            if (error instanceof RequestError && [429, 503].includes(error.statusCode)) pause();
            else clearStoreView();
          }
        }
        throw error;
      }
    } finally {
      selecting = false;
    }
  }

  async function selectStore(storeId: string) {
    if (appConfig.platformV2) throw new Error('请使用视角选择器');
    const epoch = viewEpoch.value;
    await reloadProfile();
    checkView(epoch);
    if (refreshing || pending || issuing || selecting)
      throw new Error('正在更新登录信息，请稍后重试');
    if (!session.value || !stores.value.some((s) => s.storeId === storeId))
      throw new Error('当前角色没有该门店权限');
    commit({ ...session.value, storeId });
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
    can,
    roleName,
    partition,
    paused,
    switching,
    viewEpoch,
    credentialGeneration,
    pause,
    disconnect,
    canDraft,
    clearStoreView,
    checkView,
    confirmTenant,
    isTest,
    stores,
    currentStore,
    hydrate,
    signIn,
    selectPlatform,
    selectRole,
    selectStore,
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
