import { shallowRef } from 'vue';
import { useAppStore, useUserStore } from '@/stores';
import { http } from '@/utils/request';
import { validId } from '@/api/auth';

const scenes = ['FOOD_SAFETY_DISPATCH', 'VERIFY_PENDING', 'OVERDUE_ALERT'];
const base = '/me/wechat-subscriptions/';
type Offer = {
  request_id: string;
  expires_at: string;
  items: { scene: string; template_id: string }[];
};
const prepared = shallowRef<{ context: string; offer: Offer }>();
let loading: { context: string } | undefined;
const pending = shallowRef<symbol>();

export function subscriptionContext() {
  const user = useUserStore();
  const p = user.profile;
  if (
    !useAppStore().isConnected ||
    !user.isLoggedIn ||
    user.paused ||
    user.switching ||
    p?.access !== 'AUTHORIZED' ||
    !p.currentRoleId ||
    !p.grantId ||
    !p.sessionRef ||
    !p.contextVersion
  )
    return '';
  return JSON.stringify([
    user.draftScope,
    user.viewEpoch,
    p.tenantId,
    p.membershipId,
    p.userId,
    p.clientId,
    p.sessionRef,
    p.contextVersion,
    p.currentRoleId,
    p.grantId,
  ]);
}

function valid(offer: Offer) {
  if (
    !offer ||
    Object.keys(offer).length !== 3 ||
    !validId(offer.request_id) ||
    typeof offer.expires_at !== 'string' ||
    !(Date.parse(offer.expires_at) > Date.now()) ||
    !Array.isArray(offer.items) ||
    !offer.items.length ||
    offer.items.length > 3
  )
    return false;
  return (
    offer.items.every(
      (item) =>
        item &&
        Object.keys(item).length === 2 &&
        scenes.includes(item.scene) &&
        typeof item.template_id === 'string' &&
        /^\S+$/.test(item.template_id),
    ) &&
    new Set(offer.items.map((item) => item.scene)).size === offer.items.length &&
    new Set(offer.items.map((item) => item.template_id)).size === offer.items.length
  );
}

export function canSubscribe() {
  const current = prepared.value;
  return (
    !pending.value && !!current && current.context === subscriptionContext() && valid(current.offer)
  );
}

// One outstanding snapshot per live view, shared by all mounted entry points.
export async function prefetchReminders() {
  const context = subscriptionContext();
  if (!context) {
    loading = undefined;
    prepared.value = undefined;
    return;
  }
  if (loading?.context === context || canSubscribe() || pending.value) return;
  prepared.value = undefined;
  const request = { context };
  loading = request;
  try {
    const offer = await http.post<Offer>(base + 'prepare', {}, { silentError: true });
    if (loading === request && context === subscriptionContext() && valid(offer))
      prepared.value = { context, offer };
  } catch {
    // Nothing is persisted or queued. A later entry may try again.
  } finally {
    if (loading === request) loading = undefined;
  }
}

export function requestReminders(manual = false) {
  const current = prepared.value;
  if (!current || !canSubscribe()) {
    if (!pending.value) void prefetchReminders();
    if (manual)
      uni.showToast({
        title: pending.value ? '正在申请，请稍候' : '暂无可用提醒，请稍后再试',
        icon: 'none',
      });
    return;
  }
  const { context, offer } = current;
  const ticket = Symbol();
  pending.value = ticket;
  prepared.value = undefined;
  let reported = false;
  function feedback(title: string) {
    if (manual && context === subscriptionContext()) uni.showToast({ title, icon: 'none' });
  }
  function complete() {
    if (pending.value !== ticket) return;
    pending.value = undefined;
    void prefetchReminders();
  }
  try {
    // Keep this call on the original user gesture, before any async work.
    wx.requestSubscribeMessage({
      tmplIds: offer.items.map((item) => item.template_id),
      success(response) {
        if (
          pending.value !== ticket ||
          reported ||
          context !== subscriptionContext() ||
          !valid(offer)
        )
          return;
        reported = true;
        const items = offer.items.map(({ template_id }) => {
          const value = response?.[template_id];
          const result =
            value === 'accept' || value === 'reject' || value === 'ban' ? value : 'unknown';
          return { template_id, result };
        });
        void http
          .post<{ recorded: true }>(
            base + 'result',
            { request_id: offer.request_id, items },
            { silentError: true },
          )
          .then((data) => feedback(data?.recorded === true ? '已记录本次选择' : '未能确认本次选择'))
          .catch(() => feedback('未能确认本次选择'));
      },
      fail() {
        if (pending.value === ticket) feedback('本次未完成订阅');
      },
      complete,
    });
  } catch {
    feedback('本次未完成订阅');
    complete();
  }
}
