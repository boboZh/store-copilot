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
  const token = await user.accessToken();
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
    if (error instanceof RequestError && error.statusCode === 401 && user.token === token) {
      user.expire();
    } else if (!options.silentError && error instanceof Error) {
      uni.showToast({ title: error.message, icon: 'none' });
    }
    throw error;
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
