import { appConfig } from '@/config';
import { send } from '@/utils/transport';

export interface Tenant {
  tenant_id: string;
  tenant_name: string;
}

export interface WechatSession {
  access_token: string;
  refresh_token: string;
  token_type: 'Bearer';
  expires_in: number;
  scope: string;
}

export type LoginStep =
  | { status: 'BINDING_REQUIRED' }
  | { status: 'TENANT_SELECTION_REQUIRED'; tenants: Tenant[] }
  | ({ status: 'SUCCESS' } & WechatSession);

export function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
}

function validText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validTokens(value: WechatSession): boolean {
  return (
    validText(value?.access_token) &&
    validText(value.refresh_token) &&
    /^[A-Za-z0-9_-]{43}$/.test(value.refresh_token) &&
    value.token_type === 'Bearer' &&
    Number.isSafeInteger(value.expires_in) &&
    value.expires_in > 0 &&
    typeof value.scope === 'string'
  );
}

function parseStep(result: LoginStep, allowBinding: boolean): LoginStep {
  if (result?.status === 'SUCCESS' && validTokens(result) && Object.keys(result).length === 6) {
    return result;
  }
  if (allowBinding && result?.status === 'BINDING_REQUIRED' && Object.keys(result).length === 1) {
    return result;
  }
  if (
    result?.status === 'TENANT_SELECTION_REQUIRED' &&
    Object.keys(result).length === 2 &&
    Array.isArray(result.tenants) &&
    result.tenants.length &&
    result.tenants.every(
      (t) => validId(t?.tenant_id) && validText(t.tenant_name) && Object.keys(t).length === 2,
    )
  ) {
    return result;
  }
  throw new Error('登录响应异常，请重新登录');
}

async function getWechatCode(): Promise<string> {
  const { code } = await uni.login({ provider: 'weixin' });
  if (!validText(code)) throw new Error('微信登录失败，请重试');
  return code;
}

function iamPost<T>(url: string, data: Record<string, string>) {
  return send<T>({ url, method: 'POST', data, service: 'iam', silentError: true });
}

export async function loginWithWechat(tenantId?: string): Promise<LoginStep> {
  const code = await getWechatCode();
  return parseStep(
    await iamPost('/auth/wechat/login', tenantId ? { code, tenant_id: tenantId } : { code }),
    true,
  );
}

export async function bindPhone(phoneCode: string): Promise<LoginStep> {
  if (!validText(phoneCode)) throw new Error('获取手机号失败，请重新授权');
  const code = await getWechatCode();
  if (code === phoneCode) throw new Error('微信凭证异常，请重新授权');
  return parseStep(await iamPost('/auth/wechat/bind', { code, phone_code: phoneCode }), false);
}

export async function loginWithTestPhone(phone: string, tenantId?: string): Promise<LoginStep> {
  if (!appConfig.testPhoneEnabled || !/^1\d{10}$/.test(phone))
    throw new Error('请输入有效的测试手机号');
  const result = await send<LoginStep>({
    url: '/auth/test-phone',
    method: 'POST',
    silentError: true,
    data: tenantId ? { phone, tenant_id: tenantId } : { phone },
  });
  return parseStep(result, false);
}

export async function refreshSession(refreshToken: string): Promise<WechatSession> {
  const pair = await iamPost<WechatSession>('/auth/refresh', { refresh_token: refreshToken });
  if (!validTokens(pair) || Object.keys(pair).length !== 5)
    throw new Error('刷新凭证异常，请重新登录');
  return pair;
}
