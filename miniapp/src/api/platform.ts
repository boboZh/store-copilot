import {
  actions,
  binding,
  choices,
  lossAlerts,
  nodes,
  summary,
  switched,
  type Selection,
  type Choice,
  type View,
  type NodeFilter,
  type StoreNode,
  type Summary,
  type Purpose,
} from '../../../shared/platform-v2';
import { send } from '@/utils/transport';
import type { StoreBinding, UserProfile } from '@/types/domain';

const record = ['memo.create', 'inspection.create', 'memo.handover.assign'];
const lists = [
  'inspection.read',
  'inspection.received.read',
  'memo.own.read',
  'memo.managed.read',
  'memo.handover.read',
];
const todo = [
  'action.read',
  'action.attention.read',
  'sop.read',
  'sop.frequency.read',
  'sop.promote',
  'sop.review',
  'sop.export',
];
const detail = [
  'inspection.card.create',
  'inspection.card.update',
  'inspection.card.discard',
  'inspection.evaluate',
  'inspection.confirm',
  'inspection.ai.retry',
];
const home = [
  ...lists,
  'notification.read',
  'action.read',
  'action.attention.read',
  'loss.alert.read',
];
export function pageOperations(route: string) {
  const pages: Record<string, string[]> = {
    'pages/mine/index': ['loss.alert.read', 'memo.managed.read', 'notification.read'],
    'pages/notifications/index': ['notification.read', 'notification.mark'],
    'pages/voice/index': lists,
    'pages/memos/index': lists,
    'pages/memos/detail': [
      ...lists,
      'memo.handover.ack',
      'memo.ai.retry',
      'memo.card.create',
      'memo.convert',
    ],
    'pages/memos/action': ['memo.convert', 'memo.managed.read', 'action.plan.create'],
    'pages/inspections/index': lists,
    'pages/inspections/detail': [...lists, ...detail],
    'pages/todo/index': todo,
    'pages/todo/detail': [
      ...todo,
      'action.plan.create',
      'action.plan.progress',
      'action.plan.review',
      'action.defer',
      'action.transfer',
      'action.rectify.execute',
      'action.rectify.review',
      'action.prep.execute',
      'action.prep.review',
      'action.prep.complete',
      'action.prep.close',
    ],
  };
  // 录入权限也用于恢复当前视角的离线队列。
  return [...record, ...(pages[route] ?? home)];
}
export function currentPage() {
  const pages = getCurrentPages();
  return pages[pages.length - 1]?.route ?? 'pages/home/index';
}
export function platformApi(token: string, p: Summary) {
  const header = {
    Authorization: 'Bearer ' + token,
    'X-Session-Ref': p.session_ref,
    'X-Context-Version': p.context_version,
  };
  const read = (url: string, data: unknown, method: 'GET' | 'POST' = 'GET') =>
    send({ url, service: 'platform', data, method, header, silentError: true });
  return {
    async roles(cursor?: string) {
      return choices(await read('/me/roles', cursor ? { cursor } : {}));
    },
    async nodes(filter: NodeFilter) {
      return nodes(await read('/me/nodes', filter), filter);
    },
    async alerts(store_ids: string[], purpose: Purpose) {
      return lossAlerts(
        await read('/stores/loss-alerts/batch', { store_ids, purpose }, 'POST'),
        store_ids,
      );
    },
    async check(operations: string[], purpose: Purpose, store_ids: string[]) {
      return actions(
        await read('/me/actions', { operations, purpose, store_ids }, 'POST'),
        operations,
      );
    },
    async change(role: Selection, view?: View) {
      const { randomValues } = await wx.getRandomValues({ length: 16 });
      const bytes = new Uint8Array(randomValues);
      bytes[6] = (bytes[6] & 15) | 64;
      bytes[8] = (bytes[8] & 63) | 128;
      const key = Array.from(
        bytes,
        (b, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + b.toString(16).padStart(2, '0'),
      ).join('');
      const data = { ...binding(role), ...(view && { view }) };
      const next = summary(
        await send({
          service: 'platform',
          url: '/me/context',
          data,
          method: 'PUT',
          header: { ...header, 'Idempotency-Key': key },
          silentError: true,
        }),
      );
      switched(p, next, role, view);
      return next;
    },
  };
}

export function localStore(n: StoreNode): StoreBinding {
  return {
    storeId: n.id,
    storeName: n.name,
    storeCode: n.store_code,
    lifecycleStage: n.lifecycle_stage,
    regionId: n.parent_id,
  };
}
export async function platformProfile(
  token: string,
  selected?: Summary,
  known?: Choice,
  store?: StoreNode,
): Promise<UserProfile> {
  const p =
    selected ??
    summary(
      await send({
        service: 'platform',
        url: '/me',
        header: { Authorization: 'Bearer ' + token },
        silentError: true,
      }),
    );
  const api = platformApi(token, p);
  const local: UserProfile = {
    platform: p,
    tenantId: p.tenant_id,
    userId: p.account_id,
    clientId: p.client_id,
    membershipId: p.membership_id,
    name: p.display_name,
    sessionRef: p.session_ref,
    contextVersion: p.context_version,
    access: p.access,
    currentRoleId: p.selection?.role_id ?? null,
    grantId: p.selection?.grant_id ?? null,
    roles: [],
    regionIds: [],
    stores: [],
    permissions: [],
    tenantScope: p.view?.kind === 'TENANT',
  };
  if (!p.selection) return local;
  const first = await api.roles();
  const visible = first.items;
  if (
    known &&
    known.grant_id === p.selection.grant_id &&
    !visible.some((r) => r.grant_id === known.grant_id)
  )
    visible.push(known);
  local.choices = visible;
  local.roles = visible.map((c) => ({ id: c.role_id, name: c.name }));
  if (p.access !== 'READY' || !p.view) return local;
  const view = p.view;
  const target = view.kind === 'STORE' ? [view.id] : [];
  const route = currentPage();
  const purpose =
    route === 'pages/voice/index'
      ? 'NEW'
      : route.startsWith('pages/memos/') || route.startsWith('pages/inspections/')
        ? 'HISTORY'
        : 'OPEN';
  local.permissions = await api.check(pageOperations(route), purpose, target);
  if (view.kind === 'STORE') {
    const matching = store?.id === view.id ? store : undefined;
    const n =
      matching ??
      (
        await api.nodes({
          ...p.selection,
          kind: 'STORE',
          purpose: 'HISTORY',
          ...(p.view_name && { query: p.view_name }),
        })
      ).items.find((item) => item.id === view.id);
    // 同名门店可跨页，缺少详情时只展示本人资料确认的名称，不借用其他店的资料。
    const row: StoreBinding =
      n?.kind === 'STORE'
        ? localStore(n)
        : { storeId: view.id, storeName: p.view_name ?? view.id, storeCode: '', regionId: '' };
    if (n?.effective_status !== 'ACTIVE')
      local.permissions = local.permissions.filter((op) => !record.includes(op));
    if (
      local.permissions.includes('loss.alert.read') &&
      local.permissions.includes('memo.managed.read')
    ) {
      row.lossFrequencyAlert = (await api.alerts(target, purpose)).includes(view.id);
    }
    local.stores = [row];
  }
  return local;
}
