import { pinia, useUserStore } from '@/stores';
import { contextHeaders } from '@/api/profile';
import { RequestError } from '@/types/api';
import { send, type RequestOptions as TransportOptions } from './transport';

export interface RequestOptions extends TransportOptions {
  skipAuth?: boolean;
  viewEpoch?: number;
}

// 普通请求与文件代理共用失效规则。明确撤销针对发起凭据，即使页面已经切换。
export function handleBusinessFailure(
  error: unknown,
  sent: { scope: string; token: string; generation: number; epoch: number },
) {
  const user = useUserStore(pinia);
  user.checkScope(sent.scope);
  if (sent.generation !== user.credentialGeneration || sent.token !== user.token)
    throw new Error('登录凭证已变更');
  if (!(error instanceof RequestError)) return user.checkView(sent.epoch);
  const reason = (error.details as { reason?: string })?.reason ?? '';
  if (error.statusCode === 401 && !user.isExpired(error)) {
    user.expire();
    throw error;
  }
  if (error.statusCode === 403 && reason === 'ACCESS_DENIED' && user.profile?.platform)
    return user.checkView(sent.epoch);
  if (
    error.statusCode === 403 &&
    ['PRODUCT_NOT_SUBSCRIBED', 'LOCAL_USER_NOT_AUTHORIZED', 'ACCESS_DENIED'].includes(reason)
  )
    return user.clearStoreView();
  user.checkView(sent.epoch);
  if (error.statusCode === 409 && ['ROLE_CONTEXT_CHANGED', 'SESSION_CHANGED'].includes(reason))
    user.clearStoreView();
  else if ([429, 503].includes(error.statusCode)) user.pause();
}

export async function request<T = unknown>(options: RequestOptions): Promise<T> {
  if (options.skipAuth || options.service === 'iam') return send<T>(options);

  const user = useUserStore(pinia);
  if (!user.isLoggedIn) throw new Error('请先登录并核对门店权限');
  const scope = user.draftScope;
  const profile = user.profile;
  if (!profile || profile.access === 'NONE') throw new Error('暂无产品访问资格');
  const epoch = options.viewEpoch ?? user.viewEpoch;
  user.checkView(epoch);
  const headers = contextHeaders(profile);
  for (const [key, value] of Object.entries(options.header ?? {})) {
    const lower = key.toLowerCase();
    if (
      (lower === 'x-session-ref' && value !== profile.sessionRef) ||
      (lower === 'x-context-version' && value !== profile.contextVersion)
    )
      throw new Error('视角已变更，请重新核对');
  }
  let token = await user.accessToken();
  for (let attempt = 0; ; attempt++) {
    user.checkScope(scope);
    user.checkView(epoch);
    const generation = user.credentialGeneration;
    try {
      const data = await send<T>({
        ...options,
        header: { ...options.header, ...headers, Authorization: 'Bearer ' + token },
        silentError: true,
      });
      user.checkScope(scope);
      user.checkView(epoch);
      if (user.credentialGeneration !== generation || user.token !== token)
        throw new Error('登录凭证已变更');
      return data;
    } catch (error) {
      // Optional subscription failures must not pause the submission or its uploads.
      if (
        (options.url === '/me/wechat-subscriptions/prepare' ||
          options.url === '/me/wechat-subscriptions/result') &&
        error instanceof RequestError &&
        [429, 503].includes(error.statusCode)
      )
        throw error;
      handleBusinessFailure(error, { scope, token, generation, epoch });
      if (error instanceof RequestError && error.statusCode === 401) {
        if (user.isExpired(error)) {
          if (!attempt && (!options.method || options.method === 'GET')) {
            token = await user.accessToken(token);
            continue;
          }
          if (options.method && options.method !== 'GET')
            error.message = '凭证到期，未自动重发，请核对结果后再操作';
        }
      }
      if (!options.silentError && error instanceof Error)
        uni.showToast({ title: error.message, icon: 'none' });
      throw error;
    }
  }
}

export const http = {
  get<T = unknown>(url: string, data?: Record<string, unknown>, extra?: Partial<RequestOptions>) {
    return request<T>({ url, method: 'GET', data, ...extra });
  },
  post<T = unknown>(url: string, data?: unknown, extra?: Partial<RequestOptions>) {
    return request<T>({ url, method: 'POST', data, ...extra });
  },
  put<T = unknown>(url: string, data?: unknown, extra?: Partial<RequestOptions>) {
    return request<T>({ url, method: 'PUT', data, ...extra });
  },
  delete<T = unknown>(url: string, data?: unknown, extra?: Partial<RequestOptions>) {
    return request<T>({ url, method: 'DELETE', data, ...extra });
  },
};
