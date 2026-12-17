export const STORAGE_KEYS = {
  DRAFT_SCOPE: 'sc_draft_scope',
  REFRESH_TOKEN: 'sc_refresh_token',
  EXPIRES_AT: 'sc_expires_at',
  ACCESS_TOKEN: 'sc_access_token',
  TENANT_ID: 'sc_tenant_id',
  CURRENT_STORE_ID: 'sc_current_store_id',
  USER_PROFILE: 'sc_user_profile',
} as const;

export const storage = {
  get<T>(key: string): T | null {
    try {
      const value = uni.getStorageSync(key);
      if (value === '' || value === undefined || value === null) {
        return null;
      }
      return value as T;
    } catch {
      return null;
    }
  },

  set(key: string, value: unknown): void {
    try {
      uni.setStorageSync(key, value);
    } catch (error) {
      console.error(`[storage.set] failed for key=${key}`, error);
    }
  },

  remove(key: string): void {
    try {
      uni.removeStorageSync(key);
    } catch (error) {
      console.error(`[storage.remove] failed for key=${key}`, error);
    }
  },
};
