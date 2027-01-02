import { RuntimeV2, fail } from '../../infra/base-platform/runtime-v2';
import { internalV2 } from '../../infra/base-platform/platform-v2';
import { Optional } from '@nestjs/common';
import { createHistogram } from 'node:perf_hooks';
import {
  ForbiddenException,
  Injectable,
  UnauthorizedException,
  Logger,
  HttpException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createRemoteJWKSet, errors, jwtVerify } from 'jose';
import { z } from 'zod';
import {
  AuthStateQuery,
  BasePlatformClient,
  unavailable,
} from '../../infra/base-platform/base-platform.client';
import { IamCache } from '../../infra/base-platform/iam-cache';
import { iamId as uuid, iamVersion as version, parseWire } from '../../infra/base-platform/wire';
import { clientId } from '../../config/env.schema';

const seconds = z.number().int().nonnegative().safe();
const claims = z.object({
  exp: version,
  iat: seconds,
  nbf: seconds.optional(),
  jti: z.string().trim().min(1),
  aud: z.tuple([z.string()]),
  sub: uuid,
  tenant_id: uuid,
  membership_id: uuid,
  sid: uuid,
  client_id: clientId,
  client_type: z.enum(['WEB', 'WECHAT_MINI']),
  account_token_version: version,
  tenant_version: version,
  membership_version: version,
  entitlement_version: version,
  authz_version: version.optional(),
});
export type Identity = z.infer<typeof claims>;
const active = z.object({ status: z.enum(['ACTIVE', 'DISABLED']), version }).strict();
const date = seconds.max(253402300799);
const snapshot = z
  .object({
    account: active,
    tenant: active,
    membership: active.extend({
      membershipId: uuid,
      status: z.enum(['ACTIVE', 'DISABLED', 'REMOVED']),
    }),
    entitlement: active
      .extend({ startsAt: date, expiresAt: date.nullable() })
      .refine((row) => row.expiresAt === null || row.expiresAt > row.startsAt),
    session: z
      .object({
        status: z.enum(['ACTIVE', 'REVOKED']),
        membershipId: uuid,
        idleExpiresAt: seconds,
        absoluteExpiresAt: seconds,
      })
      .strict(),
  })
  .strict();
const now = () => Math.floor(Date.now() / 1000);

export class ExpiredAccessToken extends UnauthorizedException {
  constructor() {
    super({ message: '登录凭证已到期', details: { reason: 'TOKEN_EXPIRED' } });
  }
}
export function unauthorized(reason = 'INVALID_TOKEN') {
  return new UnauthorizedException({ message: '登录已失效，请重新登录', details: { reason } });
}
function check(state: z.infer<typeof snapshot>, id: Identity) {
  const time = now();
  if (time >= id.exp) throw new ExpiredAccessToken();
  const { session, account, tenant, membership, entitlement } = state;
  if (
    session.status !== 'ACTIVE' ||
    time >= session.idleExpiresAt ||
    time >= session.absoluteExpiresAt
  )
    throw unauthorized('SESSION_REVOKED');
  if (session.membershipId !== id.membership_id || membership.membershipId !== id.membership_id)
    throw unauthorized('MEMBERSHIP_VERSION_MISMATCH');
  if (membership.status !== 'ACTIVE') throw unauthorized('MEMBERSHIP_' + membership.status);
  for (const [row, expected, prefix, inactive] of [
    [account, id.account_token_version, 'ACCOUNT', 'ACCOUNT_DISABLED'],
    [tenant, id.tenant_version, 'TENANT', 'TENANT_DISABLED'],
    [membership, id.membership_version, 'MEMBERSHIP', 'MEMBERSHIP_REVOKED'],
  ] as const) {
    if (row.status !== 'ACTIVE') throw unauthorized(inactive);
    if (row.version !== expected) throw unauthorized(prefix + '_VERSION_MISMATCH');
  }
  if (
    entitlement.status !== 'ACTIVE' ||
    time < entitlement.startsAt ||
    (entitlement.expiresAt !== null && time >= entitlement.expiresAt)
  )
    throw new ForbiddenException({
      message: '当前企业订阅不可用',
      details: { reason: 'PRODUCT_NOT_SUBSCRIBED' },
    });
  if (entitlement.version !== id.entitlement_version)
    throw unauthorized('ENTITLEMENT_VERSION_MISMATCH');
}

