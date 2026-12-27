import {
  ROLE_LABEL,
  STORE_LIFECYCLE_LABEL,
  type StoreLifecycleStage,
  type UserProfile,
  type UserRole,
} from '@/types/domain';
import { send } from '@/utils/transport';
import { RequestError } from '@/types/api';
import { validId } from './auth';

interface MeResponse {
  session_ref: string;
  client_id: string;
  user_id: string;
  tenant_id: string;
  roles: {
    user_id: string;
    store_id: string;
    role_code: UserRole;
    status: string;
    user_name_snapshot: string;
  }[];
  stores: {
    id: string;
    name: string;
    store_code: string;
    loss_frequency_alert?: boolean;
    lifecycle_stage: StoreLifecycleStage;
    status: string;
  }[];
  supervised_store_ids: string[];
}

function invalid(): never {
  throw new Error('门店权限信息异常，请重新登录');
}

function mapProfile(me: MeResponse): UserProfile {
  if (
    !validId(me?.user_id) ||
    !validId(me.tenant_id) ||
    !Array.isArray(me.roles) ||
    !Array.isArray(me.stores) ||
    !Array.isArray(me.supervised_store_ids)
  )
    invalid();
  if (!/^[a-f0-9]{64}$/.test(me.session_ref) || !me.client_id) invalid();
  const direct = new Map<string, Set<UserRole>>();
  let supervisor = false;
  for (const role of me.roles) {
    if (
      role?.status !== 'ACTIVE' ||
      role.user_id !== me.user_id ||
      !validId(role.store_id) ||
      !Object.prototype.hasOwnProperty.call(ROLE_LABEL, role.role_code) ||
      typeof role.user_name_snapshot !== 'string' ||
      !role.user_name_snapshot.trim()
    )
      invalid();
    if (role.role_code === 'SUPERVISOR') {
      supervisor = true;
      continue;
    }
    const roles = direct.get(role.store_id) ?? new Set<UserRole>();
    roles.add(role.role_code);
    direct.set(role.store_id, roles);
  }
  const scope = new Set(me.supervised_store_ids);
  const ids = new Set(me.stores.map((store) => store?.id));
  if (
    scope.size !== me.supervised_store_ids.length ||
    ids.size !== me.stores.length ||
    (scope.size && !supervisor) ||
    [...scope, ...direct.keys()].some((id) => !ids.has(id))
  )
    invalid();

  const stores = me.stores.map((store) => {
    if (
      store?.status !== 'ACTIVE' ||
      !validId(store.id) ||
      typeof store.name !== 'string' ||
      !store.name.trim() ||
      typeof store.store_code !== 'string' ||
      !store.store_code.trim() ||
      !Object.prototype.hasOwnProperty.call(STORE_LIFECYCLE_LABEL, store.lifecycle_stage)
    )
      invalid();
    const roles = [...(direct.get(store.id) ?? [])];
    if (scope.has(store.id)) roles.push('SUPERVISOR');
    if (!roles.length) invalid();
    return {
      storeId: store.id,
      storeName: store.name,
      storeCode: store.store_code,
      lifecycleStage: store.lifecycle_stage,
      ...(scope.has(store.id) && store.loss_frequency_alert === true
        ? { lossFrequencyAlert: true }
        : {}),
      roles,
    };
  });
  return {
    userId: me.user_id,
    tenantId: me.tenant_id,
    sessionRef: me.session_ref,
    clientId: me.client_id,
    name: me.roles[0]?.user_name_snapshot ?? '个人账号',
    supervisedStoreIds: [...scope],
    stores,
  };
}

export async function fetchProfile(token: string): Promise<UserProfile> {
  try {
    return mapProfile(
      await send<MeResponse>({
        url: '/me',
        header: { Authorization: 'Bearer ' + token },
        silentError: true,
      }),
    );
  } catch (error) {
    if (error instanceof RequestError && error.statusCode === 403 && !error.details) {
      error.message = '无可用门店权限，请联系管理员添加账号';
    }
    throw error;
  }
}
