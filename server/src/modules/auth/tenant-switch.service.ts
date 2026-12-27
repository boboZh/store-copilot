import { ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { BffClient, TokenPair, switchUnconfirmed } from './bff-client';

@Injectable()
export class TenantSwitchService {
  constructor(private readonly iam: BffClient) {}

  async exchange(pair: TokenPair, target: string) {
    const before = await this.iam.me(pair.access_token);
    if (before.tenant_id === target) return pair;
    let issued = false;
    try {
      const next = await this.iam.switchTenant(pair.access_token, target);
      issued = true;
      if (
        next.sub !== pair.sub ||
        next.client_id !== pair.client_id ||
        next.sid === pair.sid ||
        next.membership_id === pair.membership_id ||
        next.tenant_id !== target ||
        next.tenant_fallback !== false
      )
        throw switchUnconfirmed();
      const after = await this.iam.me(next.access_token);
      if (
        after.tenant_id !== target ||
        after.account_id !== before.account_id ||
        after.membership_id !== next.membership_id
      ) {
        throw new ForbiddenException();
      }
      await this.iam.close(pair, before);
      return next;
    } catch (error) {
      if (issued) throw switchUnconfirmed(error);
      if (!(error instanceof UnauthorizedException)) throw error;
      // A rejected target does not establish that the original session expired.
      await this.iam.me(pair.access_token);
      throw new ForbiddenException();
    }
  }
}
