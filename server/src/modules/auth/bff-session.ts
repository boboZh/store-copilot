import { RuntimeFailure } from '../../infra/base-platform/runtime-v2';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ConflictException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { RedisService } from '../../infra/redis/redis.service';
import { redisTimeoutMs } from '../../infra/redis/initial-connection';
import { TenantSwitchService } from './tenant-switch.service';
import {
  BffClient,
  ExpiredAccessToken,
  TokenPair,
  switchUnconfirmed,
  refreshRefused,
} from './bff-client';

export const nonce = () => randomBytes(32).toString('base64url');
export const lifetime = 8 * 3600;
const sessionKey = (id: string) => 'bff:session:' + id;

@Injectable()
export class BffSession {
  constructor(
    private readonly storage: RedisService,
    private readonly iam: BffClient,
    private readonly tenants: TenantSwitchService,
  ) {}

  private get redis() {
    return this.storage.bff;
  }

  async begin(state: string, verifier: string, loginNonce: string, invited: boolean) {
    await this.redis.set(
      'bff:login:' + state,
      JSON.stringify({ verifier, loginNonce, invited, returnTo: '/' }),
      300,
    );
  }

  async login(state: string, code?: string) {
    const raw = await this.redis.consume('bff:login:' + state);
    if (!raw) throw new UnauthorizedException();
    const { verifier, loginNonce, invited, returnTo } = JSON.parse(raw);
    if (!code || !loginNonce || !verifier || returnTo !== '/') throw new UnauthorizedException();
    const pair = await this.iam.exchange(code, verifier, loginNonce);
    if (invited && pair.tenant_fallback) throw new UnauthorizedException();
    await this.iam.me(pair.access_token);
    const id = nonce();
    await this.redis.set(sessionKey(id), JSON.stringify(pair), lifetime);
    return { id, fallback: pair.tenant_fallback };
  }

  private async current(id: string, logout?: { rejectedToken?: string }) {
    const key = sessionKey(id);

    // Claim the RT before sending it. Even a crashed worker or an ambiguous
    // network timeout cannot cause another worker to replay the same RT.
    // Waiters can give up with 503 while a slow owner is still within its budget.
    const deadline = Date.now() + Math.min(this.iam.refreshTimeoutMs, 10000);
    let joinedRefresh = false;
    while (Date.now() < deadline) {
      const raw = await this.redis.get(key);
      if (!raw) throw new UnauthorizedException();
      if (raw.startsWith('refresh:')) {
        joinedRefresh = true;
        const expiresAt = Number(raw.split(':')[1]);
        if (!Number.isFinite(expiresAt) || expiresAt <= Date.now())
          throw new UnauthorizedException();
        await delay(60);
        continue;
      }
      const pair = JSON.parse(raw) as TokenPair;
      if (
        !pair.sid ||
        !pair.sub ||
        !pair.client_id ||
        !pair.tenant_id ||
        !pair.membership_id ||
        !pair.membership_version ||
        !pair.tenant_version ||
        !pair.account_token_version ||
        !pair.entitlement_version
      )
        throw new UnauthorizedException();
      // Logout uses a still-valid AT even inside the normal proactive refresh window.
      const margin = logout ? 0 : Math.min(30000, pair.expires_in * 100);
      if (pair.access_token !== logout?.rejectedToken && pair.expiresAt > Date.now() + margin) {
        return { pair, refreshed: joinedRefresh };
      }
      if (joinedRefresh) throw new ServiceUnavailableException();
      // Budget both Redis CAS calls separately. A dead owner must never release the old RT.
      const expiresAt = Date.now() + this.iam.refreshTimeoutMs + 2 * redisTimeoutMs;
      const marker = 'refresh:' + expiresAt + ':' + nonce();
      if (!(await this.redis.replace(key, raw, marker))) {
        joinedRefresh = true;
        continue;
      }
      try {
        const next = await this.iam.refresh(pair.refresh_token);
        if (
          next.membership_id !== pair.membership_id ||
          next.membership_version !== pair.membership_version ||
          next.tenant_version !== pair.tenant_version ||
          next.account_token_version !== pair.account_token_version ||
          next.entitlement_version !== pair.entitlement_version ||
          next.authz_version !== pair.authz_version ||
          next.sub !== pair.sub ||
          next.sid !== pair.sid ||
          next.client_id !== pair.client_id ||
          next.tenant_id !== pair.tenant_id ||
          next.tenant_fallback !== false
        )
          throw new UnauthorizedException();
        if (!(await this.redis.replace(key, marker, JSON.stringify(next)))) {
          // Logout removed our marker while IAM was rotating the pair.
          await this.iam.logout(next.access_token);
          throw new UnauthorizedException();
        }
        return { pair: next, refreshed: true };
      } catch (error) {
        // Only definitive pre-rotation refusals leave the RT usable.
        if (refreshRefused(error)) await this.redis.replace(key, marker, raw);
        else await this.redis.del(key);
        throw error;
      }
    }
    throw new ServiceUnavailableException();
  }

  private async read<T>(id: string, load: (pair: TokenPair) => Promise<T>) {
    const { pair, refreshed } = await this.current(id);
    let attempted = pair;
    try {
      try {
        return await load(pair);
      } catch (error) {
        if (refreshed || !(error instanceof ExpiredAccessToken)) throw error;
        const retry = await this.current(id, { rejectedToken: pair.access_token });
        attempted = retry.pair;
        return await load(retry.pair);
      }
    } catch (error) {
      if (
        error instanceof UnauthorizedException ||
        (error instanceof RuntimeFailure && error.getStatus() === 401)
      )
        await this.redis.del(sessionKey(id), JSON.stringify(attempted));
      throw error;
    }
  }

  identity(id: string) {
    return this.read(id, (pair) => this.iam.identity(pair));
  }

  profile(id: string) {
    return this.read(id, (pair) => this.iam.me(pair.access_token));
  }
  candidates(id: string) {
    return this.read(id, (pair) => this.iam.candidates(pair));
  }

  async switchTenant(id: string, target: string) {
    const { pair } = await this.current(id);
    const next = await this.tenants.exchange(pair, target);
    if (next === pair) return id;
    const nextId = nonce();
    const changed = await this.redis
      .move(
        sessionKey(id),
        sessionKey(nextId),
        JSON.stringify(pair),
        JSON.stringify(next),
        lifetime,
      )
      .catch(() => {
        throw switchUnconfirmed();
      });
    if (!changed) throw switchUnconfirmed();
    return nextId;
  }

  async logout(id: string) {
    // Revoke only the original sid. A concurrent switch issues a different sid.
    let removed: number;
    try {
      const { pair, refreshed } = await this.current(id, {});
      const closed = await this.iam.close(pair).then(
        () => true,
        () => false,
      );
      try {
        await this.iam.logout(pair.access_token);
      } catch (error) {
        if (refreshed || !(error instanceof ExpiredAccessToken)) throw error;
        // Re-read this same key under the existing single-flight protocol.
        const retry = await this.current(id, { rejectedToken: pair.access_token });
        await this.iam.logout(retry.pair.access_token);
      }
      if (!closed) throw new ServiceUnavailableException();
    } finally {
      removed = Number(await this.redis.del(sessionKey(id)));
    }
    if (removed !== 1) throw new ConflictException();
  }
}
