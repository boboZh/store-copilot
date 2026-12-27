import { pinia, useUserStore } from '@/stores';
import { RequestError } from '@/types/api';
import { send, type RequestOptions as TransportOptions } from './transport';

export interface RequestOptions extends TransportOptions {
  skipAuth?: boolean;
}

export async function request<T = unknown>(options: RequestOptions): Promise<T> {
  if (options.skipAuth || options.service === 'iam') return send<T>(options);

  const user = useUserStore(pinia);
  if (!user.isLoggedIn) throw new Error('请先登录并核对门店权限');
  const scope = user.draftScope;
  let token = await user.accessToken();
  for (let attempt = 0; ; attempt++) {
    user.checkScope(scope);
    try {
      const data = await send<T>({
        ...options,
        header: { ...options.header, Authorization: 'Bearer ' + token },
        silentError: true,
      });
      user.checkScope(scope);
      return data;
    } catch (error) {
      user.checkScope(scope);
      if (error instanceof RequestError && error.statusCode === 401) {
        if (user.isExpired(error)) {
          if (!attempt && (!options.method || options.method === 'GET')) {
            token = await user.accessToken(token);
            continue;
          }
          if (options.method && options.method !== 'GET')
            error.message = '凭证到期，未自动重发，请核对结果后再操作';
        } else if (user.token === token) user.expire();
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