@Injectable()
export class IamService {
  private readonly keys?: ReturnType<typeof createRemoteJWKSet>;
  private readonly log = new Logger(IamService.name);
  private readonly latency = createHistogram();
  private hits = 0;
  private joined = 0;
  private throttled = 0;
  private lastReport = Date.now();
  private readonly pending = new Map<string, Promise<unknown>>();
  constructor(
    private readonly config: ConfigService,
    private readonly cache: IamCache,
    @Optional() private readonly platform?: BasePlatformClient,
    @Optional() private readonly runtime?: RuntimeV2,
  ) {
    const uri = config.get<string>('IAM_JWKS_URL');
    if (uri)
      this.keys = createRemoteJWKSet(new URL(uri), {
        timeoutDuration: config.getOrThrow<number>('IAM_TIMEOUT_MS'),
        cooldownDuration: 30000,
      });
  }

  private async verify(token: string, audience: string, access: boolean) {
    const issuer = this.config.get<string>('IAM_ISSUER');
    if (!issuer || !audience || !this.keys) throw unavailable();
    try {
      const { payload, protectedHeader } = await jwtVerify(token, this.keys, {
        issuer,
        audience,
        algorithms: ['RS256'],
        requiredClaims: ['exp', 'sub'],
      });
      if (typeof protectedHeader.kid !== 'string' || !protectedHeader.kid.trim())
        throw unauthorized();
      // jose verifies the signature. Reject duplicate wire fields even if
      // the decoder would retain an otherwise valid final value.
      try {
        for (const part of token.split('.').slice(0, 2)) {
          parseWire(
            new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(part, 'base64url')),
          );
        }
      } catch {
        throw unauthorized();
      }
      return payload;
    } catch (error) {
      if (error instanceof UnauthorizedException) throw error;
      if (access && error instanceof errors.JWTExpired) throw new ExpiredAccessToken();
      if (
        error instanceof errors.JOSEError &&
        !(error instanceof errors.JWKSTimeout) &&
        !(error instanceof errors.JWKSInvalid) &&
        error.code !== 'ERR_JOSE_GENERIC'
      )
        throw unauthorized();
      throw unavailable();
    }
  }

  async verifyIdToken(token: string, client: string, sub: string, nonce: string) {
    const payload = await this.verify(token, client, false);
    if (
      payload.sub !== sub ||
      !nonce ||
      payload.nonce !== nonce ||
      (Array.isArray(payload.aud) && payload.aud.length !== 1) ||
      (payload.azp !== undefined && payload.azp !== client)
    )
      throw unauthorized();
  }

  // Share only the raw response. Each caller has its own version and time constraints.
  private recover(query: AuthStateQuery) {
    const key = JSON.stringify(query);
    let call = this.pending.get(key);
    if (!call) {
      const started = performance.now();
      if (!this.platform) throw unavailable();
      call = this.platform
        .recover(query)
        .catch((error) => {
          if (error instanceof HttpException && error.getStatus() === 429) {
            this.throttled++;
            // This quota belongs to the recovery service, not the caller.
            const response = error.getResponse() as {
              details?: { request_id?: string; retry_after?: number };
            };
            throw unavailable({ ...response.details, reason: 'AUTH_STATE_UNAVAILABLE' });
          }
          throw error;
        })
        .finally(() => {
          this.latency.record(Math.max(1, Math.ceil((performance.now() - started) * 1000)));
          this.pending.delete(key);
        });
      this.pending.set(key, call);
    } else this.joined++;
    return call;
  }

  private report() {
    if (Date.now() - this.lastReport < 60000) return;
    this.log.log({
      event: 'iam_auth_state',
      cacheHits: this.hits,
      joined: this.joined,
      throttled: this.throttled,
      recoveries: this.latency.count,
      p95Ms: this.latency.percentile(95) / 1000,
      p99Ms: this.latency.percentile(99) / 1000,
    });
    this.latency.reset();
    this.hits = this.joined = this.throttled = 0;
    this.lastReport = Date.now();
  }

  // Signature and claims only for BFF token continuity. All resource access uses authenticate.
  async verifyAccess(token: string, webClientId?: string) {
    const productCode = this.config.getOrThrow<string>('IAM_PRODUCT_CODE');
    const parsed = claims.safeParse(await this.verify(token, productCode, true));
    if (!parsed.success) throw unauthorized();
    const identity = parsed.data;
    if (this.runtime && identity.authz_version === undefined) throw unauthorized();
    const configured = this.config.get<string>(
      identity.client_type === 'WEB' ? 'BFF_CLIENT_ID' : 'IAM_MINI_CLIENT_ID',
    );
    if (
      identity.iat > now() ||
      identity.aud[0] !== productCode ||
      identity.client_id !== configured ||
      (webClientId !== undefined &&
        (identity.client_type !== 'WEB' || identity.client_id !== webClientId))
    )
      throw unauthorized();
    return identity;
  }

  private async checkV2(id: Identity, query: AuthStateQuery, runtime: RuntimeV2) {
    const product = uuid.parse(this.config.getOrThrow('IAM_PRODUCT_ID'));
    const rows = await this.cache.read(query, product).catch(() => []);
    if (
      rows.some(
        (row) => row === 'BLOCKED' || (row as { status?: string } | null)?.status === 'BLOCKED',
      )
    )
      throw unavailable();
    const [account, tenant, membership, entitlement, session, org, authorization] = rows;
    const hit = snapshot.safeParse({ account, tenant, membership, entitlement, session });
    const structure = version.safeParse(org);
    const baseline = version.safeParse(authorization);
    if (baseline.success && baseline.data !== id.authz_version) fail('REAUTH_REQUIRED');
    if (rows.length === 7 && hit.success && structure.success && baseline.success) {
      this.hits++;
      check(hit.data, id);
      return {
        ...id,
        org_authz_version: structure.data,
        authz_version: baseline.data,
        absoluteExpiresAt: hit.data.session.absoluteExpiresAt,
        deadline: Math.min(
          id.exp,
          hit.data.session.absoluteExpiresAt,
          hit.data.session.idleExpiresAt,
          hit.data.entitlement.expiresAt ?? Infinity,
        ),
      };
    }
    // IAM 在同一可重复读快照核验并按 guard 回填，巡店 Redis 身份只读。
    const raw = await runtime.call(id.tenant_id, 'readAuthState', {
      account_id: id.sub,
      membership_id: id.membership_id,
      client_id: id.client_id,
      sid: id.sid,
    });
    const parsed = internalV2.readAuthState.response.safeParse(raw);
    if (!parsed.success) throw unavailable();
    const state = parsed.data;
    if (
      state.authz_version !== id.authz_version ||
      state.session_authz_version !== id.authz_version
    )
      fail('REAUTH_REQUIRED');
    if (
      state.account_token_version !== id.account_token_version ||
      state.tenant_version !== id.tenant_version ||
      state.membership_version !== id.membership_version ||
      state.entitlement_version !== id.entitlement_version ||
      state.session_expires_at <= now()
    )
      fail('SESSION_REVOKED');
    if (
      state.subscription_starts_at > now() ||
      (state.subscription_expires_at !== null && state.subscription_expires_at <= now())
    )
      fail('PRODUCT_NOT_SUBSCRIBED');
    if (id.exp <= now()) throw new ExpiredAccessToken();
    return {
      ...id,
      org_authz_version: state.org_authz_version,
      authz_version: state.authz_version,
      absoluteExpiresAt: state.session_expires_at,
      deadline: Math.min(
        id.exp,
        state.session_expires_at,
        state.subscription_expires_at ?? Infinity,
      ),
    };
  }

  async authenticate(token: string, webClientId?: string) {
    const identity = await this.verifyAccess(token, webClientId);
    const productCode = identity.aud[0];
    this.report();
    const query = {
      accountId: identity.sub,
      tenantId: identity.tenant_id,
      membershipId: identity.membership_id,
      sid: identity.sid,
      productCode,
    };
    if (this.runtime) return this.checkV2(identity, query, this.runtime);
    const cached: unknown[] = await this.cache.read(query).catch(() => []);
    const [account, tenant, membership, entitlement, session] = cached;
    if (
      cached.slice(0, 4).some((row) => (row as { status?: unknown } | null)?.status === 'BLOCKED')
    )
      throw unavailable();
    if ((session as { status?: unknown } | null)?.status === 'REVOKED')
      throw unauthorized('SESSION_REVOKED');
    for (const block of [membership, session]) {
      const value = (block as { membershipId?: unknown } | null)?.membershipId;
      if (uuid.safeParse(value).success && value !== identity.membership_id)
        throw unauthorized('MEMBERSHIP_VERSION_MISMATCH');
    }
    const hit = snapshot.safeParse({ account, tenant, membership, entitlement, session });
    const complete = hit.success && cached.length === 5;
    if (complete) this.hits++;
    const result = complete ? hit : snapshot.safeParse(await this.recover(query));
    if (!result.success) throw unavailable();
    check(result.data, identity);
    return { ...identity, absoluteExpiresAt: result.data.session.absoluteExpiresAt };
  }
}
export type Authenticated = Awaited<ReturnType<IamService['authenticate']>>;

export type V2Identity = Extract<Authenticated, { org_authz_version: number }>;
