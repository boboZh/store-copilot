import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createRemoteJWKSet, errors, jwtVerify } from 'jose';
import { z } from 'zod';
import { BasePlatformClient, unavailable } from '../../infra/base-platform/base-platform.client';
import { IamCache } from '../../infra/base-platform/iam-cache';

const version = z.number().int().positive().safe();
const uuid = z
  .string()
  .uuid()
  .refine((value) => value === value.toLowerCase());
const claims = z.object({
  exp: version,
  sub: uuid,
  tenant_id: uuid,
  sid: uuid,
  client_id: z
    .string()
    .min(1)
    .max(64)
    .refine((value) => value.trim() === value),
  client_type: z.enum(['WEB', 'WX_MINI']),
  account_token_version: version,
  tenant_version: version,
  membership_version: version,
  entitlement_version: version,
});
type Identity = z.infer<typeof claims>;
const names = ['account', 'tenant', 'membership', 'entitlement', 'session'] as const;
const record = z.record(z.unknown());

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

// Inspect every available field before treating a partial response as a cache miss.
function complete(states: unknown[], identity: Identity) {
  const expected = [
    identity.account_token_version,
    identity.tenant_version,
    identity.membership_version,
    identity.entitlement_version,
  ];
  const now = Math.floor(Date.now() / 1000);
  let valid = true;
  for (const [index, name] of names.entries()) {
    const parsed = record.safeParse(states[index]);
    if (!parsed.success) {
      valid = false;
      continue;
    }
    const state = parsed.data;
    if (typeof state.status !== 'string' || !state.status) valid = false;
    else if (state.status !== 'ACTIVE') throw new UnauthorizedException();
    if (name === 'session') {
      const { idleExpiresAt, absoluteExpiresAt } = state;
      for (const expiry of [idleExpiresAt, absoluteExpiresAt]) {
        if (!positive(expiry)) valid = false;
        else if (expiry <= now) throw new UnauthorizedException();
      }
      continue;
    }
    if (!positive(state.version)) valid = false;
    else if (state.version !== expected[index]) throw new UnauthorizedException();
    if (name === 'entitlement' && state.expiresAt !== null) {
      if (!positive(state.expiresAt)) valid = false;
      else if (state.expiresAt <= now) throw new UnauthorizedException();
    }
  }
  return valid;
}

@Injectable()
export class IamService {
  private readonly keys?: ReturnType<typeof createRemoteJWKSet>;
  constructor(
    private readonly config: ConfigService,
    private readonly cache: IamCache,
    private readonly platform: BasePlatformClient,
  ) {
    const uri = config.get<string>('IAM_JWKS_URL');
    if (uri)
      this.keys = createRemoteJWKSet(new URL(uri), {
        timeoutDuration: config.getOrThrow<number>('IAM_TIMEOUT_MS'),
      });
  }

  async authenticate(token: string, webClientId?: string) {
    const issuer = this.config.get<string>('IAM_ISSUER');
    const productCode = this.config.get<string>('IAM_PRODUCT_CODE');
    if (!issuer || !productCode || !this.keys) throw unavailable();
    const verified = await jwtVerify(token, this.keys, {
      algorithms: ['RS256'],
      issuer,
      audience: productCode,
      requiredClaims: ['exp'],
    }).catch((error) => {
      if (
        error instanceof errors.JOSEError &&
        !(error instanceof errors.JWKSTimeout) &&
        !(error instanceof errors.JWKSInvalid) &&
        error.code !== 'ERR_JOSE_GENERIC'
      ) {
        throw new UnauthorizedException();
      }
      throw unavailable();
    });
    const parsed = claims.safeParse(verified.payload);
    if (!parsed.success) throw new UnauthorizedException();
    const identity = parsed.data;
    if (
      webClientId !== undefined &&
      (identity.client_type !== 'WEB' || identity.client_id !== webClientId)
    ) {
      throw new UnauthorizedException();
    }
    const query = {
      accountId: identity.sub,
      tenantId: identity.tenant_id,
      sid: identity.sid,
      productCode,
    };
    const cached = await this.cache.read(query).catch(() => []);
    if (!complete(cached, identity)) {
      const recovered = record.safeParse(await this.platform.recover(query));
      if (
        !recovered.success ||
        !complete(
          names.map((name) => recovered.data[name]),
          identity,
        )
      )
        throw unavailable();
    }
    if (identity.exp <= Math.floor(Date.now() / 1000)) throw new UnauthorizedException();
    return identity;
  }
}
