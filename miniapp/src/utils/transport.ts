import { appConfig } from '@/config';
import { ApiResponse, ErrorCode, RequestError } from '@/types/api';

export interface RequestOptions {
  url: string;
  service?: 'business' | 'iam' | 'platform';
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  data?: Record<string, unknown> | unknown;
  header?: Record<string, string>;
  timeout?: number;
  silentError?: boolean;
}

const retryAt = new Map<string, number>();
const iamErrors = new Map<string, string>([
  ['REAUTH_REQUIRED', '您的门店或角色权限已变更，请重新登录'],
  ['INVALID_CREDENTIALS', '登录凭证已失效，请重新登录'],
  ['INVALID_TOKEN', '登录凭证无效，请重新登录'],
  ['TOKEN_EXPIRED', '登录凭证已到期，请重新操作'],
  ['INVALID_REQUEST', '请检查登录配置或联系管理员'],
  ['NO_AVAILABLE_TENANT', '暂无可用企业，请联系管理员邀请'],
  ['PRODUCT_NOT_SUBSCRIBED', '当前企业订阅不可用，请联系管理员'],
  ['ACCESS_DENIED', '当前无法访问，请联系企业管理员确认邀请'],
  ['IDENTITY_CONFLICT', '微信或手机号已绑定其他身份，请联系管理员'],
  ['RESOURCE_CONFLICT', '信息已变化，请刷新后确认'],
  ['RATE_LIMITED', '请求过于频繁，请稍后重试'],
  ['AUTH_STATE_UNAVAILABLE', '授权状态暂不可用，请稍后重试'],
  ['LOCAL_USER_NOT_AUTHORIZED', '请联系管理员分配门店权限'],
  ['INVALID_WECHAT_REQUEST', '微信登录参数错误，请重新登录'],
  ['INVALID_WECHAT_CODE', '微信登录凭证已失效，请重试'],
  ['INVALID_WECHAT_PHONE_CODE', '手机号授权已失效，请重新授权'],
  ['INVALID_BINDING_TOKEN', '绑定凭证已失效，请重新登录'],
  ['INVALID_SESSION', '登录会话已失效，请重新登录'],
  ['WECHAT_ACCESS_DENIED', '账号不存在或无访问权限，请联系管理员添加账号'],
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

export function send<T = unknown>(options: RequestOptions): Promise<T> {
  const {
    url,
    method = 'GET',
    data,
    header = {},
    timeout = appConfig.requestTimeout,
    silentError = false,
  } = options;

  const isIam = options.service === 'iam';
  const platform = options.service === 'platform';
  if (platform && (!appConfig.platformV2 || !appConfig.platformUrl.endsWith('/api/v2')))
    throw new Error('请配置独立联调入口');
  const baseUrl = platform
    ? appConfig.platformUrl
    : isIam
      ? appConfig.iamBaseUrl
      : appConfig.apiBaseUrl;
  const fullUrl = /^https?:\/\//.test(url) ? url : `${baseUrl}/${url.replace(/^\/+/, '')}`;

  const requestId = generateRequestId();
  const remaining = (retryAt.get(fullUrl) ?? 0) - Date.now();
  if (remaining > 0)
    return Promise.reject(
      new RequestError({
        message: '请在' + Math.ceil(remaining / 1000) + '秒后重试',
        code: 'RATE_LIMITED',
        statusCode: 429,
        requestId,
      }),
    );
  retryAt.delete(fullUrl);
  const headers: Record<string, string> = {
    ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
    'x-request-id': requestId,
    ...header,
  };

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
          | (Partial<Omit<ApiResponse<T>, 'code'>> & {
              code?: number | string;
              request_id?: string;
              binding_ticket?: string;
              expires_in?: number;
            })
          | undefined;
        const code = body?.code;
        if (isIam && url === '/auth/logout' && statusCode === 204) {
          resolve(undefined as T);
          return;
        }
        if (
          isIam &&
          url !== '/auth/logout' &&
          statusCode === 200 &&
          body &&
          typeof body === 'object' &&
          code === undefined
        ) {
          resolve(body as T);
          return;
        }
        if (
          platform &&
          statusCode === 200 &&
          body &&
          typeof body === 'object' &&
          code === undefined
        ) {
          const echoed = Object.fromEntries(
            Object.entries(res.header ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
          );
          const context = body as { session_ref?: string; context_version?: string };
          const ref = header['X-Session-Ref'] ?? context.session_ref;
          const version =
            url === '/me/context' || url === '/me'
              ? context.context_version
              : header['X-Context-Version'];
          if (
            !ref ||
            !version ||
            echoed['x-session-ref'] !== ref ||
            echoed['x-context-version'] !== version
          ) {
            reject(new Error('本人视角已变化，请重新核对'));
            return;
          }
          resolve(body as T);
          return;
        }
        if (
          !platform &&
          !isIam &&
          statusCode >= 200 &&
          statusCode < 300 &&
          code === ErrorCode.SUCCESS
        ) {
          if (header['X-Session-Ref']) {
            const echoed = Object.fromEntries(
              Object.entries(res.header ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
            );
            const version =
              url === '/me/role'
                ? (body?.data as { context_version?: string })?.context_version
                : header['X-Context-Version'];
            if (
              !version ||
              echoed['x-session-ref'] !== header['X-Session-Ref'] ||
              echoed['x-context-version'] !== version
            ) {
              reject(new Error('请求上下文不匹配，请刷新后重新确认'));
              return;
            }
          }
          resolve(body?.data as T);
          return;
        }

        const unauthorized = statusCode === 401 || code === ErrorCode.UNAUTHORIZED;
        const reason = platform || isIam ? code : (body?.details as { reason?: string })?.reason;
        const iamMessage = typeof reason === 'string' ? iamErrors.get(reason) : undefined;
        const retry = Number(res.header?.['Retry-After'] ?? res.header?.['retry-after']);
        if ([429, 503].includes(statusCode) && Number.isSafeInteger(retry) && retry > 0)
          retryAt.set(fullUrl, Date.now() + retry * 1000);
        const binding =
          isIam &&
          url === '/auth/wechat/login' &&
          statusCode === 409 &&
          code === 'UNBOUND_EXTERNAL_IDENTITY';
        const err = new RequestError({
          message:
            iamMessage ||
            (isIam
              ? unauthorized
                ? '登录已失效，请重新登录'
                : '登录服务暂不可用，请稍后重试'
              : body?.message) ||
            (unauthorized ? '登录状态已失效，请重新登录' : `请求失败 (${statusCode})`),
          code: code ?? (unauthorized ? ErrorCode.UNAUTHORIZED : ErrorCode.INTERNAL_ERROR),
          statusCode: unauthorized ? 401 : statusCode,
          requestId: (platform || isIam ? body?.request_id : body?.requestId) || requestId,
          details: binding
            ? { binding_ticket: body?.binding_ticket, expires_in: body?.expires_in }
            : platform || isIam
              ? { reason }
              : body?.details,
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
