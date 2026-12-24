import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ConflictException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { RedisService } from '../../infra/redis/redis.service';
import { TenantSwitchService } from './tenant-switch.service';
import { BffClient, ExpiredAccessToken, TokenPair } from './bff-client';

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

  async begin(state: string, verifier: string) {
    await this.redis.set('bff:login:' + state, verifier, 300);
  }

  async login(state: string, code: string) {
    const verifier = await this.redis.consume('bff:login:' + state);
    if (!verifier) throw new UnauthorizedException();
    const pair = await this.iam.exchange(code, verifier);
    await this.iam.me(pair.access_token);
    const id = nonce();
    await this.redis.set(sessionKey(id), JSON.stringify(pair), lifetime);
    return id;
  }

  private async current(id: string, logout?: { rejectedToken?: string }) {
    const key = sessionKey(id);

    // Claim the RT before sending it. Even a crashed worker or an ambiguous
    // network timeout cannot cause another worker to replay the same RT.
    const deadline = Date.now() + 6500;
    let joinedRefresh = false;
    while (Date.now() < deadline) {
      const raw = await this.redis.get(key);
      if (!raw) throw new UnauthorizedException();
      if (raw.startsWith('refresh:')) {
        joinedRefresh = true;
        if (Number(raw.split(':')[1]) < Date.now()) throw new UnauthorizedException();
        await delay(60);
        continue;
      }
      const pair = JSON.parse(raw) as TokenPair;
      // Logout uses a still-valid AT even inside the normal proactive refresh window.
      const margin = logout ? 0 : Math.min(30000, pair.expires_in * 100);
      if (pair.access_token !== logout?.rejectedToken && pair.expiresAt > Date.now() + margin) {
        return { pair, refreshed: joinedRefresh };
      }
      if (joinedRefresh) throw new UnauthorizedException();
      const marker = 'refresh:' + deadline + ':' + nonce();
      if (!(await this.redis.replace(key, raw, marker))) {
        joinedRefresh = true;
        continue;
      }
      try {
        const next = await this.iam.refresh(pair.refresh_token);
        if (!(await this.redis.replace(key, marker, JSON.stringify(next)))) {
          // Logout removed our marker while IAM was rotating the pair.
          await this.iam.logout(next.access_token);
          throw new UnauthorizedException();
        }
        return { pair: next, refreshed: true };
      } catch (error) {
        await this.redis.del(key);
        throw error;
      }
    }
    throw new ServiceUnavailableException();
  }

  async profile(id: string) {
    const { pair } = await this.current(id);
    return this.iam.me(pair.access_token);
  }

  async switchTenant(id: string, target: string) {
    const { pair } = await this.current(id);
    const next = await this.tenants.exchange(pair, target);
    if (next === pair) return id;
    const nextId = nonce();
    const changed = await this.redis.move(
      sessionKey(id),
      sessionKey(nextId),
      JSON.stringify(pair),
      JSON.stringify(next),
      lifetime,
    );
    if (!changed) throw new ConflictException();
    return nextId;
  }

  async logout(id: string) {
    // Revoke only the original sid. A concurrent switch issues a different sid.
    let removed: number;
    try {
      const { pair, refreshed } = await this.current(id, {});
      try {
        await this.iam.logout(pair.access_token);
      } catch (error) {
        if (refreshed || !(error instanceof ExpiredAccessToken)) throw error;
        // Re-read this same key under the existing single-flight protocol.
        const retry = await this.current(id, { rejectedToken: pair.access_token });
        await this.iam.logout(retry.pair.access_token);
      }
    } finally {
      removed = await this.redis.del(sessionKey(id));
    }
    if (removed !== 1) throw new ConflictException();
  }
}
