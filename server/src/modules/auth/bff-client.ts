import { RoleSessions, sessionRef, profileSchema } from './role-session';
import {
  BadGatewayException,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
  HttpException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCode } from '../../common/exceptions/error-code.enum';
import { unavailable, upstreamDetails } from '../../infra/base-platform/base-platform.client';
import { IamService, ExpiredAccessToken, unauthorized } from './iam.service';
import { iamId, iamVersion, readJson } from '../../infra/base-platform/wire';
export { ExpiredAccessToken };

const upstreamTimeoutMs = 5000;

// Only an explicit pre-issuance refusal can make the claimed RT reusable.
const unspent = new WeakSet<Error>();
export function refreshRefused(error: unknown) {
  return error instanceof Error && unspent.has(error);
}

const tokens = z
  .object({
    access_token: z.string().regex(/\S/),
    refresh_token: z.string().regex(/\S/),
    expires_in: z.number().int().positive().safe(),
    token_type: z.literal('Bearer'),
    tenant_id: iamId,
    membership_id: iamId,
    membership_version: iamVersion,
    tenant_fallback: z.boolean(),
    scope: z.literal('openid').optional(),
  })
  .strict();
const exchangeTokens = tokens.extend({
  scope: z.literal('openid').optional(),
  id_token: z.string().min(1),
});
const refreshTokens = exchangeTokens.extend({
  tenant_fallback: z.literal(false),
  id_token: z.string().min(1).optional(),
});
const switchTokens = tokens.extend({
  tenant_fallback: z.literal(false),
  id_token: z.never().optional(),
});

export type TokenPair = z.infer<typeof tokens> & {
  expiresAt: number;
  tenant_version: number;
  account_token_version: number;
  entitlement_version: number;
  authz_version?: number;
  sub: string;
  sid: string;
  client_id: string;
};

@Injectable()
export class BffClient {
  constructor(
    private readonly config: ConfigService,
    private readonly verifier: IamService,
    private readonly profiles: RoleSessions,
  ) {}

  get origin() {
    return this.config.getOrThrow<string>('BFF_ORIGIN');
  }

  get refreshTimeoutMs() {
    // The token request and a cold JWKS fetch run sequentially.
    return upstreamTimeoutMs + this.config.get<number>('IAM_TIMEOUT_MS', 3000);
  }

  get portalLogoutUrl() {
    const issuer = this.config.get<string>('IAM_ISSUER');
    return issuer ? issuer.replace(/\/+$/, '') + '/logout' : null;
  }

  private get iam() {
    return this.config.getOrThrow<string>('BASE_PLATFORM_URL');
  }

  private get callback() {
    return this.origin + '/' + this.config.getOrThrow<string>('app.apiPrefix') + '/bff/callback';
  }

  private get clientId() {
    return this.config.getOrThrow<string>('BFF_CLIENT_ID');
  }

  authorize(state: string, challenge: string, nonce: string, invitation?: string) {
    if (
      !this.clientId ||
      !this.config.get('BFF_CLIENT_SECRET') ||
      !this.config.get('IAM_JWKS_URL')
    ) {
      throw new ServiceUnavailableException('管理端单点登录尚未配置');
    }
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: this.clientId,
      redirect_uri: this.callback,
      scope: 'openid',
      nonce,
      ...(invitation ? { invitation_context: invitation } : {}),
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    return this.iam + '/oauth2/authorize?' + query;
  }

  exchange(code: string, verifier: string, nonce: string) {
    return this.issue(
      {
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: this.callback,
      },
      nonce,
    );
  }

  refresh(refresh_token: string) {
    return this.issue({ grant_type: 'refresh_token', refresh_token });
  }

