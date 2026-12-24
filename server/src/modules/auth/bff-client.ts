import {
  BadGatewayException,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import { ErrorCode } from '../../common/exceptions/error-code.enum';
import { unavailable } from '../../infra/base-platform/base-platform.client';
import { IamService } from './iam.service';
import { ProfileService } from './profile.service';

export class ExpiredAccessToken extends UnauthorizedException {}

const tokens = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  expires_in: z.number().int().positive(),
  token_type: z.literal('Bearer'),
});

const profile = z.object({
  code: z.literal(0),
  data: z.object({
    user_id: z.string().uuid(),
    tenant_id: z.string().uuid(),
    permissions: z.array(z.string().min(1)),
  }),
});

export type TokenPair = z.infer<typeof tokens> & { expiresAt: number };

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

  authorize(state: string, challenge: string) {
    if (
      !this.clientId ||
      !this.config.get('BFF_CLIENT_SECRET') ||
      (!this.config.get('BFF_ME_URL') && !this.config.get('IAM_JWKS_URL'))
    ) {
      throw new ServiceUnavailableException('管理端单点登录尚未配置');
    }
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: this.clientId,
      redirect_uri: this.callback,
      scope: this.config.getOrThrow<string>('BFF_SCOPE'),
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    return this.iam + '/oauth2/authorize?' + query;
  }

  exchange(code: string, verifier: string) {
    return this.issue('/oauth2/token', {
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: this.callback,
    });
  }

  refresh(refresh_token: string) {
    return this.issue('/oauth2/token', { grant_type: 'refresh_token', refresh_token });
  }

  switchTenant(subject_token: string, tenant_id: string) {
    return this.issue('/api/auth/switch-tenant', { subject_token, tenant_id });
  }

  private async issue(path: string, fields: Record<string, string>): Promise<TokenPair> {
    const secret = this.config.getOrThrow<string>('BFF_CLIENT_SECRET');
    const basic = Buffer.from(this.clientId + ':' + secret).toString('base64');
    const started = Date.now();
    const response = await this.fetch(this.iam + path, {
      method: 'POST',
      headers: { Authorization: 'Basic ' + basic },
      body: new URLSearchParams(fields),
    });
    const result = tokens.safeParse(await response.json().catch(() => null));
    if (!result.success) throw new BadGatewayException();
    return { ...result.data, expiresAt: started + result.data.expires_in * 1000 };
  }

  // Only the resource server validates the bearer and resolves business permissions.
  async me(accessToken: string) {
    const url = this.config.get<string>('BFF_ME_URL');
    if (!url || this.config.get('IAM_JWKS_URL')) {
      const identity = await this.verifier.authenticate(accessToken, this.clientId);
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
    if (!result.success) throw new BadGatewayException();
    return result.data.data;
  }

  async logout(accessToken: string) {
    const response = await this.fetch(this.iam + '/api/auth/logout', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + accessToken },
    });
    if (response.status !== 204) throw new BadGatewayException();
  }

  private async fetch(url: string, options: RequestInit, endpoint?: 'me') {
    const response = await fetch(url, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    }).catch(() => {
      throw new ServiceUnavailableException();
    });
    if (response.status === 403) throw new ForbiddenException();
    if (response.status === 401) {
      const error = await response.json().catch(() => null);
      if (error?.code === 'TOKEN_EXPIRED') throw new ExpiredAccessToken();
      throw new UnauthorizedException();
    }
    if (response.status === 400) throw new UnauthorizedException();
    if (endpoint === 'me' && response.status === 503) {
      const error = await response.json().catch(() => null);
      if (
        error?.code === ErrorCode.EXTERNAL_SERVICE_ERROR &&
        error?.details?.reason === 'AUTH_STATE_UNAVAILABLE'
      ) {
        throw unavailable();
      }
    }
    if (!response.ok) throw new ServiceUnavailableException();
    return response;
  }
}
