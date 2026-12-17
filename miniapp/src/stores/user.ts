import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type { StoreBinding, UserProfile } from '@/types/domain';
import { STORAGE_KEYS, storage } from '@/utils/storage';

export const useUserStore = defineStore('user', () => {
  const token = ref<string>('');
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
    tenantId.value = storage.get<string>(STORAGE_KEYS.TENANT_ID) ?? '';
    profile.value = storage.get<UserProfile>(STORAGE_KEYS.USER_PROFILE);
    currentStoreId.value = storage.get<string>(STORAGE_KEYS.CURRENT_STORE_ID) ?? '';
  }

  function setSession(nextToken: string, nextProfile: UserProfile): void {
    token.value = nextToken;
    tenantId.value = nextProfile.tenantId;
    profile.value = nextProfile;

    storage.set(STORAGE_KEYS.ACCESS_TOKEN, nextToken);
    storage.set(STORAGE_KEYS.TENANT_ID, nextProfile.tenantId);
    storage.set(STORAGE_KEYS.USER_PROFILE, nextProfile);

    if (!currentStoreId.value && nextProfile.stores.length > 0) {
      setCurrentStore(nextProfile.stores[0].storeId);
    }
  }

  function setCurrentStore(storeId: string): void {
    currentStoreId.value = storeId;
    storage.set(STORAGE_KEYS.CURRENT_STORE_ID, storeId);
  }

  function clearSession(): void {
    token.value = '';
    tenantId.value = '';
    profile.value = null;
    currentStoreId.value = '';
    storage.remove(STORAGE_KEYS.ACCESS_TOKEN);
    storage.remove(STORAGE_KEYS.TENANT_ID);
    storage.remove(STORAGE_KEYS.USER_PROFILE);
    storage.remove(STORAGE_KEYS.CURRENT_STORE_ID);
  }

  return {
    token,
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
