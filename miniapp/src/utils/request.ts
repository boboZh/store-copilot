import { pinia, useUserStore } from '@/stores';
import { appConfig } from '@/config';
import { ApiResponse, ErrorCode, RequestError } from '@/types/api';
import { STORAGE_KEYS, storage } from './storage';

export interface RequestOptions {
  url: string;
  service?: 'business' | 'iam';
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  data?: Record<string, unknown> | unknown;
  header?: Record<string, string>;
  timeout?: number;
  silentError?: boolean;
  skipAuth?: boolean;
}

const iamErrors = new Map<string, string>([
  ['INVALID_WECHAT_REQUEST', '微信登录参数错误，请重新登录'],
  ['INVALID_WECHAT_CODE', '微信登录凭证已失效，请重试'],
  ['INVALID_WECHAT_PHONE_CODE', '手机号授权已失效，请重新授权'],
  ['INVALID_BINDING_TOKEN', '绑定凭证已失效，请重新登录'],
  ['INVALID_SESSION', '登录会话已失效，请重新登录'],
  ['WECHAT_ACCESS_DENIED', '账号不存在或无访问权限，请联系企业管理员'],
  ['WECHAT_LOGIN_BLOCKED', '微信安全验证未通过，请稍后重试'],
  ['WECHAT_BINDING_CONFLICT', '微信或账号已绑定其他身份，请联系企业管理员'],
  ['WECHAT_RATE_LIMITED', '登录请求过于频繁，请稍后重试'],
  ['WECHAT_EXCHANGE_FAILED', '微信服务调用失败，请稍后重试'],
  ['WECHAT_NOT_CONFIGURED', '微信服务尚未配置，请联系管理员'],
  ['WECHAT_LOGIN_UNAVAILABLE', '登录服务暂不可用，请稍后重试'],
]);

function generateRequestId(): string {
  const randomPart = Math.random().toString(36).slice(2, 10);
  return `mp-${Date.now().toString(36)}-${randomPart}`;
}

function handleUnauthorized(): void {
  useUserStore(pinia).clearSession();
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

  const isIam = options.service === 'iam';
  const baseUrl = isIam ? appConfig.iamBaseUrl : appConfig.apiBaseUrl;
  const fullUrl = /^https?:\/\//.test(url) ? url : `${baseUrl}/${url.replace(/^\/+/, '')}`;

  const requestId = generateRequestId();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-request-id': requestId,
    ...header,
  };

  const token = skipAuth ? null : storage.get<string>(STORAGE_KEYS.ACCESS_TOKEN);
  if (token) headers.Authorization = `Bearer ${token}`;

  if (!isIam) {
    const tenantId = storage.get<string>(STORAGE_KEYS.TENANT_ID);
    if (tenantId) headers['x-tenant-id'] = tenantId;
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
        const body = res.data as
          (Partial<Omit<ApiResponse<T>, 'code'>> & { code?: number | string }) | undefined;
        const code = body?.code;
        if (isIam && statusCode === 200 && body && typeof body === 'object' && code === undefined) {
          resolve(body as T);
          return;
        }
        if (!isIam && statusCode >= 200 && statusCode < 300 && code === ErrorCode.SUCCESS) {
          resolve(body?.data as T);
          return;
        }

        const unauthorized = statusCode === 401 || code === ErrorCode.UNAUTHORIZED;
        // 忽略旧会话迟到的 401，避免清除刚登录的新会话。
        if (unauthorized && token && token === storage.get(STORAGE_KEYS.ACCESS_TOKEN)) {
          handleUnauthorized();
        }
        const iamMessage = isIam && typeof code === 'string' ? iamErrors.get(code) : undefined;
        const err = new RequestError({
          message:
            iamMessage ||
            body?.message ||
            (unauthorized ? '登录状态已失效，请重新登录' : `请求失败 (${statusCode})`),
          code: code ?? (unauthorized ? ErrorCode.UNAUTHORIZED : ErrorCode.INTERNAL_ERROR),
          statusCode: unauthorized ? 401 : statusCode,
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
