import { http } from '@/utils/request';

interface Tenant {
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

function validText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

async function exchange(url: string, data: Record<string, string>): Promise<LoginStep> {
  const result = await http.post<LoginStep>(url, data, {
    service: 'iam',
    skipAuth: true,
    silentError: true,
  });

  if (result?.status === 'SUCCESS') {
    if (
      !validText(result.access_token) ||
      !validText(result.refresh_token) ||
      result.token_type !== 'Bearer' ||
      !Number.isSafeInteger(result.expires_in) ||
      result.expires_in <= 0 ||
      typeof result.scope !== 'string'
    ) {
      throw new Error('登录凭证不完整，请重新登录');
    }
    return result;
  }
  if (!result || 'access_token' in result || 'refresh_token' in result) {
    throw new Error('登录响应异常，请重新登录');
  }
  if (result.status === 'BINDING_REQUIRED') return result;
  if (result.status === 'TENANT_SELECTION_REQUIRED') {
    if (
      !Array.isArray(result.tenants) ||
      !result.tenants.length ||
      !result.tenants.every((t) => validText(t?.tenant_id) && validText(t.tenant_name))
    ) {
      throw new Error('企业列表异常，请重新登录');
    }
    return result;
  }
  throw new Error('登录状态异常，请重新登录');
}

async function getWechatCode(): Promise<string> {
  const { code } = await uni.login({ provider: 'weixin' });
  if (!validText(code)) throw new Error('微信登录失败，请重试');
  return code;
}

export async function loginWithWechat(tenantId?: string): Promise<LoginStep> {
  const code = await getWechatCode();
  return exchange('/auth/wechat/login', tenantId ? { code, tenant_id: tenantId } : { code });
}

export async function bindPhone(phoneCode: string): Promise<LoginStep> {
  if (!validText(phoneCode)) throw new Error('获取手机号失败，请重新授权');
  const code = await getWechatCode();
  return exchange('/auth/wechat/bind', { code, phone_code: phoneCode });
}