  async switchTenant(access: string, target_tenant_id: string) {
    const started = Date.now();
    const response = await this.fetch(this.iam + '/api/auth/switch-tenant', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' },
      body: JSON.stringify({ target_tenant_id }),
    });
    try {
      const pair = await this.parsePair(response, started, 'switch');
      if (pair.tenant_id !== target_tenant_id) throw unauthorized();
      return pair;
    } catch {
      throw switchUnconfirmed();
    }
  }

  private async issue(fields: Record<string, string>, nonce?: string) {
    const secret = this.config.getOrThrow<string>('BFF_CLIENT_SECRET');
    const basic = Buffer.from(this.clientId + ':' + secret).toString('base64');
    const started = Date.now();
    const refresh = fields.grant_type === 'refresh_token';
    const response = await this.fetch(
      this.iam + '/oauth2/token',
      {
        method: 'POST',
        headers: { Authorization: 'Basic ' + basic },
        body: new URLSearchParams(fields),
      },
      refresh ? 'refresh' : undefined,
    );
    return this.parsePair(response, started, refresh ? 'refresh' : 'exchange', nonce);
  }

  private async parsePair(
    response: Response,
    started: number,
    operation: 'exchange' | 'refresh' | 'switch',
    nonce?: string,
  ): Promise<TokenPair> {
    const body = await readJson(response);
    const schema = { exchange: exchangeTokens, refresh: refreshTokens, switch: switchTokens };
    const result = schema[operation].safeParse(body);
    if (response.status !== 200 || !result.success) throw new BadGatewayException();
    const { id_token, ...pair } = result.data;
    const {
      sub,
      sid,
      tenant_id,
      membership_id,
      membership_version,
      client_id,
      exp,
      tenant_version,
      account_token_version,
      entitlement_version,
      authz_version,
    } = await this.verifier.verifyAccess(pair.access_token, this.clientId);
    if (
      tenant_id !== pair.tenant_id ||
      membership_id !== pair.membership_id ||
      membership_version !== pair.membership_version
    )
      throw unauthorized();
    if (operation === 'exchange') {
      if (!nonce || !id_token) throw unauthorized();
      await this.verifier.verifyIdToken(id_token, this.clientId, sub, nonce);
    }
    return {
      ...pair,
      sub,
      sid,
      client_id,
      tenant_version,
      account_token_version,
      entitlement_version,
      ...(authz_version !== undefined && { authz_version }),
      expiresAt: Math.min(exp * 1000, started + pair.expires_in * 1000),
    };
  }

  async candidates(pair: TokenPair) {
    const response = await this.fetch(this.iam + '/api/iam/me', {
      headers: { Authorization: 'Bearer ' + pair.access_token },
    });
    const result = z
      .object({
        account_id: z.string().uuid(),
        display_name: z.string().trim().min(1),
        password_set: z.boolean(),
        tenant_id: z.string().uuid().nullable(),
        tenants: z.array(
          z
            .object({
              tenant_id: z.string().uuid(),
              // Match IAM and JSON Schema, which count Unicode code points.
              tenant_name: z
                .string()
                .refine((name) => Array.from(name).length <= 100)
                .pipe(z.string().trim().min(1)),
            })
            .strict(),
        ),
      })
      .strict()
      .safeParse(await readJson(response));
    if (response.status !== 200 || !result.success) throw new BadGatewayException();
    const { account_id, tenant_id, tenants } = result.data;
    if (account_id !== pair.sub || tenant_id !== pair.tenant_id) throw unauthorized();
    return { account_id, tenant_id, tenants };
  }

  async me(accessToken: string) {
    const url = this.config.get<string>('BFF_ME_URL');
    const identity = await this.verifier.authenticate(accessToken, this.clientId);
    if (!url || 'org_authz_version' in identity) return this.profiles.load(identity);
    const response = await this.fetch(
      url,
      { headers: { Authorization: 'Bearer ' + accessToken } },
      'me',
    );
    const result = z
      .object({ code: z.literal(0), data: profileSchema })
      .safeParse(await readJson(response));
    if (response.status !== 200 || !result.success) throw new BadGatewayException();
    const profile = result.data.data;
    if (
      profile.account_id !== identity.sub ||
      profile.tenant_id !== identity.tenant_id ||
      profile.membership_id !== identity.membership_id ||
      profile.client_id !== identity.client_id ||
      profile.session_ref !== sessionRef(identity.sid)
    )
      throw new BadGatewayException();
    return profile;
  }

  close(pair: TokenPair, source?: { session_ref: string; context_version: string }) {
    return this.profiles.close(
      pair,
      source ? { ref: source.session_ref, version: source.context_version } : undefined,
      !source,
    );
  }

  async identity(pair: TokenPair) {
    const id = await this.verifier.authenticate(pair.access_token, this.clientId);
    if (
      id.sub !== pair.sub ||
      id.tenant_id !== pair.tenant_id ||
      id.membership_id !== pair.membership_id ||
      id.sid !== pair.sid ||
      id.client_id !== pair.client_id ||
      id.authz_version !== pair.authz_version ||
      id.membership_version !== pair.membership_version
    )
      throw unauthorized();
    return id;
  }

  async logout(accessToken: string) {
    const response = await this.fetch(this.iam + '/api/auth/logout', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + accessToken },
    });
    if (response.status !== 204) throw new BadGatewayException();
  }

  private async fetch(url: string, options: RequestInit, endpoint?: 'me' | 'refresh') {
    const response = await fetch(url, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(upstreamTimeoutMs),
    }).catch(() => {
      throw new ServiceUnavailableException();
    });
    if (response.ok) return response;
    const body = z.record(z.any()).safeParse(await readJson(response)).data;
    const code = endpoint === 'me' ? body?.details?.reason : body?.code;
    const reason =
      typeof code === 'string' && /^[A-Z_]{1,64}$/.test(code) ? code : 'IAM_UNAVAILABLE';
    const details = upstreamDetails(
      reason,
      body?.request_id ?? body?.requestId,
      response.headers.get('retry-after'),
    );
    if (body?.error === 'invalid_client')
      throw new ServiceUnavailableException({
        message: '登录客户端配置异常，请联系管理员',
        details: { ...details, reason: 'INVALID_CLIENT' },
      });
    if (
      endpoint === 'refresh' &&
      body?.error === 'invalid_grant' &&
      this.config.get('API_PREFIX') === 'api/v2'
    )
      throw new UnauthorizedException({
        message: '请重新登录',
        details: { ...details, reason: 'REAUTH_REQUIRED' },
      });
    if (response.status === 401 && reason === 'TOKEN_EXPIRED') throw new ExpiredAccessToken();
    if (
      response.status === 403 ||
      ['PRODUCT_NOT_SUBSCRIBED', 'NO_AVAILABLE_TENANT', 'ACCESS_DENIED'].includes(reason)
    ) {
      const error = new ForbiddenException({ message: '企业或产品暂不可访问', details });
      if (
        endpoint === 'refresh' &&
        response.status === 400 &&
        (body?.error === 'invalid_grant' || body?.error === 'unauthorized_client')
      )
        unspent.add(error);
      throw error;
    }
    // A refresh transaction can fail to confirm its commit even after consuming the RT.
    if (endpoint !== 'me' && reason === 'AUTH_STATE_UNAVAILABLE') throw unavailable(details);
    if (response.status === 401 || body?.error === 'invalid_grant')
      throw new UnauthorizedException({ message: '登录失效，请重新登录', details });
    if (response.status === 429) {
      const error = new HttpException({ message: '请求过于频繁，请稍后重试', details }, 429);
      if (endpoint === 'refresh' && reason === 'RATE_LIMITED') unspent.add(error);
      throw error;
    }
    if (endpoint === 'me') {
      if (
        response.status === 409 &&
        body?.code === ErrorCode.CONFLICT &&
        (reason === 'SESSION_CHANGED' || reason === 'ROLE_CONTEXT_CHANGED')
      )
        throw new BusinessException(
          ErrorCode.CONFLICT,
          '当前上下文已变化，请刷新后重新确认',
          409,
          details,
        );
      if (response.status === 503 && body?.code === ErrorCode.EXTERNAL_SERVICE_ERROR) {
        if (reason === 'AUTH_STATE_UNAVAILABLE') throw unavailable(details);
        if (reason === 'MEMBERSHIP_UNCONFIRMED')
          throw new BusinessException(
            ErrorCode.EXTERNAL_SERVICE_ERROR,
            '无法确认成员关系，请重试',
            503,
            details,
          );
      }
    }
    throw new ServiceUnavailableException({ message: '登录服务暂不可用', details });
  }
}

export function switchUnconfirmed(failure?: unknown) {
  // Once IAM has issued the new pair, the browser must resync even if a
  // subsequent check failed. Forward only sanitized correlation and retry fields.
  const response = failure instanceof HttpException ? failure.getResponse() : undefined;
  const details = (response as { details?: { request_id?: unknown; retry_after?: unknown } })
    ?.details;
  const retry = details?.retry_after;
  return new ServiceUnavailableException({
    code: ErrorCode.EXTERNAL_SERVICE_ERROR,
    message: '已签发新企业凭证，本站未确认切换，请重新同步',
    details: upstreamDetails(
      'SWITCH_UNCONFIRMED',
      details?.request_id,
      typeof retry === 'number' ? String(retry) : undefined,
    ),
  });
}
