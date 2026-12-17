import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type { WechatSession } from '@/api/auth';
import type { StoreBinding, UserProfile } from '@/types/domain';
import { STORAGE_KEYS, storage } from '@/utils/storage';

export const useUserStore = defineStore('user', () => {
  const token = ref<string>('');
  const draftScope = ref('');
  const refreshToken = ref('');
  const expiresAt = ref(0);
  const tenantId = ref<string>('');
  const profile = ref<UserProfile | null>(null);
  const currentStoreId = ref<string>('');

  const isLoggedIn = computed(() => Boolean(token.value));
  const isSupervisor = computed(() => Boolean(profile.value?.roles.includes('SUPERVISOR')));
  const isManager = computed(() => Boolean(profile.value?.roles.includes('MANAGER')));
  const stores = computed<StoreBinding[]>(() => profile.value?.stores ?? []);

  const currentStore = computed<StoreBinding | null>(() => {
    if (stores.value.length === 0) return null;
    return stores.value.find((item) => item.storeId === currentStoreId.value) ?? stores.value[0];
  });

  function hydrate(): void {
    token.value = storage.get<string>(STORAGE_KEYS.ACCESS_TOKEN) ?? '';
    refreshToken.value = storage.get<string>(STORAGE_KEYS.REFRESH_TOKEN) ?? '';
    expiresAt.value = storage.get<number>(STORAGE_KEYS.EXPIRES_AT) ?? 0;
    if (!token.value || !refreshToken.value || expiresAt.value <= Date.now()) {
      clearSession();
      return;
    }
    draftScope.value = storage.get<string>(STORAGE_KEYS.DRAFT_SCOPE) ?? '';
    tenantId.value = storage.get<string>(STORAGE_KEYS.TENANT_ID) ?? '';
    profile.value = storage.get<UserProfile>(STORAGE_KEYS.USER_PROFILE);
    currentStoreId.value = storage.get<string>(STORAGE_KEYS.CURRENT_STORE_ID) ?? '';
  }

  function setSession(session: WechatSession, selectedTenantId = ''): void {
    clearSession();
    draftScope.value = `session-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    storage.set(STORAGE_KEYS.DRAFT_SCOPE, draftScope.value);
    token.value = session.access_token;
    refreshToken.value = session.refresh_token;
    expiresAt.value = Date.now() + session.expires_in * 1000;
    tenantId.value = selectedTenantId;
    storage.set(STORAGE_KEYS.ACCESS_TOKEN, token.value);
    storage.set(STORAGE_KEYS.REFRESH_TOKEN, refreshToken.value);
    storage.set(STORAGE_KEYS.EXPIRES_AT, expiresAt.value);
    if (selectedTenantId) storage.set(STORAGE_KEYS.TENANT_ID, selectedTenantId);
  }

  function setCurrentStore(storeId: string): void {
    currentStoreId.value = storeId;
    storage.set(STORAGE_KEYS.CURRENT_STORE_ID, storeId);
  }

  function clearSession(): void {
    draftScope.value = '';
    storage.remove(STORAGE_KEYS.DRAFT_SCOPE);
    token.value = '';
    refreshToken.value = '';
    expiresAt.value = 0;
    tenantId.value = '';
    profile.value = null;
    currentStoreId.value = '';
    storage.remove(STORAGE_KEYS.ACCESS_TOKEN);
    storage.remove(STORAGE_KEYS.REFRESH_TOKEN);
    storage.remove(STORAGE_KEYS.EXPIRES_AT);
    storage.remove(STORAGE_KEYS.TENANT_ID);
    storage.remove(STORAGE_KEYS.USER_PROFILE);
    storage.remove(STORAGE_KEYS.CURRENT_STORE_ID);
  }

  return {
    token,
    draftScope,
    refreshToken,
    expiresAt,
    tenantId,
    profile,
    currentStoreId,
    isLoggedIn,
    isSupervisor,
    isManager,
    stores,
    currentStore,
    hydrate,
    setSession,
    setCurrentStore,
    clearSession,
  };
});
