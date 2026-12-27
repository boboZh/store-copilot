import { STORE_LIFECYCLE_LABEL, type StoreLifecycleStage, type UserProfile } from '@/types/domain';
import { send } from '@/utils/transport';
import { RequestError } from '@/types/api';
import { validId } from './auth';

interface MeResponse {
  account_id: string;
  tenant_id: string;
  membership_id: string;
  display_name: string;
  client_id: string;
  session_ref: string;
  context_version: string;
  access: UserProfile['access'];
  roles: UserProfile['roles'];
  current_role_id: string | null;
  grant_id: string | null;
  tenant_scope: boolean;
  permissions: string[];
  region_ids: string[];
  stores: {
    id: string;
    region_id: string;
    name: string;
    store_code: string;
    status: string;
    lifecycle_stage: StoreLifecycleStage;
    loss_frequency_alert?: boolean;
    subscription_scenes: string[];
  }[];
}
function exact(value: object, keys: string) {
  const fields = keys.split(' ');
  return (
    !!value &&
    Object.keys(value).length === fields.length &&
    fields.every((k) => Object.prototype.hasOwnProperty.call(value, k))
  );
}
const text = (s: string) => typeof s === 'string' && !!s.trim();
const unique = (values: string[]) => new Set(values).size === values.length;
function invalid(): never {
  throw new Error('门店权限信息异常，请重新登录');
}
export function mapProfile(me: MeResponse): UserProfile {
  if (
    !exact(
      me,
      'account_id tenant_id membership_id display_name client_id session_ref context_version access roles current_role_id grant_id tenant_scope permissions region_ids stores',
    ) ||
    ![me.account_id, me.tenant_id, me.membership_id].every(validId) ||
    !text(me.display_name) ||
    !text(me.client_id) ||
    !text(me.session_ref) ||
    !/^[a-f0-9]{64}$/.test(me.session_ref) ||
    !text(me.context_version) ||
    !/^[1-9]\d*$/.test(me.context_version) ||
    !['NONE', 'BASIC', 'AUTHORIZED'].includes(me.access) ||
    typeof me.tenant_scope !== 'boolean' ||
    !Array.isArray(me.permissions) ||
    !me.permissions.every(text) ||
    !unique(me.permissions) ||
    !Array.isArray(me.region_ids) ||
    !me.region_ids.every(validId) ||
    !unique(me.region_ids) ||
    !Array.isArray(me.roles) ||
    me.roles.length > 0 !== (me.access === 'AUTHORIZED') ||
    !me.roles.every(
      (r) =>
        exact(r, 'id name kind') &&
        validId(r.id) &&
        text(r.name) &&
        ['CUSTOM', 'PRESET'].includes(r.kind),
    ) ||
    !unique(me.roles.map((r) => r.id)) ||
    !Array.isArray(me.stores) ||
    !unique(me.stores.map((s) => s?.id))
  )
    invalid();
  if (me.current_role_id === null) {
    if (
      me.grant_id !== null ||
      me.permissions.length ||
      me.stores.length ||
      me.tenant_scope ||
      me.region_ids.length
    )
      invalid();
  } else if (!validId(me.grant_id) || !me.roles.some((r) => r.id === me.current_role_id)) invalid();
  const stores = me.stores.map((s) => {
    if (
      !s ||
      !exact(
        s,
        'id region_id name store_code status lifecycle_stage subscription_scenes' +
          (typeof s.loss_frequency_alert === 'boolean' ? ' loss_frequency_alert' : ''),
      ) ||
      !validId(s.id) ||
      !validId(s.region_id) ||
      !text(s.name) ||
      !text(s.store_code) ||
      s.status !== 'ACTIVE' ||
      !Object.prototype.hasOwnProperty.call(STORE_LIFECYCLE_LABEL, s.lifecycle_stage) ||
      !Array.isArray(s.subscription_scenes) ||
      !unique(s.subscription_scenes) ||
      !s.subscription_scenes.every((v) =>
        ['FOOD_SAFETY_DISPATCH', 'VERIFY_PENDING', 'OVERDUE_ALERT'].includes(v),
      )
    )
      invalid();
    return {
      storeId: s.id,
      storeName: s.name,
      storeCode: s.store_code,
      regionId: s.region_id,
      lifecycleStage: s.lifecycle_stage,
      subscriptionScenes: s.subscription_scenes,
      lossFrequencyAlert:
        me.permissions.includes('loss.alert.read') &&
        me.permissions.includes('memo.managed.read') &&
        s.loss_frequency_alert === true,
    };
  });
  return {
    userId: me.account_id,
    tenantId: me.tenant_id,
    membershipId: me.membership_id,
    name: me.display_name,
    clientId: me.client_id,
    sessionRef: me.session_ref,
    contextVersion: me.context_version,
    access: me.access,
    roles: me.roles,
    currentRoleId: me.current_role_id,
    grantId: me.grant_id,
    permissions: me.permissions,
    tenantScope: me.tenant_scope,
    regionIds: me.region_ids,
    stores,
  };
}

export async function fetchProfile(token: string) {
  try {
    return mapProfile(
      await send<MeResponse>({
        url: '/me',
        header: { Authorization: 'Bearer ' + token },
        silentError: true,
      }),
    );
  } catch (error) {
    if (error instanceof RequestError && error.statusCode === 403 && !error.details)
      error.message = '无产品访问资格，请联系管理员';
    throw error;
  }
}

export interface Context {
  sessionRef: string;
  contextVersion: string;
}
export function contextHeaders(context: Context) {
  return { 'X-Session-Ref': context.sessionRef, 'X-Context-Version': context.contextVersion };
}
export async function chooseRole(token: string, context: Context, roleId: string) {
  return mapProfile(
    await send<MeResponse>({
      url: '/me/role',
      method: 'PUT',
      data: { role_id: roleId },
      silentError: true,
      header: { Authorization: 'Bearer ' + token, ...contextHeaders(context) },
    }),
  );
}
export async function closeContext(token: string, context: Context) {
  const data = await send<{ closed: boolean }>({
    url: '/me/close-context',
    method: 'POST',
    silentError: true,
    header: { Authorization: 'Bearer ' + token, ...contextHeaders(context) },
  });
  if (!exact(data, 'closed') || data.closed !== true) throw new Error('尚未确认原企业会话关闭');
}
