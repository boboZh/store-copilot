import { appConfig } from '@/config';

// 旧版逐键保存的令牌没有校验过 /me，升级时不能用它恢复用户视角。
const legacyKeys = [
  'sc_session_v2',
  'sc_draft_scope',
  'sc_refresh_token',
  'sc_expires_at',
  'sc_access_token',
  'sc_tenant_id',
  'sc_current_store_id',
  'sc_user_profile',
];
const sessionKey = appConfig.platformV2 ? 'sc_platform_v2_session' : 'sc_session_v3';

export function readSession<T>(): T | null {
  for (const key of legacyKeys) {
    try {
      uni.removeStorageSync(key);
    } catch {
      // 下次启动再清理这个旧键，继续处理其他键，始终只读取新版会话。
    }
  }
  return uni.getStorageSync(sessionKey) || null;
}

export function saveSession(value: unknown) {
  try {
    uni.setStorageSync(sessionKey, value);
  } catch {
    throw new Error('无法保存登录信息，请检查设备存储空间');
  }
}

export function removeSession() {
  try {
    uni.removeStorageSync(sessionKey);
  } catch {
    saveSession(null);
  }
}
