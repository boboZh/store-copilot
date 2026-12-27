import { appConfig } from '@/config';
import { send } from '@/utils/transport';
import { RequestError } from '@/types/api';

export interface Tenant {
  tenant_id: string;
  tenant_name: string;
}
export interface WechatSession {
  access_token: string;
  refresh_token: string;
  token_type: 'Bearer';
  expires_in: number;
  tenant_id: string;
  tenant_fallback: boolean;
  scope?: string;
}

// Page states are local. The public IAM endpoints return a plain token pair.
export type LoginStep =
  | { status: 'BINDING_REQUIRED' }
  | { status: 'TENANT_SELECTION_REQUIRED'; tenants: Tenant[] }
  | ({ status: 'SUCCESS' } & WechatSession);

export function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
}
function validText(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim();
}
export function validTokens(value: WechatSession): boolean {
  return (
    validText(value?.access_token) &&
    validText(value.refresh_token) &&
    value.token_type === 'Bearer' &&
    Number.isSafeInteger(value.expires_in) &&
    value.expires_in > 0 &&
    validId(value.tenant_id) &&
    typeof value.tenant_fallback === 'boolean' &&
    (value.scope === undefined || validText(value.scope))
  );
}
function parsePair(value: WechatSession) {
  if (!validTokens(value) || 'status' in value || 'openid' in value)
    throw new Error('登录响应异常，请重新登录');
  const { access_token, refresh_token, token_type, expires_in, tenant_id, tenant_fallback, scope } =
    value;
  return {
    access_token,
    refresh_token,
    token_type,
    expires_in,
    tenant_id,
    tenant_fallback,
    ...(scope ? { scope } : {}),
  };
}
function client() {
  if (!/^cli_[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}$/.test(appConfig.clientId))
    throw new Error('微信登录客户端未配置，请联系管理员');
  return appConfig.clientId;
}
function iamPost(url: string, data: Record<string, string>, token?: string) {
  return send<WechatSession>({
    url,
    method: 'POST',
    data,
    service: 'iam',
    silentError: true,
    header: token ? { Authorization: 'Bearer ' + token } : {},
  });
}

let binding: { ticket: string; until: number; client: string } | undefined;
let attempt = 0;
export function cancelBinding() {
  binding = undefined;
  attempt++;
}

export async function loginWithWechat(): Promise<LoginStep> {
  cancelBinding();
  const current = attempt;
  const client_id = client();
  const { code } = await uni.login({ provider: 'weixin' });
  if (!validText(code)) throw new Error('微信登录失败，请重试');
  const until = Date.now() + 300000;
  try {
    const pair = parsePair(await iamPost('/auth/wechat/login', { code, client_id }));
    return { status: 'SUCCESS', ...pair };
  } catch (error) {
    if (
      current !== attempt ||
      !(error instanceof RequestError) ||
      error.statusCode !== 409 ||
      error.code !== 'UNBOUND_EXTERNAL_IDENTITY'
    )
      throw error;
    const details = error.details as { binding_ticket?: string; expires_in?: number };
    if (!validText(details?.binding_ticket) || details.expires_in !== 300 || until <= Date.now())
      throw new Error('绑定凭证异常，请重新登录');
    binding = { ticket: details.binding_ticket, until, client: client_id };
    return { status: 'BINDING_REQUIRED' };
  }
}
export async function bindPhone(phone_code: string): Promise<LoginStep> {
  const pending = binding;
  cancelBinding();
  if (!validText(phone_code)) throw new Error('获取手机号失败，请重新授权');
  if (!pending || pending.client !== client() || Date.now() >= pending.until)
    throw new Error('绑定已过期，请重新登录');
  const pair = parsePair(
    await iamPost('/auth/wechat/bind', { binding_ticket: pending.ticket, phone_code }),
  );
  return { status: 'SUCCESS', ...pair };
}

function validTenant(t: Tenant) {
  return validId(t?.tenant_id) && validText(t.tenant_name);
}
export async function loginWithTestPhone(phone: string, tenantId?: string): Promise<LoginStep> {
  if (!appConfig.testPhoneEnabled || !/^1\d{10}$/.test(phone))
    throw new Error('请输入有效的测试手机号');
  cancelBinding();
  const result = await send<LoginStep>({
    url: '/auth/test-phone',
    method: 'POST',
    silentError: true,
    data: tenantId ? { phone, tenant_id: tenantId } : { phone },
  });
  if (
    result?.status === 'TENANT_SELECTION_REQUIRED' &&
    Array.isArray(result.tenants) &&
    result.tenants.length &&
    result.tenants.every(validTenant)
  )
    return result;
  if (result?.status === 'SUCCESS' && validTokens(result)) return result;
  throw new Error('测试登录响应异常');
}

export async function refreshSession(refresh_token: string) {
  return parsePair(await iamPost('/auth/refresh', { client_id: client(), refresh_token }));
}
export async function fetchTenants(token: string, userId: string, tenantId: string) {
  const me = await send<{ account_id: string; tenant_id: string; tenants: Tenant[] }>({
    url: '/iam/me',
    service: 'iam',
    silentError: true,
    header: { Authorization: 'Bearer ' + token },
  });
  if (
    !me ||
    me.account_id !== userId ||
    me.tenant_id !== tenantId ||
    !Array.isArray(me.tenants) ||
    !me.tenants.every(validTenant) ||
    new Set(me.tenants.map((t) => t.tenant_id)).size !== me.tenants.length
  )
    throw new Error('企业身份不匹配，请重新登录');
  return me.tenants;
}
export async function switchTenant(token: string, target_tenant_id: string): Promise<LoginStep> {
  const value = await iamPost('/auth/switch-tenant', { target_tenant_id }, token);
  const pair = parsePair(value);
  if (pair.tenant_id !== target_tenant_id || pair.tenant_fallback)
    throw new Error('切换结果异常，请重新同步企业');
  return { status: 'SUCCESS', ...pair };
}
export function logoutIam(token: string) {
  return send<void>({
    url: '/auth/logout',
    method: 'POST',
    service: 'iam',
    silentError: true,
    header: { Authorization: 'Bearer ' + token },
  });
}
