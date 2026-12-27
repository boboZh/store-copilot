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
import { ErrorCode } from '../../common/exceptions/error-code.enum';
import { unavailable, upstreamDetails } from '../../infra/base-platform/base-platform.client';
import { IamService, ExpiredAccessToken, unauthorized } from './iam.service';
import { ProfileService } from './profile.service';

export { ExpiredAccessToken };

const upstreamTimeoutMs = 5000;

// Only an explicit pre-issuance refusal can make the claimed RT reusable.
const unspent = new WeakSet<Error>();
export function refreshRefused(error: unknown) {
  return error instanceof Error && unspent.has(error);
}

const tokens = z
  .object({
    access_token: z.string().min(1),
    refresh_token: z.string().min(1),
    expires_in: z.number().int().positive().safe(),
    token_type: z.literal('Bearer'),
    tenant_id: z.string().uuid(),
    tenant_fallback: z.boolean(),
    scope: z.string().min(1).optional(),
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

const profile = z.object({
  code: z.literal(0),
  data: z.object({
    user_id: z.string().uuid(),
    tenant_id: z.string().uuid(),
    permissions: z.array(z.string().min(1)),
  }),
});

export type TokenPair = z.infer<typeof tokens> & {
  expiresAt: number;
  sub: string;
  sid: string;
  client_id: string;
};

@Injectable()
export class BffClient {
  constructor(
    private readonly config: ConfigService,
    private readonly verifier: IamService,
    private readonly profiles: ProfileService,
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
      return await this.parsePair(response, started, 'switch');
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
    const body = await response.json().catch(() => null);
    const schema = { exchange: exchangeTokens, refresh: refreshTokens, switch: switchTokens };
    const result = schema[operation].safeParse(body);
    if (response.status !== 200 || !result.success) throw new BadGatewayException();
    const { id_token, ...pair } = result.data;
    const { sub, sid, tenant_id, client_id, exp } = await this.verifier.verifyAccess(
      pair.access_token,
      this.clientId,
    );
    if (tenant_id !== pair.tenant_id) throw unauthorized();
    if (operation === 'exchange') {
      if (!nonce || !id_token) throw unauthorized();
      await this.verifier.verifyIdToken(id_token, this.clientId, sub, nonce);
    }
    return {
      ...pair,
      sub,
      sid,
      client_id,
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
      .safeParse(await response.json().catch(() => null));
    if (response.status !== 200 || !result.success) throw new BadGatewayException();
    const { account_id, tenant_id, tenants } = result.data;
    if (account_id !== pair.sub || tenant_id !== pair.tenant_id) throw unauthorized();
    return { account_id, tenant_id, tenants };
  }

  async me(accessToken: string, provision = false) {
    const url = this.config.get<string>('BFF_ME_URL');
    const identity = await this.verifier.authenticate(accessToken, this.clientId);
    if (provision) await this.profiles.provision(identity.sub, identity.tenant_id);
    if (!url) {
      const { user_id, tenant_id, permissions } = await this.profiles.load(
        identity.sub,
        identity.tenant_id,
        identity.client_id,
      );
      return { user_id, tenant_id, permissions };
    }
    const response = await this.fetch(
      url,
      { headers: { Authorization: 'Bearer ' + accessToken } },
      'me',
    );
    const result = profile.safeParse(await response.json().catch(() => null));
    if (
      !result.success ||
      result.data.data.user_id !== identity.sub ||
      result.data.data.tenant_id !== identity.tenant_id
    )
      throw new BadGatewayException();
    return result.data.data;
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
    const body = await response.json().catch(() => null);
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
    if (
      response.status === 503 &&
      reason === 'AUTH_STATE_UNAVAILABLE' &&
      body?.code === ErrorCode.EXTERNAL_SERVICE_ERROR
    )
      throw unavailable(details);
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
