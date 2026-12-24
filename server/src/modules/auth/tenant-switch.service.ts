import { ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { BffClient, TokenPair } from './bff-client';

@Injectable()
export class TenantSwitchService {
  constructor(private readonly iam: BffClient) {}

  async exchange(pair: TokenPair, target: string) {
    const before = await this.iam.me(pair.access_token);
    if (before.tenant_id === target) return pair;
    try {
      const next = await this.iam.switchTenant(pair.access_token, target);
      const after = await this.iam.me(next.access_token);
      if (after.tenant_id !== target || after.user_id !== before.user_id) {
        throw new ForbiddenException();
      }
      return next;
    } catch (error) {
      if (!(error instanceof UnauthorizedException)) throw error;
      // A rejected target does not establish that the original session expired.
      await this.iam.me(pair.access_token);
      throw new ForbiddenException();
    }
  }
}
