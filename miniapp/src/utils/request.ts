import { appConfig } from '@/config';
import { ApiResponse, ErrorCode, RequestError } from '@/types/api';
import { STORAGE_KEYS, storage } from './storage';

export interface RequestOptions {
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  data?: Record<string, unknown> | unknown;
  header?: Record<string, string>;
  timeout?: number;
  silentError?: boolean;
  skipAuth?: boolean;
}

function generateRequestId(): string {
  const randomPart = Math.random().toString(36).slice(2, 10);
  return `mp-${Date.now().toString(36)}-${randomPart}`;
}

function handleUnauthorized(): void {
  storage.remove(STORAGE_KEYS.ACCESS_TOKEN);
  const pages = getCurrentPages();
  const currentRoute = pages[pages.length - 1]?.route ?? '';
  if (currentRoute !== 'pages/login/index') {
    uni.reLaunch({ url: '/pages/login/index' });
  }
}

export function request<T = unknown>(options: RequestOptions): Promise<T> {
  const {
    url,
    method = 'GET',
    data,
    header = {},
    timeout = appConfig.requestTimeout,
    silentError = false,
    skipAuth = false,
  } = options;

  const fullUrl = /^https?:\/\//.test(url)
    ? url
    : `${appConfig.apiBaseUrl}/${url.replace(/^\/+/, '')}`;

  const requestId = generateRequestId();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-request-id': requestId,
    ...header,
  };

  if (!skipAuth) {
    const token = storage.get<string>(STORAGE_KEYS.ACCESS_TOKEN);
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
  }

  const tenantId = storage.get<string>(STORAGE_KEYS.TENANT_ID);
  if (tenantId) {
    headers['x-tenant-id'] = tenantId;
  }

  return new Promise<T>((resolve, reject) => {
    uni.request({
      url: fullUrl,
      method,
      data: data as string | Record<string, unknown> | ArrayBuffer | undefined,
      header: headers,
      timeout,
      success: (res) => {
        const statusCode = res.statusCode ?? 0;
        const body = res.data as Partial<ApiResponse<T>> | undefined;

        if (statusCode === 401 || body?.code === ErrorCode.UNAUTHORIZED) {
          handleUnauthorized();
          const err = new RequestError({
            message: body?.message || '登录状态已失效，请重新登录',
            code: body?.code ?? ErrorCode.UNAUTHORIZED,
            statusCode: 401,
            requestId: body?.requestId || requestId,
          });
          if (!silentError) {
            uni.showToast({ title: err.message, icon: 'none' });
          }
          reject(err);
          return;
        }

        if (
          statusCode >= 200 &&
          statusCode < 300 &&
          body &&
          typeof body.code === 'number' &&
          body.code === ErrorCode.SUCCESS
        ) {
          resolve(body.data as T);
          return;
        }

        const err = new RequestError({
          message: body?.message || `请求失败 (${statusCode})`,
          code: typeof body?.code === 'number' ? body.code : ErrorCode.INTERNAL_ERROR,
          statusCode,
          requestId: body?.requestId || requestId,
          details: body?.details,
        });

        if (!silentError) {
          uni.showToast({ title: err.message, icon: 'none' });
        }
        reject(err);
      },
      fail: (failErr) => {
        const err = new RequestError({
          message: failErr.errMsg?.includes('timeout')
            ? '网络请求超时，请稍后重试'
            : '网络连接异常，请检查网络后重试',
          code: ErrorCode.INTERNAL_ERROR,
          statusCode: 0,
          requestId,
        });

        if (!silentError) {
          uni.showToast({ title: err.message, icon: 'none' });
        }
        reject(err);
      },
    });
  });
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
